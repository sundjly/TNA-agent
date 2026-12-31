/** 程序记忆（PRD §7.2）：从成功任务提炼、过评测闸才发布、可回滚 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import type { SkillView } from "../src/tna/orchestrator/skills.ts";
import { alice, as, type Harness, harness, type Script } from "./fixtures/tna-fakes.ts";

const olivia = as("olivia");
const code = (c: string) => (err: unknown) => err instanceof TnaError && err.code === c;

const steps: Script = async (run) => {
	const file = `src/list/${run.spec.taskId}.ts`;
	run.write(file, "export const over = (n: number) => n > 1;");
	return run.complete({ changeGroups: [
		{ intent: "先写失败用例", summary: "用真实请求复现，断言返回码", files: [file] },
		{ intent: "再改查询条件", summary: "把条件下推到查询里", files: [file] },
	] });
};

async function withApp(run: (h: Harness) => Promise<void>) {
	const h = harness();
	// 只从低风险任务提炼：改动要有检查盯着
	h.executor.proven();
	h.executor.script = steps;
	try {
		await h.app.start();
		await run(h);
	} finally {
		await h.close();
	}
}
/** 做完并验收 n 个同类任务 */
async function done(h: Harness, n: number, from = 0): Promise<string[]> {
	const ids: string[] = [];
	for (let i = 0; i < n; i++) {
		h.clock.at += 60_000;
		const id = await h.run(`修复查询接口 ${from + i}`);
		assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
		h.accept(id);
		await h.idle();
		ids.push(id);
	}
	return ids;
}
const only = (h: Harness): SkillView => {
	const list = h.app.learning.skills.list(olivia, "web");
	assert.equal(list.length, 1, JSON.stringify(list.map((s) => s.versions.map((v) => v.content))));
	return list[0]!;
};

test("一次通过的低风险任务提炼出候选；再次印证只加证据；确认前不进任何任务", async () => {
	await withApp(async (h) => {
		const ids = await done(h, 3);
		const skill = only(h);
		assert.equal(skill.status, "candidate");
		assert.deepEqual(skill.versions[0]!.evidenceTaskIds, ids);
		assert.match(skill.versions[0]!.content!, /先写失败用例[\s\S]*再改查询条件/);
		for (const id of ids) for (const m of h.task(id).manifests) {
			assert.ok(!h.app.memory.manifest(olivia, m).items.some((i) => i.memoryId === skill.versions[0]!.memoryId), "候选没过评测就被装载了");
		}
		assert.deepEqual(h.app.learning.skills.list(alice, "web"), [], "没人看过的推断只给负责人");
		assert.throws(() => h.app.confirmMemory(olivia, skill.versions[0]!.memoryId), code("invalid_transition"), "不能绕过评测直接确认");
	});
});

test("返工过的、只有一步的任务不提炼", async () => {
	await withApp(async (h) => {
		const id = await h.run();
		h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "再改改这里" });
		await h.idle();
		h.accept(id);
		h.executor.script = async (run) => {
			run.write("src/a.ts", "1");
			return run.complete({ changeGroups: [{ intent: "改一处", summary: "改", files: ["src/a.ts"] }] });
		};
		h.accept(await h.run("只改一处"));
		await h.idle();
		assert.deepEqual(h.app.learning.skills.list(olivia, "web"), []);
	});
});

test("样本不够就是未评测，不能发布；攒够样本评测通过才发布，发布后进入路由", async () => {
	await withApp(async (h) => {
		await done(h, 2);
		const { skills } = h.app.learning;
		const { id } = only(h);
		assert.throws(() => skills.publish(olivia, id), code("invalid_transition"), "没跑过评测");
		assert.throws(() => skills.evaluate(alice, id), code("forbidden"));
		assert.throws(() => skills.evaluate(as("mallory"), id), code("not_found"));
		const e = skills.evaluate(olivia, id);
		assert.deepEqual([e.verdict, e.sample, e.needed], ["not_evaluated", 2, 5]);
		assert.throws(() => skills.publish(olivia, id), /只有 2 个，不够检查（要 5 个）/, "不够检查就不能发布");
		await done(h, 5);
		assert.throws(() => skills.publish(olivia, id), code("invalid_transition"), "旧的评测结果不算数");
		assert.equal(skills.evaluate(olivia, id).verdict, "pass");
		const out = skills.publish(olivia, id);
		assert.equal(out.skill.status, "published");
		const next = await h.run("修复查询接口 又一个");
		const manifest = h.app.memory.manifest(olivia, h.task(next).manifests[0]!);
		assert.ok(manifest.items.some((i) => i.memoryId === out.skill.versions[0]!.memoryId), "发布后应当装载");
		assert.equal(skills.list(alice, "web").length, 1);
	});
});

test("样本够了：回放历史任务比较装载前后，通过即可发布", async () => {
	await withApp(async (h) => {
		await done(h, 6);
		const { skills } = h.app.learning;
		const { id } = only(h);
		const e = skills.evaluate(olivia, id);
		assert.deepEqual([e.verdict, e.sample, e.loadedIn, e.displacedCited], ["pass", 6, 6, 0], JSON.stringify(e));
		assert.ok(e.tokensAfter > e.tokensBefore);
		assert.equal(skills.publish(olivia, id).skill.status, "published");
		await done(h, 1, 6);
		assert.deepEqual(only(h).observed, { before: { passed: 6, total: 6 }, after: { passed: 1, total: 1 } });
	});
});

test("评测发现装不进去的不能发布", async () => {
	await withApp(async (h) => {
		// 置顶的几条已经把预算占满
		for (let i = 0; i < 8; i++) {
			const rule = h.app.writeMemory(olivia, { namespace: "project:web", layer: "project", content: `第 ${i} 条置顶规矩：${`细节${i}说明；`.repeat(12)}`, source: { kind: "human_stated", ref: "t", author: "olivia" } }).memory.id;
			h.app.memory.pin(olivia, rule, "bug-fix");
		}
		await done(h, 6);
		const { skills, policies } = h.app.learning;
		const { id } = only(h);
		skills.revise(olivia, id, `修复查询接口的做法：${"先写失败用例，再改查询条件；".repeat(100)}`);
		policies.activate(olivia, "web", { tokenBudget: 500 }, "收紧");
		assert.equal(skills.evaluate(olivia, id).verdict, "no_effect");
		assert.throws(() => skills.publish(olivia, id), /不会被装载，不能发布/);
	});
});

test("会挤掉历史上用到过的记忆：拦下，不接受「我知道」", async () => {
	await withApp(async (h) => {
		const m = h.app.writeMemory(olivia, { namespace: "project:web", layer: "project", content: "修复查询接口时必须走统一的分页封装", source: { kind: "human_stated", ref: "t", author: "olivia" } }).memory;
		const script = steps;
		h.executor.script = async (run) => {
			const cite = /\[(M\d+)[^\]]*\][^\n]*分页封装/.exec(run.spec.prompt)?.[1] ?? "M1";
			const file = `src/${run.spec.taskId}.ts`;
			run.write(file, "export const over = (n: number) => n > 1;");
			return run.complete({ cited: [{ cite, step: "分页" }], changeGroups: [{ intent: "先写失败用例", summary: "复现", files: [file] }, { intent: "再改查询条件", summary: "下推", files: [file] }] });
		};
		await done(h, 6);
		h.executor.script = script;
		const cited = h.app.memory.manifest(olivia, h.task(h.app.store.list(olivia, { project: "web" })[0]!.id).manifests[0]!).items.find((i) => i.memoryId === m.id);
		assert.equal(cited?.usage?.cited, true, "前提：历史任务引用过它");
		const { skills, policies } = h.app.learning;
		const { id } = only(h);
		skills.revise(olivia, id, `修复查询接口的做法：${"先写失败用例，再改查询条件，然后跑分页封装的测试；".repeat(19)}`);
		// 预算刚好装得下原来那条，再放技能就得挤掉它
		policies.activate(olivia, "web", { tokenBudget: 500, fullFormMaxTokens: 8000, weights: { recency: 0, structure: 0 } }, "收紧");
		const e = skills.evaluate(olivia, id);
		if (e.displacedCited > 0) {
			assert.equal(e.verdict, "regressed");
			assert.throws(() => skills.publish(olivia, id), code("invalid_transition"));
		} else assert.fail(`没有造出挤占：${JSON.stringify(e)}`);
	});
});

test("技能的条目只走技能页：记忆页上标过期、恢复、确认、否决、直接写、照抄正文都不行，在用的照旧", async () => {
	await withApp(async (h) => {
		await done(h, 5);
		const { skills } = h.app.learning;
		const { id } = only(h);
		skills.evaluate(olivia, id);
		const before = only(h).versions[0]!;
		const page = (err: unknown) => err instanceof TnaError && /技能页/.test(err.message);
		const write = (content: string, tags?: string[], subject?: string) => h.app.writeMemory(olivia, { namespace: "procedural:web", layer: "procedural", content, source: { kind: "human_stated", ref: "t", author: "olivia" }, ...(tags ? { tags } : {}), ...(subject ? { subject } : {}) });
		const barred = (memoryId: string) => {
			for (const act of [() => h.app.confirmMemory(olivia, memoryId), () => h.app.rejectMemory(olivia, memoryId), () => h.app.staleMemory(olivia, memoryId), () => h.app.restoreMemory(olivia, memoryId)]) assert.throws(act, page);
		};
		barred(before.memoryId);
		assert.throws(() => h.app.correctMemory(olivia, before.memoryId, "候选也不能在这里改"), page);
		assert.throws(() => write(before.content!), page, "照抄候选的正文");
		assert.throws(() => write("另一种做法", ["技能"]), page);
		assert.throws(() => write("另一种做法", [], "skill:x"), page);
		assert.deepEqual([only(h).versions.length, only(h).versions[0]!.state], [1, "candidate"]);
		const { skill } = skills.publish(olivia, id);
		barred(skill.versions[0]!.memoryId);
		assert.throws(() => h.app.staleMemory(alice, skill.versions[0]!.memoryId), page);
		assert.equal(only(h).status, "published");
		skills.retire(olivia, id);
		barred(skill.versions[0]!.memoryId);
		// 负责人手写的做法不是从任务提炼的，照旧直接生效
		assert.equal(write("改接口前先看一遍调用方").memory.status, "active");
	});
});

test("和技能说法矛盾：让技能退下、改它的适用范围都要去技能页；选技能、说两条都对照常", async () => {
	await withApp(async (h) => {
		await done(h, 5);
		const { skills } = h.app.learning;
		const { id } = only(h);
		skills.revise(olivia, id, "接口的超时时间是 3 秒");
		skills.evaluate(olivia, id);
		const memoryId = skills.publish(olivia, id).skill.versions.at(-1)!.memoryId;
		h.app.writeMemory(olivia, { namespace: "procedural:web", layer: "procedural", content: "接口的超时时间是 30 秒", source: { kind: "human_stated", ref: "t", author: "olivia" } });
		await h.idle();
		const s = h.app.memory.supersessions(olivia).find((x) => [x.winner, x.loser].includes(memoryId))!;
		assert.throws(() => h.app.learning.resolveSupersession(olivia, s.id, "new"), /技能页停用或改写/);
		assert.equal(only(h).status, "published");
		h.app.learning.resolveSupersession(olivia, s.id, "both");
		assert.equal(only(h).status, "published");
	});
});

test("负责人删掉自己的全部记忆，他改写并发布的那一版也没了：技能显示成停用，不再说已发布", async () => {
	await withApp(async (h) => {
		await done(h, 5);
		const { skills } = h.app.learning;
		const { id } = only(h);
		skills.revise(olivia, id, "修复接口：先写失败用例，再改条件，最后跑全量回归");
		skills.evaluate(olivia, id);
		const live = skills.publish(olivia, id).skill.versions.at(-1)!;
		assert.deepEqual([only(h).status, live.state, h.app.memory.get(olivia, live.memoryId).status], ["published", "published", "active"]);
		h.app.eraseMyMemories(olivia, "olivia");
		assert.throws(() => h.app.memory.get(olivia, live.memoryId), code("not_found"));
		assert.equal(only(h).status, "retired");
		assert.equal(only(h).versions.at(-1)!.content, undefined);
	});
});

test("改写成新版、回滚到旧版、停用；历史不改写", async () => {
	await withApp(async (h) => {
		await done(h, 5);
		const { skills } = h.app.learning;
		const { id } = only(h);
		const original = only(h).versions[0]!.content;
		skills.evaluate(olivia, id);
		skills.publish(olivia, id);
		skills.revise(olivia, id, "修复接口：先写失败用例，再改条件，最后跑全量回归");
		assert.throws(() => skills.publish(olivia, id), code("invalid_transition"), "新版本要重新评测");
		skills.evaluate(olivia, id);
		skills.publish(olivia, id);
		assert.deepEqual(only(h).versions.map((v) => v.state), ["replaced", "published"]);
		const back = skills.rollback(olivia, id).skill;
		assert.deepEqual(back.versions.map((v) => [v.version, v.state, v.restoredFrom]), [[1, "replaced", undefined], [2, "replaced", undefined], [3, "published", 1]]);
		assert.equal(back.versions[2]!.content, original);
		const live = h.app.memory.list(olivia, { namespace: "procedural:web", status: "active" });
		assert.deepEqual(live.map((e) => e.id), [back.versions[2]!.memoryId], "同时只有一版生效");

		// 在任务里当场纠正：只成了新的候选，检查过再发布之前旧版照旧
		assert.throws(() => h.app.correctMemory(alice, live[0]!.id, "别人不能改"), code("forbidden"));
		const fixed = h.app.correctMemory(olivia, live[0]!.id, "修复接口：先复现再动手");
		assert.deepEqual([fixed.memory.status, fixed.rerun, only(h).versions.at(-1)!.content, only(h).versions.at(-1)!.state], ["proposed", false, "修复接口：先复现再动手", "candidate"]);
		assert.deepEqual(h.app.memory.list(olivia, { namespace: "procedural:web", status: "active" }).map((e) => e.id), [live[0]!.id]);
		assert.throws(() => skills.retire(alice, id), code("forbidden"));
		skills.retire(olivia, id);
		assert.equal(only(h).status, "retired");
		assert.equal(h.app.memory.list(olivia, { namespace: "procedural:web", status: "active" }).length, 0);
	});
});
