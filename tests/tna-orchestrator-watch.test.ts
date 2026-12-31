import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { as, harness, type Harness } from "./fixtures/tna-fakes.ts";

const alice = as("alice");
const bob = as("bob");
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
const news = (h: Harness, who = bob, box: "items" | "digest" = "items") => h.app.inbox(who)[box].filter((i) => i.id.startsWith("watch:"));

it("自己能关注；替别人加减要能操作任务，对方得是同项目成员；重复加减什么都不写", async (h) => {
	const id = await h.delegate("修复登录超时");
	assert.deepEqual(h.app.setWatcher(bob, id, undefined, true).ownership.watchers, ["bob"]);
	const { version } = h.task(id);
	assert.equal(h.app.setWatcher(bob, id, "bob", true).version, version);
	assert.throws(() => h.app.setWatcher(bob, id, "wendy", true), code("forbidden"));
	assert.throws(() => h.app.setWatcher(as("mallory"), id, undefined, true), code("not_found"));
	assert.throws(() => h.app.setWatcher(alice, id, "mallory", true), code("invalid_input"));
	assert.throws(() => h.app.confirmContract(bob, id, { expectedVersion: version }), code("forbidden"), "关注不给权限");
	h.app.setWatcher(alice, id, "wendy", true);
	h.app.setWatcher(alice, id, "bob", false);
	assert.deepEqual(h.task(id).ownership.watchers, ["wendy"]);
});

it("走到要紧的一步，关注者收到一条通知；看过就没了，委派人不重复收，自己做的不收", async (h) => {
	const id = await h.delegate("修复登录超时");
	h.app.setWatcher(bob, id, undefined, true);
	h.app.setWatcher(alice, id, undefined, true);
	h.confirm(id);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	assert.deepEqual(news(h).map((i) => [i.category, i.ask]), [["notice", "你关注的任务做完了，在等审阅"]]);
	assert.deepEqual(news(h, alice), []);
	h.app.observed(bob, id);
	assert.deepEqual(news(h), []);
	h.accept(id);
	assert.deepEqual(news(h).map((i) => i.ask), ["你关注的任务验收通过"]);
	h.app.setWatcher(bob, id, undefined, false);
	assert.deepEqual(news(h), []);
});

it("取消、失败也通知；状态又变了旧的作废；当天额度用完的进摘要", async (h) => {
	const id = await h.run("修复登录超时");
	h.app.setWatcher(bob, id, undefined, true);
	let during: number | undefined;
	h.executor.script = async (run) => {
		during = news(h).length;
		run.write("src/a.ts", "b");
		return run.complete({});
	};
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "再改" });
	assert.deepEqual(news(h).map((i) => i.ask), ["你关注的任务被要求修改"]);
	await h.idle();
	assert.equal(during, 0, "又开跑了，「被要求修改」就过时了");
	assert.deepEqual(news(h).map((i) => i.ask), ["你关注的任务做完了，在等审阅"]);
	h.app.focus.set("t1", "bob", { dailyLimit: 0, digestAt: [], timeZone: "UTC" }, 10);
	assert.deepEqual([news(h).length, news(h, bob, "digest").length], [0, 1]);
	const olivia = as("olivia");
	h.app.setWatcher(olivia, id, undefined, true);
	h.app.cancel(olivia, id, "不做了");
	assert.deepEqual(news(h, olivia), [], "自己取消的，不用再告诉自己");
	assert.deepEqual(news(h, bob, "digest").map((i) => i.ask), ["你关注的任务取消了"]);
});

it("R3 的任务一动，不越过关注者的每日上限；和别的条目一个算式排先后", async (h) => {
	h.verifyResult = () => ({ conclusion: "fail" });
	h.executor.script = async (run) => {
		run.write("migrations/001_drop.sql", "DROP TABLE users;\n");
		return run.complete({});
	};
	const id = await h.run("整理账号模块");
	assert.equal(h.task(id).risk!.level, "R3");
	h.app.setWatcher(bob, id, undefined, true);
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "先别删" });
	assert.deepEqual(news(h).map((i) => [i.score, i.risk]), [[2, undefined]]);
	h.app.focus.set("t1", "bob", { dailyLimit: 0, digestAt: [], timeZone: "UTC" }, 10);
	assert.deepEqual([news(h).length, news(h, bob, "digest").length], [0, 1]);
});

it("等依赖不是等人：不说「停下来等人」；轮到人了才说", async (h) => {
	const up = await h.delegate("先做接口");
	const down = await h.delegate("再做界面");
	h.app.setWatcher(bob, down, undefined, true);
	h.app.store.append(alice, down, [{ type: "relation.added", relation: "dependsOn", taskId: up }]);
	h.confirm(down);
	await h.idle();
	assert.deepEqual([h.task(down).state, h.task(down).waitingOn?.kind], ["waiting", "dependency"]);
	assert.deepEqual(news(h), []);
	const asking = await h.delegate("修复登录超时");
	h.app.setWatcher(bob, asking, undefined, true);
	h.executor.script = async (run) => run.complete({ status: "decision", summary: "两条路", decision: { question: "用哪个", options: [{ label: "甲", consequence: "小" }, { label: "乙", consequence: "快" }], recommended: 0 } });
	h.confirm(asking);
	await h.idle();
	assert.deepEqual(news(h).map((i) => i.ask), ["你关注的任务停下来等人"]);
});
