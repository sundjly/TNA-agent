/** 记忆矛盾的后台比对、结论与收件箱（技术方案 §5.3.2）。规则与记录在记忆模块，这里管排期、花费、重跑和打断。 */
import { TnaError } from "../db.ts";
import type { Replaced } from "../memory/service.ts";
import { localDay } from "../review/focus.ts";
import type { Ctx, InboxItem } from "../types.ts";
import { knownConflicts } from "./attribution.ts";
import type { Core } from "./context.ts";
import type { MemoryCommands } from "./learning.ts";
import { replacedRecall } from "./recall.ts";
import { rerunAffected } from "./rerun.ts";
import { DELIVERY_BACKOFF_MIN } from "./settings.ts";

export const COMPARE_MIGRATION = {
	id: "orch-compare",
	sql: "CREATE TABLE tna_orch_compare_calls (tenant_id TEXT NOT NULL, day INTEGER NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (tenant_id, day)) STRICT;",
};
/** 每个租户每天最多问模型这么多次，用完第二天接着比 */
export const COMPARE_CALLS_PER_DAY = 300;
/** 用到这么多次，补比存量的就停：剩下的留给当天新来的 */
export const STOCK_CALLS_PER_DAY = 200;
const DAY = 86_400_000;

const today = (core: Core): number => Math.floor(core.now() / DAY);
/** 今天还有名额就占一个，返回怎么退还；没有名额返回 undefined */
function claimCall(core: Core, tenantId: string, limit: number): (() => void) | undefined {
	const { db } = core.settings;
	const day = today(core);
	const { changes } = db.run(`INSERT INTO tna_orch_compare_calls (tenant_id, day, calls) VALUES (?,?,1) ON CONFLICT (tenant_id, day) DO UPDATE SET calls=calls+1 WHERE calls<?`, tenantId, day, limit);
	return changes === 0 ? undefined : () => void db.run("UPDATE tna_orch_compare_calls SET calls=calls-1 WHERE tenant_id=? AND day=?", tenantId, day);
}

/** 旧的那条不再作数：和人纠正走同一条路 */
function retired(core: Core, ctx: Ctx, pairs: readonly Replaced[]): { rerun: boolean; recall?: string } {
	const losers = pairs.map((p) => p.loser);
	if (losers.length === 0) return { rerun: false };
	return { rerun: rerunAffected(core, ctx.actor, ctx.tenantId, losers), ...replacedRecall(core, ctx, losers, false) };
}

const limitOf = (w: { stock: boolean }): number => (w.stock ? STOCK_CALLS_PER_DAY : COMPARE_CALLS_PER_DAY);

/** 有没有现在就能比的：定时检查每隔几秒来问一次，没事就别开工 */
function due(core: Core, tenantId: string): boolean {
	const { supersessions } = core.memory.store;
	if (supersessions.window(tenantId, false, core.now())) return true;
	const waiting = supersessions.window(tenantId, true, core.now());
	if (!waiting || !core.settings.judge) return false;
	return (core.settings.db.get<{ calls: number }>("SELECT calls FROM tna_orch_compare_calls WHERE tenant_id=? AND day=?", tenantId, today(core))?.calls ?? 0) < limitOf(waiting);
}

/** 把一个租户欠着的比对做掉。同时只有一份在跑；停机后从记下的进度接着来 */
export function compareMemories(core: Core, tenantId: string): void {
	const key = `judge\0${tenantId}`;
	// 正跑着的那份每一步都重新看欠账，新来的它会接上
	if (!core.started || core.stopped || core.jobs.has(key) || !due(core, tenantId)) return;
	void core.job(key, async () => {
		const { memory, settings } = core;
		const ctx = core.sys(tenantId);
		for (;;) {
			// 让出来：范围大时一口气比完会卡住别的请求
			await new Promise<void>((r) => setImmediate(r));
			if (core.stopped) return;
			const ruled = core.tx(() => {
				const r = memory.compareRules(tenantId);
				if (r) retired(core, ctx, r.replaced);
				return r;
			});
			if (ruled) continue;
			if (!settings.judge) return;
			const batch = memory.nextBatch(tenantId);
			if (!batch) return;
			const { entry, others, window } = batch;
			// 补比不是那个任务引起的，不花它的预算
			const taskId = window.stock ? undefined : /^(?:task|review):([^#]+)/.exec(entry.source.ref)?.[1];
			const purse = taskId === undefined ? undefined : core.purse(tenantId, taskId);
			// 先占名额再等余额：拿到余额之后就没有提前返回的路了
			const refund = claimCall(core, tenantId, limitOf(window));
			if (!refund) return;
			const waited = AbortSignal.timeout(settings.modelTimeoutMs);
			const settled = purse && await purse.admit("conflicts", waited)();
			if (purse && !settled) {
				refund();
				if (core.stopped) return;
				// 只是在等别的调用结账：过一会再来，别让整个租户跟着等
				if (waited.aborted) memory.store.supersessions.postpone(tenantId, window, core.now() + DELIVERY_BACKOFF_MIN[0]! * 60_000);
				// 那个任务没有余额了：不再花它的钱，也不能就此不比，改按存量补，占存量那份每日上限
				else memory.store.supersessions.ruled(tenantId, window, true);
				continue;
			}
			let found: string[];
			try {
				found = knownConflicts(await core.withTimeout(settings.judge({ content: entry.content, others: others.map(({ id, content }) => ({ id, content })) }, taskId ? purse!.meter("conflicts", core.meter(tenantId, taskId)) : () => {})), others);
			} catch (err) {
				if (core.stopped) return;
				console.error("[tna] 记忆比对没有完成，稍后再试", err instanceof Error ? err.message : err);
				const wait = DELIVERY_BACKOFF_MIN[Math.min(window.tries, DELIVERY_BACKOFF_MIN.length - 1)]! * 60_000;
				memory.store.supersessions.postpone(tenantId, window, core.now() + wait);
				continue;
			} finally {
				settled?.();
			}
			if (core.stopped) return;
			memory.judged(tenantId, batch, found);
		}
	});
}

// ───────────── 人下结论 ─────────────

type Skills = { requireManaged(tenantId: string, memoryId: string): void; managed(tenantId: string, memoryId: string): boolean };

/** 二选一，或者说明两条都对（可以写明后说的那条只管哪一块）。须在事务内调用 */
export function settleConflict(core: Core, commands: MemoryCommands, skills: Skills, ctx: Ctx, id: string, keep: "new" | "old" | "both", scope?: string): { rerun: boolean; recall?: string } {
	const { memory } = core;
	const s = memory.supersession(ctx, id);
	const [later, earlier] = s.later === s.winner ? [s.winner, s.loser] : [s.loser, s.winner];
	for (const m of [s.winner, s.loser]) skills.requireManaged(ctx.tenantId, m);
	// 让技能退下、改它的正文，都只能在技能页做
	if (skills.managed(ctx.tenantId, keep === "new" ? earlier : later) && (keep !== "both" || scope)) throw new TnaError("invalid_transition", "其中一条是技能，请先在技能页停用或改写它");
	if (keep === "both") {
		memory.settle(ctx, id, undefined);
		if (!scope) return { rerun: false };
		memory.requireDecide(ctx, later);
		// 都对但各管一摊：把后写那条的适用范围写进它的正文，agent 看得到。改写后的那条和这一条也不用再问一遍
		const { memory: scoped, rerun } = commands.correctMemory(ctx, later, `${memory.get(ctx, later).content}（只适用于：${scope}）`);
		const again = memory.store.supersessions.of(ctx.tenantId, scoped.id, earlier)
			?? memory.store.supersessions.propose(ctx.tenantId, { winner: scoped.id, loser: earlier, why: s.why, step: s.step });
		if (again?.status === "proposed") memory.settle(ctx, again.id, undefined);
		return { rerun };
	}
	const [winner, loser] = keep === "new" ? [later, earlier] : [earlier, later];
	// 选了还没生效的那条就等于确认它，否则两条都不作数。已经生效的不归他管也能选：他只是让自己那条退下。
	// 先让位再确认：同一主题的旧条目不会先被确认换掉，这一对的结论才记得下来
	memory.settle(ctx, id, winner);
	if (memory.get(ctx, winner).status === "proposed") commands.confirmMemory(ctx, winner);
	return retired(core, ctx, [{ winner, loser }]);
}

/** 被取代的那条又作数了：还没带进运行的更正拿掉；已经重跑过的不再重跑 */
/** owner：只管他委派的任务 */
export function dropCorrections(core: Core, tenantId: string, memoryId: string, owner?: string): void {
	for (const t of core.store.list(core.sys(tenantId), { states: ["ready", "running", "waiting", "verifying", "in_review", "changes_requested", "failed"] })) {
		if ((owner === undefined || t.ownership.delegator === owner) && core.state(tenantId, t.id).corrections?.some((c) => c.memoryId === memoryId)) {
			core.update(tenantId, t.id, (s) => {
				s.corrections = s.corrections!.filter((c) => c.memoryId !== memoryId);
				if (s.corrections.length === 0) delete s.corrections;
			});
		}
	}
}

// ───────────── 收件箱 ─────────────

const itemId = (namespace: string): string => `conflict:${namespace}`;
const projectOf = (namespace: string): string => /^(?:project|procedural):(.+)$/.exec(namespace)?.[1] ?? "";

/** 记一次打断：给能定这件事的人，一个范围一天只算一次 */
export function interruptForConflict(core: Core, tenantId: string, namespace: string): void {
	const project = core.project(tenantId, projectOf(namespace));
	const [kind, owner] = [namespace.split(":")[0], namespace.slice(namespace.indexOf(":") + 1)];
	const people = kind === "user" ? [owner] : project?.owners ?? core.tenant(tenantId)?.admins ?? [];
	for (const person of people) {
		const ctx: Ctx = { tenantId, actor: { kind: "human", id: person } };
		const day = localDay(core.focus.get(tenantId, person).timeZone, core.now());
		if (core.settings.db.get("SELECT 1 AS ok FROM tna_orch_interrupts WHERE tenant_id=? AND actor=? AND day=? AND item=?", tenantId, person, day, itemId(namespace))) continue;
		if (!core.memory.openConflicts(ctx, 1, namespace).has(namespace)) continue;
		core.settings.db.run("INSERT OR IGNORE INTO tna_orch_interrupts (tenant_id, actor, day, item) VALUES (?,?,?,?)", tenantId, person, day, itemId(namespace));
	}
}

/** 一个范围最多数这么多对：每次打开收件箱都要数 */
export const COUNTED = 100;
/** 等这个人定的矛盾，一个范围合成一条 */
export function conflictInbox(core: Core, ctx: Ctx): InboxItem[] {
	if (ctx.actor.kind !== "human") return [];
	return [...core.memory.openConflicts(ctx, COUNTED)].map(([namespace, list]) => ({
		id: itemId(namespace), category: "decision", taskId: "", title: "记忆里有互相矛盾的说法", project: projectOf(namespace), blocking: 0, score: 1,
		ask: list.length < COUNTED ? `${list.length} 对记忆说法矛盾，没定之前先按其中一条做：各选一条，或说明两条都对` : `至少 ${COUNTED} 对记忆说法矛盾，没定之前先按其中一条做：各选一条，或说明两条都对`, since: Math.min(...list.map((s) => s.at)), digestible: true, conflicts: list.length,
	}));
}

/** 摘要里最多列这么多条自动取代，其余在记忆库的通知里 */
const REPLACED_SHOWN = 20;
/** 没问过人就换掉了的：告诉他哪条换掉了哪条，可以当场撤回。只进摘要，不打断 */
export function replacedInbox(core: Core, ctx: Ctx): InboxItem[] {
	if (ctx.actor.kind !== "human") return [];
	return core.memory.recentlyReplaced(ctx, REPLACED_SHOWN).map(({ notice, at, pair: s }) => {
		return {
			id: `replaced:${s.id}`, category: "notice", taskId: "", title: "记忆被自动取代", project: projectOf(s.namespace), blocking: 0, score: 0,
			ask: "你后来写明了要换掉这条记忆，已经换了。不对就撤回", since: at, digestible: true,
			replaced: { id: s.id, notice, namespace: s.namespace, winner: s.text.winner, loser: s.text.loser },
		};
	});
}

/** 按通知或按取代关系的编号找到要定的那一对 */
export function conflictOf(core: Core, ctx: Ctx, noticeId: string): string {
	const notice = core.memory.notices(ctx).find((n) => n.id === noticeId);
	if (!notice) throw new TnaError("not_found", "通知不存在");
	if (notice.kind !== "possible_conflict" || !notice.supersession) throw new TnaError("invalid_transition", "这条通知不需要选择");
	return notice.supersession;
}
