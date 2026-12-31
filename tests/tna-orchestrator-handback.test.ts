import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { as, harness, type Harness } from "./fixtures/tna-fakes.ts";

const alice = as("alice");
const code = (expected: string) => (err: unknown) => err instanceof TnaError && err.code === expected;
const it = (name: string, run: (h: Harness) => Promise<void>) => test(name, async () => {
	const h = harness();
	await h.app.start();
	try {
		await run(h);
		assert.deepEqual(h.app.store.rebuild("t1").mismatched, []);
	} finally {
		await h.close();
	}
});

it("交还给 agent：原来的工作区，带上说明、简报和人的改动接着做", async (h) => {
	const id = await h.run("修复登录超时");
	h.app.takeOver(alice, id);
	assert.equal(h.task(id).ball, "human");
	const back = h.app.handBack(alice, id, "配置改好了，还差测试");
	assert.match(back.ownership.executor, /^agent:/);
	assert.equal(back.ball, "agent");
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	const [first, second] = h.executor.specs;
	assert.equal(second!.sessionRef, first!.sessionRef);
	assert.match(second!.prompt, /alice 接管过这个任务，现在交还给你[^]*里面有人的改动[^]*配置改好了，还差测试[^]*任务现在的简报：\n# /);
	assert.equal(h.task(id).decisions.at(-1)!.question, "交还给 agent");
	// 同一个请求重发只算一次
	const keyed = { ...alice, idempotencyKey: "k1" };
	h.app.takeOver(alice, id);
	assert.equal(h.app.handBack(keyed, id, "再来").version, h.app.handBack(keyed, id, "再来").version);
	await h.idle();
	assert.equal(h.executor.specs.length, 3);
});

it("接管人要求修改后也能交还；提示词里带着修改意见", async (h) => {
	const id = await h.run("修复登录超时");
	h.app.takeOver(alice, id);
	h.app.submitManual(alice, id, "我改完了");
	await h.idle();
	assert.throws(() => h.app.handBack(alice, id, ""), code("invalid_transition"));
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "超时改成 30 秒" });
	h.app.handBack(alice, id, "");
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.match(h.executor.specs[1]!.prompt, /超时改成 30 秒/);
});

it("只有接管人或项目负责人能交还；没人接管、L0、契约没确认的不行", async (h) => {
	const id = await h.run("修复登录超时");
	assert.throws(() => h.app.handBack(alice, id, ""), /没有被人接管/);
	const olivia = as("olivia");
	h.app.takeOver(olivia, id);
	assert.throws(() => h.app.handBack(alice, id, ""), code("forbidden"), "委派人不是接管人，也不是负责人");
	assert.throws(() => h.app.handBack(as("mallory"), id, ""), code("not_found"));
	h.app.setAutonomy(olivia, id, "L0", "我来");
	assert.throws(() => h.app.handBack(olivia, id, ""), /先调高等级/);
	h.app.setAutonomy(olivia, id, "L3", "行了");
	// 负责人可以把别人接着的活交回去
	h.app.takeOver(alice, id);
	h.app.handBack(olivia, id, "负责人收回");
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	const raw = await h.delegate("改首页的文案");
	h.app.takeOver(alice, raw);
	assert.throws(() => h.app.handBack(alice, raw, ""), /契约还没确认/);
	assert.equal(h.task(raw).ball, "human");
});
