import type { ConflictChoice, ContextManifest, Ctx, ExclusionCause, ManifestItem, MemoryEntry, MemoryLayer, RoutingPolicy } from "../types.ts";
import { TnaError, hashOf, type TnaDb } from "../db.ts";
import { scanSecrets } from "../../modelgw/secrets.ts";
import { cleanText, gateWrite, hasAuthority, namespaceOwner, normalizeForDedupe, SKILL_TAG, type MemoryAuthority, type MemoryInput } from "./gate.ts";
import {
	DEFAULT_POLICY, compileContext, estimateTokens, fenceData, indexTitle, isData, IDLE_MIN_LOADS, laterWins, loadForm, neutralize, ngramVectorizer, permissionBlock,
	rankByWords, renderItem, routeEntries, wasted, type CompileInput, type CompileResult, type CompileTask, type OpenConflict, type SourceState, type Vectorizer,
} from "./compiler.ts";
import { sourceStates, type Checkout } from "./importer.ts";
import { contradiction, CONTRADICTION_TEXT, MIN_SHARED } from "./contradiction.ts";
import { PolicyStore } from "./policies.ts";
import type { MemoryAsk } from "./asks.ts";
import type { Supersession, SupersessionLog, SupersessionStatus, Window } from "./supersession.ts";
import { comparedWith } from "./supersession.ts";
import { MemoryStore, type ManifestRecord, type MemoryFilter, type MemoryNotice, type PromptInUse } from "./store.ts";

export const HIDDEN = "[无权查看]";
const HIDDEN_DETAIL = "无权限查看或条目不存在";
const UNUSED_AFTER_MS = 90 * 86_400_000;
const OFTEN_REMOVED = 2;
const MID_RUN_LIMIT = 5;
const MAX_STEPS = 20;

export interface WriteResult {
	entry: MemoryEntry;
	/** 被本次写入取代的条目 id */
	superseded?: string;
	/** 全部被取代的条目（superseded 只是第一个） */
	replaced?: string[];
	notice?: MemoryNotice;
	/** 看起来与它矛盾、但没有自动取代的现行条目 */
	conflicts?: string[];
}

/** 这个任务没照着做的生效中规矩：按没确认的说法改了、说它过期了、或在任务里剔除了 */
export interface Departure { memoryId: string; /** 不填 = 按没确认的纠正做 */ how?: "expired" | "removed"; by: string; rule: string; instead?: string }

/** 生效中的组织规则，标题行加起来最多这么多：每一条至少占一行，再多任务的提示词就放不下 */
export const ORG_MAX_BYTES = 20 * 1024;
/** 运行的提示词里，记忆这一段最多占多少 */
export const RUN_MEMORY_BYTES = 36 * 1024;
const titleBytes = (e: MemoryEntry): number => Buffer.byteLength(renderItem({ cite: "M000", layer: e.layer, content: indexTitle(e) })) + 1;
const LEVEL: Partial<Record<MemoryLayer, number>> = { org: 2, project: 1, procedural: 1 };
const levelOf = (e: Pick<MemoryEntry, "layer">): number => LEVEL[e.layer] ?? 0;
/** 不管有没有都是这一句：说「有」或「没有」都会泄露看不见的内容 */
const LEFT_NOTE = "可能还有你看不到的，请找管理员";

export interface SimulatedItem { memoryId: string; tokens: number }

/** 同一次历史编译，换一个条件重算 */
export interface Simulation {
	manifestId: string;
	before: SimulatedItem[];
	after: SimulatedItem[];
	/** 当时被引用过的条目 */
	cited: string[];
	tokensBefore: number;
	tokensAfter: number;
}

export interface Explanation {
	included: boolean;
	cause?: ExclusionCause;
	detail: string;
}

export interface ReplayResult {
	identical: boolean;
	manifest: ContextManifest;
	diff: { added: string[]; removed: string[] };
}

export interface ReviewQueueItem {
	entry: MemoryEntry;
	reason: "long_unused" | "often_removed" | "no_sign_of_use" | "source_changed";
}

export interface ExpandResult {
	cite: string;
	memoryId: string;
	version: number;
	content: string;
	/** 可直接放进提示词的渲染结果；data 类带围栏 */
	rendered: string;
}

/** 写入时当场比的条数：范围再大，一次写入的开销也不跟着长。其余的提交之后接着比 */
const CONFLICT_CANDIDATES = 50;
const RECENT_CANDIDATES = 60;
/** 一次交给模型看多少 */
export const JUDGED_CANDIDATES = 60;
const JUDGED_MIN = 5;
const JUDGED_CHARS = 24_000;

const SAME_SUBJECT = "同一主题，说法不同";

const saidBy = (e: MemoryEntry, actorId: string): boolean => e.source.kind === "human_stated" && e.source.author === actorId;

const sameSubject = (a: MemoryEntry, b: MemoryEntry): boolean => a.subject !== undefined && a.subject === b.subject && a.namespace === b.namespace;
/** 同一主题、一条生效一条等确认、说得不一样：不看字面也算一对。技能的归技能页管 */
const rivals = (a: MemoryEntry, b: MemoryEntry): boolean =>
	sameSubject(a, b) && !isSkill(a) && [a, b].some((e) => e.status === "active") && [a, b].some((e) => e.status === "proposed") && normalizeForDedupe(a.content) !== normalizeForDedupe(b.content);
/** 同一主题的新旧、取代关系不算矛盾 */
const comparable = (entry: MemoryEntry, other: MemoryEntry): boolean =>
	other.id !== entry.id && !other.supersededBy && entry.supersedes !== other.id && (!sameSubject(entry, other) || rivals(entry, other));
/** 文档切出来、还没确认的：确认时再比，免得导入一次就刷屏 */
const unread = (e: MemoryEntry): boolean => e.status !== "active" && e.source.kind === "document";

const isLive = (e: MemoryEntry | undefined): e is MemoryEntry => e !== undefined && !e.supersededBy && (e.status === "active" || e.status === "proposed");
/** 由技能版本管着的条目：只有技能页（by = "skills"）能动它的状态和正文 */
const SKILL_SUBJECT = /^skill:/;
export const isSkill = (e: Pick<MemoryEntry, "subject">): boolean => e.subject !== undefined && SKILL_SUBJECT.test(e.subject);
type Via = "skills" | undefined;
function refuseSkill(e: Pick<MemoryEntry, "subject">, by?: Via): void {
	if (by !== "skills" && isSkill(e)) throw new TnaError("invalid_transition", "这是一条技能，请在技能页检查、发布、改写或停用");
}
const isShort = (e: MemoryEntry): boolean => e.layer === "task" || e.layer === "working";
/** 纠正产生的：改的是哪一条 */
const CORRECTION = /^correction:(.+)@v\d+$/;
/** 正文就是作者自己写下的话，不是别人替他记的，也不是改旧条目的措辞 */
const ownWords = (e: MemoryEntry): boolean => e.source.kind === "human_stated" && e.source.author !== undefined
	&& !CORRECTION.test(e.source.ref) && (e.source.quote === undefined ? e.proposedBy === e.source.author : e.source.quote.trim() === e.content);

/** 分页时一次读这么多条 */
const PAGE = 200;
/** 一次事务里最多按字面比这么多条：写锁不能占太久 */
export const RULE_SLICE = 500;
/** 按序号排好的名单里，第一个不小于 seq 的在第几位 */
function firstAt(list: readonly { seq: number }[], seq: number): number {
	let [lo, hi] = [0, list.length];
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (list[mid]!.seq < seq) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** 比对由谁接着做（编排器）。都在事务提交之后叫 */
export interface ConflictHooks {
	/** 字面比完之后有没有模型接着看 */
	model: boolean;
	/** 有条目欠着比对 */
	pending(tenantId: string): void;
	/** 多了一条等人定的 */
	proposed(tenantId: string, namespace: string): void;
	/** 被取代的那条又作数了。在事务里叫 */
	restored(tenantId: string, memoryId: string): void;
}
/** 自动生效的一对 */
export interface Replaced { winner: string; loser: string }
/** 要交给模型看的一批 */
export interface JudgeBatch { window: Window; entry: MemoryEntry; others: MemoryEntry[]; /** 这批看完，窗口缩到哪 */ hi: number; last: boolean }
export interface SupersessionView extends Supersession {
	namespace: string;
	/** 两条的正文 */
	text: { winner: string; loser: string };
	/** 两条里说得更晚的那条。没定之前 winner 是现在先按它做的，不一定是它 */
	later: string;
	/** 看的人能不能下结论、能选哪几个、能不能撤回 */
	decidable: boolean;
	keep: ConflictChoice[];
	undoable: boolean;
	log: SupersessionLog[];
}

/** 取代不能顺带丢掉置顶，否则纠正一条置顶规则后新旧两条都不在上下文里 */
const mergedPins = (entry: MemoryEntry, victims: MemoryEntry[]): string[] => [...new Set([entry, ...victims].flatMap((e) => e.pinnedFor))];

/** 任务层与工作层只对自己的任务、运行有意义 */
const scopedTo = (entries: MemoryEntry[], taskId: string, runId: string): MemoryEntry[] =>
	entries.filter((e) => (e.layer !== "task" && e.layer !== "working") || e.namespace === `task:${taskId}` || e.namespace === `working:${runId}`);

/** 人自己开的会话没有任务，清单记在这个名下：同一人同一项目共用剔除 */
export const ownSessionTask = (project: string, actor: string): string => `session:${project}:${actor}`;
export const isOwnSession = (taskId: string): boolean => taskId.startsWith("session:");

export class MemoryService {
	readonly store: MemoryStore;
	readonly authority: MemoryAuthority;
	readonly #db: TnaDb;
	readonly #vectorizer: Vectorizer;
	readonly #hooks: ConflictHooks | undefined;
	readonly policies: PolicyStore;
	/** 运行里有没有查询工具；不填按「有」处理，沿用原来的文字 */
	readonly #canExpand: { canExpand?: boolean };

	constructor(db: TnaDb, opts: { authority: MemoryAuthority; vectorizer?: Vectorizer; policy?: RoutingPolicy; promptInUse?: PromptInUse; canExpand?: boolean; conflicts?: ConflictHooks }) {
		this.#db = db;
		this.store = new MemoryStore(db, opts.promptInUse);
		this.authority = opts.authority;
		this.#vectorizer = opts.vectorizer ?? ngramVectorizer;
		this.#hooks = opts.conflicts;
		this.policies = new PolicyStore(db, opts.policy ?? DEFAULT_POLICY);
		this.#canExpand = opts.canExpand === undefined ? {} : { canExpand: opts.canExpand };
	}

	// ───────────── 可见性 ─────────────

	#canReadProject(tenantId: string, project: string, actorId: string): boolean {
		return this.authority.isProjectMember?.(tenantId, project, actorId) ?? true;
	}

	#authorityOver(ctx: Ctx, e: Pick<MemoryEntry, "layer" | "namespace">): boolean {
		return hasAuthority(this.authority, ctx.tenantId, ctx.actor, e.layer, e.namespace);
	}

	/** 管理与查询接口的可见性。system 是编排器自身 */
	#canView(ctx: Ctx, e: MemoryEntry): boolean {
		const { actor } = ctx;
		if (actor.kind === "system") return true;
		const id = actor.id;
		if (e.namespace.startsWith("user:")) return namespaceOwner(e.namespace) === id || (e.status === "proposed" && e.proposedBy === id);
		if ((e.layer === "project" || e.layer === "procedural") && !this.#canReadProject(ctx.tenantId, namespaceOwner(e.namespace), id)) return false;
		if ((e.layer === "task" || e.layer === "working") && e.proposedBy !== id && this.authority.canReadTask) {
			// 工作层的命名空间只有运行号，属于哪个任务写在来源里
			const taskId = e.layer === "task" ? namespaceOwner(e.namespace) : /^task:([^#]+)/.exec(e.source.ref)?.[1];
			if (taskId === undefined || !this.authority.canReadTask(ctx.tenantId, taskId, id)) return false;
		}
		if (e.visibleTo.length > 0 && !e.visibleTo.includes(id) && e.proposedBy !== id) return false;
		// 从未确认过的内容（提议、被拒、确认前就作废）始终只对提议相关人可见
		if (e.status !== "active" && e.confirmedAt === undefined) return e.proposedBy === id || e.source.author === id || (e.layer !== "working" && this.#authorityOver(ctx, e));
		return true;
	}

	/** 这个范围里会不会有他看得见的。只用来少读，每一条仍要过 #canView */
	#mayEnter(ctx: Ctx, namespace: string): boolean {
		if (ctx.actor.kind === "system") return true;
		const [kind] = namespace.split(":");
		return kind !== "project" && kind !== "procedural" ? kind !== "user" || namespaceOwner(namespace) === ctx.actor.id : this.#canReadProject(ctx.tenantId, namespaceOwner(namespace), ctx.actor.id);
	}

	/** 有没有一个任务能同时看到这两个范围：组织的到处都在，个人的只和他进得去的项目碰得到 */
	#meets(tenantId: string, a: string, b: string): boolean {
		if (a === b) return true;
		const kinds = [a, b].map((n) => n.split(":")[0]!);
		if (kinds.some((k) => k === "task" || k === "working")) return false;
		if (kinds.includes("org")) return true;
		const [ownerA, ownerB] = [namespaceOwner(a), namespaceOwner(b)];
		if (kinds[0] === "user") return kinds[1] !== "user" && this.#canReadProject(tenantId, ownerB, ownerA);
		return kinds[1] === "user" ? this.#canReadProject(tenantId, ownerA, ownerB) : ownerA === ownerB;
	}
	#around(tenantId: string, namespace: string): string[] {
		return this.store.namespaces(tenantId).filter((n) => this.#meets(tenantId, namespace, n));
	}

	/** 看不见与不存在同样报 not_found，不泄露存在性 */
	#visible(ctx: Ctx, id: string): MemoryEntry {
		const e = this.store.get(ctx, id);
		if (!e || !this.#canView(ctx, e)) throw new TnaError("not_found", "记忆不存在");
		return e;
	}

	get(ctx: Ctx, id: string): MemoryEntry {
		return this.#visible(ctx, id);
	}

	list(ctx: Ctx, filter: MemoryFilter = {}): MemoryEntry[] {
		return this.store.list(ctx, filter).filter((e) => this.#canView(ctx, e));
	}

	history(ctx: Ctx, id: string): MemoryEntry[] {
		this.#visible(ctx, id);
		return this.store.history(ctx, id).filter((e) => this.#canView(ctx, { ...e, status: "active" }));
	}

	// ───────────── 写入 ─────────────

	write(ctx: Ctx, input: MemoryInput, by?: Via): WriteResult {
		return this.#write(ctx, input, false, undefined, by);
	}

	/** 同 write，但无论来源与身份都只进入 proposed */
	propose(ctx: Ctx, input: MemoryInput, by?: Via): WriteResult {
		return this.#write(ctx, input, true, undefined, by);
	}

	/** 提议用新内容取代某一条（同一份文档的新版本）；确认时才真正取代 */
	proposeReplacement(ctx: Ctx, input: MemoryInput, supersedes: string): WriteResult {
		return this.#write(ctx, input, true, supersedes);
	}

	/**
	 * 系统从任务事件里提炼的任务记忆与运行内笔记。人的决定在事件日志里已有具名的人，
	 * 所以可以直接作数；同主题的旧条目静默换掉，不打扰任何人。
	 */
	record(ctx: Ctx, input: MemoryInput & { pinnedFor?: string[] }): MemoryEntry {
		if (ctx.actor.kind !== "system" || (input.layer !== "task" && input.layer !== "working")) throw new TnaError("forbidden", "只有系统可以直接记录任务内的记忆");
		const n = gateWrite(input, { ctx, authority: this.authority }).normalized;
		const human = n.source.kind === "human_stated";
		return this.#db.tx(() => {
			const now = this.#db.clock.now();
			const old = n.subject === undefined ? [] : this.store.list(ctx, { namespace: n.namespace, subject: n.subject, status: "active" });
			const entry = this.store.save({
				tenantId: ctx.tenantId, id: this.#db.newId("mem"), version: 0, ...n, status: "active",
				...(human ? { trust: "instruction" as const, confidence: "high" as const, confirmedBy: n.source.author!, confirmedAt: now } : {}),
				pinnedFor: input.pinnedFor ?? [], proposedBy: input.onBehalfOf ?? ctx.actor.id, createdAt: now, updatedAt: now, stats: { loaded: 0, cited: 0, removed: 0 },
				...(old[0] ? { supersedes: old[0].id } : {}),
			}, ctx.actor);
			for (const e of old) this.store.save({ ...e, status: "stale", supersededBy: entry.id }, ctx.actor);
			return entry;
		});
	}

	/** 系统收起自己记的任务记忆（已并入汇总、已过时） */
	retire(ctx: Ctx, id: string): void {
		if (ctx.actor.kind !== "system") throw new TnaError("forbidden", "只有系统可以收起任务内的记忆");
		const e = this.store.get(ctx, id);
		if (e?.status === "active" && (e.layer === "task" || e.layer === "working")) this.store.save({ ...e, status: "stale" }, ctx.actor);
	}

	/**
	 * 依据可疑（从出错的任务、归错的话里学到的）：退回待确认，确认前只在提议人自己的任务里作资料用。
	 * 它压住过的旧条目随之恢复。技能只能在技能页动，不碰。返回有没有退回
	 */
	suspect(ctx: Ctx, id: string): boolean {
		if (ctx.actor.kind !== "system") throw new TnaError("forbidden", "只有系统可以把记忆退回待确认");
		return this.#db.tx(() => {
			const e = this.store.get(ctx, id);
			if (e?.status !== "active" || isSkill(e)) return false;
			const { taken, settled } = this.#release(ctx, e);
			const { supersedes, ...rest } = e;
			this.store.save({ ...rest, ...(supersedes === undefined || settled.has(supersedes) ? {} : { supersedes }), status: "proposed", confidence: "low", trust: "data", pinnedFor: e.pinnedFor.filter((t) => !taken.has(t)) }, ctx.actor);
			return true;
		});
	}

	/** e 不再作数了但还在：它换掉的那些恢复到被换掉之前。那一对重新算没定，e 再被确认时由人选。taken = e 从它们那里接来的置顶，settled = 不必再由 e 点名换掉的 */
	#release(ctx: Ctx, e: MemoryEntry): { taken: Set<string>; settled: Set<string> } {
		const { supersessions } = this.store;
		const { tenantId } = ctx;
		const taken = new Set<string>();
		const settled = new Set<string>();
		for (const loser of this.store.replacedBy(tenantId, e.id)) {
			if (loser.status !== "stale" || isSkill(loser)) continue;
			// 同一主题另有一条生效的：由它接着换掉
			const rival = loser.subject === undefined ? undefined : this.store.list(ctx, { namespace: loser.namespace, subject: loser.subject, status: "active" }).find((x) => x.id !== e.id);
			if (rival) {
				this.store.save({ ...loser, supersededBy: rival.id }, ctx.actor);
				continue;
			}
			const pair = supersessions.of(tenantId, e.id, loser.id);
			if (pair?.status === "applied" && pair.winner === e.id) {
				for (const t of supersessions.pinsTaken(tenantId, pair.id)) taken.add(t);
				supersessions.settle(tenantId, pair.id, { status: "proposed", by: ctx.actor.id });
				settled.add(loser.id);
			}
			const back = this.#bringBack(ctx, loser, this.#wasBefore(ctx, loser));
			this.#tell(tenantId, back, e, "restored", back.expiresAt !== undefined && back.expiresAt <= this.#db.clock.now()
				? `取代记忆 ${back.id} 的那条 ${e.id} 退回待确认了，${back.id} 不再算被取代，但它的有效期已经过了，不会带给 agent`
				: back.status === "proposed"
					? `取代记忆 ${back.id} 的那条 ${e.id} 退回待确认了，${back.id} 恢复成待确认`
					: `取代记忆 ${back.id} 的那条 ${e.id} 退回待确认了，${back.id} 重新生效`);
		}
		return { taken, settled };
	}

	/** 过期之前是什么状态：过期期间改过标签、置顶也会多出版本，找最后一次还没过期的 */
	#wasBefore(ctx: Ctx, e: MemoryEntry): "active" | "proposed" {
		let before: MemoryEntry | undefined;
		for (let v = e.version - 1; v > 0 && (before === undefined || before.status === "stale"); v--) before = this.store.version(ctx.tenantId, e.id, v);
		return before?.status === "active" ? "active" : "proposed";
	}

	// ───────────── 矛盾与取代关系（§5.3.2） ─────────────

	/** 写入、提议、确认之后：当场比相近的和最近的，其余记成欠账，提交后接着比 */
	#withConflicts(ctx: Ctx, r: WriteResult): WriteResult {
		const { entry } = r;
		if (isShort(entry) || unread(entry)) return r;
		const { tenantId } = ctx;
		const conflicts: string[] = [];
		const replaced: string[] = [];
		const kinds = comparedWith(entry);
		const near = new Map([...this.store.similar(ctx, entry.namespace, entry.content, MIN_SHARED, CONFLICT_CANDIDATES, kinds), ...this.store.recent(ctx, entry.namespace, RECENT_CANDIDATES, kinds)].filter((o) => !unread(o)).map((o) => [o.id, o]));
		for (const other of near.values()) {
			const hit = this.#compare(tenantId, entry, other);
			if (hit?.loser === other.id) replaced.push(other.id);
			// 看不见的那条不告诉写的人：编号也会泄露它的存在
			else if (hit === null && this.#canView(ctx, other)) conflicts.push(other.id);
		}
		if (this.#hooks) {
			this.store.supersessions.enroll(tenantId, entry.id, false, entry.status === "active");
			this.#db.afterCommit(() => this.#hooks!.pending(tenantId));
		}
		const all = [...r.replaced ?? [], ...replaced];
		return {
			...r, ...(replaced.length ? { entry: this.store.get(ctx, entry.id)!, superseded: r.superseded ?? all[0]!, replaced: all } : {}),
			...(conflicts.length ? { conflicts } : {}),
		};
	}

	/** 按字面比一对。null = 记了一条提议；有值 = 自动生效了；undefined = 不矛盾或已有记录 */
	#compare(tenantId: string, a: MemoryEntry, b: MemoryEntry, mayReplace = true): Replaced | null | undefined {
		if (!comparable(a, b) || !comparable(b, a)) return undefined;
		// 有的只在「先说的、后说的」这个次序上才看得出来，两个次序都问
		const literal = contradiction(a.content, b.content) ?? contradiction(b.content, a.content);
		if (!literal && !rivals(a, b)) return undefined;
		const [older, newer] = this.#inOrder(tenantId, a, b);
		// 从对方改过来的措辞不是另一种说法：那是纠正，另有去处
		if (!literal && [this.#corrected(tenantId, newer), this.#corrected(tenantId, older)].some((line) => line.some((e) => e.id === older.id) && line.some((e) => e.id === newer.id))) return undefined;
		if (!literal) return this.#found(tenantId, older, newer, "rule", SAME_SUBJECT, false);
		// 先后只影响「后说的那句是不是要换掉先说的」
		const clash = contradiction(older.content, newer.content);
		return clash && this.#found(tenantId, older, newer, "rule", CONTRADICTION_TEXT[clash.kind], clash.replaces && mayReplace && older.namespace === newer.namespace);
	}

	#inOrder(tenantId: string, a: MemoryEntry, b: MemoryEntry): [MemoryEntry, MemoryEntry] {
		return this.#saidAt(tenantId, a) < this.#saidAt(tenantId, b) ? [a, b] : [b, a];
	}

	/** 从纠正产生的条目往回找，它最早那条，最早的在最后 */
	#corrected(tenantId: string, e: MemoryEntry): MemoryEntry[] {
		const out = [e];
		for (let from = CORRECTION.exec(e.source.ref)?.[1]; from !== undefined && !out.some((x) => x.id === from);) {
			const old = this.store.get({ tenantId, actor: { kind: "system", id: "orchestrator" } }, from);
			if (!old) break;
			out.push(old);
			from = CORRECTION.exec(old.source.ref)?.[1];
		}
		return out;
	}
	/** 改个错别字不是又说了一遍：按最早那条第一次写入的时候算。文档没有说话的人，按人确认它的时候算 */
	#saidAt(tenantId: string, e: MemoryEntry): number {
		const line = this.#corrected(tenantId, e);
		const first = line.at(-1)!;
		const said = this.store.saidAt(tenantId, first.id);
		if (first.source.kind !== "document") return said;
		for (const x of line.toReversed()) {
			const at = this.store.confirmedAt(tenantId, x.id);
			if (at !== undefined) return at;
		}
		return said;
	}

	/** 检出一对：每一对都留一条取代关系。replaces = 后说的那句自己写明了要换掉先说的，这时才可能当场生效 */
	#found(tenantId: string, older: MemoryEntry, newer: MemoryEntry, step: Supersession["step"], why: string, replaces: boolean): Replaced | null | undefined {
		const { supersessions } = this.store;
		const [first, second] = laterWins(older, newer) ? [newer, older] : [older, newer];
		const pair = { winner: first.id, loser: second.id };
		const s = supersessions.propose(tenantId, { ...pair, step, why });
		if (!s) return undefined;
		if (replaces && first === newer && this.#automatic(older, newer)) {
			const pins = this.#replace({ tenantId, actor: { kind: "system", id: "orchestrator" } }, newer.id, older.id);
			supersessions.settle(tenantId, s.id, { status: "applied", by: "orchestrator", auto: true, loserWas: older.status, pins });
			this.#tell(tenantId, newer, older, "auto_superseded", `记忆 ${older.id} 已被 ${newer.id} 自动取代（${why}）：同一个人后来写明了要换掉它。不对可以撤回`);
			return pair;
		}
		this.#tell(tenantId, newer, older, "possible_conflict", `记忆 ${newer.id} 与 ${older.id} 可能矛盾（${why}），没定之前先按 ${first.id} 做，请选一条`);
		if (this.#hooks) for (const n of new Set([newer.namespace, older.namespace])) this.#db.afterCommit(() => this.#hooks!.proposed(tenantId, n));
		return null;
	}

	/** 同一个人的原话写明了要换，才不必问人。拿不准的（临时的例外、别人替他记的、只给一部分人看的）都不算 */
	#automatic(older: MemoryEntry, newer: MemoryEntry): boolean {
		return older.status === "active" && newer.status === "active" && older.source.author === newer.source.author && ownWords(older) && ownWords(newer)
			&& (older.confirmedAt ?? 0) <= (newer.confirmedAt ?? 0) && newer.expiresAt === undefined
			&& hashOf([...older.visibleTo].sort()) === hashOf([...newer.visibleTo].sort())
			&& !older.tags.includes(SKILL_TAG) && !newer.tags.includes(SKILL_TAG);
	}

	/** 置顶随新条目保留；loser 退下。返回新条目接过去的置顶 */
	#replace(ctx: Ctx, winnerId: string, loserId: string): string[] {
		const [winner, loser] = [this.store.get(ctx, winnerId)!, this.store.get(ctx, loserId)!];
		if (!this.#mayRetire(ctx, loser, winner)) throw new TnaError("forbidden", "无权对该层记忆做此操作");
		this.store.save({ ...loser, status: "stale", supersededBy: winner.id }, ctx.actor);
		// 别的范围的条目不归他管：只让自己那条退下
		if (winner.namespace !== loser.namespace) return [];
		const pinnedFor = mergedPins(winner, [loser]);
		if (winner.supersedes === undefined || pinnedFor.length > winner.pinnedFor.length) this.store.save({ ...winner, supersedes: winner.supersedes ?? loser.id, pinnedFor }, ctx.actor);
		return pinnedFor.filter((t) => !winner.pinnedFor.includes(t));
	}

	#tell(tenantId: string, entry: MemoryEntry, other: MemoryEntry, kind: MemoryNotice["kind"], message: string): void {
		const people = new Set([other.source.author ?? other.proposedBy, entry.source.author ?? entry.proposedBy, entry.confirmedBy, other.confirmedBy]);
		for (const recipient of people) {
			if (!recipient || recipient.startsWith("agent:")) continue;
			const reader: Ctx = { tenantId, actor: { kind: "human", id: recipient } };
			// 看不见其中一条的人不通知：通知本身也会泄露它的存在
			if (!this.#canView(reader, entry) || !this.#canView(reader, other)) continue;
			this.store.addNotice(tenantId, { recipient, kind, memoryId: entry.id, otherId: other.id, message });
		}
	}

	/**
	 * 按字面往前比一片：一次事务最多比 RULE_SLICE 条，记下比到哪。没有欠着的返回 undefined。
	 * 没有模型可问时，窗口留着，以后配上了接着让它看。
	 */
	compareRules(tenantId: string): { replaced: Replaced[] } | undefined {
		return this.#db.tx(() => {
			const { supersessions } = this.store;
			const ctx: Ctx = { tenantId, actor: { kind: "system", id: "orchestrator" } };
			const replaced: Replaced[] = [];
			let left = RULE_SLICE;
			let some = false;
			const near = new Map<string, string[]>();
			// 窗口多半很小，凑够一片再交，不为每个窗口开一次事务
			while (left > 0) {
				const w = supersessions.window(tenantId, false, this.#db.clock.now());
				if (!w) break;
				some = true;
				const entry = this.store.get(ctx, w.memoryId);
				if (isLive(entry) && !near.has(entry.namespace)) near.set(entry.namespace, this.#around(tenantId, entry.namespace));
				const others = isLive(entry) ? supersessions.within(tenantId, { ...w, hi: w.ruledTo }, near.get(entry.namespace)!, comparedWith(entry, w.proposals), left) : [];
				for (const { entry: other } of others) {
					if (!contradiction(entry!.content, other.content) && !rivals(entry!, other)) continue;
					// 前面的一对可能刚让其中一条退下
					const [now, then] = [this.store.get(ctx, entry!.id), this.store.get(ctx, other.id)];
					if (!isLive(now)) break;
					if (!isLive(then)) continue;
					const hit = this.#compare(tenantId, now, then, !w.stock && !w.asks);
					if (hit) replaced.push(hit);
				}
				const cut = others.length === left;
				left -= Math.max(1, others.length);
				if (cut) {
					supersessions.ruling(tenantId, w, others.at(-1)!.seq);
				} else if (isLive(entry)) supersessions.ruled(tenantId, w, !this.#hooks?.model);
				else supersessions.done(tenantId, w);
			}
			return some ? { replaced } : undefined;
		});
	}

	/** 下一批要给模型看的；没有到点的返回 undefined */
	nextBatch(tenantId: string): JudgeBatch | undefined {
		return this.#db.tx(() => {
			const { supersessions } = this.store;
			const ctx: Ctx = { tenantId, actor: { kind: "system", id: "orchestrator" } };
			for (let w = supersessions.window(tenantId, true, this.#db.clock.now()); w; w = supersessions.window(tenantId, true, this.#db.clock.now())) {
				const entry = this.store.get(ctx, w.memoryId);
				if (isLive(entry)) {
					const known = supersessions.paired(tenantId, entry.id);
					// 上一次没比成的，减半再试
					const max = Math.max(JUDGED_MIN, JUDGED_CANDIDATES >> w.tries);
					const others: MemoryEntry[] = [];
					let chars = 0;
					let hi = w.hi;
					let last = true;
					for (const { seq, entry: o } of supersessions.within(tenantId, w, this.#around(tenantId, entry.namespace), comparedWith(entry, w.proposals))) {
						if (known.has(o.id) || !comparable(entry, o) || !comparable(o, entry)) continue;
						if (others.length === max || (others.length > 0 && chars + o.content.length > JUDGED_CHARS)) {
							last = false;
							break;
						}
						others.push(o);
						chars += o.content.length;
						hi = seq;
					}
					if (others.length) return { window: w, entry, others, hi, last };
				}
				supersessions.done(tenantId, w);
			}
			return undefined;
		});
	}

	/** 这一批的结论落库，进度往前走。回答到的时候条目可能已经退下了，退下的就作罢。模型指出的一律只提议 */
	judged(tenantId: string, batch: JudgeBatch, conflicting: readonly string[]): void {
		this.#db.tx(() => {
			const ctx: Ctx = { tenantId, actor: { kind: "system", id: "orchestrator" } };
			for (const o of batch.others) {
				if (!conflicting.includes(o.id)) continue;
				const [entry, other] = [this.store.get(ctx, batch.entry.id), this.store.get(ctx, o.id)];
				if (!isLive(entry) || !isLive(other)) continue;
				this.#found(tenantId, ...this.#inOrder(tenantId, entry, other), "model", "模型判断", false);
			}
			if (batch.last) this.store.supersessions.done(tenantId, batch.window);
			else this.store.supersessions.advance(tenantId, batch.window, batch.hi);
		});
	}

	/** 换了说法的矛盾认不认得出 */
	get judgedByModel(): boolean {
		return this.#hooks?.model ?? false;
	}

	/** 这个人看得见的条目之间，还有多少对没比过。没有模型时只算字面那一遍 */
	uncompared(ctx: Ctx): number {
		const { supersessions } = this.store;
		const seqs = new Map<string, { id: string; seq: number }[]>();
		let n = 0;
		for (const w of supersessions.windows(ctx.tenantId)) {
			const entry = this.store.get(ctx, w.memoryId);
			if (!isLive(entry) || !this.#canView(ctx, entry)) continue;
			const kinds = comparedWith(entry, w.proposals);
			const key = `${entry.namespace}\0${kinds.join()}`;
			let list = seqs.get(key);
			if (!list) {
				const around = this.#around(ctx.tenantId, entry.namespace).filter((n) => this.#mayEnter(ctx, n));
				const seen = new Set(around.flatMap((namespace) => kinds.flatMap((status) => this.list(ctx, { namespace, status }))).map((e) => e.id));
				seqs.set(key, list = supersessions.seqs(ctx.tenantId, around, kinds).filter((x) => seen.has(x.id)));
			}
			n += Math.max(0, firstAt(list, this.judgedByModel ? w.hi : w.ruledTo) - firstAt(list, w.lo + 1));
		}
		return n;
	}

	#supersessionView(ctx: Ctx, s: Supersession): SupersessionView | undefined {
		let [winner, loser] = [this.store.get(ctx, s.winner), this.store.get(ctx, s.loser)];
		if (!winner || !loser || !this.#canView(ctx, winner) || !this.#canView(ctx, loser)) return undefined;
		const [older, newer] = this.#inOrder(ctx.tenantId, winner, loser);
		// 等人定的时候条目还会变（比如提议被确认了）：先按哪条做以现在的为准
		if (s.status === "proposed") [winner, loser] = laterWins(older, newer) ? [newer, older] : [older, newer];
		const live = isLive(winner) && isLive(loser);
		// 有一条已经不作数了，提议自然作废
		if (s.status === "proposed" && !live) return undefined;
		// 让谁退下就要能管谁
		const mine = this.#authorityOver(ctx, loser);
		const can = { new: this.#authorityOver(ctx, older), old: this.#authorityOver(ctx, newer) };
		const keep: ConflictChoice[] = !live || s.status === "applied" ? [] : [...(can.new ? ["new" as const] : []), ...(can.old ? ["old" as const] : []), ...(can.new || can.old ? ["both" as const] : [])];
		return {
			...s, winner: winner.id, loser: loser.id, namespace: winner.namespace, text: { winner: winner.content, loser: loser.content }, later: newer.id, decidable: keep.length > 0, keep,
			undoable: s.status === "applied" && loser.status === "stale" && loser.supersededBy === winner.id && (mine || (s.auto && ctx.actor.kind === "human" && saidBy(loser, ctx.actor.id))),
			log: this.store.supersessions.log(ctx.tenantId, s.id),
		};
	}

	/** 取代关系，新的在前。两条都看得见的人才看得到 */
	supersessions(ctx: Ctx, status?: SupersessionStatus): SupersessionView[] {
		return this.store.supersessions.list(ctx.tenantId, status).flatMap((s) => this.#supersessionView(ctx, s) ?? []);
	}
	/** 分页取；before = 上一页最后那条的编号，next 有值就还有下一页。seen：接口层再过一道 */
	supersessionPage(ctx: Ctx, opts: { status?: SupersessionStatus; limit: number; before?: string }, seen: (s: SupersessionView) => boolean = () => true): { items: SupersessionView[]; next?: string } {
		// 游标本身也要看得见，否则能拿它试探有没有
		let cursor: Supersession | undefined = opts.before === undefined ? undefined : this.supersession(ctx, opts.before);
		if (cursor && !seen(cursor as SupersessionView)) throw new TnaError("not_found", "取代关系不存在");
		// 进不去的范围不去读：一对都看不见的人不该扫一遍全表
		const namespaces = this.store.namespaces(ctx.tenantId).filter((n) => this.#mayEnter(ctx, n));
		const found: SupersessionView[] = [];
		while (namespaces.length > 0 && found.length <= opts.limit) {
			const page = this.store.supersessions.list(ctx.tenantId, opts.status, PAGE, cursor, namespaces);
			found.push(...page.flatMap((s) => this.#supersessionView(ctx, s) ?? []).filter(seen));
			if (page.length < PAGE) break;
			cursor = page.at(-1);
		}
		const items = found.slice(0, opts.limit);
		return { items, ...(found.length > opts.limit ? { next: items.at(-1)!.id } : {}) };
	}
	/** 等这个人定的，按范围分开；一个范围最多取 limit 对 */
	openConflicts(ctx: Ctx, limit: number, only?: string): Map<string, SupersessionView[]> {
		const out = new Map<string, SupersessionView[]>();
		const counted = new Set<string>();
		for (const scope of this.store.supersessions.openScopes(ctx.tenantId)) {
			if ((only !== undefined && scope.namespace !== only) || out.has(scope.namespace) || !this.#authorityOver(ctx, scope)) continue;
			// 两头都归他管的一对只数一次
			const list: SupersessionView[] = [];
			// 看不见的不占名额：占了，数出来的就会随看不见的内容变
			for (let from = 0, more = true; more && list.length < limit; from += PAGE) {
				const page = this.store.supersessions.openIn(ctx.tenantId, scope.namespace, PAGE, from);
				list.push(...page.flatMap((s) => this.#supersessionView(ctx, s) ?? []).filter((s) => s.decidable && !counted.has(s.id) && !this.store.supersessions.isQuiet(ctx.tenantId, s.id, ctx.actor.id)));
				more = page.length === PAGE;
			}
			list.length = Math.min(list.length, limit);
			for (const s of list) counted.add(s.id);
			if (list.length > 0) out.set(scope.namespace, list);
		}
		return out;
	}
	supersession(ctx: Ctx, id: string): SupersessionView {
		const s = this.store.supersessions.get(ctx.tenantId, id);
		const view = s && this.#supersessionView(ctx, s);
		if (!view) throw new TnaError("not_found", "取代关系不存在");
		return view;
	}

	/** 具名的人下结论：winner 留下（另一条退下），或两条都对 */
	settle(ctx: Ctx, id: string, winnerId: string | undefined): void {
		this.#db.tx(() => {
			const s = this.supersession(ctx, id);
			const ends = [this.#visible(ctx, s.winner), this.#visible(ctx, s.loser)];
			const mine = ends.filter((e) => this.#authorityOver(ctx, e));
			if (ctx.actor.kind !== "human" || mine.length === 0 || (winnerId !== undefined && !mine.some((e) => e.id !== winnerId))) throw new TnaError("forbidden", "无权对该层记忆做此操作");
			if (!s.decidable) throw new TnaError("invalid_transition", "这一对已经有结论了");
			const by = ctx.actor.id;
			if (winnerId === undefined) {
				// 两条都对会去掉先后次序：要管得了较高那层的人说了才算，否则只对他自己不再提醒
				const top = Math.max(...ends.map(levelOf));
				if (!mine.some((e) => levelOf(e) === top)) {
					this.store.supersessions.quiet(ctx.tenantId, id, by);
					for (const n of this.store.notices(ctx.tenantId, by)) if (n.kind === "possible_conflict" && [n.memoryId, n.otherId].every((x) => x === s.winner || x === s.loser)) this.store.closeNotice(ctx.tenantId, by, n.id);
					return;
				}
				this.store.supersessions.settle(ctx.tenantId, id, { status: "both", by });
			}
			else {
				const loserId = winnerId === s.winner ? s.loser : s.winner;
				refuseSkill(this.store.get(ctx, loserId)!);
				const loserWas = this.store.get(ctx, loserId)!.status;
				const pins = this.#replace(ctx, winnerId, loserId);
				this.store.supersessions.settle(ctx.tenantId, id, { status: "applied", by, winner: winnerId, loser: loserId, loserWas, pins });
			}
			this.store.closePair(ctx.tenantId, s.winner, s.loser);
		});
	}

	/** 撤回一次取代：被取代的那条恢复原状，这一对不再提 */
	undoSupersession(ctx: Ctx, id: string): MemoryEntry {
		return this.#db.tx(() => {
			const { supersessions } = this.store;
			const s = this.supersession(ctx, id);
			if (s.status !== "applied") throw new TnaError("invalid_transition", "这一对没有取代生效，不用撤回");
			const [winner, loser] = [this.#visible(ctx, s.winner), this.#visible(ctx, s.loser)];
			refuseSkill(loser);
			if (!s.undoable) {
				if (loser.supersededBy !== winner.id || loser.status !== "stale") throw new TnaError("conflict", "被取代的那条后来又变过，不能直接撤回");
				throw new TnaError("forbidden", "无权对该层记忆做此操作");
			}
			this.#requireOrgRoom(ctx, loser);
			if (loser.subject !== undefined && this.list(ctx, { namespace: loser.namespace, subject: loser.subject, status: "active" }).length > 0) {
				throw new TnaError("conflict", "同一主题已有生效的条目，不能恢复它");
			}
			const restored = this.#bringBack(ctx, loser, supersessions.loserWas(ctx.tenantId, id));
			const taken = supersessions.pinsTaken(ctx.tenantId, id);
			if (winner.supersedes === loser.id || taken.length > 0) {
				const { supersedes, ...kept } = winner;
				this.store.save({ ...kept, ...(supersedes === undefined || supersedes === loser.id ? {} : { supersedes }), pinnedFor: winner.pinnedFor.filter((t) => !taken.includes(t)) }, ctx.actor);
			}
			supersessions.settle(ctx.tenantId, id, { status: "undone", by: ctx.actor.id });
			this.store.closePair(ctx.tenantId, winner.id, loser.id);
			return restored;
		});
	}

	#bringBack(ctx: Ctx, loser: MemoryEntry, status: MemoryEntry["status"]): MemoryEntry {
		const { supersededBy: _by, ...rest } = loser;
		const restored = this.store.save({ ...rest, status }, ctx.actor);
		// 它不在的那段时间里进来的，还没和它比过。人刚让它回来，查出来的只提议
		if (this.#hooks) {
			this.store.supersessions.enroll(ctx.tenantId, loser.id, true);
			this.#hooks.restored(ctx.tenantId, loser.id);
			this.#db.afterCommit(() => this.#hooks!.pending(ctx.tenantId));
		}
		return restored;
	}

	/**
	 * 取代过别人的那条要删了，被它取代的都要有着落。它自己也早被取代了：转给取代它的那条；
	 * 否则自动取代的恢复原状，人选过的退回待确认。改措辞之前的旧版本是同一条，跟着它不作数。
	 */
	#settleLosers(ctx: Ctx, e: MemoryEntry): void {
		const { supersessions } = this.store;
		const { tenantId } = ctx;
		const heir = e.supersededBy === undefined ? undefined : this.store.get(ctx, e.supersededBy);
		for (const s of this.#corrected(tenantId, e).flatMap((x) => supersessions.wonBy(tenantId, x.id))) {
			const loser = this.store.get(ctx, s.loser);
			if (loser?.status !== "stale" || loser.supersededBy !== s.winner) continue;
			const rival = loser.subject === undefined ? undefined : this.store.list(ctx, { namespace: loser.namespace, subject: loser.subject, status: "active" }).find((x) => x.id !== e.id);
			// 和接手的那条之间已经有过结论或提议（比如人说过两条都对）：不替他改，照样恢复
			const next = rival ?? (heir && !supersessions.of(tenantId, heir.id, loser.id) ? heir : undefined);
			if (next) {
				this.#inherit(ctx, s, loser, e, next);
				continue;
			}
			const back = this.#bringBack(ctx, loser, s.auto ? supersessions.loserWas(tenantId, s.id) : "proposed");
			supersessions.settle(tenantId, s.id, { status: "undone", by: ctx.actor.id });
			this.store.closePair(tenantId, s.winner, s.loser);
			const past = back.expiresAt !== undefined && back.expiresAt <= this.#db.clock.now();
			this.#tell(tenantId, back, e, "restored", past
				? `取代记忆 ${back.id} 的那条 ${e.id} 被删除了，${back.id} 不再算被取代，但它的有效期已经过了，不会带给 agent`
				: back.status === "proposed"
					? `取代记忆 ${back.id} 的那条 ${e.id} 被删除了，${back.id} 退回待确认：确认后才重新生效`
					: `取代记忆 ${back.id} 的那条 ${e.id} 被删除了，${back.id} 重新生效`);
		}
		// 其余的（旧措辞、同主题新写时换掉的）也别指着一条没了的
		if (heir) for (const x of this.store.replacedBy(tenantId, e.id)) if (x.id !== heir.id) this.store.save({ ...x, supersededBy: heir.id }, ctx.actor);
	}

	/** e 取代过 loser，e 没了：改由 next 取代它。中间有一步是人选的，就算人选过的 */
	#inherit(ctx: Ctx, s: Supersession, loser: MemoryEntry, e: MemoryEntry, next: MemoryEntry): void {
		const { supersessions } = this.store;
		const { tenantId } = ctx;
		const [step, old] = [supersessions.of(tenantId, next.id, e.id), supersessions.of(tenantId, next.id, loser.id)];
		const passed = step?.status === "applied" && step.winner === next.id ? step : undefined;
		const auto = s.auto && (passed?.auto ?? true);
		// next 自己原来就有的置顶，撤回时不能收走
		const pins = supersessions.pinsTaken(tenantId, s.id).filter((t) => !passed || supersessions.pinsTaken(tenantId, passed.id).includes(t));
		this.store.closePair(tenantId, s.winner, loser.id);
		if (old) supersessions.settle(tenantId, old.id, { status: "applied", by: ctx.actor.id, winner: next.id, loser: loser.id, loserWas: supersessions.loserWas(tenantId, s.id), pins });
		else supersessions.inherit(tenantId, s, next.id, auto, pins);
		this.store.save({ ...loser, supersededBy: next.id }, ctx.actor);
	}

	#write(ctx: Ctx, input: MemoryInput, forceProposed: boolean, supersedes?: string, by?: Via): WriteResult {
		const gate = gateWrite(input, { ctx, authority: this.authority });
		const n = gate.normalized;
		if (by !== "skills" && (n.tags.includes(SKILL_TAG) || isSkill(n))) throw new TnaError("gate_rejected", "「技能」标签和 skill: 主题只给技能页用，手写的做法不要带");
		const verdict = forceProposed ? "proposed" : gate.verdict;
		const proposedBy = ctx.actor.kind !== "human" && input.onBehalfOf ? input.onBehalfOf : ctx.actor.id;
		return this.#db.tx(() => {
			const key = ctx.idempotencyKey;
			const requestHash = key === undefined ? "" : hashOf({ n, verdict, proposedBy, supersedes });
			if (key !== undefined) {
				const seen = this.store.idempotent(ctx.tenantId, key);
				if (seen) {
					if (seen.hash !== requestHash) throw new TnaError("idempotency_mismatch", "同一幂等键对应不同内容");
					return { entry: this.store.get(ctx, seen.memoryId)! };
				}
			}
			const done = (r: WriteResult): WriteResult => {
				if (key !== undefined) this.store.remember(ctx.tenantId, key, requestHash, r.entry.id);
				return r;
			};

			const reader: Ctx = { tenantId: ctx.tenantId, actor: { kind: "human", id: proposedBy } };
			const skill = by === "skills" ? undefined : this.#skillText(ctx, n);
			if (skill && this.#canView(reader, skill)) throw new TnaError("gate_rejected", "这段做法已经是一条技能的版本，请在技能页检查、发布或改写");

			const duplicate = supersedes ? undefined : this.store.sameText(ctx, n.namespace, n.content).find((e) =>
				(by === "skills" || !isSkill(e)) && (n.subject === undefined || e.subject === n.subject)
				&& hashOf([...e.visibleTo].sort()) === hashOf([...n.visibleTo].sort())
				&& this.#canView(reader, e));
			if (duplicate) {
				// 有权者重述一条待确认的提议，等于确认它
				if (duplicate.status === "proposed" && verdict === "active" && n.source.kind === "human_stated") return done(this.#activate(ctx, duplicate));
				if (duplicate.status === "active" && ctx.actor.kind === "human") this.store.addRestatement(ctx.tenantId, duplicate.id, `write:${this.#db.newId("say")}`, ctx.actor.id);
				return done({ entry: duplicate });
			}

			const now = this.#db.clock.now();
			if (n.expiresAt !== undefined && n.expiresAt <= now) throw new TnaError("invalid_input", "有效期必须晚于现在");
			const confirmedNow = verdict === "active" && ctx.actor.kind === "human";
			const draft: MemoryEntry = {
				tenantId: ctx.tenantId, id: this.#db.newId("mem"), version: 0, ...n, status: verdict,
				pinnedFor: [], proposedBy, createdAt: now, updatedAt: now, stats: { loaded: 0, cited: 0, removed: 0 },
				...(confirmedNow ? { confirmedBy: ctx.actor.id, confirmedAt: now } : {}),
				...(supersedes ? { supersedes } : {}),
			};
			const victims = this.#victims(ctx, draft);
			// 人的陈述胜过推断与资料：机器来源不得自动取代人说过的话
			const human = draft.source.kind !== "human_stated" ? victims.find((v) => v.source.kind === "human_stated") : undefined;
			if (human) {
				const held = this.store.save({ ...draft, status: "proposed", trust: "data" }, ctx.actor);
				this.#tellAdmins(held);
				const notice = this.store.addNotice(ctx.tenantId, {
					recipient: human.source.author ?? human.proposedBy, kind: "conflict", memoryId: human.id, otherId: held.id,
					message: `新的推断与你确认的记忆 ${human.id} 冲突，已暂存为提议 ${held.id}，未生效`,
				});
				return done({ entry: held, notice });
			}
			if (verdict === "active") this.#requireOrgRoom(ctx, draft, victims);
			if (verdict === "active" && victims.length > 0) {
				const entry = this.store.save({ ...draft, supersedes: victims[0]!.id, pinnedFor: mergedPins(draft, victims) }, ctx.actor);
				const notice = this.#supersede(ctx, victims, entry.id);
				return done(this.#withConflicts(ctx, { entry, superseded: victims[0]!.id, replaced: victims.map((v) => v.id), ...(notice ? { notice } : {}) }));
			}
			const entry = this.store.save(draft, ctx.actor);
			this.#tellAdmins(entry);
			return done(this.#withConflicts(ctx, { entry }));
		});
	}

	/** 生效中的组织规则（不算 without 里的） */
	#orgRules(tenantId: string, without: readonly string[] = []): MemoryEntry[] {
		const now = this.#db.clock.now();
		return this.store.list({ tenantId, actor: { kind: "system", id: "orchestrator" } }, { layer: "org", status: "active" }).filter((e) => !without.includes(e.id) && (e.expiresAt === undefined || e.expiresAt > now));
	}
	/** 组织规则太多会让每个任务都跑不起来。已经超了的库：换成更短的照样可以 */
	#requireOrgRoom(ctx: Ctx, next: MemoryEntry, gone: readonly MemoryEntry[] = []): void {
		if (next.layer !== "org") return;
		const total = (list: MemoryEntry[]): number => list.reduce((n, e) => n + titleBytes(e), 0);
		const after = total(this.#orgRules(ctx.tenantId, [next.id, ...gone.map((e) => e.id)])) + titleBytes(next);
		if (after <= ORG_MAX_BYTES) return;
		const before = this.#orgRules(ctx.tenantId);
		if (before.some((e) => e.id === next.id) || gone.length > 0 ? after <= total(before) : false) return;
		throw new TnaError("gate_rejected", `组织规则放不下了：生效中的已有 ${before.length} 条，每个任务都要带上全部，再多提示词就放不下。请先在记忆库里合并或停用一些`);
	}
	/** 组织规则多到任务的提示词放不下：写明几条、找谁。放得下返回 undefined */
	orgOverflow(tenantId: string): string | undefined {
		const rules = this.#orgRules(tenantId);
		if (rules.reduce((n, e) => n + titleBytes(e), 0) <= RUN_MEMORY_BYTES) return undefined;
		const admins = this.authority.admins?.(tenantId) ?? [];
		return `组织规则过多：生效中的有 ${rules.length} 条，光标题就放不进提示词。请找管理员${admins.length ? `（${admins.join("、")}）` : ""}在记忆库里合并或停用一些`;
	}

	/** 组织级的说法没确认之前对谁都不生效，管理员不知道就永远悬着 */
	#tellAdmins(e: MemoryEntry): void {
		if (e.layer !== "org" || e.status !== "proposed") return;
		for (const recipient of this.authority.admins?.(e.tenantId) ?? []) {
			this.store.addNotice(e.tenantId, { recipient, kind: "asked", memoryId: e.id, otherId: e.id, message: `${e.proposedBy} 提了一条组织级的说法 ${e.id}，你确认之前不影响任何任务，请在记忆库里处理` });
		}
	}

	/** 正文和某个技能版本一样吗：照抄一份等于绕过技能页 */
	#skillText(ctx: Ctx, n: Pick<MemoryEntry, "namespace" | "layer" | "content">): MemoryEntry | undefined {
		if (n.layer !== "procedural") return undefined;
		const text = normalizeForDedupe(n.content);
		return this.store.list(ctx, { namespace: n.namespace }).find((e) => isSkill(e) && normalizeForDedupe(e.content) === text);
	}

	/** 生效时会被它取代的条目：同命名空间同主题的活跃条目，以及显式指定的纠正目标 */
	#victims(ctx: Ctx, entry: MemoryEntry): MemoryEntry[] {
		const out = new Map<string, MemoryEntry>();
		if (entry.supersedes) {
			// 目标在提议期间可能已被别的纠正取代：沿取代链找到现行条目
			const seen = new Set<string>();
			let target = this.store.get(ctx, entry.supersedes);
			while (target?.supersededBy && target.supersededBy !== entry.id && !seen.has(target.id)) {
				seen.add(target.id);
				target = this.store.get(ctx, target.supersededBy);
			}
			// 走到别的范围就停：那边的规矩不归这里管
			if (target && target.namespace === entry.namespace && !target.supersededBy && target.status !== "rejected") out.set(target.id, target);
		}
		if (entry.subject !== undefined) {
			for (const e of this.store.list(ctx, { namespace: entry.namespace, subject: entry.subject, status: "active" })) {
				// 写的人看不见的不换掉，也不告诉他有这么一条
				if (ctx.actor.kind !== "human" || this.#canView(ctx, e)) out.set(e.id, e);
			}
		}
		out.delete(entry.id);
		return [...out.values()];
	}

	/** 别的范围的条目，和组织规则，换掉之前再查一次权限。同一个范围的在门控和确认时查过 */
	#mayRetire(ctx: Ctx, v: MemoryEntry, replacement: MemoryEntry): boolean {
		return (v.namespace === replacement.namespace && (v.layer !== "org" || ctx.actor.kind === "system")) || this.#authorityOver(ctx, v);
	}

	#supersede(ctx: Ctx, victims: MemoryEntry[], replacement: string): MemoryNotice | undefined {
		let first: MemoryNotice | undefined;
		const by = this.store.get(ctx, replacement)!;
		for (const v of victims) {
			if (!this.#mayRetire(ctx, v, by)) throw new TnaError("forbidden", "无权对该层记忆做此操作");
			this.store.save({ ...v, status: "stale", supersededBy: replacement }, ctx.actor);
			// 说这句话的人和确认过它的人都要知道；看不见这一条的除外
			for (const recipient of new Set([v.source.author ?? v.proposedBy, v.confirmedBy])) {
				if (!recipient || recipient === ctx.actor.id || (recipient === v.confirmedBy && !this.#canView({ tenantId: ctx.tenantId, actor: { kind: "human", id: recipient } }, v))) continue;
				const notice = this.store.addNotice(ctx.tenantId, { recipient, kind: "superseded", memoryId: v.id, otherId: replacement, message: `记忆 ${v.id} 已被 ${replacement} 取代` });
				first ??= notice;
			}
		}
		return first;
	}

	#activate(ctx: Ctx, e: MemoryEntry): WriteResult {
		const now = this.#db.clock.now();
		this.store.closeAsked(ctx.tenantId, e.id);
		const long = e.layer !== "task" && e.layer !== "working";
		const next: MemoryEntry = {
			...e, status: "active", confidence: "high", confirmedBy: ctx.actor.id, confirmedAt: now,
			// 外部来源恒为 data；任务内资料的确认不抬高信任级别
			trust: e.source.kind === "external" || (!long && e.source.kind !== "human_stated") ? "data" : "instruction",
		};
		const victims = this.#victims(ctx, next);
		this.#requireOrgRoom(ctx, next, victims);
		const entry = this.store.save(victims.length > 0 ? { ...next, supersedes: e.supersedes ?? victims[0]!.id, pinnedFor: mergedPins(next, victims) } : next, ctx.actor);
		const notice = this.#supersede(ctx, victims, entry.id);
		return this.#withConflicts(ctx, { entry, ...(victims[0] ? { superseded: victims[0].id, replaced: victims.map((v) => v.id) } : {}), ...(notice ? { notice } : {}) });
	}

	#requireAuthority(ctx: Ctx, e: MemoryEntry): void {
		if (!this.#authorityOver(ctx, e)) throw new TnaError("forbidden", "无权对该层记忆做此操作");
	}

	/** 看得见且能对它拍板，否则抛错 */
	requireDecide(ctx: Ctx, id: string): MemoryEntry {
		const e = this.#visible(ctx, id);
		this.#requireAuthority(ctx, e);
		return e;
	}

	confirm(ctx: Ctx, id: string, by?: Via): WriteResult {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			this.#requireAuthority(ctx, e);
			refuseSkill(e, by);
			if (e.status !== "proposed") throw new TnaError("invalid_transition", "只有待确认的记忆可以确认");
			if (by !== "skills" && this.#skillText(ctx, e)) throw new TnaError("invalid_transition", "这段做法已经是一条技能的版本，请在技能页检查、发布或改写");
			return this.#activate(ctx, e);
		});
	}

	reject(ctx: Ctx, id: string, by?: Via): MemoryEntry {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			if (ctx.actor.kind !== "human" || e.proposedBy !== ctx.actor.id) this.#requireAuthority(ctx, e);
			refuseSkill(e, by);
			if (e.status !== "proposed") throw new TnaError("invalid_transition", "只有待确认的记忆可以拒绝");
			this.store.closeAsked(ctx.tenantId, id);
			return this.store.save({ ...e, status: "rejected" }, ctx.actor);
		});
	}

	/** 纠正 = 新条目取代旧条目；无权者的纠正成为提议 */
	correct(ctx: Ctx, id: string, newContent: string): WriteResult {
		return this.#db.tx(() => {
			const old = this.#visible(ctx, id);
			if (ctx.actor.kind !== "human") throw new TnaError("forbidden", "只有人可以纠正记忆");
			refuseSkill(old);
			if (old.status === "rejected" || old.supersededBy) throw new TnaError("invalid_transition", "该记忆已失效，请纠正它的替代条目");
			const out = this.#write(ctx, {
				namespace: old.namespace, layer: old.layer, content: newContent, subject: old.subject, tags: old.tags, visibleTo: old.visibleTo,
				...(old.expiresAt !== undefined && old.expiresAt > this.#db.clock.now() ? { expiresAt: old.expiresAt } : {}),
				source: { kind: "human_stated", ref: `correction:${old.id}@v${old.version}`, author: ctx.actor.id, quote: newContent },
			}, false, old.id);
			// 改还没生效的草稿不算「错了被纠正」
			if (old.status !== "proposed") this.store.addCorrection(ctx.tenantId, this.#rootOf(ctx, old), out.entry.id, ctx.actor.id);
			return out;
		});
	}

	/** 自己的这条纠正还在等确认：它压住了谁——原来那条，和他之前对同一条提过的纠正 */
	outdatedBy(ctx: Ctx, fix: MemoryEntry): string[] {
		const earlier = this.store.list(ctx, { namespace: fix.namespace, status: "proposed" }).filter((e) => e.id !== fix.id && e.supersedes === fix.supersedes && e.proposedBy === fix.proposedBy);
		return [fix.supersedes!, ...earlier.map((e) => e.id)];
	}

	/** 取代链的源头：同一件事被纠正几次都算在它名下 */
	#rootOf(ctx: Ctx, entry: MemoryEntry): string {
		const seen = new Set([entry.id]);
		let root = entry;
		while (root.supersedes && !seen.has(root.supersedes)) {
			const older = this.store.get(ctx, root.supersedes);
			if (!older) break;
			seen.add(older.id);
			root = older;
		}
		return root.id;
	}

	/** 改可见范围、标签与有效期；内容不动，但仍要过门控 */
	amend(ctx: Ctx, id: string, change: { visibleTo?: string[]; tags?: string[]; expiresAt?: number | null }): MemoryEntry {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			this.#requireAuthority(ctx, e);
			refuseSkill(e);
			if (e.status === "rejected" || e.supersededBy) throw new TnaError("invalid_transition", "该记忆已失效");
			const { expiresAt: old, ...rest } = e;
			const expiresAt = change.expiresAt === undefined ? old : change.expiresAt ?? undefined;
			if (change.expiresAt && change.expiresAt <= this.#db.clock.now()) throw new TnaError("invalid_input", "有效期必须晚于现在");
			const { normalized } = gateWrite({ ...e, visibleTo: change.visibleTo ?? e.visibleTo, tags: change.tags ?? e.tags, expiresAt }, { ctx, authority: this.authority });
			// 去掉标签就混进普通记忆，加上标签就冒充技能
			if (normalized.tags.includes(SKILL_TAG) !== e.tags.includes(SKILL_TAG)) throw new TnaError("invalid_input", "「技能」标签由技能页管理，不能在这里加上或去掉");
			const next: MemoryEntry = { ...rest, visibleTo: normalized.visibleTo, tags: normalized.tags, ...(expiresAt === undefined ? {} : { expiresAt }) };
			if (e.status === "active") this.#requireOrgRoom(ctx, next);
			return this.store.save(next, ctx.actor);
		});
	}

	/** 清理队列里看过、决定留着：一段时间内不再列出来 */
	keep(ctx: Ctx, id: string): MemoryEntry {
		const e = this.#visible(ctx, id);
		this.#requireAuthority(ctx, e);
		// 看过、留着：说它过期的意见就算答复了
		for (const a of this.store.asks.open(ctx.tenantId)) if (a.memoryId === id && a.kind === "stale") this.#close(ctx, a, "declined");
		this.store.keep(ctx.tenantId, id, ctx.actor.id);
		return e;
	}

	closeNotice(ctx: Ctx, id: string): void {
		if (!this.store.closeNotice(ctx.tenantId, ctx.actor.id, id)) throw new TnaError("not_found", "通知不存在");
	}

	// ───────────── 不能拍板的人的意见（§5.3） ─────────────

	/** 能不能拍板。不能的人只能提：组织、项目、做法这三层才有人替他定 */
	mayDecide(ctx: Ctx, id: string): boolean {
		const e = this.#visible(ctx, id);
		if (this.#authorityOver(ctx, e)) return true;
		if (ctx.actor.kind !== "human" || !["org", "project", "procedural"].includes(e.layer) || e.status !== "active") throw new TnaError("forbidden", "无权对该层记忆做此操作");
		return false;
	}

	/** 说它过期了，或者要给某类任务置顶。负责人答复之前只在他自己委派的任务里生效 */
	ask(ctx: Ctx, input: { memoryId: string; kind: MemoryAsk["kind"]; taskType?: string; replacementId?: string }): MemoryAsk {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, input.memoryId);
			if (input.kind === "stale") refuseSkill(e);
			const by = ctx.actor.id;
			const [, project] = e.namespace.split(":");
			const people = project === undefined ? this.authority.admins?.(ctx.tenantId) ?? (e.confirmedBy ? [e.confirmedBy] : []) : this.authority.projectOwners?.(ctx.tenantId, project) ?? [];
			const other = input.replacementId === undefined ? undefined : this.#visible(ctx, input.replacementId);
			// 答复的人看不见要换成的那条，就没法答复
			if (other && people.some((id) => !this.#canView({ tenantId: ctx.tenantId, actor: { kind: "human", id } }, other))) throw new TnaError("invalid_input", "要答复的人看不见你选的替代条目，请换一条，或者只标过期");
			const { ask, fresh } = this.store.asks.add(ctx.tenantId, { ...input, by });
			for (const recipient of fresh ? new Set(people) : []) {
				if (!this.#canView({ tenantId: ctx.tenantId, actor: { kind: "human", id: recipient } }, e)) continue;
				this.store.addNotice(ctx.tenantId, {
					recipient, kind: "asked", memoryId: e.id, otherId: ask.id,
					message: input.kind === "stale" ? `${by} 说记忆 ${e.id} 过期了，请在记忆库里答复` : `${by} 想把记忆 ${e.id} 置顶给 ${input.taskType} 类任务，请在记忆库里答复`,
				});
			}
			return ask;
		});
	}

	/** 等答复的意见：decide = 归这个人定的，否则是他自己提的 */
	asks(ctx: Ctx, decide: boolean): (MemoryAsk & { entry: MemoryEntry })[] {
		return this.store.asks.open(ctx.tenantId).flatMap((a) => {
			const entry = this.store.get(ctx, a.memoryId);
			if (!entry || entry.status !== "active" || !this.#canView(ctx, entry)) return [];
			return (decide ? this.#authorityOver(ctx, entry) : a.by === ctx.actor.id) ? [{ ...a, entry }] : [];
		});
	}

	/** 答复一条意见。提的人自己只能收回。同意之后真正生效由调用方去做 */
	answer(ctx: Ctx, id: string, accept: boolean): MemoryAsk {
		return this.#db.tx(() => {
			const ask = this.store.asks.get(ctx.tenantId, id);
			const entry = ask && this.store.get(ctx, ask.memoryId);
			if (!ask || !entry || !this.#canView(ctx, entry)) throw new TnaError("not_found", "没有这条意见");
			const own = ctx.actor.kind === "human" && ask.by === ctx.actor.id;
			if (!this.#authorityOver(ctx, entry) && !(own && !accept)) throw new TnaError("forbidden", "无权对该层记忆做此操作");
			if (ask.status !== "open") throw new TnaError("invalid_transition", "这条意见已经答复过了");
			this.#close(ctx, ask, accept ? "accepted" : own ? "withdrawn" : "declined");
			return ask;
		});
	}
	#close(ctx: Ctx, ask: MemoryAsk, status: "accepted" | "declined" | "withdrawn"): void {
		this.store.asks.close(ctx.tenantId, ask.id, status, ctx.actor.id);
		this.store.closeAsked(ctx.tenantId, ask.id);
		if (ask.by === ctx.actor.id) return;
		const message = status === "accepted" ? `${ctx.actor.id} 同意了你对记忆 ${ask.memoryId} 的意见，现在对所有人生效` : `${ctx.actor.id} 没有同意你对记忆 ${ask.memoryId} 的意见，你的任务里也恢复原样`;
		this.store.addNotice(ctx.tenantId, { recipient: ask.by, kind: "answered", memoryId: ask.memoryId, otherId: ask.id, message });
	}

	/** 撤销标过期：回到标之前的状态。被别的条目取代的走取代关系的撤回 */
	restore(ctx: Ctx, id: string): MemoryEntry {
		return this.#db.tx(() => {
			const e = this.requireDecide(ctx, id);
			refuseSkill(e);
			const replaced = e.supersededBy !== undefined && (this.store.supersessions.of(ctx.tenantId, id, e.supersededBy)?.status === "applied" || this.store.get(ctx, e.supersededBy)?.supersedes === id);
			if (e.status !== "stale" || replaced) throw new TnaError("invalid_transition", "只有标过期的记忆可以撤销；被取代的请撤回那次取代");
			if (e.subject !== undefined && this.list(ctx, { namespace: e.namespace, subject: e.subject, status: "active" }).length > 0) throw new TnaError("conflict", "同一主题已有生效的条目，不能恢复它");
			this.#requireOrgRoom(ctx, e);
			return this.#bringBack(ctx, e, this.#wasBefore(ctx, e));
		});
	}

	markStale(ctx: Ctx, id: string, replacementId?: string, by?: Via): MemoryEntry {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			this.#requireAuthority(ctx, e);
			refuseSkill(e, by);
			if (e.status === "rejected") throw new TnaError("invalid_transition", "已拒绝的记忆无需标记过期");
			if (e.status === "stale") return e;
			if (replacementId !== undefined) {
				if (replacementId === id) throw new TnaError("invalid_input", "不能用自身替代");
				this.#visible(ctx, replacementId);
			}
			// 已经定了，说过它过期的人不用再等
			for (const a of this.store.asks.open(ctx.tenantId)) if (a.memoryId === id && a.kind === "stale") this.#close(ctx, a, "accepted");
			return this.store.save({ ...e, status: "stale", ...(replacementId ? { supersededBy: replacementId } : {}) }, ctx.actor);
		});
	}

	pin(ctx: Ctx, id: string, taskType: string): MemoryEntry {
		return this.#repin(ctx, id, taskType, true);
	}

	unpin(ctx: Ctx, id: string, taskType: string): MemoryEntry {
		return this.#repin(ctx, id, taskType, false);
	}

	#repin(ctx: Ctx, id: string, taskType: string, on: boolean): MemoryEntry {
		if (!taskType) throw new TnaError("invalid_input", "缺少任务类型");
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			this.#requireAuthority(ctx, e);
			if (on) for (const a of this.store.asks.open(ctx.tenantId)) if (a.memoryId === id && a.kind === "pin" && a.taskType === taskType) this.#close(ctx, a, "accepted");
			if (e.pinnedFor.includes(taskType) === on) return e;
			return this.store.save({ ...e, pinnedFor: on ? [...e.pinnedFor, taskType] : e.pinnedFor.filter((t) => t !== taskType) }, ctx.actor);
		});
	}

	erase(ctx: Ctx, id: string): void {
		this.#db.tx(() => {
			const e = this.store.get(ctx, id);
			const admin = ctx.actor.kind === "human" && this.authority.isAdmin(ctx.tenantId, ctx.actor.id);
			if (!e || (!admin && !this.#canView(ctx, e))) throw new TnaError("not_found", "记忆不存在");
			if (isSkill(e) && (e.status === "active" || e.status === "proposed")) throw new TnaError("invalid_transition", "这是一条技能，请先在技能页停用，再彻底删除");
			this.#erase(ctx, e, admin);
		});
	}
	#erase(ctx: Ctx, e: MemoryEntry, admin: boolean): void {
		const ownDraft = ctx.actor.kind === "human" && e.status === "proposed" && e.proposedBy === ctx.actor.id;
		// 任务层没有「负责人」可言，只允许写入者本人或管理员删除
		const layerOwner = e.layer !== "task" && e.layer !== "working" ? this.#authorityOver(ctx, e) : ctx.actor.kind === "human" && e.proposedBy === ctx.actor.id;
		// 记下来的是他自己的原话：哪一层都可以收回
		const ownWords = saidBy(e, ctx.actor.id) && ctx.actor.kind === "human";
		if (!admin && !ownDraft && !layerOwner && !ownWords) throw new TnaError("forbidden", "无权删除该记忆");
		this.#settleLosers(ctx, e);
		this.store.erase(ctx, e.id);
		if (ownWords && !admin && !layerOwner) this.#noticeErased(ctx, e);
	}

	/**
	 * 本人的全部：个人层和各层里他的原话，不看他现在还看不看得见（离开了项目、可见范围收窄过）。
	 * 别人从他的话改过来的删不到：他看得见的返回有几条、该找谁；看不见的一律只有同一句提醒，不说有没有
	 */
	eraseMine(ctx: Ctx): { erased: number; left: { count: number; ask: string[]; note: string } } {
		return this.#db.tx(() => {
			const { id } = ctx.actor;
			const all = this.store.list(ctx);
			const mine = all.filter((e) => e.namespace === `user:${id}` || saidBy(e, id));
			const from = new Set(mine.map((e) => e.id));
			const others = all.filter((e) => !from.has(e.id) && !e.namespace.startsWith("user:"));
			// 改写的改写也算，直到没有新的
			for (let n = -1; n !== from.size;) {
				n = from.size;
				for (const e of others) if (from.has(CORRECTION.exec(e.source.ref)?.[1] ?? "")) from.add(e.id);
			}
			const left = others.filter((e) => from.has(e.id) && this.#canView(ctx, e));
			const ask = left.flatMap((e) => (e.layer === "project" || e.layer === "procedural" ? this.authority.projectOwners?.(ctx.tenantId, namespaceOwner(e.namespace)) : this.authority.admins?.(ctx.tenantId)) ?? []);
			// 他提的意见本身不留。先删，免得给别人留下没有下文的通知
			for (const a of this.store.asks.open(ctx.tenantId)) if (a.by === id) this.#close(ctx, a, "withdrawn");
			this.store.together(() => {
				for (const { id: gone } of mine) {
					const e = this.store.get(ctx, gone);
					if (e) this.#erase(ctx, e, false);
				}
			});
			return { erased: mine.length, left: { count: left.length, ask: [...new Set(ask)].sort(), note: LEFT_NOTE } };
		});
	}

	/** 生效中的项目规矩被原话作者删掉了：告诉负责人少了一条。只说是哪条，不带内容 */
	#noticeErased(ctx: Ctx, e: MemoryEntry): void {
		const [kind, project] = e.namespace.split(":");
		if (e.status !== "active" || e.layer === "task" || e.layer === "working" || kind === "user") return;
		const owners = (kind === "project" || kind === "procedural") ? this.authority.projectOwners?.(ctx.tenantId, project!) : undefined;
		for (const recipient of new Set(owners ?? (e.confirmedBy ? [e.confirmedBy] : []))) {
			if (recipient === ctx.actor.id) continue;
			this.store.addNotice(ctx.tenantId, { recipient, kind: "erased", memoryId: e.id, otherId: "", message: `${e.namespace} 的记忆 ${e.id} 被原话作者 ${ctx.actor.id} 删除了，靠它的约定从现在起不再带给 agent` });
		}
	}

	/** 某个用户自己的记忆：个人层、他提议的条目、记着他原话的条目（含历史版本） */
	exportAll(ctx: Ctx, opts: { owner: string }): { owner: string; entries: MemoryEntry[]; history: Record<string, MemoryEntry[]> } {
		if (ctx.actor.kind !== "system" && !(ctx.actor.kind === "human" && ctx.actor.id === opts.owner)) throw new TnaError("forbidden", "只能导出自己的记忆");
		const self: Ctx = { tenantId: ctx.tenantId, actor: { kind: "human", id: opts.owner } };
		const entries = this.list(self).filter((e) => e.namespace === `user:${opts.owner}` || e.proposedBy === opts.owner || saidBy(e, opts.owner));
		return { owner: opts.owner, entries, history: Object.fromEntries(entries.map((e) => [e.id, this.history(self, e.id)])) };
	}

	/** 删掉已 erase 条目的提示词里、此刻不再被运行需要的那些 */
	purgePrompts(tenantId: string): void {
		this.store.purgePrompts(tenantId);
	}

	// ───────────── 编译与清单 ─────────────

	compileFor(ctx: Ctx, task: CompileTask, run: { runId: string; model?: string; canExpand?: boolean; checkout?: Checkout; expandWith?: string; maxChars?: number; /** 指令区最多多少字节；组织规则放不下就报出来 */ maxBytes?: number; /** false = 不算装载过 */ counted?: boolean }): CompileResult {
		const { kind, id } = ctx.actor;
		if (kind === "verifier" || (kind === "human" && id !== task.delegator)) throw new TnaError("forbidden", "不能为他人的任务编译记忆");
		return this.#db.tx(() => {
			// 别的任务和运行的私有条目本来也装不进来，先滤掉，免得每次编译都替它们打分
			const entries = scopedTo(this.store.snapshot(ctx.tenantId), task.id, run.runId);
			const { policy } = this.policies.current(ctx.tenantId, task.project);
			const canExpand = run.canExpand === undefined ? this.#canExpand : { canExpand: run.canExpand };
			const sources = this.#sources(ctx.tenantId, entries, run.checkout);
			const open = this.#openFor(ctx, entries, task, run.runId);
			const said = this.store.asks.by(ctx.tenantId, task.delegator);
			const settled = { ...(open.length ? { conflicts: open } : {}), ...(said.length ? { asks: said } : {}) };
			const input: CompileInput = {
				tenantId: ctx.tenantId, manifestId: this.#db.newId("ctx"), task: structuredClone(task),
				run: { runId: run.runId, ...(run.model === undefined ? {} : { model: run.model }) }, entries,
				removed: [...this.removals(ctx, task.id).keys()], policy, now: this.#db.clock.now(),
				snapshot: this.store.head(ctx.tenantId), vectorizer: this.#vectorizer, ...canExpand, ...(sources ? { sources } : {}), ...settled,
				...(run.expandWith === undefined ? {} : { expandWith: run.expandWith }),
			};
			// 没有任务文字时相关度说明不了什么：一定要有目录
			if (run.maxChars !== undefined) input.policy = { ...policy, indexBudget: policy.indexBudget ?? DEFAULT_POLICY.indexBudget! };
			let result = compileContext(input);
			// 接收方按字符数封顶时收紧预算重编译：清单记的必须就是送到的那些
			const size = () => result.sections.instructions.length + result.sections.data.length;
			while (run.maxChars !== undefined && size() > run.maxChars && input.policy.tokenBudget + input.policy.indexBudget! > 0) {
				const ratio = (run.maxChars / size()) * 0.9;
				input.policy = { ...input.policy, tokenBudget: Math.floor(input.policy.tokenBudget * ratio), indexBudget: Math.floor(input.policy.indexBudget! * ratio) };
				result = compileContext(input);
				// 剩下的都是组织规则：再收紧也不会少，宁可超出
				if (result.manifest.items.every((i) => i.layer === "org" && i.form === "index")) break;
			}
			const { maxBytes } = run;
			const bytes = () => Buffer.byteLength(result.sections.instructions);
			// 先收目录，再收全文；组织规则的标题收不掉
			while (maxBytes !== undefined && bytes() > maxBytes && input.policy.tokenBudget + (input.policy.indexBudget ?? 0) > 0) {
				const shrink = (n: number): number => (n < 200 ? 0 : Math.floor(n * Math.min(0.8, maxBytes / bytes())));
				input.policy = input.policy.indexBudget ? { ...input.policy, indexBudget: shrink(input.policy.indexBudget) } : { ...input.policy, tokenBudget: shrink(input.policy.tokenBudget) };
				result = compileContext(input);
			}
			if (maxBytes !== undefined && bytes() > maxBytes) {
				const why = this.orgOverflow(ctx.tenantId);
				if (why) throw new TnaError("invalid_input", why);
			}
			// 自己开的会话：什么都没给就不留清单；没有引用回报，也不算「装载过」
			const own = isOwnSession(task.id);
			if (own && size() === 0) return result;
			this.store.putManifest({
				manifest: result.manifest, task: input.task, removed: [...input.removed], policy: input.policy, scoped: true, orgKept: true, ...canExpand,
				...(run.expandWith === undefined ? {} : { expandWith: run.expandWith }),
				penalized: entries.filter((e) => wasted(e, input.policy)).map((e) => e.id), vectorizerId: this.#vectorizer.id,
				...(run.model === undefined ? {} : { model: run.model }), ...(sources ? { sources } : {}), ...settled, ...(result.yielded.length ? { yielded: result.yielded } : {}),
			});
			for (const item of own || run.counted === false ? [] : result.manifest.items) {
				if (item.form === "full" || item.form === "summary_with_pointer") this.store.bumpStats(ctx.tenantId, item.memoryId, { loaded: 1 });
			}
			return result;
		});
	}

	/** 这个任务看得到的条目里还没人定的矛盾，加上委派人自己的、还在等确认的纠正 */
	#openFor(ctx: Ctx, entries: readonly MemoryEntry[], task: CompileTask, runId: string): OpenConflict[] {
		const seen = new Map(entries.filter((e) => isLive(e) && permissionBlock(e, ctx.tenantId, task, runId) === undefined).map((e) => [e.id, e]));
		const said = (e: MemoryEntry): number => this.store.saidAt(ctx.tenantId, e.id);
		const fixes = new Map<string, MemoryEntry[]>();
		for (const e of seen.values()) {
			if (e.status !== "proposed" || (e.layer !== "project" && e.layer !== "procedural") || e.source.kind !== "human_stated" || e.source.author !== task.delegator || !e.supersedes) continue;
			// 改过几次的都算在最早那条名下
			const root = this.#replaces(ctx, e, seen).at(-1);
			if (root) fixes.set(root.id, [...fixes.get(root.id) ?? [root], e]);
		}
		const corrected = [...fixes.values()].flatMap(([root, ...rest]) => {
			const line = [root!, ...rest.sort((a, b) => said(a) - said(b))];
			return line.flatMap((older, i) => line.slice(i + 1).map((newer) => ({ older: older.id, newer: newer.id })));
		});
		// 点名纠正过的那一对已经说清了按哪条做，检出的那份不能再反过来压
		const named = new Set(corrected.flatMap((c) => [`${c.older} ${c.newer}`, `${c.newer} ${c.older}`]));
		const open = this.store.supersessions.openAmong(ctx.tenantId, [...seen.keys()]).filter((s) => !named.has(`${s.winner} ${s.loser}`)).map((s): OpenConflict => {
			const [older, newer] = this.#inOrder(ctx.tenantId, seen.get(s.winner)!, seen.get(s.loser)!);
			return { id: s.id, older: older.id, newer: newer.id };
		});
		return [...open, ...corrected];
	}
	/** 沿 supersedes 往回，这个任务看得到的都算，最早的在最后 */
	#replaces(ctx: Ctx, e: MemoryEntry, seen: ReadonlyMap<string, MemoryEntry>): MemoryEntry[] {
		const out: MemoryEntry[] = [];
		const passed = new Set([e.id]);
		for (let id = e.supersedes; id !== undefined && !passed.has(id);) {
			passed.add(id);
			const old = this.store.get(ctx, id);
			// 被别的范围的条目取代了：到此为止，纠正压不到那边去
			if (old && old.namespace !== e.namespace) break;
			if (seen.has(id)) out.push(seen.get(id)!);
			// 提议期间旧的那条可能已经被别的取代：换成现在作数的
			id = old?.supersededBy ?? old?.supersedes;
		}
		return out;
	}

	/** 来源文件的现状；「已改过」另记一份给清理队列 */
	#sources(tenantId: string, entries: MemoryEntry[], checkout?: Checkout): Record<string, SourceState> | undefined {
		if (!checkout) return undefined;
		const out: Record<string, SourceState> = {};
		for (const [id, state] of sourceStates(entries, checkout)) {
			this.store.setOutdated(tenantId, id, state.outdated === true);
			if (state.outdated || state.native) out[id] = state;
		}
		return Object.keys(out).length ? out : undefined;
	}

	#record(ctx: Ctx, manifestId: string): ManifestRecord {
		const r = this.store.getManifest(ctx.tenantId, manifestId);
		const actor = ctx.actor;
		// 自己开的会话的清单只有本人能看
		if (!r || (actor.kind === "human" && (!this.#canReadProject(ctx.tenantId, r.task.project, actor.id) || (isOwnSession(r.task.id) && actor.id !== r.task.delegator)))) throw new TnaError("not_found", "清单不存在");
		return r;
	}

	/** agent 以任务委派人的身份阅读清单 */
	#viewer(ctx: Ctx, record: ManifestRecord): Ctx {
		return ctx.actor.kind === "agent" ? { tenantId: ctx.tenantId, actor: { kind: "human", id: record.task.delegator } } : ctx;
	}

	#redact(ctx: Ctx, record: ManifestRecord, manifest: ContextManifest): ContextManifest {
		const viewer = this.#viewer(ctx, record);
		const redacted = {
			...manifest,
			items: manifest.items.map((item): ManifestItem => {
				const current = this.store.get(ctx, item.memoryId);
				if (!current) return item; // 已删除的条目在存储里已抹掉内容
				const loaded = this.store.version(ctx.tenantId, item.memoryId, item.version) ?? current;
				// 装载时的版本与当前版本都须可见：收紧可见范围对历史清单同样生效
				if (this.#canView(viewer, current) && this.#canView(viewer, { ...loaded, status: current.status })) {
					const { pendingSupersededBy: by, ...rest } = item;
					return { ...rest, ...(current.supersededBy ? { supersededBy: current.supersededBy } : {}), ...(by ? this.#pending(ctx, viewer, by) : {}) };
				}
				const { usage: _usage, pendingSupersededBy: _by, ...rest } = item;
				return { ...rest, content: HIDDEN, source: { kind: item.source.kind, ref: HIDDEN }, reason: HIDDEN };
			}),
		};
		// 没权限的有几条会随看不见的内容变
		if (ctx.actor.kind !== "system") {
			const { permission: _hidden, ...counts } = redacted.excludedCounts;
			redacted.excludedCounts = counts;
		}
		const conflicts = this.store.supersessions.openAmong(ctx.tenantId, redacted.items.flatMap((i) => (i.content === HIDDEN ? [] : [i.memoryId]))).map((s): [string, string] => [s.winner, s.loser])
			.filter((pair) => pair.every((id) => isLive(this.store.get(ctx, id))));
		return conflicts.length ? { ...redacted, conflicts } : redacted;
	}

	/** 让位给谁：看不见那条的人不给看；还能定的写明这个人能选什么 */
	#pending(ctx: Ctx, viewer: Ctx, by: NonNullable<ManifestItem["pendingSupersededBy"]>): Pick<ManifestItem, "pendingSupersededBy"> {
		const lead = this.store.get(ctx, by.memoryId);
		if (!lead || !this.#canView(viewer, lead)) return {};
		const s = by.supersession === undefined ? undefined : this.store.supersessions.get(ctx.tenantId, by.supersession);
		const view = s?.status === "proposed" ? this.#supersessionView(ctx, s) : undefined;
		return { pendingSupersededBy: view?.keep.length ? { ...by, keep: view.keep } : by };
	}

	manifest(ctx: Ctx, id: string): ContextManifest {
		const r = this.#record(ctx, id);
		return this.#redact(ctx, r, r.manifest);
	}

	/** 本任务内剔除清单里的某条记忆 */
	removeForTask(ctx: Ctx, manifestId: string, memoryId: string): void {
		this.#db.tx(() => {
			const r = this.#record(ctx, manifestId);
			if (ctx.actor.kind !== "human") throw new TnaError("forbidden", "只有人可以剔除记忆");
			const current = this.store.get(ctx, memoryId);
			const inManifest = r.manifest.items.some((i) => i.memoryId === memoryId);
			if (!inManifest || !current || !this.#canView(ctx, current)) throw new TnaError("not_found", "清单中没有这条记忆");
			if (current.layer === "org" && !this.#authorityOver(ctx, current)) throw new TnaError("forbidden", "组织规则只有管理员能剔除");
			if (this.store.addRemoval(ctx.tenantId, r.task.id, memoryId, ctx.actor.id)) this.store.bumpStats(ctx.tenantId, memoryId, { removed: 1 });
		});
	}

	/** 这个任务里剔除了哪些、谁剔除的。组织规则只认管理员剔除的（以前谁都能剔除） */
	removals(ctx: Ctx, taskId: string): Map<string, string> {
		const all = this.store.removedBy(ctx.tenantId, taskId);
		for (const [id, by] of all) if (this.store.get(ctx, id)?.layer === "org" && !this.authority.isAdmin(ctx.tenantId, by)) all.delete(id);
		return all;
	}

	/** 这份清单没照着做的规矩（技术方案 §5.3.2）：委派人点名纠正、负责人还没确认的；他说过期、或被人剔除，而现在还在生效的 */
	departures(ctx: Ctx, manifestId: string): Departure[] {
		const r = this.store.getManifest(ctx.tenantId, manifestId)!;
		const now = this.#db.clock.now();
		const by = this.store.removedBy(ctx.tenantId, r.task.id);
		const text = (e: MemoryEntry | undefined): string => (e && this.#canView(ctx, e) ? e.content : "");
		const missing = new Map<string, Departure["how"]>([...(r.asks ?? []).filter((a) => a.kind === "stale").map((a) => [a.memoryId, "expired"] as const), ...r.removed.map((id) => [id, "removed"] as const)]);
		// 不看清单里装没装下：编译单独记了一份
		const yielded = (r.yielded ?? []).flatMap(({ memoryId, to }): Departure[] => {
			const lead = this.store.get(ctx, to);
			if (lead?.status === "active") return [];
			const instead = text(lead);
			return [{ memoryId, by: r.task.delegator, rule: text(this.store.get(ctx, memoryId)), ...(instead ? { instead } : {}) }];
		});
		return [...yielded, ...[...missing].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([memoryId, how]): Departure[] => {
			const e = this.store.get(ctx, memoryId);
			if (!e || e.status !== "active" || levelOf(e) === 0 || (e.expiresAt !== undefined && e.expiresAt <= now) || permissionBlock(e, ctx.tenantId, r.task, r.manifest.runId) !== undefined) return [];
			// 说组织规则过期不算数，照样带着
			if (how === "expired" && e.layer === "org") return [];
			const other = how === "expired" ? this.store.asks.replacementOf(ctx.tenantId, r.task.delegator, memoryId) : undefined;
			const instead = other === undefined ? "" : text(this.store.get(ctx, other));
			return [{ memoryId, how, by: how === "removed" ? by.get(memoryId) ?? r.task.delegator : r.task.delegator, rule: text(e), ...(instead ? { instead } : {}) }];
		})];
	}

	/** 运行中对该任务仍然可读：当前权限、剔除、过期都要重新过一遍 */
	#readableForRun(ctx: Ctx, r: ManifestRecord, e: MemoryEntry): boolean {
		return permissionBlock(e, ctx.tenantId, r.task, r.manifest.runId) === undefined && this.#canView(this.#viewer(ctx, r), e);
	}

	expand(ctx: Ctx, manifestId: string, cite: string): ExpandResult {
		return this.#db.tx(() => this.#expand(ctx, manifestId, cite));
	}

	#expand(ctx: Ctx, manifestId: string, cite: string): ExpandResult {
		const r = this.#record(ctx, manifestId);
		const item = r.manifest.items.find((i) => i.cite === cite);
		const current = item && this.store.get(ctx, item.memoryId);
		const loaded = item && this.store.version(ctx.tenantId, item.memoryId, item.version);
		if (!item || !current || !loaded || !this.#readableForRun(ctx, r, current) || this.removals(ctx, r.task.id).has(item.memoryId)) {
			throw new TnaError("not_found", "引用不存在或已不可读");
		}
		if (ctx.actor.kind === "agent" && !item.opened) {
			this.#opened(ctx.tenantId, item);
			this.store.putManifest(r);
		}
		const line = renderItem({ cite, layer: loaded.layer, content: loaded.content, outdated: item.outdated, pendingSupersededBy: item.pendingSupersededBy, unconfirmed: loaded.status === "proposed" });
		return { cite, memoryId: item.memoryId, version: item.version, content: neutralize(loaded.content), rendered: isData(loaded) ? fenceData(line) : line };
	}

	#opened(tenantId: string, item: ManifestItem): void {
		item.opened = true;
		this.store.bumpStats(tenantId, item.memoryId, { opened: 1, usedAt: this.#db.clock.now() });
	}

	/** 运行中按查询增量装载，记入同一清单并标记 addedMidRun */
	loadMore(ctx: Ctx, manifestId: string, query: string): { items: ManifestItem[]; sections: CompileResult["sections"] } {
		return this.#db.tx(() => {
			const r = this.#record(ctx, manifestId);
			if (ctx.actor.kind === "verifier" || (ctx.actor.kind === "human" && ctx.actor.id !== r.task.delegator)) throw new TnaError("forbidden", "只有执行端与委派人可以增量装载");
			const manifest = r.manifest;
			const removed = this.removals(ctx, r.task.id);
			// 目录里的条目查得到并给全文；已经装了全文的、agent 自己读的不重复给
			const listed = new Map(manifest.items.map((i) => [i.memoryId, i]));
			const outOfDate = new Set(this.store.asks.by(ctx.tenantId, r.task.delegator).filter((a) => a.kind === "stale").map((a) => a.memoryId));
			const searchable = this.store.snapshot(ctx.tenantId).filter((e) => {
				const had = listed.get(e.id);
				return !removed.has(e.id) && !(outOfDate.has(e.id) && e.layer !== "org") && (!had || (had.form === "index" && !had.opened)) && !e.supersededBy
					&& (e.status === "active" || e.status === "proposed") && this.#readableForRun(ctx, r, e);
			});

			// 即使首次编译用满了预算，也给运行中装载留四分之一
			let budget = Math.max(manifest.tokenBudget - manifest.tokensUsed, Math.floor(manifest.tokenBudget / 4));
			const found: ManifestItem[] = [];
			const instructions: string[] = [];
			const data: string[] = [];
			for (const { entry: e, hits } of rankByWords(query, searchable)) {
				if (found.length >= MID_RUN_LIMIT) break;
				const had = listed.get(e.id);
				const loaded = had ? this.store.version(ctx.tenantId, e.id, had.version) ?? e : e;
				const { content, form } = loadForm(loaded, r.policy, r.canExpand);
				const cite = had?.cite ?? `M${manifest.items.length + 1}`;
				const outdated = had?.outdated ?? r.sources?.[e.id]?.outdated;
				const line = renderItem({ cite, layer: loaded.layer, content, outdated, pendingSupersededBy: had?.pendingSupersededBy, unconfirmed: loaded.status === "proposed" });
				const tokens = estimateTokens(line);
				if (tokens > budget) continue;
				budget -= tokens;
				let item = had;
				if (!item) {
					item = {
						memoryId: e.id, version: e.version, cite, layer: e.layer, namespace: e.namespace, content, source: e.source,
						reason: `运行中查询命中 ${hits} 个词`, tokens, form, pinned: false, addedMidRun: true,
						...(e.confirmedAt === undefined ? {} : { confirmedAt: e.confirmedAt }), ...(outdated ? { outdated: true } : {}), ...(e.status === "proposed" ? { unconfirmed: true } : {}),
					};
					manifest.items.push(item);
					this.store.bumpStats(ctx.tenantId, e.id, { loaded: 1 });
				}
				manifest.tokensUsed += tokens;
				this.#opened(ctx.tenantId, item);
				found.push(had ? { ...item, content, form } : item);
				(isData(e) ? data : instructions).push(line);
			}
			if (found.length > 0) this.store.putManifest(r);
			return { items: found, sections: { instructions: instructions.join("\n"), data: data.length ? fenceData(data.join("\n")) : "" } };
		});
	}

	/** 归因：agent 报告引用了哪些编号。不认识的编号忽略并返回 */
	attribute(ctx: Ctx, manifestId: string, cited: { cite: string; step?: string }[]): { unknown: string[] } {
		if (ctx.actor.kind !== "agent" && ctx.actor.kind !== "system") throw new TnaError("forbidden", "归因只能由执行端或系统记录");
		return this.#db.tx(() => {
			const r = this.#record(ctx, manifestId);
			const unknown: string[] = [];
			for (const c of cited) {
				const item = r.manifest.items.find((i) => i.cite === c.cite);
				if (!item) {
					unknown.push(c.cite);
					continue;
				}
				if (this.store.isErased(ctx.tenantId, item.memoryId)) continue;
				if (!item.usage) {
					item.usage = { cited: true, influencedSteps: [] };
					this.store.bumpStats(ctx.tenantId, item.memoryId, { cited: 1, usedAt: this.#db.clock.now() });
				}
				const step = cleanText(c.step ?? "").slice(0, 200);
				const steps = item.usage.influencedSteps;
				if (step && !steps.includes(step) && steps.length < MAX_STEPS && scanSecrets(step, 1).length === 0) steps.push(step);
			}
			this.store.putManifest(r);
			return { unknown };
		});
	}

	#replayInput(ctx: Ctx, r: ManifestRecord, policy: RoutingPolicy): CompileInput {
		if (r.vectorizerId !== this.#vectorizer.id) throw new TnaError("unavailable", "清单使用的向量器当前不可用");
		const penalized = new Set(r.penalized);
		const m = r.manifest;
		const snapshot = this.store.snapshot(ctx.tenantId, m.memorySnapshot);
		return {
			...(r.canExpand === undefined ? {} : { canExpand: r.canExpand }),
			...(r.sources === undefined ? {} : { sources: r.sources }),
			...(r.conflicts === undefined ? {} : { conflicts: r.conflicts }),
			...(r.asks === undefined ? {} : { asks: r.asks }),
			...(r.orgKept ? {} : { legacyOrg: true }),
			...(r.expandWith === undefined ? {} : { expandWith: r.expandWith }),
			tenantId: ctx.tenantId, manifestId: m.id, task: r.task, run: { runId: m.runId, ...(r.model === undefined ? {} : { model: r.model }) },
			entries: (r.scoped ? scopedTo(snapshot, r.task.id, m.runId) : snapshot).map((e) => ({ ...e, stats: { loaded: penalized.has(e.id) ? Number.MAX_SAFE_INTEGER : 0, cited: 0, removed: 0 } })),
			removed: r.removed, policy, now: m.compiledAt, snapshot: m.memorySnapshot, vectorizer: this.#vectorizer,
		};
	}

	replay(ctx: Ctx, manifestId: string, policy?: RoutingPolicy): ReplayResult {
		const r = this.#record(ctx, manifestId);
		const { manifest } = compileContext(this.#replayInput(ctx, r, policy ?? r.policy));
		const original = r.manifest.items.filter((i) => !i.addedMidRun);
		const key = (i: ManifestItem): string => `${i.memoryId}@${i.version}/${i.form}/${i.cite}`;
		const before = new Set(original.map((i) => i.memoryId));
		const after = new Set(manifest.items.map((i) => i.memoryId));
		return {
			identical: manifest.inputHash === r.manifest.inputHash && hashOf(original.map(key)) === hashOf(manifest.items.map(key)),
			manifest: this.#redact(ctx, r, manifest),
			diff: { added: [...after].filter((id) => !before.has(id)), removed: [...before].filter((id) => !after.has(id)) },
		};
	}

	/** 用历史清单当时的全部输入重编译两遍：第二遍换策略，或多放、拿掉几条。给离线评测用，只返回编号与数量 */
	simulate(ctx: Ctx, manifestId: string, change: { baseline?: RoutingPolicy; policy?: RoutingPolicy; extra?: MemoryEntry[]; without?: string[] }): Simulation {
		const r = this.#record(ctx, manifestId);
		const input = this.#replayInput(ctx, r, r.policy);
		const run = (next: CompileInput) => compileContext(next).manifest;
		const base = change.baseline ?? r.policy;
		const before = run({ ...input, policy: base });
		const entries = change.without ? input.entries.filter((e) => !change.without!.includes(e.id)) : input.entries;
		const after = run({ ...input, policy: change.policy ?? base, entries: [...entries, ...(change.extra ?? [])] });
		// 只比装了全文的：目录行几乎人人有份，算进来就看不出两套参数的差别
		const slim = (m: ContextManifest): SimulatedItem[] => m.items.filter((i) => i.form === "full" || i.form === "summary_with_pointer").map((i) => ({ memoryId: i.memoryId, tokens: i.tokens }));
		return {
			manifestId, before: slim(before), after: slim(after), tokensBefore: before.tokensUsed, tokensAfter: after.tokensUsed,
			cited: r.manifest.items.filter((i) => i.usage?.cited).map((i) => i.memoryId),
		};
	}

	/** 「为什么（没）带上」。看不见与不存在给出完全相同的回答 */
	explain(ctx: Ctx, manifestId: string, memoryId: string): Explanation {
		const r = this.#record(ctx, manifestId);
		const current = this.store.get(ctx, memoryId);
		if (!current || !this.#canView(this.#viewer(ctx, r), current)) return { included: false, cause: "permission", detail: HIDDEN_DETAIL };
		const midRun = r.manifest.items.find((i) => i.memoryId === memoryId && i.addedMidRun);
		if (midRun) return { included: true, detail: midRun.reason };
		const d = routeEntries(this.#replayInput(ctx, r, r.policy)).decisions.get(memoryId);
		if (!d && r.scoped && scopedTo([current], r.task.id, r.manifest.runId).length === 0) return { included: false, cause: "permission", detail: HIDDEN_DETAIL };
		if (!d) return { included: false, detail: "编译时该记忆尚不存在" };
		return d.included ? { included: true, detail: d.item.reason } : { included: false, cause: d.cause, detail: d.detail };
	}

	/** 该清理的项目记忆：总被剔除、来源文件改过、装了很多次没有用过的迹象、长期没人用 */
	reviewQueue(ctx: Ctx, project: string): ReviewQueueItem[] {
		if (ctx.actor.kind !== "system" && !(ctx.actor.kind === "human" && this.authority.isProjectOwner(ctx.tenantId, project, ctx.actor.id))) {
			throw new TnaError("forbidden", "只有项目负责人可以查看清理队列");
		}
		const now = this.#db.clock.now();
		const layers: [MemoryLayer, string][] = [["project", `project:${project}`], ["procedural", `procedural:${project}`]];
		return layers.flatMap(([layer, namespace]) => this.list(ctx, { layer, namespace, status: "active" })).flatMap((entry): ReviewQueueItem[] => {
			if (now - (this.store.keptAt(ctx.tenantId, entry.id) ?? -Infinity) < UNUSED_AFTER_MS) return [];
			if (entry.stats.removed >= OFTEN_REMOVED) return [{ entry, reason: "often_removed" }];
			if (this.store.isOutdated(ctx.tenantId, entry.id)) return [{ entry, reason: "source_changed" }];
			const { loaded, cited, opened = 0 } = entry.stats;
			if (loaded >= IDLE_MIN_LOADS && cited + opened === 0) return [{ entry, reason: "no_sign_of_use" }];
			if (now - (entry.stats.lastUsedAt ?? entry.confirmedAt ?? entry.createdAt) > UNUSED_AFTER_MS) return [{ entry, reason: "long_unused" }];
			return [];
		});
	}

	/** 没问过这个人就换掉了、还能撤回的，最近的 limit 条，旧的在前 */
	recentlyReplaced(ctx: Ctx, limit: number): { notice: string; at: number; pair: SupersessionView }[] {
		return this.store.replacedNotices(ctx.tenantId, ctx.actor.id, limit).flatMap((n) => {
			const s = this.store.supersessions.get(ctx.tenantId, n.supersession);
			const pair = s && this.#supersessionView(ctx, s);
			return pair?.undoable ? [{ notice: n.id, at: n.at, pair }] : [];
		}).reverse();
	}

	notices(ctx: Ctx): MemoryNotice[] {
		return this.store.notices(ctx.tenantId, ctx.actor.id).flatMap((n) => {
			if (n.kind === "review_proposed") {
				const proposals = this.list(ctx, { status: "proposed" }).filter((e) => e.source.ref.startsWith(`review:${n.otherId}#`)).map((e) => e.id);
				return proposals.length ? { ...n, proposals } : [];
			}
			if (n.kind !== "possible_conflict" && n.kind !== "auto_superseded") return n;
			const s = this.store.supersessions.of(ctx.tenantId, n.memoryId, n.otherId);
			const view = s && this.#supersessionView(ctx, s);
			// 有了结论、有一条已经不作数的，不必再提
			return view && (n.kind === "possible_conflict" ? view.status === "proposed" : view.undoable) ? { ...n, supersession: view.id } : [];
		});
	}
}
