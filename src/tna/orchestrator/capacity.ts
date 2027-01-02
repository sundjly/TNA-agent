/**
 * 等容量（技术方案 §6.5.3）：模型账号的额度用完、被限流、模型端过载，是等，不是失败。
 * 到点自己接着做，不问人；等太久、要人充值的才问。只换人在契约里点过名的备选，不换账号。
 */
import type { ExecutorChoice, Task, WaitingOn } from "../types.ts";
import { looksLikeRunnerAgent } from "../agents/runner-types.ts";
import { type ActiveRun, type Core, driverKey, humanExecuted } from "./context.ts";
import type { Capacity } from "./ports.ts";
import { CAPACITY_BACKOFF_MIN, CAPACITY_BLIND_MS, CAPACITY_LONGEST_MS, CAPACITY_SWITCH_MS } from "./settings.ts";

/** 输出不到这么多，不算干过活：吐几个字就被拒的不重新计时 */
const PROGRESS_TOKENS = 500;
/** 恢复的那一刻往往还没真放开 */
const GRACE_MS = 60_000;

/** 连着被拒的这一段；中间干过活就重新算 */
export interface Dry { who: string; since: number; tries: number; output: number }

/** 一个执行者没有容量的记录。hopeless = 等不回来，要人处理 */
export interface DryExecutor { until: number; resetAt?: number; hopeless?: true }

const PURPOSES = ["work", "plan"] as const;
const keyOf = (task: Task, label: string): string => driverKey(task.tenantId, label);

function again(prior: Dry | undefined, who: string, output: number, now: number): Dry {
	return prior?.who === who && output - prior.output < PROGRESS_TOKENS ? { ...prior, tries: prior.tries + 1 } : { who, since: now, tries: 0, output };
}

/** 下次什么时候再试。对方说的时间已经过了，就当没说 */
function next(capacity: Capacity, dry: Dry, now: number): { at: number; resetAt?: number } {
	const backoff = (n: number): number => now + CAPACITY_BACKOFF_MIN[Math.min(n, CAPACITY_BACKOFF_MIN.length - 1)]! * 60_000;
	const { resetAt } = capacity;
	if (resetAt === undefined || resetAt <= now) return { at: backoff(dry.tries) };
	// 总说马上就好、到点又不行的，也得越等越久
	return { at: Math.max(resetAt + GRACE_MS, dry.tries > 0 ? backoff(dry.tries - 1) : 0), resetAt };
}

/** 已经有一个任务在为这个执行者问人，还没答。看任务本身，不靠内存：重启后、过了多久都一样 */
function asking(core: Core, task: Task, who: string): boolean {
	return core.store.list(core.sys(task.tenantId), { states: ["waiting"] })
		.some((t) => t.id !== task.id && t.decisionRequests.some((r) => r.status === "open") && core.state(t.tenantId, t.id).askedFor === who);
}

function waitingOn(who: string, { at, resetAt }: { at: number; resetAt?: number }, asked = false): WaitingOn {
	const time = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
	return { kind: "capacity", reason: asked ? `等 ${who} 的额度恢复：已经在另一个任务里问你怎么办，${time(at)} 再试` : resetAt === undefined ? `等 ${who} 的额度恢复：没说什么时候，${time(at)} 再试` : `等 ${who} 的额度恢复：预计 ${time(resetAt)}`, until: { at, deadline: at } };
}

/** 契约里点过名、现在接得上手的备选。网关的工作区在它自己那边，接不了别人做到一半的 */
function successor(core: Core, task: Task, label: string): ExecutorChoice | undefined {
	const fallback = task.contract?.fallback;
	if (!fallback || humanExecuted(task)) return undefined;
	const known = core.agents(task.tenantId).find((a) => a.id === fallback.agent);
	if (!known || known.offline) return undefined;
	const current = core.executorOf(task);
	const other = core.executorOf({ ...task, contract: { ...task.contract!, executor: fallback } });
	const here = (e: typeof current): boolean => !e.remote || (e.agent !== undefined && looksLikeRunnerAgent(e.agent));
	if (other.label === current.label || other.label === label || !here(current) || !here(other)) return undefined;
	const dry = core.dry.get(keyOf(task, other.label));
	return dry && dry.until > core.now() ? undefined : fallback;
}

/** 原工作区、同一份契约和预算，换备选接着做。须在事务内调用 */
function relay(core: Core, task: Task, label: string, fallback: ExecutorChoice): void {
	const { tenantId, id } = task;
	core.append(tenantId, core.sys(tenantId).actor, id, { type: "executor.changed", executor: fallback, reason: `${label} 没有额度了，换契约里的备选在原工作区接着做` });
	core.update(tenantId, id, (s) => {
		delete s.activeRun;
		delete s.dry;
		// 新来的没见过之前的对话，也没法只替人补一个报告块
		delete s.repair;
		if (task.runs === 0) return;
		s.replayHistory = true;
		s.nextReason ??= "recovered";
		s.authors = [...new Set([...s.authors ?? [], label])];
		s.feedback = [s.feedback, `这个任务之前由 ${label} 做，它的额度用完了，换你在同一个工作区接着做。工作区里是它已经做了的改动：先看 git status 和 git diff，在它的基础上接着做，不要推倒重来。`].filter(Boolean).join("\n");
	});
}

/** 一次运行因为没有容量停下。返回字符串 = 等下去没用，要拿它去问人。须在事务内调用 */
export function outOfCapacity(core: Core, task: Task, run: ActiveRun, capacity: Capacity): string | undefined {
	const { tenantId, id } = task;
	const now = core.now();
	const who = run.executor?.label ?? core.executorOf(task, run.purpose).label;
	const key = keyOf(task, who);
	const dry = again(core.state(tenantId, id).dry, who, task.usage.outputTokens, now);
	const when = next(capacity, dry, now);
	const hopeless = capacity.topUp === true || (when.resetAt === undefined ? now - dry.since >= CAPACITY_BLIND_MS : when.at - dry.since >= CAPACITY_LONGEST_MS);
	const later = now + CAPACITY_BACKOFF_MIN.at(-1)! * 60_000;
	core.dry.set(key, hopeless ? { until: later, hopeless: true } : { until: when.at, ...(when.resetAt === undefined ? {} : { resetAt: when.resetAt }) });
	core.update(tenantId, id, (s) => {
		delete s.activeRun;
		s.nextReason = "recovered";
		s.dry = dry;
		delete s.askedFor;
	});
	const fallback = hopeless || when.at - now >= CAPACITY_SWITCH_MS || now - dry.since >= CAPACITY_SWITCH_MS ? successor(core, task, who) : undefined;
	if (fallback) {
		relay(core, task, who, fallback);
		return undefined;
	}
	const told = hopeless && asking(core, task, who);
	if (hopeless && !told) {
		core.update(tenantId, id, (s) => {
			delete s.dry;
			s.askedFor = who;
		});
		return capacity.topUp ? `${who} 的余额或消费上限用完了，等不回来，要充值或调上限`
			: when.resetAt !== undefined ? `${who} 的额度要到 ${new Date(when.resetAt).toISOString()} 才恢复，太久了`
			: `${who} 一直没有额度，已经等了 ${Math.round((now - dry.since) / 3_600_000)} 小时`;
	}
	core.append(tenantId, core.sys(tenantId).actor, id, { type: "waiting.entered", on: waitingOn(who, told ? { at: later } : when, told) });
	return undefined;
}

/** 开跑之前：已知这个执行者没有容量，就不去撞。返回 true = 这次不开跑 */
export function holdForCapacity(core: Core, task: Task, purpose: ActiveRun["purpose"]): boolean {
	const { tenantId, id } = task;
	const who = core.executorOf(task, purpose).label;
	const dry = core.dry.get(keyOf(task, who));
	// 为它问过人的那个任务：人答了「继续」，就是要它再试
	if (!dry || dry.until <= core.now() || core.state(tenantId, id).askedFor === who) return false;
	return core.tx(() => {
		const fallback = dry.hopeless || dry.until - core.now() >= CAPACITY_SWITCH_MS ? successor(core, task, who) : undefined;
		if (fallback) {
			relay(core, task, who, fallback);
			return true;
		}
		// 要人处理、却还没有谁在问（之前那个换了备选，或者问完被取消了）：这个去试，还不行就由它来问
		const asked = dry.hopeless === true;
		if (asked && !asking(core, task, who)) return false;
		// 等完回来已经不是「要求修改」这个状态了：为什么重跑要先记下
		if (task.state === "changes_requested") core.update(tenantId, id, (s) => { s.nextReason ??= "changes"; });
		core.append(tenantId, core.sys(tenantId).actor, id, { type: "waiting.entered", on: waitingOn(who, { at: dry.until, ...(dry.resetAt === undefined ? {} : { resetAt: dry.resetAt }) }, asked) });
		return true;
	});
}

/** 验证途中没有容量：活已经做完了，最多等一个额度窗口，再久不如交给人看。返回 false = 不等。须在事务内调用 */
export function verifyLater(core: Core, task: Task, seq: number, capacity: Capacity): boolean {
	const { tenantId, id } = task;
	const now = core.now();
	const dry = again(core.state(tenantId, id).dry, `verify:${seq}`, 0, now);
	const when = next(capacity, dry, now);
	if (capacity.topUp || when.at - dry.since > CAPACITY_BLIND_MS) return false;
	core.update(tenantId, id, (s) => { s.dry = dry; });
	core.append(tenantId, core.sys(tenantId).actor, id, { type: "waiting.entered", on: waitingOn("验证模型", when) });
	return true;
}

/** 用上了：这个执行者有容量。在等它的别的任务一起放行，不必等到原定时刻，也不用人挨个点。须在事务内调用 */
export function hasCapacity(core: Core, task: Task, label: string): void {
	const { tenantId } = task;
	core.dry.delete(keyOf(task, label));
	for (const t of core.store.list(core.sys(tenantId), { states: ["waiting"] })) {
		if (t.id === task.id || t.waitingOn?.kind !== "capacity" || t.resumeTo || !PURPOSES.some((p) => core.executorOf(t, p).label === label)) continue;
		core.update(tenantId, t.id, (s) => { delete s.dry; });
		core.append(tenantId, core.sys(tenantId).actor, t.id, core.tasks.leaveWaiting(t, "额度已经恢复，接着做"));
	}
}

/** 等容量的任务，人说现在就再试一次。须在事务内调用 */
export function tryNow(core: Core, task: Task): void {
	for (const purpose of PURPOSES) core.dry.delete(keyOf(task, core.executorOf(task, purpose).label));
	core.update(task.tenantId, task.id, (s) => { delete s.dry; });
}
