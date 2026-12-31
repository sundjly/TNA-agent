/**
 * 比稿：同一份契约让几个 agent 各做一份，互相看不见，各自走完检查与独立验证，由人挑一份接受。
 * 每份都是一个完整的任务，只是互相记着对方；接受其中一份，其余的自动取消。
 */
import { TnaError } from "../db.ts";
import { parseDiff } from "../review/diff.ts";
import { classifyFile, type FileKind } from "../review/risk.ts";
import type { CardRival, Contract, Ctx, ExecutorChoice, Scope, Task } from "../types.ts";
import { type Core, clip } from "./context.ts";

/** 按这份契约交给 executor 做，它在界面和留痕里叫什么；同名就是同一个 agent 的同一个模型 */
export function labelOf(core: Core, task: Task, contract: Contract, executor?: ExecutorChoice): string {
	const { executor: _, ...rest } = contract;
	return core.executorOf({ ...task, contract: { ...rest, ...(executor ? { executor } : {}) } }).label;
}

export function checkFallback(core: Core, task: Task, contract: Contract, rivals: boolean): void {
	if (!contract.fallback) return;
	const bad = (why: string): never => { throw new TnaError("invalid_input", why); };
	if (rivals) bad("已经让几个 agent 各做一份，不用再指定备选");
	if (contract.autonomy === "L0") bad("由人自己做的任务没有备选 agent");
	if (labelOf(core, task, contract, contract.executor) === labelOf(core, task, contract, contract.fallback)) bad("备选和执行的是同一个 agent 的同一个模型：换一个");
}

/** 每多一份就多花一份钱，也多一份要看 */
export const MAX_RIVALS = 3;

export function checkRivals(core: Core, task: Task, contract: Contract, rivals: ExecutorChoice[], split: boolean): void {
	if (rivals.length === 0) return;
	const bad = (why: string): never => { throw new TnaError("invalid_input", why); };
	if (rivals.length > MAX_RIVALS) bad(`最多再找 ${MAX_RIVALS} 个 agent`);
	if (split) bad("拆成子任务的需求不能让几个 agent 各做一份");
	// 外面的 issue 只跟着一个任务走：换成另一份被接受时，那边会被误标成已取消
	if (task.origin) bad("从 issue、流水线或告警来的任务不能让几个 agent 各做一份");
	if (contract.autonomy === "L0") bad("由人自己做的任务不能让几个 agent 各做一份");
	const labels = [contract.executor, ...rivals].map((r) => labelOf(core, task, contract, r));
	if (new Set(labels).size < labels.length) bad("同一个 agent 用同一个模型做两份没有可比的：换一个 agent 或模型");
}

/** 与契约确认在同一事务里：几份同时开工，谁也不会先看到谁的结果 */
export function enterRivals(core: Core, ctx: Ctx, first: Task, contract: Contract, scope: Scope, rivals: { executor: ExecutorChoice; name: string }[]): void {
	const ids = [first.id];
	for (const { executor, name } of rivals) {
		const twin = core.store.create(ctx, {
			kind: first.kind, taskType: first.taskType, project: first.project, title: `${clip(first.title, 60)} · ${name}`,
			intent: first.intent, ownership: { ...first.ownership, executor: `agent:${core.executorOf({ ...first, contract: { ...contract, executor } }).label}` },
		});
		core.append(ctx.tenantId, core.sys(ctx.tenantId).actor, twin.id, { type: "contract.drafted", draft: first.draft! });
		// 人对这份契约说过「不是高风险」：同一份契约，同一句话
		if (first.notHighRisk) core.store.append(ctx, twin.id, [{ type: "high_risk.dismissed", ...(first.notHighRisk.reason ? { reason: first.notHighRisk.reason } : {}) }]);
		core.store.append(ctx, twin.id, [{ type: "contract.confirmed", contract: { ...contract, executor }, scope, subtasks: [], ...(first.size ? { size: first.size } : {}) }]);
		ids.push(twin.id);
	}
	for (const id of ids) core.store.append(ctx, id, ids.filter((x) => x !== id).map((taskId) => ({ type: "relation.added" as const, relation: "rival" as const, taskId })));
}

export const rivalsOf = (core: Core, task: Task): Task[] => (task.relations.rivals ?? []).map((id) => core.store.get(core.sys(task.tenantId), id));
export const liveRivals = (core: Core, task: Task): Task[] => rivalsOf(core, task).filter((t) => t.state !== "accepted" && t.state !== "cancelled");

const VERDICT = { pass: 0, mixed: 1, unavailable: 2, fail: 3 } as const;
const blocked = (r: CardRival): boolean => r.blockers > 0 || r.failed > 0;

/** 源码改了多少行。测试、文档、依赖不数：否则老实写测试的反而排在后面。看不懂的 diff 说不出行数 */
export function sourceLines(diff: { text: string; truncated: boolean }): number | undefined {
	if (diff.truncated) return undefined;
	try {
		return parseDiff(diff.text).filter((f) => !NOT_SOURCE.has(classifyFile(f.newPath ?? f.oldPath ?? "")))
			.reduce((n, f) => n + f.hunks.reduce((m, h) => m + h.lines.filter((l) => l.kind !== "context").length, 0), 0);
	} catch {
		return undefined;
	}
}
const NOT_SOURCE: ReadonlySet<FileKind> = new Set(["test", "doc", "dependency"]);

/** 反证在这次提交上没证明的处数；没跑成、一处都没被发现，就说不出 */
function unprovenIn(core: Core, task: Task): number | undefined {
	const runId = core.state(task.tenantId, task.id).submission?.runId;
	const counter = task.evidence.findLast((e) => e.kind === "counter" && e.runId === runId)?.counter;
	if (!counter || counter.skipped !== undefined || !counter.live) return undefined;
	return counter.missed.length + counter.idle.length + counter.unreached.length + counter.left + counter.held.length;
}

const UNKNOWN = Number.MAX_SAFE_INTEGER;

/** 自己也在里面。排在前面的是证据更足的（技术方案 §6.6.1）：硬伤、独立验证、通过的标准、风险、没被证明的地方，都一样才看谁改得少、花得少 */
export function compareRivals(core: Core, task: Task): CardRival[] {
	const rows = [task, ...rivalsOf(core, task)].filter((t) => t.id === task.id || t.state !== "cancelled").map((t): CardRival => {
		const count = (status: string) => (t.contract?.criteria ?? []).filter((c) => c.status === status).length;
		const ready = t.state === "in_review" || t.state === "accepted";
		const unproven = ready ? unprovenIn(core, t) : undefined;
		const lines = ready ? core.state(t.tenantId, t.id).submission?.lines : undefined;
		return {
			taskId: t.id, executor: core.executorOf(t).label, state: t.state,
			total: t.contract?.criteria.length ?? 0, passed: ready ? count("pass") : 0, failed: ready ? count("fail") : 0,
			blockers: ready ? (t.verifier?.findings ?? []).filter((f) => f.severity === "blocker").length : 0,
			files: ready ? core.state(t.tenantId, t.id).submission?.files?.length ?? 0 : 0,
			...(unproven === undefined ? {} : { unproven }), ...(lines === undefined ? {} : { lines }),
			costUsd: t.usage.costUsd, activeMs: t.usage.activeMs,
			...(ready && t.verifier ? { verifier: t.verifier.conclusion } : {}), ...(ready && t.risk ? { risk: t.risk.level } : {}),
		};
	});
	const rank = (r: CardRival): number[] => [r.state === "in_review" || r.state === "accepted" ? 0 : 1, blocked(r) ? 1 : 0, VERDICT[r.verifier ?? "unavailable"], -r.passed, Number(r.risk?.slice(1) ?? 9), r.unproven ?? UNKNOWN, r.lines ?? UNKNOWN, r.costUsd];
	return rows.sort((a, b) => {
		const [x, y] = [rank(a), rank(b)];
		const at = x.findIndex((v, i) => v !== y[i]);
		return at < 0 ? 0 : x[at]! - y[at]!;
	});
}

/** 几份都等着审时收件箱只占一格：留最早的那份，点进去就能比 */
export function oneSeat(tasks: Task[]): Task[] {
	const waiting = new Map(tasks.filter((t) => t.state === "in_review" && t.relations.rivals?.length).map((t) => [t.id, t]));
	const first = (a: Task, b: Task) => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);
	return tasks.filter((t) => !waiting.has(t.id) || !t.relations.rivals!.some((id) => waiting.has(id) && first(waiting.get(id)!, t)));
}
