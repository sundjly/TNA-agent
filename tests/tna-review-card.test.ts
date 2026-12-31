import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import type { Task } from "../src/tna/types.ts";
import { buildCard, checkInspection, groupBatch, groupHomogeneous } from "../src/tna/review/card.ts";
import { baselineInput } from "../src/tna/review/evaluate.ts";
import { buildInbox, type InboxInput, pointsAtStake } from "../src/tna/review/inbox.ts";
import { assessRisk } from "../src/tna/review/risk.ts";

function reviewed(id: string, mutate: (t: Task) => void = () => {}): Task {
	const i = baselineInput([], [{ path: "src/a.ts", added: ["const a = 1;"] }]);
	const t = i.task;
	t.id = id;
	t.title = id;
	t.verifier = i.verifier!;
	mutate(t);
	t.risk = assessRisk(i);
	return t;
}

test("全部通过时直接可接受", () => {
	const card = buildCard({ task: reviewed("t1") });
	assert.equal(card.verdictLine, "验收标准 1/1 条已证明，没有未检查的项");
	assert.deepEqual(card.mustInspect, []);
	assert.deepEqual(card.actions, ["accept", "request_changes", "take_over", "reject"]);
	assert.equal(card.confirmations.required, 1);
	checkInspection(card, []);
});

test("失败、未验证、验证器不可用时结论行不得出现肯定表述", () => {
	const variants: ((t: Task) => void)[] = [
		(t) => { t.contract!.criteria[0]!.status = "fail"; },
		(t) => { t.contract!.criteria[0]!.status = "needs_judgment"; },
		(t) => { delete t.verifier; },
		(t) => { t.verifier!.conclusion = "unavailable"; },
		(t) => { t.verifier!.findings = [{ severity: "blocker", text: "x" }]; },
		(t) => { t.agentNotes = { tradeoffs: [], rejectedOptions: [], uncertainties: [] }; },
		(t) => { t.contract!.criteria = []; },
	];
	for (const v of variants) assert.doesNotMatch(buildCard({ task: reviewed("t", v) }).verdictLine, /全部通过|没有未检查的项/);
	const noRisk = reviewed("t");
	delete noRisk.risk;
	const card = buildCard({ task: noRisk });
	assert.equal(card.risk, "R3");
	assert.doesNotMatch(card.verdictLine, /全部通过|没有未检查的项/);
});

test("敏感面：通过但需要判断，且必须展开后才能接受", () => {
	const task = reviewed("t1");
	task.risk = { ...task.risk!, level: "R2", sensitiveSurfaces: ["鉴权"] };
	const card = buildCard({ task });
	assert.equal(card.verdictLine, "验收标准 1/1 条已证明，1 处需要你判断");
	assert.deepEqual(card.mustInspect, ["risk"]);
	assert.throws(() => checkInspection(card, ["criteria"]), (e: TnaError) => e.code === "forbidden" && e.message.includes("risk"));
	checkInspection(card, ["risk"]);
	assert.deepEqual(buildCard({ task: reviewed("t2"), reviewDepthBump: 1, paceWarning: "慢一点" }).mustInspect, ["criteria", "changes"]);
});

test("R3 需要两次确认；双人要求下同一人只算一次", () => {
	const task = reviewed("t1", (t) => { t.scope!.effects.push("prod_deploy"); });
	assert.equal(buildCard({ task }).confirmations.required, 2);
	assert.deepEqual(buildCard({ task }).confirmations.by, []);
	task.reviewConfirmations = ["u1", "u1"];
	assert.deepEqual(buildCard({ task }).confirmations.by, ["u1", "u1"]);
	assert.deepEqual(buildCard({ task, requireTwoPeople: true }).confirmations.by, ["u1"]);
	task.state = "accepted";
	task.acceptedBy = { actor: { kind: "human", id: "u2" }, confirmations: ["u2"] };
	assert.deepEqual(buildCard({ task }).confirmations.by, ["u2"]);
});

const group = (intent: string, file: string, summary = "改") => ({ intent, summary, artifactRefs: [], files: [file] });

test("父任务：共性合并、逐个差异、子任务失败不被掩盖", () => {
	const parent = reviewed("p", (t) => { t.kind = "requirement"; t.contract!.criteria[0]!.status = "pending"; });
	delete parent.risk;
	delete parent.verifier;
	const a = reviewed("a", (t) => { t.changeGroups = [group("加超时", "a.ts"), group("改文案", "b.ts")]; });
	const b = reviewed("b", (t) => { t.changeGroups = [group("加超时。", "c.ts")]; });
	const ok = buildCard({ task: parent, children: [a, b] });
	assert.equal(ok.criteria[0]!.status, "pass");
	assert.equal(ok.risk, "R0");
	assert.equal(ok.verdictLine, "改动：加超时。验收标准 1/1 条已证明，没有未检查的项");
	assert.deepEqual(ok.batch!.commonGroups.map((g) => g.files), [["a.ts", "c.ts"]]);
	assert.equal(ok.batch!.perTaskDiffs.a!.length, 1);
	assert.deepEqual(ok.batch!.perTaskDiffs.b, []);

	const bad = reviewed("c", (t) => { t.contract!.criteria[0]!.status = "fail"; });
	// 没通过的标准只在标准区块说；这里另给一个真正没检查到的缺口
	bad.risk!.unverified.push("依赖升级后的行为没有测试覆盖");
	const card = buildCard({ task: parent, children: [a, bad] });
	assert.equal(card.risk, "R2");
	assert.equal(card.criteria[0]!.status, "fail");
	assert.match(card.verdictLine, /未通过/);
	assert.ok(card.unverified.some((u) => /（仓库：[^）]+）$/.test(u)), JSON.stringify(card.unverified));
	assert.ok(card.mustInspect.includes("criteria"));
});

test("异质子任务没有共性；同质独立任务建议批量", () => {
	assert.deepEqual(groupBatch([reviewed("a", (t) => { t.changeGroups = [group("加缓存", "a")]; }), reviewed("b", (t) => { t.changeGroups = [group("删日志", "b")]; })]).commonGroups, []);
	const goal = (id: string, text: string) => reviewed(id, (t) => { t.intent.goal = text; });
	const groups = groupHomogeneous([goal("a", "升级订单服务的日志库到 v2"), goal("b", "升级支付服务的日志库到 v3"), goal("c", "给首页加深色模式")]);
	assert.deepEqual(groups, [{ taskType: "bug-fix", project: "p", taskIds: ["a", "b"] }]);
});

const inbox = (tasks: Task[], more: Partial<InboxInput> = {}) =>
	buildInbox({ tasks, blocking: () => 0, actor: "u1", interruptLimit: 100, interruptsToday: 0, notices: [], ...more });
const request = (taskId: string, kind: "choice" | "budget" = "choice") => ({
	id: `d-${taskId}`, taskId, kind, question: "选哪个", options: [{ label: "a", consequence: "" }, { label: "b", consequence: "" }],
	recommended: 0, timeout: { afterMin: 1, defaultOption: "keep_waiting" as const }, createdAt: 10, status: "open" as const,
});

test("分类、归属、父子聚合与通知", () => {
	const parent = reviewed("p", (t) => { t.relations.children = ["k1", "k2"]; });
	const k1 = reviewed("k1", (t) => { t.relations.parent = "p"; });
	const k2 = reviewed("k2", (t) => { t.relations.parent = "p"; t.state = "waiting"; t.decisionRequests = [request("k2")]; });
	const k3 = reviewed("k3", (t) => { t.relations.parent = "p"; t.state = "failed"; t.failure = { reason: "崩了", at: 5 }; });
	const clar = reviewed("c", (t) => { t.state = "clarifying"; });
	const budget = reviewed("b", (t) => { t.state = "waiting"; t.decisionRequests = [request("b", "budget")]; });
	const other = reviewed("o", (t) => { t.ownership = { ...t.ownership, delegator: "x", reviewers: [] }; });
	const { items } = inbox([parent, k1, k2, k3, clar, budget, other], { notices: [
		{ id: "n1", taskId: "p", kind: "spot_check", ask: "抽查", since: 1 },
		{ id: "n2", taskId: "p", kind: "superseded", ask: "记忆被取代", since: 1, to: "someone" },
	] });
	assert.deepEqual(items.map((i) => `${i.category}:${i.taskId}`).sort(), ["decision:c", "decision:k2", "exception:b", "exception:k3", "notice:p", "review:p"]);
});

test("没有决策单的等人任务、契约待确认的子任务都不能静默停着", () => {
	const parent = reviewed("p", (t) => { t.state = "running"; t.relations.children = ["k1", "k2"]; });
	const k1 = reviewed("k1", (t) => { t.relations.parent = "p"; t.state = "clarifying"; });
	const k2 = reviewed("k2", (t) => { t.relations.parent = "p"; t.state = "waiting"; t.waitingOn = { kind: "human", reason: "缺少测试账号" }; });
	const dep = reviewed("d", (t) => { t.state = "waiting"; t.waitingOn = { kind: "dependency", reason: "等上游" }; });
	const { items } = inbox([parent, k1, k2, dep], {});
	assert.deepEqual(items.map((i) => `${i.category}:${i.taskId}`).sort(), ["decision:k1", "exception:k2"]);
	assert.match(items.find((i) => i.taskId === "k2")!.ask, /缺少测试账号/);
});

test("等待时长从最近一次进入当前状态算起", () => {
	const t = reviewed("r", (x) => { x.enteredAt = { in_review: 10 }; x.stateSince = 900; });
	assert.equal(inbox([t]).items[0]!.since, 900);
});

test("排序、摘要与打断上限", () => {
	const r0 = reviewed("a");
	const r3 = reviewed("z", (t) => { t.scope!.effects.push("payment"); });
	const dec = reviewed("m", (t) => { t.state = "waiting"; t.decisionRequests = [request("m")]; });
	// 等的人在看不见的项目里：免打扰扣不住，每天的上限照样管
	const five = inbox([0, 1, 2, 3, 4].map((n) => ({ ...r0, id: `w${n}` })), { waited: () => true, interruptLimit: 2 });
	assert.deepEqual([five.items.length, five.digest.length, five.items[0]!.digestible], [2, 3, false]);
	const { items, digest } = inbox([r0, r3, dec], { blocking: (id) => (id === "m" ? 3 : 0), interruptLimit: 2, interruptsToday: 2 });
	assert.deepEqual(items.map((i) => i.taskId), ["z"], "到了上限只有 R3 还打断");
	assert.ok(items.every((i) => !i.digestible));
	assert.deepEqual(digest.map((i) => i.taskId), ["m", "a"], "其余按分数排，卡着别人的在前");
	// 步骤审批压进摘要就没人看到：过了上限、免打扰里照样打断；风险照命令自己的写，旧记录没写的按最高算
	const step = (id: string, risk?: "R2") => reviewed(id, (t) => { t.state = "waiting"; t.decisionRequests = [{ ...request(id), kind: "step_approval", ...(risk ? { risk } : {}) } as never]; });
	const steps = inbox([step("s", "R2"), step("old"), dec], { interruptLimit: 1, interruptsToday: 9, hold: () => true });
	assert.deepEqual(steps.items.map((i) => [i.taskId, i.risk, i.digestible]).sort(), [["old", "R3", false], ["s", "R2", false]]);
	assert.deepEqual(steps.digest.map((i) => i.taskId), ["m"]);
	const tie = inbox([reviewed("b"), reviewed("a")]).items.map((i) => i.taskId);
	assert.deepEqual(tie, ["a", "b"]);
});

test("分数 = 风险 × 阻塞成本：卡住别人和关系到的点数一起算，等得久只在同分时排前面；附加条目用同一公式", () => {
	const wait = (id: string, since: number) => reviewed(id, (t) => { t.enteredAt = { in_review: since }; t.stateSince = since; });
	const blocking = (id: string) => ({ blocked: 3, spot: 5 } as Record<string, number>)[id] ?? 0;
	const spot = { id: "exception:spot", category: "exception" as const, taskId: "spot", title: "x", project: "p", blocking: 0, ask: "交付没成", since: 9, digestible: false };
	const { items } = inbox([wait("fresh", 900), wait("ancient", 1), wait("blocked", 950)], { blocking, extras: [spot] });
	assert.deepEqual(items.map((i) => i.taskId), ["spot", "blocked", "ancient", "fresh"]);
	const score = Object.fromEntries(items.map((i) => [i.taskId, i.score]));
	assert.equal(score.ancient, score.fresh, "等多久不进分数");
	assert.equal(score.blocked, score.fresh! * 4);
	assert.equal(items[0]!.blocking, 5, "附加条目也按它卡着几个任务算");
	const r3 = reviewed("r3", (t) => { t.scope!.effects.push("payment"); });
	assert.equal(inbox([r3, wait("a", 1)]).items[0]!.taskId, "r3");
});

test("到了打断上限：附加条目一样进摘要，只有 R3 留下；埋点不占额度，但也不特殊", () => {
	const extra = (id: string, more: object = {}) => ({ id: `exception:${id}`, category: "exception" as const, taskId: id, title: "x", project: "p", blocking: 0, ask: "y", since: 1, digestible: false, risk: "R1" as const, ...more });
	const { items, digest } = inbox([], { extras: [extra("a"), extra("b", { risk: "R3" }), extra("plant")], free: (i) => i.taskId === "plant", interruptLimit: 1, interruptsToday: 1 });
	assert.deepEqual(items.map((i) => i.taskId), ["b"]);
	assert.deepEqual(digest.map((i) => i.taskId), ["a", "plant"], "埋点留在上面就露馅了");
	const roomy = inbox([], { extras: [extra("a"), extra("a-plant"), extra("c")], free: (i) => i.taskId === "a-plant", interruptLimit: 2 });
	assert.deepEqual(roomy.items.map((i) => i.taskId), ["a", "a-plant", "c"], "真活不能被埋点挤下去");
});

test("关系到的需求点越多越靠前：自己所属的需求加上在等它的别的需求，同一个需求只算一次", () => {
	const requirement = (id: string, size: "S" | "M" | "L" | undefined, mutate: (t: Task) => void = () => {}) => reviewed(id, (t) => { t.kind = "requirement"; t.state = "running"; if (size) t.size = size; mutate(t); });
	const big = requirement("big", "L");
	const small = requirement("small", "S");
	const drafted = requirement("drafted", undefined, (t) => { t.state = "clarifying"; t.draft = { suggestedSize: "M" } as Task["draft"] & {}; });
	const done = requirement("done", "L", (t) => { t.state = "accepted"; });
	const under = (id: string, parent: string) => reviewed(id, (t) => { t.relations.parent = parent; });
	const [b1, b2, s1, d1, loose] = [under("b1", "big"), under("b2", "big"), under("s1", "small"), under("d1", "done"), reviewed("loose")];
	const byId = new Map([big, small, drafted, done, b1, b2, s1, d1, loose].map((t) => [t.id, t]));
	const find = (id: string) => byId.get(id);
	assert.equal(pointsAtStake([b1], find), 8);
	assert.equal(pointsAtStake([b1, b2], find), 8, "同一个需求只算一次");
	assert.equal(pointsAtStake([s1, b1], find), 9, "在等它的是另一个需求，加上");
	assert.equal(pointsAtStake([drafted], find), 3, "还没确认的用建议规模");
	assert.equal(pointsAtStake([d1], find), 0, "需求已经验收，不再有点数停着");
	assert.equal(pointsAtStake([loose], find), 0);
	assert.equal(pointsAtStake([under("orphan", "gone")], find), 0, "找不到上级就当零散任务");

	const points = (id: string) => pointsAtStake([byId.get(id)!], find);
	// 上级在别人名下的列表里时，子任务自己出现在收件箱；风险和等待时间都一样，只差需求规模
	const { items } = inbox([b1, s1, loose], { points });
	assert.deepEqual(items.map((i) => [i.taskId, i.points, i.score / items.at(-1)!.score]), [["b1", 8, 8], ["loose", undefined, 1], ["s1", 1, 1]]);
	// 没定规模的当 1 点，再加干等着的任务数：和没有点数时一样
	assert.equal(inbox([loose], { blocking: () => 3 }).items[0]!.score, inbox([s1], { blocking: () => 3, points }).items[0]!.score);
	// 风险和规模相乘：S 需求上的 R3 与 L 需求上的 R0 打平；R3 照旧不进摘要
	const risky = under("s2", "small");
	risky.risk = { ...risky.risk!, level: "R3" };
	byId.set("s2", risky);
	const order = inbox([b1, risky], { points }).items;
	assert.equal(order.find((i) => i.taskId === "s2")!.score, order.find((i) => i.taskId === "b1")!.score);
	assert.equal(order.find((i) => i.taskId === "s2")!.digestible, false);
});

test("两千个任务在 200ms 内", () => {
	const base = reviewed("x");
	const tasks = Array.from({ length: 2000 }, (_, n) => ({ ...base, id: `t${n}`, relations: { children: [], dependsOn: [], related: [], ...(n % 3 ? { parent: `t${n - (n % 3)}` } : {}) } }));
	const started = performance.now();
	const { items } = inbox(tasks, { interruptLimit: 5000 });
	assert.ok(performance.now() - started < 200);
	assert.equal(items.length, 667);
});

test("审阅卡列出不可逆操作类别，父任务取子任务的并集", () => {
	const parent = reviewed("p");
	const child = (id: string, irreversible: ("data_delete" | "payment")[]) => {
		const t = reviewed(id);
		t.risk = { ...t.risk!, irreversible };
		return t;
	};
	assert.deepEqual(buildCard({ task: parent }).irreversible, []);
	assert.deepEqual(buildCard({ task: parent, children: [child("a", ["data_delete"]), child("b", ["payment", "data_delete"])] }).irreversible, ["data_delete", "payment"]);
});
