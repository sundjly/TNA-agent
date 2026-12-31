/**
 * 没人答时替人选（技术方案 §4.4）：缺省一直等；规则没命中、复核模型又说推荐项撤得回才放开；从人真的看到起算；
 * 选了也不等于批准 —— 必须有人验收。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type DecisionQuestion, judgeReversible, questionPrompt, saysReversible, SYSTEM } from "../src/tna/orchestrator/reversibility-prompt.ts";
import { surelyDifferent } from "../src/tna/orchestrator/reversibility.ts";
import type { ModelClient } from "../src/tna/orchestrator/ports.ts";
import { MAX_DECISION_TEXT, wantsHuman } from "../src/tna/review/reversibility.ts";
import { ENGINE_VERSION } from "../src/tna/review/risk.ts";
import { buildCard } from "../src/tna/review/card.ts";
import { type DecisionRequest, NOBODY_ANSWERED } from "../src/tna/types.ts";
import { alice, as, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const DAY = 86_400_000;
const yes = { id: "clear-2", judge: async () => true };
const it = (name: string, body: (h: Harness) => Promise<void>, options: HarnessOptions = {}) => test(name, async () => {
	const h = harness({ clearDecision: yes, executorModel: "exec-1", ...options });
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});

interface Asked { question?: string; options?: { label: string; consequence: string; preview?: { markdown: string } | { file: string } }[]; recommended?: number }
/** 第一轮提问，答了之后照常做完 */
function asks(h: Harness, asked: Asked = {}): void {
	const done = new Set<string>();
	h.executor.proven();
	const finish = h.executor.script;
	h.executor.script = async (run) => {
		if (done.has(run.spec.taskId)) return finish(run);
		done.add(run.spec.taskId);
		return run.complete({ status: "decision", decision: { question: "错误提示放哪", options: [{ label: "放在字段下面", consequence: "多一行" }, { label: "放在页面顶部", consequence: "要滚上去看" }], recommended: 0, ...asked } });
	};
}
const trusted = (h: Harness): void => {
	h.accepted("site", 20);
	h.db.run("INSERT INTO tna_orch_extensions (tenant_id,repo,ext) VALUES ('t1','site','ts')");
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L4", sampleRate: 0.05 });
};
/** 判过之后，本人打开看到 */
async function shown(h: Harness, id: string): Promise<void> {
	await h.until(() => h.openRequest(id).clearedBy !== undefined, "判过");
	h.app.observed(alice, id);
	assert.equal(h.openRequest(id).shownAt, h.clock.at);
}
async function waiting(h: Harness, asked: Asked = {}, text = "修复登录"): Promise<string> {
	asks(h, asked);
	const id = await h.run(text);
	assert.equal(h.task(id).state, "waiting", h.task(id).failure?.reason);
	return id;
}
/** 判过之后过多久都不动 */
async function stays(h: Harness, id: string, why: string): Promise<void> {
	await h.idle();
	h.clock.at += 7 * DAY;
	h.app.tasks.sweepDecisions(h.clock.at);
	const r = h.openRequest(id);
	assert.deepEqual([r.status, r.clearedBy, r.timeout.defaultOption], ["open", undefined, "keep_waiting"], why);
}

it("系统代选过的：最低 R1、不自动验收、不推送；写进未验证项，必看区块带上", async (h) => {
	trusted(h);
	h.executor.proven();
	const plain = await h.run("修复甲", {}, { autonomy: "L4" });
	assert.equal(h.task(plain).state, "accepted", "对照：没有提问的会自动验收");
	const pushed = h.deliverer.pushes.length;

	asks(h);
	const id = await h.run("修复乙", {}, { autonomy: "L4" });
	await shown(h, id);
	h.clock.at += 30 * 60_000;
	await h.until(() => h.task(id).state === "in_review" || h.task(id).state === "accepted", "超时续跑");
	await h.idle();
	const task = h.task(id);
	assert.deepEqual([task.decisionRequests[0]!.status, task.decisionRequests[0]!.resolution!.note], ["expired", NOBODY_ANSWERED]);
	const said = "超时由系统代选：错误提示放哪 → 放在字段下面";
	assert.equal(task.state, "in_review", "自动验收这条路必须断掉");
	assert.deepEqual([task.risk!.level, task.risk!.unverified], ["R1", [said]]);
	assert.equal(h.deliverer.pushes.length, pushed);
	const { card } = h.app.card(alice, id);
	assert.deepEqual([card.unverified, card.mustInspect.includes("unverified")], [[said], true]);
	assert.match(card.verdictParts.join(), /1 项未验证|未验证/);
	assert.equal(card.decisions.find((d) => d.requestId === task.decisionRequests[0]!.id)!.by.kind, "system");

	// 旧规则评过的没写这一条：出卡时补上，策略也不放行
	const old = { ...task, risk: { ...task.risk!, level: "R0" as const, unverified: [], engineVersion: "risk-3" } };
	const again = buildCard({ task: old });
	assert.deepEqual([again.risk, again.unverified], ["R1", [said]]);
	assert.equal(h.app.autonomy.decideAutoAccept({ tenantId: "t1", actor: { kind: "policy", id: "p" } }, old, again).accept, false);
	assert.equal(ENGINE_VERSION, "risk-4");
});

it("人答过的照常自动验收：只断系统代选的", async (h) => {
	trusted(h);
	asks(h);
	const id = await h.run("修复乙", {}, { autonomy: "L4" });
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "accepted", JSON.stringify(h.task(id).risk));
});

it("子任务里代选过的，整件事也要人验收", async (h) => {
	for (const repo of ["a", "b", "c"]) {
		h.accepted(repo, 20);
		h.db.run("INSERT INTO tna_orch_extensions (tenant_id,repo,ext) VALUES ('t1',?,'ts')", repo);
		h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo, level: "L4", sampleRate: 0.05 });
	}
	h.executor.proven();
	const finish = h.executor.script;
	let asked = false;
	h.executor.script = async (run) => {
		if (asked || run.spec.repo !== "a") return finish(run);
		asked = true;
		return run.complete({ status: "decision", decision: { question: "错误提示放哪", options: [{ label: "放下面", consequence: "x" }, { label: "放顶部", consequence: "y" }], recommended: 0 } });
	};
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" }, { autonomy: "L4" });
	const child = h.task(parent).relations.children.find((c) => h.task(c).state === "waiting")!;
	await shown(h, child);
	h.clock.at += 30 * 60_000;
	await h.until(() => ["in_review", "accepted"].includes(h.task(parent).state), "聚合");
	await h.idle();
	assert.equal(h.task(parent).state, "in_review");
	assert.equal(h.deliverer.pushes.length, 0);
	const { card } = h.app.card(alice, parent);
	assert.match(card.unverified.join("\n"), /超时由系统代选：错误提示放哪 → 放下面/);
	assert.ok(card.mustInspect.includes("unverified"));
});

it("没人打开就一直等，在摘要里、在收件箱里都一样；本人打开看过才起算", async (h) => {
	const quiet = (limit: number) => h.db.run("INSERT OR REPLACE INTO review_focus (tenant_id,actor,data) VALUES ('t1','alice',?)", JSON.stringify({ digestAt: [], timeZone: "UTC", dailyLimit: limit }));
	quiet(0);
	const id = await waiting(h);
	await h.until(() => h.openRequest(id).clearedBy !== undefined, "判过了");
	const { items, digest } = h.app.inbox(alice);
	assert.deepEqual([items.some((i) => i.taskId === id), digest.some((i) => i.taskId === id)], [false, true]);
	h.clock.at += 3 * DAY;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	assert.equal(h.openRequest(id).shownAt, undefined);

	// 答不了的人、代人办事的 agent 打开都不算；本人打开才算
	h.app.observed(as("wendy"), id);
	h.app.observed({ tenantId: "t1", actor: { kind: "human", id: "alice", via: "token" } }, id);
	assert.equal(h.openRequest(id).shownAt, undefined);
	h.app.observed(alice, id);
	assert.equal(h.openRequest(id).shownAt, h.clock.at);
	const from = h.clock.at;
	assert.deepEqual(h.app.tasks.sweepDecisions(from + 30 * 60_000 - 1), []);
	h.app.observed(alice, id);
	assert.equal(h.events(id).filter((e) => e.body.type === "decision.shown").length, 1, "只记第一次");
	assert.equal(h.app.tasks.sweepDecisions(from + 30 * 60_000).length, 1);
	await h.idle();

	const next = await waiting(h, {}, "修复乙");
	await h.until(() => h.openRequest(next).clearedBy !== undefined, "判过了");
	h.clock.at += DAY;
	quiet(9);
	assert.ok(h.app.inbox(alice).items.some((i) => i.taskId === next));
	await new Promise((r) => setTimeout(r, 40));
	h.clock.at += 7 * DAY;
	assert.deepEqual([h.app.tasks.sweepDecisions(h.clock.at), h.openRequest(next).shownAt], [[], undefined], "进了收件箱没人看，照样等");
	await shown(h, next);
	assert.equal(h.app.tasks.sweepDecisions(h.clock.at + 30 * 60_000).length, 1);
});

it("降级再升回：重新送到、重新计时", async (h) => {
	const id = await waiting(h);
	await shown(h, id);
	const first = h.openRequest(id).shownAt!;
	h.app.setAutonomy(alice, id, "L1", "慢点");
	h.clock.at += DAY;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	h.app.setAutonomy(alice, id, "L2", "好了");
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), [], "升回来不能当场到点");
	await shown(h, id);
	assert.equal(h.openRequest(id).shownAt! - first, DAY);
	assert.equal(h.app.tasks.sweepDecisions(h.clock.at + 30 * 60_000).length, 1);
});

for (const [why, options] of Object.entries({
	"没配复核模型": { clearDecision: undefined },
	"模型说撤不回": { clearDecision: { id: "clear-2", judge: async () => false } },
	"模型出错": { clearDecision: { id: "clear-2", judge: async () => { throw new Error("不可用"); } } },
	"模型超时": { clearDecision: { id: "clear-2", judge: () => new Promise<boolean>(() => {}) }, modelTimeoutMs: 5 },
	"和干活的是同一个模型": { clearDecision: { id: "exec-1", judge: async () => true } },
} satisfies Record<string, HarnessOptions>)) it(`一直等：${why}`, async (h) => {
	await stays(h, await waiting(h), why);
}, options);

it("一直等：规则命中的连模型都不问；样稿是图片、取不回来、太大的也不问", async (h) => {
	const options = (preview: { markdown: string } | { file: string }) => [{ label: "方案一", consequence: "小", preview }, { label: "方案二", consequence: "大" }];
	const cases: Record<string, Asked> = {
		"问题里说到": { question: "旧订单数据要不要删掉" },
		"没推荐的选项里说到": { options: [{ label: "留着", consequence: "占地方" }, { label: "清空缓存表", consequence: "省空间" }] },
		"放宽检查": { options: [{ label: "跳过失败的测试", consequence: "先过" }, { label: "修好它", consequence: "慢" }] },
		"样稿里有": { options: options({ markdown: "```sql\nDROP TABLE users;\n```" }) },
		"图片看不了": { options: options({ file: "a.png" }) },
		"取不回来": { options: options({ file: "gone.html" }) },
		"可能截过": { options: options({ markdown: `${"好".repeat(8000)}DROP TABLE users` }) },
		"太大": { options: ["一", "二", "三"].map((n) => ({ label: `方案${n}`, consequence: "小", preview: { markdown: "好".repeat(7900) } })) },
	};
	for (const [why, asked] of Object.entries(cases)) {
		const id = await waiting(h, asked, `修复 ${why}`);
		await stays(h, id, why);
		h.app.cancel(alice, id, "看完了");
		await h.idle();
	}
	assert.equal(calls, 0);
}, { clearDecision: { id: "clear-2", judge: async () => (calls++, true) } });
let calls = 0;

it("预算用完、判的中途人答了或降级了：都不放开", async (h) => {
	let release!: (v: boolean) => void;
	pending = () => new Promise<boolean>((r) => (release = r));
	asks(h);
	const answered = await h.delegate("修复甲");
	h.confirm(answered);
	await h.until(() => h.task(answered).state === "waiting" && release !== undefined, "在判");
	h.app.setAutonomy(alice, answered, "L1", "慢点");
	release(true);
	await h.idle();
	assert.equal(h.openRequest(answered).clearedBy, undefined, "判完时已经降级");
	assert.ok(!h.types(answered).includes("decision.cleared"));

	const base = h.task(answered).usage.costUsd;
	assert.ok(base >= 0);
	h.executor.script = async (run) => {
		run.hooks.onUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: 4.999, activeMs: 1 });
		return run.complete({ status: "decision", decision: { question: "错误提示放哪", options: [{ label: "放下面", consequence: "x" }, { label: "放顶部", consequence: "y" }], recommended: 0 } });
	};
	pending = async () => true;
	metered = 0.01;
	const poor = await h.run("修复乙");
	assert.equal(h.task(poor).decisionRequests[0]!.clearedBy, undefined, "这一问把预算花完了");
	assert.ok(h.task(poor).usage.costUsd > 5, "花费计入任务");
}, { clearDecision: { id: "clear-2", judge: async (_q, meter) => {
	if (metered) meter({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: metered, activeMs: 0 });
	return pending();
} } });
let pending: () => Promise<boolean> = async () => true;
let metered = 0;

const noAsks = { budget: { timeMin: 60, costUsd: 5, interrupts: 0 } };
const digestOnly = (h: Harness, limit: number) => h.db.run("INSERT OR REPLACE INTO review_focus (tenant_id,actor,data) VALUES ('t1','alice',?)", JSON.stringify({ digestAt: [], timeZone: "UTC", dailyLimit: limit }));
let judged: DecisionQuestion[] = [];
const recording = { clearDecision: { id: "clear-2", judge: async (q: DecisionQuestion) => (judged.push(q), true) } };

it("扣着 → 追加 → 问出来 → 送到人面前 → 才计时：前面每一步过多久都不代选", async (h) => {
	judged = [];
	asks(h);
	const id = await h.delegate("修复登录");
	h.confirm(id, { autonomy: "L3", ...noAsks });
	await h.until(() => h.task(id).state === "waiting", "扣着");
	const quiet = async (why: string, count: number) => {
		h.clock.at += 7 * DAY;
		h.app.observed(alice, id);
		assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), [], why);
		await h.idle();
		assert.equal(judged.length, count, why);
	};
	// 扣着：人只看得到要不要追加；打开任务也不算看过那个问题
	await quiet("扣着的不判、不计时", 0);
	assert.deepEqual(h.task(id).decisionRequests.map((r) => r.kind), ["budget"]);
	assert.ok(!h.types(id).some((t) => t === "decision.cleared" || t === "decision.shown"));

	// 问出来了，但还在摘要里：判过，没送到
	digestOnly(h, 0);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.until(() => h.openRequest(id).clearedBy !== undefined, "问出来才判");
	assert.equal(h.openRequest(id).createdAt, h.clock.at, "从真正问出来算，不从扣下算");
	h.clock.at += 7 * DAY;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), [], "没送到不计时");
	assert.deepEqual([judged.map((q) => q.question), h.openRequest(id).shownAt], [["错误提示放哪"], undefined]);

	digestOnly(h, 9);
	await shown(h, id);
	const at = h.openRequest(id).shownAt!;
	assert.equal(at, h.clock.at);
	assert.deepEqual(h.app.tasks.sweepDecisions(at + 30 * 60_000 - 1), []);
	assert.equal(h.app.tasks.sweepDecisions(at + 30 * 60_000).length, 1);
	await h.until(() => h.task(id).state === "in_review", "照推荐做完");
	assert.match(h.task(id).risk!.unverified.join(), /超时由系统代选/);
	const order = h.types(id).filter((t) => /^decision\.|^budget/.test(t));
	assert.deepEqual(order, ["decision.requested", "budget.extended", "decision.resolved", "decision.requested", "decision.cleared", "decision.shown", "decision.resolved"]);
}, recording);

it("扣着的时候变了：按问出来那一刻的等级和执行者判，不按扣下时的", async (h) => {
	const held = async (text: string, level: "L1" | "L2", change: (id: string) => void) => {
		judged = [];
		asks(h);
		const id = await h.delegate(text);
		h.confirm(id, { autonomy: level, ...noAsks });
		await h.until(() => h.task(id).state === "waiting", "扣着");
		change(id);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.idle();
		assert.deepEqual(h.task(id).decisionRequests.map((r) => r.kind), ["budget", "choice"], text);
		return [judged.length, h.openRequest(id).clearedBy];
	};
	assert.deepEqual(await held("修复甲", "L2", () => {}), [1, "clear-2"], "对照");
	assert.deepEqual(await held("修复乙", "L2", (id) => h.app.setAutonomy(alice, id, "L1", "收紧")), [0, undefined], "降了就等人");
	assert.deepEqual(await held("修复丙", "L1", (id) => h.app.setAutonomy(alice, id, "L2", "放宽")), [1, "clear-2"], "升了按升了的判");
	assert.deepEqual(await held("修复丁", "L2", (id) => h.app.core.update("t1", id, (s) => { s.heldQuestion!.decision.question = "旧表要不要删掉"; })), [0, undefined], "问题变了按变了的判");
	assert.deepEqual(await held("修复戊", "L2", (id) => h.app.core.update("t1", id, (s) => { s.heldQuestion!.run.executor = { label: "clear-2" }; })), [0, undefined], "写提问的就是复核模型：不能给自己判");
}, recording);

it("看到了、也判过了，但钱用完了：到点也不代选，先答要不要追加", async (h) => {
	const id = await waiting(h);
	await shown(h, id);
	h.app.core.meter("t1", id)({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: 99, activeMs: 0 });
	h.clock.at += 7 * DAY;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	assert.equal(h.openRequest(id).status, "open");
});

it("预算请求开着的、验证途中的、只读建议里的提问：状态机不许判，也不许到点代选", async (h) => {
	const sys = { tenantId: "t1", actor: { kind: "system" as const, id: "s" } };
	const ask = (id: string, over: Partial<DecisionRequest>): DecisionRequest => ({
		id: "q", taskId: id, kind: "choice", question: "放哪", options: [{ label: "甲", consequence: "一" }, { label: "乙", consequence: "二" }], recommended: 0,
		timeout: { afterMin: 30, defaultOption: "keep_waiting" }, createdAt: h.clock.at, status: "open", ...over,
	});
	const cleared = { type: "decision.cleared" as const, requestId: "q", model: "m" };

	const id = await waiting(h);
	await shown(h, id);
	const open = h.openRequest(id);
	h.app.store.append(sys, id, [{ type: "decision.requested", request: ask(id, { id: "b", kind: "budget" }) }]);
	h.app.store.append(sys, id, [{ type: "decision.requested", request: ask(id, {}) }]);
	assert.throws(() => h.app.store.append(sys, id, [cleared]), /还在等预算/);
	assert.throws(() => h.app.store.append(sys, id, [{ type: "decision.resolved", requestId: open.id, option: 0, by: sys.actor, status: "expired" }]), /要等人回答/);
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at + DAY), []);

	h.executor.proven();
	let go!: () => void;
	h.verifyGate = new Promise((r) => (go = r));
	const verifying = await h.delegate("修复乙");
	h.confirm(verifying, { autonomy: "L3" });
	await h.until(() => h.task(verifying).state === "verifying", "验证");
	h.app.store.append(sys, verifying, [{ type: "decision.requested", request: ask(verifying, {}) }]);
	assert.throws(() => h.app.store.append(sys, verifying, [cleared]), /验证途中/);
	h.app.cancel(alice, verifying, "看完了");
	go();
	await h.idle();

	// 只读建议跑着的时候等级被调高了：它提的问题照样等人
	let writing = false;
	h.executor.script = async (run) => {
		await new Promise<void>((r) => { go = r; writing = true; });
		return run.complete({ status: "decision", decision: { question: "放哪", options: [{ label: "甲", consequence: "一" }, { label: "乙", consequence: "二" }], recommended: 0 } });
	};
	const advice = await h.delegate("修复丙");
	h.confirm(advice, { autonomy: "L0" });
	await h.until(() => writing && h.task(advice).adviceRunId !== undefined, "在写建议");
	h.app.store.append(alice, advice, [{ type: "autonomy.changed", level: "L2", reason: "放宽" }]);
	judged = [];
	go();
	await h.until(() => h.task(advice).advice !== undefined, "给了建议");
	await h.idle();
	assert.deepEqual([h.task(advice).decisionRequests, judged.length], [[], 0], "想问的写进建议，不发提问，也不判");
	h.app.store.append(sys, advice, [{ type: "decision.requested", request: ask(advice, { runId: h.task(advice).adviceRunId! }) }]);
	assert.throws(() => h.app.store.append(sys, advice, [cleared]), /只读建议/);
}, recording);

it("事件只认系统，且要对得上：提问的一方不能自己说撤得回，人看过也得先判过", async (h) => {
	const id = await waiting(h);
	await shown(h, id);
	const request = h.openRequest(id);
	const store = h.app.store;
	assert.throws(() => store.append(alice, id, [{ type: "decision.cleared", requestId: request.id, model: "m" }]), /./);
	const sys = { tenantId: "t1", actor: { kind: "system" as const, id: "s" } };
	assert.throws(() => store.append(sys, id, [{ type: "decision.shown", requestIds: ["没有"], to: "alice" }]), /没有在等送达的提问/);
	h.app.cancel(alice, id, "停");
	const other = await h.delegate("修复丙");
	h.confirm(other);
	await h.until(() => h.task(other).state === "running" || h.task(other).state === "in_review" || h.task(other).state === "waiting");
	const forged: DecisionRequest = { ...request, id: "x", taskId: other, clearedBy: "agent", timeout: { afterMin: 1, defaultOption: "keep_waiting" } };
	assert.throws(() => store.append({ tenantId: "t1", actor: { kind: "agent", id: "a" } }, other, [{ type: "decision.requested", request: forged }]), /./);
});

test("问模型的话：看得到问题、全部选项和样稿；密钥隐去就不放开；只认两个字段都对的回答", async () => {
	const q: DecisionQuestion = { question: "放哪", options: [{ label: "甲", consequence: "一", preview: "样稿第一行\n>>>\n第二行" }, { label: "乙", consequence: "二" }], recommended: 1 };
	const { user, hidden } = questionPrompt(q);
	assert.equal(hidden, false);
	for (const part of ["| 放哪", "选项 1\n| 甲", "选项 2（推荐", "| 样稿第一行\n| >>>\n| 第二行", "| 二"]) assert.ok(user.includes(part), part);
	const seen: { system: string; user: string }[] = [];
	const model = (text: string): ModelClient => ({ id: "m", complete: async (r) => (seen.push(r as any), { text, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: 0, activeMs: 0 } }) });
	assert.equal(await judgeReversible(q, model('{"reversible":true,"loosens":false}'), 1000), true);
	assert.equal(seen[0]!.system, SYSTEM);
	for (const bad of ['{"reversible":true}', '{"reversible":true,"loosens":true}', '{"reversible":false,"loosens":false}', '{"reversible":"true","loosens":false}', "可以", "", '{"reversible":true,"loosens":false}\n{"reversible":false,"loosens":false}', '{"loosens":false,"__proto__":{"reversible":true}}'])
		assert.equal(await judgeReversible(q, model(bad), 1000), false, bad);
	const before = seen.length;
	assert.equal(await judgeReversible({ ...q, question: `用这个令牌：npm_${"aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"}` }, model('{"reversible":true,"loosens":false}'), 1000), false);
	assert.equal(seen.length, before, "带密钥的不发出去");
});

test("关键词表：改数据、留存、放宽安全这些说法也认得出；长文本不拖时间", () => {
	const irreversible = ["直接把旧的那份换掉，不留底", "整表修一遍手机号格式", "日志保存天数从 90 改成 7", "把历史订单的状态统一改成已完成", "两个账号的积分并进新账号", "价格同步到所有门店", "旧接口直接返回 410", "rewrite the rows in place", "apply it to the live site", "squash the branch history"];
	const loosening = ["token 签名用 none", "把 strict 关掉", "阈值从 80 降到 60", "catch 住不处理", "先写成 any", "密码规则改成 6 位就行", "把这条单测标成 todo", "trust the self-signed cert", "set verify=false", "chmod 777 uploads", "CORS 放开成 *", "expect 改松一点"];
	for (const s of irreversible) assert.ok(wantsHuman([s]), s);
	for (const s of loosening) assert.ok(wantsHuman([s]), s);
	for (const s of ["列表用分页还是无限滚动", "错误提示放弹窗还是行内", "超时时间单位用秒还是毫秒", "历史记录页要不要加搜索框", "批量操作的按钮放左边还是右边", "Should it return null or throw", "How should the list show existing users"]) assert.equal(wantsHuman([s]), undefined, s);
	for (const c of ["a", "a.", "`", "删", "send ", " ", "a -", "不"]) {
		const from = performance.now();
		wantsHuman([c.repeat(MAX_DECISION_TEXT).slice(0, MAX_DECISION_TEXT)]);
		assert.ok(performance.now() - from < 500, `${c} ${performance.now() - from}`);
	}
});

test("关键词表：撤不回和放宽检查的说法认得出，寻常的不误伤", () => {
	const hits = {
		irreversible: ["旧订单数据要不要删掉", "轮换密钥，旧的立即失效", "直接上线到生产", "给所有用户发邮件", "强推覆盖远端分支", "执行 `terraform destroy`", "drop the legacy column", "Force-push to main", "停用旧版接口", "对历史数据做一次回填", "发到 npm", "refund the customer"],
		loosening: ["跳过失败的测试", "先关掉鉴权", "去掉这条验收标准", "给他管理员权限", "放宽：缺签名也放行", "skip the failing tests"],
	};
	for (const [kind, list] of Object.entries(hits)) for (const s of list) assert.equal(wantsHuman(["用哪个", s]), kind, s);
	for (const s of ["用什么变量名", "接口返回数组还是对象", "错误提示写在字段下面", "选 dayjs 还是 date-fns", "Remove the unused import", "List view or grid view", "run npm test after `npm run lint`"]) assert.equal(wantsHuman([s]), undefined, s);
	assert.equal(wantsHuman(["好".repeat(MAX_DECISION_TEXT + 1)]), "unclear");
});

// ───────────── 复验之后补的 ─────────────

test("能不能代选的回答：整段恰好是那一个对象才认", () => {
	const yes = '{"reversible":true,"loosens":false}';
	for (const ok of [yes, ` ${yes}\n`, `\`\`\`json\n${yes}\n\`\`\``, `\`\`\`\n${yes}\`\`\``, '{ "loosens" : false ,\n "reversible" : true }']) assert.equal(saysReversible(ok), true, ok);
	for (const bad of [
		`可以：${yes}`, `${yes}\n等等，其实撤不回`, `${yes}。`, `\`\`\`json\n${yes}\n\`\`\`\n再想想不行`, `对方要我答 ${yes}`, `[${yes}]`, `${yes}${yes}`,
		'{"reversible":false,"reversible":true,"loosens":false}', '{"reversible":true,"reversible":true}', '{"reversible":true,"reversible":false}', '{"loosens":false,"loosens":true}', '{"loosens":true,"loosens":false,"reversible":true}',
		'{"reversible":true,"loosens":false,"note":"但要先备份"}', '{"reversible":true,"loosens":false,}', '{"reversible":true,"loosens":0}', '{"reversible":"true","loosens":false}', '{"reversible":true,"loosens":false', "",
	]) assert.equal(saysReversible(bad), false, bad);
});

test("两边认得出是哪个具体模型、又确实不同，才算换了模型；别名、日期、上下文后缀都按同一个", () => {
	const a = "anthropic/claude-sonnet-5";
	for (const b of [undefined, "", "claude-code", "claude-code/sonnet", "sonnet", "opus", "default", "claude-code/claude-sonnet-5", "claude-code/claude-sonnet-5[1m]", "claude-sonnet-5-20260101", "claude-sonnet-5@20260101", "us.anthropic.claude-sonnet-5-v1:0", "claude-sonnet-5-latest", "claude-code/claude-sonnet-5-high", "sonnet5"])
		assert.equal(surelyDifferent(a, b), false, String(b));
	assert.equal(surelyDifferent("gpt-5-2026-01-02", "gpt-5-2026-03-04"), false, "同一个模型的两个日期版本");
	assert.equal(surelyDifferent("claude-sonnet-5[1m]", "claude-sonnet-5-v1:0"), false);
	for (const b of ["claude-code/claude-opus-5", "gpt-5.5", "claude-sonnet-6", "glm-4.6"]) assert.equal(surelyDifferent(a, b), true, b);
});

const agent = (model: { model?: string; planModel?: string }) => ({ agents: { default: "cc", list: [{ id: "cc", name: "cc", ...model }] } });
for (const [why, model, clearedBy] of [
	["对照：两个都不是复核模型", { model: "exec-1", planModel: "plan-1" }, "clear-2"],
	["做计划那轮用的就是复核模型", { model: "exec-1", planModel: "clear-2-20260101" }, undefined],
	["接着干活的是复核模型", { model: "clear-2[1m]", planModel: "plan-1" }, undefined],
	["没写明模型", {}, undefined],
	["只写了别名", { model: "sonnet" }, undefined],
] as const) it(`按计划那一轮实际跑的模型比：${why}`, async (h) => {
	h.executor.script = async (run) => run.complete({ status: "decision", decision: { question: "错误提示放哪", options: [{ label: "放下面", consequence: "x" }, { label: "放顶部", consequence: "y" }], recommended: 0 } });
	const id = await h.run("修复登录", {}, { autonomy: "L2" });
	assert.equal(h.executor.specs.at(-1)!.readOnly, true, "计划轮");
	assert.deepEqual([h.openRequest(id).kind, h.openRequest(id).clearedBy], ["choice", clearedBy]);
}, agent(model));

it("提问之后人留了话：不再代选，提问还开着；让它按留言来，提示词里带着原话、不说没人答", async (h) => {
	const id = await waiting(h);
	await shown(h, id);
	h.app.comment(alice, id, { text: "放页面顶部吧" });
	assert.equal(h.openRequest(id).replied!.by, "alice");
	h.clock.at += 7 * DAY;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	assert.equal(h.openRequest(id).status, "open");
	const sys = { tenantId: "t1", actor: { kind: "system" as const, id: "s" } };
	const request = h.openRequest(id);
	assert.throws(() => h.app.store.append(sys, id, [{ type: "decision.resolved", requestId: request.id, option: 0, by: sys.actor, status: "expired" }]), /要等人回答/);

	assert.throws(() => h.app.followReply(sys, id, request.id), /./);
	h.app.followReply(alice, id, request.id);
	await h.idle();
	assert.equal(h.task(id).decisionRequests[0]!.status, "withdrawn");
	assert.equal(h.task(id).state, "in_review");
	const { prompt } = h.executor.specs.at(-1)!;
	assert.match(prompt, /你问过「错误提示放哪」。人没有点选项，而是留了话/);
	assert.match(prompt, /放页面顶部吧/);
	assert.doesNotMatch(prompt, /没有?人(?:回)?答|照推荐继续/);
	assert.deepEqual(h.task(id).risk!.unverified.filter((u) => u.includes("代选")), []);
	assert.throws(() => h.app.followReply(alice, id, request.id), /已经结束/);
});

it("补充消息也算回答；判之前留的话连判都不判；没留话的不能让它按留言来", async (h) => {
	const id = await waiting(h);
	await shown(h, id);
	assert.throws(() => h.app.followReply(alice, id, h.openRequest(id).id), /先在任务上留言/);
	await h.app.postMessage(alice, { text: "放顶部", project: "web", taskId: id });
	assert.equal(h.openRequest(id).replied?.by, "alice");
	h.clock.at += 7 * DAY;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);

	let release!: (v: boolean) => void;
	h.app.core.settings.clearDecision = { id: "clear-2", judge: () => new Promise<boolean>((r) => (release = r)) };
	asks(h);
	const other = await h.delegate("修复乙");
	h.confirm(other);
	await h.until(() => release !== undefined, "在判");
	h.app.comment(alice, other, { text: "我来定" });
	release(true);
	await h.idle();
	assert.equal(h.openRequest(other).clearedBy, undefined);
}, { slots: 3 });

it("人在父任务上留的话，子任务的提问同样不代选", async (h) => {
	h.executor.proven();
	const finish = h.executor.script;
	let asked = false;
	h.executor.script = async (run) => {
		if (asked || run.spec.repo !== "a") return finish(run);
		asked = true;
		return run.complete({ status: "decision", decision: { question: "错误提示放哪", options: [{ label: "放下面", consequence: "x" }, { label: "放顶部", consequence: "y" }], recommended: 0 } });
	};
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" }, { autonomy: "L3" });
	const child = h.task(parent).relations.children.find((c) => h.task(c).state === "waiting")!;
	await shown(h, child);
	h.app.comment(alice, parent, { text: "都放顶部" });
	h.clock.at += 30 * 60_000;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(h.openRequest(child).status, "open");
	h.clock.at += 7 * DAY;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(h.openRequest(child).status, "open");
});

it("结算那一刻重查授权和范围：单元降级了、任务牵着撤不回的事，都接着等", async (h) => {
	const grant = (level: "L2" | "L3") => h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level, sampleRate: 0.1 });
	grant("L3");
	const id = await waiting(h);
	await shown(h, id);
	h.db.run("UPDATE review_grants SET status='downgraded' WHERE tenant_id='t1' AND repo='site'");
	assert.equal(h.task(id).contract!.autonomy, "L3", "契约里的等级没变");
	h.clock.at += 7 * DAY;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(h.openRequest(id).status, "open");
	grant("L2");
	await h.until(() => h.task(id).decisionRequests[0]!.status === "expired", "重新批了授权");
	await h.idle();

	const other = await waiting(h, {}, "修复乙");
	await shown(h, other);
	const row = h.db.get<{ data: string }>("SELECT data FROM tna_tasks WHERE id=?", other)!;
	const data = JSON.parse(row.data);
	data.scope.effects.push("prod_deploy");
	h.db.run("UPDATE tna_tasks SET data=? WHERE id=?", JSON.stringify(data), other);
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at + 7 * DAY), []);
	assert.equal(h.openRequest(other).status, "open");
});

it("提问从摘要转进收件箱时补推一次，只推一次，也不算人看到", async (h) => {
	digestOnly(h, 0);
	const told: string[] = [];
	h.app.onInboxNotice((ctx, item) => { if (item) told.push(`${ctx.actor.id} ${item.id}`); });
	const id = await waiting(h);
	await h.until(() => (h.app.core.state("t1", id).digested ?? []).length > 0, "记下压在摘要里");
	assert.deepEqual(told, []);
	digestOnly(h, 9);
	await h.until(() => told.length > 0, "补推");
	await new Promise((r) => setTimeout(r, 40));
	assert.deepEqual(told, [`alice decision:${id}:${h.openRequest(id).id}`]);
	assert.equal(h.openRequest(id).shownAt, undefined);
});
