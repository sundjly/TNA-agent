import assert from "node:assert/strict";
import { test } from "node:test";
import { renderBrief } from "../src/tna/task/service.ts";
import { alice, as, harness, type Harness } from "./fixtures/tna-fakes.ts";

const it = (name: string, body: (h: Harness) => Promise<void>) => test(name, async () => {
	const h = harness();
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});

/** 上游先不确认，下游确认了等它 */
async function chain(h: Harness, on = "web"): Promise<{ up: string; down: string }> {
	const up = await h.delegate("先做接口", on === "web" ? {} : { project: on, actor: "mallory" });
	const down = await h.delegate("再做界面");
	h.app.store.append(alice, down, [{ type: "relation.added", relation: "dependsOn", taskId: up }]);
	h.confirm(down);
	await h.idle();
	return { up, down };
}

it("依赖没好：转等待、写明在等谁、球在外部；验收后自动开跑，不用人动", async (h) => {
	const { up, down } = await chain(h);
	const waiting = h.task(down);
	assert.deepEqual([waiting.state, waiting.ball, waiting.waitingOn], ["waiting", "external", { kind: "dependency", reason: `等依赖完成：「先做接口」（${up}）`, taskIds: [up] }]);
	assert.equal(h.executor.starts.length, 0);
	assert.match(renderBrief(h.app.tasks.brief(alice, down)), /下一步：外部：等依赖完成（task_\d+），好了自动接着做\n状态：waiting，球在 external（等依赖完成：「先做接口」/);
	assert.ok(!h.app.inbox(alice).items.some((i) => i.taskId === down), "等依赖不占人的收件箱");
	const events = h.events(down).length;
	h.app.core.kick();
	await h.idle();
	assert.equal(h.events(down).length, events, "没有变化就不写事件");

	h.confirm(up);
	await h.idle();
	assert.equal(h.task(down).state, "waiting", "上游只是待审，还不算完成");
	h.accept(up);
	await h.idle();
	assert.equal(h.task(down).state, "in_review", h.task(down).failure?.reason);
	const left = h.events(down).find((e) => e.body.type === "waiting.left")!.body;
	assert.deepEqual(left, { type: "waiting.left", to: "ready", reason: "依赖已就绪" });
});

it("别的项目的依赖只写编号，不带标题", async (h) => {
	const { up, down } = await chain(h, "secret");
	assert.equal(h.task(down).waitingOn!.reason, `等依赖完成：${up}`);
	assert.ok(!JSON.stringify(h.app.tasks.brief(alice, down)).includes("先做接口"));
});

it("等的对象变了改说明；依赖被取消就失败并说明", async (h) => {
	const { up, down } = await chain(h);
	const other = await h.delegate("顺便改文案");
	h.app.store.append(alice, down, [{ type: "relation.added", relation: "dependsOn", taskId: other }]);
	await h.idle();
	assert.deepEqual(h.task(down).waitingOn!.taskIds, [up, other]);
	h.app.cancel(alice, up, "不做了");
	await h.idle();
	assert.deepEqual([h.task(down).state, h.task(down).failure!.reason], ["failed", `依赖的任务 ${up} 已取消`]);
});

it("等依赖时重启照样算数；返工时冒出来的依赖，等完接着按修改意见做", async (h) => {
	const { up, down } = await chain(h);
	await h.crash();
	await h.restart();
	await h.idle();
	assert.equal(h.task(down).state, "waiting");
	h.confirm(up);
	await h.idle();
	h.accept(up);
	await h.idle();
	const late = await h.delegate("又一个前置");
	h.app.store.append(alice, down, [{ type: "relation.added", relation: "dependsOn", taskId: late }]);
	h.app.requestChanges(alice, down, { expectedVersion: h.task(down).version, summary: "按钮改蓝" });
	await h.idle();
	assert.deepEqual([h.task(down).state, h.task(down).ball], ["waiting", "external"]);
	const runs = h.task(down).runs;
	h.confirm(late);
	await h.idle();
	h.accept(late);
	await h.idle();
	assert.equal(h.task(down).state, "in_review", h.task(down).failure?.reason);
	assert.equal(h.task(down).runs, runs + 1);
	const last = h.events(down).findLast((e) => e.body.type === "run.started")!.body;
	assert.equal(last.type === "run.started" && last.reason, "changes");
	assert.match(h.executor.specs.at(-1)!.prompt, /按钮改蓝/);
});

it("需求自己的依赖：子任务都就绪了还没好就等着，好了再聚合", async (h) => {
	const up = await h.delegate("先定规范");
	const id = await h.delegate("跨仓库改动", { project: "multi", kind: "requirement" });
	h.app.store.append(alice, id, [{ type: "relation.added", relation: "dependsOn", taskId: up }]);
	h.confirm(id);
	await h.idle();
	assert.deepEqual([h.task(id).state, h.task(id).ball], ["waiting", "external"]);
	h.confirm(up);
	await h.idle();
	h.accept(up);
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.deepEqual(h.app.store.rebuild("t1").mismatched, []);
});

it("等依赖的任务可以接管、取消", async (h) => {
	const { down } = await chain(h);
	assert.equal(h.app.takeOver(alice, down).state, "running");
	const again = await chain(h);
	assert.equal(h.app.cancel(as("alice"), again.down, "不做了").state, "cancelled");
});
