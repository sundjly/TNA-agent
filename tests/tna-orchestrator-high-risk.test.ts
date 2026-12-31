import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { draftContract, type ProjectInfo } from "../src/tna/orchestrator/drafter.ts";
import { goalCriterion, isFiller, isHighRiskGoal, missingCriterion } from "../src/tna/task/high-risk.ts";
import type { ContractDraft, Criterion, Scope } from "../src/tna/types.ts";
import { as, harness, type Harness } from "./fixtures/tna-fakes.ts";

const GOAL = "删除过期的用户数据";
const own = (text: string, over: Partial<Criterion> = {}): Criterion => ({ id: "c1", text, check: "human", status: "pending", evidenceRefs: [], ...over });
const scope = (effects: Scope["effects"]): Scope => ({ resources: [], memoryNamespaces: [], effects, credentialTtlMin: 10 });

/** 起草出来只有系统补的标准，和没有模型时一样 */
function onlyFiller(h: Harness): void {
	const inner = h.draft;
	h.draft = async (request): Promise<ContractDraft> => {
		const draft = await inner(request);
		draft.contract.criteria = [
			own("单测通过", { check: "machine", command: "npm test", repo: "site", filler: true }),
			own(goalCriterion(request.goal), { id: "c2", filler: true }),
		];
		return draft;
	};
}

describe("高风险任务只有系统补的标准时不能开工", () => {
	test("看目标、背景和不可逆副作用；人或模型写的有一条就行；没带标记的旧草案靠措辞认", () => {
		const filler = [own(goalCriterion(GOAL), { filler: true }), own("单测通过", { check: "machine", command: "npm test", filler: true })];
		assert.match(missingCriterion({ goal: GOAL }, filler)!, /只有系统补的（结果符合目标：删除过期的用户数据；单测通过）.*写明看到什么结果才算对.*--add/);
		assert.ok(missingCriterion({ goal: "整理一下", background: "顺便把生产环境的旧表清空" }, filler));
		assert.ok(missingCriterion({ goal: "整理一下" }, filler, scope(["data_delete"])));
		assert.equal(missingCriterion({ goal: "整理一下" }, filler, scope(["repo_write"])), undefined);
		assert.equal(missingCriterion({ goal: GOAL }, [...filler, own("只剩最近 90 天的数据")]), undefined);
		assert.ok(missingCriterion({ goal: GOAL }, [own(goalCriterion(GOAL))]), "旧草案没有标记");
		assert.equal(isFiller(own("结果符合目标：过期数据没了，近 90 天的一条不少"), GOAL), false, "人改过的就是人写的");
	});

	test("看不见的字、标点、全半角都不算写了一条；说的就是目标本身也不算", () => {
		const blocked = ["\u200b\u2060", GOAL, `${GOAL}。`, `结果符合目标 ：${GOAL}！`, "结果符合目标", "结果符合目标。", `删\u200b除过期的 用户数据`, "删除过期的用户数据…"];
		for (const said of blocked) assert.ok(missingCriterion({ goal: GOAL }, [own(said)]), JSON.stringify(said));
		assert.equal(missingCriterion({ goal: GOAL }, [own("结果符合目标，并且近 90 天的一条不少")]), undefined);
		assert.ok(missingCriterion({ goal: "Remove ALL users" }, [own("remove all users.")]));
	});

	test("确认时判据只有不可见字符：拒收；机器检查只改个标点，仍是系统补的", async () => {
		const h = harness();
		await h.app.start();
		try {
			onlyFiller(h);
			const id = await h.delegate(GOAL);
			const [machine, human] = h.task(id).draft!.contract.criteria;
			assert.throws(() => h.confirm(id, { criteria: [machine!, { text: "\u200b\u2060", check: "human" }] }), /判据为空或过长/);
			assert.throws(() => h.confirm(id, { criteria: [{ ...machine!, text: "单测通过。" }, human!] }), /还缺一条/);
		} finally {
			await h.close();
		}
	});

	test("目标里直接写了危险命令：任务层的词表不认得，起草时记下，确认照样拦", async () => {
		const goal = "执行 `aws s3 rb s3://old-assets --force`";
		assert.equal(isHighRiskGoal(goal), false);
		const drafted = await draftContract({ goal, project: { id: "web", name: "官网", owner: "o", aliases: [], taskTypes: ["x"], repos: [{ id: "site", name: "站点", checks: [{ id: "test", label: "单测", command: "npm test" }] }], defaults: { budget: { timeMin: 1, costUsd: 1, interrupts: 1 }, autonomy: "L3", maxAutonomy: "L3" } }, taskType: "x", kind: "task", memoryDefaults: [] });
		assert.deepEqual([drafted.risky, drafted.contract.autonomy], [true, "L2"]);
		const h = harness();
		await h.app.start();
		try {
			h.draft = async () => drafted;
			const id = await h.delegate(goal);
			assert.throws(() => h.confirm(id), /还缺一条/);
		} finally {
			await h.close();
		}
	});

	test("高风险的事，模型只写了一句「单测通过」不算；另写了结果的才算", async () => {
		const project: ProjectInfo = { id: "web", name: "官网", owner: "o", aliases: [], taskTypes: ["x"], repos: [{ id: "site", name: "站点", checks: [{ id: "test", label: "单测", command: "npm test" }] }], defaults: { budget: { timeMin: 1, costUsd: 1, interrupts: 1 }, autonomy: "L3", maxAutonomy: "L3" } };
		const said = (...criteria: object[]) => draftContract({ goal: GOAL, project, taskType: "x", kind: "task", memoryDefaults: [], model: { id: "m", complete: async () => ({ text: JSON.stringify({ criteria, openQuestions: [] }), usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 } }) } });
		const bare = { id: "c1", text: "单测通过", check: "machine", checkId: "test" };
		assert.ok((await said(bare)).openQuestions.some((q) => q.includes("还缺一条")));
		const more = await said(bare, { id: "c2", text: "近 90 天的一条不少", check: "human" });
		assert.deepEqual([more.openQuestions.some((q) => q.includes("还缺一条")), more.contract.criteria[0]!.filler], [false, undefined]);
	});

	test("确认被拦下，状态不变；补一条就能开工；改了字的也算人写的", async () => {
		const h = harness();
		await h.app.start();
		try {
			onlyFiller(h);
			const id = await h.delegate(GOAL);
			const draft = h.task(id).draft!.contract;
			assert.throws(() => h.confirm(id), /还缺一条能判断做没做对的验收标准/);
			// 原样送回来，或只加一份空话，不算补过
			assert.throws(() => h.confirm(id, { criteria: draft.criteria }), /还缺一条/);
			assert.throws(() => h.confirm(id, { criteria: draft.criteria.map((c) => (c.check === "human" ? { ...c, text: "The result meets the goal: " + GOAL } : c)) }), /还缺一条/);
			assert.equal(h.task(id).state, "clarifying");
			assert.equal(h.types(id).includes("contract.confirmed"), false);
			h.confirm(id, { criteria: draft.criteria.map((c) => (c.check === "human" ? { ...c, text: "只剩最近 90 天的数据" } : c)) });
			assert.equal(h.task(id).contract!.criteria.find((c) => c.check === "human")!.filler, undefined);
			await h.idle();
			assert.deepEqual(h.app.store.rebuild("t1").mismatched, []);
		} finally {
			await h.close();
		}
	});

	test("普通任务照旧：只有系统补的标准也能开工", async () => {
		const h = harness();
		await h.app.start();
		try {
			onlyFiller(h);
			assert.equal(h.task(await h.run("改首页的文案")).state, "in_review");
		} finally {
			await h.close();
		}
	});

	test("套了模板的待确认条目：缺标准时不给就地确认", async () => {
		const h = harness();
		await h.app.start();
		try {
			const inner = h.draft;
			let filler = true;
			h.draft = async (request) => {
				const draft = await inner(request);
				draft.origin = { ...draft.origin, templateId: "web/bug-fix@1" };
				draft.contract.criteria = [own(goalCriterion(request.goal), filler ? { filler: true } : {}), ...(filler ? [] : [own("只剩最近 90 天的数据", { id: "c2" })])];
				return draft;
			};
			const quick = (id: string) => h.app.inbox(as("alice")).items.find((x) => x.taskId === id)!.quickConfirm;
			assert.equal(quick(await h.delegate(GOAL)), undefined);
			filler = false;
			assert.ok(quick(await h.delegate("删除半年前的日志")));
		} finally {
			await h.close();
		}
	});

	test("拆出来的一步自己高风险：带上需求里写明结果的那条；需求也没有就整个拦下", async () => {
		const h = harness();
		await h.app.start();
		try {
			onlyFiller(h);
			const plan = (key: string, goal: string, criteriaIds: string[], dependsOn: string[] = []) => ({ key, goal, repo: "site", criteriaIds, dependsOn });
			const id = await h.delegate("整理用户模块");
			const draft = h.task(id).draft!.contract;
			assert.throws(() => h.confirm(id, { subtasks: [plan("s1", "删除旧表", ["c1"]), plan("s2", "改文案", ["c2"], ["s1"])] }), /还缺一条/);
			assert.equal(h.task(id).state, "clarifying");
			h.confirm(id, { criteria: [...draft.criteria, { text: "旧表没了，新表行数不变", check: "human" }], subtasks: [plan("s1", "删除旧表", ["c1"]), plan("s2", "改文案", ["c2"], ["s1"])] });
			const child = h.task(h.task(id).relations.children[0]!);
			assert.ok(child.contract!.criteria.some((c) => c.text === "旧表没了，新表行数不变"));
		} finally {
			await h.close();
		}
	});
});
