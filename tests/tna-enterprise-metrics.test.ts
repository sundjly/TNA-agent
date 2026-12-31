import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { computeMetrics, type MetricItem } from "../src/tna/api/metrics.ts";
import { adoption, missedIrreversible } from "../src/tna/api/metrics/signals.ts";
import { TnaDb } from "../src/tna/db.ts";
import { AdminAudit } from "../src/tna/enterprise/audit.ts";
import { type Baseline, type BaselineRecord, BaselineStore, calibratePoints, parseBaseline, summarizeBaseline } from "../src/tna/enterprise/baseline.ts";
import { hoursWithin, type OutsideTime, OutsideTimes } from "../src/tna/enterprise/outside-time.ts";
import { billCsv, BudgetAlerts, computeBill } from "../src/tna/enterprise/billing.ts";
import { parseCsv, toCsv } from "../src/tna/enterprise/csv.ts";
import { monthRange, sampleOf, SizeReviews } from "../src/tna/enterprise/sizing.ts";
import type { Ctx, Task, TaskEvent, TaskEventBody } from "../src/tna/types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ALICE: Ctx = { tenantId: "t", actor: { kind: "human", id: "alice" } };

function task(id: string, patch: Partial<Task> & { releasedAt?: number } = {}): Task {
	return {
		tenantId: "t", id, kind: "requirement", size: "M", taskType: "x", project: "p", title: id, intent: { goal: id, utteranceRefs: [] }, state: "accepted",
		relations: { children: [], dependsOn: [], related: [] }, ownership: { delegator: "a", reviewers: [], executor: "agent:m", watchers: [] },
		usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 }, submissions: 1, escapedDefects: 0, createdAt: 0, enteredAt: { accepted: DAY }, ...(patch.releasedAt === undefined ? {} : { releasedHow: "command" }), ...patch,
	} as Task;
}
let gseq = 0;
const event = (taskId: string, at: number, body: unknown, kind: "human" | "system" | "policy" = "system", id = "x"): TaskEvent =>
	({ tenantId: "t", taskId, seq: ++gseq, gseq, at, actor: { kind, id }, body: body as TaskEventBody, prevHash: "", hash: "" });
const attention = (id: string, at: number, ms: number) => event(id, at, { type: "attention.recorded", actor: "a", surface: "review", ms }, "human");
const byId = (items: MetricItem[]) => Object.fromEntries(items.map((i) => [i.id, i])) as Record<string, MetricItem>;
const triple = (i: MetricItem) => [i.numerator, i.denominator, i.value];

const HEAD = "id,proposed_at,released_at,size,escaped_defects,hours_dev,hours_pm";

describe("基线校准", () => {
	test("CSV：带引号的字段、角色工时；按规模档算出每点工时、周期中位数与逃逸率", () => {
		const records = parseBaseline("csv", `\uFEFF${HEAD}\r\n"需求,甲",2025-01-01,2025-01-11,S,0,10,2\r\nB,2025-01-01,2025-01-21,s,1,20,4\r\nC,2025-01-01T00:00:00+08:00,2025-02-01T00:00:00+08:00,M,0,30,\r\n`);
		assert.equal(records[0]!.id, "需求,甲");
		assert.deepEqual(records[2]!.hours, { dev: 30, pm: 0 });
		const [all, s, m, l] = summarizeBaseline(records);
		assert.deepEqual([all!.samples, all!.points, all!.hours, all!.voah], [3, 5, 66, 5 / 66]);
		assert.deepEqual([s!.hoursPerPoint, s!.cycleMs, s!.escapedRate], [18, 15 * DAY, 0.5]);
		assert.equal(m!.hoursPerPoint, 10);
		assert.deepEqual([l!.samples, l!.voah, l!.cycleMs, l!.escapedRate], [0, null, null, null]);
	});

	test("有一行不对就整份拒绝并指出是哪条、为什么", () => {
		const bad = (rows: string, why: RegExp) => assert.throws(() => parseBaseline("csv", `${HEAD}\n${rows}`), why);
		bad("A,2025-01-01,2025-01-02,S,0,1,0\nA,2025-01-01,2025-01-02,S,0,1,0", /第 2 条记录：id 重复/);
		bad("A,2025-02-30,2025-03-02,S,0,1,0", /时间要写成/);
		bad("A,2025-01-01T10:00,2025-03-02,S,0,1,0", /时间要写成/);
		bad("A,2025-01-05,2025-01-02,S,0,1,0", /上线早于提出/);
		bad("A,2025-01-01,2025-01-02,XL,0,1,0", /规模只能是/);
		bad("A,2025-01-01,2025-01-02,S,0,-1,0", /工时必须是非负数/);
		bad("A,2025-01-01,2025-01-02,S,0,0,0", /工时合计为 0/);
		bad("A,2025-01-01,2025-01-02,S,1.5,1,0", /非负整数/);
		assert.throws(() => parseBaseline("csv", `${HEAD}\nA,2025-01-01,2025-01-03,S,0,1,0`, Date.parse("2025-01-02")), /上线时间在未来/);
		assert.throws(() => parseBaseline("csv", "id,size\nA,S"), /缺少列：proposed_at/);
		assert.throws(() => parseBaseline("csv", `${HEAD}\n"A,2025`), /引号/);
		assert.throws(() => parseBaseline("json", "{}"), /数组/);
	});

	test("版本递增、锁定留痕且不可再改；没锁定就没有现行基线", () => {
		const clock = { at: 1000, now() { return this.at++; } };
		const db = new TnaDb(":memory:", { clock });
		const audit = new AdminAudit(db);
		const store = new BaselineStore(db, audit);
		const records = parseBaseline("json", JSON.stringify([{ id: 1, proposedAt: "2025-01-01", releasedAt: "2025-01-03", size: "L", hours: { dev: 80 }, escapedDefects: 0 }]));
		assert.equal(store.import(ALICE, "p", records).version, 1);
		assert.equal(store.import(ALICE, "p", records).version, 2);
		assert.equal(store.current("t", "p"), undefined);
		const locked = store.lock(ALICE, "p", 1);
		assert.deepEqual([locked.lockedBy, locked.sufficient, store.current("t", "p")!.version], ["alice", false, 1]);
		assert.throws(() => store.lock(ALICE, "p", 1), /已经锁定/);
		assert.throws(() => db.run("UPDATE tna_baselines SET records='[]' WHERE version=2"), /不可改/);
		assert.throws(() => db.run("DELETE FROM tna_baselines"), /不可删/);
		assert.deepEqual(audit.list("t").map((e) => e.action), ["baseline.locked", "baseline.imported", "baseline.imported"]);
		assert.equal(store.current("other", "p"), undefined);
		db.close();
	});

	test("样本数按租户合计：各项目取现行版本；够 200 才算校准；锁定时记下上下文返工的起点", () => {
		const db = new TnaDb(":memory:");
		const store = new BaselineStore(db, new AdminAudit(db));
		const make = (n: number, mark = "a") => Array.from({ length: n }, (_, i): BaselineRecord => ({ id: `${mark}${i}`, size: "S", proposedAt: 1, releasedAt: 2, hours: { dev: 1 }, escapedDefects: 0 }));
		store.import(ALICE, "a", make(120));
		assert.deepEqual([store.lock(ALICE, "a", 1, { context: 3, attributed: 5 }).rework, store.current("t", "a")!.sufficient], [{ context: 3, attributed: 5 }, false]);
		store.import(ALICE, "b", make(80, "b"));
		// 只是导入、没锁定的不算
		assert.deepEqual([store.current("t", "a")!.tenantSamples, store.current("t", "a")!.sufficient], [120, false]);
		store.lock(ALICE, "b", 1);
		assert.deepEqual(["a", "b"].map((p) => [store.current("t", p)!.tenantSamples, store.current("t", p)!.sufficient]), [[200, true], [200, true]]);
		// 换成一份更小的现行版本，合计跟着变
		store.import(ALICE, "b", make(10, "b"));
		store.lock(ALICE, "b", 2);
		assert.deepEqual([store.current("t", "a")!.tenantSamples, store.current("t", "a")!.sufficient], [130, false]);
		// 同一份记录又导进一个项目：还是那 120 条；编号相同、时间不同的是另一条
		store.import(ALICE, "copy", make(120));
		store.lock(ALICE, "copy", 1);
		assert.deepEqual([store.current("t", "a")!.tenantSamples, store.current("t", "copy")!.tenantSamples], [130, 130]);
		store.import(ALICE, "b", make(80, "a").map((r) => ({ ...r, releasedAt: 3 })));
		store.lock(ALICE, "b", 3);
		assert.equal(store.current("t", "a")!.tenantSamples, 200);
		store.import({ ...ALICE, tenantId: "u" }, "a", make(1));
		assert.equal(store.list("u", "a")[0]!.tenantSamples, 1);
		db.close();
	});

	test("用历史工时校准点数：以 S 档中位工时为 1", () => {
		const rec = (id: string, size: "S" | "M" | "L", h: number): BaselineRecord => ({ id, size, proposedAt: 1, releasedAt: 2, hours: { dev: h }, escapedDefects: 0 });
		assert.deepEqual(calibratePoints([rec("a", "S", 10), rec("b", "M", 25), rec("c", "M", 35)]).map((r) => r.suggested), [1, 3, null]);
		assert.deepEqual(calibratePoints([rec("b", "M", 25)]).map((r) => r.suggested), [null, null, null]);
	});
});

describe("14 天观察期与按组报告", () => {
	const baseline: Baseline = {
		project: "p", version: 2, importedBy: "a", importedAt: 0, note: "", samples: 200, tenantSamples: 200, sufficient: true, roles: {},
		rows: summarizeBaseline(Array.from({ length: 200 }, (_, i): BaselineRecord => ({ id: String(i), size: "M", proposedAt: 0, releasedAt: 10 * DAY, hours: { dev: 30 }, escapedDefects: i < 20 ? 1 : 0 }))),
	};
	const now = 40 * DAY;
	const tasks = [
		task("old", { releasedAt: 20 * DAY, enteredAt: { accepted: 2 * DAY } }),
		// 验收早就满 14 天，但上线还不满：仍在观察
		task("fresh", { size: "L", releasedAt: 30 * DAY, enteredAt: { accepted: 3 * DAY } }),
		task("broken", { releasedAt: 5 * DAY, escapedDefects: 1 }),
		// 缺陷在观察期之后才出现：仍然算数
		task("late", { size: "S", releasedAt: 5 * DAY, escapedDefects: 1 }),
		task("other", { project: "q", size: "S" }),
		task("chore", { kind: "task", size: undefined as never }),
	];
	const defect = { type: "defect.escaped", description: "d", reportedBy: "a" };
	const events = [
		attention("old", DAY, HOUR), attention("fresh", DAY, 5 * HOUR), attention("broken", DAY, HOUR), attention("chore", DAY, HOUR), attention("other", DAY, HOUR),
		event("broken", 6 * DAY, defect, "human"), event("late", 20 * DAY, defect, "human"),
	];
	/** 按需求登记的一条系统外时间；接口不收 0 小时，这里用 0 只为分母好算 */
	const told = (taskId: string, hours = 0, project = "p"): OutsideTime => ({ id: `ot_${taskId}`, project, taskId, role: "pm", hours, source: "calendar", note: "", by: "a", at: DAY });
	const compute = (extra: Partial<Parameters<typeof computeMetrics>[0]> = {}) => computeMetrics({ tasks, events, manifests: [], now, baselines: new Map([["p", baseline]]), outside: [told("old")], minMeasured: 1, ...extra });
	const out = compute();
	const rowOf = (o: ReturnType<typeof compute>, kind: "voah" | "cycle_ms" | "escaped_rate", project: string, size: string | null) => o.groups[kind].find((r) => r.project === project && r.size === size)!;

	test("VOAH 只计期满无缺陷的；观察中的单列，花在它身上的注意力也不进分母", () => {
		const items = byId(out.items);
		// 只有 old 3 点：late 一点查看记录都没有，不当 0 小时算进去；other 没见到上线。注意力 old、broken、chore、other 各 1 小时
		assert.deepEqual(triple(items.voah!), [3, 4, 0.75]);
		assert.deepEqual(triple(items.observing_share!), [1, 5, 0.2]);
		assert.deepEqual(triple(items.accepted_unreleased!), [1, 5, 1]);
		assert.match(items.accepted_unreleased!.note!, /1 个需求没有上线记录/);
	});

	test("一条上线记录都没有：VOAH 是 0，不拿验收时间顶替；登记了上线才算，观察期从上线起", () => {
		const plain = [task("a"), task("b")];
		const seen = [attention("a", DAY, HOUR), attention("b", DAY, HOUR)];
		const none = byId(compute({ tasks: plain, events: seen, minMeasured: 0 }).items);
		assert.deepEqual([triple(none.voah!), triple(none.accepted_unreleased!), triple(none.cycle_ms!)], [[0, 2, 0], [6, 2, 6], [0, 0, null]]);
		const one = (releasedAt: number) => triple(byId(compute({ tasks: [task("a", { releasedAt }), plain[1]!], events: seen, minMeasured: 0 }).items).voah!);
		assert.deepEqual([one(20 * DAY), one(30 * DAY)], [[3, 2, 1.5], [0, 1, 0]]);
	});

	test("倒填上线时间跳不过观察期：14 天从登记那一刻算起，期内登记的缺陷照样算", () => {
		const told = (at: number) => event("a", at, { type: "release.recorded", repo: "r", at: 10 * DAY, ref: "manual", by: "a", how: "manual", note: "早就上线了" }, "human");
		const state = (recorded: number, more: TaskEvent[] = []) => {
			const { items } = compute({ tasks: [task("a", { releasedAt: 10 * DAY, releasedHow: "manual", ...(more.length ? { escapedDefects: 1 } : {}) })], events: [attention("a", DAY, HOUR), told(recorded), ...more], minMeasured: 0 });
			return [byId(items).voah!.numerator, byId(items).observing_share!.numerator];
		};
		assert.deepEqual([state(39 * DAY), state(26 * DAY + 1), state(26 * DAY)], [[0, 1], [0, 1], [3, 0]]);
		assert.deepEqual(state(25 * DAY, [event("a", 30 * DAY, defect, "human")]), [0, 0]);
	});

	test("升级前按合并记下的上线不进分子，单列几个；发布账本里都发布成功的照旧算", () => {
		const scope = { resources: ["x", "y"].map((id) => ({ kind: "repo", id })) } as unknown as Task["scope"];
		const old = (releases?: string[]) => {
			const { items } = compute({ tasks: [task("a", { releasedAt: 10 * DAY, releasedHow: undefined, scope, ...(releases ? { releases: releases.map((repo) => ({ repo, status: "released" })) as Task["releases"] } : {}) }), task("b")], events: [attention("a", DAY, HOUR)], minMeasured: 0 });
			return [byId(items).voah!.numerator, /其中 (\d+) 个是升级前按合并记下的/.exec(byId(items).accepted_unreleased!.note!)![1]];
		};
		assert.deepEqual([old(), old(["x"]), old(["x", "y"])], [[0, "1"], [0, "1"], [3, "0"]]);
	});

	test("按时段看：进了分子的需求，整棵树的全部时间都算；其余任务只算时段内的", () => {
		const list = [task("a", { createdAt: 2 * DAY, releasedAt: 20 * DAY, relations: { children: ["kid"], dependsOn: [], related: [] } }), task("kid", { kind: "task", relations: { parent: "a", children: [], dependsOn: [], related: [] } }), task("chore", { kind: "task" })];
		const events = [attention("a", 3 * DAY, 8 * HOUR), attention("kid", 4 * DAY, 2 * HOUR), attention("a", 20 * DAY, HOUR), attention("chore", 3 * DAY, 50 * HOUR), attention("chore", 20 * DAY, HOUR)];
		const range = { tasks: list, events, from: 16 * DAY, to: 40 * DAY };
		// 8 + 2 + 1 + chore 时段内的 1，加上时段之外登记的 20
		const o = compute({ ...range, outside: [told("kid", 20), told("chore", 9)] });
		assert.deepEqual([triple(byId(o.items).voah!), rowOf(o, "voah", "p", null).denominator, rowOf(o, "voah", "p", null).pending], [[3, 32, 3 / 32], 32, undefined]);
		assert.equal(rowOf(o, "voah", "p", null).outsideHours, 20, "倍数旁边给出计入分母的系统外合计");
		// 按两周登记的往前放宽到需求进入系统那天：第 2 天起的 12 天，加上之后整段 14 天
		const span = (from: number): OutsideTime => ({ id: `p${from}`, project: "p", from: from * DAY, to: (from + 14) * DAY, role: "pm", hours: 14, source: "self", note: "", by: "a", at: 40 * DAY });
		assert.equal(rowOf(compute({ ...range, outside: [span(0), span(14)] }), "voah", "p", null).denominator, 12 + 26);
	});

	test("系统外时间登记齐了才给倍数：每个计入的需求都登过，或按时段的盖满整段；差几个说出来", () => {
		const list = ["a", "b"].map((id) => task(id, { createdAt: 2 * DAY, releasedAt: 10 * DAY }));
		const seen = ["a", "b"].map((id) => attention(id, 3 * DAY, HOUR));
		const pending = (outside: OutsideTime[], extra = {}) => { const r = rowOf(compute({ tasks: list, events: seen, outside, ...extra }), "voah", "p", null); return r.multiple === null ? r.pending : "给"; };
		const span = (from: number): OutsideTime => ({ id: `p${from}`, project: "p", from: from * DAY, to: (from + 14) * DAY, role: "pm", hours: 5, source: "self", note: "", by: "a", at: 40 * DAY });
		assert.deepEqual([pending([]), pending([told("a", 5)]), pending([told("a", 5), told("b", 1)])], ["线上时间不含会议", "系统外时间只登记了 1/2 个需求", "给"]);
		// 第 2 天到第 26 天（最近两周还不能登记）：缺头、缺中间、缺尾都不行
		assert.deepEqual([[0, 14], [3, 17], [0, 15], [0]].map((starts) => pending(starts.map(span))), ["给", ...Array(3).fill("系统外时间只登记了 0/2 个需求")]);
		assert.equal(pending([span(0)], { from: DAY, to: 12 * DAY }), "给");
	});

	test("本项目自己的基线样本太少：全租户够 200 也不给它的倍数", () => {
		const own = (samples: number) => rowOf(compute({ baselines: new Map([["p", { ...baseline, samples }]]) }), "voah", "p", null);
		assert.deepEqual([own(29).multiple, own(29).pending, own(30).pending], [null, "本项目的基线只有 29 条样本，不足 30 条", undefined]);
	});

	test("系统外时间进分母；这个团队一条都没登记就不给倍数，说清为什么", () => {
		const none = compute({ outside: [] });
		const silent = rowOf(none, "voah", "p", null);
		assert.deepEqual([silent.value, silent.multiple, silent.pending], [1, null, "线上时间不含会议"]);
		assert.match(byId(none.items).voah!.note!, /2 个团队没有登记，线上时间不含会议/);
		const met = compute({ outside: [told("old", 3)] });
		assert.deepEqual(triple(byId(met.items).voah!), [3, 7, 3 / 7]);
		const all = rowOf(met, "voah", "p", null);
		assert.deepEqual([all.denominator, all.pending, Math.round(all.multiple! * 1e9)], [6, undefined, 5e9]);
		// 别的团队登记的不算这个团队的
		assert.equal(rowOf(compute({ outside: [told("other", 1, "q")] }), "voah", "p", null).pending, "线上时间不含会议");
		// 观察中的需求连同登记给它的时间一起不计
		assert.equal(byId(compute({ outside: [told("fresh", 50)] }).items).voah!.denominator, 4);
	});

	test("按两周时段登记的按重叠天数折算；分不到规模档，所以只给合计的倍数", () => {
		const period: OutsideTime = { id: "ot", project: "p", from: 0, to: 14 * DAY, role: "pm", hours: 14, source: "self", note: "", by: "a", at: 20 * DAY };
		assert.deepEqual([hoursWithin(period, 0, 7 * DAY), hoursWithin(period, -DAY, 99 * DAY), hoursWithin(period, 14 * DAY, 15 * DAY), hoursWithin(told("x", 2), 0, DAY - 1)], [7, 14, undefined, undefined]);
		const both = compute({ outside: [period, told("old", 1)] });
		assert.deepEqual([rowOf(both, "voah", "p", null).denominator, rowOf(both, "voah", "p", null).pending], [18, undefined]);
		assert.deepEqual([rowOf(both, "voah", "p", "M").multiple, rowOf(both, "voah", "p", "M").pending], [null, "按时段登记的系统外时间分不到规模档"]);
	});

	test("基线样本全租户合计不足 200：VOAH、倍数、成本占比都不给", () => {
		const thin = { ...baseline, samples: 199, tenantSamples: 199, sufficient: false };
		const o = compute({ baselines: new Map([["p", thin]]), signals: { hourlyRateUsd: 60 } });
		const items = byId(o.items);
		assert.deepEqual([items.voah!.value, items.voah!.pending, items.cost_vs_human!.value], [null, "基线样本全租户合计 199 条，不足 200 条", null]);
		for (const kind of ["voah", "cycle_ms"] as const) assert.deepEqual([rowOf(o, kind, "p", null).multiple, rowOf(o, kind, "p", null).pending], [null, "基线样本全租户合计 199 条，不足 200 条"]);
		assert.deepEqual([byId(compute({ baselines: new Map() }).items).voah!.pending], ["还没有锁定的基线"]);
	});

	test("交付周期从上游提出算起；有一个没有上游时间就是代理值，不给倍数", () => {
		const from = (proposedAt: number) => ({ origin: { label: "L-1", proposedAt } as Task["origin"] });
		const real = compute({ tasks: [task("old", { createdAt: 5 * DAY, releasedAt: 20 * DAY, ...from(0) })] });
		assert.deepEqual([rowOf(real, "cycle_ms", "p", null).value, rowOf(real, "cycle_ms", "p", null).multiple], [20 * DAY, 0.5]);
		assert.doesNotMatch(byId(real.items).cycle_ms!.note!, /代理值/);
		// 上游的时钟快：不让周期变短
		assert.equal(rowOf(compute({ tasks: [task("old", { createdAt: 5 * DAY, releasedAt: 20 * DAY, ...from(9 * DAY) })] }), "cycle_ms", "p", null).value, 15 * DAY);
		const mixed = compute({ tasks: [task("old", { releasedAt: 20 * DAY, ...from(0) }), task("fresh", { releasedAt: 30 * DAY })] });
		assert.deepEqual([rowOf(mixed, "cycle_ms", "p", null).multiple, rowOf(mixed, "cycle_ms", "p", null).pending], [null, "1 个需求没有上游的提出时间，周期是代理值"]);
		assert.match(byId(mixed.items).cycle_ms!.note!, /代理值/);
	});

	test("逃逸缺陷率按整棵树算；和基线并排比的只算需求，零散任务只进总数", () => {
		const kids = (n: number) => Array.from({ length: n }, (_, i) => task(`k${i}`, { kind: "task", relations: { parent: "root", children: [], dependsOn: [], related: [] }, ...(i === 0 ? { escapedDefects: 1 } : {}) }));
		const list = [task("root", { releasedAt: 2 * DAY, relations: { children: Array.from({ length: 10 }, (_, i) => `k${i}`), dependsOn: [], related: [] } }), ...kids(10)];
		const o = compute({ tasks: list, events: [] });
		assert.deepEqual(triple(byId(o.items).escaped_defect_rate!), [1, 1, 1]);
		assert.equal(rowOf(o, "escaped_rate", "p", null).value, 1);
		const chores = compute({ tasks: [...list, ...Array.from({ length: 95 }, (_, i) => task(`c${i}`, { kind: "task" }))], events: [] });
		assert.deepEqual([triple(byId(chores.items).escaped_defect_rate!), [rowOf(chores, "escaped_rate", "p", null).numerator, rowOf(chores, "escaped_rate", "p", null).denominator]], [[1, 96, 1 / 96], [1, 1]]);
	});

	test("按项目与规模档给倍数，不跨团队平均；没有基线的项目是空而不是假数字", () => {
		const pick = (project: string, size: string | null) => out.groups.voah.find((r) => r.project === project && r.size === size)!;
		const all = pick("p", null);
		assert.deepEqual([all.numerator, all.denominator], [3, 3]);
		assert.equal(all.baseline!.value, 0.1);
		assert.ok(Math.abs(all.multiple! - 1 / 0.1) < 1e-9);
		// M 档：old 3 点，注意力 old + broken
		assert.deepEqual([pick("p", "M").numerator, pick("p", "M").denominator, Math.round(pick("p", "M").multiple!)], [3, 2, 15]);
		assert.deepEqual([pick("q", null).baseline, pick("q", null).multiple], [null, null]);
		const cycle = out.groups.cycle_ms.find((r) => r.project === "p" && r.size === "M")!;
		assert.deepEqual([cycle.value, cycle.multiple, cycle.pending], [12.5 * DAY, null, "2 个需求没有上游的提出时间，周期是代理值"]);
		assert.deepEqual(out.groups.escaped_rate.filter((r) => r.project === "p" && r.size === "M").map((r) => [r.value, r.baseline!.value]), [[0.5, 0.1]]);
	});

	test("成本占比要有基线与时薪", () => {
		const priced = [task("old", { releasedAt: 20 * DAY, usage: { costUsd: 18 } as Task["usage"] }), task("other", { project: "q", usage: { costUsd: 999 } as Task["usage"] })];
		const run = (rate?: number) => byId(computeMetrics({ tasks: priced, events: [], manifests: [], now, baselines: new Map([["p", baseline]]), signals: rate ? { hourlyRateUsd: rate } : {} }).items).cost_vs_human!;
		assert.equal(run().value, null);
		// 3 点 × 10 小时/点 × 60 美元 = 1800；没有基线的 q 不参与
		assert.deepEqual(triple(run(60)), [18, 1800, 0.01]);
		// 失败的也花了钱：摊进来；没有基线的 q 失败了也不参与
		const failed = (project: string) => task(`x${project}`, { project, state: "failed", enteredAt: { failed: DAY }, usage: { costUsd: 162 } as Task["usage"] });
		const wasted = byId(computeMetrics({ tasks: [...priced, failed("p"), failed("q")], events: [], manifests: [], now, baselines: new Map([["p", baseline]]), signals: { hourlyRateUsd: 60 } }).items).cost_vs_human!;
		assert.deepEqual(triple(wasted), [180, 1800, 0.1]);
	});
});

describe("其余 §11 指标", () => {
	const effect = (key: string, cls = "prod_deploy") => ({ type: "effect.intended", effect: { key, class: cls, description: "", argsHash: "" } });
	test("R3 漏判：没有人放行就登记的不可逆动作；批复一步只放行一个", () => {
		const request = { type: "decision.requested", request: { id: "d1", kind: "step_approval" } };
		const granted = event("a", 2, { type: "decision.resolved", requestId: "d1", option: 0, by: { kind: "human", id: "x" }, status: "resolved" }, "human");
		assert.deepEqual(missedIrreversible([event("a", 1, effect("k1"))]), { total: 1, missed: 1 });
		assert.deepEqual(missedIrreversible([event("a", 1, request), granted, event("a", 3, effect("k1")), event("a", 4, effect("k2"))]), { total: 2, missed: 1 });
		assert.deepEqual(missedIrreversible([event("a", 1, { type: "task.accepted", confirmations: [] }, "human"), event("a", 3, effect("k1")), event("a", 4, effect("k2"))]), { total: 2, missed: 0 });
		assert.deepEqual(missedIrreversible([event("a", 1, { type: "task.accepted", confirmations: [] }, "policy"), event("a", 3, effect("k1"))]), { total: 1, missed: 1 });
		// 具名的人确认过的那次发布不算漏判；换一次检查就要重新确认
		const confirm = event("a", 1, { type: "release.confirmed", repo: "r", attempt: 1 }, "human");
		assert.deepEqual(missedIrreversible([confirm, event("a", 3, effect("release:r:1")), event("a", 4, effect("release:r:2"))]), { total: 2, missed: 1 });
		assert.deepEqual(missedIrreversible([event("a", 1, effect("k", "branch_push"))]), { total: 0, missed: 0 });
		assert.deepEqual(missedIrreversible([event("a", 1, effect("k")), event("a", 2, { type: "effect.settled", key: "k", outcome: "not_executed" })]), { total: 0, missed: 0 });
	});

	test("R3 漏判把命令记录也算进来；说不清批准过没有的按漏判计，单列几次", () => {
		const run = (commands?: { approved: number; missed: number; unclear: number }) => byId(computeMetrics({ tasks: [task("a")], events: [event("a", 1, effect("k"))], manifests: [], now: 0, signals: commands ? { commands } : {} }).items).r3_missed!;
		assert.deepEqual(triple(run()), [1, 1, 1]);
		const all = run({ approved: 3, missed: 1, unclear: 2 });
		assert.deepEqual(triple(all), [4, 7, 4]);
		assert.match(all.note!, /其中 2 次说不清/);
	});

	test("上下文返工和锁定基线时比：只看锁定以后的；锁定时没有归因过的返工就没有起点", () => {
		const back = (at: number, cause: string) => event("a", at, { type: "changes.requested", summary: "s", commentIds: [], cause }, "human");
		const run = (rework?: { context: number; attributed: number }) => byId(computeMetrics({
			tasks: [task("a")], events: [back(1, "context_wrong"), back(200, "context_missing"), back(201, "execution"), back(202, "execution"), back(203, "execution"), back(204, "execution")], manifests: [], now: 0,
			baselines: new Map([["p", { project: "p", version: 1, rows: [], lockedAt: 100, sufficient: true, ...(rework ? { rework } : {}) } as unknown as Baseline]]),
		}).items).context_rework_share!;
		const down = run({ context: 8, attributed: 10 });
		assert.deepEqual([down.numerator, down.denominator, Math.round(down.change! * 100)], [2, 6, -75]);
		assert.match(down.note!, /锁定基线时是 80%，之后是 20%，下降 75%/);
		for (const start of [undefined, { context: 0, attributed: 0 }]) assert.deepEqual([run(start).change, /没有起点可比/.test(run(start).note!)], [undefined, true]);
	});

	test("没占用人的 R0 子任务：有打断、有查看、有人动手的都不算；随父验收不算占用", () => {
		const child = (id: string, level = "R0") => task(id, { kind: "task", relations: { parent: "root", children: [], dependsOn: [], related: [] }, risk: { level } as Task["risk"] });
		const accept = (id: string) => event(id, 9, { type: "task.accepted", confirmations: [] }, "human");
		const ids = ["quiet", "asked", "seen", "touched", "risky"];
		const items = byId(computeMetrics({
			tasks: [task("root", { risk: { level: "R0" } as Task["risk"] }), ...ids.map((id) => child(id, id === "risky" ? "R1" : "R0"))],
			events: [event("quiet", 1, { type: "review.confirmed", by: "a" }, "human"), event("asked", 1, { type: "decision.requested" }), attention("seen", 1, 5), event("touched", 1, { type: "executor.changed" }, "human"), ...ids.map(accept)], manifests: [], now: 0,
		}).items);
		assert.deepEqual(triple(items.r0_untouched_subtasks!), [1, 5, 0.2]);
	});

	test("归属准确率、打断、规模复核；埋点参与者太少时不给合计", () => {
		const run = (reviewers: number) => byId(computeMetrics({
			tasks: [], events: [], manifests: [], now: 0,
			signals: { attribution: { routed: 20, corrected: 1 }, interrupts: [{ count: 3, limit: 5 }, { count: 9, limit: 5 }], sizeReviews: { reviewed: 4, changed: 1 }, humanPlants: { total: 10, detected: 9, reviewers } },
		}).items);
		const items = run(3);
		assert.deepEqual(triple(items.attribution_accuracy!), [19, 20, 0.95]);
		assert.deepEqual(triple(items.interrupts_per_day!), [12, 2, 6]);
		assert.match(items.interrupts_per_day!.note!, /1 个人·天超过上限/);
		assert.equal(items.size_mismatch_rate!.value, 0.25);
		assert.equal(items.human_detection_rate!.value, 0.9);
		const few = run(2).human_detection_rate!;
		assert.deepEqual([...triple(few), /9|10/.test(few.note!)], [0, 0, null, false]);
	});

	test("记忆质量没接上是暂无数据，接上后照用", () => {
		const run = (memory?: object) => byId(computeMetrics({ tasks: [], events: [], manifests: [], now: 0, signals: memory ? { memory } : {} }).items);
		assert.equal(run().repeated_explanations!.value, null);
		assert.match(run().repeated_explanations!.note!, /还没接上/);
		assert.equal(run({ repeatedExplanations: { numerator: 2, denominator: 40 } }).repeated_explanations!.value, 2);
	});

	test("首周可用率与 12 周留存：未满期的团队不进分母，外部触发不算委派", () => {
		const now = 100 * DAY;
		const created = (id: string, project: string, at: number, accepted?: number) => task(id, { project, createdAt: at, state: accepted ? "accepted" : "running", enteredAt: accepted ? { accepted } : {} });
		const weekly = (project: string) => [1, 8, 15, 22].map((ago) => created(`${project}${ago}`, project, now - ago * DAY));
		const tasks = [created("a0", "a", 0, 3 * DAY), ...weekly("a"), created("b0", "b", 0, 30 * DAY), ...weekly("b"), created("c0", "c", now - 2 * DAY)];
		const bySystem = (id: string) => [event(id, 0, { type: "task.created" }, id.startsWith("b") ? "system" : "human")];
		assert.deepEqual(adoption(tasks, bySystem, now), { firstWeek: { numerator: 1, denominator: 2 }, retention: { numerator: 1, denominator: 2 } });
		// 某一周只委派了零散任务，没有需求：不算每周都在委派需求
		assert.equal(adoption(tasks.map((t) => (t.id === "a8" ? { ...t, kind: "task" as const } : t)), bySystem, now).retention.numerator, 0);
	});
});

describe("系统外时间的登记", () => {
	const setup = () => {
		const clock = { at: Date.parse("2026-03-01"), now() { return this.at; } };
		const db = new TnaDb(":memory:", { clock });
		const audit = new AdminAudit(db);
		return { db, clock, audit, times: new OutsideTimes(db, audit) };
	};
	const base = { project: "p", role: "PM ", hours: 3, source: "calendar" as const };
	const BOB: Ctx = { tenantId: "t", actor: { kind: "human", id: "bob" } };

	test("按两周时段或按需求，二选一；没过完的两周不能登记；同一个人不能就同一段登记两遍", () => {
		const { db, times } = setup();
		const made = times.record(ALICE, { ...base, from: "2026-02-01" });
		assert.deepEqual([made.role, made.to! - made.from!, made.by], ["pm", 14 * DAY, "alice"]);
		assert.throws(() => times.record(ALICE, base), /两样选一样/);
		for (const hours of [0, -1, 0.09, Number.NaN, 2001]) assert.throws(() => times.record(ALICE, { ...base, taskId: "z", hours }), /小时数要在 0\.1 到 2000/);
		assert.throws(() => times.record(ALICE, { ...base, from: "2026-02-01", taskId: "x" }), /两样选一样/);
		assert.throws(() => times.record(ALICE, { ...base, from: "2026-02-16" }), /还没有过完/);
		assert.throws(() => times.record(ALICE, { ...base, from: "2026-02-30" }), /2026-01-05/);
		assert.throws(() => times.record(ALICE, { ...base, from: "2026-02-10" }), /已经登记过/);
		times.record(ALICE, { ...base, from: "2026-02-15" });
		times.record(BOB, { ...base, from: "2026-02-10" });
		times.record(ALICE, { ...base, taskId: "x" });
		assert.throws(() => times.record(ALICE, { ...base, taskId: "x" }), /已经登记过/);
		assert.equal(times.list("t", "p").length, 4);
		assert.deepEqual([times.list("other", "p"), times.get("other", made.id)], [[], undefined]);
		db.close();
	});

	test("作废留痕：记录还在，写明谁作废的，可以重新登记", () => {
		const { db, times, audit } = setup();
		const { id } = times.record(ALICE, { ...base, taskId: "x" });
		assert.equal(times.void(BOB, id, "单位填错").voidedBy, "bob");
		assert.throws(() => times.void(BOB, id, "再来"), /已经作废/);
		assert.throws(() => times.void({ ...BOB, tenantId: "other" }, id, "x"), /没有这条/);
		times.record(ALICE, { ...base, taskId: "x" });
		assert.equal(times.list("t", "p").length, 2);
		assert.deepEqual(audit.list("t").map((e) => e.action), ["outside_time.recorded", "outside_time.voided", "outside_time.recorded"]);
		db.close();
	});
});

describe("规模复核抽样", () => {
	const { from } = monthRange("2026-03");
	const month = Array.from({ length: 41 }, (_, i) => task(`r${i}`, { enteredAt: { accepted: from + i * HOUR } }));
	test("5% 向上取整，至少 1 个；同一输入永远抽到同样的几个", () => {
		const picked = sampleOf(month, "2026-03").map((t) => t.id);
		assert.equal(picked.length, 3);
		assert.deepEqual(sampleOf([...month].reverse(), "2026-03").map((t) => t.id), picked);
		assert.equal(sampleOf(month.slice(0, 2), "2026-03").length, 1);
		assert.deepEqual(sampleOf(month, "2026-04"), []);
		assert.throws(() => monthRange("2026-13"), /月份/);
	});
	test("只抽过完的月份；复核一次，差异计入指标，不改原点数", () => {
		const db = new TnaDb(":memory:");
		const sizes = new SizeReviews(db, new AdminAudit(db));
		assert.deepEqual(sizes.queue("t", month, from + 5 * DAY), []);
		const [first] = sizes.queue("t", month, monthRange("2026-04").from + DAY);
		assert.equal(sizes.review(ALICE, first!.task, first!.month, "S", "其实很小").chosen, "M");
		assert.throws(() => sizes.review(ALICE, first!.task, first!.month, "S"), /已经复核过/);
		assert.deepEqual(sizes.outcome("t", new Set([first!.task.id]), 0, Number.MAX_SAFE_INTEGER), { reviewed: 1, changed: 1 });
		assert.deepEqual(sizes.outcome("t", new Set(), 0, Number.MAX_SAFE_INTEGER), { reviewed: 0, changed: 0 });
		db.close();
	});
});

describe("账单", () => {
	const { from, to } = monthRange("2026-03");
	const config = { currency: "USD", seatPrice: 30, pointPrice: 12.5, monthlyBudget: 100, alertAt: [0.8, 1] };
	const tasks = [
		task("ok", { enteredAt: { accepted: from + DAY }, title: "=cmd()" }),
		task("feb", { enteredAt: { accepted: from - DAY }, escapedDefects: 1 }),
		task("old", { enteredAt: { accepted: from - 20 * DAY }, escapedDefects: 1 }),
		task("auto", { kind: "task", enteredAt: { accepted: from + DAY } }),
	];
	const defect = (id: string, at: number) => event(id, at, { type: "defect.escaped", description: "d", reportedBy: "bob" }, "human", "bob");
	const usage = (id: string, at: number, costUsd: number) => event(id, at, { type: "usage.recorded", usage: { costUsd } });
	const events: Record<string, TaskEvent[]> = {
		ok: [
			usage("ok", from + 1, 1), event("ok", from + 2, { type: "changes.requested" }, "human", "alice"), usage("ok", from + 3, 2),
			event("ok", from + DAY, { type: "task.accepted" }, "human", "alice"),
			event("ok", from + DAY, { type: "review.confirmed" }, "policy", "auto"),
		],
		feb: [defect("feb", from + 2 * DAY), defect("feb", from + 3 * DAY)], old: [defect("old", from + DAY)], auto: [],
	};
	const run = (now = to) => computeBill({ month: "2026-03", tasks, eventsOf: (id) => events[id]!, paces: [{ actor: "alice", at: from + 5 }, { actor: "carol", at: from + 6 }, { actor: "dave", at: to }], config, now });

	test("席位 = 当月审阅过的具名的人；点数按当月验收；观察期内出缺陷的只冲减一次；返工不收钱", () => {
		const bill = run();
		assert.deepEqual(bill.seats.people.map((p) => p.actor), ["alice", "carol"]);
		assert.deepEqual([bill.points.count, bill.points.amount], [3, 37.5]);
		assert.deepEqual([bill.credits.count, bill.credits.lines.map((l) => l.taskId)], [3, ["feb"]]);
		assert.deepEqual(bill.rework, { modelCostUsd: 2, tasks: 1 });
		assert.equal(bill.total, 60);
		assert.deepEqual([bill.open, run(from + 1).open], [false, true]);
	});

	test("CSV 合计对得上，公式开头的标题被转义；告警每档每月一次", () => {
		const bill = { ...run(), total: 85, budget: { limit: 100, used: 0.85, reached: [0.8] } };
		const rows = parseCsv(billCsv(run()))!;
		assert.equal(rows.find((r) => r[0] === "points")![3], "'=cmd()");
		assert.equal(rows.at(-1)![8], "60");
		const sum = rows.slice(1, -1).reduce((n, r) => n + Number(r[8]), 0);
		assert.equal(sum, 60);
		const db = new TnaDb(":memory:");
		const alerts = new BudgetAlerts(db);
		assert.deepEqual([alerts.reach("t", bill), alerts.reach("t", bill), alerts.list("t", "2026-03").length], [[0.8], [], 1]);
		db.close();
	});
	test("CSV 读写互逆", () => {
		const rows = [["a,b", 'c"d', "e\nf"], ["1", "", "x"]];
		assert.deepEqual(parseCsv(toCsv(rows)), rows);
	});
});
