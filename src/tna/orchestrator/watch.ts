/** 关注者（技术方案 §7.4）：不用他做什么，任务走到要紧的一步时告诉他一声。 */
import { TnaError } from "../db.ts";
import type { Ctx, Task, TaskEvent, TaskState } from "../types.ts";
import type { Core } from "./context.ts";

export const WATCH_MIGRATION = {
	id: "orch-watch", sql: "CREATE TABLE tna_orch_watch_news (tenant_id TEXT NOT NULL, actor TEXT NOT NULL, task_id TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, actor, task_id)) STRICT;",
};

const MAX_WATCHERS = 50;

/** 只说人会想知道的几步；开跑、自检这些过程不打扰 */
const NEWS: Partial<Record<TaskState, string>> = {
	waiting: "你关注的任务停下来等人", in_review: "你关注的任务做完了，在等审阅", changes_requested: "你关注的任务被要求修改",
	failed: "你关注的任务失败了", accepted: "你关注的任务验收通过", cancelled: "你关注的任务取消了",
};
const MOVES = new Set<TaskEvent["body"]["type"]>(["waiting.entered", "decision.requested", "review.ready", "changes.requested", "task.failed", "task.accepted", "task.cancelled"]);

/** 等依赖、等外部条件不是等人，条件到了自己接着做 */
const news = (task: Task): string | undefined => (task.state === "waiting" && task.waitingOn?.kind === "dependency" ? undefined : NEWS[task.state]);

/** 自己随时能关注或取消；替别人加减要能操作这个任务，对方得是同项目成员 */
export function setWatcher(core: Core, ctx: Ctx, taskId: string, who: string | undefined, on: boolean): Task {
	return core.once(ctx, "setWatcher", { taskId, who, on }, (plain) => {
		const person = who?.trim() || plain.actor.id;
		const task = person === plain.actor.id ? core.readable(plain, taskId) : core.actable(plain, taskId);
		if (on && !core.isMember(plain.tenantId, task.project, person)) throw new TnaError("invalid_input", "只能让同项目的成员关注");
		if (task.ownership.watchers.includes(person) === on) return task;
		if (on && task.ownership.watchers.length >= MAX_WATCHERS) throw new TnaError("invalid_input", `关注的人太多了（最多 ${MAX_WATCHERS} 个）`);
		if (!on) core.settings.db.run("DELETE FROM tna_orch_watch_news WHERE tenant_id=? AND actor=? AND task_id=?", plain.tenantId, person, taskId);
		return core.store.append(plain, taskId, [{ type: on ? "watcher.added" : "watcher.removed", who: person }]);
	});
}

/** 事件落库之后：给关注者各记一条。自己做的、本来就会收到这一条的不记 */
export function tellWatchers(core: Core, e: TaskEvent): void {
	if (!MOVES.has(e.body.type)) return;
	const task = core.store.find(core.sys(e.tenantId), e.taskId);
	if (!task || !news(task) || task.ownership.watchers.length === 0) return;
	for (const who of task.ownership.watchers) {
		if (who === e.actor.id || who === task.ownership.delegator || task.ownership.reviewers.includes(who)) continue;
		core.settings.db.run("INSERT OR REPLACE INTO tna_orch_watch_news (tenant_id, actor, task_id, state, at) VALUES (?,?,?,?,?)", e.tenantId, who, e.taskId, task.state, e.at);
	}
}

/** 看过任务就不再提 */
export function seenNews(core: Core, ctx: Ctx, taskId: string): void {
	core.settings.db.run("DELETE FROM tna_orch_watch_news WHERE tenant_id=? AND actor=? AND task_id=?", ctx.tenantId, ctx.actor.id, taskId);
}

/** 任务已经走到别的状态的，旧消息作废 */
export function watchNews(core: Core, ctx: Ctx): { task: Task; ask: string; at: number }[] {
	return core.settings.db.all<{ task_id: string; state: TaskState; at: number }>("SELECT task_id, state, at FROM tna_orch_watch_news WHERE tenant_id=? AND actor=? ORDER BY at DESC LIMIT 100", ctx.tenantId, ctx.actor.id).flatMap((row) => {
		const task = core.store.find(ctx, row.task_id);
		return task && task.state === row.state && news(task) ? [{ task, ask: NEWS[row.state] ?? "", at: row.at }] : [];
	});
}
