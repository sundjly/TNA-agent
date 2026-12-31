/** 备选 agent（技术方案 §6.6.1）：自检用尽才换人事先点名的那个，新工作区从头做，只换一次。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecResult } from "../src/tna/orchestrator/ports.ts";
import { alice, harness, type Harness } from "./fixtures/tna-fakes.ts";

const agent = (id: string, extra = {}) => ({ id, name: id.toUpperCase(), model: `${id}-model`, ...extra });
const AGENTS = { default: "first", list: [agent("first"), agent("second"), agent("third")] };
const FALLBACK = { fallback: { agent: "second" } };
const RED: ExecResult = { code: 1, stdout: "免运费算错了", stderr: "", timedOut: false };
const GREEN: ExecResult = { code: 0, stdout: "ok", stderr: "", timedOut: false };

const it = (name: string, body: (h: Harness) => Promise<void>, options = {}) => test(name, async () => {
	const h = harness({ agents: AGENTS, ...options });
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});
const who = (h: Harness) => h.executor.specs.map((s) => s.agent);
const swaps = (h: Harness, id: string) => h.events(id).filter((e) => e.body.type === "executor.changed");
/** 只有这个 agent 做的过得了检查 */
const onlyPasses = (h: Harness, winner: string | undefined) => {
	h.executor.execResult = (_c, ref) => (h.executor.specs.findLast((s) => s.sessionRef === ref)?.agent === winner ? GREEN : RED);
};

it("主 agent 自检用尽：换备选，在全新工作区从头做，带着没过的检查；做成了就送审", async (h) => {
	onlyPasses(h, "second");
	const id = await h.run(undefined, {}, FALLBACK);
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.deepEqual(who(h), ["first", "first", "first", "second"], "退回两次用尽才换");
	const last = h.executor.specs.at(-1)!;
	assert.notEqual(last.sessionRef, h.executor.specs[0]!.sessionRef);
	assert.match(last.prompt, /没做成，换你从头做/);
	assert.match(last.prompt, /免运费算错了/);
	assert.equal(task.ownership.executor, "agent:second");
	const [swap] = swaps(h, id);
	assert.equal(swap!.actor.kind, "system");
	assert.equal(h.verifications.length, 1, "没过的那份不花独立验证的钱");
	assert.equal(h.verifications[0]!.executorModel, "second/second-model");
	assert.equal(task.contract!.criteria[0]!.status, "pass");
	assert.equal(task.decisionRequests.length, 0, "没有打断人");
	h.accept(id);
	await h.idle();
	const refs = new Set(h.executor.specs.map((s) => s.sessionRef));
	assert.deepEqual(new Set(h.executor.released), refs, "两个工作区都清掉");
});

it("备选也不行：只换一次，带着没过的结果交给人；人要求修改后还是它做，不再来回换", async (h) => {
	onlyPasses(h, undefined);
	const id = await h.run(undefined, {}, FALLBACK);
	assert.equal(h.task(id).state, "in_review");
	assert.equal(h.task(id).contract!.criteria[0]!.status, "fail");
	assert.deepEqual(who(h), ["first", "first", "first", "second", "second", "second"]);
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "再改改" });
	await h.idle();
	assert.deepEqual([...new Set(who(h).slice(6))], ["second"]);
	assert.equal(swaps(h, id).length, 1);
});

it("没点名、备选不在线、备选已经从配置里拿掉：都不换，照旧交给人", async (h) => {
	onlyPasses(h, "second");
	await h.run();
	assert.ok(!who(h).includes("second"));
	for (const list of [[agent("first"), agent("second", { offline: true })], [agent("first"), agent("third")]]) {
		const agents = { default: "first", list: AGENTS.list };
		const x = harness({ agents });
		await x.app.start();
		onlyPasses(x, "second");
		const id = await x.delegate();
		x.confirm(id, FALLBACK);
		agents.list = list;
		await x.idle();
		assert.deepEqual([x.task(id).state, [...new Set(who(x))], swaps(x, id).length], ["in_review", ["first"], 0]);
		await x.close();
	}
});

it("预算是同一份：前一个花掉的照算，换过去就超了的先停下问", async (h) => {
	onlyPasses(h, "second");
	const id = await h.run(undefined, {}, { ...FALLBACK, budget: { timeMin: 60, costUsd: 0.3, interrupts: 5 } });
	assert.equal(h.task(id).state, "waiting");
	assert.equal(h.openRequest(id).kind, "budget");
	assert.ok(h.task(id).usage.costUsd >= 0.3);
});

it("拆成子任务：各自沿用备选；本来就交给备选做的那步没有备选", async (h) => {
	const id = await h.delegate();
	h.confirm(id, { ...FALLBACK, subtasks: [
		{ key: "a", goal: "写接口", repo: "site", criteriaIds: [], dependsOn: [] },
		{ key: "b", goal: "写页面", repo: "site", criteriaIds: [], dependsOn: ["a"], executor: { agent: "second" } },
	] });
	const [a, b] = h.task(id).relations.children.map((c) => h.task(c).contract!);
	assert.deepEqual([a!.fallback, b!.fallback], [{ agent: "second" }, undefined]);
});

it("确认时拦下：和执行的是同一个、没配置的、L0、又选了比稿", async (h) => {
	const id = await h.delegate();
	const refuse = (extra: object, why: RegExp) => assert.throws(() => h.confirm(id, extra as Record<string, unknown>), why);
	refuse({ fallback: { agent: "first" } }, /同一个 agent/);
	refuse({ fallback: { agent: "first", model: "first-model" } }, /同一个 agent/);
	refuse({ executor: { agent: "second" }, ...FALLBACK }, /同一个 agent/);
	refuse({ fallback: { agent: "nobody" } }, /没有配置这个 agent/);
	refuse({ ...FALLBACK, autonomy: "L0" }, /由人自己做/);
	refuse({ ...FALLBACK, rivals: [{ agent: "third" }] }, /不用再指定备选/);
	assert.equal(h.task(id).state, "clarifying");
});

it("系统只能换成契约里点过名的那个", async (h) => {
	const id = await h.run(undefined, {}, FALLBACK);
	const system = { tenantId: "t1", actor: { kind: "system" as const, id: "orchestrator" } };
	const swap = (executor: { agent: string; model?: string }) => h.app.store.append(system, id, [{ type: "executor.changed", executor, reason: "试" }]);
	assert.throws(() => swap({ agent: "third" }), /契约里的备选/);
	assert.throws(() => swap({ agent: "second", model: "贵的" }), /契约里的备选/);
	const plain = await h.run("另一件事");
	assert.throws(() => h.app.store.append(system, plain, [{ type: "executor.changed", executor: { agent: "second" }, reason: "试" }]), /契约里的备选/);
});

it("有人接管过、送审过的不换：不把人改过、看过的东西丢掉", async (h) => {
	onlyPasses(h, "first");
	const id = await h.run(undefined, {}, FALLBACK);
	assert.equal(h.task(id).state, "in_review");
	h.executor.execResult = () => RED;
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "再改改" });
	await h.idle();
	assert.deepEqual([[...new Set(who(h))], new Set(h.executor.specs.map((s) => s.sessionRef)).size], [["first"], 1]);

	h.executor.script = async (run) => { await run.onAbort; return { kind: "aborted" } as never; };
	const mine = await h.delegate("另一件事");
	h.confirm(mine, FALLBACK);
	await h.until(() => h.task(mine).state === "running", "开跑");
	h.app.takeOver(alice, mine);
	await h.idle();
	h.executor.script = async (run) => run.complete({});
	h.app.handBack(alice, mine, "在我改的上面接着做");
	await h.idle();
	assert.equal(swaps(h, mine).length, 0);
	assert.equal(new Set(h.executor.specs.filter((s) => s.taskId === mine).map((s) => s.sessionRef)).size, 1);
});

it("换过一次之后，人再换成第三个：它用尽也不会换回备选", async (h) => {
	onlyPasses(h, undefined);
	const id = await h.run(undefined, {}, FALLBACK);
	h.app.setExecutor(alice, id, { agent: "third" }, "试试它");
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "再改改" });
	await h.idle();
	assert.deepEqual([...new Set(who(h).slice(6))], ["third"]);
	assert.equal(swaps(h, id).filter((e) => e.actor.kind === "system").length, 1);
});

it("前一个 agent 的变更说明不安到备选的改动上", async (h) => {
	onlyPasses(h, "second");
	h.executor.script = async (run) => {
		run.write("src/x.ts", `// ${run.spec.agent}`);
		return run.complete({ changeGroups: run.spec.agent === "first" ? [{ intent: "甲的做法", summary: "甲", files: ["src/x.ts"] }] : [] });
	};
	const id = await h.run(undefined, {}, FALLBACK);
	assert.deepEqual(h.task(id).changeGroups.map((g) => g.intent), ["未说明的改动"]);
});
