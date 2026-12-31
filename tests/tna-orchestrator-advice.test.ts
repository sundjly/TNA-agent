import assert from "node:assert/strict";
import { test } from "node:test";
import { renderBrief } from "../src/tna/task/service.ts";
import type { TaskEventBody } from "../src/tna/types.ts";
import { as, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const alice = as("alice");
const it = (name: string, run: (h: Harness) => Promise<void>, options: HarnessOptions = {}) => test(name, async () => {
	const h = harness(options);
	await h.app.start();
	try {
		await run(h);
		assert.deepEqual(h.app.store.rebuild("t1").mismatched, []);
	} finally {
		await h.close();
	}
});
const L0 = { autonomy: "L0" };

it("L0：起一次只读运行，建议交给人；调高后带着建议动手", async (h) => {
	h.executor.script = async (run) => run.complete(run.spec.readOnly ? { summary: "先改超时时间", plan: ["改配置", "补测试"], uncertainties: ["移动端是否也走这里"] } : {});
	const id = await h.run("修复登录超时", {}, L0);
	const [spec] = h.executor.specs;
	assert.equal(spec!.readOnly, true);
	assert.equal(spec!.stepApproval, false);
	assert.match(spec!.prompt, /本轮只给建议[^]*这件事由人来做/);
	const task = h.task(id);
	assert.equal(task.state, "waiting");
	assert.equal(task.ball, "human");
	assert.match(task.advice!.text, /先改超时时间[^]*拿不准的：\n- 移动端是否也走这里/);
	assert.deepEqual(task.plan.map((p) => [p.text, p.status]), [["改配置", "pending"], ["补测试", "pending"]]);
	assert.equal(h.types(id).includes("work.submitted"), false);
	assert.equal(h.app.inbox(alice).items.filter((x) => x.taskId === id).length, 1);
	assert.match(renderBrief(h.app.tasks.brief(alice, id)), /## agent 的建议\n- 先改超时时间/);

	h.app.setAutonomy(alice, id, "L3", "让它做");
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.equal(h.executor.specs[1]!.readOnly, false);
	assert.match(h.executor.specs[1]!.prompt, /现在可以动手了[^]*先改超时时间/);
});

it("L0：要人决定的、做不下去的都写进建议，不来打断", async (h) => {
	h.executor.script = async (run) => run.complete({ status: "decision", summary: "两条路都行", decision: { question: "用哪个库", options: [{ label: "甲", consequence: "小" }, { label: "乙", consequence: "快" }], recommended: 0 } });
	const id = await h.run("修复登录超时", {}, L0);
	assert.equal(h.task(id).interruptsUsed, 0);
	assert.deepEqual(h.task(id).decisionRequests, []);
	assert.match(h.task(id).advice!.text, /两条路都行\n要你决定：用哪个库\n- 甲: 小/);
	h.executor.script = async (run) => run.complete({ status: "blocked", summary: "看不到后端仓库" });
	const stuck = h.task(await h.run("改首页的文案", {}, L0));
	assert.match(stuck.advice!.text, /看不到后端仓库/);
	assert.equal(stuck.runs, 1, "说不出办法也交上来，不退回去重写");
});

it("L0：执行端来要批准的一步一律拒绝，不问人", async (h) => {
	let allowed: boolean | undefined;
	h.executor.script = async (run) => {
		allowed = await run.waitApproval("a1");
		return run.complete({ summary: "建议" });
	};
	const id = await h.run("修复登录超时", {}, L0);
	assert.equal(allowed, false);
	assert.equal(h.types(id).includes("decision.requested"), false);
	assert.ok(h.task(id).advice);
});

it("L0：执行端保证不了只读就不跑，照旧等人", async (h) => {
	h.executor.readsOnly = () => false;
	const id = await h.run("修复登录超时", {}, L0);
	assert.equal(h.executor.starts.length, 0);
	assert.ok(h.app.inbox(alice).items.some((x) => x.taskId === id && x.ask.includes("L0")));
});

it("L0：看到一半调高，停下这次重新开工；接管之后不再给建议", async (h) => {
	h.executor.script = async (run) => {
		if (run.spec.readOnly) { await run.onAbort; return { kind: "aborted" }; }
		return run.complete({});
	};
	const id = await h.delegate();
	h.confirm(id, L0);
	await h.until(() => h.executor.starts.length === 1);
	h.app.setAutonomy(alice, id, "L3", "让它做");
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	const other = await h.delegate("改首页的文案");
	h.confirm(other, L0);
	await h.until(() => h.executor.starts.length === 3);
	h.app.takeOver(alice, other);
	await h.idle();
	assert.equal(h.task(other).advice, undefined);
	assert.equal(h.executor.starts.length, 3);
});

it("L0：看到一半进程没了，回来接着出建议；给过一次就不再跑", async (h) => {
	let release = () => {};
	const gate = new Promise<void>((r) => { release = r; });
	h.executor.script = async (run) => { await gate; return run.complete({ summary: "建议" }); };
	const id = await h.delegate();
	h.confirm(id, L0);
	await h.until(() => h.executor.starts.length === 1);
	await h.crash();
	release();
	await h.restart();
	await h.idle();
	assert.equal(h.task(id).advice!.text, "建议");
	const runs = h.task(id).runs;
	h.app.setAutonomy(alice, id, "L0", "不变");
	await h.idle();
	assert.equal(h.task(id).runs, runs);
});

it("状态机：L0 的运行必须标明只出建议，而且不能提交结果", async (h) => {
	h.executor.script = async (run) => { await run.onAbort; return { kind: "aborted" }; };
	const id = await h.delegate();
	h.confirm(id, L0);
	await h.until(() => h.executor.starts.length === 1);
	const append = (body: TaskEventBody) => h.app.store.append(h.app.core.agent(h.task(id)), id, [body]);
	assert.throws(() => append({ type: "run.started", runId: "r2", manifestId: "m", model: "x", reason: "resumed" }), /L0 任务不允许 agent 执行/);
	assert.throws(() => append({ type: "work.submitted", runId: h.task(id).currentRunId!, changeGroups: [], notes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] } }), /不能提交结果/);
	assert.equal(h.task(id).state, "running");
});

it("L0：给过建议、动过手的任务降回来重试，不再跑一遍，停下等人", async (h) => {
	h.executor.script = async (run) => (run.spec.readOnly ? run.complete({ summary: "建议" }) : { kind: "failed", reason: "崩了" });
	const id = await h.run("修复登录超时", {}, L0);
	h.app.setAutonomy(alice, id, "L3", "让它做");
	await h.idle();
	assert.equal(h.task(id).state, "failed");
	h.app.setAutonomy(alice, id, "L0", "还是我来");
	h.app.retry(alice, id, "再看看");
	await h.idle();
	assert.equal(h.task(id).state, "waiting");
	assert.equal(h.executor.starts.length, 2);
});

it("L0：打断额度是 0，执行端来要批准也不停下要预算；费用照查", async (h) => {
	let allowed: boolean | undefined;
	h.executor.script = async (run) => {
		allowed = await run.waitApproval("a1");
		return run.complete({ summary: "建议" });
	};
	const id = await h.run("修复登录超时", {}, { ...L0, budget: { timeMin: 60, costUsd: 5, interrupts: 0 } });
	assert.deepEqual([allowed, h.task(id).decisionRequests.length, h.executor.starts.length], [false, 0, 1]);
	assert.ok(h.task(id).advice);
});

it("L0 只给建议的运行不联网；出计划的照旧可以", async (h) => {
	h.executor.script = async (run) => run.complete(run.spec.readOnly ? { summary: "建议", plan: ["甲", "乙"] } : {});
	await h.run("修复登录超时", {}, L0);
	await h.run("改首页文案", {}, { autonomy: "L2" });
	assert.deepEqual(h.executor.specs.slice(0, 2).map((s) => [s.readOnly, s.noWeb]), [[true, true], [true, undefined]]);
}, { autonomy: "L2" });
