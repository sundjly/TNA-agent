/**
 * 同一台服务器上的两个租户，给隔离守卫用（tests/tna-isolation-api.test.ts）。
 * 全是真实的：TnaApp、接口、令牌、设备、接入的机器、外部集成；只有执行端和联网是假的。
 *
 * 两边故意长得一样：同名的人、同名的项目和仓库。漏掉一个租户条件，就会串到对方那一行。
 * 甲（t1）的每段正文都带 CANARY，每个编号都带 _ta；乙看到的任何东西里都不该有这两样。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerHub } from "../../src/tna/agents/runner-hub.ts";
import type { WorkspaceGit } from "../../src/tna/orchestrator/workspace-git.ts";
import { createDevices, createTnaServer, type TnaServer } from "../../src/tna/api/server.ts";
import { TnaDb } from "../../src/tna/db.ts";
import { Integrations } from "../../src/tna/integrations/service.ts";
import type { ProjectConfig, TenantConfig } from "../../src/tna/orchestrator/commands.ts";
import type { TnaApp } from "../../src/tna/orchestrator/app.ts";
import { ORIGIN, PRODUCTION } from "../tna-api-fixture.test.ts";
import { as, type FakeRun, hang, type Harness, harness, reportText } from "./tna-fakes.ts";
import { PushService } from "../../src/tna/push/service.ts";
import { generateVapidKey, vapidFrom } from "../../src/tna/push/webpush.ts";
import { VapidKeys } from "./tna-push-keys.ts";

export const CANARY = "CANARY";
/** 甲的私有项目里的正文；同一个团队里没有权限的人不该看到 */
export const SECRET = "CANARY_SECRET";
/** 甲的私有项目：同一个团队里只有 olivia、alice 看得见 */
export const PRIVATE = "canaryproj";

const project = (id: string, repo: string, members: string[]): ProjectConfig => ({
	id, name: id, owners: ["olivia"], members, aliases: [], repos: [{ id: repo, name: repo, checks: [{ id: "test", label: "单测", command: "npm test" }] }],
	taskTypes: ["bug-fix", "feature"], defaults: { budget: { timeMin: 60, costUsd: 5, interrupts: 20 }, autonomy: "L3" }, maxAutonomy: "L4",
});
export const TENANTS: TenantConfig[] = [
	{ id: "t1", admins: ["olivia"], projects: [project("web", "site", ["alice", "wendy"]), project(PRIVATE, "canaryrepo", ["alice"])] },
	{ id: "t2", admins: ["olivia"], projects: [project("web", "site", ["alice", "wendy"])] },
];

/** 一个租户的一个项目里，每一类资源各一个 */
export interface Seeded {
	project: string; repo: string;
	/** 待审阅、等决定、还没确认、已验收、正在跑、取消了还有事要收拾 */
	review: string; deciding: string; draft: string; accepted: string; running: string; cancelled: string;
	request: string; artifact: string; evidence: string; comment: string; step: string; message: string;
	memory: string; proposed: string; notice: string; supersession: string; ask: string; manifest: string; recall: string; recallTask: string; proposal: string; templateProposal: string; skill: string;
	note: string; token: string; device: string; webhook: string; delivery: string; outside: string; connection: string; run: string;
}
export interface Reply { status: number; text: string; body: any }
/** 谁在问：`olivia:t2`（登录的人），或一份令牌、设备凭证 */
export type Who = string;

export interface World {
	h: Harness; app: TnaApp; db: TnaDb; server: TnaServer; hub: RunnerHub; base: string; logs: string[];
	call(who: Who, method: string, path: string, body?: unknown): Promise<Reply>;
	seed(tenantId: "t1" | "t2", project?: string): Promise<Seeded>;
	/** 发出去的出站 webhook；server.enterprise.outbound.tick() 才会发 */
	sent: { url: string; body: string }[];
	/** 接进来的机器的凭证，每个租户一份 */
	runner: Record<"t1" | "t2", string>;
	/** 某个租户在每张租户表里的全部行 */
	rows(tenantId: string): Record<string, unknown[]>;
	close(): Promise<void>;
}

export async function twoTenants(): Promise<World> {
	const dir = mkdtempSync(join(tmpdir(), "tna-two-"));
	// 刚过月初：规模抽查只抽过去的月份，往回拨一分钟就够，不会惊动另一边正在跑的任务
	const clock = { at: Date.UTC(2023, 10, 1, 0, 0, 30), now() { return this.at; } };
	let phase = "tb";
	let n = 0;
	const db = new TnaDb(join(dir, "two.db"), { clock, newId: (p) => `${p}_${phase}${++n}x` });
	// 名单和 src/tna/main.ts 里一样现算
	let hub: RunnerHub | undefined;
	const h = harness({
		db, tenants: TENANTS, agentTools: true, autonomy: "L3",
		agents: { default: "exec", get list() { return [{ id: "exec", name: "本机 agent", model: "exec-model" }, ...(hub?.catalog() ?? [])]; } },
	});
	h.db.close();
	h.db = db;
	h.clock = clock;
	const { app } = h;
	const logs: string[] = [];
	const sent: World["sent"] = [];
	const devices = createDevices(db, PRODUCTION);
	// 每个工作区都是空的：接进来的机器领得到就行
	const git = {
		withSnapshot: (_: string, use: (snapshot: { keep(dir: string): string }) => unknown) => use({ keep: (dir) => execFileSync("git", ["-C", dir, "mktree"], { input: "", encoding: "utf8" }).trim() }),
		session: () => ({}), baseBundle: async () => undefined,
	} as unknown as WorkspaceGit;
	hub = new RunnerHub({
		stateDir: join(dir, "hub"), workspaceRoot: join(dir, "ws"), repos: {}, git: () => git, usable: (key) => devices.usable(key), pollMs: 20, now: () => clock.at,
	});
	const site = (tenantId: string, projectId: string, repo: string) => ({ tenantId, project: projectId, repo, source: dir, github: { repo: `acme/${tenantId === "t1" ? CANARY : "site"}`, token: "x".repeat(20), apiUrl: "http://127.0.0.1:9" } });
	const integrations = new Integrations(app, { config: { publicUrl: ORIGIN, repos: [site("t1", PRIVATE, "canaryrepo"), site("t1", "web", "site"), site("t2", "web", "site")], requirements: [] }, hooks: [] });
	// 交付由假的执行端做；真去推 GitHub 会一直失败重试，乙的收件箱自己就会变
	app.core.publisher = () => undefined;
	const push = new PushService(db, app, { vapid: vapidFrom(generateVapidKey(), "mailto:a@b.c"), includeTitle: true }, { devices, fetch: (async () => new Response(null, { status: 201 })) as unknown as typeof fetch });
	const server = createTnaServer({
		app, db, auth: PRODUCTION, tenants: TENANTS, webRoot: dir, allowedOrigins: [ORIGIN], log: (l) => logs.push(l), devices, runners: hub, integrations,
		review: { workspace: (ctx, taskId) => ({ branch: `tna/${taskId}`, path: join(dir, ctx.tenantId) }) as never, push },
		enterprise: { outbound: { hosts: ["hooks.example.com"], tenantHosts: { t1: ["canary.example.com"] }, signingKey: "k".repeat(32) }, send: async (url, body) => { sent.push({ url, body }); return 200; } },
	});
	await app.start();
	await server.listen();
	// 出站投递由测试自己走一步算一步，不在后台改数据
	await server.enterprise.outbound.stop();
	const base = `http://127.0.0.1:${server.port}`;

	const call: World["call"] = async (who, method, path, body) => {
		const res = await fetch(`${base}/api/v1${path}`, {
			method, headers: { authorization: `Bearer ${who}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await res.text();
		let parsed: unknown;
		try { parsed = JSON.parse(text); } catch { parsed = undefined; }
		return { status: res.status, text, body: parsed };
	};
	const ok = async (who: Who, method: string, path: string, body?: unknown): Promise<any> => {
		const out = await call(who, method, path, body);
		if (out.status !== 200) throw new Error(`造数据失败：${method} ${path} → ${out.status} ${out.text}`);
		return out.body;
	};
	const runner = {} as World["runner"];

	const seed: World["seed"] = async (tenantId, projectId = "web") => {
		phase = tenantId === "t1" ? "ta" : "tb";
		const machine = tenantId === "t1" ? CANARY : "plain";
		const mark = projectId === PRIVATE ? SECRET : machine;
		const me = `olivia:${tenantId}`;
		const ctx = as("olivia", tenantId);
		const sys = { tenantId, actor: { kind: "system" as const, id: "orchestrator" } };
		const { id: repo } = TENANTS.find((t) => t.id === tenantId)!.projects.find((p) => p.id === projectId)!.repos[0]!;
		const namespace = `project:${projectId}`;

		if (!runner[tenantId]) {
			runner[tenantId] = (await ok(me, "POST", "/runners/enroll", { name: `${machine}-runner` })).credential;
			await ok(runner[tenantId], "POST", "/runners/hello", { machine: `${machine}-laptop`, agents: [{ id: "claude", name: "Claude Code", kind: "claude", model: `${machine}-model` }] });
		}
		const memory = (await ok(me, "POST", "/memories", { layer: "project", namespace, content: `${mark} 登录超时的约定：重试三次`, subject: `${mark} 重试` })).memory.id;

		// 甲的第二份数据造的时候，第一份里还有一件在跑：不能等整个编排器闲下来
		const settle = () => new Promise((done) => setTimeout(done, 30));
		const until = async (id: string, state: string) => {
			await h.until(() => { const t = app.store.get(ctx, id); return t.state === state && (state !== "clarifying" || t.draft !== undefined); }, `${id} 到 ${state}`);
			await settle();
		};
		const work = async (goal: string, script: (run: FakeRun) => ReturnType<FakeRun["complete"]> | Promise<ReturnType<FakeRun["complete"]>>, kind: "task" | "requirement" = "task") => {
			h.executor.script = async (run) => {
				run.write(`src/${mark}.ts`, `export const ${mark} = 1;`);
				run.hooks.onUsage({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, costUsd: 0.1, activeMs: 1000 });
				return script(run);
			};
			const sent = await ok(me, "POST", "/messages", { text: `${mark} ${goal}`, project: projectId, kind });
			await until(sent.task.id, "clarifying");
			return { taskId: sent.task.id as string, messageId: sent.messageId as string };
		};
		const confirm = async (id: string) => {
			const task = app.store.get(ctx, id);
			await ok(me, "POST", `/tasks/${id}/confirm`, { expectedVersion: task.version, ...(task.kind === "requirement" ? { size: "M" } : {}) });
		};
		const cite = (run: FakeRun) => { const m = /\[(M\d+)\] \(/.exec(run.spec.prompt)?.[1]; return m ? { cited: [{ cite: m }] } : {}; };
		const accept = async (id: string) => {
			const { card, version } = app.card(ctx, id);
			const start = clock.at;
			clock.at += 25_000;
			await ok(me, "POST", `/tasks/${id}/accept`, { expectedVersion: version, inspected: card.mustInspect, attentionMs: 25_000 });
			clock.at = start;
			await h.until(() => db.get("SELECT 1 FROM tna_orch_delivery WHERE tenant_id=? AND status='pending'", tenantId) === undefined, "交付完");
			await settle();
		};

		// 上个月验收的（规模抽查只抽过去的月份）：学到一条记忆、拿到 PR；它读过的约定后来被作废，要回头看它
		const today = clock.at;
		clock.at -= 60_000;
		const done = await work("修复登录超时", (run) => run.complete({ ...cite(run), learned: [{ content: `${mark} 埋点一律走 track()`, subject: `${mark} 埋点` }], plan: [{ text: `${mark} 先复现` }, { text: `${mark} 再改` }, { text: `${mark} 跑单测` }] }), "requirement");
		await confirm(done.taskId);
		await until(done.taskId, "in_review");
		await accept(done.taskId);
		clock.at = today;
		const old = (await ok(me, "POST", "/memories", { layer: "project", namespace, content: `${mark} 登录超时的旧约定：不重试`, subject: `${mark} 旧重试` })).memory.id;
		const again = await work("修复登录超时第二处", (run) => run.complete(cite(run)));
		await confirm(again.taskId);
		await until(again.taskId, "in_review");
		await accept(again.taskId);
		const { recall } = await ok(me, "POST", `/memories/${old}/stale`, { was: "wrong" });

		// 待审阅
		const review = await work("改登录文案", (run) => ({ kind: "completed", finalText: reportText({ ...cite(run), changeGroups: [{ intent: `${mark} 实现`, summary: `${mark} 改动`, files: [`src/${mark}.ts`] }] }) }));
		await confirm(review.taskId);
		await until(review.taskId, "in_review");
		const { commentId } = await ok(me, "POST", `/tasks/${review.taskId}/comments`, { text: `${mark} 评论` });
		// 等决定
		const ask = await work("选一个方案", (run) => run.complete({ status: "decision", decision: { question: `${mark} 用哪个？`, options: [{ label: `${mark} 甲`, consequence: "1", preview: { markdown: `${mark} 方案稿` } }, { label: "乙", consequence: "2" }], recommended: 1 } }));
		await confirm(ask.taskId);
		await until(ask.taskId, "waiting");
		// 取消之前已经碰过外面
		const stopped = await work("建一条 issue", (run) => {
			for (const ok of [undefined, true]) run.hooks.onEffect!({ callId: `${mark}-out`, action: `gh issue create --title ${mark}`, command: true, ...(ok === undefined ? {} : { ok }) });
			return run.complete({});
		});
		await confirm(stopped.taskId);
		await until(stopped.taskId, "in_review");
		await ok(me, "POST", `/tasks/${stopped.taskId}/cancel`, { reason: `${mark} 不做了` });
		const draft = await work("还没确认的一件", (run) => run.complete({}));

		const task = app.store.get(ctx, review.taskId);
		const now = clock.at;
		const manifestOf = (taskId: string) => app.store.events(sys, taskId).flatMap((e) => (e.body.type === "run.started" ? [e.body.manifestId] : [])).at(-1)!;
		const ins = (table: string, row: Record<string, string | number | null>) => {
			const all = { tenant_id: tenantId, ...row };
			db.run(`INSERT INTO ${table} (${Object.keys(all).join(", ")}) VALUES (${Object.keys(all).map(() => "?").join(",")})`, ...Object.values(all));
		};
		const id = (p: string) => db.newId(p);

		// 下面这些正常要好几步、等很久才有：直接写进库里
		const step = id("st");
		ins("tna_orch_steps", { task_id: review.taskId, run_id: "r", id: step, at: now, action: `${mark} rm -rf`, why: `${mark} 看着没事`, passed_by: "filter" });
		ins("tna_orch_step_grants", { task_id: review.taskId, key: mark, by_actor: "olivia", at: now });
		const note = id("sn");
		ins("tna_orch_session_notes", { id: note, actor: "olivia", project: projectId, repo, session: `${mark}-session`, outcome: "needs_you", summary: `${mark} 会话`, branch: null, machine: null, at: now, start: "" });
		const templateProposal = id("tp");
		const template = JSON.stringify({ name: `${mark} 模板`, criteria: [{ text: `${mark} 判据`, check: "human" }], constraints: [], subtasks: [] });
		ins("tna_template_proposals", { id: templateProposal, project: projectId, task_type: "feature", body: template, evidence: JSON.stringify([review.taskId]), by_actor: "orchestrator", at: now, status: "open" });
		const skill = id("skill");
		ins("tna_skills", { id: skill, project: projectId, task_type: "feature", name: `${mark} 技能`, status: "candidate", created_at: now });
		ins("tna_skill_versions", { skill_id: skill, version: 1, state: "candidate", memory_id: memory, evidence: JSON.stringify([review.taskId]), evaluation: null, by_actor: "olivia", at: now, restored_from: null });
		db.run("INSERT OR IGNORE INTO review_viewed (tenant_id, actor, task_id, submission, at) VALUES (?,?,?,1,?)", tenantId, "olivia", review.taskId, now);
		const calibration = { project: projectId, task_type: "feature", repo, defect: "logic", plant: "{}", comments: "[]", detail: `${mark} 细节`, model: mark, created_at: now, resolved_at: now, rule: 1, track: "t" };
		ins("tna_calibrations", { ...calibration, id: id("cal"), subject: "verifier", plant_key: `${mark}-1`, status: "caught" });
		ins("tna_calibration_manual", { project: projectId, at: now });
		ins("tna_calibration_settings", { project: projectId, every_days: 0, verifier: 0, humans: 0, next_at: now + 1e9, by_actor: "olivia", at: now });
		const proposal = app.autonomy.propose(sys, { kind: "default_criterion", taskType: "feature", repo, evidenceTaskIds: [review.taskId], summary: `${mark} 提议`, payload: { text: `${mark} 判据`, check: "human" } }).id;
		app.autonomy.grant(ctx, { taskType: "feature", repo, level: "L3", sampleRate: 0.1 });

		const proposed = (await ok(me, "POST", "/memories/propose", { namespace, content: `${mark} 发布前跑冒烟`, subject: `${mark} 冒烟` })).memory.id;
		const notice = id("ntc");
		ins("memory_notices", { id: notice, recipient: "olivia", kind: "contradiction", memory_id: proposed, other_id: memory, message: `${mark} 两条说法不一样`, at: now });
		// 两条说法不同：留一对等人定的
		for (const n of [3, 30]) await ok(me, "POST", "/memories", { layer: "project", namespace, content: `${mark} 接口的超时时间是 ${n} 秒` });
		const supersession = app.memory.supersessions(ctx).find((s) => s.namespace === namespace)!.id;
		app.memory.store.supersessions.quiet(tenantId, supersession, `quiet-${machine}`);
		const claim = app.memory.ask(as("alice", tenantId), { memoryId: memory, kind: "stale", replacementId: memory }).id;
		await ok(me, "POST", "/routing-policy/activate", { project: projectId, change: { minScore: 0 }, note: `${mark} 策略` });
		await ok(me, "POST", "/baselines", { project: projectId, format: "csv", content: `id,proposed_at,released_at,size,escaped_defects,hours_dev,hours_pm\n${mark},2023-01-01,2023-01-11,S,0,10,2`, note: mark });
		await ok(me, "POST", `/projects/${projectId}/templates/bug-fix`, { name: `${mark} 模板`, criteria: [{ text: `${mark} 判据`, check: "human" }], constraints: [], subtasks: [] });
		const { token } = await ok(me, "POST", "/tokens", { kind: "personal", name: `${mark} 令牌`, scopes: ["read"], days: 30 });
		const { subscription } = await ok(me, "POST", "/admin/webhooks", { url: `https://hooks.example.com/${mark}`, events: ["task.created"] });
		const delivery = id("dlv");
		ins("tna_outbound_deliveries", { id: delivery, subscription_id: subscription.id, event: "task.created", task_id: review.taskId, payload: JSON.stringify({ title: mark }), created_at: now, attempts: 9, status: "dead", next_at: null, last_result: mark, finished_at: now });
		await ok(me, "POST", "/push/subscriptions", { endpoint: `https://fcm.googleapis.com/fcm/send/${mark}`, keys: { p256dh: VapidKeys.publicKey, auth: Buffer.alloc(16, 1).toString("base64url") }, lang: "zh" });
		await ok(me, "POST", "/me/preferences", { theme: "ocean", mode: "auto", glass: true });
		await ok(me, "POST", "/me/focus", { dailyLimit: 7, digestAt: ["09:00"], timeZone: "UTC" });
		const outside = (await ok(me, "POST", "/outside-time", { project: projectId, taskId: review.taskId, role: "pm", hours: 2, source: "calendar", note: `${mark} 评审会` })).item.id;
		await ok(me, "POST", `/size-reviews/${done.taskId}`, { size: "L", note: `${mark} 复核` });
		await ok(me, "POST", `/projects/${projectId}/import/requirements`, { file: `${mark}.csv`, format: "csv", text: `id,title\n${mark}-1,${mark} 历史需求` });
		await ok(me, "POST", `/projects/${projectId}/step-filter`, { on: false });
		await ok(me, "POST", `/manifests/${manifestOf(review.taskId)}/pin`, { memoryId: memory, on: true });
		if (projectId === "web") ins("tna_budget_alerts", { month: "2023-11", ratio: 0.8, total: 1, at: now });
		ins("review_plants", { task_id: done.taskId, reviewer: "olivia", detected: 0, at: now });
		ins("tna_int_pulls", { task_id: done.taskId, repo, number: 77, watch: "{}", quiet: 0, next_at: null });
		ins("tna_int_links", { source: `issues-${projectId}`, key: `${mark}-1`, ref: "1", task_id: draft.taskId, title: mark, body: mark, closed: 0, updated_at: now, dirty: 0, next_at: now });
		ins("tna_int_inbound", { source: "github", delivery_id: `${mark}-${projectId}`, project: projectId, event: "{}", status: "failed", attempts: 9, next_at: now + 1e12, error: mark, at: now });
		ins("tna_int_incidents", { source: "alert", key: `${mark}-${projectId}`, task_id: draft.taskId, occurrence: "1" });
		ins("tna_int_attention", { task_id: draft.taskId });
		ins("tna_orch_auto", { project: projectId, task_type: "bug-fix", source: mark, task_id: draft.taskId, at: now });
		ins("tna_orch_triggers", { source: "hook", delivery_id: `${mark}-${projectId}`, task_id: draft.taskId });
		await ok(me, "POST", `/tasks/${done.taskId}/watch`, { who: "alice" });
		ins("tna_orch_watch_news", { actor: "alice", task_id: done.taskId, state: "accepted", at: now });
		ins("tna_span_drops", { task_id: review.taskId, n: 3 });
		const device = devices.list(tenantId).find((d) => d.platform === "runner")!.id;
		const run = `${phase}-${projectId}-run`;
		hub!.start({ runId: run, sessionRef: `${phase}-${projectId}`, tenantId, taskId: review.taskId, repo, prompt: `${mark} 提示词`, agent: hub!.catalog().find((a) => a.name.includes(machine))!.id } as never, { onProgress() {}, onUsage() {}, onStep() {} } as never);

		// 正在跑的那件留到最后：它不结束
		h.executor.script = () => hang();
		const sent = await ok(me, "POST", "/messages", { text: `${mark} 正在跑的一件`, project: projectId });
		await until(sent.task.id, "clarifying");
		await confirm(sent.task.id);
		await h.until(() => app.store.get(ctx, sent.task.id).state === "running", "跑起来");
		await settle();
		phase = "tb";
		return {
			project: projectId, repo, review: review.taskId, deciding: ask.taskId, draft: draft.taskId, cancelled: stopped.taskId, accepted: done.taskId, running: sent.task.id,
			request: app.store.get(ctx, ask.taskId).decisionRequests[0]!.id, artifact: task.artifacts[0]!.id, evidence: task.evidence[0]!.id, comment: commentId, step, message: draft.messageId,
			memory, proposed, notice, supersession, ask: claim, manifest: manifestOf(review.taskId), recall, recallTask: again.taskId, proposal, templateProposal, skill,
			note, token: token.id, device, webhook: subscription.id, delivery, outside, connection: integrations.connections(ctx).find((c) => c.id.includes(repo))!.id, run,
		};
	};

	const tables = () => db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%tenant_id%' ORDER BY name").map((t) => t.name);
	return {
		h, app, db, server, hub, base, logs, sent, call, seed, runner,
		rows: (tenantId) => Object.fromEntries(tables().map((t) => [t, db.all(`SELECT * FROM ${t} WHERE tenant_id=?`, tenantId).map((r) => ({ ...r }))])),
		async close() {
			await server.close();
			await push.close();
			await hub!.close();
			await h.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
