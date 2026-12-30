/**
 * Tests for the per-compaction metrics ledger (#838, ADR-0151).
 *
 * Unit level: buildEventRecord cost math (zero/reported/derived bases, counterfactual),
 * policy-tag normalization, appendEvent JSONL round-trip against an injected
 * agentDir. Integration level: the index.ts hand-off — session_before_compact
 * stashes, session_compact appends — exercised through the extension factory
 * with HOME pointed at a temp dir (POSIX os.homedir() honors $HOME), so the
 * real operator ledger is never touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	__internal,
	appendEvent,
	buildEventRecord,
	buildFailedRecord,
	eventsLogPath,
	policyTag,
	type CompactionEventRecord,
	type PendingEvent,
} from "../lib/events.ts";
import factory from "../index.ts";

function pending(over: Partial<PendingEvent> = {}): PendingEvent {
	return {
		sessionId: "sess-1",
		mode: "hybrid",
		path: "fallthrough",
		tokensBefore: 100_000,
		model: "coding-workhorse",
		provider: "omlx",
		rates: { inputPerMTok: 1.0, outputPerMTok: 5.0 },
		t0: 1_000,
		...over,
	};
}

test("events: policyTag normalizes empty/missing to 'untagged' and caches per process", () => {
	__internal.resetPolicyTagCache();
	assert.equal(policyTag({}), "untagged");
	// Cached: a later env change must not fork the label mid-process.
	assert.equal(policyTag({ TOKEN_METER_POLICY_TAG: "late" }), "untagged");
	__internal.resetPolicyTagCache();
	assert.equal(policyTag({ TOKEN_METER_POLICY_TAG: "  compact-a/b  " }), "compact-a/b");
	__internal.resetPolicyTagCache();
});

test("events: eventsLogPath lands in the extension namespace", () => {
	assert.equal(
		eventsLogPath("/tmp/agent"),
		join("/tmp/agent", "extensions", "compaction-optimizer", "events.jsonl"),
	);
});

test("events: deterministic record — costBasis zero, counterfactual from own summary size", () => {
	const rec = buildEventRecord({
		pending: pending({
			path: "deterministic",
			mode: "deterministic",
			rung: "full",
			summaryTokens: 4_000,
		}),
		now: 1_250,
		ts: "2026-07-21T00:00:00.000Z",
		policy: "untagged",
	});
	assert.equal(rec.costBasis, "zero");
	assert.equal(rec.costUSD, 0);
	// 100K in × $1/MTok + 4K out × $5/MTok = 0.10 + 0.02 = 0.12
	assert.equal(rec.counterfactualDefaultCostUSD, 0.12);
	assert.equal(rec.latencyMs, 250);
	assert.equal(rec.rung, "full");
	assert.equal(rec.summaryTokens, 4_000);
	assert.deepEqual(rec.components, {
		summaryTokensEst: 4_000,
		inputPerMTok: 1.0,
		outputPerMTok: 5.0,
	});
});

test("events: fallthrough record — derived cost from committed summary, no counterfactual", () => {
	const rec = buildEventRecord({
		pending: pending({ reason: "tool-call-ratio-low" }),
		committedSummaryTokens: 2_000,
		now: 61_000,
		ts: "2026-07-21T00:00:00.000Z",
		policy: "compact-default",
	});
	assert.equal(rec.costBasis, "derived");
	// 100K × $1/MTok + 2K × $5/MTok = 0.10 + 0.01 = 0.11 — the derived figure
	// IS the default path's (upper-bound) actual; no separate counterfactual.
	assert.equal(rec.costUSD, 0.11);
	assert.equal(rec.counterfactualDefaultCostUSD, undefined);
	assert.equal(rec.reason, "tool-call-ratio-low");
	assert.equal(rec.summaryTokens, 2_000);
	assert.equal(rec.latencyMs, 60_000);
});

test("events: committed usage takes precedence over derived cost", () => {
	const rec = buildEventRecord({
		pending: pending({ reason: "too-many-tokens" }),
		committedSummaryTokens: 2_000,
		committedUsage: {
			input: 40_000,
			output: 1_500,
			cacheRead: 55_000,
			cacheWrite: 500,
			totalTokens: 97_000,
			cost: {
				input: 0.04,
				output: 0.0075,
				cacheRead: 0.0055,
				cacheWrite: 0.001,
				total: 0.054,
			},
		},
		now: 61_000,
		ts: "2026-09-02T00:00:00.000Z",
		policy: "compact-reported",
	});
	assert.equal(rec.costBasis, "reported");
	assert.equal(rec.costUSD, 0.054);
	assert.deepEqual(rec.usage, {
		input: 40_000,
		output: 1_500,
		cacheRead: 55_000,
		cacheWrite: 500,
		totalTokens: 97_000,
	});
	assert.equal(rec.counterfactualDefaultCostUSD, undefined);
});

test("events: deterministic path ignores unexpected committed usage", () => {
	const rec = buildEventRecord({
		pending: pending({ path: "deterministic", summaryTokens: 100 }),
		committedUsage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
		},
		now: 1_001,
		ts: "t",
		policy: "p",
	});
	assert.equal(rec.costBasis, "zero");
	assert.equal(rec.costUSD, 0);
	assert.equal(rec.usage, undefined);
});

test("events: malformed committed usage falls back to derived cost", () => {
	const valid = {
		input: 40_000,
		output: 1_500,
		cacheRead: 55_000,
		cacheWrite: 500,
		totalTokens: 97_000,
		cost: { input: 0.04, output: 0.0075, cacheRead: 0.0055, cacheWrite: 0.001, total: 0.054 },
	};
	const malformed: unknown[] = [
		{ ...valid, input: -1 },
		{ ...valid, input: 1n },
		{ ...valid, cost: { ...valid.cost, total: -0.01 } },
		{ ...valid, cost: { ...valid.cost, total: Number.MAX_VALUE } },
		{ ...valid, cost: null },
		{ cost: { total: Number.NaN } },
		new Proxy(valid, { get: () => { throw new Error("hostile accessor"); } }),
	];
	for (const committedUsage of malformed) {
		const rec = buildEventRecord({
			pending: pending(),
			committedSummaryTokens: 2_000,
			committedUsage,
			now: 1_001,
			ts: "t",
			policy: "p",
		});
		assert.equal(rec.costBasis, "derived");
		assert.equal(rec.costUSD, 0.11);
		assert.equal(rec.usage, undefined);
	}
});

test("events: deterministic summaryTokens takes precedence over committed estimate", () => {
	const rec = buildEventRecord({
		pending: pending({ path: "deterministic", summaryTokens: 3_000 }),
		committedSummaryTokens: 9_999,
		now: 1_001,
		ts: "t",
		policy: "p",
	});
	assert.equal(rec.summaryTokens, 3_000);
});

test("events: missing rates — no cost fields on derived paths, costUSD 0 on deterministic", () => {
	const noRates = buildEventRecord({
		pending: pending({ rates: undefined }),
		committedSummaryTokens: 2_000,
		now: 1_001,
		ts: "t",
		policy: "p",
	});
	assert.equal(noRates.costUSD, undefined);
	assert.equal(noRates.components, undefined);
	const det = buildEventRecord({
		pending: pending({ path: "deterministic", rates: undefined, summaryTokens: 10 }),
		now: 1_001,
		ts: "t",
		policy: "p",
	});
	assert.equal(det.costUSD, 0);
});

test("events: latency never negative; round6 keeps micro-dollar precision", () => {
	const rec = buildEventRecord({
		pending: pending({ t0: 5_000 }),
		committedSummaryTokens: 1,
		now: 4_000, // clock skew — clamp, don't go negative
		ts: "t",
		policy: "p",
	});
	assert.equal(rec.latencyMs, 0);
	assert.equal(__internal.round6(0.1234567891), 0.123457);
	assert.equal(__internal.usd(Number.NaN, 1), 0);
});

test("events: appendEvent JSONL round-trip against an injected agentDir", async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), "compopt-events-"));
	try {
		const rec = buildEventRecord({
			pending: pending({ path: "llm-only", mode: "llm-only-with-dump" }),
			committedSummaryTokens: 500,
			now: 2_000,
			ts: "2026-07-21T01:00:00.000Z",
			policy: "untagged",
		});
		await appendEvent(rec, dir);
		const file = eventsLogPath(dir);
		assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
		await fs.chmod(file, 0o644);
		await appendEvent(rec, dir);
		assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
		const lines = (await fs.readFile(eventsLogPath(dir), "utf8"))
			.trim()
			.split("\n");
		assert.equal(lines.length, 2);
		const parsed = JSON.parse(lines[0]) as CompactionEventRecord;
		assert.equal(parsed.path, "llm-only");
		assert.equal(parsed.costBasis, "derived");
		assert.equal(parsed.tokensBefore, 100_000);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("events: buildFailedRecord — post-dispatch copies the slot, pre-dispatch does not; error text is scrubbed and capped", () => {
	const post = buildFailedRecord({
		sessionId: "sess-1",
		pending: pending({ trigger: "threshold", inRun: true, deferrals: 2, isSplitTurn: false, rung: "full", reason: "tool-call-dense" }),
		event: { reason: "bogus", aborted: false, willRetry: true, fromExtension: false, errorMessage: "line1\nline2" },
		// Live readings are ignored post-dispatch: the slot's inRun/deferrals win.
		inRun: false,
		deferrals: 9,
		now: 1_250,
		ts: "t",
		policy: "p",
	});
	assert.deepEqual(post, {
		kind: "compaction_failed",
		ts: "t",
		sessionId: "sess-1",
		policy: "p",
		stage: "post-dispatch",
		aborted: false,
		willRetry: true,
		fromExtension: false,
		inRun: true,
		deferrals: 2,
		trigger: "threshold",
		errorMessage: "line1?line2",
		mode: "hybrid",
		path: "fallthrough",
		reason: "tool-call-dense",
		rung: "full",
		tokensBefore: 100_000,
		latencyMs: 250,
		model: "coding-workhorse",
		provider: "omlx",
		isSplitTurn: false,
	});
	const pre = buildFailedRecord({
		sessionId: "sess-1",
		event: { reason: "overflow", aborted: "yes", errorMessage: "e".repeat(600) },
		inRun: false,
		deferrals: 0,
		now: 0,
		ts: "t",
		policy: "p",
	});
	assert.equal(pre.stage, "pre-dispatch");
	assert.equal(pre.trigger, "overflow");
	assert.equal(pre.aborted, false, "non-boolean aborted coerces to false");
	assert.equal(pre.willRetry, false);
	assert.equal(pre.fromExtension, false);
	assert.equal(pre.errorMessage?.length, 512, "cap is inclusive of the marker");
	assert.match(pre.errorMessage ?? "", /…$/);
	assert.ok(!("path" in pre) && !("tokensBefore" in pre) && !("latencyMs" in pre));
	// Round-trips through appendEvent like a committed row.
	assert.equal((JSON.parse(JSON.stringify(pre)) as { kind: string }).kind, "compaction_failed");
});

// ---------------------------------------------------------------------------
// Integration: factory-level hand-off (before_compact stash → compact append).
// ---------------------------------------------------------------------------

interface FakePi {
	handlers: Map<string, ((event: unknown, ctx: unknown) => Promise<unknown>)[]>;
	on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => void;
	fire: (name: string, event: unknown, ctx: unknown) => Promise<unknown[]>;
}

function makeFakePi(): FakePi {
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<unknown>)[]>();
	return {
		handlers,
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

function asstTool(name: string, id: string): unknown {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: {} }],
		timestamp: 2,
	};
}
function toolRes(name: string, id: string): unknown {
	return { role: "toolResult", toolName: name, toolCallId: id, content: "ok", timestamp: 3 };
}

function makeEvent(messages: unknown[]): unknown {
	return {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "entry-1",
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 50_000,
			previousSummary: undefined,
			fileOps: { read: new Set(["src/a.ts"]), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		},
		branchEntries: [],
		customInstructions: undefined,
		signal: new AbortController().signal,
	};
}

function makeCtx(cwd: string, sessionId: string): unknown {
	return {
		cwd,
		ui: { notify: () => undefined },
		sessionManager: { getSessionId: () => sessionId, isPersisted: () => false },
		model: {
			id: "test-model",
			provider: "test-prov",
			contextWindow: 131_072,
			cost: { input: 2.0, output: 10.0 },
		},
		signal: undefined,
	};
}

/**
 * Run `fn` with HOME (and the archive default root, which derives from it)
 * pointed at a temp dir so the ledger and archive writes stay isolated.
 */
async function withTempHome<T>(
	modeSettings: Record<string, unknown>,
	fn: (cwd: string, home: string) => Promise<T>,
): Promise<T> {
	const home = await fs.mkdtemp(join(tmpdir(), "compopt-events-home-"));
	const cwd = join(home, "proj");
	const piDir = join(cwd, ".pi");
	await fs.mkdir(piDir, { recursive: true });
	await fs.writeFile(
		join(piDir, "settings.json"),
		JSON.stringify({ extensionSettings: { compactionOptimizer: modeSettings } }),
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

function ledgerPathUnder(home: string): string {
	return eventsLogPath(join(home, ".pi", "agent"));
}

test("integration: deterministic compaction appends a zero-basis record at commit", async () => {
	await withTempHome({ mode: "deterministic" }, async (cwd, home) => {
		const pi = makeFakePi();
		await factory(pi as never);
		const ctx = makeCtx(cwd, "evt-sess-det");
		const [result] = await pi.fire(
			"session_before_compact",
			makeEvent([asstTool("bash", "t1"), toolRes("bash", "t1")]),
			ctx,
		);
		assert.ok((result as { compaction?: unknown })?.compaction, "deterministic return");
		// No ledger line before commit.
		await assert.rejects(fs.readFile(ledgerPathUnder(home), "utf8"));
		const summary = (result as { compaction: { summary: string } }).compaction.summary;
		await pi.fire("session_compact", { compactionEntry: { summary } }, ctx);
		const lines = (await fs.readFile(ledgerPathUnder(home), "utf8")).trim().split("\n");
		assert.equal(lines.length, 1);
		const rec = JSON.parse(lines[0]) as CompactionEventRecord;
		assert.equal(rec.path, "deterministic");
		assert.equal(rec.costBasis, "zero");
		assert.equal(rec.costUSD, 0);
		assert.equal(rec.sessionId, "evt-sess-det");
		assert.equal(rec.tokensBefore, 50_000);
		assert.equal(rec.model, "test-model");
		assert.ok((rec.counterfactualDefaultCostUSD ?? 0) > 0, "counterfactual priced");
		assert.ok((rec.summaryTokens ?? 0) > 0);
	});
});

test("integration: llm-only compaction appends a derived-basis record from the committed summary", async () => {
	await withTempHome({ mode: "llm-only-with-dump" }, async (cwd, home) => {
		const pi = makeFakePi();
		await factory(pi as never);
		const ctx = makeCtx(cwd, "evt-sess-llm");
		const [result] = await pi.fire(
			"session_before_compact",
			makeEvent([asstTool("bash", "t1"), toolRes("bash", "t1")]),
			ctx,
		);
		assert.equal(result, undefined, "llm-only falls through");
		// pi's summarizer would run here; simulate the committed entry.
		const committed = "x".repeat(8_000); // ⇒ 2000 estimated tokens
		await pi.fire("session_compact", { compactionEntry: { summary: committed } }, ctx);
		const rec = JSON.parse(
			(await fs.readFile(ledgerPathUnder(home), "utf8")).trim(),
		) as CompactionEventRecord;
		assert.equal(rec.path, "llm-only");
		assert.equal(rec.costBasis, "derived");
		assert.equal(rec.summaryTokens, 2_000);
		// 50K × $2/MTok + 2K × $10/MTok = 0.10 + 0.02 = 0.12 (upper bound).
		assert.equal(rec.costUSD, 0.12);
		assert.equal(rec.counterfactualDefaultCostUSD, undefined);
	});
});

test("integration: llm-only compaction records committed reported usage", async () => {
	await withTempHome({ mode: "llm-only-with-dump" }, async (cwd, home) => {
		const pi = makeFakePi();
		await factory(pi as never);
		const ctx = makeCtx(cwd, "evt-sess-reported");
		const [result] = await pi.fire(
			"session_before_compact",
			makeEvent([asstTool("bash", "t1"), toolRes("bash", "t1")]),
			ctx,
		);
		assert.equal(result, undefined, "llm-only falls through");
		const reads = new Map<string, number>();
		function oneReadProxy<T extends object>(target: T, prefix: string): T {
			return new Proxy(target, {
				get(proxyTarget, property, receiver) {
					const key = `${prefix}.${String(property)}`;
					const count = (reads.get(key) ?? 0) + 1;
					reads.set(key, count);
					if (count > 1) throw new Error(`re-read ${key}`);
					return Reflect.get(proxyTarget, property, receiver) as unknown;
				},
			});
		}
		const cost = oneReadProxy(
			{ input: 0.09, output: 0.012, cacheRead: 0.001, cacheWrite: 0, total: 0.103 },
			"cost",
		);
		const usage = oneReadProxy(
			{
				input: 45_000,
				output: 1_200,
				cacheRead: 4_000,
				cacheWrite: 0,
				cacheWrite1h: 75,
				reasoning: 300,
				totalTokens: 50_200,
				cost,
			},
			"usage",
		);
		await pi.fire(
			"session_compact",
			{ compactionEntry: { summary: "reported summary", usage } },
			ctx,
		);
		const rec = JSON.parse(
			(await fs.readFile(ledgerPathUnder(home), "utf8")).trim(),
		) as CompactionEventRecord;
		assert.equal(rec.path, "llm-only");
		assert.equal(rec.costBasis, "reported");
		assert.equal(rec.costUSD, 0.103);
		assert.deepEqual(rec.usage, {
			input: 45_000,
			output: 1_200,
			cacheRead: 4_000,
			cacheWrite: 0,
			cacheWrite1h: 75,
			reasoning: 300,
			totalTokens: 50_200,
		});
		for (const key of [
			"usage.input",
			"usage.output",
			"usage.cacheRead",
			"usage.cacheWrite",
			"usage.cacheWrite1h",
			"usage.reasoning",
			"usage.totalTokens",
			"usage.cost",
			"cost.input",
			"cost.output",
			"cost.cacheRead",
			"cost.cacheWrite",
			"cost.total",
		]) {
			assert.equal(reads.get(key), 1, `${key} is snapshotted exactly once`);
		}
	});
});

test("integration: malformed usage preserves the derived ledger row", async () => {
	await withTempHome({ mode: "llm-only-with-dump" }, async (cwd, home) => {
		const pi = makeFakePi();
		await factory(pi as never);
		const ctx = makeCtx(cwd, "evt-sess-malformed");
		await pi.fire(
			"session_before_compact",
			makeEvent([asstTool("bash", "t1"), toolRes("bash", "t1")]),
			ctx,
		);
		const usage = new Proxy(
			{},
			{ get: () => { throw new Error("hostile accessor"); } },
		);
		await pi.fire(
			"session_compact",
			{ compactionEntry: { summary: "x".repeat(8_000), usage } },
			ctx,
		);
		const rec = JSON.parse(
			(await fs.readFile(ledgerPathUnder(home), "utf8")).trim(),
		) as CompactionEventRecord;
		assert.equal(rec.costBasis, "derived");
		assert.equal(rec.costUSD, 0.12);
		assert.equal(rec.usage, undefined);
	});
});

test("integration: throwing compactionEntry usage getter preserves the derived row", async () => {
	await withTempHome({ mode: "llm-only-with-dump" }, async (cwd, home) => {
		const pi = makeFakePi();
		await factory(pi as never);
		const ctx = makeCtx(cwd, "evt-sess-entry-getter");
		await pi.fire(
			"session_before_compact",
			makeEvent([asstTool("bash", "t1"), toolRes("bash", "t1")]),
			ctx,
		);
		const compactionEntry = Object.defineProperty(
			{ summary: "x".repeat(8_000) },
			"usage",
			{ get: () => { throw new Error("hostile entry usage getter"); } },
		);
		await pi.fire("session_compact", { compactionEntry }, ctx);
		const rec = JSON.parse(
			(await fs.readFile(ledgerPathUnder(home), "utf8")).trim(),
		) as CompactionEventRecord;
		assert.equal(rec.costBasis, "derived");
		assert.equal(rec.costUSD, 0.12);
		assert.equal(rec.summaryTokens, 2_000);
	});
});

test("integration: events.enabled=false suppresses the ledger entirely", async () => {
	await withTempHome(
		{ mode: "deterministic", events: { enabled: false } },
		async (cwd, home) => {
			const pi = makeFakePi();
			await factory(pi as never);
			const ctx = makeCtx(cwd, "evt-sess-off");
			const [result] = await pi.fire(
				"session_before_compact",
				makeEvent([asstTool("bash", "t1"), toolRes("bash", "t1")]),
				ctx,
			);
			const summary = (result as { compaction: { summary: string } }).compaction.summary;
			await pi.fire("session_compact", { compactionEntry: { summary } }, ctx);
			await assert.rejects(
				fs.readFile(ledgerPathUnder(home), "utf8"),
				/ENOENT/,
				"no ledger when disabled",
			);
		},
	);
});

test("integration: cancelled (deferred) compaction leaves no pending row on a later commit", async () => {
	await withTempHome({ mode: "deterministic" }, async (cwd, home) => {
		const pi = makeFakePi();
		await factory(pi as never);
		const ctx = makeCtx(cwd, "evt-sess-cancel");
		// A session_compact with NO prior before_compact stash: nothing appended.
		await pi.fire("session_compact", { compactionEntry: { summary: "s" } }, ctx);
		await assert.rejects(fs.readFile(ledgerPathUnder(home), "utf8"), /ENOENT/);
	});
});
