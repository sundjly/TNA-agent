/** 开工前先把判据在起点上跑一遍（技术方案 §6.3.0）：本来就红的先问人，做不成就照旧开工。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecResult } from "../src/tna/orchestrator/ports.ts";
import { alice, harness, type Harness } from "./fixtures/tna-fakes.ts";

const AGENTS = { default: "exec", list: [{ id: "exec", name: "甲", model: "exec-model" }, { id: "other", name: "乙", model: "other-model" }] };
const RED: ExecResult = { code: 1, stdout: "", stderr: "3 failing\nTOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789", timedOut: false };
const GREEN: ExecResult = { code: 0, stdout: "ok", stderr: "", timedOut: false };

interface Start { commit: string; reply: () => ExecResult; prepared: string[]; ran: string[]; closed: number }
/** 给假执行端装上 prepare 和 fork：start.reply 决定起点上的检查过不过 */
function startAt(h: Harness): Start {
	const start: Start = { commit: "c0", reply: () => RED, prepared: [], ran: [], closed: 0 };
	h.executor.prepare = async (spec) => {
		start.prepared.push(spec.sessionRef);
		return { baseCommit: start.commit };
	};
	h.executor.fork = async () => ({
		sandboxed: true, read: async () => null, write: async () => {},
		exec: async (command) => {
			start.ran.push(command);
			return start.reply();
		},
		close: async () => { start.closed++; },
	});
	return start;
}
const it = (name: string, body: (h: Harness, start: Start) => Promise<void>, options = {}) => test(name, async () => {
	const h = harness({ counterMs: 0, ...options });
	const start = startAt(h);
	await h.app.start();
	try {
		await body(h, start);
	} finally {
		await h.close();
	}
});
const asked = (h: Harness, id: string) => h.task(id).decisionRequests.filter((r) => r.id.startsWith("baseline"));
const answer = async (h: Harness, id: string, option: number) => {
	h.app.resolveDecision(alice, id, h.openRequest(id).id, option);
	await h.idle();
};

it("起点上都过：不打扰人，照常开工；同一个起点不再跑第二遍，换了提交才再跑", async (h, start) => {
	start.reply = () => GREEN;
	const first = await h.run();
	assert.equal(h.task(first).state, "in_review");
	assert.deepEqual([start.ran, start.closed, asked(h, first).length], [["npm test"], 1, 0]);
	await h.run("另一件事");
	assert.equal(start.ran.length, 1);
	start.commit = "c1";
	await h.run("第三件事");
	assert.equal(start.ran.length, 2);
});

it("本来就不过：开工前停下来问，写明哪条命令、怎么没过，密钥打码；没有默认选项", async (h, start) => {
	const id = await h.run();
	assert.equal(h.task(id).state, "waiting");
	assert.equal(h.executor.specs.length, 0, "一分钱没花");
	assert.deepEqual([start.ran.length, start.closed], [2, 1], "没过的再跑一次才算数");
	const [q] = asked(h, id);
	assert.match(q!.question, /npm test → exit 1\n3 failing/);
	assert.doesNotMatch(q!.question, /ghp_/);
	assert.equal(q!.timeout.defaultOption, "keep_waiting");
	assert.equal(q!.options.length, 3);
	assert.equal(q!.options[q!.recommended]!.label, "修好它也算这件事", "放宽检查不推荐");
});

it("第二次过了：时好时坏的不拿来问人", async (h, start) => {
	let n = 0;
	start.reply = () => (++n === 1 ? RED : GREEN);
	const id = await h.run();
	assert.equal(asked(h, id).length, 0);
	assert.equal(h.task(id).state, "in_review");
});

it("超时和起不来的不再跑第二次，问题里说清楚是哪一种", async (h, start) => {
	start.reply = () => ({ code: 127, stdout: "", stderr: "npm: not found", timedOut: false });
	const missing = await h.run();
	assert.equal(start.ran.length, 1);
	assert.match(asked(h, missing)[0]!.question, /→ exit 127\nnpm: not found/);
	start.reply = () => ({ code: 124, stdout: "", stderr: "", timedOut: true });
	const slow = await h.run("另一件事");
	assert.equal(start.ran.length, 2);
	assert.match(asked(h, slow)[0]!.question, /→ timeout 600s/);
});

it("不靠它判断：做完还红也不退回 agent，交给人看，从不算通过；下一个任务沿用，直到它过一次", async (h, start) => {
	h.executor.execResult = () => RED;
	const id = await h.run();
	await answer(h, id, 1);
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.equal(h.executor.specs.length, 1, "没有为修不归它管的红花自检次数");
	assert.match(h.executor.specs[0]!.prompt, /开工前就不通过的检查：npm test.*不要求你修好它/);
	assert.equal(task.contract!.criteria[0]!.status, "needs_judgment");
	assert.match(task.risk!.unverified.join("\n"), /开工前就不通过，alice 说不靠它判断/);
	assert.ok(task.risk!.level >= "R2", task.risk!.level);

	const next = await h.run("另一件事");
	assert.equal(asked(h, next).length, 0, "同一条检查不再问一遍");
	assert.match(h.task(next).risk!.unverified.join("\n"), /沿用 alice 在 [\d-]+ 的答复/);

	start.reply = () => GREEN;
	start.commit = "c1";
	await h.run("第三件事");
	start.reply = () => RED;
	start.commit = "c2";
	const again = await h.run("第四件事");
	assert.equal(asked(h, again).length, 1, "绿过又红了：重新问");
});

it("不靠它判断的检查做完过了：照样算通过", async (h) => {
	const id = await h.run();
	await answer(h, id, 1);
	assert.equal(h.task(id).contract!.criteria[0]!.status, "pass");
	assert.doesNotMatch(h.task(id).risk!.unverified.join("\n"), /开工前就不通过/);
});

it("修好它也算这件事：照原来的规矩退回重做", async (h) => {
	let n = 0;
	h.executor.execResult = () => (++n === 1 ? RED : GREEN);
	const id = await h.run();
	await answer(h, id, 0);
	assert.equal(h.executor.specs.length, 2);
	assert.match(h.executor.specs[0]!.prompt, /修好它也算这件事，做完必须通过/);
	assert.equal(h.task(id).contract!.criteria[0]!.status, "pass");
	const other = await h.run("另一件事");
	assert.equal(asked(h, other).length, 1, "这个答复只管这一件事");
});

it("我修好了，重新查：换新工作区再跑一遍，过了就开工", async (h, start) => {
	const id = await h.run();
	start.reply = () => GREEN;
	await answer(h, id, 2);
	assert.equal(new Set(start.prepared).size, 2, "新的工作区");
	assert.equal(h.task(id).state, "in_review");
	assert.equal(h.executor.specs[0]!.sessionRef, start.prepared[1], "agent 接着用刚查过的那一个");
	assert.doesNotMatch(h.executor.specs[0]!.prompt, /开工前就不通过/);
});

it("副本起不来、准备失败、策略不放行、关掉：照旧开工", async (h, start) => {
	h.executor.fork = async () => { throw new Error("盘满了"); };
	const id = await h.run();
	assert.deepEqual([h.task(id).state, asked(h, id).length], ["in_review", 0]);
	h.executor.prepare = async () => { throw new Error("装不上"); };
	assert.equal(h.task(await h.run("另一件事")).state, "in_review");

	const off = harness({ counterMs: 0, baseline: false });
	const quiet = startAt(off);
	const deny = harness({ counterMs: 0, policy: { evaluate: () => ({ decision: "require_approval", rule: "r", reason: "要批" }) } });
	const denied = startAt(deny);
	for (const x of [off, deny]) {
		await x.app.start();
		await x.run();
		await x.close();
	}
	assert.deepEqual([quiet.ran, quiet.prepared, denied.ran, denied.prepared], [[], [], [], []]);
	assert.deepEqual(start.ran, []);
});

it("打断额度用完：先问要不要追加，追加之后才问检查的事", async (h) => {
	h.draft = ((draft) => async (r) => {
		const d = await draft(r);
		return { ...d, contract: { ...d.contract, budget: { ...d.contract.budget, interrupts: 0 } } };
	})(h.draft);
	const id = await h.run();
	const first = h.openRequest(id);
	assert.equal(first.kind, "budget");
	assert.match(first.id === asked(h, id)[0]?.id ? "" : h.task(id).decisionRequests.map((r) => r.question).join(), /追加后接着问你：还没开工/);
	await answer(h, id, 0);
	assert.match(h.openRequest(id).id, /^baseline/);
	assert.equal(h.executor.specs.length, 0);
	await answer(h, id, 1);
	assert.equal(h.task(id).state, "in_review");
});

it("跑到一半进程没了：重启后重新跑，问题只问一次；问过之后再重启不重复问", async (h, start) => {
	const { fork } = h.executor;
	h.executor.fork = async (_ref, signal) => new Promise((_, fail) => signal.addEventListener("abort", () => fail(signal.reason)));
	const id = await h.delegate();
	h.confirm(id);
	await h.until(() => start.prepared.length === 1, "开始准备");
	await h.crash();
	h.executor.fork = fork!;
	await h.restart();
	await h.idle();
	assert.equal(h.task(id).state, "waiting");
	await h.app.stop();
	h.db.close();
	await h.restart();
	await h.idle();
	assert.deepEqual([asked(h, id).length, start.prepared.length], [1, 2]);
});

it("跑到一半取消：停下，不留问题", async (h, start) => {
	let stopped = false;
	h.executor.fork = async (_ref, signal) => new Promise((_, fail) => signal.addEventListener("abort", () => { stopped = true; fail(signal.reason); }));
	const id = await h.delegate();
	h.confirm(id);
	await h.until(() => start.prepared.length === 1, "开始准备");
	h.app.cancel(alice, id, "不做了");
	await h.idle();
	assert.deepEqual([stopped, h.task(id).state, asked(h, id).length], [true, "cancelled", 0]);
});

it("比稿：最早的那份去跑、去问，另一份等它的结论，不各问一遍", async (h, start) => {
	const id = await h.delegate();
	h.confirm(id, { rivals: [{ agent: "other" }] });
	await h.idle();
	const [twin] = h.task(id).relations.rivals!;
	assert.deepEqual([h.task(id).state, h.task(twin!).state, start.ran.length], ["waiting", "ready", 2]);
	await answer(h, id, 1);
	assert.deepEqual([h.task(id).state, h.task(twin!).state, asked(h, twin!).length, start.ran.length], ["in_review", "in_review", 0, 2]);
	for (const spec of h.executor.specs) assert.match(spec.prompt, /开工前就不通过的检查/);
}, { agents: AGENTS });

it("流水线来的任务：红的正是要修的，不问，提示词里写明", async (h) => {
	const { id } = await h.app.trigger("t1", {
		source: "github", deliveryId: "d1", project: "web", title: "修好 main 上的测试", taskType: "bug-fix",
		origin: { provider: "github", kind: "ci", key: "k", label: "acme/web CI", url: "https://github.com/acme/web/actions/runs/1" } as never,
	});
	await h.idle();
	h.confirm(id);
	await h.idle();
	assert.equal(asked(h, id).length, 0);
	assert.match(h.executor.specs[0]!.prompt, /修好它也算这件事/);
	assert.equal(h.task(id).state, "in_review");
});

it("领头的那份被人接管：问题撤下，另一份不干等，自己去跑；交还回来不再问开工前的事", async (h, start) => {
	const id = await h.delegate();
	h.confirm(id, { rivals: [{ agent: "other" }] });
	await h.idle();
	const [twin] = h.task(id).relations.rivals!;
	h.app.takeOver(alice, id);
	await h.idle();
	assert.equal(asked(h, twin!).length, 1);
	await answer(h, twin!, 0);
	assert.equal(h.task(twin!).state, "in_review");
	const { script } = h.executor;
	h.executor.script = async () => ({ kind: "failed", reason: "断网了" });
	h.app.handBack(alice, id, "接着做");
	await h.idle();
	assert.equal(h.task(id).state, "failed");
	h.executor.script = script;
	h.app.retry(alice, id, "网好了");
	await h.idle();
	assert.deepEqual([h.task(id).state, asked(h, id).length], ["in_review", 1]);
	assert.equal(start.prepared.length, 2);
}, { agents: AGENTS });

it("接着前一步做的：人说过不靠它判断的跟着带下来，不白花自检次数；前一步修好了的不带", async (h) => {
	const step = (key: string, dependsOn: string[]) => ({ key, goal: `第 ${key} 步`, repo: "site", criteriaIds: [], dependsOn });
	const split = { subtasks: [step("a", []), step("b", ["a"])] };
	h.executor.execResult = () => RED;
	const id = await h.run(undefined, {}, split);
	const [a, b] = h.task(id).relations.children;
	await answer(h, a!, 1);
	assert.deepEqual([h.task(b!).runs, h.task(b!).contract!.criteria[0]!.status], [1, "needs_judgment"]);

	h.executor.execResult = () => GREEN;
	const other = await h.run("另一件事", {}, split);
	const [, second] = h.task(other).relations.children;
	assert.equal(h.task(second!).contract!.criteria[0]!.status, "pass");
	assert.doesNotMatch(h.executor.specs.findLast((s) => s.taskId === second)!.prompt, /开工前就不通过/);
});

it("令牌代答：可以选修好它，不能替人放宽检查", async (h) => {
	const id = await h.run();
	const bot = { tenantId: "t1", actor: { kind: "human" as const, id: "alice", via: "agent:bot" } };
	assert.throws(() => h.app.resolveDecision(bot, id, h.openRequest(id).id, 1), /只能本人/);
	assert.equal(h.task(id).state, "waiting");
	h.app.resolveDecision(bot, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
});
