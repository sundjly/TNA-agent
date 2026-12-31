/** 授权、策略提议、抽检、驾驶舱、度量与订阅（docs/tna/http-api.md §7、§9） */
import { TnaError } from "../db.ts";
import type { TenantConfig } from "../orchestrator/commands.ts";
import type { AutonomyLevel, Ctx, PolicyProposal, Task, TaskState } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";
import { notFound, Reply } from "./http.ts";
import { collectBase, measure, type MetricsDeps, trend } from "./metrics/collect.ts";
import { route, type ApiRequest, type Route } from "./router.ts";
import { AUTONOMY, ID, intText } from "./routes-common.ts";
import { progressOf, readableChildren } from "./routes-tasks.ts";
import { bool, invalid, num, obj, oneOf, opt, str } from "./schema.ts";
import type { StreamHub } from "./sse.ts";
import type { View } from "./views.ts";

const ACTIVE: ReadonlySet<TaskState> = new Set<TaskState>(["ready", "running", "waiting", "verifying", "changes_requested"]);
const CLOSED: ReadonlySet<TaskState> = new Set<TaskState>(["accepted", "cancelled"]);
const SPOT_DAYS = 30;
const TOP_BUDGETS = 8;

/** 近 30 天自动验收了几件、抽检结果怎样；每件任务只算一次，抽检失败过就算没通过 */
function spotChecks(app: TnaAppPort, ctx: Ctx, tasks: readonly Task[], since: number) {
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const rows = app.autonomy.spotChecks(ctx, since).filter((r) => byId.has(r.taskId));
	const ids = (outcome: string) => new Set(rows.filter((r) => r.outcome === outcome).map((r) => r.taskId));
	const failed = ids("spot_check_fail");
	const passed = ids("spot_check_pass");
	return {
		days: SPOT_DAYS, autoAccepted: ids("auto_accepted").size, passed: [...passed].filter((id) => !failed.has(id)).length, failed: failed.size,
		unseen: [...ids("spot_check_none")].filter((id) => !failed.has(id) && !passed.has(id)).length,
		failures: [...failed].slice(0, TOP_BUDGETS).map((id) => byId.get(id)!),
	};
}

/** 进行中的任务用掉了额度的几成。停在哪按各自的额度算，所以分解过的需求看子任务，不看它自己 */
function budgetUse(tasks: readonly Task[]) {
	const open = tasks.filter((t) => t.contract !== undefined && t.contractConfirmed && !CLOSED.has(t.state) && t.relations.children.length === 0);
	const share = (used: number, limit: number) => (limit > 0 ? used / limit : 0);
	const rows = open.map((t) => {
		const { budget } = t.contract!;
		const cost = share(t.usage.costUsd, budget.costUsd);
		const time = share(t.usage.activeMs / 60_000, budget.timeMin);
		return { task: t, share: Math.max(cost, time), by: cost >= time ? "cost" as const : "time" as const };
	});
	return {
		usedUsd: open.reduce((n, t) => n + t.usage.costUsd, 0), limitUsd: open.reduce((n, t) => n + t.contract!.budget.costUsd, 0),
		tasks: rows.filter((r) => r.share > 0).sort((a, b) => b.share - a.share || (a.task.id < b.task.id ? -1 : 1)).slice(0, TOP_BUDGETS),
	};
}

export function governanceRoutes(app: TnaAppPort, tenants: readonly TenantConfig[], stream: StreamHub, now: () => number, deps: MetricsDeps): Route[] {
	const projectsOf = (ctx: Ctx) => tenants.find((t) => t.id === ctx.tenantId)?.projects ?? [];
	const scopeOf = (ctx: Ctx, repo: string) => projectsOf(ctx).filter((p) => repo === "*" || p.repos.some((x) => x.id === repo));

	/** 仓库被多个项目共用时，需要是全部项目的负责人；"*" 覆盖全租户，只归管理员 */
	const governs = (ctx: Ctx, repo: string): boolean => {
		if (app.isAdmin(ctx)) return true;
		const scope = scopeOf(ctx, repo);
		return repo !== "*" && scope.length > 0 && scope.every((p) => app.isProjectOwner(ctx, p.id));
	};
	const requireGovernor = (ctx: Ctx): void => {
		if (!app.isAdmin(ctx) && !projectsOf(ctx).some((p) => app.isProjectOwner(ctx, p.id))) {
			throw new TnaError("forbidden", "只有项目负责人或管理员可以管理授权");
		}
	};
	const withinCeiling = (ctx: Ctx, repo: string, level: AutonomyLevel): void => {
		if (scopeOf(ctx, repo).some((p) => level > p.maxAutonomy)) throw new TnaError("forbidden", "超出项目允许的最高自主等级");
	};
	const proposalView = (view: View, p: PolicyProposal): PolicyProposal => ({ ...p, evidenceTaskIds: p.evidenceTaskIds.filter((id) => view.canRead(id)) });

	const resolve = (r: ApiRequest<unknown, unknown>, confirm: boolean, content?: string) => {
		requireGovernor(r.ctx);
		const proposal = app.autonomy.listProposals(r.ctx).find((p) => p.id === r.params.id);
		if (!proposal || !governs(r.ctx, proposal.repo)) throw notFound();
		if (confirm && proposal.kind === "auto_accept") withinCeiling(r.ctx, proposal.repo, "L4");
		return { proposal: proposalView(r.view, app.resolveProposal(r.ctx, proposal.id, confirm, content)) };
	};

	const visibleTasks = (r: { ctx: Ctx; view: View }, project: string | undefined): Task[] => {
		if (project !== undefined && !r.view.projectIds.has(project)) throw notFound();
		return app.store.list(r.ctx, project === undefined ? {} : { project }).filter((t) => r.view.canRead(t.id));
	};

	const routes: Route[] = [
		route("GET", "/grants", {}, (r) => {
			requireGovernor(r.ctx);
			const grants = app.autonomy.listGrants(r.ctx).filter((g) => governs(r.ctx, g.repo));
			return {
				grants,
				// 生效中、但看过之后原样接受不满 20 次的 L4
				weak: app.autonomy.weakGrants(r.ctx).filter((w) => grants.some((g) => g.id === w.id)),
				// 自动验收开着、定期校准却被关掉、隔得太久或只校准一边的项目：授权页要醒目写出来
				uncalibrated: (app.learning?.calibration.unguarded(r.ctx) ?? []).filter((p) => app.isAdmin(r.ctx) || app.isProjectOwner(r.ctx, p.id)),
			};
		}),
		route("POST", "/grants", { body: obj({ taskType: str(64), repo: ID, level: oneOf(AUTONOMY), sampleRate: num(0, 1) }) }, (r) => {
			requireGovernor(r.ctx);
			if (!governs(r.ctx, r.body.repo)) throw new TnaError("forbidden", "无权对这个作用域授权");
			if (r.body.repo !== "*" && scopeOf(r.ctx, r.body.repo).length === 0) invalid("repo", "不是任何项目的仓库");
			withinCeiling(r.ctx, r.body.repo, r.body.level);
			return { grant: app.autonomy.grant(r.ctx, r.body) };
		}),
		route("POST", "/grants/rollback", { body: obj({ by: oneOf(["unit", "confirmer", "all"]), taskType: opt(str(64)), repo: opt(ID), confirmer: opt(ID), reason: str(4000) }) }, (r) => {
			requireGovernor(r.ctx);
			const { by, taskType, repo, confirmer, reason } = r.body;
			const unit = by === "unit" && taskType !== undefined && repo !== undefined && confirmer === undefined;
			const person = by === "confirmer" && confirmer !== undefined && taskType === undefined && repo === undefined;
			const all = by === "all" && taskType === undefined && repo === undefined && confirmer === undefined;
			if (!unit && !person && !all) invalid("", "字段与 by 不匹配");
			const affected = unit ? [{ taskType: taskType!, repo: repo! }]
				: app.autonomy.listGrants(r.ctx).filter((g) => g.status === "active" && (all || g.confirmedBy === confirmer));
			// 整批校验：有一项超出本人范围就一项也不动
			if (!affected.every((g) => governs(r.ctx, g.repo))) throw new TnaError("forbidden", "回滚范围超出你负责的项目");
			const input = unit ? { by: "unit" as const, taskType: taskType!, repo: repo!, reason }
				: person ? { by: "confirmer" as const, confirmer: confirmer!, reason } : { by: "all" as const, reason };
			return { grants: app.autonomy.rollback(r.ctx, input) };
		}),
		route("GET", "/proposals", {}, (r) => {
			requireGovernor(r.ctx);
			return { proposals: app.autonomy.listProposals(r.ctx).filter((p) => governs(r.ctx, p.repo)).map((p) => proposalView(r.view, p)) };
		}),
		// content 只对记忆提议有意义：确认前改过措辞
		route("POST", "/proposals/:id/confirm", { body: opt(obj({ content: opt(str(8 * 1024)) })) }, (r) => resolve(r, true, r.body?.content)),
		route("POST", "/proposals/:id/dismiss", {}, (r) => resolve(r, false)),
		route("POST", "/spot-checks/:taskId", { body: obj({ pass: bool, note: opt(str(4000, 0)) }) }, (r) => {
			r.view.task(r.params.taskId!);
			return { task: r.view.publicTask(app.spotCheck(r.ctx, r.params.taskId!, r.body.pass, r.body.note)) };
		}),

		route("GET", "/cockpit", { query: { project: opt(ID) } }, (r) => {
			const tasks = visibleTasks(r, r.query.project);
			const byState: Partial<Record<TaskState, number>> = {};
			for (const t of tasks) byState[t.state] = (byState[t.state] ?? 0) + 1;
			const midnight = now() - (now() % 86_400_000);
			let todayUsd = 0;
			for (const t of tasks) {
				if (t.updatedAt < midnight || t.usage.costUsd === 0) continue;
				for (const e of app.store.events(r.ctx, t.id)) if (e.at >= midnight && e.body.type === "usage.recorded") todayUsd += e.body.usage.costUsd;
			}
			const checks = spotChecks(app, r.ctx, tasks, now() - SPOT_DAYS * 86_400_000);
			const budget = budgetUse(tasks);
			return {
				byState,
				active: tasks.filter((t) => ACTIVE.has(t.state)).length,
				waitingOnHuman: tasks.filter((t) => t.ball === "human" && !CLOSED.has(t.state)).length,
				slots: app.slots(r.ctx.tenantId),
				requirements: tasks.filter((t) => t.kind === "requirement" && !CLOSED.has(t.state))
					.map((t) => ({ task: r.view.summary(t), progress: progressOf(r.view, t.id, readableChildren(r.view, t)) })),
				blocked: tasks.flatMap((t) => {
					const reason = CLOSED.has(t.state) ? undefined : r.view.publicTask(t).waitingOn?.reason ?? t.failure?.reason;
					return reason === undefined ? [] : [{ task: r.view.summary(t), reason: r.view.scrubFor(t, reason) }];
				}),
				spend: { todayUsd, totalUsd: tasks.reduce((sum, t) => sum + t.usage.costUsd, 0) },
				spotChecks: { ...checks, failures: checks.failures.map((t) => r.view.summary(t)) },
				budget: { ...budget, tasks: budget.tasks.map((b) => ({ ...b, task: r.view.summary(b.task) })) },
			};
		}),
		route("GET", "/metrics", { query: { project: opt(ID), from: opt(intText(0, Number.MAX_SAFE_INTEGER)), to: opt(intText(0, Number.MAX_SAFE_INTEGER)) } }, (r) => {
			const { project, ...range } = r.query;
			return measure(app, deps, r.ctx, collectBase(app, deps, r.ctx, visibleTasks(r, project), project), range, now());
		}),
		route("GET", "/metrics/trend", { query: { project: opt(ID), weeks: opt(intText(2, 26)) } }, (r) => {
			const { project, weeks = 12 } = r.query;
			return trend(app, deps, r.ctx, collectBase(app, deps, r.ctx, visibleTasks(r, project), project), weeks, now());
		}),

		route("GET", "/stream", { query: { since: opt(intText(0, Number.MAX_SAFE_INTEGER)) } }, (r) =>
			new Reply((res) => stream.open(r.req, res, r.caller, r.query.since))),
	];
	// 授权服务不认幂等键；结果里没有记忆内容，整份记下
	for (const r of routes) if (r.method === "POST" && r.path.startsWith("/grants")) r.idem = { keep: (out) => out, restore: (_, kept) => kept };
	const audited: Record<string, NonNullable<Route["audit"]>> = {
		"/grants": (r) => {
			const { taskType, repo, level, sampleRate } = r.body as { taskType: string; repo: string; level: string; sampleRate: number };
			return { action: "grant.set", target: `${taskType}@${repo}`, detail: { level, sampleRate } };
		},
		"/grants/rollback": (r, out) => {
			const { by, reason, confirmer } = r.body as { by: string; reason: string; confirmer?: string };
			return { action: "grant.rolled_back", target: by, detail: { reason, ...(confirmer === undefined ? {} : { confirmer }), affected: (out as { grants: unknown[] }).grants.length } };
		},
		"/proposals/:id/confirm": (r, out) => ({ action: "policy.confirmed", target: r.params.id!, detail: { kind: (out as { proposal: PolicyProposal }).proposal.kind } }),
		"/proposals/:id/dismiss": (r) => ({ action: "policy.dismissed", target: r.params.id! }),
	};
	for (const r of routes) if (r.method === "POST" && Object.hasOwn(audited, r.path)) r.audit = audited[r.path]!;
	return routes;
}
