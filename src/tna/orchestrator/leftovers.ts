/**
 * 取消时已经做过的对外动作（技术方案 §4.3）：列给人逐条处理，系统不自动撤销。
 * 流水在运行正常结束时就清了，所以碰到工作区以外的命令另记一份，留到任务结束。
 */
import { confinedToWorkspace } from "../agents/guard.ts";
import { TnaError } from "../db.ts";
import { repeatable } from "../review/accounted.ts";
import { mask } from "../trace/store.ts";
import type { Ctx, Leftover, Task } from "../types.ts";
import { clip, type Core } from "./context.ts";
import { sameText } from "./ports.ts";

export const LEFTOVER_MIGRATION = {
	id: "orch-leftovers", sql: `
CREATE TABLE tna_orch_outside (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL, call_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (tenant_id, task_id, run_id, call_id)) STRICT;
CREATE TABLE tna_orch_leftover_open (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, task_id)) STRICT;
`,
};

const MAX = 200;

/** 这条命令会不会碰到工作区以外；装依赖、构建这类重跑无害的不算 */
export function reachesOutside(task: Task, command: string): boolean {
	const checks = (task.contract?.criteria ?? []).flatMap((c) => c.command ?? []);
	return !confinedToWorkspace(command, checks) && !repeatable(command);
}

function collect(core: Core, task: Task): Leftover[] {
	const { db } = core.settings;
	const { tenantId, id } = task;
	const ledger: Omit<Leftover, "id">[] = [];
	const items: Omit<Leftover, "id">[] = [];
	for (const e of core.store.effectsOf(tenantId, id)) {
		if (e.status === "done" || e.status === "intended") ledger.push({ what: clip(e.description, 500), certain: e.status === "done", source: "ledger" });
	}
	const seen = new Set<string>();
	for (const row of db.all<{ run_id: string; action: string; status: string }>("SELECT run_id, action, status FROM tna_orch_outside WHERE tenant_id=? AND task_id=? ORDER BY rowid", tenantId, id)) {
		seen.add(sameText(row.action));
		// failed 只来自人的答复：明确说过没有生效
		if (row.status !== "failed") items.push({ what: clip(row.action, 500), certain: row.status === "done", source: "agent", runId: row.run_id });
	}
	// 网关里的 agent 不报每一步的结果：人批准过、放行送到了的，只能说可能做了
	for (const row of db.all<{ run_id: string; request_id: string; operation: string; command: string | null }>("SELECT run_id, request_id, operation, command FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? AND (settled=1 OR sent=1) ORDER BY rowid", tenantId, id)) {
		const answer = task.decisionRequests.find((r) => r.id === row.request_id);
		if (answer?.status !== "resolved" || answer.resolution?.option === 1) continue;
		const command = row.command === null ? undefined : mask(row.command);
		if (command === "" || (command !== undefined && (seen.has(sameText(command)) || !reachesOutside(task, command)))) continue;
		items.push({ what: clip(command ?? row.operation, 500), certain: false, source: "agent", runId: row.run_id });
	}
	return capped(ledger, items).map((item, i) => ({ id: `l${i + 1}`, ...item }));
}

/** 放不下时账本里的先占位置，其余留最近的；少列了几条要写明，不能让人以为这就是全部 */
export function capped<T extends Omit<Leftover, "id">>(ledger: readonly T[], agent: readonly T[], max = MAX): (T | Omit<Leftover, "id">)[] {
	const total = ledger.length + agent.length;
	if (total <= max) return [...ledger, ...agent];
	const kept = ledger.slice(-(max - 1));
	const room = max - 1 - kept.length;
	return [...kept, ...(room ? agent.slice(-room) : []), { what: `还有 ${total - max + 1} 条放不下没有列出，要看全部请查任务的运行记录`, certain: false, source: "agent" }];
}

/** 任务取消之后调用；列过就不再列 */
export function listLeftovers(core: Core, tenantId: string, taskId: string): void {
	const ctx = core.sys(tenantId);
	core.tx(() => {
		const task = core.store.find(ctx, taskId);
		if (!task || task.state !== "cancelled" || task.leftovers) return;
		const items = collect(core, task);
		if (items.length === 0) return;
		core.store.append(ctx, taskId, [{ type: "leftovers.listed", items }]);
		core.settings.db.run("INSERT OR REPLACE INTO tna_orch_leftover_open (tenant_id, task_id, at) VALUES (?,?,?)", tenantId, taskId, core.now());
	});
}

export const openLeftovers = (core: Core, tenantId: string): { task_id: string; at: number }[] =>
	core.settings.db.all<{ task_id: string; at: number }>("SELECT task_id, at FROM tna_orch_leftover_open WHERE tenant_id=? ORDER BY at", tenantId);

/** 人逐条说：已经收拾了，还是留着 */
export function settleLeftover(core: Core, ctx: Ctx, taskId: string, id: string, outcome: "undone" | "kept", note: string): Task {
	return core.once(ctx, "settleLeftover", { taskId, id, outcome, note }, (plain) => {
		const task = core.actable(plain, taskId);
		if (!task.leftovers?.some((l) => l.id === id)) throw new TnaError("not_found", "没有这一条");
		const next = core.store.append(plain, taskId, [{ type: "leftover.settled", id, outcome, ...(note.trim() ? { note: note.trim() } : {}) }]);
		if (next.leftovers!.every((l) => l.outcome)) core.settings.db.run("DELETE FROM tna_orch_leftover_open WHERE tenant_id=? AND task_id=?", plain.tenantId, taskId);
		return next;
	});
}
