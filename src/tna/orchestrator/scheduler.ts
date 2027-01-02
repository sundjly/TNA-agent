/** 调度（技术方案 §6.1）：依赖就绪、并发闸、按阻塞数→风险→年龄排序。 */
import { RISK_ORDER } from "../review/risk.ts";
import type { Task } from "../types.ts";
import { beforeWork } from "./baseline.ts";
import { ADVICE_WAIT, type Core, L0_WAIT, driverKey, humanExecuted, isParent } from "./context.ts";
import { holdForDependencies, recheckDependencies } from "./dependencies.ts";
import { holdForCapacity } from "./capacity.ts";
import { askBlocked, launchRun, purposeOf } from "./run-loop.ts";
import { STARVATION_MS } from "./settings.ts";
import { aggregate } from "./subtasks.ts";
import { launchVerification } from "./verification.ts";
import { happened } from "./wait.ts";

interface Candidate { task: Task; start: () => void }

/** 传递依赖某任务的下游数量 */
function blockingCounts(tasks: Task[]): (id: string) => number {
	const dependents = new Map<string, string[]>();
	for (const t of tasks) {
		for (const dep of t.relations.dependsOn) {
			const list = dependents.get(dep);
			if (list) list.push(t.id);
			else dependents.set(dep, [t.id]);
		}
	}
	return (id) => {
		const seen = new Set([id]);
		for (const current of seen) for (const next of dependents.get(current) ?? []) seen.add(next);
		return seen.size - 1;
	};
}

export function pump(core: Core): void {
	const candidates: Candidate[] = [];
	const all: Task[] = [];
	for (const tenantId of core.tenantIds()) {
		const ctx = core.sys(tenantId);
		const tasks = core.store.list(ctx, { states: ["ready", "running", "waiting", "verifying", "changes_requested"] });
		for (const task of tasks) {
			all.push(task);
			if (core.drivers.has(driverKey(tenantId, task.id))) continue;
			try {
				if (isParent(task)) {
					if (task.state === "waiting") recheckDependencies(core, task);
					else aggregate(core, task.tenantId, task.id);
				}
				else consider(core, task, candidates);
			} catch (err) {
				core.fail(tenantId, task.id, `调度失败：${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}
	if (candidates.length === 0 || core.usedSlots() >= core.settings.slots) return;

	const blocking = blockingCounts(all);
	const now = core.now();
	const rank = (t: Task) => ({
		starved: now - t.updatedAt >= STARVATION_MS ? 1 : 0,
		verifying: t.state === "verifying" ? 1 : 0,
		blocking: blocking(t.id),
		risk: t.risk ? RISK_ORDER[t.risk.level] : 0,
	});
	const ranked = candidates.map((c) => ({ ...c, rank: rank(c.task) })).sort((a, b) =>
		b.rank.starved - a.rank.starved
		// 饿着的按等待时间先后
		|| (a.rank.starved ? a.task.updatedAt - b.task.updatedAt : 0)
		|| b.rank.verifying - a.rank.verifying
		|| b.rank.blocking - a.rank.blocking
		|| b.rank.risk - a.rank.risk
		|| a.task.createdAt - b.task.createdAt
		|| (a.task.id < b.task.id ? -1 : 1));
	for (const c of ranked) {
		if (core.usedSlots() >= core.settings.slots) return;
		try {
			c.start();
		} catch (err) {
			// 一个任务开不了跑只算它自己的：不能让排在后面的（别的项目、租户）陪着停
			core.fail(c.task.tenantId, c.task.id, `调度失败：${err instanceof Error ? err.message : String(err)}`);
		}
	}
}

function consider(core: Core, task: Task, out: Candidate[]): void {
	const { tenantId, id } = task;
	if (task.state === "verifying") {
		out.push({ task, start: () => launchVerification(core, tenantId, id) });
		return;
	}
	if (task.state === "waiting") {
		// 只有「运行停在网关审批上」需要接回去，而且不占执行槽
		const run = core.state(tenantId, id).activeRun;
		if (run && run.runId === task.currentRunId) launchRun(core, tenantId, id);
		else if (task.waitingOn?.until) checkWait(core, task);
		else recheckDependencies(core, task);
		return;
	}
	if (humanExecuted(task) || !task.contract) return;
	if (task.contract.autonomy === "L0" && !canAdvise(core, task)) {
		// 不能停在「执行中但没人执行」：进入人看得见的等待
		if (task.state === "running" || (task.state === "ready" && task.advice)) {
			core.update(tenantId, id, (s) => { delete s.activeRun; });
			core.append(tenantId, core.sys(tenantId).actor, id, { type: "waiting.entered", on: { kind: "human", reason: task.advice ? ADVICE_WAIT : L0_WAIT } });
		}
		return;
	}
	// running 也要查：上游可能已经离开 in_review。有可接回的运行时不查，它早就开跑了
	const resumable = task.state === "running" && core.state(tenantId, id).activeRun?.runId === task.currentRunId && task.currentRunId !== undefined;
	if (!resumable && holdForDependencies(core, task)) return;
	const first = beforeWork(core, task);
	if (first === "hold") return;
	if (first !== "go") {
		out.push({ task, start: first });
		return;
	}
	// 开跑的那一刻再看：同一轮里排在前面的可能刚撞上
	out.push({ task, start: () => { if (resumable || !holdForCapacity(core, task, purposeOf(core, task))) launchRun(core, tenantId, id); } });
}

/** L0 只让 agent 看一遍、说说怎么做，每个任务一次。已经动过手的不算；执行端保证不了只读的也不跑 */
function canAdvise(core: Core, task: Task): boolean {
	if (task.advice || !(task.state === "ready" || (task.state === "running" && task.adviceRunId !== undefined && task.adviceRunId === task.currentRunId))) return false;
	const { agent } = core.executorOf(task, "advise");
	return core.settings.executor.readsOnly?.(agent) === true;
}

/** 等到了就带着结果续跑；超过上限交给人 */
function checkWait(core: Core, task: Task): void {
	const { tenantId, id } = task;
	const { kind, reason, until } = task.waitingOn!;
	if (kind === "capacity") {
		// 还没用掉的反馈留着：这里没有新消息要告诉 agent
		if (core.now() >= until!.at!) core.append(tenantId, core.sys(tenantId).actor, id, core.tasks.leaveWaiting(task, "额度该恢复了，再试一次"));
		return;
	}
	const news = happened(core, task, until!);
	if (news === undefined && core.now() < until!.deadline) return;
	core.tx(() => {
		if (news === undefined) return askBlocked(core, task, { runId: task.currentRunId! }, `${reason}，超过上限还没等到`);
		core.update(tenantId, id, (s) => { s.feedback = `你之前在${reason}。结果：${news}`; });
		core.append(tenantId, core.sys(tenantId).actor, id, { type: "waiting.left", to: "running", reason: news });
	});
}
