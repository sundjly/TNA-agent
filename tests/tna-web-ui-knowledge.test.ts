/** 浏览器端到端：真实 Chromium 对着真的编排器与接口（只有执行器、验证器是替身），走完项目知识、记忆治理与校准。零控制台错误、零 CSP 违规。 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createTnaServer } from "../src/tna/api/server.ts";
import { PLANT_CASES } from "../src/tna/review/plant-cases.ts";
import type { RoutingPolicy } from "../src/tna/types.ts";
import { alice, as, type Harness, harness, type Script, tenants } from "./fixtures/tna-fakes.ts";

let chromium: any;
try {
	chromium = createRequire(import.meta.url)("playwright").chromium;
} catch {
	chromium = undefined;
}
const olivia = as("olivia");
const root = as("root");
const DAY = 86_400_000;
/** 设了这个目录就顺手截图，供人自查 */
const SHOTS = process.env.TNA_SHOTS;

const twoSteps: Script = async (run) => {
	const file = `src/list/${run.spec.taskId}.ts`;
	run.write(file, "export const over = (n: number) => n > 1;");
	return run.complete({ changeGroups: [{ intent: "先写失败用例", summary: "用真实请求复现", files: [file] }, { intent: "再改查询条件", summary: "条件下推到查询里", files: [file] }] });
};
const agentsMd = "# 约定\n\n- 提交前必须先运行类型检查\n- 数据库迁移只追加、不修改旧文件\n- 接口的错误码一律取自统一枚举\n";

describe("TNA 界面：项目知识、记忆治理与校准", { skip: chromium ? false : "没有可用的 Playwright" }, () => {
	let browser: any;
	let h: Harness;
	let server: ReturnType<typeof createTnaServer>;
	const contexts = new Set<any>();

	before(async () => {
		browser = await chromium.launch();
		h = harness({ readRepo: async () => ({ rev: "c".repeat(40), files: [{ path: "AGENTS.md", text: agentsMd }], skipped: [{ path: "docs/big.md", reason: "文件太大" }] }) });
		h.clock.at = Date.now();
		// 技能只从低风险任务里蒸馏：改动要有检查盯着
		h.executor.proven();
		h.executor.script = twoSteps;
		await h.app.start();
		server = createTnaServer({ app: h.app, db: h.db, auth: { mode: "demo", token: "tok", tenantId: "t1" }, tenants, webRoot: join(import.meta.dirname, "../web/tna") });
		await server.listen();
	});
	after(async () => {
		for (const c of contexts) await c.close();
		await browser?.close();
		await server?.close();
		await h?.close();
	});

	async function open(actor: string, hash: string, { mobile = false, locale = "zh-CN", allow = [] as number[] } = {}) {
		const context = await browser.newContext({ viewport: mobile ? { width: 360, height: 780 } : { width: 1280, height: 900 }, isMobile: mobile, hasTouch: mobile, locale });
		contexts.add(context);
		context.setDefaultTimeout(5000);
		const problems: string[] = [];
		let signedIn = false;
		await context.exposeBinding("__violation", (_: unknown, v: string) => problems.push(`CSP ${v}`));
		await context.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => (window as any).__violation(`${e.violatedDirective} ${e.blockedURI}`)));
		const page = await context.newPage();
		page.on("pageerror", (e: Error) => problems.push(e.stack ?? e.message));
		page.on("console", (m: any) => {
			if (m.type() !== "error" && m.type() !== "warning") return;
			const status = Number(/status of (\d{3})/.exec(m.text())?.[1]);
			if ((!signedIn && status === 401) || allow.includes(status)) return;
			problems.push(m.text());
		});
		await page.goto(`http://127.0.0.1:${server.port}/${hash}`);
		await page.fill("#token", "tok");
		await page.fill("#actor", actor);
		await page.click("#login-form button");
		await page.locator("#view[data-view] > :not(p.empty)").first().waitFor();
		signedIn = true;
		return {
			page,
			view: page.locator("#view"),
			click: (name: string | RegExp, within = page.locator("#view")) => within.getByRole("button", { name, exact: typeof name === "string" }).first().click(),
			flash: (text: RegExp) => page.locator("#flash.show").filter({ hasText: text }).waitFor(),
			async go(to: string) {
				await page.evaluate((x: string) => (location.hash = x), to);
				await page.locator(`#view[data-view="${to.split("/")[1]}"] > :not(p.empty)`).first().waitFor();
			},
			async shot(name: string) {
				assert.ok((await overflow(page)) <= 0, `${name} 横向滚动`);
				if (!SHOTS) return;
				mkdirSync(SHOTS, { recursive: true });
				await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
			},
			async close() {
				assert.deepEqual(problems, []);
				contexts.delete(context);
				await context.close();
			},
		};
	}
	/** 手机上内容过宽时 innerWidth 会跟着变大，要和真正的视口宽比 */
	const overflow = (page: any) => page.evaluate((w: number) => document.documentElement.scrollWidth - w, page.viewportSize().width);
	const smallTargets = (page: any) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("#view button:not(.link), #view input, #view select, #view textarea, #view label.check")]
		.filter((el) => el.offsetParent !== null && !["checkbox", "radio", "file"].includes((el as HTMLInputElement).type))
		.map((el) => ({ text: (el.textContent || el.getAttribute("aria-label") || el.tagName).slice(0, 20), box: el.getBoundingClientRect() }))
		.filter((x) => x.box.height < 43.5 || x.box.width < 43.5).map((x) => `${x.text} ${Math.round(x.box.width)}x${Math.round(x.box.height)}`));
	const accepted = async (goal: string) => {
		h.clock.at += 60_000;
		const id = await h.run(goal);
		h.accept(id);
		await h.idle();
		return id;
	};

	test("导入：扫仓库 → 改一条措辞、确认两条、弃一条；上传历史需求；非负责人看不到", async () => {
		const s = await open("olivia", "#/knowledge/import/web");
		await s.click("扫描仓库");
		await s.flash(/读出 3 条初稿/);
		const items = s.view.locator(".batchlist .batch-item");
		await items.nth(2).waitFor();
		assert.equal(await items.count(), 3);
		await s.view.getByText("1 处没有读进来").click();
		await s.view.getByText("文件太大").waitFor();
		const row = items.filter({ hasText: "类型检查" });
		await s.click("改措辞", row);
		await row.locator("textarea").fill("提交前先运行类型检查与单元测试");
		await s.click("改好了", row);
		await s.shot("import-pending");
		await row.getByRole("checkbox").check();
		await items.filter({ hasText: "迁移" }).getByRole("checkbox").check();
		await s.click("确认（2）");
		await s.flash(/处理了 2 条/);
		await items.nth(1).waitFor({ state: "detached" });
		await items.first().getByRole("checkbox").check();
		await s.click("弃掉（1）");
		await s.view.getByText("初稿都处理完了。").waitFor();
		assert.deepEqual(h.app.memory.list(olivia, { namespace: "project:web", status: "active" }).map((m) => m.content).sort(), ["提交前先运行类型检查与单元测试", "约定：数据库迁移只追加、不修改旧文件"].sort());

		const rows = Array.from({ length: 4 }, (_, i) => `需求 ${i},说明,操作写入审计日志`).join("\n");
		await s.view.locator('input[type="file"]').nth(1).setInputFiles({ name: "历史.csv", mimeType: "text/csv", buffer: Buffer.from(`标题,描述,验收标准\n${rows}\n`) });
		await s.view.getByText("操作写入审计日志").first().waitFor();
		await s.shot("import-history");
		await s.click("扫描仓库");
		await s.flash(/没有新内容/);
		await s.close();

		const other = await open("alice", "#/knowledge/import/web");
		await other.view.getByText("这一页只有项目负责人能看。").waitFor();
		await other.close();
	});

	test("模板：做过的契约存成模板 → 新任务一键确认 → 负责人改、停用", async () => {
		const id = await accepted("修复导出乱码");
		const s = await open("olivia", `#/task/${id}`);
		await s.click("存为模板");
		await s.view.locator(".facts-col .panel input").fill("修 bug 常用");
		await s.shot("task-save-template");
		await s.click("存下");
		await s.flash(/已存成模板/);

		const next = await h.delegate("修复分页");
		const draft = h.task(next).draft!;
		assert.equal(draft.origin.templateId, undefined, "替身起草器不写来源，下面换成写来源的");
		const plain = h.draft;
		h.draft = async (r) => ({ ...(await plain(r)), origin: { kind: "template", templateId: r.template!.id!, templateName: r.template!.name! } });
		const quick = await h.delegate("修复排序");
		h.draft = plain;
		const a = await open("alice", "#/inbox");
		const item = a.view.locator(`li[data-id="contract:${quick}"]`);
		await item.getByText("按模板「修 bug 常用」起草").waitFor();
		await a.click("看内容并确认", item);
		await a.shot("inbox-quick-confirm");
		await a.click("确认并开始", item);
		await a.flash(/契约已确认/);
		assert.equal(h.task(quick).contractConfirmed, true);
		await h.idle();
		await a.close();

		await s.go("#/knowledge/templates/web");
		const card = s.view.locator('[data-template="bug-fix"]');
		await s.click("修改", card);
		await s.click("再加一条标准", card);
		await card.locator(".criteria-edit li").nth(1).waitFor();
		await card.locator(".criteria-edit textarea").last().fill("补上能重现问题的测试");
		await card.getByLabel("约束（每行一条）").fill("不改动对外接口\n不新增依赖");
		await s.shot("template-editor");
		await s.click("保存模板", card);
		await s.flash(/已保存/);
		const saved = h.app.learning.templates.list(olivia, "web").templates[0]!;
		assert.deepEqual([saved.constraints, saved.criteria.at(-1)!.text, saved.version], [["不改动对外接口", "不新增依赖"], "补上能重现问题的测试", 2]);
		assert.ok(saved.criteria.some((c) => c.checkId === "test"), "编辑之后检查还在");
		await s.click("停用", card);
		await card.getByText("已停用").waitFor();
		await s.shot("templates");

		// 跨仓库的骨架
		await s.go("#/knowledge/templates/multi");
		await s.click("新建模板");
		const ed = s.view.locator(".template-editor");
		await ed.locator(".criteria-edit textarea").first().fill("两边都能用");
		await s.click("加一个子任务", ed);
		await s.click("加一个子任务", ed);
		for (const n of [0, 1]) await ed.locator("fieldset").nth(n).getByLabel("两边都能用").check();
		await ed.locator("fieldset").nth(1).getByLabel("子任务 1").check();
		await s.shot("template-subtasks");
		await s.click("保存模板", ed);
		await s.flash(/已保存/);
		assert.deepEqual(h.app.learning.templates.list(olivia, "multi").templates[0]!.subtasks.map((x) => [x.repo, x.dependsOn]), [["a", []], ["b", ["s1"]]]);
		await s.close();
	});

	test("技能：装载检查写明样本不够就不能发布，够了才能；改写、回滚", async () => {
		const s = await open("olivia", "#/knowledge/skills/web");
		const card = s.view.locator("[data-skill]").first();
		await s.click("做装载检查", card);
		await card.locator('[data-verdict="not_evaluated"]').waitFor();
		assert.equal(await card.getByRole("button", { name: "发布", exact: true }).isDisabled(), true);
		await card.getByText("只有装载检查通过的才能发布").waitFor();
		await s.shot("skill-evaluated");
		for (const n of [1, 2, 3, 4, 5, 6]) h.accept(await h.run(`修复接口 ${n}`));
		await h.idle();
		await s.click("重新检查", card);
		await card.locator('[data-verdict="pass"]').waitFor();
		await s.click("发布", card);
		await s.flash(/已发布|正在重跑/);
		await s.view.getByText("在用（1）").waitFor();
		await s.click("改写", card);
		await card.locator("textarea").fill("修复接口：先写失败用例，再改条件，最后跑全量回归");
		await s.click("存成新版本", card);
		await card.getByText("第 2 版").first().waitFor();
		await s.click("做装载检查", card);
		await card.locator('[data-verdict="pass"]').waitFor();
		await s.click("发布", card);
		await s.click("回到上一版", card);
		await card.getByText("全部版本（3）").click();
		await card.getByText("由第 1 版恢复").waitFor();
		await s.shot("skill-versions");
		await s.close();
	});

	test("装载策略：先比再换；改了参数要重比；能回滚", async () => {
		const s = await open("olivia", "#/knowledge/policy/web");
		await s.click("拿历史任务比一比");
		await s.flash(/参数没有变化/);
		await s.page.getByLabel("低于几分只列标题").fill("3");
		await s.click("拿历史任务比一比");
		await s.view.getByText(/回放了 \d+ 个历史任务/).waitFor();
		await s.view.getByText(/样本不够（\d+\/20），不给估计/).waitFor();
		await s.shot("policy-compare");
		await s.page.getByLabel("低于几分只列标题").fill(String(h.app.learning.policies.get(olivia, "web").policy.minScore));
		await s.page.getByLabel("一次最多装多少 token").fill("9000");
		await s.view.getByText("参数又改过了").waitFor();
		assert.equal(await s.view.getByRole("button", { name: "切换到新参数" }).count(), 0);
		await s.click("拿历史任务比一比");
		await s.click("切换到新参数");
		await s.flash(/写一句为什么/);
		await s.page.getByLabel("为什么").fill("漏装太多");
		await s.click("切换到新参数");
		await s.flash(/已切换/);
		const policy = (): RoutingPolicy => h.app.learning.policies.get(olivia, "web").policy;
		assert.equal(policy().tokenBudget, 9000);
		await s.page.getByLabel("为什么").fill("不合适");
		await s.click("回滚到切换之前");
		await s.flash(/已回滚/);
		assert.equal(h.app.learning.policies.get(olivia, "web").from, "default");
		await s.close();
		const admin = await open("root", "#/knowledge/policy");
		await admin.view.getByText(/系统缺省 · 版本/).waitFor();
		await admin.close();
	});

	test("审阅沉淀：评论记成约定；缺上下文的返工由负责人改措辞后确认", async () => {
		const id = await h.run("修复标题");
		h.app.comment(alice, id, { text: "这里的标题要用句子大小写" });
		const a = await open("alice", `#/review/${id}`);
		await a.click("记成约定");
		await a.view.locator(".comments textarea").fill("页面标题一律用句子大小写");
		await a.shot("review-remember");
		await a.click("记成项目约定");
		await a.flash(/已记为提议/);
		assert.equal(h.app.memory.list(olivia, { namespace: "project:web", status: "proposed" }).filter((m) => m.content === "页面标题一律用句子大小写").length, 1);
		await a.close();
		h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "时间要存 UTC，这里存成了本地时间", cause: "context_missing" });
		await h.idle();
		const s = await open("olivia", "#/inbox");
		await s.view.getByText(/^有 \d+ 件在等你/).click();
		const p = s.view.locator('[data-id^="remember:"]').filter({ hasText: "时间要存 UTC" });
		await p.waitFor();
		await s.shot("inbox-remember");
		await s.click(/^都记下/, p);
		await s.flash(/已记成项目约定/);
		await p.waitFor({ state: "detached" });
		assert.equal(h.app.memory.list(olivia, { namespace: "project:web", status: "active" }).filter((m) => m.content.startsWith("时间要存 UTC")).length, 1);
		h.accept(id);
		await h.idle();
		await s.close();
	});

	test("记忆库：矛盾的两条由人选；清理队列一次处理；组织记忆写明谁能看与有效期", async () => {
		const say = (content: string) => h.app.writeMemory(olivia, { namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "t", author: "olivia" } }).memory;
		const old = say("所有列表接口都必须分页返回");
		say("所有列表接口都不必分页返回");
		const s = await open("olivia", "#/memory");
		const notice = s.view.locator("[data-notice]");
		await s.shot("memory-conflict");
		await notice.getByRole("button", { name: "留这条：所有列表接口都必须分页返回" }).click();
		await s.flash(/已留下这条/);
		await notice.waitFor({ state: "detached" });
		assert.equal(h.app.memory.get(olivia, old.id).status, "active");
		// 没配模型：明说换了说法的认不出
		await s.view.getByText(/没有配模型，只认得出字面上的矛盾/).waitFor();
		// 自己写明要换掉的自动取代：写明被哪条取代、为什么，一步撤回
		const before = say("错误码统一用数字表示");
		say("错误码不再用数字表示");
		await s.page.reload();
		const replaced = s.view.locator(`[data-id="${before.id}"]`);
		await replaced.getByText(/被「错误码不再用数字表示」取代：一条肯定、一条否定，同一个人后来写明了要换掉它/).waitFor();
		await s.shot("memory-replaced");
		await s.click("撤回，恢复这条", replaced);
		await s.flash(/两条同时生效/);
		assert.equal(h.app.memory.get(olivia, before.id).status, "active");
		// 收件箱的摘要里也有，写明哪条换掉了哪条，当场撤回
		const port = say("本地开发端口是 3000");
		say("本地开发端口改成 5173");
		await s.page.evaluate(() => (location.hash = "#/inbox"));
		const swapped = s.view.locator('[data-id^="replaced:"]');
		await s.view.getByText(/^有 \d+ 件在等你/).click();
		await swapped.getByText("原来：本地开发端口是 3000").waitFor();
		await swapped.getByText("现在：本地开发端口改成 5173").waitFor();
		await s.shot("inbox-replaced");
		await s.click("撤回，恢复这条", swapped);
		await swapped.waitFor({ state: "detached" });
		assert.equal(h.app.memory.get(olivia, port.id).status, "active");
		await s.page.evaluate(() => (location.hash = "#/memory"));
		await s.view.getByText(/条是任务里自动记的，没有列出/).waitFor();
		await s.click("看任务记忆");
		await s.view.locator(".memory-item").filter({ hasText: "任务记忆" }).first().waitFor();
		await s.close();

		const admin = await open("root", "#/memory", { allow: [422, 400] });
		await admin.click("记一条");
		await admin.page.getByLabel("记到哪里").selectOption("org");
		await admin.view.getByText("谁能看、有效期").click();
		await admin.page.getByLabel("要记的内容").fill("发布窗口在每周二上午");
		await admin.page.getByLabel("敏感内容（必须写明谁能看）").check();
		await admin.click("记下");
		await admin.flash(/必须写明谁能看/);
		await admin.page.getByLabel(/^谁能看/).fill("root、olivia");
		await admin.page.getByLabel(/^有效期到/).fill("2099-12-31");
		await admin.shot("memory-org-add");
		await admin.click("记下");
		await admin.view.getByText(/已记下，现在就生效/).waitFor();
		const [m] = h.app.memory.list(root, { namespace: "org" });
		assert.deepEqual([m!.visibleTo, m!.tags, new Date(m!.expiresAt!).getFullYear()], [["root", "olivia"], ["敏感"], 2099]);
		const row = admin.view.locator(`[data-id="${m!.id}"]`);
		await admin.click("范围与有效期", row);
		await row.getByLabel(/^有效期到/).fill("");
		await admin.shot("memory-scope");
		await admin.click("保存", row);
		await admin.flash(/已保存/);
		assert.equal(h.app.memory.get(root, m!.id).expiresAt, undefined);
		await admin.close();

		h.clock.at += 200 * DAY;
		const q = await open("olivia", "#/memory");
		const queue = q.view.locator(".batchlist");
		await q.click("全选", queue);
		await q.shot("memory-queue");
		await q.click(/^留着（\d+）$/, queue);
		await queue.waitFor({ state: "detached" });
		await q.close();
	});

	test("校准：混在收件箱里，接受之后当场揭晓；负责人只看得到设置与验证器结果", async () => {
		const real = await h.run("修复近期问题");
		const { calibration } = h.app.learning;
		const s = await open("olivia", "#/knowledge/calibration/web", { allow: [409] });
		await s.page.getByLabel("校准最近审阅过的人").uncheck();
		h.verifyResult = () => ({ conclusion: "fail" as const, findings: [{ severity: "blocker" as const, text: "条件写反了" }] });
		await s.click("现在投放一次");
		await s.flash(/验证器 5 次/);
		await h.idle();
		// 说不出在哪不算发现，干净样本上拦了算误报
		await s.view.locator('[data-run="missed"]').first().waitFor();
		await s.view.locator('[data-run="false_alarm"]').first().waitFor();
		await s.page.getByLabel("校准最近审阅过的人").check();
		await s.page.getByLabel(/^校准验证器/).uncheck();
		await s.page.getByLabel(/^隔几天投放一次/).fill("14");
		await s.click("保存设置");
		await s.flash(/下一次大约在/);
		assert.deepEqual(calibration.settings(olivia, "web").everyDays, 14);
		await s.click("现在投放一次");
		await s.page.getByText(/刚手动投放过，\d+ 分钟后才能再投。没有执行你的操作/).waitFor();
		h.clock.at += 3_600_000;
		await s.click("现在投放一次");
		await s.flash(/验证器 0 次，审阅人 1 位/);
		await s.shot("calibration-owner");
		assert.equal(await s.view.getByText("你还没有遇到过校准。").count(), 1);
		await s.close();

		const [plant] = calibration.inboxItems(alice);
		const a = await open("alice", "#/inbox");
		assert.doesNotMatch(await a.view.innerText(), /校准|埋点/);
		await a.go(`#/review/${plant!.taskId}`);
		assert.doesNotMatch(await a.view.innerText(), /校准|埋点/);
		await a.shot("calibration-card");
		for (const id of ["risk", "criteria", "changes", "unverified", "verifier", "notes"]) {
			const head = a.view.locator(`[data-block="${id}"] .block-head`);
			if ((await head.count()) && (await head.getByText("接受前要看").count()) && (await head.getAttribute("aria-expanded")) !== "true") await head.click();
			// 展开后会重画一次，分两步的滚动可能抓着旧节点不放
			if (await head.count()) await head.evaluate((el: any) => el.scrollIntoView({ block: "center" }));
			if (await head.getByText("接受前要看").count()) await a.view.locator(`[data-block="${id}"] .tag.quiet`).waitFor();
		}
		await a.view.locator(".btn.accept:not([disabled])").click();
		const notice = a.page.locator(".notice.warn").filter({ hasText: "这是一次校准，里面埋了一处缺陷，你接受了它" });
		await notice.waitFor();
		const sample = PLANT_CASES.find((c) => c.zh.title === plant!.title);
		if (sample) assert.ok((await notice.innerText()).includes(sample.zh.explanation));
		await a.shot("calibration-reveal");
		assert.equal(h.task(real).state, "in_review");
		await a.go("#/knowledge/calibration/web");
		await a.view.getByText("我的校准记录（发现 0/1）").waitFor();
		assert.equal(await a.view.getByText("投放设置").count(), 0);
		await a.shot("calibration-mine");
		await a.close();
	});

	test("360 宽：每一页都不横向滚动、点按区域够大；英文界面没有漏译", async () => {
		await h.app.learning.importRepos(olivia, "web");
		const s = await open("olivia", "#/knowledge/templates/web", { mobile: true });
		for (const tab of ["templates", "import", "skills", "policy", "calibration"]) {
			await s.go(`#/knowledge/${tab}/web`);
			await s.page.locator(`[data-key="kb:tab:${tab}"][aria-pressed="true"]`).waitFor();
			if (tab === "templates") await s.click("修改");
			assert.ok((await overflow(s.page)) <= 0, tab);
			assert.deepEqual(await smallTargets(s.page), [], tab);
			await s.shot(`mobile-${tab}`);
		}
		await s.go("#/memory");
		await s.click("记一条");
		assert.ok((await overflow(s.page)) <= 0, "memory");
		assert.deepEqual(await smallTargets(s.page), [], "memory");
		await s.shot("mobile-memory");
		await s.close();

		const en = await open("olivia", "#/knowledge/templates/web", { locale: "en-US" });
		for (const tab of ["templates", "import", "skills", "policy", "calibration"]) {
			await en.go(`#/knowledge/${tab}/web`);
			await en.page.locator(`[data-key="kb:tab:${tab}"][aria-pressed="true"]`).waitFor();
			await en.shot(`en-${tab}`);
			const labels: string[] = await en.view.locator("h1, h2, h4, .btn:not(.link), .field-label, .chip, .hint, .empty").allInnerTexts();
			// 记忆正文、模板名、人名是人写的，不译
			const left = labels.filter((t) => /\p{Script=Han}/u.test(t) && !/修 bug|修复|历史\.csv|单测|条件写反了/.test(t));
			assert.deepEqual(left, [], tab);
		}
		await en.close();
	});

	test("清单：有更新说法一次点击定下；标过期一键生效可撤销；不是负责人就先在自己的任务里生效", async () => {
		const say = (content: string, at = 1000) => { h.clock.at += at; return h.app.writeMemory(olivia, { namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "task:none", author: "olivia" } }).memory; };
		const slow = say("上传接口的超时时间是 3 秒");
		const fast = say("上传接口的超时时间是 30 秒");
		const plain = say("上传接口要带校验和");
		const id = await h.run("调整上传接口的超时时间和校验和");
		const context = (actor: string) => open(actor, `#/context/${h.task(id).manifests.at(-1)}/${id}`);
		const row = (s: Awaited<ReturnType<typeof open>>, text: string) => s.view.locator(".memory-item").filter({ has: s.page.locator(".tag"), hasText: text });
		const mine = await context("alice");
		await row(mine, plain.content).first().waitFor();
		await mine.view.getByText("有更新说法").waitFor();
		await mine.view.getByText("由能管理这类记忆的人来选。").waitFor();
		assert.equal(await mine.view.getByRole("button", { name: "就用新的" }).count(), 0);
		await mine.click("标过期", row(mine, plain.content));
		await mine.flash(/重跑|在你的任务里已经生效/);
		await mine.view.locator(".notice").getByText(/等负责人答复后对所有人生效/).waitFor();
		await mine.shot("context-ask");
		await mine.click("撤销", mine.view.locator(".notice"));
		await mine.flash(/已撤销/);
		assert.deepEqual(h.app.memory.asks(alice, false), []);
		await mine.click("标过期", row(mine, plain.content));
		await mine.view.getByText("你说它过期了，等答复").waitFor();
		assert.equal(h.app.memory.get(olivia, plain.id).status, "active");
		await mine.close();

		const s = await open("olivia", "#/memory");
		await s.view.getByText("alice 说这条过期了").waitFor();
		await s.shot("memory-asks");
		await s.click("同意", s.view.locator("[data-ask]"));
		await s.view.locator("[data-ask]").waitFor({ state: "detached" });
		assert.equal(h.app.memory.get(olivia, plain.id).status, "stale");
		await s.close();

		await h.idle();
		h.app.restoreMemory(olivia, plain.id);
		const again = await h.run("再调一次上传接口的超时时间和校验和", { actor: "olivia" });
		const own = await open("olivia", `#/context/${h.task(again).manifests.at(-1)}/${again}`);
		await own.click("标过期", row(own, plain.content));
		await own.view.locator(".notice").getByText(/已标为过期/).waitFor();
		assert.equal(h.app.memory.get(olivia, plain.id).status, "stale");
		await own.click("撤销", own.view.locator(".notice"));
		await own.flash(/已撤销/);
		assert.equal(h.app.memory.get(olivia, plain.id).status, "active");
		await own.shot("context-pending");
		await own.click("就用新的");
		await own.flash(/已定下|重跑/);
		assert.deepEqual([slow, fast].map((m) => h.app.memory.get(olivia, m.id).status), ["stale", "active"]);
		await own.close();
		await h.idle();
		for (const t of [id, again]) h.app.cancel(as("olivia"), t, "测试收尾");
	});

	test("组织规则说过期不先生效；纠正了项目规矩的任务，审阅卡写明偏离；技能条目在记忆库里只给去技能页", async () => {
		const root = as("root");
		const org = h.app.writeMemory(root, { namespace: "org", layer: "org", content: "下载接口的日志要脱敏", source: { kind: "human_stated", ref: "t", author: "root" } }).memory;
		const rule = h.app.writeMemory(olivia, { namespace: "project:web", layer: "project", content: "下载接口用签名网址", source: { kind: "human_stated", ref: "t", author: "olivia" } }).memory;
		const id = await h.run("调整下载接口的网址和日志");
		const s = await open("alice", `#/context/${h.task(id).manifests.at(-1)}/${id}`);
		const row = (text: string) => s.view.locator(".memory-item").filter({ has: s.page.locator(".tag"), hasText: text });
		await s.click("标过期", row(org.content));
		await s.view.locator(".notice").getByText(/是组织规则，已告诉管理员/).waitFor();
		await s.shot("context-org-ask");
		h.app.correctMemory(alice, rule.id, "下载接口用一次性令牌", { manifestId: h.task(id).manifests.at(-1)! });
		await h.idle();
		await s.go(`#/context/${h.task(id).manifests.at(-1)}/${id}`);
		await row("下载接口用一次性令牌").getByText("待确认", { exact: true }).first().waitFor();
		await s.go(`#/review/${id}`);
		await s.view.getByText("本任务按未确认的说法偏离了项目规矩：「下载接口用签名网址」，alice 改成「下载接口用一次性令牌」，负责人还没确认。").waitFor();
		await s.shot("review-deviation");
		h.app.staleMemory(alice, rule.id, undefined, { manifestId: h.task(id).manifests.at(-1)! });
		await h.idle();
		await s.go(`#/context/${h.task(id).manifests.at(-1)}/${id}`);
		await row(org.content).waitFor();
		assert.equal(await row(org.content).getByRole("button", { name: "剔除" }).count(), 0, "组织规则只有管理员能剔除");
		await s.go(`#/review/${id}`);
		await s.view.getByText("本任务没有用项目规矩「下载接口用签名网址」：alice 说它过期了，负责人还没确认。").waitFor();
		await s.close();
		const m = await open("olivia", "#/memory");
		const skill = h.app.memory.list(olivia, { status: "active" }).find((e) => e.tags.includes("技能"))!;
		const card = m.view.locator(`[data-key="memory:${skill.id}:row"]`).locator("..");
		await card.getByRole("button", { name: "去技能页处理" }).waitFor();
		assert.equal(await card.getByRole("button", { name: "标过期" }).count(), 0);
		await m.close();
		h.app.cancel(olivia, id, "测试收尾");
	});

	test("删除我的全部记忆：重输名字才能点", async () => {
		const wendy = as("wendy");
		h.app.writeMemory(wendy, { namespace: "user:wendy", layer: "user", content: "回复尽量简短", source: { kind: "human_stated", ref: "t", author: "wendy" } });
		const s = await open("wendy", "#/memory");
		await s.click("删除我的全部记忆");
		const go = s.view.getByRole("button", { name: "全部删除" });
		assert.equal(await go.isDisabled(), true);
		await s.page.getByLabel("重输你的名字 wendy 来确认").fill("wendy");
		await s.shot("memory-erase-mine");
		await go.click();
		await s.flash(/已删除 1 条记忆.*可能还有你看不到的，请找管理员/);
		assert.deepEqual(h.app.memory.list(wendy, { namespace: "user:wendy" }), []);
		await s.close();
	});
});
