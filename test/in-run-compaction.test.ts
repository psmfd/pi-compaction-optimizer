/**
 * In-run threshold compaction (#1110, ADR-0161).
 *
 * Pinned pi v0.85.1-psmfd.1 compacts between a completed tool batch and the
 * next assistant response inside the same agent run, so every handler here
 * now fires mid-run. These tests drive that shape end to end through the
 * fake-pi bus: the agent-run bracket labels the fire, the deterministic
 * builder renders the split-turn prefix, the shrink ladder drops it at the
 * `no-prefix` rung, the ledger row carries `trigger`/`inRun`/`isSplitTurn`/
 * `deferrals`, the archive records the same, and a stale pending slot from
 * a failed attempt is never inherited.
 *
 * Settings live in a temp $HOME (timing.* is user-layer only), the same
 * pattern events.test.ts and lifecycle.test.ts use.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import factory from "../index.ts";
import * as phase from "../shared/phase-state.ts";
import * as snapshotStore from "../lib/snapshot.ts";
import { eventsLogPath, type CompactionEventRecord, type CompactionFailedRecord, type LedgerRecord } from "../lib/events.ts";

interface FakePi {
	on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => void;
	fire: (name: string, event: unknown, ctx: unknown) => Promise<unknown[]>;
}

function makeFakePi(): FakePi {
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<unknown>)[]>();
	return {
		on(name, handler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		async fire(name, event, ctx) {
			const list = handlers.get(name) ?? [];
			const out: unknown[] = [];
			for (const h of list) out.push(await h(event, ctx));
			return out;
		},
	};
}

/** Run `fn` with $HOME pointed at a temp dir carrying user-layer settings. */
async function withUserSettings<T>(
	settings: Record<string, unknown>,
	fn: (cwd: string, home: string) => Promise<T>,
): Promise<T> {
	const home = await fs.mkdtemp(join(tmpdir(), "compopt-inrun-home-"));
	const cwd = join(home, "proj");
	await fs.mkdir(join(cwd, ".pi"), { recursive: true });
	await fs.mkdir(join(home, ".pi", "agent"), { recursive: true });
	await fs.writeFile(
		join(home, ".pi", "agent", "settings.json"),
		JSON.stringify({ extensionSettings: { compactionOptimizer: settings } }),
	);
	const prevHome = process.env.HOME;
	process.env.HOME = home;
	try {
		return await fn(cwd, home);
	} finally {
		process.env.HOME = prevHome;
		await fs.rm(home, { recursive: true, force: true });
	}
}

function makeCtx(cwd: string, sessionId: string) {
	const notifications: { msg: string; kind: string }[] = [];
	const ctx = {
		cwd,
		model: {
			id: "omlx/test",
			provider: "omlx",
			contextWindow: 131_072,
			cost: { input: 1.0, output: 5.0 },
		},
		ui: { notify: (msg: string, kind = "info") => notifications.push({ msg, kind }) },
		sessionManager: { getSessionId: () => sessionId, isPersisted: () => true },
		signal: undefined,
	};
	return { ctx, notifications };
}

// Minimal AgentMessage builders (structural typing; see deterministic-summary.test.ts).
function user(text: string, ts = 1): unknown {
	return { role: "user", content: text, timestamp: ts };
}
function asstText(text: string, ts = 2): unknown {
	return { role: "assistant", content: [{ type: "text", text }], timestamp: ts };
}
function asstTool(name: string, id: string, ts = 2): unknown {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: { command: "ls" } }],
		timestamp: ts,
	};
}
function toolRes(name: string, id: string, content = "ok", ts = 3): unknown {
	return { role: "toolResult", toolName: name, toolCallId: id, content, timestamp: ts };
}

/** A tool-dense history cluster (hybrid takes the deterministic branch). */
function toolDenseHistory(pairs = 6): unknown[] {
	const out: unknown[] = [user("earlier work")];
	for (let i = 0; i < pairs; i++) {
		out.push(asstTool("bash", `h${i}`), toolRes("bash", `h${i}`));
	}
	return out;
}

/** The in-run shape: the run's user message plus its tool traffic up to the cut. */
function inRunPrefix(): unknown[] {
	return [
		user("current instruction: fix the flaky test"),
		asstTool("bash", "p1"),
		toolRes("bash", "p1", "x".repeat(400)),
		asstTool("bash", "p2"),
		toolRes("bash", "p2", "y".repeat(400)),
	];
}

function makeEvent(opts: {
	messages: unknown[];
	prefix?: unknown[];
	isSplitTurn?: boolean;
	tokensBefore?: number;
	reason?: unknown;
}): unknown {
	return {
		type: "session_before_compact",
		reason: opts.reason ?? "threshold",
		willRetry: false,
		preparation: {
			firstKeptEntryId: "entry-kept",
			messagesToSummarize: opts.messages,
			turnPrefixMessages: opts.prefix ?? [],
			isSplitTurn: opts.isSplitTurn ?? false,
			tokensBefore: opts.tokensBefore ?? 100_000,
			previousSummary: undefined,
			fileOps: { read: new Set(["src/a.ts"]), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		},
		branchEntries: [],
		customInstructions: undefined,
		signal: new AbortController().signal,
	};
}

async function readLedger(home: string): Promise<CompactionEventRecord[]> {
	const raw = await fs.readFile(eventsLogPath(join(home, ".pi", "agent")), "utf8");
	return raw
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as CompactionEventRecord);
}

async function readFailedRows(home: string): Promise<CompactionFailedRecord[]> {
	const raw = await fs.readFile(eventsLogPath(join(home, ".pi", "agent")), "utf8");
	return raw
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as LedgerRecord)
		.filter((r): r is CompactionFailedRecord => "kind" in r && r.kind === "compaction_failed");
}

async function readArchives(home: string, sessionId: string): Promise<string[]> {
	const dir = join(home, ".pi", "agent", "extensions", "compaction-optimizer", "archive", sessionId);
	const names = await fs.readdir(dir);
	return Promise.all(names.map((n) => fs.readFile(join(dir, n), "utf8")));
}

function summaryOf(result: unknown): string {
	const r = result as { compaction?: { summary?: string } } | undefined;
	assert.ok(r?.compaction?.summary, `expected a deterministic compaction; got ${JSON.stringify(result)}`);
	return r.compaction.summary;
}

/** Mark the session mid-run: agent_start seen, one turn completed. */
async function enterRun(pi: FakePi, ctx: unknown): Promise<void> {
	await pi.fire("agent_start", { type: "agent_start" }, ctx);
	await pi.fire("turn_end", { type: "turn_end", turnIndex: 1 }, ctx);
}

const IN_RUN_ON = { mode: "hybrid", timing: { enabled: true, providers: ["omlx"] } };

test("in-run threshold fire: split-turn prefix rendered, ledger and archive labelled", async () => {
	await withUserSettings({ mode: "hybrid" }, async (cwd, home) => {
		const sessionId = "inrun-basic";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx } = makeCtx(cwd, sessionId);
			await enterRun(pi, ctx);

			const [result] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), prefix: inRunPrefix(), isSplitTurn: true }),
				ctx,
			);
			const summary = summaryOf(result);
			assert.match(summary, /## Turn Prefix \(split turn\)/);
			assert.match(summary, /current instruction: fix the flaky test/);
			assert.match(summary, /is_split_turn: true/);

			await pi.fire(
				"session_compact",
				{ type: "session_compact", compactionEntry: { summary }, fromExtension: true, reason: "threshold", willRetry: false },
				ctx,
			);
			const rows = await readLedger(home);
			assert.equal(rows.length, 1);
			const rec = rows[0];
			assert.equal(rec.path, "deterministic");
			assert.equal(rec.trigger, "threshold");
			assert.equal(rec.inRun, true);
			assert.equal(rec.isSplitTurn, true);
			assert.equal(rec.deferrals, 0);
			assert.equal(rec.costBasis, "zero");

			const archives = await readArchives(home, sessionId);
			assert.equal(archives.length, 1);
			assert.match(archives[0], /^- trigger: threshold$/m);
			assert.match(archives[0], /^- in_run: true$/m);
			assert.match(archives[0], /^- is_split_turn: true$/m);
			assert.match(archives[0], /## Turn prefix/);
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});

test("in-run shrink ladder: an over-budget prefix shrinks to the no-prefix rung", async () => {
	await withUserSettings({ mode: "deterministic" }, async (cwd) => {
		const sessionId = "inrun-ladder";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx, notifications } = makeCtx(cwd, sessionId);
			await enterRun(pi, ctx);

			// 14 verbatim user turns at the 2000-char cap ≈ 7000 tokens survive
			// every rung before trimmed-turns; 12 prefix messages at the
			// 1000-char cap ≈ 3000 tokens push the full render past the 8000
			// default budget, and only dropping the prefix brings it under.
			const messages: unknown[] = [];
			for (let i = 0; i < 14; i++) messages.push(user(`turn ${i} ` + "u".repeat(2000), i + 1));
			messages.push(asstTool("bash", "h1"), toolRes("bash", "h1"));
			const prefix: unknown[] = [user("current instruction " + "c".repeat(1000), 50)];
			for (let i = 0; i < 11; i++) prefix.push(asstText(`prefix ${i} ` + "p".repeat(1000), 51 + i));

			const [result] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages, prefix, isSplitTurn: true }),
				ctx,
			);
			const summary = summaryOf(result);
			assert.doesNotMatch(summary, /## Turn Prefix \(split turn\)/);
			// The instruction the run is still executing survives the rung that
			// dropped the prefix section (#1146, ADR-0162).
			assert.match(summary, /15\. _\(turn in progress at the cut\)_ current instruction c+/);
			assert.match(summary, /is_split_turn: true/);
			assert.match(summary, /turn_prefix_messages: 12/);
			const toast = notifications.find((n) => /rung=shrunk-no-prefix/.test(n.msg));
			assert.ok(toast, `expected the no-prefix rung notify; got ${JSON.stringify(notifications)}`);
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});

test("in-run when-policy: mid-phase defer cancels without state; the ceiling fire commits with deferrals=1", async () => {
	await withUserSettings(IN_RUN_ON, async (cwd, home) => {
		const sessionId = "inrun-defer";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx, notifications } = makeCtx(cwd, sessionId);
			// Mid-phase: the task-type label changed at turn 0 and five turns
			// have passed (boundaryWindowTurns default 1). A subagent can never
			// be in flight at an in-run check, so mid-phase is the only
			// reachable in-run defer reason (ADR-0161).
			await pi.fire("agent_start", { type: "agent_start" }, ctx);
			phase.publishTaskType(sessionId, "code-edit");
			await pi.fire("turn_end", { type: "turn_end", turnIndex: 5 }, ctx);

			const [first] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), prefix: inRunPrefix(), isSplitTurn: true, tokensBefore: 114_688 }),
				ctx,
			);
			assert.deepEqual(first, { cancel: true });
			assert.equal(snapshotStore.take(sessionId), undefined, "a vetoed fire captures no snapshot");
			assert.ok(notifications.some((n) => /deferred threshold compaction — mid-phase/.test(n.msg)));
			// pi reports the cancel as a failed compaction; the run continues.
			await pi.fire(
				"session_compact_failed",
				{ type: "session_compact_failed", reason: "threshold", aborted: true, willRetry: false, fromExtension: false },
				ctx,
			);
			await assert.rejects(fs.readFile(eventsLogPath(join(home, ".pi", "agent")), "utf8"), "no ledger row for a deferred fire");

			// Next continuing tool batch: past the 90 % ceiling, the fire proceeds.
			await pi.fire("turn_end", { type: "turn_end", turnIndex: 6 }, ctx);
			const [second] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), prefix: inRunPrefix(), isSplitTurn: true, tokensBefore: 118_000 }),
				ctx,
			);
			const summary = summaryOf(second);
			assert.ok(notifications.some((n) => /deferral ceiling reached/.test(n.msg)));
			await pi.fire(
				"session_compact",
				{ type: "session_compact", compactionEntry: { summary }, fromExtension: true, reason: "threshold", willRetry: false },
				ctx,
			);
			const rows = await readLedger(home);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].trigger, "threshold");
			assert.equal(rows[0].inRun, true);
			assert.equal(rows[0].deferrals, 1);
			assert.equal(rows[0].tokensBefore, 118_000);
			assert.equal(phase.deferralCount(sessionId), 0, "commit resets the counter after the row is built");
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});

test("post-run fire: fan-out defer, then an overflow commit records inRun=false and the carried deferral", async () => {
	await withUserSettings(IN_RUN_ON, async (cwd, home) => {
		const sessionId = "postrun-overflow";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx } = makeCtx(cwd, sessionId);
			await enterRun(pi, ctx);
			await pi.fire("agent_end", { type: "agent_end", messages: [] }, ctx);
			assert.equal(phase.agentRunActive(sessionId), false);

			// A leaked in-flight subagent id (a tool executor that threw before
			// its end event; persists for the session) defers at this post-run fire.
			phase.subagentStarted(sessionId, "tc-fanout");
			const [deferred] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), tokensBefore: 114_688 }),
				ctx,
			);
			assert.deepEqual(deferred, { cancel: true });
			phase.subagentEnded(sessionId, "tc-fanout");

			// Overflow recovery is never vetoed and commits post-run.
			const [result] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), tokensBefore: 130_000, reason: "overflow" }),
				ctx,
			);
			const summary = summaryOf(result);
			await pi.fire(
				"session_compact",
				{ type: "session_compact", compactionEntry: { summary }, fromExtension: true, reason: "overflow", willRetry: true },
				ctx,
			);
			const rows = await readLedger(home);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].trigger, "overflow");
			assert.equal(rows[0].inRun, false);
			assert.equal(rows[0].isSplitTurn, false);
			assert.equal(rows[0].deferrals, 1, "the in-run-era deferral carries over to the post-run commit");
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});

test("agent_settled closes the bracket when agent_end never arrived", async () => {
	await withUserSettings({ mode: "hybrid" }, async (cwd) => {
		const sessionId = "settled-backstop";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx } = makeCtx(cwd, sessionId);
			await enterRun(pi, ctx);
			assert.equal(phase.agentRunActive(sessionId), true);
			await pi.fire("agent_settled", { type: "agent_settled" }, ctx);
			assert.equal(phase.agentRunActive(sessionId), false);
		} finally {
			phase.clearSession(sessionId);
		}
	});
});

test("a failed attempt's pending slot and snapshot are dropped, never inherited by a later commit", async () => {
	await withUserSettings({ mode: "llm-only-with-dump" }, async (cwd, home) => {
		const sessionId = "stale-pending";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx } = makeCtx(cwd, sessionId);
			await enterRun(pi, ctx);

			// Attempt 1 stashes (llm-only path) and captures a snapshot, then
			// pi aborts the compaction after the hook.
			const [first] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), tokensBefore: 70_000 }),
				ctx,
			);
			assert.equal(first, undefined, "llm-only falls through");
			assert.ok(snapshotStore.size() >= 1);
			await pi.fire(
				"session_compact_failed",
				{ type: "session_compact_failed", reason: "threshold", aborted: true, willRetry: false, fromExtension: false, errorMessage: "aborted" },
				ctx,
			);
			assert.equal(snapshotStore.take(sessionId), undefined, "failed attempt drops the snapshot");
			// The failed attempt is recorded (ADR-0163) — one row, from the slot.
			const failed = await readFailedRows(home);
			assert.equal(failed.length, 1);
			assert.equal(failed[0].stage, "post-dispatch");
			assert.equal(failed[0].tokensBefore, 70_000);
			assert.equal(failed[0].aborted, true);
			// A commit with no live attempt writes nothing (the stale slot is gone).
			await pi.fire(
				"session_compact",
				{ type: "session_compact", compactionEntry: { summary: "orphan" }, fromExtension: false, reason: "threshold", willRetry: false },
				ctx,
			);
			assert.equal((await readLedger(home)).length, 1, "the orphan commit adds no row");

			// Attempt 2 owns the slot: its row carries its own tokensBefore.
			await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), tokensBefore: 90_000 }),
				ctx,
			);
			await pi.fire(
				"session_compact",
				{ type: "session_compact", compactionEntry: { summary: "x".repeat(400) }, fromExtension: false, reason: "threshold", willRetry: false },
				ctx,
			);
			const rows = (await readLedger(home)).filter((r) => !("kind" in r));
			assert.equal(rows.length, 1);
			assert.equal(rows[0].tokensBefore, 90_000);
			assert.equal(rows[0].path, "llm-only");
			assert.equal(rows[0].inRun, true);
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});

test("an aborted run signal at commit skips the archive with a warning, ledger row intact", async () => {
	await withUserSettings({ mode: "hybrid" }, async (cwd, home) => {
		const sessionId = "abort-skip";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx, notifications } = makeCtx(cwd, sessionId);
			await enterRun(pi, ctx);
			const [result] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), prefix: inRunPrefix(), isSplitTurn: true }),
				ctx,
			);
			const summary = summaryOf(result);
			// ctx.signal is the live agent-run signal; the user aborted the run
			// right after the in-run commit.
			const aborted = new AbortController();
			aborted.abort();
			await pi.fire(
				"session_compact",
				{ type: "session_compact", compactionEntry: { summary }, fromExtension: true, reason: "threshold", willRetry: false },
				{ ...(ctx as object), signal: aborted.signal },
			);
			const rows = await readLedger(home);
			assert.equal(rows.length, 1, "the ledger row is appended before the archive decision");
			const warn = notifications.find((n) => n.kind === "warning" && /archive skipped for this checkpoint/.test(n.msg));
			assert.ok(warn, `expected the abort-skip warning; got ${JSON.stringify(notifications)}`);
			await assert.rejects(readArchives(home, sessionId), "no archive directory is created for a skipped write");
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});

// On pinned pi both emit sites pass the same `reason` to session_before_compact
// and session_compact for one compaction, so the override below cannot differ
// from the stashed value at runtime; the test pins the precedence rule
// defensively, it is not runtime evidence of a divergence.
test("an unrecognized reason omits trigger; session_compact's own reason wins over the stashed one", async () => {
	await withUserSettings({ mode: "hybrid" }, async (cwd, home) => {
		const sessionId = "trigger-vocab";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx } = makeCtx(cwd, sessionId);

			const [r1] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), reason: "someday-new-reason" }),
				ctx,
			);
			await pi.fire("session_compact", { type: "session_compact", compactionEntry: { summary: summaryOf(r1) } }, ctx);

			const [r2] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), reason: "threshold" }),
				ctx,
			);
			await pi.fire(
				"session_compact",
				{ type: "session_compact", compactionEntry: { summary: summaryOf(r2) }, reason: "manual" },
				ctx,
			);
			const rows = await readLedger(home);
			assert.equal(rows.length, 2);
			assert.equal(rows[0].trigger, undefined);
			assert.equal(rows[0].inRun, false);
			assert.equal(rows[1].trigger, "manual");
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});

// -----------------------------------------------------------------------------
// Failed-attempt ledger rows (#1139, ADR-0163)
// -----------------------------------------------------------------------------

test("failed attempt after dispatch: one compaction_failed row carrying the slot's fields, then no inheritance", async () => {
	await withUserSettings({ mode: "hybrid" }, async (cwd, home) => {
		const sessionId = "fail-post";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx, notifications } = makeCtx(cwd, sessionId);
			await enterRun(pi, ctx);
			await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), prefix: inRunPrefix(), isSplitTurn: true, tokensBefore: 91_000 }),
				ctx,
			);
			await pi.fire(
				"session_compact_failed",
				{
					type: "session_compact_failed",
					reason: "threshold",
					aborted: false,
					willRetry: false,
					fromExtension: true,
					errorMessage: "Auto-compaction failed: boom\u001b[31m!",
				},
				ctx,
			);
			const rows = await readLedger(home);
			assert.equal(rows.length, 1);
			const row = rows[0] as unknown as CompactionFailedRecord;
			assert.equal(row.kind, "compaction_failed");
			assert.equal(row.stage, "post-dispatch");
			assert.equal(row.trigger, "threshold");
			assert.equal(row.aborted, false);
			assert.equal(row.willRetry, false);
			assert.equal(row.fromExtension, true);
			assert.equal(row.errorMessage, "Auto-compaction failed: boom?[31m!");
			assert.equal(row.inRun, true);
			assert.equal(row.deferrals, 0);
			assert.equal(row.mode, "hybrid");
			assert.equal(row.path, "deterministic");
			assert.equal(row.tokensBefore, 91_000);
			assert.equal(row.isSplitTurn, true);
			assert.equal(typeof row.latencyMs, "number");
			assert.equal(row.model, "omlx/test");
			assert.ok(!("costBasis" in row), "failed rows carry no cost basis");
			assert.equal(snapshotStore.take(sessionId), undefined, "snapshot dropped with the slot");
			assert.ok(!notifications.some((n) => n.kind === "warning"), JSON.stringify(notifications));

			// A later commit does not inherit the failed attempt's slot.
			await pi.fire(
				"session_compact",
				{ type: "session_compact", compactionEntry: { summary: "orphan" }, fromExtension: false, reason: "threshold", willRetry: false },
				ctx,
			);
			assert.equal((await readLedger(home)).length, 1, "no committed row without a live attempt");
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});

test("failed attempt with no preceding hook run: a pre-dispatch row with the event's fields only", async () => {
	await withUserSettings({ mode: "hybrid" }, async (cwd, home) => {
		const sessionId = "fail-pre";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx } = makeCtx(cwd, sessionId);
			// Overflow recovery already attempted: pi fires the failure without a
			// session_before_compact for this attempt.
			await pi.fire(
				"session_compact_failed",
				{
					type: "session_compact_failed",
					reason: "overflow",
					aborted: false,
					willRetry: false,
					fromExtension: false,
					errorMessage: "Context overflow recovery failed after one compact-and-retry attempt.",
				},
				ctx,
			);
			const rows = await readFailedRows(home);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].stage, "pre-dispatch");
			assert.equal(rows[0].trigger, "overflow");
			assert.equal(rows[0].inRun, false);
			assert.equal(rows[0].path, undefined);
			assert.equal(rows[0].tokensBefore, undefined);
			assert.equal(rows[0].latencyMs, undefined);
			assert.match(rows[0].errorMessage ?? "", /^Context overflow recovery failed/);
		} finally {
			phase.clearSession(sessionId);
		}
	});
});

test("a foreign cancel before our hook ran still records a pre-dispatch aborted row; our own veto does not", async () => {
	await withUserSettings(IN_RUN_ON, async (cwd, home) => {
		const sessionId = "fail-veto";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx } = makeCtx(cwd, sessionId);
			// Our own deferral (mid-phase, timing on): cancel, then pi's failure event → no row.
			await pi.fire("agent_start", { type: "agent_start" }, ctx);
			phase.publishTaskType(sessionId, "code-edit");
			await pi.fire("turn_end", { type: "turn_end", turnIndex: 5 }, ctx);
			const [veto] = await pi.fire(
				"session_before_compact",
				makeEvent({ messages: toolDenseHistory(), tokensBefore: 114_688 }),
				ctx,
			);
			assert.deepEqual(veto, { cancel: true });
			const cancelled = { type: "session_compact_failed", reason: "threshold", aborted: true, willRetry: false, fromExtension: false };
			await pi.fire("session_compact_failed", cancelled, ctx);
			await assert.rejects(fs.readFile(eventsLogPath(join(home, ".pi", "agent")), "utf8"), "own veto writes no row");

			// The same failure event with no hook run of ours (an earlier extension
			// cancelled first): the veto flag was consumed, so this is recorded.
			await pi.fire("session_compact_failed", cancelled, ctx);
			const rows = await readFailedRows(home);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].stage, "pre-dispatch");
			assert.equal(rows[0].aborted, true);
			assert.equal(rows[0].deferrals, 1, "the deferral counter is read, not reset");
		} finally {
			phase.clearSession(sessionId);
		}
	});
});

test("events.enabled=false suppresses failed-attempt rows too", async () => {
	await withUserSettings({ mode: "hybrid", events: { enabled: false } }, async (cwd, home) => {
		const sessionId = "fail-disabled";
		phase.clearSession(sessionId);
		try {
			const pi = makeFakePi();
			await factory(pi as never);
			const { ctx } = makeCtx(cwd, sessionId);
			await pi.fire("session_before_compact", makeEvent({ messages: toolDenseHistory() }), ctx);
			await pi.fire(
				"session_compact_failed",
				{ type: "session_compact_failed", reason: "manual", aborted: false, willRetry: false, fromExtension: false, errorMessage: "x" },
				ctx,
			);
			await assert.rejects(fs.readFile(eventsLogPath(join(home, ".pi", "agent")), "utf8"));
		} finally {
			phase.clearSession(sessionId);
			snapshotStore.clear(sessionId);
		}
	});
});
