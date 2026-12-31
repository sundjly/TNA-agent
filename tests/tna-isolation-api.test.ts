/**
 * 租户隔离的接口层围栏（规则 T12，评审见 docs/tna/isolation-review.md）。
 *
 * 不抽样：路由从服务端自己的路由表里取，请求体按路由自己的校验器生成。
 * 1. 先只放乙，把乙能读的每一条读接口拍下来；再放进甲，乙再读一遍，必须一个字都不变。
 * 2. 每条路由都用甲的编号打一遍，再用瞎编的编号打一遍：回答必须一样，甲的数据一行都不许动。
 * 3. 对照：同样的请求换成甲自己来，不许是「不存在」。否则第 2 条打的就是空气。
 *
 * 新路由带了这里不认识的编号、新表没有甲的数据，都会红：来这里补上。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { jsonSchemaOf, type JsonSchema } from "../src/tna/api/schema.ts";
import type { Route } from "../src/tna/api/router.ts";
import { type RunnerCaller, RunnerHub } from "../src/tna/agents/runner-hub.ts";
import { TOKEN_ROUTES } from "../src/tna/enterprise/tokens.ts";
import { TOOLS } from "../src/tna/mcp/server.ts";
import { compileManifest } from "../src/tna/orchestrator/run-loop.ts";
import { DEMO, harness as apiHarness, TENANTS as API_TENANTS } from "./tna-api-fixture.test.ts";
import { VapidKeys } from "./fixtures/tna-push-keys.ts";
import { CANARY, PRIVATE, type Reply, type Seeded, twoTenants, type Who, type World } from "./fixtures/tna-two-tenants.ts";

/** 甲的编号都带 _ta；运行编号以 ta- 开头 */
const LEAK = /CANARY|canary|_ta\d+x|\bta-/;
/** 事件流不会结束，单独测 */
const STREAM = "GET /stream";
const nameOf = (r: Pick<Route, "method" | "path">) => `${r.method} ${r.path}`;

type Ids = Omit<Seeded, "run"> & { run: string; version: string };

/** 路径里的每个参数指的是哪一类东西：「前一段/参数名」→ 编号。找不到就红 */
const PARAMS: Readonly<Record<string, keyof Ids | readonly [exact: string]>> = {
	"tasks/:id": "review", "decisions/:taskId": "deciding", ":taskId/:requestId": "request", "decisions/:requestId": "request", "options/:option": ["0"],
	"artifacts/:artifactId": "artifact", "evidence/:evidenceId": "evidence", "comments/:commentId": "comment", "steps/:stepId": "step", "leftovers/:leftoverId": ["l1"], "messages/:id": "message",
	"memories/:id": "memory", "notices/:id": "notice", "supersessions/:id": "supersession", "asks/:id": "ask", "recalls/:id": "recall", "manifests/:id": "manifest", "open/:cite": ["M1"], "why/:memoryId": "memory",
	"projects/:id": "project", "templates/:taskType": ["bug-fix"], "template-proposals/:id": "templateProposal", "skills/:id": "skill", "proposals/:id": "proposal",
	"spot-checks/:taskId": "accepted", "size-reviews/:taskId": "accepted", "sessions/:id": "note", "tokens/:id": "token", "devices/:id": "device", "outside-time/:id": "outside", "webhooks/:id": "webhook", "deliveries/:id": "delivery",
	"baselines/:project": "project", ":project/:version": ["1"], "integrations/:id": "connection", "runs/:runId": "run",
};
/** 同一个参数在个别路由上要指别的东西，对照才有意义 */
const PATHS: Readonly<Record<string, Partial<Record<string, keyof Ids>>>> = {
	"GET /tasks/:id/decisions/:requestId/options/:option": { ":id": "deciding" }, "POST /tasks/:id/decisions/:requestId/options/:option/open": { ":id": "deciding" },
	"POST /tasks/:id/confirm": { ":id": "draft" }, "POST /tasks/:id/redraft": { ":id": "draft" }, "POST /tasks/:id/template": { ":id": "accepted" },
	"POST /memories/:id/confirm": { ":id": "proposed" }, "POST /memories/:id/reject": { ":id": "proposed" },
	"GET /memories/supersessions": { before: "supersession" },
	"POST /tasks/:id/leftovers/:leftoverId": { ":id": "cancelled" }, "POST /tasks/:id/delivery/retry": { ":id": "accepted" }, "POST /tasks/:id/delivery/abandon": { ":id": "accepted" }, "POST /tasks/:id/release/record": { ":id": "accepted" },
};
/** 请求体和查询串里，这些字段名装的是编号 */
const FIELDS: Readonly<Record<string, keyof Ids>> = {
	taskId: "review", task_id: "review", into: "accepted", parent: "review", before: "review", memoryId: "memory", replacementId: "memory", manifestId: "manifest", project: "project", projects: "project",
	repo: "repo", repos: "repo", subscription: "webhook", evidenceId: "evidence", request_id: "request",
};
/** 格式有讲究、照校验器生成不出来的 */
const VALUES: Readonly<Record<string, (ids: Ids) => unknown>> = {
	namespace: (i) => `project:${i.project}`, endpoint: () => "https://fcm.googleapis.com/fcm/send/mine", timeZone: () => "UTC", from: () => undefined, to: () => undefined, digestAt: () => ["09:00"], at: () => undefined,
	month: () => "2023-11", namespaces: () => undefined, quiet: () => undefined, challenge: () => "c".repeat(43),
};
/** 整个请求体写死的 */
const BODIES: Readonly<Record<string, (ids: Ids) => unknown>> = {
	"POST /messages/:id/reassign": (i) => ({ taskId: i.accepted }),
	"POST /tasks/:id/handoff": () => ({ to: "alice", note: "" }),
	"POST /tasks/:id/handback": () => ({ note: "" }),
	"POST /tasks/:id/watch": () => ({}),
	"POST /tasks/:id/unwatch": () => ({}),
	"POST /tasks/:id/leftovers/:leftoverId": () => ({ outcome: "kept" }),
	"POST /grants/rollback": (i) => ({ by: "unit", taskType: "feature", repo: i.repo, reason: "x" }),
	"POST /push/subscriptions": () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/mine", keys: { p256dh: VapidKeys.publicKey, auth: Buffer.alloc(16, 1).toString("base64url") }, lang: "zh" }),
	"POST /recalls/:id": (i) => ({ taskId: i.recallTask, action: "fine" }),
	"POST /tasks/:id/merge": (i) => ({ into: i.draft }),
	"POST /baselines": (i) => ({ project: i.project, format: "csv", content: "id,proposed_at,released_at,size,escaped_defects,hours_dev,hours_pm\nZ,2023-01-01,2023-01-11,S,0,10,2" }),
	"POST /projects/:id/import/requirements": () => ({ file: "a.csv", format: "csv", text: "id,title\n1,x" }),
	"POST /outside-time": (i) => ({ project: i.project, taskId: i.review, role: "qa", hours: 1, source: "self" }),
	"POST /admin/webhooks": (i) => ({ url: "https://hooks.example.com/mine", events: ["task.created"], projects: [i.project] }),
	"POST /devices/push": () => ({ token: "ExponentPushToken[abcdefghij]", lang: "zh" }),
	"POST /runners/runs/:runId/events": () => ({ seq: 0, events: [{ kind: "progress", text: "x" }] }),
	"POST /runners/runs/:runId/result": () => ({ outcome: { kind: "aborted" } }),
	"POST /runners/runs/:runId/upload": () => ({ commit: "a".repeat(40), offset: 0, data: "eA==" }),
	"POST /runners/runs/:runId/history": () => ({ have: [] }),
	"POST /runners/runs/:runId/workspace": () => ({}),
	"POST /runners/hello": () => ({ machine: "mine", agents: [{ id: "claude", name: "Claude Code", kind: "claude" }] }),
	"POST /remote": () => ({ mode: "off" }),
	"POST /projects/:id/templates/:taskType": () => ({ name: "x", criteria: [{ text: "x", check: "human" }], constraints: [], subtasks: [] }),
	"POST /template-proposals/:id/confirm": () => ({}),
	"POST /tasks/:id/executor": () => ({ executor: { agent: "exec" }, reason: "x" }),
	"POST /tasks/:id/confirm": () => ({ expectedVersion: 1 }),
};

/** 说「存在但不行」的 400：校验已经过了，是业务上拒绝，和瞎编的一样就行 */
const REFUSED: Readonly<Record<string, string>> = {
	"POST /memories/erase-mine": "要重输自己的名字才执行；真执行时只动自己租户里自己的，见 tests/tna-memory-ownership.test.ts",
	"POST /tokens": "只能选自己所在的项目", "POST /grants": "仓库不在这个团队里", "POST /admin/webhooks": "项目不在这个团队里",
};
/** 每次回答都不同（随机码、每调一次多一条审计），或者调一次就把自己注销了：只查有没有带出别人的内容 */
const VARIES: Readonly<Record<string, string>> = {
	"POST /devices/pairings": "随机配对码", "POST /runners/enroll": "随机凭证", "POST /admin/export": "导出一次多一条审计", "POST /runners/leave": "第二次凭证已经作废",
};
/** 对照里甲自己来也说「不存在」的，写明为什么 */
const CONTROL_404: Readonly<Record<string, string>> = {};

/** 这些表里没有甲的数据，以及为什么不要紧（列都带租户，语句由 tests/tna-isolation-sql.test.ts 逐条查） */
const NO_DATA: Readonly<Record<string, string>> = {
	tna_orch_compare_calls: "每个租户每天问过几次模型，只有计数；测试里不配模型",
	tna_int_state: "同步到哪了；测试里不联网", memory_corrections: "只计数，不出接口", memory_erased: "删除留痕，只在删除时查", memory_kept: "只记「看过，留着」", memory_notices_done: "只记哪条提醒处理过", memory_outdated: "只记哪条记忆过时，跟着记忆走",
	memory_purge: "待清的附件，后台用", memory_removals: "跟着清单走，清单取不到就取不到它", memory_restatements: "只计数", review_themes: "只用来攒次数，攒够了出提议；提议有数据",
	tna_api_idem: "幂等账本，键里带操作者", tna_orch_idem: "幂等账本", tna_orch_outcomes: "旧表，不再读写；结果记在 review_outcomes", tna_task_idem: "幂等账本", tna_api_schedules: "定时触发记到哪了", tna_orch_approvals: "跟着决定走，决定有数据", tna_orch_commands: "沙箱里跑过的命令，进轨迹；轨迹有数据",
	tna_orch_green: "哪些检查在哪个提交上过了，只用来少跑一次", tna_orch_known_red: "哪些检查开工前就不过、谁说不靠它判断；结论写进任务的未验证项，任务有数据",
	tna_orch_journal: "执行中的动作，恢复时用", tna_orch_released: "清掉了哪些工作区", tna_task_deps: "跟着任务走", tna_task_memory: "任务与记忆的对应，进清单；清单有数据", tna_template_usage: "模板有没有原样用，只计数",
};
const fake = (ids: Ids): Ids => Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, k === "version" ? v : k === "connection" ? "repo:nope" : k === "project" ? "nopeproj" : k === "repo" ? "noperepo" : `${v.split("_")[0]}_nope`])) as unknown as Ids;

function sample(schema: JsonSchema, key: string, ids: Ids): unknown {
	if (Object.hasOwn(VALUES, key)) return VALUES[key]!(ids);
	const ref = Object.hasOwn(FIELDS, key) ? ids[FIELDS[key]!] : undefined;
	switch (schema.type) {
		case "object": {
			const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
			return Object.fromEntries(Object.entries(props).map(([k, s]) => [k, sample(s, k, ids)]).filter(([, v]) => v !== undefined));
		}
		case "array": return [sample(schema.items as JsonSchema, key, ids)];
		case "integer": case "number": return schema.minimum ?? 0;
		case "boolean": return true;
		case "string": return (schema.enum as string[] | undefined)?.[0] ?? ref ?? (schema.pattern ? "a".repeat(40) : "x".repeat(Math.max(1, Number(schema.minLength ?? 1))));
		default: return undefined;
	}
}

const uses = (r: Route, ids: Ids, with_: (ids: Ids) => unknown): boolean => JSON.stringify(with_(ids)) !== JSON.stringify(with_(fake(ids)));
const bodyOf = (r: Route, ids: Ids): unknown => BODIES[nameOf(r)]?.(ids) ?? (r.body ? sample(jsonSchemaOf(r.body).json, "", ids) : undefined);

/** 路径里的参数换成编号 */
function pathOf(r: Route, ids: Ids): string {
	const parts = r.path.split("/");
	return parts.map((part, i) => {
		if (!part.startsWith(":")) return part;
		const special = PATHS[nameOf(r)]?.[part];
		const key = special ?? PARAMS[`${parts[i - 1]}/${part}`];
		assert.ok(key, `${nameOf(r)} 的 ${part} 不知道指哪一类东西：在 PARAMS 里登记，并在 tests/fixtures/tna-two-tenants.ts 里给甲造一个`);
		return encodeURIComponent(typeof key === "string" ? ids[key] : key[0]!);
	}).join("/");
}
function queryOf(r: Route, ids: Ids): string {
	const q = new URLSearchParams();
	for (const [key, schema] of Object.entries(r.query ?? {})) {
		if (!Object.hasOwn(FIELDS, key)) continue;
		const own = PATHS[nameOf(r)]?.[key];
		q.set(key, own ? ids[own] : String(sample(jsonSchemaOf(schema).json, key, ids) ?? ids[FIELDS[key]!]));
	}
	const s = q.toString();
	return s ? `?${s}` : "";
}
const hasParam = (r: Route) => r.path.includes("/:");
/** 编号本身不算差别 */
const strip = (reply: Reply, ids: Ids) => {
	let { text } = reply;
	for (const v of Object.values(ids)) if (v.length > 3) text = text.replaceAll(v, "ID");
	// 新建出来的编号每次不同；甲的编号（_ta）不在这里抹掉
	return `${reply.status} ${text.replace(/_tb\d+x/g, "_NEW")}`;
};

/** 不在路由表里的地址，以及它们为什么不会跨租户 */
const OUTSIDE: Readonly<Record<string, string>> = {
	hooks: "租户和项目写在配置里，按来源自己的密钥验签；tests/tna-api-triggers.test.ts", "/mcp": "只认访问令牌，走同一张路由表；上面逐个工具测过", SANDBOX_PREFIX: "一次发放、限时、猜不到的地址，发放时已经按租户查过",
	"/auth/hello": "认服务器用；设备在不在，回答的样子一样；tests/tna-devices.test.ts", "/auth/device": "凭一次性配对码换凭证；租户在发码时就定了", "/auth/cli": "凭一次性码加验证串换会话",
	"/auth/config": "只说有没有配登录", "/auth/oidc/login": "跳去登录", "/auth/oidc/callback": "租户只从验签后的身份来；tests/tna-enterprise-oidc.test.ts", "/healthz": "只回 ok",
};

const changedTables = (x: Record<string, unknown[]>, y: Record<string, unknown[]>): string[] => Object.keys(x).filter((t) => JSON.stringify(x[t]) !== JSON.stringify(y[t]));
function diff(x: string, y: string): string {
	let i = 0;
	while (i < x.length && x[i] === y[i]) i++;
	return `${x.slice(Math.max(0, i - 60), i + 120)} ⇒ ${y.slice(Math.max(0, i - 60), i + 120)}`;
}

describe("租户隔离：接口层", () => {
	let w: World;
	let a: Ids;
	let b: Ids;
	/** 甲的私有项目那一份 */
	let secret: Ids;
	let routes: Route[];
	const before_: Record<string, string> = {};
	const after_: Record<string, string> = {};
	const me = "olivia:t2";

	/** 乙能读的每一条，带查询和不带查询的都读 */
	const readAll = async (into: Record<string, string>) => {
		for (const r of routes) {
			if (r.method !== "GET" || nameOf(r) === STREAM) continue;
			const path = pathOf(r, b);
			for (const p of new Set([path, `${path}${queryOf(r, b)}`, ...(r.query && Object.hasOwn(r.query, "all") ? [`${path}?all=1`] : [])])) {
				const out = await w.call(me, "GET", p);
				into[`${nameOf(r)} ${p}`] = `${out.status} ${out.text}`;
			}
		}
	};

	before(async () => {
		w = await twoTenants();
		routes = [...w.server.routes];
		b = { ...await w.seed("t2"), version: "1" };
		await readAll({});
		await readAll(before_);
		const web = await w.seed("t1");
		const own = await w.seed("t1", PRIVATE);
		// 项目名两边相同的那份更容易串；项目和仓库编号要用乙没有的，不然分不清是谁的
		a = { ...web, project: own.project, repo: own.repo, connection: own.connection, version: "1" };
		secret = { ...own, version: "1" };
		await readAll(after_);
	});
	after(() => w.close());

	test("每条路由的编号都认得、请求体都生成得出来", () => {
		assert.ok(routes.length > 120, `只有 ${routes.length} 条`);
		for (const r of routes) {
			pathOf(r, a);
			const body = bodyOf(r, a);
			if (r.body) assert.doesNotThrow(() => r.body!(body, ""), `${nameOf(r)} 的请求体要在 BODIES 里写一份`);
		}
	});

	test("每张租户表里都有甲的数据，否则下面是空转", () => {
		const empty = Object.entries(w.rows("t1")).filter(([, rows]) => rows.length === 0).map(([t]) => t);
		assert.deepEqual(empty.filter((t) => !Object.hasOwn(NO_DATA, t)), []);
	});

	test("甲放进来之后，乙的每条读接口一个字都不变", () => {
		assert.ok(Object.keys(before_).length >= 60);
		const changed = Object.keys(before_).filter((k) => before_[k] !== after_[k]);
		assert.deepEqual(changed.map((k) => [k, diff(before_[k]!, after_[k]!)]), []);
		for (const [k, text] of Object.entries(after_)) assert.doesNotMatch(text, LEAK, k);
		// 乙自己的确实都读得到
		assert.deepEqual(Object.entries(after_).filter(([k, v]) => !v.startsWith("200") && !Object.keys(CONTROL_404).some((x) => k.startsWith(`${x} `))).map(([k, v]) => `${k} → ${v.slice(0, 120)}`), []);
	});

	/** 以 who 的身份：甲的编号和瞎编的编号，回答要一样 */
	async function probe(who: (r: Route) => Who, ids: Ids, own: Ids | undefined, leak: RegExp): Promise<string[]> {
		const bad: string[] = [];
		const none = fake(ids);
		for (const r of [...routes].sort((x, y) => Number(x.path === "/runners/leave") - Number(y.path === "/runners/leave"))) {
			const name = nameOf(r);
			if (name === STREAM) continue;
			const cases: [string, Ids, Ids][] = [["编号", ids, none]];
			// 自己的东西上夹带别人的编号（合并到别人的任务、引用别人的记忆……）
			if (own && hasParam(r) && uses(r, ids, (i) => bodyOf(r, i))) cases.push(["夹带", ids, none]);
			for (const [kind, real, made] of cases) {
				const at = (i: Ids) => `${pathOf(r, kind === "夹带" ? own! : i)}${queryOf(r, i)}`;
				const missing = await w.call(who(r), r.method, at(made), bodyOf(r, made));
				const got = await w.call(who(r), r.method, at(real), bodyOf(r, real));
				const where = `${name}（${kind}）`;
				if (leak.test(strip(got, real))) bad.push(`${where} 带出了甲的内容：${got.text.slice(0, 300)}`);
				if (!Object.hasOwn(VARIES, name) && strip(got, real) !== strip(missing, made)) bad.push(`${where} 和不存在的不一样：${strip(got, real).slice(0, 200)} ≠ ${strip(missing, made).slice(0, 200)}`);
				if (got.status === 400 && !Object.hasOwn(REFUSED, name)) bad.push(`${where} 请求没过校验，等于没测：${got.text.slice(0, 200)}`);
				if (got.status >= 500) bad.push(`${where} ${got.status} ${got.text.slice(0, 200)}`);
			}
		}
		return bad;
	}

	const asRunner = (tenant: "t1" | "t2", person: Who) => (r: Route) => (r.path.startsWith("/runners/") && r.path !== "/runners/enroll" ? w.runner[tenant] : person);

	test("同一个团队里没有权限的人：拿到编号也和不存在一样", async () => {
		const mine = (rows: Record<string, unknown[]>) => Object.fromEntries(Object.entries(rows).map(([t, all]) => [t, all.filter((row) => Object.values(secret).some((v) => v.length > 3 && JSON.stringify(row).includes(`"${v}"`)))]));
		const before = mine(w.rows("t1"));
		assert.deepEqual(await probe(() => "wendy:t1", secret, undefined, /SECRET/), []);
		assert.deepEqual(changedTables(before, mine(w.rows("t1"))), []);
	});

	test("别的租户的管理员：每条路由拿甲的编号去打，和不存在一样，甲的数据一行不动", async () => {
		const before = w.rows("t1");
		const logged = w.logs.length;
		assert.deepEqual(await probe(asRunner("t2", me), a, b, LEAK), []);
		assert.deepEqual(changedTables(before, w.rows("t1")), []);
		assert.doesNotMatch(w.logs.slice(logged).join("\n"), LEAK);
	});

	test("甲接进来的机器：乙选不中，说法和没有这个 agent 一样", async () => {
		const id = "claude-at-canary-laptop";
		assert.ok(w.app.agents("t1").some((x) => x.id === id));
		const pick = async (agent: string) => { const out = await w.call(me, "POST", `/tasks/${b.running}/executor`, { executor: { agent }, reason: "换" }); return `${out.status} ${out.text.replaceAll(agent, "AGENT")}`; };
		assert.equal(await pick(id), await pick("claude-at-nowhere"));
		// 契约模板里也写不进去；换成自己有的就能存
		const save = async (agent: string) => {
			const part = (key: string) => ({ key, repo: "site", goal: key, criteria: [0], dependsOn: [], executor: { agent } });
			const out = await w.call(me, "POST", "/projects/web/templates/feature", { name: "x", criteria: [{ text: "x", check: "human" }], constraints: [], subtasks: [part("a"), part("b")] });
			return `${out.status} ${out.text.replaceAll(agent, "AGENT")}`;
		};
		assert.match(await save("exec"), /^200 /);
		assert.match(await save(id), /^400 .*没有配置这个 agent/);
		assert.equal(await save(id), await save("claude-at-nowhere"));
		// 起草契约时给模型看的名单也一样
		const { draft } = w.h;
		const offered: string[] = [];
		w.h.draft = (r) => { offered.push(...(r.agents ?? []).map((x) => x.id)); return draft(r); };
		await w.call(me, "POST", "/messages", { text: "看看名单", project: "web" });
		await w.h.until(() => offered.length > 0, "起草");
		w.h.draft = draft;
		assert.ok(offered.includes("exec") && !offered.includes(id), offered.join());
		// 确认契约时的三处也一样：整份交给谁、某个子任务交给谁、几个 agent 同时做
		const { version } = (await w.call(me, "GET", `/tasks/${b.draft}`)).body.task;
		const confirm = async (agent: string, input: (executor: { agent: string }) => object) => { const out = await w.call(me, "POST", `/tasks/${b.draft}/confirm`, { expectedVersion: version, ...input({ agent }) }); return `${out.status} ${out.text.replaceAll(agent, "AGENT")}`; };
		const part = (key: string, executor: object) => ({ key, goal: key, repo: "site", criteriaIds: [], dependsOn: [], executor });
		for (const input of [(executor: object) => ({ executor }), (executor: object) => ({ subtasks: [part("a", executor), part("b", executor)] }), (executor: object) => ({ rivals: [executor, { agent: "exec" }] })]) {
			assert.match(await confirm(id, input), /^400 .*没有配置这个 agent/);
			assert.equal(await confirm(id, input), await confirm("claude-at-nowhere", input));
		}
		// 契约里已经写着甲那台的（换过数据、手改过库）：当它不在，不带出它用什么模型；自己那台照样认得
		// 上面打 /runners/leave 时乙那台已经走了，凭证也作废了：重新接进来
		const { credential } = (await w.call(me, "POST", "/runners/enroll", { name: "again" })).body;
		assert.equal((await w.call(credential, "POST", "/runners/hello", { machine: "plain-laptop", agents: [{ id: "claude", name: "Claude Code", kind: "claude", model: "plain-model", models: ["plain-model", "plain-big"] }] })).status, 200);
		const ran = (agent: string) => w.app.core.executorOf({ tenantId: "t2", project: "web", contract: { executor: { agent } } } as never);
		assert.deepEqual(ran(id), { agent: id, label: id, remote: true });
		assert.deepEqual(ran("claude-at-plain-laptop"), { agent: "claude-at-plain-laptop", model: "plain-model", label: "claude-at-plain-laptop/plain-model", remote: true });
		const own = { id: "claude-at-plain-laptop", name: "Claude Code @ plain-laptop", model: "plain-model", models: ["plain-model", "plain-big"], default: false };
		assert.deepEqual((await w.call(me, "GET", "/me")).body.agents, [{ id: "exec", name: "本机 agent", model: "exec-model", default: true }, own]);
		const was = w.h.clock.at;
		w.h.clock.at += 60_000;
		const later = w.app.agents("t2");
		w.h.clock.at = was;
		assert.deepEqual(later[1], { ...own, offline: true }, "那台机器一分钟没来问过");
		// 哪怕上层漏了，执行端也不收，也不说出那台机器叫什么
		const refuse = async (agent: string) => { const run = w.hub.start({ runId: `x-${agent}`, sessionRef: "x", tenantId: "t2", agent } as never, { onProgress() {} } as never); const out = await Promise.race([run.result, new Promise((done) => setTimeout(done, 1000, "收下了"))]); return JSON.stringify(out).replaceAll(agent, "AGENT"); };
		assert.equal(await refuse(id), await refuse("claude-at-nowhere"));
	});

	test("上下文清单按执行者的驱动类型读仓库里的说明文件：认的是交给它做的那个 agent", () => {
		const core = {
			visibleProjects: () => [], agents: () => [{ id: "other", kind: "codex" }, { id: "exec", kind: "claude" }], sys: () => ({}), sessionOf: () => "s",
			settings: { agentTools: true, repoCheckout: () => ({}) }, memory: { compileFor: (_: unknown, __: unknown, run: unknown) => run },
		};
		const task = { id: "t", tenantId: "t2", intent: { goal: "x" }, ownership: { delegator: "olivia" } };
		const run = compileManifest(core as never, task as never, "r", "site", { agent: "exec", label: "exec", remote: false }) as unknown as { checkout: { agent: string } };
		assert.equal(run.checkout.agent, "claude");
	});

	test("接进来的机器拿别的租户的运行来问：在跑、刚结束、已收下，都和没有这个编号一样", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "tna-hub-"));
		const clock = { at: 1_700_000_000_000 };
		const hub = new RunnerHub({ stateDir: dir, workspaceRoot: dir, repos: {}, git: () => ({}) as never, pollMs: 5, now: () => clock.at });
		t.after(async () => { await hub.close(); rmSync(dir, { recursive: true, force: true }); });
		const join_ = (key: string, tenantId: string) => {
			const caller: RunnerCaller = { key, tenantId, owner: "olivia" };
			return { caller, agent: hub.hello(caller, { machine: key, agents: [{ id: "claude", name: "C", kind: "claude" }] }).agents[0]!.id };
		};
		const [mine, sibling, theirs] = [join_("one", "t1"), join_("two", "t1"), join_("three", "t2")];
		const start = (runId: string) => hub.start({ runId, sessionRef: runId, tenantId: "t1", taskId: "x", repo: "site", prompt: "x", agent: mine.agent } as never, { onProgress() {}, onUsage() {}, onStep() {} } as never);
		const [live, ended] = [start("live"), start("ended")];
		void live;
		await ended.abort();
		start("kept");
		await hub.poll(mine.caller, { running: [] });
		assert.deepEqual(await hub.result(mine.caller, "kept", { kind: "aborted" }), {});

		const ask = async (caller: RunnerCaller, runId: string) => ({
			events: hub.events(caller, runId, 0, []), upload: hub.upload(caller, runId, "a".repeat(40), 0, Buffer.alloc(0)), result: await hub.result(caller, runId, { kind: "aborted" }),
			gone: (await hub.poll(caller, { running: [runId] })).gone.length,
		});
		for (const at of [0, 120_000]) {
			clock.at += at;
			// 刚重启的一分钟里没听过的先回「等等」，过了就回「不认了」
			const unknown = await ask(theirs.caller, "nope");
			assert.deepEqual(unknown.events, at ? { gone: true } : { retry: true });
			for (const runId of ["live", "ended", "kept"]) assert.deepEqual(await ask(theirs.caller, runId), unknown, `${runId}，过了 ${at} 毫秒`);
			// 对照：同一个团队的另一台，问得出来
			for (const runId of ["live", "ended", "kept"]) assert.deepEqual((await ask(sibling.caller, runId)).events, { gone: true }, runId);
			assert.equal((await ask(sibling.caller, "live")).gone, 1);
			assert.deepEqual((await ask(mine.caller, "kept")).result, {});
		}
	});

	test("对照：换成甲自己来，这些编号都是真的", async () => {
		const missing: string[] = [];
		const order = (r: Route) => (r.method === "GET" ? 0 : r.method === "DELETE" || /revoke|leave|\/session/.test(r.path) ? 3 : /\/result$/.test(r.path) ? 2 : 1);
		for (const r of routes.filter((x) => hasParam(x)).sort((x, y) => order(x) - order(y))) {
			const out = await w.call(asRunner("t1", "olivia:t1")(r), r.method, `${pathOf(r, a)}${queryOf(r, a)}`, bodyOf(r, a));
			// 接进来的机器问一个不归它的运行，回答是 200「不认了」
			const gone = out.status === 404 || /^\{"(gone|retry)":true\}$/.test(out.text);
			if (gone !== Object.hasOwn(CONTROL_404, nameOf(r))) missing.push(`${nameOf(r)} → ${out.status} ${out.text.slice(0, 160)}`);
		}
		assert.deepEqual(missing, []);
	});

	test("事件流：甲那边有动静，乙的流里没有；自己的照样收得到", async () => {
		const stop = new AbortController();
		const res = await fetch(`${w.base}/api/v1/stream`, { headers: { authorization: `Bearer ${me}` }, signal: stop.signal });
		assert.equal(res.status, 200);
		const reader = res.body!.getReader();
		assert.equal((await w.call("olivia:t1", "POST", `/tasks/${a.running}/comments`, { text: `${CANARY} 流里的评论` })).status, 200);
		assert.equal((await w.call(me, "POST", `/tasks/${b.running}/comments`, { text: "自己的评论" })).status, 200);
		let seen = "";
		while (!seen.includes(b.running)) {
			const { value, done } = await reader.read();
			assert.equal(done, false, "流不该自己断");
			seen += Buffer.from(value!).toString("utf8");
		}
		stop.abort();
		assert.doesNotMatch(seen, LEAK);
	});

	test("MCP：每个工具拿甲的编号去调，和不存在一样", async () => {
		const { secret: token } = (await w.call(me, "POST", "/tokens", { kind: "personal", name: "mcp", scopes: ["read", "delegate", "review"], days: 1 })).body;
		assert.ok(token);
		const rpc = async (name: string, args: unknown) => {
			const res = await fetch(`${w.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
			return { status: res.status, text: await res.text(), body: undefined };
		};
		const before = w.rows("t1");
		for (const tool of TOOLS) {
			const args = (ids: Ids) => ({ ...sample(tool.inputSchema, "", ids) as object, ...(tool.name === "resolve_decision" ? { task_id: ids.deciding, option: 0 } : {}), ...(tool.name === "list_tasks" ? { state: "running" } : {}) });
			const missing = await rpc(tool.name, args(fake(a)));
			const got = await rpc(tool.name, args(a));
			assert.equal(got.status, 200, tool.name);
			assert.doesNotMatch(got.text, LEAK, tool.name);
			assert.doesNotMatch(got.text, /缺少参数|不合法|不认识/, `${tool.name} 的参数没生成对，等于没测`);
			assert.equal(strip(got, a), strip(missing, fake(a)), tool.name);
		}
		assert.deepEqual(changedTables(before, w.rows("t1")), []);
	});

	test("令牌没列出的路由都进不去；接活机器的凭证只能领活交活", async () => {
		const { secret: token } = (await w.call(me, "POST", "/tokens", { kind: "personal", name: "deny", scopes: ["read", "delegate", "review"], days: 1 })).body;
		const { credential } = (await w.call(me, "POST", "/runners/enroll", { name: "deny" })).body;
		for (const r of routes) {
			const at = `${pathOf(r, b)}`;
			if (!Object.hasOwn(TOKEN_ROUTES, nameOf(r))) assert.equal((await w.call(token, r.method, at, bodyOf(r, b))).status, 403, `令牌 ${nameOf(r)}`);
			if (!r.path.startsWith("/runners/")) assert.equal((await w.call(credential, r.method, at, bodyOf(r, b))).status, 403, `接活凭证 ${nameOf(r)}`);
		}
		const names = new Set(routes.map(nameOf));
		assert.deepEqual(Object.keys(TOKEN_ROUTES).filter((k) => !names.has(k)), []);
	});

	test("出站 webhook：甲的事件只进甲的订阅", async () => {
		w.sent.length = 0;
		for (const who of ["olivia:t1", me]) assert.equal((await w.call(who, "POST", "/messages", { text: "出站", project: "web" })).status, 200);
		await w.server.enterprise.outbound.tick();
		const mine = w.sent.filter((x) => x.url.endsWith("/plain"));
		assert.ok(mine.length > 0 && w.sent.length > mine.length, "两边都该发出去");
		for (const { url, body } of w.sent) {
			const tenantId = url.includes(CANARY) ? "t1" : "t2";
			const { id } = (JSON.parse(body) as { task: { id: string } }).task;
			assert.ok(w.app.store.find({ tenantId, actor: { kind: "system", id: "test" } }, id), `${url} 收到了别的租户的 ${id}`);
		}
	});

	test("只给甲用的出站主机：乙看不见，用起来和没列的主机一样", async () => {
		assert.deepEqual((await w.call("olivia:t1", "GET", "/admin/webhooks")).body.hosts, ["hooks.example.com", "canary.example.com"]);
		assert.deepEqual((await w.call(me, "GET", "/admin/webhooks")).body.hosts, ["hooks.example.com"]);
		const add = async (who: Who, host: string) => { const out = await w.call(who, "POST", "/admin/webhooks", { url: `https://${host}/x`, events: ["task.created"] }); return `${out.status} ${out.text}`; };
		assert.equal(await add(me, "canary.example.com"), await add(me, "nowhere.example.com"));
		assert.match(await add("olivia:t1", "canary.example.com"), /^200 /);
		// 名单后来收窄了：乙的旧订阅还指着那台主机，投递时再查一次，不发
		const { subscription } = (await w.call(me, "POST", "/admin/webhooks", { url: "https://hooks.example.com/moved", events: ["task.created"] })).body;
		w.db.run("UPDATE tna_outbound_subs SET url='https://canary.example.com/moved' WHERE tenant_id='t2' AND id=?", subscription.id);
		w.sent.length = 0;
		for (const who of ["olivia:t1", me]) assert.equal((await w.call(who, "POST", "/messages", { text: "名单收窄", project: "web" })).status, 200);
		await w.server.enterprise.outbound.tick();
		assert.deepEqual(w.sent.map((x) => x.url).filter((url) => url.startsWith("https://canary.")), ["https://canary.example.com/x"]);
		assert.equal((await w.call(me, "GET", "/admin/deliveries")).body.deliveries.find((d: { subscriptionId: string }) => d.subscriptionId === subscription.id).lastResult, "这个主机不在允许的名单里");
	});

	test("同一个浏览器换了团队登录：旧团队不再往这台设备推", async () => {
		const body = { endpoint: "https://fcm.googleapis.com/fcm/send/shared", keys: { p256dh: VapidKeys.publicKey, auth: Buffer.alloc(16, 1).toString("base64url") }, lang: "zh" };
		const devicesOf = async (who: Who) => (await w.call(who, "POST", "/push/test")).body.devices as number;
		const was = await devicesOf("olivia:t1");
		assert.ok(was > 0, "旧团队别的设备要还在");
		assert.equal((await w.call("olivia:t1", "POST", "/push/subscriptions", body)).status, 200);
		assert.equal(await devicesOf("olivia:t1"), was + 1);
		assert.equal((await w.call(me, "POST", "/push/subscriptions", body)).status, 200);
		assert.equal(await devicesOf("olivia:t1"), was);
	});

	test("整个服务的接口耗时：不止一个租户时，管理员也看不到", async () => {
		const out = await w.call(me, "GET", "/observability");
		assert.equal(out.status, 200);
		assert.equal(out.body.api, undefined);
	});

	test("只有一个租户时照旧：管理员看得到接口耗时，普通成员看不到；演示令牌看得到", async (t) => {
		const seen = async (who: string, demo = false) => {
			const h = await apiHarness({ tenants: API_TENANTS.slice(0, 1), ...(demo ? { auth: DEMO } : {}) });
			t.after(() => h.close());
			const out = await h.call(who, "GET", "/observability", undefined, demo && DEMO.mode === "demo" ? { headers: { authorization: `Bearer ${DEMO.token}`, "x-actor": who } } : {});
			assert.equal(out.status, 200);
			return out.body.api !== undefined;
		};
		assert.deepEqual([await seen("root"), await seen("alice"), await seen("alice", true)], [true, false, true]);
	});

	test("正在用的名额只数自己租户的，总数照给", async () => {
		const read = async (who: Who, path: string) => (await w.call(who, "GET", path)).body.slots;
		const total = w.app.slots().total;
		const running = (tenantId: string) => [...w.app.core.drivers.values()].filter((d) => !d.parked && d.tenantId === tenantId).length;
		assert.ok(running("t1") > 0 && running("t2") > 0, "两边都要有在跑的");
		for (const path of ["/cockpit", "/observability"]) for (const tenantId of ["t1", "t2"]) assert.deepEqual(await read(`olivia:${tenantId}`, path), { used: running(tenantId), total }, `${tenantId} ${path}`);
	});

	test("路由表之外的地址就这几个：多了一个就要来说明它怎么隔离", () => {
		const source = readFileSync(new URL("../src/tna/api/server.ts", import.meta.url), "utf8");
		const found = new Set([...source.matchAll(/(?:path|url\.pathname) === "(\/[^"]*)"|\^\\\/(hooks)\\\/|startsWith\((SANDBOX_PREFIX)\)/g)].map((m) => m[1] ?? m[2] ?? m[3]!));
		assert.deepEqual([...found].sort(), Object.keys(OUTSIDE).sort());
	});
});
