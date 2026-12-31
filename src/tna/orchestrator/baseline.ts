/**
 * 开工前先把机器判据在起点上跑一遍（技术方案 §6.3.0）：本来就红的，趁人刚确认完契约、
 * agent 的钱还没花，先问清楚。做不成一律照旧开工，不拦。
 */
import { TnaError } from "../db.ts";
import { mask } from "../trace/store.ts";
import type { Ctx, Task } from "../types.ts";
import { clip, type Core, type Driver, errorText, humanExecuted, isParent } from "./context.ts";
import { liveRivals } from "./rivals.ts";
import { ask, repoOf } from "./run-loop.ts";
import { PLAN_TIMEOUT_MIN } from "./settings.ts";
import { upstreamOf } from "./stack.ts";

export const BASELINE_MIGRATION = {
	id: "orch-baseline", sql: `
CREATE TABLE tna_orch_green (tenant_id TEXT NOT NULL, repo TEXT NOT NULL, base TEXT NOT NULL, command TEXT NOT NULL, PRIMARY KEY (tenant_id, repo, base, command)) STRICT;
CREATE TABLE tna_orch_known_red (tenant_id TEXT NOT NULL, project TEXT NOT NULL, repo TEXT NOT NULL, command TEXT NOT NULL, by_actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, project, repo, command)) STRICT;
`,
};

/** judge = 不靠它判断，交给人看；fix = 修好它也算这件事。earlier = 沿用同一条检查以前的答复 */
export interface Ruling { kind: "judge" | "fix"; by?: string; at?: number; earlier?: true }
/** how 中英文界面都直接显示，不用译：exit 1、timeout 600s */
export interface RedCheck { command: string; text: string; how: string; tail: string; ruling?: Ruling }
/** 没有 ruling 的还等着人定 */
export interface Baseline { red: RedCheck[] }

const TAIL = 400;
/** 命令不存在、不能执行：再跑一次也一样 */
const NOT_RUNNABLE = new Set([126, 127]);

const machineChecks = (core: Core, task: Task, repo = repoOf(core, task)) =>
	(task.contract?.criteria ?? []).filter((c) => c.check === "machine" && c.command !== undefined && (c.repo === undefined || c.repo === repo));

function wanted(core: Core, task: Task): boolean {
	const { baseline, executor, practice } = core.settings;
	const state = core.state(task.tenantId, task.id);
	return baseline && !practice && executor.prepare !== undefined && executor.fork !== undefined
		&& task.state === "ready" && task.runs === 0 && !humanExecuted(task) && !isParent(task) && task.contract?.autonomy !== "L0"
		// 有话要带给 agent 的（人交还回来的、纠正过的）：工作区已经不是起点了
		&& state.baseline === undefined && state.nextReason === undefined && state.feedback === undefined && upstreamOf(core, task) === undefined && machineChecks(core, task).length > 0;
}

/** 比稿里替大家去跑、去问的那一份：最早的 */
const leadOf = (core: Core, task: Task): Task =>
	[task, ...liveRivals(core, task)].reduce((a, b) => (b.createdAt < a.createdAt || (b.createdAt === a.createdAt && b.id < a.id) ? b : a));

const undecided = (baseline: Baseline | undefined): RedCheck[] => (baseline?.red ?? []).filter((r) => r.ruling === undefined);

/** 领头的那份还会给出结论：正要跑，或问题还在等人。被人接管、降到只给建议的不会再答，不等它 */
const answering = (core: Core, lead: Task): boolean => wanted(core, lead) || (undecided(core.state(lead.tenantId, lead.id).baseline).length > 0
	&& (lead.state === "waiting" ? lead.decisionRequests.some((r) => r.status === "open") : lead.state === "ready" && lead.contract?.autonomy !== "L0"));

/** 接着前一步做的：前一步没过、人说过不靠它判断的检查，到这一步还是一样。它修好了的不带过来 */
function inherit(core: Core, task: Task): void {
	const upstream = upstreamOf(core, task);
	if (!upstream || task.state !== "ready" || task.runs > 0 || core.state(task.tenantId, task.id).baseline !== undefined) return;
	const passed = new Set((upstream.contract?.criteria ?? []).filter((c) => c.status === "pass").map((c) => c.command));
	const red = (core.state(task.tenantId, upstream.id).baseline?.red ?? []).filter((r) => r.ruling?.kind === "judge" && !passed.has(r.command));
	if (red.length > 0) core.update(task.tenantId, task.id, (s) => { s.baseline = { red }; });
}

/** 可以开跑了吗：go = 可以；hold = 在等别的；函数 = 先做这一步，占一个执行槽 */
export function beforeWork(core: Core, task: Task): "go" | "hold" | (() => void) {
	const { tenantId, id } = task;
	inherit(core, task);
	const mine = core.state(tenantId, id).baseline;
	if (task.state === "ready" && undecided(mine).length > 0) {
		// 问题没问出去（打断额度用完过）：再问一次
		core.tx(() => askRed(core, task, undecided(mine)));
		return "hold";
	}
	if (!wanted(core, task)) return "go";
	const lead = leadOf(core, task);
	if (lead.id !== id) {
		const theirs = core.state(tenantId, lead.id).baseline;
		if (theirs && undecided(theirs).length === 0) {
			core.update(tenantId, id, (s) => { s.baseline = theirs; });
			return "go";
		}
		if (answering(core, lead)) return "hold";
	}
	return () => launchBaseline(core, tenantId, id);
}

function launchBaseline(core: Core, tenantId: string, taskId: string): void {
	core.drive(tenantId, taskId, { runId: "baseline" }, async (driver) => {
		const task = core.store.get(core.sys(tenantId), taskId);
		const red = await core.trace.begin(task, { kind: "check", name: "开工前先跑一遍检查" })
			.run(() => tryChecks(core, driver, task), (r) => ({ attrs: { failed: r.length } }))
			// 装不好、开不了副本：不是检查的错。照旧开工，真有问题的由开跑那一步报
			.catch((err): RedCheck[] => {
				if (!driver.dead) console.warn(`[tna] 任务 ${taskId} 开工前没跑成检查：${errorText(err)}`);
				return [];
			});
		if (driver.dead) return;
		core.tx(() => {
			const fresh = core.store.get(core.sys(tenantId), taskId);
			if (!wanted(core, fresh)) return;
			for (const r of red) {
				const ruling = settled(core, fresh, r.command);
				if (ruling) r.ruling = ruling;
			}
			core.update(tenantId, taskId, (s) => { s.baseline = { red }; });
			if (undecided({ red }).length > 0) askRed(core, fresh, undecided({ red }));
		});
	});
}

/** 不用问人的：流水线来的本来就是来修红的；同一条检查有人答过、之后在起点上一直没过过的 */
function settled(core: Core, task: Task, command: string): Ruling | undefined {
	if (task.origin?.kind === "ci") return { kind: "fix" };
	const known = core.settings.db.get<{ by_actor: string; at: number }>("SELECT by_actor, at FROM tna_orch_known_red WHERE tenant_id=? AND project=? AND repo=? AND command=?", task.tenantId, task.project, repoOf(core, task), command);
	return known && { kind: "judge", by: known.by_actor, at: known.at, earlier: true };
}

async function tryChecks(core: Core, driver: Driver, task: Task): Promise<RedCheck[]> {
	const { db, executor, policy, checkTimeoutMs } = core.settings;
	const { tenantId, id, project } = task;
	const repo = repoOf(core, task);
	const sessionRef = core.sessionOf(tenantId, id, repo);
	// 停机时也要停下：准备命令还在跑的话，重启后会和新的一次抢同一个工作区
	const stopping = new AbortController();
	void driver.released.then(() => stopping.abort());
	const signal = AbortSignal.any([driver.cancel.signal, stopping.signal]);
	// 每条命令只跑一次；策略不放行的不跑，由验证那一步照旧标成需人判断
	const checks = new Map(machineChecks(core, task, repo).map((c) => [c.command!, c.text]));
	for (const command of checks.keys()) if (policy.evaluate({ tool: "bash", command }, { repo, team: tenantId }).decision !== "allow") checks.delete(command);
	if (checks.size === 0) return [];
	driver.busy = true;
	try {
		const { baseCommit } = await executor.prepare!({ tenantId, taskId: id, repo, sessionRef }, signal);
		if (baseCommit) for (const command of checks.keys()) if (db.get("SELECT 1 AS ok FROM tna_orch_green WHERE tenant_id=? AND repo=? AND base=? AND command=?", tenantId, repo, baseCommit, command)) checks.delete(command);
		if (checks.size === 0) return [];
		signal.throwIfAborted();
		const fork = await executor.fork!(sessionRef, signal);
		const red: RedCheck[] = [];
		try {
			for (const [command, text] of checks) {
				let r = await fork.exec(command, checkTimeoutMs);
				// 时好时坏的不拿来问人
				if (r.code !== 0 && !r.timedOut && !NOT_RUNNABLE.has(r.code) && !signal.aborted) r = await fork.exec(command, checkTimeoutMs);
				signal.throwIfAborted();
				if (r.code === 0 && !r.timedOut) {
					if (baseCommit) db.run("INSERT OR IGNORE INTO tna_orch_green (tenant_id, repo, base, command) VALUES (?,?,?,?)", tenantId, repo, baseCommit, command);
					db.run("DELETE FROM tna_orch_known_red WHERE tenant_id=? AND project=? AND repo=? AND command=?", tenantId, project, repo, command);
					continue;
				}
				red.push({ command, text, how: r.timedOut ? `timeout ${Math.round(checkTimeoutMs / 1000)}s` : `exit ${r.code}`, tail: mask(`${r.stdout}\n${r.stderr}`.trim()).slice(-TAIL) });
			}
		} finally {
			await fork.close();
		}
		return red;
	} finally {
		driver.busy = false;
	}
}

const FIX = 0;
const JUDGE = 1;

function askRed(core: Core, task: Task, red: RedCheck[]): void {
	const each = Math.floor(700 / red.length);
	core.append(task.tenantId, core.sys(task.tenantId).actor, task.id, { type: "waiting.entered", on: { kind: "human", reason: "有检查在开工前就不通过" } });
	ask(core, core.store.get(core.sys(task.tenantId), task.id), { runId: "baseline" }, {
		kind: "choice",
		question: clip(`还没开工，${red.length} 项检查已经不通过，怎么办？\n${red.map((r) => clip([`${r.text}: ${r.command} → ${r.how}`, r.tail].filter(Boolean).join("\n"), each)).join("\n\n")}`, 1000),
		options: [
			{ label: "修好它也算这件事", consequence: "照常开工。做完它必须通过" },
			{ label: "不靠它判断，做完由我看", consequence: "照常开工。做完还不通过不算 agent 没做好，标成需要你判断；这个仓库里同一项检查以后也照这样办，直到它在开工前通过一次" },
			{ label: "我修好了，重新查一遍", consequence: "从仓库现在的内容重新开始，再查一次" },
		],
		// 放宽检查要人自己选，不推荐
		recommended: FIX, timeout: { afterMin: PLAN_TIMEOUT_MIN, defaultOption: "keep_waiting" },
	}, "baseline");
}

/** 须在结算决策的同一事务里 */
export function resolveBaseline(core: Core, ctx: Ctx, task: Task, requestId: string, option: number): void {
	const { tenantId, id, project } = task;
	// 会管到这个仓库以后的任务，还记在这个人名下：令牌代答不算
	if (option === JUDGE && ctx.actor.via !== undefined) throw new TnaError("forbidden", "这件事只能本人在界面或命令行做");
	const at = core.now();
	const by = ctx.actor.id;
	const repo = repoOf(core, task);
	core.update(tenantId, id, (s) => {
		if (option !== JUDGE && option !== FIX) {
			// 说给系统听的，不用写进提示词
			s.answered.push(requestId);
			delete s.baseline;
			s.sessionEpoch = (s.sessionEpoch ?? 0) + 1;
			return;
		}
		for (const r of undecided(s.baseline)) {
			r.ruling = { kind: option === JUDGE ? "judge" : "fix", by, at };
			if (option === JUDGE) core.settings.db.run("INSERT OR REPLACE INTO tna_orch_known_red (tenant_id, project, repo, command, by_actor, at) VALUES (?,?,?,?,?,?)", tenantId, project, repo, r.command, by, at);
		}
	});
}

/** 人说过不靠它判断的：没过也只是「需人判断」。通过的不动，从不改成通过 */
export function excused(baseline: Baseline | undefined, command: string | undefined): string | undefined {
	const r = baseline?.red.find((x) => x.command === command && x.ruling?.kind === "judge");
	if (!r) return undefined;
	const { by, at, earlier } = r.ruling!;
	return earlier ? `这项检查开工前就不通过，沿用 ${by} 在 ${new Date(at!).toISOString().slice(0, 10)} 的答复，不靠它判断：${r.text}` : `这项检查开工前就不通过，${by} 说不靠它判断：${r.text}`;
}
