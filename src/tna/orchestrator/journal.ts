/**
 * agent 工具调用的流水（PRD T-4）：放行前记意图，看到结果再记结果。运行中断后据此告诉下一次运行
 * 什么做过了、什么不知道做没做；一次运行正常结束就清掉。只管得到会先来问策略的本机 agent。
 */
import type { Task } from "../types.ts";
import { mask } from "../trace/store.ts";
import { clip, type Core } from "./context.ts";
import { reachesOutside } from "./leftovers.ts";
import type { RunHooks } from "./ports.ts";

const SHOWN = 40;

export interface JournalEntry { callId: string; runId: string; action: string; command: number; outside: number; status: "started" | "done" | "failed" }

export function recordEffect(core: Core, task: Task, runId: string, effect: Parameters<NonNullable<RunHooks["onEffect"]>>[0]): void {
	const { db } = core.settings;
	if (effect.ok !== undefined) {
		const settle = (table: string, status: string) => db.run(`UPDATE ${table} SET status=? WHERE tenant_id=? AND task_id=? AND run_id=? AND call_id=?`, status, task.tenantId, task.id, runId, effect.callId);
		settle("tna_orch_journal", effect.ok ? "done" : "failed");
		// 退出码不是 0 不等于没生效：几条连着写的、发出去才超时的，都可能做到一半
		settle("tna_orch_outside", effect.ok ? "done" : "unclear");
		return;
	}
	const outside = effect.command && reachesOutside(task, effect.action);
	db.run("INSERT OR REPLACE INTO tna_orch_journal (tenant_id, task_id, run_id, call_id, action, command, outside, status) VALUES (?,?,?,?,?,?,?,'started')",
		task.tenantId, task.id, runId, effect.callId, mask(effect.action), Number(effect.command), Number(outside));
	// 流水在运行正常结束时就清；这一份留着，取消时列给人看
	if (outside) db.run("INSERT OR REPLACE INTO tna_orch_outside (tenant_id, task_id, run_id, call_id, action, status) VALUES (?,?,?,?,?,'started')", task.tenantId, task.id, runId, effect.callId, mask(effect.action));
}

export function journal(core: Core, tenantId: string, taskId: string): JournalEntry[] {
	return core.settings.db.all<JournalEntry & Record<string, unknown>>(
		"SELECT call_id AS callId, run_id AS runId, action, command, outside, status FROM tna_orch_journal WHERE tenant_id=? AND task_id=? ORDER BY rowid", tenantId, taskId);
}

export function clearJournal(core: Core, tenantId: string, taskId: string, only: "all" | "workspace" = "all"): void {
	core.settings.db.run(`DELETE FROM tna_orch_journal WHERE tenant_id=? AND task_id=?${only === "workspace" ? " AND outside=0" : ""}`, tenantId, taskId);
}

/** 原样再来要人批的命令 */
export const ranOutside = (entries: JournalEntry[]): string[] => [...new Set(entries.filter((e) => e.outside && e.status === "done").map((e) => e.action))];

/** 人对「不知道做没做」的答复 */
export function settleUnknown(core: Core, tenantId: string, taskId: string, happened: boolean): void {
	core.settings.db.run("UPDATE tna_orch_journal SET status=? WHERE tenant_id=? AND task_id=? AND outside=1 AND status='started'", happened ? "done" : "failed", tenantId, taskId);
	core.settings.db.run("UPDATE tna_orch_outside SET status=? WHERE tenant_id=? AND task_id=? AND status='started'", happened ? "done" : "failed", tenantId, taskId);
}

/** 给下一次运行看的清单；命令是数据，逐条转成一行 */
export function journalNote(entries: JournalEntry[]): string | undefined {
	const list = (status: JournalEntry["status"]) => entries.filter((e) => e.status === status).slice(-SHOWN).map((e) => `- ${JSON.stringify(clip(e.action, 300))}`);
	const done = list("done");
	const unknown = list("started");
	return [
		...(done.length ? ["已经执行成功，改动或效果已经在了，不要再做一遍（跑测试这类检查可以重跑）：", ...done] : []),
		...(unknown.length ? ["开始了但没有记到结果：先检查实际状态，确认没生效再做：", ...unknown] : []),
	].join("\n") || undefined;
}
