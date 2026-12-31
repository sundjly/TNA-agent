/**
 * 发布审批（PRD §3.2、R3）。待办挂在顶层任务上，每个仓库一条：
 * 代码都合到位 → 跑发布前检查 → 具名的人两次确认 → 执行配置里的命令。
 * 命令执行没执行说不清时停下来问人，绝不重跑。
 */
import { TnaError } from "../db.ts";
import { clip, type Core, errorText } from "../orchestrator/context.ts";
import type { InboxDraft } from "../review/inbox.ts";
import { releaseKey } from "../task/effects.ts";
import { liveAt, RELEASE_CONFIRMATIONS, releaseOf } from "../task/machine.ts";
import type { Ctx, InboxItem, Release, ReleasedHow, Task, TaskEventBody, Unreleased } from "../types.ts";
import type { RepoIntegration } from "./config.ts";
import type { DeliveryDeps } from "./delivery.ts";
import { Checkout } from "./git.ts";
import { runCommand } from "./run-command.ts";

type Released = RepoIntegration & { release: NonNullable<RepoIntegration["release"]> };
interface Part { task: Task; commit: string; pull?: NonNullable<Task["pullRequests"]>[number] }

const rootOf = (core: Core, task: Task): Task => (task.relations.parent ? core.store.get(core.sys(task.tenantId), task.relations.parent) : task);
const jobKey = (task: Task, repo: string): string => `release-step\0${task.tenantId}\0${task.id}\0${repo}`;

/** 合并到目标分支了没有：叠在别的 PR 上的，要等垫在下面的也合并 */
function landed(core: Core, task: Task, pull: Part["pull"]): boolean {
	if (pull?.state !== "merged") return false;
	if (!pull.stackedOn) return true;
	const under = core.store.find(core.sys(task.tenantId), pull.stackedOn.slice("tna/".length));
	return !!under && landed(core, under, under.pullRequests?.find((p) => p.repo === pull.repo));
}

/** 顶层任务名下各仓库的交付；undefined = 还有没到位的（没推完、PR 没合并） */
function partsOf(d: DeliveryDeps, root: Task): Map<string, Part[] | undefined> {
	const { core } = d;
	const ctx = core.sys(root.tenantId);
	const out = new Map<string, Part[] | undefined>();
	for (const task of [root, ...root.relations.children.map((id) => core.store.get(ctx, id))]) {
		if (task.state !== "accepted") continue;
		for (const row of core.settings.db.all<{ repo: string; status: string }>("SELECT repo, status FROM tna_orch_delivery WHERE tenant_id=? AND task_id=? AND status!='abandoned'", task.tenantId, task.id)) {
			const delivered = task.delivery.findLast((x) => x.repo === row.repo);
			const pull = task.pullRequests?.find((p) => p.repo === row.repo);
			const github = d.repo(task.tenantId, row.repo)?.github !== undefined;
			const ready = delivered && (github ? landed(core, task, pull) : row.status === "done");
			const have = out.has(row.repo) ? out.get(row.repo) : [];
			out.set(row.repo, ready && have ? [...have, { task, commit: delivered.commit, ...(pull ? { pull } : {}) }] : undefined);
		}
	}
	return out;
}

type Live = { at: number; ref: string; by: string; how: ReleasedHow };

/** 顶层任务名下，这个任务动过的一个仓库见到上线没有；没有就说差在哪 */
function signalOf(d: DeliveryDeps, root: Task, task: Task, repo: string, status: string): Live | Unreleased["why"] {
	if (status === "abandoned") return "abandoned";
	const release = releaseOf(root, repo);
	if (release?.status === "released") return { at: release.at, ref: release.commit!, by: release.confirmations.at(-1)!, how: "command" };
	const cfg = d.repo(task.tenantId, repo);
	const pull = task.pullRequests?.find((p) => p.repo === repo);
	if (pull?.state === "closed") return "closed";
	if (pull || cfg?.github ? !landed(d.core, task, pull) : status !== "done") return "pending";
	if (release?.status === "abandoned") return "abandoned";
	if (release || cfg?.release) return "releasing";
	if (!pull || !cfg?.github?.mergeIsRelease) return "unset";
	return { at: pull.mergedAt ?? d.core.now(), ref: pull.mergeCommit ?? pull.head, by: pull.mergedBy ? `github:${pull.mergedBy}` : "github", how: "merge" };
}

/** 这些任务动过的每个仓库各自见到上线没有。同一个仓库有几个子任务动过，都见到才算，按最晚的那个 */
function signalsOf(d: DeliveryDeps, root: Task, tasks: readonly Task[]): Map<string, Live | Unreleased["why"]> {
	const out = new Map<string, Live | Unreleased["why"]>();
	for (const task of tasks) {
		if (task.state !== "accepted") continue;
		for (const { repo, status } of d.core.settings.db.all<{ repo: string; status: string }>("SELECT repo, status FROM tna_orch_delivery WHERE tenant_id=? AND task_id=? ORDER BY rowid", task.tenantId, task.id)) {
			const now = signalOf(d, root, task, repo, status);
			const have = out.get(repo);
			if (have === undefined || (typeof have !== "string" && (typeof now === "string" || now.at > have.at))) out.set(repo, now);
		}
	}
	return out;
}

const familyOf = (core: Core, root: Task): Task[] => [root, ...root.relations.children.map((id) => core.store.get(core.sys(root.tenantId), id))];

/** 任务页上写明还差哪个仓库；已经见到上线的没有 */
export function unreleasedOf(d: DeliveryDeps, root: Task): Unreleased[] {
	if (root.state !== "accepted" || root.relations.parent !== undefined || liveAt(root) !== undefined) return [];
	return [...signalsOf(d, root, familyOf(d.core, root))].flatMap(([repo, s]) => (typeof s === "string" ? [{ repo, why: s }] : []));
}

/**
 * 动过的每个仓库都见到上线了，才自动记上线，一次记齐；差一个都不记（规则 T16：部分上线不算上线）。
 * 子任务只看自己动过的仓库，不等别的子任务；需求看名下全部。by：这一刻下结论的人
 */
function recordLive(d: DeliveryDeps, tenantId: string, rootId: string, by?: { repo: string; actor: string }): void {
	const { core } = d;
	const ctx = core.sys(tenantId);
	const root = core.store.get(ctx, rootId);
	const family = familyOf(core, root);
	for (const task of [...family.slice(1), root]) {
		if (liveAt(task) !== undefined) continue;
		const signals = [...signalsOf(d, root, task === root ? family : [task])];
		const live = signals.flatMap(([repo, s]) => (typeof s === "string" ? [] : [{ repo, ...s, ...(by?.repo === repo ? { by: by.actor } : {}) }]));
		if (live.length === 0 || live.length < signals.length) continue;
		core.append(tenantId, ctx.actor, task.id, ...live.sort((x, y) => x.at - y.at).map((s): TaskEventBody => ({ type: "release.recorded", ...s })));
	}
}

/** 交付、合并或启动之后看一眼：该登记上线的登记，该发起发布的发起。重复调用无副作用 */
export function advance(d: DeliveryDeps, tenantId: string, taskId: string): void {
	const { core } = d;
	const found = core.store.find(core.sys(tenantId), taskId);
	if (!found) return;
	const root = rootOf(core, found);
	if (root.state !== "accepted") return;
	// 确认之后把发布配置整个删了又重启：没法再执行，也说不清执行过没有
	for (const r of root.releases ?? []) {
		if (r.status === "releasing" && !d.repo(tenantId, r.repo)?.release) core.append(tenantId, core.sys(tenantId).actor, root.id, { type: "release.finished", repo: r.repo, outcome: "unknown", detail: "配置里已经没有这个仓库的发布命令，不知道有没有执行过。请到生产环境看一下" });
	}
	const parts = partsOf(d, root);
	for (const [repo, ready] of parts) {
		const cfg = d.repo(tenantId, repo);
		if (cfg?.release) {
			if (!ready) continue;
			const current = releaseOf(root, repo);
			if (!current) core.append(tenantId, core.sys(tenantId).actor, root.id, { type: "release.proposed", repo, label: cfg.release.label });
			if (!current || current.status === "proposed") void check(d, cfg as Released, root.id);
			else if (current.status === "releasing") void execute(d, cfg as Released, root.id);
		}
	}
	// 没写明合并即上线的，合并只是合并，上线由人登记
	recordLive(d, tenantId, root.id);
}

/** 多个子任务各有分支：要发布的必须是把它们都包含进去的那个提交 */
async function resolveCommit(c: Checkout, cfg: Released, parts: Part[]): Promise<string | undefined> {
	if (cfg.github) {
		const refs = parts.map((p) => p.pull!.mergeCommit ?? p.pull!.head);
		await c.fetch(cfg.github, cfg.github.base);
		return c.containing(refs, refs);
	}
	const commits = parts.map((p) => p.commit);
	const head = await c.sourceHead(cfg.source);
	return c.containing([...commits, ...(head ? [head] : [])], commits);
}

/** 发布前检查。没有副作用，崩溃后重跑即可 */
export function check(d: DeliveryDeps, cfg: Released, rootId: string): Promise<void> {
	const { core } = d;
	const ctx = core.sys(cfg.tenantId);
	const root = core.store.get(ctx, rootId);
	return core.job(jobKey(root, cfg.repo), async () => {
		const parts = partsOf(d, root).get(cfg.repo);
		const { command, checks, timeoutMs } = cfg.release;
		let result: { ok: boolean; checks: Release["checks"]; commit?: string; command?: string; detail?: string } = { ok: false, checks: [] };
		if (!parts?.length) result.detail = "还有分支没有推送或合并";
		else {
			try {
				await Checkout.with(cfg.source, d.signal, async (c) => {
					const commit = await resolveCommit(c, cfg, parts);
					if (!commit) {
						result.detail = "几个子任务的分支还没有合到一起，请先合并";
						return;
					}
					await c.checkout(commit);
					result = { ok: true, checks: [], commit, command };
					for (const item of checks) {
						const r = await runCommand(item, { cwd: c.work, env: { HOME: c.dir }, timeoutMs });
						result.checks.push({ command: item, ok: r.code === 0 });
						if (r.code === 0) continue;
						result.ok = false;
						result.detail = `${r.timedOut ? "检查超时" : "检查没有通过"}：${item}${r.tail ? `\n${clip(r.tail.slice(-1500), 1500)}` : ""}`;
						break;
					}
				});
			} catch (err) {
				result = { ok: false, checks: [], detail: errorText(err) };
			}
		}
		if (core.stopped) return;
		core.append(cfg.tenantId, ctx.actor, rootId, { type: "release.checked", repo: cfg.repo, ...result });
	});
}

/** 两次确认齐了才会走到这里；重启后也从这里接上 */
export function execute(d: DeliveryDeps, cfg: Released, rootId: string): Promise<void> {
	const { core } = d;
	const ctx = core.sys(cfg.tenantId);
	const root = core.store.get(ctx, rootId);
	return core.job(jobKey(root, cfg.repo), async () => {
		const r = releaseOf(core.store.get(ctx, rootId), cfg.repo);
		if (r?.status !== "releasing" || !r.commit || !r.command) return;
		const { repo } = cfg;
		const { commit, command } = r;
		const key = releaseKey(r);
		const finish = (outcome: "released" | "failed" | "unknown", detail?: string, log?: string) => {
			if (core.stopped) return;
			core.tx(() => {
				core.append(cfg.tenantId, ctx.actor, rootId, { type: "release.finished", repo, outcome, ...(detail ? { detail } : {}), ...(log ? { log } : {}) });
				if (outcome === "released") recordLive(d, cfg.tenantId, rootId);
			});
		};
		// 确认之后有人改了配置：人批准的不是现在这条
		if (!core.store.effect(ctx, rootId, key) && cfg.release.command !== command) return finish("failed", "确认之后发布命令改过，没有执行。请重新检查并确认");
		let phase: "idle" | "preparing" | "running" = "idle";
		let log = "";
		try {
			const ran = JSON.parse(await core.trace.begin(root, { kind: "deliver", name: "执行发布命令", attrs: { repo, commit } }).run(() => core.tasks.effects.perform(ctx, rootId, {
				key, class: "prod_deploy", description: `发布：${r.label}`, args: { repo, commit, command },
			}, {
				execute: async () => {
					phase = "preparing";
					return Checkout.with(cfg.source, d.signal, async (c) => {
						if (cfg.github) await c.fetch(cfg.github, cfg.github.base);
						await c.checkout(commit);
						if (core.stopped) throw new Error("服务正在停止，没有执行");
						phase = "running";
						const out = await runCommand(command, {
							cwd: c.work, timeoutMs: cfg.release.timeoutMs, secrets: Object.values(cfg.release.env),
							env: { ...cfg.release.env, TNA_TASK: rootId, TNA_REPO: repo, TNA_COMMIT: commit },
						});
						log = out.tail;
						return JSON.stringify({ code: out.code, timedOut: out.timedOut });
					});
				},
				// 上一个进程登记过却没有结果：命令可能已经碰到生产，不猜
				reconcile: async () => (phase === "preparing" ? { happened: false } : { happened: "unknown" }),
			}))) as { code: number; timedOut: boolean };
			if (ran.timedOut) finish("unknown", "发布命令超时，已被终止。请到生产环境看一下有没有生效", log);
			else if (ran.code === 0) finish("released", undefined, log);
			else finish("failed", `发布命令以 ${ran.code} 退出`, log);
		} catch (err) {
			if (err instanceof TnaError && err.code === "unavailable") finish("unknown", "发布命令开始之后服务中断过，不知道有没有执行完。请到生产环境看一下");
			else finish("failed", `没有执行：${errorText(err)}`);
		}
	});
}

// ───────────────────────────── 人的操作 ─────────────────────────────

function current(d: DeliveryDeps, ctx: Ctx, taskId: string, repo: string): { task: Task; release: Release } {
	const task = d.core.actable(ctx, taskId);
	const release = releaseOf(task, repo);
	if (!release) throw new TnaError("invalid_transition", "没有这个仓库的发布");
	return { task, release };
}
/** 收尾（下结论、放弃）不需要配置还在；要执行的需要 */
function configured(d: DeliveryDeps, ctx: Ctx, repo: string): Released {
	const cfg = d.repo(ctx.tenantId, repo);
	if (!cfg?.release) throw new TnaError("invalid_transition", "没有这个仓库的发布");
	return cfg as Released;
}

export function confirmRelease(d: DeliveryDeps, ctx: Ctx, taskId: string, input: { repo: string; attempt: number; commit: string; confirmed: number }): { task: Task; confirmed: number; required: number } {
	const { core } = d;
	return core.once(ctx, "confirmRelease", { taskId, input }, (plain) => {
		const { task: before, release } = current(d, plain, taskId, input.repo);
		const cfg = configured(d, plain, input.repo);
		if (d.core.jobs.has(jobKey(before, input.repo))) throw new TnaError("conflict", "正在重新检查，请稍后再确认");
		// 两次确认是两次独立的决定：网络重发或两个窗口同时点，不能凑成两次
		if (release.status === "ready" && release.confirmations.length !== input.confirmed) throw new TnaError("conflict", "确认情况已经变了，请重新查看");
		const task = core.store.append(plain, taskId, [{ type: "release.confirmed", repo: input.repo, attempt: input.attempt, commit: input.commit }]);
		const next = releaseOf(task, input.repo)!;
		if (next.status === "releasing") core.settings.db.afterCommit(() => void execute(d, cfg, taskId));
		return { task, confirmed: next.confirmations.length, required: RELEASE_CONFIRMATIONS };
	});
}

/** 重新跑检查；先前的确认作废 */
export function recheckRelease(d: DeliveryDeps, ctx: Ctx, taskId: string, repo: string): Task {
	const { task, release } = current(d, ctx, taskId, repo);
	const cfg = configured(d, ctx, repo);
	if (!["proposed", "ready", "blocked", "failed"].includes(release.status)) throw new TnaError("invalid_transition", "当前状态不能重新检查");
	// 可能要跑很久，结果经事件流到界面
	void check(d, cfg, taskId);
	return task;
}

/** 说不清有没有上线的，由去生产环境看过的人下结论 */
export function resolveRelease(d: DeliveryDeps, ctx: Ctx, taskId: string, input: { repo: string; released: boolean; note: string }): Task {
	const { core } = d;
	return core.once(ctx, "resolveRelease", { taskId, input }, (plain) => {
		const { release } = current(d, plain, taskId, input.repo);
		if (release.status !== "unknown") throw new TnaError("invalid_transition", "这次发布不需要人来判断结果");
		const key = releaseKey(release);
		core.store.append(plain, taskId, [{ type: "release.finished", repo: input.repo, outcome: input.released ? "released" : "failed", detail: input.note }]);
		if (core.store.effect(plain, taskId, key)?.status === "intended") core.store.append(plain, taskId, [{ type: "effect.settled", key, outcome: input.released ? "done" : "not_executed", result: `由 ${plain.actor.id} 核对` }]);
		if (input.released) recordLive(d, plain.tenantId, taskId, { repo: input.repo, actor: plain.actor.id });
		return core.store.get(plain, taskId);
	});
}

export function abandonRelease(d: DeliveryDeps, ctx: Ctx, taskId: string, repo: string, reason: string): Task {
	const { core } = d;
	return core.once(ctx, "abandonRelease", { taskId, repo, reason }, (plain) => {
		const { task } = current(d, plain, taskId, repo);
		if (core.jobs.has(jobKey(task, repo))) throw new TnaError("conflict", "检查还没跑完，请稍后再试");
		return core.store.append(plain, taskId, [{ type: "release.finished", repo, outcome: "abandoned", detail: reason }]);
	});
}

/** 一个任务上等人处理的发布与 PR 事项 */
function itemsOf(t: Task): InboxDraft[] {
	const out: InboxDraft[] = [];
	// 等批准的发布撤不回：不管任务本身评成什么
	const push = (id: string, category: InboxItem["category"], ask: string, since: number, release?: InboxItem["release"]) =>
		out.push({ id, category, taskId: t.id, title: t.title, project: t.project, blocking: 0, ask, since, digestible: false, ...(release?.status === "ready" ? { risk: "R3" as const } : t.risk ? { risk: t.risk.level } : {}), ...(release ? { release } : {}) });
	for (const r of t.releases ?? []) {
		const ask = r.status === "ready" ? (r.confirmations.length ? `发布「${r.label}」还差一次确认` : `发布「${r.label}」：检查已通过，等你批准`)
			: r.status === "blocked" ? `发布「${r.label}」前的检查没有通过`
			: r.status === "failed" ? `发布「${r.label}」失败`
			: r.status === "unknown" ? `不确定「${r.label}」有没有发布成功，请到生产环境核对` : undefined;
		if (ask) push(`release:${t.id}:${r.repo}`, r.status === "ready" ? "decision" : "exception", ask, r.at, { repo: r.repo, status: r.status });
	}
	for (const p of t.pullRequests ?? []) {
		if (p.state === "open" && p.checks?.state === "failed") push(`pull:${t.id}:${p.repo}`, "notice", `PR #${p.number} 的检查没有通过：${p.checks.failing.slice(0, 3).join("、")}`, t.updatedAt);
	}
	return out;
}

/** 已验收的任务会越积越多：只记下哪些还有事，收件箱不必每次全扫 */
export const refreshAttention = (d: DeliveryDeps, task: Task): void => d.store.setAttention(task.tenantId, task.id, itemsOf(task).length > 0);

export const releaseInbox = (d: DeliveryDeps, ctx: Ctx, mine: (task: Task) => boolean): InboxDraft[] =>
	d.store.attention(ctx.tenantId).flatMap((id) => {
		const task = d.core.store.find(ctx, id);
		return task && mine(task) ? itemsOf(task) : [];
	});
