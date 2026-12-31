/** 契约模板（PRD T-10）：配置、人存、系统提议三种来源，起草时套用并标出来源 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import type { ProjectConfig } from "../src/tna/orchestrator/commands.ts";
import { draftContract } from "../src/tna/orchestrator/drafter.ts";
import type { TemplateBody } from "../src/tna/orchestrator/templates.ts";
import type { Task } from "../src/tna/types.ts";
import { alice, as, type Harness, harness, tenants } from "./fixtures/tna-fakes.ts";

const olivia = as("olivia");
const code = (c: string) => (err: unknown) => err instanceof TnaError && err.code === c;
const body = (over: Partial<TemplateBody> = {}): TemplateBody => ({
	name: "修 bug", criteria: [{ text: "单测通过", check: "machine", checkId: "test" }, { text: "补上能重现问题的测试", check: "human" }], constraints: ["不改动对外接口"], subtasks: [], ...over,
});

async function withApp(run: (h: Harness) => Promise<void>, projects?: (p: ProjectConfig[]) => ProjectConfig[]) {
	const h = harness({
		...(projects ? { tenants: tenants.map((t) => ({ ...t, projects: projects(t.projects) })) } : {}),
		// 接真起草器（没有模型）：模板怎么落到草案里由它决定
		draft: (r) => draftContract({
			goal: r.goal, ...(r.background ? { background: r.background } : {}), project: r.project, taskType: r.taskType, kind: r.kind, memoryDefaults: r.memoryDefaults, ...(r.template ? { template: r.template } : {}),
		} as Parameters<typeof draftContract>[0]),
	});
	try {
		await h.app.start();
		await run(h);
	} finally {
		await h.close();
	}
}
const draftOf = (h: Harness, id: string): Task["draft"] & object => h.task(id).draft!;
const texts = (h: Harness, id: string) => draftOf(h, id).contract.criteria.map((c) => c.text);

test("负责人存的模板下次起草自动套用，标出来源；命令来自项目检查", async () => {
	await withApp(async (h) => {
		const { templates } = h.app.learning;
		const saved = templates.save(olivia, "web", "bug-fix", body({ budget: { timeMin: 30, costUsd: 2, interrupts: 1 }, autonomy: "L2" }));
		assert.deepEqual([saved.source, saved.status, saved.version], ["human", "active", 1]);
		const id = await h.delegate();
		const draft = draftOf(h, id);
		assert.ok(texts(h, id).includes("补上能重现问题的测试"));
		assert.equal(draft.contract.criteria.find((c) => c.text === "单测通过")!.command, "npm test");
		assert.ok(draft.contract.constraints.includes("不改动对外接口"));
		assert.deepEqual([draft.contract.budget.timeMin, draft.contract.autonomy], [30, "L2"]);
		assert.deepEqual([draft.origin.templateId, draft.origin.templateName], ["web/bug-fix@1", "修 bug"]);

		const item = h.app.inbox(alice).items.find((i) => i.id === `contract:${id}`)!;
		assert.equal(item.quickConfirm!.expectedVersion, h.task(id).version);
		assert.deepEqual(item.quickConfirm!.criteria, texts(h, id), "就地确认前看得到要确认什么");
		h.app.confirmContract(alice, id, { expectedVersion: item.quickConfirm!.expectedVersion });
		assert.deepEqual(templates.list(olivia, "web").templates[0]!.usage, { drafted: 1, confirmedAsIs: 1 });
	});
});

test("命令只能引用项目检查；越权、越限与不成形的模板存不进去", async () => {
	await withApp(async (h) => {
		const { templates } = h.app.learning;
		const save = (over: Partial<TemplateBody>, who = olivia, project = "web") => () => templates.save(who, project, "bug-fix", body(over));
		assert.throws(save({ criteria: [{ text: "部署", check: "machine", checkId: "deploy" }] }), code("invalid_input"));
		assert.throws(save({ criteria: [] }), code("invalid_input"));
		assert.throws(save({ subtasks: [{ key: "a", goal: "{goal}", repo: "site", criteria: [0], dependsOn: [] }] }), code("invalid_input"));
		assert.throws(save({}, alice), code("forbidden"));
		assert.throws(save({}, as("mallory")), code("not_found"));
		assert.throws(() => templates.save(olivia, "web", "没有的类型", body()), code("invalid_input"));
		assert.deepEqual(templates.list(alice, "web").templates, []);
	});
});

test("配置里的模板：能停用不能删；改过之后以人的为准，删掉就回到配置；检查没了改由人判断", async () => {
	const configured = { ...body({ name: "配置模板" }), taskType: "bug-fix" };
	await withApp(async (h) => {
		const { templates } = h.app.learning;
		assert.equal(templates.list(alice, "web").templates[0]!.source, "config");
		assert.throws(() => templates.remove(olivia, "web", "bug-fix"), code("invalid_transition"));
		templates.setStatus(olivia, "web", "bug-fix", false);
		assert.equal(draftOf(h, await h.delegate("停用之后")).origin.templateId, undefined);
		templates.save(olivia, "web", "bug-fix", body({ name: "人改过的" }));
		assert.equal(draftOf(h, await h.delegate("改过之后")).origin.templateName, "人改过的");
		assert.deepEqual(templates.remove(olivia, "web", "bug-fix"), { restored: true });
		assert.equal(draftOf(h, await h.delegate("回到配置")).origin.templateName, "配置模板");
	}, (ps) => ps.map((p) => (p.id === "web" ? { ...p, templates: [configured] } : p)));

	await withApp(async (h) => {
		const id = await h.delegate();
		const c = draftOf(h, id).contract.criteria.find((x) => x.text === "单测通过")!;
		assert.deepEqual([c.check, c.command], ["human", undefined]);
	}, (ps) => ps.map((p) => (p.id === "web" ? { ...p, repos: p.repos.map((r) => ({ ...r, checks: [] })), templates: [configured] } : p)));
});

test("跨仓库的骨架：起草出带依赖的子任务", async () => {
	await withApp(async (h) => {
		h.app.learning.templates.save(olivia, "multi", "bug-fix", body({
			criteria: [{ text: "a 单测", check: "machine", checkId: "test", repo: "a" }, { text: "b 单测", check: "machine", checkId: "test", repo: "b" }],
			subtasks: [{ key: "api", goal: "{goal}：接口", repo: "a", criteria: [0], dependsOn: [] }, { key: "page", goal: "{goal}：页面", repo: "b", criteria: [1], dependsOn: ["api"] }],
		}));
		const id = await h.delegate("修复导出", { project: "multi", kind: "requirement" });
		const { subtasks } = draftOf(h, id);
		assert.deepEqual(subtasks.map((s) => [s.goal, s.repo, s.dependsOn.length]), [["修复导出：接口", "a", 0], ["修复导出：页面", "b", 1]]);
	});
});

test("存为模板：负责人直接生效，别人的变成提议；提议可以改了再收", async () => {
	await withApp(async (h) => {
		const { learning } = h.app;
		const id = await h.run("修复登录超时", {}, { criteria: [{ text: "登录在 2 秒内完成", check: "human" }] });
		const out = learning.templates.saveFromTask(alice, id, "登录类");
		assert.equal(out.template, undefined);
		const notice = h.app.inbox(olivia).items.find((i) => i.id === `template:${out.proposal!.id}`)!;
		assert.equal(notice.taskId, id);
		assert.equal(h.app.inbox(alice).items.some((i) => i.id.startsWith("template:")), false);
		assert.throws(() => learning.templates.resolveProposal(alice, out.proposal!.id, true), code("forbidden"));
		assert.throws(() => learning.templates.resolveProposal(as("mallory"), out.proposal!.id, true), code("not_found"));
		const view = learning.templates.resolveProposal(olivia, out.proposal!.id, true, { ...out.proposal!.body, constraints: ["不改动会话时长"] })!;
		assert.deepEqual([view.name, view.constraints], ["登录类", ["不改动会话时长"]]);
		assert.throws(() => learning.templates.resolveProposal(olivia, out.proposal!.id, true), code("conflict"));

		const mine = await h.run("修复退出", { actor: "olivia" });
		assert.ok(learning.templates.saveFromTask(olivia, mine).template);
		const draft = await h.delegate("没确认的");
		assert.throws(() => learning.templates.saveFromTask(alice, draft), code("invalid_transition"));
	});
});

test("连续三份契约相似时系统提议；驳回之后要重新攒，停用过的不再提", async () => {
	await withApp(async (h) => {
		const { templates } = h.app.learning;
		const same = { criteria: [{ text: "补上能重现问题的测试", check: "human" }], constraints: ["不改动对外接口"] };
		await h.run("修复一", {}, same);
		await h.run("修复二", {}, same);
		assert.equal(templates.openProposals("t1", "web").length, 0);
		await h.run("修复三", {}, same);
		const [p] = templates.openProposals("t1", "web");
		assert.equal(p!.evidenceTaskIds.length, 3);
		assert.deepEqual(p!.body.criteria.map((c) => c.text), ["补上能重现问题的测试"]);
		assert.match(h.app.inbox(olivia).items.find((i) => i.id === `template:${p!.id}`)!.ask, /建议存成模板/);
		h.clock.at += 1000;
		templates.resolveProposal(olivia, p!.id, false);
		h.clock.at += 1000;
		await h.run("修复四", {}, same);
		assert.equal(templates.openProposals("t1", "web").length, 0);
		await h.run("修复五", {}, same);
		await h.run("修复六", {}, same);
		const [again] = templates.openProposals("t1", "web");
		assert.equal(templates.resolveProposal(olivia, again!.id, true)!.source, "system");
		templates.setStatus(olivia, "web", "bug-fix", false);
		for (const n of ["七", "八", "九"]) await h.run(`修复${n}`, {}, same);
		assert.equal(templates.openProposals("t1", "web").length, 0);
	});
});

test("契约差别大就不提议", async () => {
	await withApp(async (h) => {
		for (const n of ["导出能打开", "列表按时间排序", "头像支持裁剪"]) await h.run(n, {}, { criteria: [{ text: n, check: "human" }] });
		assert.equal(h.app.learning.templates.openProposals("t1", "web").length, 0);
	});
});

test("系统补的标准存成模板还是系统补的：高风险的事套了模板也不能直接开工", async () => {
	await withApp(async (h) => {
		const { templates } = h.app.learning;
		const id = await h.run("改首页文案");
		const { template } = templates.saveFromTask(olivia, id);
		assert.deepEqual(template!.criteria.map((c) => [c.text, c.filler]), [["单测通过", true]]);
		const risky = await h.delegate("清空生产环境的用户表");
		assert.equal(draftOf(h, risky).origin.kind, "template");
		assert.deepEqual(draftOf(h, risky).contract.criteria.map((c) => c.filler), [true, true]);
		assert.throws(() => h.confirm(risky), /还缺一条能判断做没做对的验收标准/);
		// 停用再启用、改了别的再存，标记都还在
		templates.setStatus(olivia, "web", "bug-fix", false);
		templates.setStatus(olivia, "web", "bug-fix", true);
		assert.equal(templates.list(olivia, "web").templates.find((t) => t.taskType === "bug-fix")!.criteria[0]!.filler, true);
		// 早先存下、没有标记的：只说检查通过，照样认得
		templates.save(olivia, "web", "bug-fix", body({ criteria: [{ text: "单测通过。", check: "machine", checkId: "test" }] }));
		const old = await h.delegate("清空生产环境的订单表");
		assert.throws(() => h.confirm(old), /还缺一条/);
		// 模板里真写了一条的，人看过就能确认
		templates.save(olivia, "web", "bug-fix", body());
		const written = await h.delegate("清空生产环境的日志表");
		h.confirm(written);
		assert.equal(h.task(written).contractConfirmed, true);
	});
});

test("系统从三份相似契约提议的模板：有一份里是系统补的，就还是系统补的", async () => {
	await withApp(async (h) => {
		const { templates } = h.app.learning;
		for (const goal of ["改首页文案", "改关于页文案", "改帮助页文案"]) {
			const id = await h.delegate(goal);
			const own = goal === "改首页文案" ? [] : draftOf(h, id).contract.criteria.filter((c) => c.check === "machine");
			h.confirm(id, { constraints: ["不改动对外接口"], criteria: [...(own.length ? own : [{ text: "单测要全绿", check: "machine", checkId: "test" }]), { text: "三处文案一致", check: "human" }] });
			await h.idle();
		}
		const [p] = templates.openProposals("t1", "web");
		assert.deepEqual(p!.body.criteria.map((c) => [c.checkId ?? "human", c.filler]), [["test", true], ["human", undefined]]);
	});
});

test("网页改存模板：系统补的那几条没改字就留着标记，改过就去掉", async () => {
	const { templateRequest } = (await import(new URL("../web/tna/views/kb-templates.js", import.meta.url).href)) as { templateRequest(form: object): { body: TemplateBody } };
	const check = JSON.stringify(["", "test"]);
	const form = (text: string) => ({ name: "x", criteria: [{ key: "0", text, check, padded: "单测通过" }], constraints: "", timeMin: "", costUsd: "", interrupts: "", autonomy: "", subtasks: [], autoSources: "", autoLimit: "" });
	assert.deepEqual([" 单测通过", "单测通过，且覆盖旧订单"].map((t) => templateRequest(form(t)).body.criteria[0]!.filler), [true, undefined]);
});
