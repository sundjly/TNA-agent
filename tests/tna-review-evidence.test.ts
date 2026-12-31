/** 攒自动验收的依据（技术方案 §7.1、§7.2）：一次人的接受只算一次，没看过的撑不起 R0，没人看成的抽检不算通过。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError, type TnaErrorCode } from "../src/tna/db.ts";
import type { Outcome } from "../src/tna/review/autonomy.ts";
import { minAttentionMs } from "../src/tna/review/pace.ts";
import { alice, as, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const it = (name: string, body: (h: Harness) => Promise<void>, options: HarnessOptions = {}) => test(name, async () => {
	const h = harness(options);
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});
const code = (expected: TnaErrorCode) => (err: unknown) => err instanceof TnaError && err.code === expected;
const site = { taskType: "bug-fix", repo: "site" };
const sys = { tenantId: "t1", actor: { kind: "system" as const, id: "s" } };
const outcomes = (h: Harness, taskId: string) => h.db.all<{ outcome: Outcome; counted: number }>("SELECT outcome, counted FROM review_outcomes WHERE task_id=? ORDER BY seq", taskId).map((r) => `${r.outcome}${r.counted ? "" : "(不计)"}`);
const trusted = (h: Harness, sampleRate: number): void => {
	h.executor.proven();
	h.accepted("site", 20);
	h.db.run("INSERT INTO tna_orch_extensions (tenant_id,repo,ext) VALUES ('t1','site','ts')");
	h.app.autonomy.grant(as("olivia"), { ...site, level: "L4", sampleRate });
};
const blindAccept = (h: Harness, id: string) => {
	const { card, version } = h.app.card(alice, id);
	return h.app.accept(alice, id, { expectedVersion: version, inspected: card.mustInspect });
};

it("接受一次需求，20 个同仓库的子任务只算一次", async (h) => {
	h.draft = async (r) => ({
		contract: { criteria: [{ id: "c1", text: "单测通过", check: "machine", command: "npm test", status: "pending", evidenceRefs: [] }], constraints: [], budget: r.project.defaults.budget, autonomy: "L3" },
		scope: { resources: [{ kind: "repo", id: "site", access: "write" }], memoryNamespaces: ["org", "project:web"], effects: ["repo_write", "branch_push"], credentialTtlMin: 60 },
		subtasks: Array.from({ length: 20 }, (_, i) => ({ key: `k${i}`, criteriaIds: ["c1"], title: `子任务 ${i}`, goal: `做 ${i}`, repo: "site", dependsOn: [] })),
		origin: { kind: "template" }, openQuestions: [],
	});
	const parent = await h.run("大改版", { kind: "requirement" });
	assert.equal(h.task(parent).relations.children.length, 20);
	assert.equal(h.task(parent).state, "in_review", h.task(parent).failure?.reason);
	h.accept(parent);
	assert.deepEqual(h.db.all("SELECT task_id, counted FROM review_outcomes").map((r) => ({ ...r as object })), [{ task_id: parent, counted: 1 }]);
	assert.deepEqual(h.app.autonomy.listProposals(alice, "open"), []);
	assert.equal(h.app.autonomy.recentRecord(alice, site).accepted, 1);
	const again = await h.run("又一次改版", { kind: "requirement" });
	h.app.reject(alice, again, { expectedVersion: h.app.card(alice, again).version, reason: "方向不对" } as never);
	await h.idle();
	assert.deepEqual(outcomes(h, again), ["rejected"], "拒绝也只算一次");
}, { slots: 20 });

it("没看过的接受撑不起 R0：20 次盲点之后照样要人验收；真看过的才行", async (h) => {
	h.executor.proven();
	for (let i = 0; i < 20; i++) blindAccept(h, await h.run(`修复 ${i}`));
	assert.deepEqual(h.app.autonomy.recentRecord(alice, site), { concluded: 0, accepted: 0, bad: 0 });
	h.app.autonomy.grant(as("olivia"), { ...site, level: "L4", sampleRate: 0.05 });
	const id = await h.run("再修", {}, { autonomy: "L4" });
	assert.deepEqual([h.task(id).state, h.task(id).risk!.level], ["in_review", "R1"]);
	assert.match(h.task(id).risk!.novelty.join(), /看过之后原样接受的只有 0 次/);
	h.accepted("site", 20);
	assert.equal(h.task(await h.run("又修", {}, { autonomy: "L4" })).state, "accepted");
});

it("逃逸缺陷 30 天内挡住自动验收，后来接受得再多也挤不出去", async (h) => {
	// 要跨 31 天：别让这期间按期投放的校准（日子按编号浮动）把授权降下来
	h.app.learning.calibration.configure(as("olivia"), "web", { everyDays: 0, verifier: true, humans: false });
	trusted(h, 0.05);
	const id = await h.run("修复甲", {}, { autonomy: "L4" });
	h.app.reportDefect(alice, id, "登录挂了");
	for (let i = 0; i < 25; i++) h.app.autonomy.recordOutcome(sys, { ...site, taskId: `later${i}`, outcome: "accepted_as_is", by: "alice" });
	h.app.autonomy.grant(as("olivia"), { ...site, level: "L4", sampleRate: 0.05 });
	const next = await h.run("修复乙", {}, { autonomy: "L4" });
	assert.deepEqual([h.task(next).state, /出过逃逸缺陷/.test(h.task(next).risk!.novelty.join())], ["in_review", true]);
	h.clock.at += 31 * 86_400_000;
	assert.equal(h.task(await h.run("修复丙", {}, { autonomy: "L4" })).state, "accepted");
});

it("要求修改之后取消算没通过，还打断连续；没返工、也没人看过结果的取消，和拒绝，都不另记", async (h) => {
	const changed = await h.run("修复甲");
	h.app.requestChanges(alice, changed, { expectedVersion: h.app.card(alice, changed).version, summary: "换个做法" });
	await h.idle();
	h.app.cancel(alice, changed, "算了");
	assert.deepEqual(outcomes(h, changed).at(-1), "abandoned");
	assert.deepEqual(h.app.autonomy.recentRecord(alice, site), { concluded: 1, accepted: 0, bad: 0 });

	const plain = await h.run("修复乙");
	h.app.cancel(alice, plain, "不要了");
	assert.deepEqual(outcomes(h, plain), []);

	const rejected = await h.run("修复丙");
	h.app.requestChanges(alice, rejected, { expectedVersion: h.app.card(alice, rejected).version, summary: "换个做法" });
	await h.idle();
	h.app.reject(alice, rejected, { expectedVersion: h.app.card(alice, rejected).version, reason: "不对" } as never);
	await h.idle();
	assert.deepEqual(outcomes(h, rejected).filter((o) => o === "abandoned" || o === "rejected"), ["rejected"]);

	const unit = { ...site, repo: "lib" };
	const say = (i: number, outcome: Outcome) => h.app.autonomy.recordOutcome(sys, { ...unit, taskId: `t${i}`, outcome, by: "alice" }).proposal;
	for (let i = 0; i < 19; i++) say(i, "accepted_as_is");
	say(19, "abandoned");
	assert.equal(say(20, "accepted_as_is"), undefined, "连续断了，从头数");
});

it("抽中的：没看够就接受、被接管、被取消都留「没看成」，不记通过；看够了才记通过", async (h) => {
	trusted(h, 1);
	const sampled = async (text: string) => {
		const id = await h.run(text, {}, { autonomy: "L4" });
		assert.equal(h.app.card(alice, id).card.sampled, true);
		return id;
	};
	const blind = await sampled("修复甲");
	blindAccept(h, blind);
	assert.deepEqual(outcomes(h, blind), ["accepted_as_is(不计)", "spot_check_none"]);
	const taken = await sampled("修复乙");
	h.app.takeOver(alice, taken);
	assert.ok(outcomes(h, taken).includes("spot_check_none"));
	const cancelled = await sampled("修复丙");
	h.app.cancel(alice, cancelled, "不要了");
	assert.deepEqual(outcomes(h, cancelled), ["spot_check_none", "abandoned"], "打开看过之后取消的，另记没通过");
	const seen = await sampled("修复丁");
	h.accept(seen);
	assert.deepEqual(outcomes(h, seen), ["accepted_as_is", "spot_check_pass"]);
	const checks = h.app.autonomy.spotChecks(alice, 0);
	assert.deepEqual([blind, taken, cancelled, seen].map((id) => checks.filter((c) => c.taskId === id).map((c) => c.outcome)), [["spot_check_none"], ["spot_check_none"], ["spot_check_none"], ["spot_check_pass"]]);
});

it("直接调接口记抽检通过：本人要打开过；没通过随时能记", async (h) => {
	trusted(h, 0.05);
	const id = await h.run("修复甲", {}, { autonomy: "L4" });
	assert.equal(h.task(id).state, "accepted");
	assert.throws(() => h.app.spotCheck(alice, id, true), code("forbidden"));
	h.app.observed(as("olivia"), id);
	assert.throws(() => h.app.spotCheck(alice, id, true), code("forbidden"), "别人打开过不算");
	h.app.observed(alice, id);
	assert.throws(() => h.app.spotCheck({ tenantId: "t1", actor: { kind: "human", id: "alice", via: "agent:ci/1" } }, id, true), code("forbidden"));
	h.clock.at += minAttentionMs(h.task(id).risk!.level);
	h.app.spotCheck(alice, id, true);
	assert.ok(outcomes(h, id).includes("spot_check_pass"));
	const other = await h.run("修复乙", {}, { autonomy: "L4" });
	h.app.spotCheck(alice, other, false, "漏了边界");
	assert.ok(outcomes(h, other).includes("spot_check_fail"));
});

it("升级：同一次接受多记的只留一条；证据不够 20 次的提议撤下，够的留着；生效的 L4 标出依据不足", async (h) => {
	const { autonomy } = h.app;
	const say = (repo: string, taskId: string) => autonomy.recordOutcome(sys, { ...site, repo, taskId, outcome: "accepted_as_is", by: "alice" });
	// 旧版本：一个需求的 20 个子任务各记一次，当场攒出提议
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" });
	const [first, ...rest] = h.task(parent).relations.children;
	for (const id of [first!, ...rest]) say("site", id);
	for (let i = 0; i < 17; i++) say("site", `real${i}`);
	for (let i = 0; i < 20; i++) say("lib", `lib${i}`);
	assert.deepEqual(autonomy.listProposals(alice, "open").map((p) => p.repo).sort(), ["lib", "site"]);
	const [weak] = autonomy.listProposals(alice, "open").filter((p) => p.repo === "site");
	autonomy.grant(as("olivia"), { ...site, level: "L4", sampleRate: 0.05 });
	autonomy.grant(as("olivia"), { ...site, repo: "lib", level: "L4", sampleRate: 0.05 });
	autonomy.grant(as("olivia"), { ...site, repo: "*", level: "L4", sampleRate: 0.05 });
	h.db.run("DELETE FROM tna_migrations WHERE id='orch-once-per-accept'");
	await h.crash();
	await h.restart();
	const counted = (repo: string) => h.db.get<{ n: number }>("SELECT SUM(counted) AS n FROM review_outcomes WHERE repo=?", repo)!.n;
	assert.deepEqual([counted("site"), counted("lib")], [18, 20]);
	assert.deepEqual(h.app.autonomy.listProposals(alice, "open").map((p) => p.repo), ["lib"]);
	assert.throws(() => h.app.resolveProposal(as("root"), weak!.id, true), TnaError);
	const grants = h.app.autonomy.listGrants(alice);
	assert.deepEqual(h.app.autonomy.weakGrants(alice).map((w) => [grants.find((g) => g.id === w.id)!.repo, w.accepted, w.needed]), [["site", 18, 20]], "照常生效，只标出来");
	assert.equal(grants.every((g) => g.status === "active"), true);
});

it("agent 停在一条命令前：到了每日上限也照样打断，按 R3 排", async (h) => {
	h.db.run("INSERT OR REPLACE INTO review_focus (tenant_id,actor,data) VALUES ('t1','alice',?)", JSON.stringify({ digestAt: [], timeZone: "UTC", dailyLimit: 0 }));
	h.executor.script = async (run) => {
		await run.waitApproval("apr1");
		return run.complete({});
	};
	const id = await h.run();
	const box = h.app.inbox(alice);
	assert.deepEqual([box.items.map((i) => [i.taskId, i.risk]), box.digest.length], [[[id, "R3"]], 0]);
});

it("打开结果看过就取消的算没通过；只在送审之前打开过的不算；后台自己刷新的也不算", async (h) => {
	const seen = await h.run("修复甲");
	h.app.card(alice, seen);
	h.app.cancel(alice, seen, "算了");
	assert.deepEqual(outcomes(h, seen), ["abandoned"]);

	h.executor.script = async (run) => { h.app.observed(alice, run.spec.taskId); return run.complete({}); };
	const early = await h.run("修复乙");
	h.app.card(alice, early, false);
	h.app.cancel(alice, early, "算了");
	assert.deepEqual(outcomes(h, early), []);
});

it("抽检通过：要在这次提交之后打开过、并且看够最短时长；提交前看过的、代人办事的都不行", async (h) => {
	trusted(h, 0.05);
	const finish = h.executor.script;
	h.executor.script = async (run) => { h.app.observed(alice, run.spec.taskId); return finish(run); };
	const id = await h.run("修复甲", {}, { autonomy: "L4" });
	assert.equal(h.task(id).state, "accepted");
	h.clock.at += 3_600_000;
	const refused = (ctx = alice) => assert.throws(() => h.app.spotCheck(ctx, id, true), /看够时间/);
	refused();
	h.app.observed(alice, id);
	refused();
	h.clock.at += minAttentionMs(h.task(id).risk!.level) - 1;
	refused();
	h.clock.at += 1;
	refused({ tenantId: "t1", actor: { kind: "human", id: "alice", via: "token" } } as typeof alice);
	h.app.spotCheck(alice, id, true);
	assert.ok(outcomes(h, id).includes("spot_check_pass"));
	assert.equal(h.app.pace.viewedMs("t1", id, h.task(id).submissions + 1, "alice"), undefined, "看过这一次，不算看过下一次提交");
});
