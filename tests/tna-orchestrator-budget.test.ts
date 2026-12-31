/** 预算管到每一次模型调用、每一次打断人（技术方案 §4.4）。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelClient } from "../src/tna/orchestrator/ports.ts";
import { reviewIrreversible } from "../src/tna/orchestrator/irreversible.ts";
import { Purse } from "../src/tna/orchestrator/purse.ts";
import { restartRun } from "../src/tna/orchestrator/rerun.ts";
import { createTna, type TnaModels } from "../src/tna/orchestrator/wiring.ts";
import { renderBrief } from "../src/tna/task/service.ts";
import { alice, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const it = (name: string, body: (h: Harness) => Promise<void>, options?: HarnessOptions) => test(name, async () => {
	const h = harness(options);
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});

const usage = (costUsd: number) => ({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, costUsd, activeMs: 100 });

/** 用真实的装配，模型换成假的 */
async function wired(h: Harness, models: (model: (id: string, costUsd: number, answer: () => unknown) => ModelClient) => TnaModels): Promise<string[]> {
	const calls: string[] = [];
	const made = models((id, costUsd, answer) => ({
		id,
		complete: async () => {
			calls.push(id);
			return { text: JSON.stringify(answer()), usage: usage(costUsd) };
		},
	}));
	await h.app.stop();
	h.db.close();
	const { draft: _d, route: _r, verify: _v, ...rest } = h.options();
	h.app = createTna({ ...rest, models: made });
	await h.app.start();
	return calls;
}

/** 三个大文件：独立验证要分三批 */
const bigChange = (h: Harness) => {
	h.executor.script = async (run) => {
		for (const f of ["a", "b", "c"]) run.write(`src/${f}.ts`, `// ${f}\n${"x".repeat(100)}\n`.repeat(280));
		run.hooks.onUsage(usage(0.1));
		return run.complete({ changeGroups: [{ intent: "实现", summary: "改动", files: ["src/a.ts", "src/b.ts", "src/c.ts"] }] });
	};
};
const verifier = (h: Harness, costUsd: number) => wired(h, (model) => ({ verifier: { different: model("v", costUsd, () => ({ conclusion: "pass", findings: [{ severity: "info", text: "看过一批" }] })) } }));

async function pausedInVerification(h: Harness): Promise<{ id: string; calls: string[] }> {
	bigChange(h);
	const calls = await verifier(h, 3);
	const id = await h.run();
	assert.deepEqual([h.task(id).state, h.task(id).waitingOn?.kind, h.task(id).ball, h.task(id).resumeTo], ["waiting", "budget", "human", "verifying"]);
	assert.equal(calls.length, 2, "第三批之前查到超了，没有再花");
	assert.match(h.openRequest(id).question, /预算超限（费用），是否追加？验证停在半路/);
	return { id, calls };
}

it("验证途中预算用完：停在下一批之前上报；追加后回到验证接着做，检查和验过的批次不重跑", async (h) => {
	const { id, calls } = await pausedInVerification(h);
	const checks = h.executor.execs.length;
	// 停着的时候服务重启过，做完的部分也还在
	await h.app.stop();
	const resume = h.openRequest(id).id;
	await h.app.start();
	const after = h.app.resolveDecision(alice, id, resume, 0);
	assert.equal(after.state, "verifying");
	await h.idle();
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.equal(calls.length, 3);
	assert.equal(h.executor.execs.length, checks);
	assert.equal(task.runs, 1);
	assert.equal(task.verifier!.findings.length, 3, "前两批的意见还在");
	assert.equal(task.resumeTo, undefined);
	assert.ok(task.risk!.reasons.some((r) => r.startsWith("预算已经用超（费用）")), "最后一批才用超：照常送审，写在卡上");
	assert.deepEqual(h.app.store.rebuild("t1").mismatched, []);
});

it("停在验证半路时工作区变了：做完的部分作废，整段重来", async (h) => {
	const { id, calls } = await pausedInVerification(h);
	const checks = h.executor.execs.length;
	[...h.executor.workspaces.values()][0]!.set("src/a.ts", "改过");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.executor.execs.length, checks * 2);
	assert.equal(calls.length, 3, "旧的批次不沿用，从头验起；又用完就又停下");
	assert.equal(h.task(id).waitingOn?.kind, "budget");
});

it("停在验证半路时又补充了话：追加后不接着验旧的，带着新话重跑", async (h) => {
	const { id } = await pausedInVerification(h);
	await h.app.postMessage(alice, { text: "顺便把日志去掉", taskId: id });
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.until(() => h.task(id).runs === 2, "重跑");
	await h.idle();
	assert.ok(h.executor.specs[1]!.prompt.includes("顺便把日志去掉"));
});

it("停在验证半路时上下文被纠正：旧提交作废重跑，不当成失败", async (h) => {
	const { id } = await pausedInVerification(h);
	h.app.core.tx(() => restartRun(h.app.core, "t1", id, "context_corrected"));
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.until(() => h.task(id).runs === 2, "重跑");
	assert.equal(h.task(id).failure, undefined);
});

it("起草前预算已经用完：不再调用模型，草案里写明花了多少", async (h) => {
	const calls = await wired(h, (model) => ({
		attribution: model("attr", 9, () => ({ action: "new" })),
		drafter: model("draft", 1, () => ({ criteria: [{ id: "c1", text: "模型起草的", check: "human" }], openQuestions: [] })),
	}));
	const id = await h.delegate("修复登录超时");
	assert.deepEqual(calls, ["attr"]);
	const task = h.task(id);
	assert.equal(task.state, "clarifying");
	assert.equal(task.usage.costUsd, 9);
	assert.match(task.draft!.openQuestions[0]!, /已花 \$9\.00，上限 \$5/);
	h.confirm(id);
	await h.idle();
	assert.equal(h.task(id).waitingOn?.kind, "budget", "没调高就确认：开跑前停下来问");
	assert.equal(h.executor.starts.length, 0);
});

it("消息并进已有任务：判断归属花的钱记到那个任务上", async (h) => {
	const first = await h.delegate("修复结算页报错");
	const calls = await wired(h, (model) => ({ attribution: model("attr", 0.5, () => ({ action: "attach", taskId: first })) }));
	const before = h.task(first).usage.costUsd;
	const more = await h.app.postMessage(alice, { text: "结算页那个报错还有", project: "web" });
	assert.deepEqual([more.action, more.taskId, calls], ["attached", first, ["attr"]], more.reason);
	assert.equal(h.task(first).usage.costUsd, before + 0.5);
});

it("反问归属花的钱，答完之后记到最后归到的任务上", async (h) => {
	const first = await h.delegate("修复结算页报错");
	const calls = await wired(h, (model) => ({ attribution: model("attr", 0.5, () => ({ action: "ask", taskIds: [first] })) }));
	const asked = await h.app.postMessage(alice, { text: "结算页那个报错还有", project: "web" });
	assert.equal(asked.action, "ask", asked.reason);
	assert.equal(calls.length, 1);
	assert.equal(h.task(first).usage.costUsd, 0);
	h.app.resolveDecision(alice, first, asked.messageId, 0);
	assert.equal(h.task(first).usage.costUsd, 0.5);
});

it("过滤步骤花超了：运行停下等追加，那一步没有执行也没有放行", async (h) => {
	const verdicts: boolean[] = [];
	h.executor.script = async (run) => {
		const { allow } = await run.hooks.onReview!({ tool: "bash", command: "psql -f x.sql", why: "看不出影响哪里", listed: false } as never);
		verdicts.push(allow);
		await run.onAbort;
		return run.complete({});
	};
	const calls = await wired(h, (model) => ({ triage: model("filter", 6, () => ({ decision: "allow", reason: "本地" })) }));
	const id = await h.run();
	assert.equal(calls.length, 1);
	assert.deepEqual([h.task(id).state, h.task(id).waitingOn?.kind], ["waiting", "budget"]);
	assert.deepEqual(verdicts, [false]);
});

const none = { budget: { timeMin: 60, costUsd: 5, interrupts: 0 } };
const kinds = (h: Harness, id: string) => h.task(id).decisionRequests.map((r) => r.kind);

for (const [name, report, options, held] of [
	["计划", { plan: ["先改接口", "再改界面"] }, { autonomy: "L2" }, "plan_approval"],
	["受阻", { status: "blocked", summary: "没有测试库账号", decision: { question: "怎么解开", options: [{ label: "给我账号", consequence: "接着做" }, { label: "先跳过", consequence: "少一项验证" }], recommended: 0 } }, {}, "choice"],
] as const) {
	it(`打断额度用完：${name}先扣下、写明扣着什么，追加后原样问，不让 agent 空跑`, async (h) => {
		h.executor.script = async (run) => run.complete(run.spec.readOnly || "status" in report ? report : {});
		const id = await h.run(undefined, {}, none);
		assert.deepEqual(kinds(h, id), ["budget"]);
		assert.equal(h.openRequest(id).question.includes(name === "计划" ? "追加后接着问你：是否按此计划执行：先改接口" : "追加后接着问你：agent 被卡住了：没有测试库账号"), true, h.openRequest(id).question);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.idle();
		assert.equal(h.openRequest(id).kind, held);
		assert.equal(h.task(id).runs, 1);
	}, options);
}

it("打断额度用完：有步骤没做成的结果先扣着，追加后问，再按现有结果提交", async (h) => {
	h.executor.script = async (run) => {
		await run.waitApproval("x", { expiresAt: h.clock.now() + 60_000 });
		run.write("src/a.ts", "x");
		return run.complete({});
	};
	const id = await h.delegate();
	h.confirm(id, { budget: { timeMin: 60, costUsd: 5, interrupts: 1 } });
	await h.until(() => h.task(id).state === "waiting", "等审批");
	h.clock.at += 2 * 60_000;
	await h.until(() => h.task(id).waitingOn?.kind === "budget", "转预算等待");
	assert.match(h.openRequest(id).question, /追加后接着问你：以下操作的审批超时无人批复/);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
	await h.idle();
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.ok(task.risk!.unverified.some((u) => u.startsWith("审批超时无人批复，这一步没有执行")));
});

it("打断额度用完时来了步骤审批：停下整次运行，不放行也不丢；追加后重新请求", async (h) => {
	let allowed: boolean | undefined;
	h.executor.script = async (run) => {
		allowed = await run.waitApproval("x", { callId: "call-1", command: "rm x" });
		run.write("src/a.ts", "x");
		return run.complete({});
	};
	const id = await h.run(undefined, {}, none);
	assert.deepEqual(kinds(h, id), ["budget"]);
	assert.match(h.openRequest(id).question, /停在要你批准的一步上，没有执行：bash: rm x/);
	assert.equal(allowed, undefined, "没有放行也没有拒绝");
	assert.equal([...h.executor.runs.values()][0]!.run.aborted, true);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.until(() => h.task(id).decisionRequests.some((r) => r.kind === "step_approval"), "重新请求批准");
	assert.match(h.executor.specs[1]!.prompt, /上一轮停在要人批准的一步，没有执行：bash: rm x/);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(allowed, true);
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.ok(!h.task(id).risk!.reasons.some((r) => r.includes("想执行")), "后来批准执行了，不再列成没让");
});

it("前一步还在等人、额度刚好用完，又来一步：两步都写进预算问题里", async (h) => {
	h.executor.script = async (run) => {
		await Promise.all([run.waitApproval("x"), run.waitApproval("y")]);
		return run.complete({});
	};
	const id = await h.run(undefined, {}, { budget: { timeMin: 60, costUsd: 5, interrupts: 1 } });
	assert.match(h.openRequest(id).question, /bash: rm x；bash: rm y/);
	assert.equal(h.openRequest(id).kind, "budget");
});

// ───────────── 不可逆复核和独立验证共用一份余额 ─────────────

const passed = () => ({ conclusion: "pass", findings: [] });

it("两路模型调用不会各自看到同一份余额一起花超：先花的结了账，后一路没余额就停下；追加后复核不重跑", async (h) => {
	const calls = await wired(h, (model) => ({ irreversible: model("irr", 5, () => ({ findings: [{ at: "F1", category: 1, reason: "删了线上表" }] })), verifier: { different: model("v", 0.1, passed) } }));
	const id = await h.run();
	assert.deepEqual([h.task(id).state, h.task(id).waitingOn?.kind, h.task(id).resumeTo], ["waiting", "budget", "verifying"]);
	assert.deepEqual(calls, ["irr"], "独立验证等复核结了账才查余额");
	assert.equal(h.task(id).irreversibleReview, undefined, "停在半路，还没有结论");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.deepEqual(calls, ["irr", "v"]);
	assert.equal(task.irreversibleReview!.status, "complete");
	assert.equal(task.risk!.level, "R3", "停下之前认出来的照样算");
	assert.ok(task.evidence.some((e) => e.kind === "irreversible"));
});

it("复核看到一半没余额了：看完的批次留着，追加后只看剩下的；没看完之前不进审阅", async (h) => {
	bigChange(h);
	let n = 0;
	const calls = await wired(h, (model) => ({ irreversible: model("irr", 2, () => ({ findings: n++ === 0 ? [{ at: "F1", category: 1, reason: "删了线上表" }] : [] })), verifier: { different: model("v", 0, passed) } }));
	const id = await h.run();
	assert.deepEqual([h.task(id).state, h.task(id).waitingOn?.kind], ["waiting", "budget"]);
	const irr = () => calls.filter((c) => c === "irr").length;
	assert.equal(irr(), 3, "0.1、2.1、4.1 都还有余额，6.1 就停");
	const verified = calls.length - irr();
	for (let i = 0; h.task(id).waitingOn?.kind === "budget"; i++) {
		assert.ok(i < 5);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.idle();
	}
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	const fresh = await reviewIrreversible({ diffs: [{ repo: "web", text: lastDiff(h, id) }], commands: [], executorModel: "x", now: 0, timeoutMs: 1000 }, { id: "count", complete: async () => { batches++; return { text: '{"findings":[]}', usage: usage(0) }; } });
	assert.equal(fresh.status, "complete");
	assert.equal(irr(), batches, "一批都没有重看");
	assert.equal(calls.length - irr(), Math.max(verified, 3), "独立验证的批次也没有重跑");
	assert.equal(task.irreversibleReview!.status, "complete");
	assert.equal(task.irreversibleReview!.findings.length, 1);
	assert.equal(task.risk!.level, "R3");
});
let batches = 0;
const lastDiff = (h: Harness, id: string): string => {
	const { blob } = h.task(id).artifacts.findLast((a) => a.kind === "diff")!;
	return Buffer.from(h.db.getBlob("t1", blob!)!.bytes).toString("utf8");
};

test("不许花的那几批按没看成记，说清是预算用完了；到不了自动验收", async () => {
	const diffs = [{ repo: "web", text: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n" }];
	const review = await reviewIrreversible({ diffs, commands: [], executorModel: "x", now: 0, timeoutMs: 1000, admit: async () => undefined }, { id: "m", complete: async () => assert.fail("不该调用") });
	assert.deepEqual([review.status, review.findings.length], ["failed", 0]);
	assert.match(review.why!, /预算用完了/);
});

test("共用余额：没见过价钱的在途时别的先等；见过价钱、余额够就并行，不够就等结账再看", async () => {
	let spent = 0;
	const purse = new Purse((r) => (spent + r.costUsd >= 1 ? ["cost"] : []), new Map());
	const { signal } = new AbortController();
	const state = async (p: Promise<unknown>) => Promise.race([p.then((v) => (v ? "放行" : "拒绝")), new Promise((r) => setTimeout(r, 5, "等着"))]);
	const [a, b] = [purse.admit("a", signal), purse.admit("b", signal)];
	const first = (await a())!;
	const second = b();
	assert.equal(await state(second), "等着");
	purse.meter("a", (u) => { spent += u.costUsd; })(usage(0.3));
	first();
	assert.equal(await state(second), "放行");
	purse.meter("b", (u) => { spent += u.costUsd; })(usage(0.1));
	(await second)!();
	// 已花 0.4：一个 a 在途算 0.3，第二个还放得下，第三个要等
	const running = [await a(), await a()];
	const third = a();
	assert.equal(await state(third), "等着");
	spent = 1;
	running[0]!();
	assert.equal(await state(third), "拒绝");
	assert.deepEqual(purse.short, ["cost"]);
	// 取消时不许一直等
	const cancel = new AbortController();
	spent = 0.6;
	const stuck = purse.admit("a", cancel.signal);
	await a();
	const waiting = stuck();
	assert.equal(await state(waiting), "等着");
	cancel.abort();
	assert.equal(await waiting, undefined);
});

it("独立验证推翻一条标准、复核认出不可逆：两组证据都留；停过一次也不重复", async (h) => {
	await wired(h, (model) => ({
		irreversible: model("irr", 5, () => ({ findings: [{ at: "F1", category: 1, reason: "删了线上表" }] })),
		verifier: { different: model("v", 0.1, () => ({ conclusion: "fail", findings: [{ severity: "blocker", criterionId: "c1", text: "没有处理空值" }] })) },
	}));
	const id = await h.run();
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	const { evidence } = h.task(id);
	assert.deepEqual(evidence.filter((e) => e.kind === "verifier").map((e) => e.title), ["没有处理空值"]);
	assert.equal(evidence.filter((e) => e.kind === "irreversible").length, 1);
});

test("一批答得不全、重问之前没余额了：已经认出来的留着，追加后只补那一次重问", async () => {
	const diffs = [{ repo: "web", text: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n" }];
	const reviewed = {};
	const messy = '{"findings":[{"at":"F1:1","category":1,"reason":"删表"},{"at":"F1:1","category":99,"reason":"乱报"}]}';
	const answers = [messy, messy, '{"findings":[]}'];
	let calls = 0;
	const client: ModelClient = { id: "m", complete: async () => ({ text: answers[calls++]!, usage: usage(1) }) };
	const go = (left: number) => reviewIrreversible({ diffs, commands: [], executorModel: "x", now: 0, timeoutMs: 1000, reviewed, admit: async () => (left-- > 0 ? () => {} : undefined) }, client);
	assert.deepEqual([(await go(1)).status, calls], ["failed", 1]);
	assert.deepEqual([(await go(9)).status, calls], ["failed", 2], "重问的次数不因停过一次而多出来");
	const again = await go(9);
	assert.deepEqual([again.status, again.findings.map((f) => f.reason), calls], ["complete", ["删表"], 3]);
	assert.deepEqual([(await go(0)).status, calls], ["complete", 3], "看完的不再问");
});

// ───────────── 只读建议、超时代选、预算等待凑到一起 ─────────────

const WEEK = 7 * 24 * 3_600_000;
const which = { status: "decision", decision: { question: "用哪个库", options: [{ label: "A", consequence: "小" }, { label: "B", consequence: "大" }], recommended: 1 } };

it("先预算、再问题、最后才代选：预算不因超时替人追加；追加后问题从头计时，到点才按推荐选；期间授权降了就一直等人", async (h) => {
	h.executor.script = async (run) => run.complete(run.spec.prompt.includes("人的决定") ? {} : which);
	const start = async (goal: string) => {
		const id = await h.delegate(goal);
		h.confirm(id, { autonomy: "L2", ...none });
		await h.until(() => h.task(id).state === "waiting", goal);
		assert.deepEqual(kinds(h, id), ["budget"], "额度没了，问题先扣着");
		return id;
	};
	const [l2, lowered] = [await start("修复甲"), await start("修复乙")];
	h.clock.at += WEEK;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), [], "花不花钱从不代选");
	h.app.setAutonomy(alice, lowered, "L1", "收紧");
	for (const id of [l2, lowered]) {
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.until(() => h.task(id).decisionRequests.length === 2, "追加后问出来");
	}
	await h.until(() => h.openRequest(l2).clearedBy !== undefined, "判过");
	h.app.observed(alice, l2);
	assert.deepEqual([l2, lowered].map((id) => h.openRequest(id).timeout.defaultOption), [1, "keep_waiting"]);
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), [], "从问出来那一刻起算，不从扣下那一刻");
	h.clock.at += WEEK;
	await h.until(() => h.task(l2).decisionRequests[1]!.status === "expired", "到点代选");
	await h.idle();
	assert.equal(h.task(l2).decisionRequests[1]!.resolution!.option, 1);
	assert.equal(h.openRequest(lowered).status, "open");
}, { slots: 2, executorModel: "exec-1", clearDecision: { id: "clear-2", judge: async () => true } });

it("判提问和验证共用一份余额：判的还没结账，验证先等着；结账后没钱了就停下来问，不一起花超", async (h) => {
	let settle!: () => void;
	const billed = new Promise<void>((r) => (settle = r));
	let judging = 0;
	const calls = await wired(h, (model) => ({
		verifier: { different: model("v", 3, () => ({ conclusion: "pass", findings: [] })) },
		irreversible: { id: "clear-2", complete: async ({ system }) => {
			if (!system.includes("[tna:reversible]")) return { text: '{"findings":[]}', usage: usage(0) };
			judging++;
			await billed;
			return { text: '{"reversible":true,"loosens":false}', usage: usage(4.99) };
		} },
	}));
	h.executor.script = async (run) => {
		if (!run.spec.prompt.includes("人的决定")) return run.complete(which);
		run.write("src/a.ts", "export const a = 1;\n");
		run.hooks.onUsage(usage(0.01));
		return run.complete({ changeGroups: [{ intent: "实现", summary: "改动", files: ["src/a.ts"] }] });
	};
	const id = await h.delegate("修复甲");
	h.confirm(id, { autonomy: "L3", budget: { timeMin: 60, costUsd: 5, interrupts: 5 } });
	await h.until(() => judging === 1, "在判");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.until(() => h.task(id).state === "verifying", "验证");
	await new Promise((r) => setTimeout(r, 100));
	assert.deepEqual([h.task(id).state, calls], ["verifying", []], "判的那次还没结账，不能抢着花");
	settle();
	await h.until(() => h.task(id).state === "waiting", "停下来问");
	assert.deepEqual([kinds(h, id), calls], [["choice", "budget"], []]);
	assert.equal(h.task(id).decisionRequests[0]!.clearedBy, undefined, "人已经答了");
}, { executorModel: "exec-1" });

it("判提问之前余额已经不够：不调用模型，问题一直等人", async (h) => {
	let judged = 0;
	await wired(h, () => ({ irreversible: { id: "clear-2", complete: async () => (judged++, { text: '{"reversible":true,"loosens":false}', usage: usage(0) }) } }));
	h.executor.script = async (run) => run.complete(which);
	const id = await h.delegate("修复甲");
	h.confirm(id, { autonomy: "L2" });
	// 另一路先花着，还没结账：判的要等它；等到的时候已经没钱了
	const { core } = h.app;
	const settle = (await core.purse("t1", id).admit("没见过价钱的", new AbortController().signal)())!;
	await h.until(() => h.task(id).state === "waiting", "提问");
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(judged, 0, "在等结账");
	core.meter("t1", id)(usage(6));
	settle();
	await h.idle();
	h.clock.at += WEEK;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	assert.deepEqual([judged, h.openRequest(id).clearedBy, h.openRequest(id).kind], [0, undefined, "choice"]);
}, { executorModel: "exec-1" });

it("L0 只给建议：打断额度是 0 也照样给，想问的写进建议，不问预算也不代选；花费用完才停下问", async (h) => {
	h.executor.script = async (run) => run.complete(which);
	const id = await h.run("修复甲", {}, { autonomy: "L0", ...none });
	h.clock.at += WEEK;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	assert.deepEqual([h.task(id).state, kinds(h, id), h.task(id).waitingOn?.kind], ["waiting", [], "human"]);
	assert.match(h.task(id).advice!.text, /要你决定：用哪个库/);

	h.executor.script = async (run) => { run.hooks.onUsage(usage(6)); await run.onAbort; return { kind: "aborted" }; };
	const costly = await h.run("修复乙", {}, { autonomy: "L0" });
	assert.deepEqual([kinds(h, costly), h.task(costly).advice], [["budget"], undefined]);
	h.clock.at += WEEK;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	h.executor.script = async (run) => run.complete(which);
	h.app.resolveDecision(alice, costly, h.openRequest(costly).id, 0);
	await h.idle();
	assert.equal(h.executor.specs.at(-1)!.readOnly, true, "追加之后还是只给建议");
	assert.ok(h.task(costly).advice);
	assert.deepEqual(kinds(h, costly), ["budget"]);
});

it("问题扣着的时候降到 L0：追加后不再问旧问题也不代选，等人接管", async (h) => {
	h.executor.script = async (run) => run.complete(which);
	const id = await h.delegate("修复甲");
	h.confirm(id, { autonomy: "L2", ...none });
	await h.until(() => h.task(id).state === "waiting", "扣下");
	h.app.setAutonomy(alice, id, "L0", "收回");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	h.clock.at += WEEK;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	assert.deepEqual(kinds(h, id), ["budget"]);
	assert.deepEqual([h.task(id).waitingOn?.kind, h.app.core.state("t1", id).heldQuestion], ["human", undefined], "已经动过手：等人接管或调高等级");
});

for (const [name, report, options] of [
	["计划", { plan: ["先改接口", "再改界面"], summary: "先看接口" }, { autonomy: "L2" }],
	["受阻", { status: "blocked", summary: "没有测试库账号", decision: { question: "怎么解开", options: [{ label: "给我账号", consequence: "接着做" }, { label: "先跳过", consequence: "少一项验证" }], recommended: 0 } }, {}],
] as const) {
	it(`${name}扣着的时候降到 L0：追加后不再问它，改给建议`, async (h) => {
		h.executor.script = async (run) => run.complete(report);
		const id = await h.run(undefined, {}, none);
		assert.deepEqual(kinds(h, id), ["budget"]);
		h.app.setAutonomy(alice, id, "L0", "收回");
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.idle();
		assert.deepEqual([kinds(h, id), h.task(id).state, h.task(id).waitingOn?.kind], [["budget"], "waiting", "human"]);
	}, options);
}

it("「有步骤没执行」扣着的时候降到 L0：关系到外部动作，追加后照样问", async (h) => {
	h.executor.script = async (run) => {
		await run.waitApproval("x", { expiresAt: h.clock.now() + 60_000 });
		run.write("src/a.ts", "x");
		return run.complete({});
	};
	const id = await h.delegate();
	h.confirm(id, { budget: { timeMin: 60, costUsd: 5, interrupts: 1 } });
	await h.until(() => h.task(id).state === "waiting", "等审批");
	h.clock.at += 2 * 60_000;
	await h.until(() => h.task(id).waitingOn?.kind === "budget", "转预算等待");
	h.app.setAutonomy(alice, id, "L0", "收回");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.match(h.openRequest(id).question, /审批超时无人批复/);
});

it("停在验证半路，前后两次都没取到改动：旧检查作废，不当成没变", async (h) => {
	const { id } = await pausedInVerification(h);
	const checks = h.executor.execs.length;
	h.app.core.update("t1", id, (s) => { delete s.verified!.tree; });
	const diff = h.executor.diff.bind(h.executor);
	let failed = 0;
	h.executor.diff = async (ref) => { if (failed++ === 0) throw new Error("取不到"); return diff(ref); };
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.ok(failed > 0);
	assert.equal(h.executor.execs.length, checks * 2);
});

it("没配价格的模型：明说费用预算对它不起作用；配了的不说", async (h) => {
	h.executor.script = async (run) => { run.hooks.onUsage(usage(0)); run.write("src/a.ts", "x"); return run.complete({}); };
	const id = await h.run("修复甲");
	assert.equal(h.task(id).unpriced, true);
	assert.match(renderBrief(h.app.tasks.brief(alice, id)), /花费记成 0，费用预算对它不起作用/);
	h.executor.script = async (run) => { run.hooks.onUsage(usage(0.1)); run.hooks.onUsage({ ...usage(0), inputTokens: 0, outputTokens: 0 }); run.write("src/a.ts", "y"); return run.complete({}); };
	const priced = await h.run("修复乙");
	assert.equal(h.task(priced).unpriced, undefined);
	assert.doesNotMatch(renderBrief(h.app.tasks.brief(alice, priced)), /不起作用/);
	assert.deepEqual(h.app.store.rebuild("t1").mismatched, []);
});
