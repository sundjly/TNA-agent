/** 等容量（技术方案 §6.5.3，PRD T-12）：额度用完是等，不是失败；到点自己接着做，不问人。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Capacity, RunOutcome } from "../src/tna/orchestrator/ports.ts";
import { capacityIn, ModelError, worst } from "../src/tna/orchestrator/model-client.ts";
import { reviewIrreversible } from "../src/tna/orchestrator/irreversible.ts";
import { verify } from "../src/tna/orchestrator/verifier.ts";
import { alice, as, type FakeRun, harness, type Harness, latch, type Script } from "./fixtures/tna-fakes.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const agent = (id: string, extra = {}) => ({ id, name: id.toUpperCase(), model: `${id}-model`, ...extra });
const AGENTS = { default: "first", list: [agent("first"), agent("second"), agent("third")] };
const FALLBACK = { fallback: { agent: "second" } };

const refused = (capacity: Capacity): RunOutcome => ({ kind: "failed", reason: "没额度了", capacity });

/** dry(run) 给出容量问题就照它拒，没有就正常做完 */
const it = (name: string, body: (h: Harness, set: (dry: (run: FakeRun) => Capacity | undefined) => void) => Promise<void>, options = {}) => test(name, async () => {
	const h = harness({ agents: AGENTS, agentTools: true, ...options });
	const work = h.executor.script;
	const set = (dry: (run: FakeRun) => Capacity | undefined): void => {
		h.executor.script = (async (run) => {
			const capacity = dry(run);
			if (!capacity) return work(run);
			run.write("half.ts", "做到一半");
			return refused(capacity);
		}) satisfies Script;
	};
	await h.app.start();
	try {
		await body(h, set);
	} finally {
		await h.close();
	}
});
const who = (h: Harness) => h.executor.specs.map((s) => s.agent);
const asked = (h: Harness, id: string) => h.task(id).decisionRequests.length;

it("说了恢复时间：转等待，不失败、不问人、不占槽；重启后照样算数，到点在原会话接着做完", async (h, set) => {
	const back = h.clock.at + 3 * HOUR;
	set(() => (h.clock.at < back ? { resetAt: back } : undefined));
	const id = await h.run();
	const task = h.task(id);
	assert.equal(task.state, "waiting", task.failure?.reason);
	assert.equal(task.ball, "external");
	assert.equal(task.waitingOn!.kind, "capacity");
	assert.match(task.waitingOn!.reason, /等 first\/first-model 的额度恢复：预计 \d{4}-.*Z/);
	assert.ok(task.waitingOn!.until!.at! > back);
	assert.equal(h.app.slots().used, 0);
	assert.equal(h.app.inbox(alice).items.length, 0, "不进收件箱");
	assert.match(h.app.tasks.brief(alice, id).nextStep, /^外部：等 first/);
	await h.crash();
	await h.restart();
	h.clock.at = back - MIN;
	await h.idle();
	assert.equal(h.executor.specs.length, 1, "没到时间不去试");
	h.clock.at = back + 2 * MIN;
	await h.until(() => h.task(id).state === "in_review");
	const [first, second] = h.executor.specs;
	assert.equal(second!.sessionRef, first!.sessionRef, "同一个工作区");
	assert.equal(second!.freshConversation, undefined, "同一个会话");
	assert.match(second!.prompt, /上一次运行中断/);
	assert.deepEqual([asked(h, id), h.task(id).interruptsUsed], [0, 0]);
	assert.ok(!h.types(id).includes("task.failed"));
});

it("没说恢复时间：越等越久，满 6 小时才问人；答了继续就再试", async (h, set) => {
	let dry = true;
	set(() => (dry ? {} : undefined));
	const id = await h.run();
	const gaps: number[] = [];
	while (h.task(id).state === "waiting" && h.task(id).waitingOn!.kind === "capacity") {
		const { at } = h.task(id).waitingOn!.until!;
		gaps.push(Math.round((at! - h.clock.at) / MIN));
		const runs = h.executor.specs.length;
		h.clock.at = at!;
		await h.until(() => h.executor.specs.length > runs && h.task(id).state === "waiting");
	}
	assert.deepEqual(gaps, [5, 10, 20, 40, 60, 60, 60, 60, 60]);
	assert.match(h.openRequest(id).question, /first\/first-model 一直没有额度，已经等了 6 小时/);
	assert.equal(asked(h, id), 1);
	dry = false;
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
});

it("中间干过活就重新算：不会因为断断续续的限流攒够 6 小时", async (h, set) => {
	let left = 14;
	set((run) => {
		if (left-- <= 0) return undefined;
		run.hooks.onUsage({ inputTokens: 1, outputTokens: 800, cacheReadTokens: 0, costUsd: 0, activeMs: 1 });
		h.clock.at += 40 * MIN;
		return {};
	});
	const id = await h.run();
	while (h.task(id).state === "waiting") {
		assert.equal(asked(h, id), 0);
		h.clock.at = h.task(id).waitingOn!.until!.at!;
		const { version } = h.task(id);
		await h.until(() => h.task(id).version > version);
		await h.idle();
	}
	assert.equal(h.task(id).state, "in_review");
	assert.equal(asked(h, id), 0);
});

it("吐几个字就被拒的不算干过活：照样越等越久，满 6 小时问人", async (h, set) => {
	set((run) => {
		run.hooks.onUsage({ inputTokens: 1, outputTokens: 3, cacheReadTokens: 0, costUsd: 0, activeMs: 1 });
		return {};
	});
	const id = await h.run();
	for (let i = 0; asked(h, id) === 0; i++) {
		assert.ok(i < 12, "一直不问人");
		h.clock.at = h.task(id).waitingOn!.until!.at!;
		await h.until(() => h.executor.specs.length === i + 2 && h.task(id).state === "waiting");
	}
	assert.match(h.openRequest(id).question, /已经等了 6 小时/);
});

it("总说马上就好、到点又不行的，也越等越久；要等 8 天以上的直接问人", async (h, set) => {
	set(() => ({ resetAt: h.clock.at + 1000 }));
	const id = await h.run();
	const gaps: number[] = [];
	for (let i = 0; i < 4; i++) {
		const { at } = h.task(id).waitingOn!.until!;
		gaps.push(Math.round((at! - h.clock.at) / MIN));
		h.clock.at = at!;
		await h.until(() => h.executor.specs.length === i + 2 && h.task(id).state === "waiting");
	}
	assert.deepEqual(gaps, [1, 5, 10, 20]);
	set(() => ({ resetAt: h.clock.at + 30 * 24 * HOUR }));
	h.clock.at = h.task(id).waitingOn!.until!.at!;
	await h.until(() => asked(h, id) === 1);
	assert.match(h.openRequest(id).question, /才恢复，太久了/);
});

it("余额用完：等不回来，直接问人，不判失败；同一个账号只问一次", async (h, set) => {
	let empty = true;
	set(() => (empty ? { topUp: true } : undefined));
	const id = await h.run();
	assert.equal(h.task(id).state, "waiting");
	assert.match(h.openRequest(id).question, /余额或消费上限用完了/);
	const other = await h.run("改首页文案");
	assert.deepEqual([h.task(other).waitingOn!.kind, asked(h, other), h.executor.specs.length], ["capacity", 0, 1], "第二个任务不去撞，也不再问一遍");
	empty = false;
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
});

it("人一直没回：过多久、重启过都还是只有一个任务在问；那个任务取消了才轮到下一个", async (h, set) => {
	set(() => ({ topUp: true }));
	const ids = [await h.run("甲"), await h.run("乙"), await h.run("丙")];
	const open = () => ids.map((id) => h.task(id).decisionRequests.filter((r) => r.status === "open").length);
	assert.deepEqual(open(), [1, 0, 0]);
	assert.match(h.task(ids[1]!).waitingOn!.reason, /已经在另一个任务里问你怎么办/);
	const later = async () => {
		const versions = ids.slice(1).map((id) => h.task(id).version);
		h.clock.at += HOUR + MIN;
		await h.until(() => ids.slice(1).every((id, i) => h.task(id).version > versions[i]! && h.task(id).state !== "running"));
		await h.idle();
	};
	for (let i = 0; i < 3; i++) await later();
	assert.deepEqual(open(), [1, 0, 0]);
	await h.crash();
	await h.restart();
	await later();
	assert.deepEqual(open(), [1, 0, 0], "重启后也不再问一遍");
	h.app.cancel(alice, ids[0]!, "不做了");
	await later();
	assert.equal(open().reduce((a, b) => a + b), 1);
});

it("撞上没钱的那个换了备选、没有问人：下一个没有备选的任务来问", async (h, set) => {
	set((run) => (run.spec.agent === "first" ? { topUp: true } : undefined));
	const a = await h.run("甲", {}, FALLBACK);
	assert.deepEqual([h.task(a).state, asked(h, a)], ["in_review", 0]);
	const b = await h.run("乙");
	assert.match(h.openRequest(b).question, /余额或消费上限用完了/);
});

it("充值后只点一个：它做成了，在等的都马上接着做，不等到原定时刻", async (h, set) => {
	const back = h.clock.at + 100 * HOUR;
	let dry = true;
	set((run) => (dry && run.spec.agent !== "third" ? { resetAt: back } : undefined));
	const [a, b] = [await h.run("甲"), await h.run("乙")];
	const other = await h.run("丙", {}, { executor: { agent: "second" } });
	dry = false;
	h.app.retry(alice, a, "充值了");
	await h.until(() => h.task(a).state === "in_review" && h.task(b).state === "in_review");
	assert.equal(h.task(other).waitingOn?.kind, "capacity", "等别的执行者的不放");
});

it("同时撞上的几个任务，余额的事也只问一次", async (h) => {
	const both = latch();
	let running = 0;
	h.executor.script = async () => {
		if (++running === 2) both.open();
		await both.opened;
		return refused({ topUp: true });
	};
	const [a, b] = [await h.delegate("甲"), await h.delegate("乙")];
	h.confirm(a);
	h.confirm(b);
	await h.idle();
	assert.deepEqual([h.task(a).state, h.task(b).state, asked(h, a) + asked(h, b)], ["waiting", "waiting", 1]);
});

it("别的任务不挨个去撞：同一个执行者的直接等，别的 agent、别的租户照跑；恢复后都做完", async (h, set) => {
	const back = h.clock.at + 2 * HOUR;
	set((run) => (run.spec.agent === "first" && run.spec.tenantId === "t1" && h.clock.at < back ? { resetAt: back } : undefined));
	const a = await h.run();
	const b = await h.run("改首页文案");
	const c = await h.run("换一个 agent 做", {}, { executor: { agent: "third" } });
	assert.deepEqual([h.task(b).state, h.task(b).runs, h.task(b).waitingOn!.kind], ["waiting", 0, "capacity"]);
	assert.equal(h.task(c).state, "in_review");
	const { taskId: d } = await h.app.postMessage(as("alice", "t2"), { text: "修复登录", project: "web" });
	const other = h.app.store.get(as("alice", "t2"), d!);
	h.app.confirmContract(as("alice", "t2"), d!, { expectedVersion: other.version });
	await h.idle();
	assert.equal(h.app.store.get(as("alice", "t2"), d!).state, "in_review", "别的租户不受影响");
	h.clock.at = back + 2 * MIN;
	await h.until(() => h.task(a).state === "in_review" && h.task(b).state === "in_review");
});

it("点名了备选、要等很久：在原工作区接着做，带着历次决定，同一份契约；验证避开两个", async (h, set) => {
	const id = await h.run(undefined, {}, FALLBACK);
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "按钮要绿色的" });
	await h.idle();
	const [ran, checked] = [h.executor.specs.length, h.verifications.length];
	set((run) => (run.spec.agent === "first" ? { resetAt: h.clock.at + 5 * HOUR } : undefined));
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "字再大一点" });
	await h.idle();
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.deepEqual(who(h).slice(ran), ["first", "second"]);
	const [first, second] = h.executor.specs.slice(ran);
	assert.equal(second!.sessionRef, first!.sessionRef, "接着原来的工作区做");
	assert.match(second!.prompt, /之前由 first\/first-model 做，它的额度用完了/);
	assert.match(second!.prompt, /不要推倒重来/);
	assert.match(second!.prompt, /按钮要绿色的/, "之前说过的也带上");
	assert.equal(task.ownership.executor, "agent:second");
	assert.equal(asked(h, id), 0);
	const swap = h.events(id).find((e) => e.body.type === "executor.changed")!;
	assert.equal(swap.actor.kind, "system");
	assert.deepEqual([h.verifications[checked]!.executorModel, h.verifications[checked]!.authors], ["second/second-model", ["first/first-model"]]);
	// 还没开跑过的也直接交给备选，不带「之前由谁做」
	const next = await h.run("改首页文案", {}, FALLBACK);
	assert.equal(h.task(next).state, "in_review");
	assert.equal(h.executor.specs.at(-1)!.agent, "second");
	assert.doesNotMatch(h.executor.specs.at(-1)!.prompt, /额度用完了/);
	assert.equal(h.verifications.at(-1)!.authors, undefined);
});

it("不该换的不换：没点名的只等；很快就恢复的等；备选不在线、备选也没额度、工作区不在一处的等", async (h, set) => {
	set(() => ({ resetAt: h.clock.at + 5 * HOUR }));
	const plain = await h.run();
	assert.deepEqual([h.task(plain).state, who(h)], ["waiting", ["first"]]);
	const both = await h.run("改首页", {}, FALLBACK);
	assert.deepEqual([h.task(both).waitingOn!.kind, who(h)], ["capacity", ["first", "second"]], "备选也被拒：等，不去找第三个");
	const again = await h.run("改页脚", {}, FALLBACK);
	assert.deepEqual([h.task(again).ownership.executor, h.executor.specs.length], ["agent:first/first-model", 2], "知道备选也没额度，就不来回换");
	for (const [list, reset] of [
		[AGENTS.list, 10 * MIN],
		[[agent("first"), agent("second", { offline: true })], 5 * HOUR],
		[[agent("first"), agent("second", { remote: true })], 5 * HOUR],
	] as const) {
		const agents = { default: "first", list: AGENTS.list };
		const x = harness({ agents, agentTools: true });
		await x.app.start();
		x.executor.script = async () => refused({ resetAt: x.clock.at + reset });
		const id = await x.delegate();
		x.confirm(id, FALLBACK);
		agents.list = [...list];
		await x.idle();
		assert.deepEqual([x.task(id).waitingOn?.kind, who(x)], ["capacity", ["first"]]);
		await x.close();
	}
});

it("人不想等：重试就是现在再试；换 agent 立刻开跑", async (h, set) => {
	let dry = true;
	set((run) => (dry && run.spec.agent === "first" ? { resetAt: h.clock.at + 5 * HOUR } : undefined));
	const [a, b] = [await h.run("甲"), await h.run("乙")];
	h.app.retry(alice, a, "看看");
	await h.idle();
	assert.deepEqual([h.task(a).waitingOn?.kind, h.executor.specs.length], ["capacity", 2], "还是没有就接着等");
	h.app.setExecutor(alice, b, { agent: "third" }, "不等了");
	await h.idle();
	assert.equal(h.task(b).state, "in_review");
	dry = false;
	h.app.retry(alice, a, "充值了");
	await h.idle();
	assert.equal(h.task(a).state, "in_review");
	assert.equal(asked(h, a), 0);
});

it("等的时候不丢没用掉的反馈：返工中途没额度，接着做时意见还在", async (h, set) => {
	const id = await h.run();
	const back = h.clock.at + HOUR;
	set(() => (h.clock.at < back ? { resetAt: back } : undefined));
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "把按钮改成绿色" });
	await h.idle();
	assert.equal(h.task(id).waitingOn?.kind, "capacity");
	h.clock.at = back + 2 * MIN;
	await h.until(() => h.task(id).state === "in_review");
	assert.match(h.executor.specs.at(-1)!.prompt, /把按钮改成绿色/);
});

it("中断时有外部效果又没有结果的命令：恢复之后先问人，不闷头重做", async (h, set) => {
	const back = h.clock.at + HOUR;
	set((run) => {
		if (h.clock.at >= back) return undefined;
		run.hooks.onEffect!({ callId: "c1", action: "git push origin main", command: true });
		return { resetAt: back };
	});
	const id = await h.run();
	assert.equal(h.task(id).waitingOn?.kind, "capacity");
	h.clock.at = back + 2 * MIN;
	await h.until(() => asked(h, id) === 1);
	assert.match(h.openRequest(id).question, /git push origin main/);
	assert.equal(h.executor.specs.length, 1);
});

it("验证的模型没额度：活不退回去，恢复后接着验，检查不重跑；要等太久就照没能验证送审", async (h) => {
	const back = h.clock.at + 2 * HOUR;
	const id = await h.run();
	const task = h.task(id);
	assert.equal(task.state, "waiting");
	assert.deepEqual([task.waitingOn!.kind, task.resumeTo, task.ball], ["capacity", "verifying", "external"]);
	assert.match(task.waitingOn!.reason, /等 验证模型 的额度恢复/);
	assert.doesNotMatch(h.app.tasks.brief(alice, id).nextStep, /换一个 agent/);
	h.app.setExecutor(alice, id, { agent: "third" }, "换换");
	await h.idle();
	assert.equal(h.task(id).state, "waiting", "换谁执行，等的都是验证模型");
	const execs = h.executor.execs.length;
	h.clock.at = back + 2 * MIN;
	await h.until(() => h.task(id).state === "in_review");
	assert.deepEqual([h.executor.specs.length, h.executor.execs.length, h.task(id).verifier!.conclusion], [1, execs, "pass"]);
	const late = await h.run("改首页");
	assert.deepEqual([h.task(late).state, h.task(late).verifier!.conclusion], ["in_review", "unavailable"]);
	const broke = await h.run("改页脚");
	assert.deepEqual([h.task(broke).state, h.types(broke).includes("waiting.entered")], ["in_review", false], "要充值的不等");
	const blind = await h.run("改页眉");
	for (let i = 0; h.task(blind).state === "waiting"; i++) {
		assert.ok(i < 12, "没说几时恢复的也有上限");
		h.clock.at = h.task(blind).waitingOn!.until!.at!;
		const { version } = h.task(blind);
		await h.until(() => h.task(blind).version > version && ["waiting", "in_review"].includes(h.task(blind).state));
	}
	assert.equal(h.task(blind).verifier!.conclusion, "unavailable");
}, (() => {
	const start = 1_700_000_000_000;
	let calls = 0;
	const none = { id: "vr", model: "", independentModel: false, conclusion: "unavailable" as const, findings: [], at: 0 };
	return {
		verify: async (r: { onCapacity?: (c: Capacity) => void }) => {
			calls++;
			if (calls === 1) r.onCapacity!({ resetAt: start + 2 * HOUR });
			else if (calls === 2) return { ...none, conclusion: "pass" as const };
			else if (calls === 3) r.onCapacity!({ resetAt: start + 40 * HOUR });
			else r.onCapacity!(calls === 4 ? { topUp: true } : {});
			return none;
		},
	};
})());

it("备选没见过之前的对话：前一个已经用过的决定也带上；补报告时没额度，备选接的是整件活", async (h) => {
	let step = 0;
	h.executor.script = async (run) => {
		if (run.spec.agent === "second") return run.complete({});
		if (++step === 1) return run.complete({ status: "decision", summary: "两条路都行", decision: { question: "用哪个颜色库", options: [{ label: "甲库", consequence: "小" }, { label: "乙库", consequence: "快" }], recommended: 0 } });
		if (step === 2) return run.complete({});
		if (step === 3) return { kind: "completed", finalText: "忘了写报告" };
		return refused({ resetAt: h.clock.at + 5 * HOUR });
	};
	const id = await h.run(undefined, {}, FALLBACK);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
	await h.idle();
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "字再大一点" });
	await h.idle();
	assert.deepEqual([h.task(id).state, who(h), step], ["in_review", ["first", "first", "first", "first", "second"], 4]);
	assert.match(h.executor.specs[3]!.prompt, /只重新输出一个合法的报告块/);
	const { prompt } = h.executor.specs[4]!;
	assert.doesNotMatch(prompt, /只重新输出一个合法的报告块/);
	assert.match(prompt, /用哪个颜色库/);
	assert.match(prompt, /乙库/);
});

it("做成过一次、或人点了重试，下次再被拒从头算间隔", async (h, set) => {
	let dry = true;
	set(() => (dry ? {} : undefined));
	const id = await h.run();
	const gap = () => Math.round((h.task(id).waitingOn!.until!.at! - h.clock.at) / MIN);
	const wake = async (state: string) => {
		const runs = h.executor.specs.length;
		h.clock.at = h.task(id).waitingOn!.until!.at!;
		await h.until(() => h.executor.specs.length > runs && h.task(id).state === state);
		await h.idle();
	};
	await wake("waiting");
	assert.equal(gap(), 10);
	h.app.retry(alice, id, "再试试");
	await h.idle();
	assert.equal(gap(), 5);
	await wake("waiting");
	assert.equal(gap(), 10);
	dry = false;
	await wake("in_review");
	dry = true;
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "字再大一点" });
	await h.idle();
	assert.equal(gap(), 5);
});

test("认得出的错误：限流和过载是等，余额用完要人，别的不沾边", () => {
	for (const text of [
		"429 Too Many Requests", "529 overloaded_error", "HTTP 429", "status: 429", "Rate limit exceeded", "rate_limit_error: slow down", "This request would exceed your organization's rate limit of 30,000 input tokens per minute",
		"RESOURCE_EXHAUSTED: quota", "429 You exceeded your current quota, please check your plan and billing details", "Overloaded", "usage limit reached", "The usage limit has been reached", "You've hit your usage limit", "Quota exceeded for quota metric", "ThrottlingException: slow down", "API Error: 529 Overloaded", "Error code: 429 - {}", '{"code":429}',
	]) assert.deepEqual(capacityIn(text), {}, text);
	for (const text of ["insufficient_quota", "402 Payment Required", "Your credit balance is too low to access the API", "Insufficient credits"]) assert.deepEqual(capacityIn(text), { topUp: true }, text);
	for (const text of ["400 invalid_request_error", "maximum context length is 200000", "error at src/a.ts:429:12", "401 unauthorized", "达到本次运行的费用上限", "rate limiter test failed", "model not found", "500 internal error (request 1429)", "Unterminated string in JSON at position 429", "Tool call argument at index 402 is invalid", "Connection reset after 429 ms", "429 ms elapsed", "Request too large for gpt-4o: rate_limit_exceeded", "503 Service Unavailable"]) assert.equal(capacityIn(text), undefined, text);
	assert.deepEqual([worst(undefined, { resetAt: 1 }), worst({ resetAt: 1 }, { resetAt: 2 }), worst({ resetAt: 1 }, {}), worst({ topUp: true }, {})], [{ resetAt: 1 }, { resetAt: 2 }, {}, { topUp: true }]);
});

test("独立验证避开所有写过代码的；被拒时说一声", async () => {
	const input = { contract: { criteria: [], constraints: [], budget: { timeMin: 1, costUsd: 1, interrupts: 1 }, autonomy: "L3" as const }, goal: "g", diffs: [], checkResults: [], executorModel: "b/two", authors: ["a/one"], risk: "R2" as const, now: 0 };
	const client = (id: string, complete = async () => ({ text: '{"conclusion":"pass","findings":[]}', usage: {} as never })) => ({ id, complete });
	assert.equal((await verify({ ...input, clients: { different: [client("a/one")] } })).conclusion, "unavailable");
	assert.equal((await verify({ ...input, clients: { different: [client("a/one"), client("c/three")] } })).model, "c/three");
	const seen: Capacity[] = [];
	const broke = client("c/three", async () => { throw new ModelError("http", "模型网关返回 429", undefined, {}); });
	assert.equal((await verify({ ...input, clients: { different: [broke] }, onCapacity: (c) => seen.push(c) })).conclusion, "unavailable");
	assert.deepEqual(seen, [{}]);
});

test("不可逆复核：模型没额度时说一声，写过代码的那几个都算同一个", async () => {
	const input = { diffs: [{ repo: "web", text: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n", truncated: false }], commands: [], executorModel: "b/two", authors: ["a/one"], now: 0, timeoutMs: 1000 };
	const seen: Capacity[] = [];
	const broke = await reviewIrreversible({ ...input, onCapacity: (c) => void seen.push(c) }, { id: "c/three", complete: async () => { throw new ModelError("http", "x", undefined, { resetAt: 5 }); } });
	assert.notEqual(broke.status, "complete");
	assert.ok(seen.length > 0 && seen.every((c) => c.resetAt === 5));
	const same = await reviewIrreversible(input, { id: "a/one", complete: async () => ({ text: '{"findings":[]}', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 } }) });
	assert.equal(same.sameModel, true);
});

it("等额度的不通知关注的人；自己接着做完才通知", async (h, set) => {
	const back = h.clock.at + HOUR;
	set(() => (h.clock.at < back ? { resetAt: back } : undefined));
	const id = await h.delegate();
	h.app.setWatcher(as("bob"), id, undefined, true);
	h.confirm(id);
	await h.idle();
	const news = () => h.app.inbox(as("bob")).items.filter((i) => i.id.startsWith("watch:")).length;
	assert.deepEqual([h.task(id).waitingOn?.kind, news()], ["capacity", 0]);
	h.clock.at = back + 2 * MIN;
	await h.until(() => h.task(id).state === "in_review");
	assert.equal(news(), 1);
});
