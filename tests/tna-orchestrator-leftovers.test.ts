import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { settleUnknown } from "../src/tna/orchestrator/journal.ts";
import { capped } from "../src/tna/orchestrator/leftovers.ts";
import { renderBrief } from "../src/tna/task/service.ts";
import { as, type FakeRun, harness, type Harness } from "./fixtures/tna-fakes.ts";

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
let calls = 0;
const did = (run: FakeRun, action: string, ok?: boolean) => {
	const callId = `c${++calls}`;
	run.hooks.onEffect!({ callId, action, command: true });
	if (ok !== undefined) run.hooks.onEffect!({ callId, action, command: true, ok });
};
const item = (h: Harness, id: string) => h.app.inbox(alice).items.find((x) => x.id === `leftover:${id}`);

it("取消：已经做过的对外命令进清单、简报和收件箱；检查不算，退出码不是 0 的标说不清；逐条处理完才消失", async (h) => {
	h.executor.script = async (run) => {
		did(run, "npm test", true);
		did(run, "gh issue create --title 超时", true);
		did(run, "curl -X POST https://api.example.com/token=sk-abcdefghijklmnopqrstuvwxyz123456", false);
		run.write("src/a.ts", "1");
		return run.complete({});
	};
	const id = await h.run("修复登录超时");
	assert.equal(h.task(id).state, "in_review", "运行正常结束，流水已经清了");
	const cancelled = h.app.cancel(alice, id, "不做了");
	assert.deepEqual(cancelled.leftovers!.map((l) => [l.id, l.what, l.certain, l.source]), [["l1", "gh issue create --title 超时", true, "agent"], ["l2", cancelled.leftovers![1]!.what, false, "agent"]]);
	assert.match(cancelled.leftovers![1]!.what, /^curl -X POST https:\/\/api\.example\.com/);
	assert.doesNotMatch(cancelled.leftovers![1]!.what, /sk-abcdef/);
	assert.equal(cancelled.ball, "human");
	const brief = h.app.tasks.brief(alice, id);
	assert.match(brief.nextStep, /取消前已经做了 2 件/);
	assert.match(renderBrief(brief), /## 取消前已经做了的（没有自动撤销）\n- \[待处理\] gh issue create[^]*curl .*（说不清做没做成）/);
	assert.match(item(h, id)!.ask, /没有自动撤销.*gh issue create/);
	assert.throws(() => h.app.settleLeftover(as("mallory"), id, "l1", "undone", ""), code("not_found"));
	assert.throws(() => h.app.settleLeftover(alice, id, "l9", "undone", ""), code("not_found"));
	const done = h.app.settleLeftover(alice, id, "l1", "undone", "关掉了那条 issue");
	assert.deepEqual([done.leftovers![0]!.outcome, done.leftovers![0]!.by, done.leftovers![0]!.note], ["undone", "alice", "关掉了那条 issue"]);
	assert.equal(done.ball, "human", "还有一条没说");
	assert.equal(h.app.settleLeftover(alice, id, "l2", "kept", "").ball, "system");
	assert.equal(item(h, id), undefined);
	assert.throws(() => h.app.settleLeftover(alice, id, "l1", "kept", ""), code("conflict"));
});

it("取消时正在执行的一条说不清；没碰到外面的任务不出清单", async (h) => {
	h.executor.script = async (run) => {
		if (run.spec.prompt.includes("改首页")) return run.complete({});
		did(run, "git push origin main");
		await run.onAbort;
		return { kind: "aborted" };
	};
	const id = await h.delegate();
	h.confirm(id);
	await h.until(() => h.executor.starts.length === 1);
	h.app.cancel(alice, id, "停");
	assert.deepEqual(h.task(id).leftovers!.map((l) => [l.what, l.certain]), [["git push origin main", false]]);
	const clean = await h.run("改首页的文案");
	h.app.cancel(alice, clean, "不要了");
	await h.idle();
	assert.equal(h.task(clean).leftovers, undefined);
	assert.equal(h.types(clean).includes("leftovers.listed"), false);
});

it("人批准过、送达了的一步，执行端不报结果：列出来，标说不清；被拒的不列", async (h) => {
	let answered = false;
	h.executor.script = async (run) => {
		await run.waitApproval("ok");
		await run.waitApproval("no");
		// 执行端收到答复就回执，拒绝也一样
		run.hooks.onApprovalAnswered!("no");
		answered = true;
		await run.onAbort;
		return { kind: "aborted" };
	};
	const id = await h.delegate();
	h.confirm(id);
	await h.until(() => h.task(id).decisionRequests.length === 1);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.until(() => h.task(id).decisionRequests.length === 2);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
	await h.until(() => answered);
	h.app.cancel(alice, id, "停");
	assert.deepEqual(h.task(id).leftovers?.map((l) => [l.what, l.certain]), [["bash: rm ok", false]]);
});

it("不经取消命令停掉的（受阻后选停止）、崩在列清单之前的，都会补列", async (h) => {
	h.executor.script = async (run) => { did(run, "gh issue create --title a", true); return run.complete({ status: "blocked", summary: "缺权限", decision: { question: "怎么解开", options: [{ label: "给我权限", consequence: "接着做" }, { label: "先跳过", consequence: "少一步" }], recommended: 0 } }); };
	const id = await h.run("修复登录超时");
	const request = h.openRequest(id);
	h.app.resolveDecision(alice, id, request.id, request.options.findIndex((o) => /停止/.test(o.label)));
	await h.idle();
	assert.equal(h.task(id).state, "cancelled");
	assert.equal(h.task(id).leftovers!.length, 1);
	const other = await h.run("改首页的文案");
	// 只有取消落了库，清单还没列
	h.app.core.settings.db.run("DELETE FROM tna_orch_outside WHERE task_id=?", other);
	h.app.cancel(alice, other, "停");
	assert.equal(h.task(other).leftovers, undefined);
	h.app.core.settings.db.run("INSERT INTO tna_orch_outside VALUES ('t1',?,'r','c','gh pr create','done')", other);
	await h.crash();
	await h.restart();
	assert.deepEqual(h.task(other).leftovers!.map((l) => l.what), ["gh pr create"]);
});

it("连着写的命令失败了，前半句可能已经生效：标说不清；人答过没有生效的才不列", async (h) => {
	h.executor.script = async (run) => {
		did(run, "npm publish && curl https://x.example/notify", false);
		did(run, "kubectl apply -f k8s/");
		await run.onAbort;
		return { kind: "aborted" };
	};
	const id = await h.delegate();
	h.confirm(id);
	await h.until(() => h.executor.starts.length === 1);
	settleUnknown(h.app.core, "t1", id, false);
	h.app.cancel(alice, id, "停");
	assert.deepEqual(h.task(id).leftovers!.map((l) => [l.what, l.certain]), [["npm publish && curl https://x.example/notify", false]]);
});

it("超过 200 条：账本里的先留，其余留最近的，最后一条写明还有几条", async (h) => {
	const line = (what: string, source: "ledger" | "agent") => ({ what, certain: true, source });
	const ledger = [line("推分支", "ledger"), line("开 PR", "ledger")];
	const agent = Array.from({ length: 6 }, (_, i) => line(`c${i}`, "agent"));
	assert.deepEqual(capped(ledger, agent, 8).length, 8);
	assert.deepEqual(capped(ledger, agent, 5).map((l) => l.what), ["推分支", "开 PR", "c4", "c5", "还有 4 条放不下没有列出，要看全部请查任务的运行记录"]);
	assert.deepEqual(capped([...ledger, ...ledger], agent, 4).map((l) => l.what.slice(0, 5)), ["开 PR", "推分支", "开 PR", "还有 7 "]);
	h.executor.script = async (run) => {
		for (let i = 0; i < 205; i++) did(run, `git push origin b${i}`, true);
		run.write("src/a.ts", "1");
		return run.complete({});
	};
	const id = await h.run("修复登录超时");
	h.app.cancel(alice, id, "不做了");
	const list = h.task(id).leftovers!;
	assert.deepEqual([list.length, list[0]!.what, list.at(-2)!.what, list.at(-1)!.certain], [200, "git push origin b6", "git push origin b204", false]);
	assert.match(list.at(-1)!.what, /^还有 6 条/);
});
