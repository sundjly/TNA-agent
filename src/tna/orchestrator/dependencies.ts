/**
 * 等别的任务（技术方案 §4.1、§6.1）：依赖没好就进等待、写明在等谁；好了自动回来；等不到了告诉人。
 * 不占执行槽，等待记在任务事件里，重启后照样算数。
 */
import { canonicalJson } from "../db.ts";
import type { Task, WaitingOn } from "../types.ts";
import { clip, type Core } from "./context.ts";

/** 同项目的写出标题；别的项目的只给编号，标题不能顺着说明漏给看不见它的人 */
function waitOn(core: Core, task: Task, pending: string[]): WaitingOn {
	const name = (id: string): string => {
		const dep = core.store.get(core.sys(task.tenantId), id);
		return dep.project === task.project ? `「${clip(dep.title, 60)}」（${id}）` : id;
	};
	return { kind: "dependency", reason: `等依赖完成：${pending.map(name).join("、")}`, taskIds: pending };
}

/** 依赖被取消就永远等不到了：停下来告诉人 */
function dead(core: Core, task: Task, pending: string[]): boolean {
	const gone = pending.find((id) => core.store.get(core.sys(task.tenantId), id).state === "cancelled");
	if (gone) core.fail(task.tenantId, task.id, `依赖的任务 ${gone} 已取消`, "dependency");
	return gone !== undefined;
}

/** 开跑（或聚合）之前查：返回 true = 还不能继续，已经转等待或失败 */
export function holdForDependencies(core: Core, task: Task): boolean {
	const { tenantId, id } = task;
	const pending = core.store.pendingDependencies(core.sys(tenantId), task);
	if (pending.length === 0) return false;
	if (dead(core, task, pending)) return true;
	core.tx(() => {
		// 等完回来已经不是「要求修改」这个状态了：为什么重跑要先记下
		if (task.state === "changes_requested") core.update(tenantId, id, (s) => { s.nextReason ??= "changes"; });
		core.append(tenantId, core.sys(tenantId).actor, id, { type: "waiting.entered", on: waitOn(core, task, pending) });
	});
	return true;
}

/** 正在等依赖的：好了就回去，等的对象变了就改说明 */
export function recheckDependencies(core: Core, task: Task): void {
	const { tenantId, id, waitingOn } = task;
	if (waitingOn?.kind !== "dependency" || waitingOn.until) return;
	const ctx = core.sys(tenantId);
	const pending = core.store.pendingDependencies(ctx, task);
	if (dead(core, task, pending)) return;
	if (pending.length > 0 && canonicalJson(pending) === canonicalJson(waitingOn.taskIds ?? [])) return;
	const back = core.tasks.leaveWaiting(task, "依赖已就绪");
	if (pending.length === 0) core.append(tenantId, ctx.actor, id, back);
	else core.append(tenantId, ctx.actor, id, { ...back, reason: "等的依赖变了" }, { type: "waiting.entered", on: waitOn(core, task, pending) });
}
