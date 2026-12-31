/** 命令行：每条接口都有命令；参数怎么变成请求；对着真的 HTTP 服务跑日常流程与团队登录。 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { setLang } from "../web/tna/i18n.js";
import { apiRoutes } from "../src/tna/cli/api-spec.ts";
import { fieldsOf, parseCall, requireAll, UsageError } from "../src/tna/cli/args.ts";
import { checkUrl, Client, targetOf } from "../src/tna/cli/client.ts";
import { BROWSER_ONLY, commands, findCommand } from "../src/tna/cli/commands.ts";
import { EXTRA, HANDLERS } from "../src/tna/cli/daily.ts";
import { openHome } from "../src/tna/cli/home.ts";
import { browserLogin } from "../src/tna/cli/login.ts";
import { clean, generic, table } from "../src/tna/cli/render.ts";
import { contract, createTask, type Harness, harness, HUMAN, ORIGIN, SYSTEM, toReview } from "./tna-api-fixture.test.ts";
import { VIEWS } from "../src/tna/cli/views.ts";

const CLI = resolve(import.meta.dirname, "../src/tna/cli.ts");
const root = mkdtempSync(join(tmpdir(), "tna-commands-"));
after(() => rmSync(root, { recursive: true, force: true }));
let h: Harness;
before(async () => { h = await harness(); });
after(() => h.close());

describe("命令表", () => {
	test("每条接口都有命令，每条命令都对得上接口", () => {
		const table = apiRoutes();
		for (const r of h.server.routes) assert.ok(table.has(`${r.method} ${r.path}`), `命令行不知道这条接口：${r.method} ${r.path}`);
		const covered = new Set(commands.map((c) => c.route));
		assert.deepEqual([...table.keys()].filter((key) => !covered.has(key) && !BROWSER_ONLY.has(key)), [], "这些接口还没有命令：在 src/tna/cli/commands.ts 里加上");
		assert.deepEqual(commands.filter((c) => c.route && !table.has(c.route)).map((c) => c.name), []);
		assert.equal(new Set(commands.map((c) => c.name)).size, commands.length, "命令重名");
		for (const c of commands) {
			const fields = new Set(fieldsOf(c).map((f) => f.name));
			// watch 的编号只在本地过滤
			if (c.route && c.name !== "watch") for (const a of c.args) assert.ok(fields.has(a.field), `${c.name} 的 <${a.field}> 不是接口的字段`);
			assert.equal(findCommand([...c.name.split(" "), "x"])?.command.name, c.name);
		}
	});
	test("每个字段都给得出来：没有两个字段抢同一个旗标，也不和通用旗标撞名", () => {
		for (const c of commands) {
			const flags = fieldsOf(c).map((f) => f.flag);
			assert.equal(new Set(flags).size, flags.length, c.name);
			for (const f of flags) assert.ok(!["json", "out", "yes", "data", "help"].includes(f) && !f.startsWith("no-") && !f.endsWith("-file"), `${c.name} --${f}`);
		}
	});
});

describe("参数", () => {
	const call = (line: string[]) => {
		const { command, rest } = findCommand(line)!;
		const out = parseCall(command, rest);
		requireAll(command, out);
		return out;
	};
	const file = join(root, "note.txt");
	before(() => writeFileSync(file, "第一行\n第二行"));
	test("按接口的结构转换：数字、开关、重复、逗号、JSON、文件", () => {
		assert.deepEqual(call(["memory", "add", "project:shop", "金额用", "整数分", "--layer", "project", "--tags", "钱", "--tags", "约定"]).body, { namespace: "project:shop", content: "金额用 整数分", layer: "project", tags: ["钱", "约定"] });
		assert.deepEqual(call(["token", "create", "ci", "--kind", "service", "--scopes", "read,delegate", "--days", "30"]).body, { name: "ci", kind: "service", scopes: ["read", "delegate"], days: 30 });
		assert.equal(call(["task", "spot-check", "t1", "--no-pass"]).body.pass, false);
		assert.deepEqual(call(["task", "executor", "t1", "换", "--executor", '{"agent":"codex"}']).body, { reason: "换", executor: { agent: "codex" } });
		assert.equal(call(["changes", "t1", "--summary-file", file]).body.summary, "第一行\n第二行");
		assert.deepEqual(call(["grant", "set", "--data", '{"repo":"a","taskType":"docs","level":"L4","sampleRate":0.1}']).body, { repo: "a", taskType: "docs", level: "L4", sampleRate: 0.1 });
		assert.deepEqual(call(["tasks", "--state", "failed,running", "--limit", "5"]).query, { state: "failed,running", limit: "5" });
		assert.equal(call(["comment", "t1", "--", "--json 这个旗标不对"]).body.text, "--json 这个旗标不对");
	});
	test("不对就说清楚哪里不对，绝不带着猜测发出去", () => {
		const bad = (line: string[], re: RegExp) => assert.throws(() => call(line), (e: unknown) => e instanceof UsageError && re.test(e.message), line.join(" "));
		bad(["token", "create", "ci"], /还缺 --kind <personal\|service>/);
		bad(["grant", "set", "a", "docs", "L9"], /只能是 L0/);
		bad(["token", "create", "ci", "--days", "abc"], /要的是数字/);
		bad(["token", "create", "ci", "--days"], /后面要跟一个值/);
		bad(["token", "create", "ci", "--dayz", "3"], /不认识 --dayz.*--days/);
		bad(["memory", "confirm", "m1", "m2"], /多出来的参数：m2/);
		bad(["task", "executor", "t1", "换", "--executor", "codex"], /要的是 JSON/);
		bad(["changes", "t1", "--summary-file", "/不存在"], /读不到文件/);
	});
});

test("确认契约：--step 拆成一步接一步，--assign 改谁来做；写错了当场说，不发请求", async (t) => {
	const lines: string[] = [];
	t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
	const contract = { criteria: [{ id: "c1", text: "测试通过", check: "human", status: "pending", evidenceRefs: [] }], constraints: [], budget: { timeMin: 10, costUsd: 1, interrupts: 1 }, autonomy: "L2" };
	const confirm = async (line: string[], subtasks: object[] = [], repos = ["web"]) => {
		const task = { id: "task_1", title: "导出", kind: "task", state: "clarifying", version: 2, draft: { contract, subtasks, openQuestions: [], scope: { resources: repos.map((id) => ({ kind: "repo", id, access: "write" })) } } };
		let sent: any;
		const client = { json: async (method: string, _path: string, init?: { body: unknown }) => (method === "GET" ? { task, children: [] } : (sent = init!.body, { task })) };
		const command = commands.find((c) => c.name === "confirm")!;
		await HANDLERS.confirm!({ client, call: parseCall(command, ["task_1", ...line], EXTRA.confirm), project: () => undefined } as never);
		return sent;
	};
	const sent = await confirm(["--step", "codex=写接口，返回 a=b", "--step", "claude/opus=做页面", "--step", "补测试"]);
	assert.deepEqual(sent.subtasks.map((s: any) => [s.goal, s.executor, s.dependsOn]), [["写接口，返回 a=b", { agent: "codex" }, []], ["做页面", { agent: "claude", model: "opus" }, ["s1"]], ["补测试", undefined, ["s2"]]]);
	assert.match(lines.join("\n"), /做页面.*claude\/opus · 排在 s1 后面/);
	const drafted = [{ key: "api", goal: "接口", repo: "web", criteriaIds: ["c1"], dependsOn: [] }, { key: "ui", goal: "界面", repo: "web", criteriaIds: [], dependsOn: ["api"] }];
	assert.deepEqual((await confirm(["--assign", "api=codex,ui=claude"], drafted)).subtasks.map((s: any) => s.executor.agent), ["codex", "claude"]);
	assert.equal((await confirm([], drafted)).subtasks, undefined);
	// 打印出来让人点头的，是改过之后的那一份
	await confirm(["--autonomy", "L1", "--budget", '{"timeMin":7,"costUsd":2,"interrupts":3}', "--constraints", "不新增依赖"]);
	await assert.rejects(confirm(["--budget", '{"costUsd":2}'], drafted), /三项要一起给，还缺 timeMin、interrupts.*"costUsd":2/);
	assert.match(lines.join("\n"), /不新增依赖[^]*7 分钟，\$2\.00，最多打断 3 次；L1 每步都问/);
	const more = await confirm(["--add", "旧数据没了", "--add", "新数据一条不少"]);
	assert.deepEqual(more.criteria.map((c: any) => [c.id, c.text, c.check]), [["c1", "测试通过", "human"], [undefined, "旧数据没了", "human"], [undefined, "新数据一条不少", "human"]]);
	assert.match(lines.at(-1)! + lines.join("\n"), /旧数据没了/);
	await assert.rejects(confirm(["--add", "x", "--criteria", "[]"]), /不能一起用/);
	await assert.rejects(confirm(["--assign", "nope=codex"], drafted), /子任务有 api、ui/);
	await assert.rejects(confirm(["--step", "x"], drafted), /已经拆好了/);
	await assert.rejects(confirm(["--step", "x", "--step", "y"], [], ["a", "b"]), /--subtasks/);
	await assert.rejects(confirm(["--step", "只有一步"]), /只有一个子任务就不用拆/);
});

test("契约算成高风险：命令行写明是谁说的、为什么，以及怎么说不是；标过的写明是谁标的", async (t) => {
	const lines: string[] = [];
	t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
	const contract = { criteria: [], constraints: [], budget: { timeMin: 10, costUsd: 1, interrupts: 1 }, autonomy: "L2" };
	const show = async (draft: object, more: object = {}) => {
		lines.length = 0;
		const task = { id: "task_1", title: "导出", kind: "task", state: "clarifying", version: 2, project: "web", intent: { goal: "导出" }, ownership: { delegator: "alice", reviewers: [], executor: "agent:a", watchers: [] }, usage: { costUsd: 0, activeMs: 0 }, relations: { children: [], dependsOn: [], related: [] }, decisionRequests: [], plan: [], delivery: [], evidence: [], comments: [], draft: { contract, subtasks: [], openQuestions: [], scope: { resources: [] }, ...draft }, ...more };
		await HANDLERS.show!({ client: { json: async () => ({ task, children: [] }) }, call: parseCall(commands.find((c) => c.name === "show")!, ["task_1"]), project: () => undefined, globals: {} } as never);
		return lines.join("\n");
	};
	assert.match(await show({ risky: true, risk: { words: false, model: "yes", reason: "\x1b[2K机器收回就没了" } }), /算成了高风险[^]*模型认为会动到收不回来的东西：\[2K机器收回就没了[^]*tna task not-high-risk/);
	assert.match(await show({ risky: true, risk: { words: true } }), /提到了删除、上线[^]*没有模型的判断/);
	assert.match(await show({ risky: true, risk: { words: true, model: "no" } }), /模型认为不会，但提到了就照样算/);
	const cleared = await show({ risky: true, risk: { words: true } }, { notHighRisk: { by: "alice", at: 1, reason: "只是文案" } });
	assert.match(cleared, /不算高风险[^]*alice 说这件事不是高风险：只是文案/);
	assert.doesNotMatch(cleared, /tna task not-high-risk/);
	assert.doesNotMatch(await show({}), /高风险/);
	assert.deepEqual(parseCall(commands.find((c) => c.name === "task not-high-risk")!, ["task_1", "只是", "文案"]).body, { reason: "只是 文案" });
});

test("输出：控制符进不了终端；中英文混排对得齐", () => {
	assert.equal(clean("正常\x1b[2K\x1b[1A已通过\u202e\x07\n下一行"), "正常[2K[1A已通过\n下一行");
	assert.equal(table([["中文", "b"], ["abcdef", "d"]]), "中文    b\nabcdef  d");
	assert.doesNotMatch(generic({ title: "\x1b[31m红", items: [{ a: "\x1b]0;x\x07" }] }), /[\x1b\x07]/);
});

test("运行状况的英文输出：标点也是英文的", () => {
	const observe = VIEWS.observe as (value: unknown) => string;
	setLang("en");
	try {
		const failure = { kind: "run", name: "Run", status: "error", startedAt: 0, detail: "Timeout", task: { id: "t", title: "x" } };
		const out = observe({ now: 1, from: 0, truncated: false, denied: 0, slots: { used: 0, total: 1 }, queue: { waiting: 0, oldestSince: null }, kinds: [], running: [], failures: [failure] });
		assert.match(out, /Run: Timeout/);
		assert.doesNotMatch(out, /：/);
	} finally {
		setLang("zh");
	}
});

describe("对着真的服务", () => {
	const homes = new Map<string, string>();
	const run = (actor: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> => {
		let home = homes.get(actor);
		if (!home) {
			homes.set(actor, home = join(root, actor));
			mkdirSync(home);
			writeFileSync(join(home, "remote.json"), JSON.stringify({ url: h.base, kind: "bearer", credential: `${actor}:t1` }));
		}
		const { TNA_AGENT_RUN: _, ...own } = process.env;
		return new Promise((done) => execFile(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { cwd: root, env: { ...own, TNA_HOME: home, TNA_LANG: "zh", ...env } }, (err, out, stderr) =>
			done({ code: err ? Number(err.code) : 0, out, err: stderr })));
	};
	const short = (id: string) => id.slice(5, 13);

	test("看拆开的任务：每个子任务写明由谁做", async () => {
		const parent = createTask(h.app, "alice", "alpha", "拆开的需求", { kind: "requirement" });
		createTask(h.app, "alice", "alpha", "写接口", { parent: parent.id });
		const { code, out, err } = await run("alice", ["show", parent.id]);
		assert.equal(code, 0, err);
		assert.match(out, /写接口 +m$/m);
	});

	test("看任务、留言、返工：短编号认得，版本号自己补", async () => {
		const task = createTask(h.app, "alice", "alpha", "登录\x1b[8m藏起来的字");
		toReview(h.app, task.id);
		const [list, shown, json, commented] = await Promise.all([run("alice", ["tasks"]), run("alice", ["show", short(task.id)]), run("alice", ["show", task.id, "--json"]), run("alice", ["comment", short(task.id), "这里", "缺测试"])]);
		assert.match(list.out, new RegExp(`${short(task.id)} +待审阅`));
		assert.doesNotMatch(list.out + shown.out, /\x1b\[8m/);
		assert.match(shown.out, new RegExp(`tna review ${short(task.id)}`));
		assert.equal(JSON.parse(json.out).task.id, task.id);
		assert.equal(commented.code, 0, commented.err);
		const sent = await run("alice", ["changes", short(task.id), "补上测试"]);
		assert.equal(sent.code, 0, sent.err);
		// 说一声成了、现在到哪、下一步，不把整个任务对象倒出来
		for (const { out } of [commented, sent]) {
			assert.ok(out.trim().split("\n").length <= 6, out);
			assert.match(out, new RegExp(`${task.id}\\n`));
			assert.doesNotMatch(out, /enteredAt|contractConfirmed|submissionRunId/);
		}
		assert.match(commented.out, new RegExp(`待审阅 · alpha[^]*→ tna review ${short(task.id)}`));
		assert.equal(JSON.parse((await run("alice", ["comment", short(task.id), "再看", "--json"])).out).task.id, task.id);
		assert.deepEqual(h.calls.filter((c) => c.name === "requestChanges").map((c) => (c.args[1] as { summary: string }).summary), ["补上测试"]);
		const none = await run("alice", ["show", "deadbeef"]);
		assert.deepEqual([none.code, none.err.trim()], [1, "对象不存在或无权查看"]);
	});

	test("show --at：给出当时的样子并标明只读，不带任何下一步命令", async () => {
		const task = createTask(h.app, "alice", "alpha", "回放");
		toReview(h.app, task.id);
		const { code, out, err } = await run("alice", ["show", task.id, "--at", "1"]);
		assert.equal(code, 0, err);
		assert.match(out, /历史快照（只读）：第 1 \/ \d+ 条事件/);
		assert.match(out, /草稿 · alpha/);
		assert.doesNotMatch(out, /tna (review|confirm|decide)/);
	});

	test("验收：没点名看过必看的区块就不放行；不可逆的要两次", async () => {
		const task = createTask(h.app, "alice", "alpha", "删库");
		toReview(h.app, task.id, { risk: "R3" });
		const card = JSON.parse((await run("alice", ["review", task.id, "--json"])).out).card as { mustInspect: string[] };
		assert.ok(card.mustInspect.length > 0, "R3 必须有要看的区块");
		const blocked = await run("alice", ["accept", task.id, "--yes"]);
		assert.equal(blocked.code, 2);
		assert.match(blocked.err, /这些区块要先看：/);
		const first = await run("alice", ["accept", task.id, "--inspected", card.mustInspect.join(",")]);
		assert.match(first.out, /已确认 1\/2 次/, first.err);
	});

	test("审阅卡：模型认为不可逆的那条给出驳回命令，别的证据不给；没配模型写明只靠规则", async () => {
		const task = createTask(h.app, "alice", "alpha", "清理");
		const proof = (id: string, kind: "irreversible" | "log", title: string) => ({ type: "evidence.attached" as const, evidence: { id, criterionIds: [], kind, title, ok: false, collectedBy: "verifier" as const } });
		toReview(h.app, task.id, { risk: "R3", extra: [proof("ev-ir", "irreversible", "模型认为不可逆：a.ts:1：动钱（打款）"), proof("ev-log", "log", "日志")] });
		h.app.store.append(SYSTEM(), task.id, [{ type: "irreversible.reviewed", review: { model: "", digest: "d", status: "off", findings: [], at: 0 } }]);
		const { out } = await run("alice", ["review", task.id]);
		assert.equal(out.split("动钱（打款）").length - 1, 1, "每条只印一遍");
		assert.match(out, /说错了？tna task dismiss-finding \S+ ev-ir /);
		assert.doesNotMatch(out, /dismiss-finding \S+ ev-log/);
		assert.match(out, /没有配复核模型，不可逆动作只靠规则认/);
	});

	test("审阅卡：按没确认的说法偏离了项目规矩，读结论时就看得到；没偏离的不提", async (t) => {
		const task = createTask(h.app, "alice", "alpha", "换验证码");
		toReview(h.app, task.id);
		const { card } = JSON.parse((await run("alice", ["review", task.id, "--json"])).out) as { card: object };
		const lines: string[] = [];
		t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
		const shown = async (extra: object) => {
			lines.length = 0;
			const command = commands.find((c) => c.name === "review")!;
			await HANDLERS.review!({ client: { json: async () => ({ card: { ...card, ...extra }, version: 1 }) }, call: parseCall(command, [task.id], EXTRA.review) } as never);
			return lines[0]!;
		};
		const off = { deviations: [{ memoryId: "m1", rule: "用 react-captcha\u001b[2J", instead: "用 turnstile", by: "bob" }] };
		assert.match(await shown(off), /本任务按未确认的说法偏离了项目规矩：「用 react-captcha[^\u001b]*」，bob 改成「用 turnstile」，负责人还没确认/);
		assert.doesNotMatch(await shown({}), /偏离|没有用/);
		const how = { deviations: [
			{ memoryId: "m1", rule: "用 react-captcha", by: "bob", how: "expired" }, { memoryId: "m2", rule: "日志留 90 天", instead: "日志留 7 天", by: "bob", how: "expired" }, { memoryId: "m3", rule: "先写用例", by: "amy", how: "removed" },
		] };
		const listed = await shown(how);
		assert.match(listed, /没有用项目规矩「用 react-captcha」：bob 说它过期了，负责人还没确认/);
		assert.match(listed, /没有用项目规矩「日志留 90 天」：bob 说它过期了，要换成「日志留 7 天」，负责人还没确认/);
		assert.match(listed, /没有用规矩「先写用例」：amy 在这个任务里剔除了它/);
		setLang("en");
		try {
			const said = await shown(off);
			assert.match(await shown(how), /“用 react-captcha”: bob says it's out of date\.[^]*should be “日志留 7 天”[^]*“先写用例”: amy removed it from this task/);
			assert.match(said, /This task departed from a project rule[^\n]*“用 turnstile” by bob/);
		} finally {
			setLang("zh");
		}
	});

	test("审阅卡：没人答、系统代选的决定写在最前面，说明不是人批准的", async () => {
		const task = createTask(h.app, "alice", "alpha", "提示放哪");
		const request = { id: "d1", taskId: task.id, kind: "choice" as const, question: "提示放在哪", options: [{ label: "按钮下面", consequence: "多一行" }, { label: "弹窗", consequence: "多一步" }], recommended: 0, timeout: { afterMin: 30, defaultOption: "keep_waiting" as const }, createdAt: 0, status: "open" as const };
		toReview(h.app, task.id, { extra: [
			{ type: "decision.requested", request }, { type: "decision.cleared", requestId: "d1", model: "m" }, { type: "decision.shown", requestIds: ["d1"], to: "alice" },
			{ type: "decision.resolved", requestId: "d1", option: 0, by: SYSTEM().actor, status: "expired" }, { type: "waiting.left", to: "running", reason: "超时" },
		] });
		const { out, err } = await run("alice", ["review", task.id]);
		const at = [out.indexOf("没人答，系统按 agent 的推荐继续；不代表人批准"), out.indexOf("提示放在哪 → 按钮下面"), out.indexOf("超时由系统代选：提示放在哪 → 按钮下面")];
		assert.ok(at[0]! > 0 && at[0]! < at[1]! && at[1]! < at[2]!, `${at} ${out} ${err}`);
	});

	test("没到待审阅就去验收：说现在到哪了，不叫人去看区块；审阅卡也不教这一步", async () => {
		const task = createTask(h.app, "alice", "alpha", "还没开工");
		const early = await run("alice", ["accept", task.id]);
		assert.equal(early.code, 2);
		assert.match(early.err, /现在还不能验收（(待确认契约|草稿)）/);
		assert.match(early.err, new RegExp(`tna show ${short(task.id)}`));
		assert.doesNotMatch((await run("alice", ["review", task.id])).out, /tna accept/);
	});

	test("度量给人看：没有基线写「尚未校准」不写倍数，数字按单位写；机器要的用 --json", async () => {
		const [shown, json] = await Promise.all([run("alice", ["metrics"]), run("alice", ["metrics", "--json"])]);
		assert.match(shown.out, /尚未校准[^\n]*VOAH/, shown.err);
		assert.doesNotMatch(shown.out, /\d\.\d{4,}|numerator|points_per_hour/);
		assert.equal(JSON.parse(json.out).items.find((i: { id: string }) => i.id === "voah").value, null);
	});

	test("度量：给了倍数就在旁边写系统外时间合计", () => {
		const row = { project: "alpha", size: null, value: 1, numerator: 5, denominator: 5, baseline: null, multiple: 12, outsideHours: 0.54 };
		assert.match(VIEWS.metrics!({ items: [], groups: { voah: [row] } } as never), /12\.0×，系统外时间合计 0\.5 小时/);
	});

	test("记一条、删一条记忆：回一句话，删成了不说「没有」", async () => {
		const added = await run("alice", ["memory", "add", "project:alpha", "金额用整数分", "--layer", "project"]);
		assert.equal(added.code, 0, added.err);
		assert.equal(added.out.trim().split("\n").length, 1, added.out);
		const id = /mem_\w+/.exec(added.out)![0];
		assert.match(added.out, /生效 +project:alpha +金额用整数分/);
		assert.equal((await run("alice", ["memory", "delete", id])).out.trim(), "完成");
	});

	test("运行状况、令牌、账单给人看：不露字段名；--json 原样", async () => {
		const made = await run("alice", ["token", "create", "ci", "--kind", "personal", "--scopes", "read,delegate", "--days", "7"]);
		assert.equal(made.code, 0, made.err);
		assert.match(made.out, /^ci +tok_\w+\n查看、委派与评论 · 有效到 [^]*\ntna_tok_\S+\n[^]*只显示这一次/);
		const shown: string[] = [];
		for (const args of [["token", "list"], ["observe"], ["observe", "integrity"], ["billing"], ["remote"]]) {
			const [human, json] = await Promise.all([run("root", args), run("root", [...args, "--json"])]);
			assert.equal(human.code, 0, `${args.join(" ")} ${human.err}`);
			assert.equal(typeof JSON.parse(json.out), "object");
			assert.doesNotMatch(human.out, /^\s*[a-z]+[A-Za-z]*(?: {2}|$)/m, `${args.join(" ")} 露出了字段名`);
			shown.push(human.out);
		}
		assert.match(shown[1]!, /执行槽[^]*最近的问题/);
		assert.match(shown[2]!, /条事件都对得上/);
		assert.match(shown[3]!, /应付 \$0\.00/);
		assert.match(shown[4]!, /本来就能从外面访问/);
	});

	test("--out：排成人看的命令也写进文件，内容是原样的 JSON，不打印表格", async () => {
		const task = createTask(h.app, "alice", "alpha", "导出表格");
		for (const [i, args] of [["metrics"], ["tasks"], ["inbox"], ["show", task.id], ["billing"]].entries()) {
			const file = join(root, `out-${i}.json`);
			const { code, out, err } = await run(args[0] === "show" ? "alice" : "root", [...args, "--out", file]);
			assert.equal(code, 0, err);
			assert.equal(out, `已写入 ${file}\n`, args[0]);
			assert.equal(typeof JSON.parse(readFileSync(file, "utf8")), "object");
			assert.equal(statSync(file).mode & 0o777, 0o600);
		}
		assert.equal((await run("root", ["watch", "--out", join(root, "w.json")])).code, 2);
	});

	test("归不准的一句话改归之后：回一句人话和下一步", async () => {
		const task = createTask(h.app, "alice", "alpha", "导出表格");
		const sent = JSON.parse((await run("alice", ["delegate", "加上日期", "--task-id", task.id, "--json"])).out);
		const { out, err } = await run("alice", ["message", "reassign", sent.messageId, "--task-id", task.id]);
		assert.match(out, /^归入已有任务：导出表格 +\w{8} [^\n]*\n→ tna show \w{8}\n$/, err);
	});

	test("收件箱：到上限后先放着的另起一段，写明有几件在等", async () => {
		const item = (id: string) => ({ id: `review:${id}`, category: "review", taskId: createTask(h.app, "alice", "alpha", `任务${id}`).id, title: `任务${id}`, project: "alpha", blocking: 0, score: 1, ask: "审阅结果并决定是否接受", since: 0, digestible: true });
		const [a, b, c] = ["a", "b", "c"].map(item);
		const real = h.app.inbox;
		h.app.inbox = (() => ({ items: [a], digest: [b, c], groups: [], interruptsToday: 1, interruptLimit: 1 })) as never;
		try {
			const { out, err } = await run("alice", ["inbox"]);
			assert.match(out, /任务a\n\n有 2 件在等你，不急，先没有打扰你：\n[^\n]*任务b\n[^\n]*任务c\n/, err);
		} finally {
			h.app.inbox = real;
		}
	});

	test("等你回答时，问题只说一遍", async () => {
		const task = createTask(h.app, "alice", "alpha", "存哪里");
		h.app.store.append(SYSTEM(), task.id, [
			{ type: "contract.drafted", draft: { ...contract(), subtasks: [], origin: { kind: "template" }, openQuestions: [] } },
		]);
		h.app.store.append(HUMAN("alice"), task.id, [{ type: "contract.confirmed", ...contract(), subtasks: [] }]);
		h.app.store.append(SYSTEM(), task.id, [{ type: "run.started", runId: "r1", manifestId: "ctx_none", model: "m", reason: "first" }, { type: "decision.requested", request: {
			id: "d-1", taskId: task.id, question: "用哪种存储？", recommended: 0, reversible: true, kind: "choice", status: "open", createdAt: 1, timeout: { afterMin: 60, defaultOption: "keep_waiting" },
			options: [{ label: "文件", consequence: "1" }, { label: "数据库", consequence: "2" }],
		} } as never]);
		const { out, err } = await run("alice", ["show", task.id]);
		assert.equal(out.split("用哪种存储？").length - 1, 1, out + err);
	});

	test("空列表：英文界面里也是英文", async () => {
		assert.equal((await run("alice", ["proposal", "list"], { TNA_LANG: "en" })).out.trim(), "(none)");
	});

	test("结果写进文件只有自己能读；服务端的拒绝照样返回非零", async () => {
		const out = join(root, "openapi.json");
		assert.equal((await run("alice", ["openapi", "--out", out])).code, 0);
		assert.equal(JSON.parse(readFileSync(out, "utf8")).openapi, "3.1.0");
		assert.equal(statSync(out).mode & 0o777, 0o600);
		assert.equal((await run("alice", ["audit", "list"])).code, 1);
	});

	test("TNA 正在运行的 agent 用不了；没有的命令给出相近的", async () => {
		const refused = await run("alice", ["tasks"], { TNA_AGENT_RUN: "1" });
		assert.deepEqual([refused.code, refused.out], [1, ""]);
		assert.match(refused.err, /不能反过来操作 TNA/);
		const typo = await run("alice", ["tokens"]);
		assert.equal(typo.code, 2);
		assert.match(typo.err, /tna token list/);
	});

	test("watch：别的任务的变化不混进来，一行一条 JSON", async (t) => {
		const mine = createTask(h.app, "alice", "alpha", "盯着的");
		const other = createTask(h.app, "alice", "alpha", "别的");
		const head = h.app.store.headSeq("t1");
		await run("alice", ["me"]);
		const child = execFile(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "watch", mine.id, "--json", "--since", String(head)], { env: { ...process.env, TNA_AGENT_RUN: undefined, TNA_HOME: homes.get("alice"), TNA_LANG: "zh" } });
		t.after(() => child.kill());
		const line = new Promise<string>((done) => child.stdout!.once("data", done));
		toReview(h.app, other.id);
		toReview(h.app, mine.id);
		assert.equal(JSON.parse(String(await line).split("\n")[0]!).taskId, mine.id);
	});
});

describe("团队登录", () => {
	const cookieOf = async () => (await h.call("alice", "POST", "/session", undefined, { headers: { origin: ORIGIN } })).headers.get("set-cookie")!.split(";")[0]!;
	const browser = async (cookie: string) => {
		const csrf = (await h.call(undefined, "GET", "/me", undefined, { headers: { cookie } })).body.csrfToken as string;
		return (challenge: string) => h.call(undefined, "POST", "/session/cli", { challenge }, { headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf } });
	};
	/** 命令行只认 https 的团队地址，测试里把它接到本机的服务上 */
	const viaTeam = (t: { after(fn: () => void): void }) => {
		const real = globalThis.fetch;
		globalThis.fetch = ((input: string | URL, init?: RequestInit) => real(String(input).replace(ORIGIN, h.base), init)) as typeof fetch;
		t.after(() => { globalThis.fetch = real; });
	};

	test("浏览器确认后拿到同一份会话，读写都能用；浏览器退出，命令行跟着失效", async (t) => {
		viaTeam(t);
		const cookie = await cookieOf();
		const approve = await browser(cookie);
		const remote = await browserLogin(ORIGIN, (link) => void (async () => {
			const [, challenge, target] = /#\/cli\/([\w-]+)\/(\d+\.[\w-]+)$/.exec(link)!;
			const [port, state] = target!.split(".");
			const { code } = (await approve(challenge!)).body;
			assert.equal((await fetch(`http://127.0.0.1:${port}/?code=x&state=wrong`)).status, 404, "state 不对的不理");
			await fetch(`http://127.0.0.1:${port}/?${new URLSearchParams({ code, state: state! })}`);
		})());
		const home = openHome({ TNA_HOME: join(root, "team") });
		const client = new Client({ url: ORIGIN, where: "team", remote }, home);
		assert.equal((await client.json("GET", "/me")).actor, "alice");
		const task = createTask(h.app, "alice", "alpha", "远程");
		assert.deepEqual(await client.json("POST", "/attention", { body: { taskId: task.id, surface: "other", ms: 5 } }), {});
		const csrf = (await h.call(undefined, "GET", "/me", undefined, { headers: { cookie } })).body.csrfToken as string;
		await h.call(undefined, "DELETE", "/session", undefined, { headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf } });
		await assert.rejects(client.json("GET", "/me"), /tna login/);
	});

	test("code 只能用一次、要配对的 verifier、网页不能兑换；没用浏览器登录的发不出 code", async () => {
		const approve = await browser(await cookieOf());
		const verifier = "v".repeat(43);
		const challenge = (await crypto.subtle.digest("SHA-256", Buffer.from(verifier)).then((d) => Buffer.from(d).toString("base64url")));
		const redeem = (body: object, headers: Record<string, string> = {}) => fetch(`${h.base}/auth/cli`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }).then((r) => r.status);
		const code = async () => (await approve(challenge)).body.code as string;
		const wrong = await code();
		assert.equal(await redeem({ code: wrong, verifier: "x".repeat(43) }), 401);
		assert.equal(await redeem({ code: wrong, verifier }), 401, "试错过的 code 作废");
		const good = await code();
		assert.equal(await redeem({ code: good, verifier }, { origin: ORIGIN }), 403);
		assert.equal(await redeem({ code: good, verifier }), 200);
		assert.equal(await redeem({ code: good, verifier }), 401);
		assert.equal((await h.call("alice", "POST", "/session/cli", { challenge })).status, 403, "Bearer 换不了会话");
	});

	test("凭证不走明文；环境变量里的令牌优先", () => {
		setLang("zh");
		assert.throws(() => checkUrl("http://tna.example"), /必须是 https/);
		assert.equal(checkUrl("http://127.0.0.1:8788/x"), "http://127.0.0.1:8788");
		const target = targetOf(openHome({ TNA_HOME: join(root, "team") }), { TNA_ACCESS_TOKEN: "tna_tok_x", TNA_URL: "https://tna.example/" }, () => "local");
		assert.deepEqual([target.where, target.url], ["env", "https://tna.example"]);
	});

	test("TNA_ACCESS_TOKEN 不管用：说是这个环境变量的事，不只说「请先登录」", async () => {
		const home = openHome({ TNA_HOME: join(root, "team") });
		const client = new Client(targetOf(home, { TNA_ACCESS_TOKEN: "tna_tok_wrong", TNA_URL: h.base }, () => "local"), home);
		await assert.rejects(client.json("GET", "/me"), /TNA_ACCESS_TOKEN[^]*tna token create/);
	});
});
