/**
 * 取代关系与比对进度的存储（技术方案 §5.3.2）。只存编号和结论，不存正文；权限与取舍在 MemoryService。
 * 每条记忆进来时领一个序号，欠下的比对记成窗口（lo, hi)：和序号在这中间的条目还没比，从大到小比。
 * 后来的条目自己会来和它比，所以一对只比一次。升级时已经在用的条目各记一个从头开始的窗口（stock），排在新来的后面。
 */
import type { SQLInputValue } from "node:sqlite";
import type { MemoryEntry } from "../types.ts";
import type { TnaDb } from "../db.ts";

export type SupersessionStatus = "proposed" | "applied" | "both" | "undone";
export interface Supersession {
	id: string;
	/** 后说的，提议由它取代 loser；人选了留先有的那条时对调 */
	winner: string;
	loser: string;
	/** 依据，一句话 */
	why: string;
	/** 哪一步检出的 */
	step: "rule" | "model";
	status: SupersessionStatus;
	/** 没经人确认、自动生效的 */
	auto: boolean;
	at: number;
	/** 最后一次下结论的人；自动生效的写 orchestrator */
	by?: string;
	decidedAt?: number;
}
export interface SupersessionLog { action: SupersessionStatus; actor: string; at: number }

interface Row { id: string; winner: string; loser: string; why: string; step: Supersession["step"]; status: SupersessionStatus; auto: number; at: number; decided_by: string | null; decided_at: number | null; loser_was: MemoryEntry["status"] | null }
export interface Window {
	memoryId: string;
	lo: number;
	hi: number;
	tries: number;
	/** 字面那一遍比到这里了：它和它往后的都比过 */
	ruledTo: number;
	/** 升级时补的 */
	stock: boolean;
	/** 撤回、恢复之后重新比的：人动过的，查出来只提议 */
	asks: boolean;
	/** 只和等确认的提议比：它自己等确认的时候没和它们比过 */
	proposals: boolean;
}
export type Statuses = readonly MemoryEntry["status"][];
/** 生效的和等确认的提议也比；两条都没确认的不比 */
export const comparedWith = (e: Pick<MemoryEntry, "status">, proposals = false): Statuses =>
	(e.status !== "active" ? (proposals ? [] : ["active"]) : proposals ? ["proposed"] : ["active", "proposed"]);
interface WindowRow { memory_id: string; lo: number; hi: number; tries: number; ruled: number; ruled_to: number | null; stock: number; asks: number; proposals: number }
const toWindow = (r: WindowRow): Window => ({ memoryId: r.memory_id, lo: r.lo, hi: r.hi, tries: r.tries, ruledTo: r.ruled === 1 ? r.lo + 1 : r.ruled_to ?? r.hi, stock: r.stock === 1, asks: r.asks === 1, proposals: r.proposals === 1 });

const SCHEMA = `
CREATE TABLE memory_order (tenant_id TEXT NOT NULL, memory_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (tenant_id, memory_id)) STRICT;
CREATE UNIQUE INDEX memory_order_seq ON memory_order (tenant_id, seq);
CREATE TABLE memory_compare (tenant_id TEXT NOT NULL, memory_id TEXT NOT NULL, lo INTEGER NOT NULL, hi INTEGER NOT NULL, ruled INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, ruled_to INTEGER, stock INTEGER NOT NULL DEFAULT 0, asks INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, memory_id, lo)) STRICT;
CREATE INDEX memory_compare_next ON memory_compare (tenant_id, ruled, stock);
CREATE TABLE memory_supersessions (tenant_id TEXT NOT NULL, id TEXT NOT NULL, pair TEXT NOT NULL, winner TEXT NOT NULL, loser TEXT NOT NULL, why TEXT NOT NULL, step TEXT NOT NULL, status TEXT NOT NULL, auto INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, decided_by TEXT, decided_at INTEGER, loser_was TEXT, pins TEXT, PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, pair)) STRICT;
CREATE INDEX memory_supersessions_winner ON memory_supersessions (tenant_id, winner);
CREATE INDEX memory_supersessions_loser ON memory_supersessions (tenant_id, loser);
CREATE INDEX memory_supersessions_status ON memory_supersessions (tenant_id, status, at);
CREATE TABLE memory_supersession_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, supersession_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX memory_notices_for ON memory_notices (tenant_id, recipient, kind, at);
CREATE INDEX memory_supersession_log_of ON memory_supersession_log (tenant_id, supersession_id, seq);
INSERT INTO memory_order (tenant_id, memory_id, seq) SELECT tenant_id, id, ROW_NUMBER() OVER (PARTITION BY tenant_id ORDER BY first) FROM
	(SELECT c.tenant_id, c.id, (SELECT MIN(gseq) FROM memory_versions v WHERE v.tenant_id=c.tenant_id AND v.id=c.id) AS first FROM memory_current c WHERE c.status='active' AND c.layer NOT IN ('task','working'));
INSERT INTO memory_compare (tenant_id, memory_id, lo, hi, stock) SELECT tenant_id, memory_id, 0, seq, 1 FROM memory_order WHERE seq>1 ORDER BY tenant_id, seq DESC;
INSERT OR IGNORE INTO memory_supersessions (tenant_id, id, pair, winner, loser, why, step, status, at) SELECT tenant_id, 'sup_' || id, MIN(memory_id, other_id) || '|' || MAX(memory_id, other_id), memory_id, other_id, '说法相反', 'rule', 'proposed', at
	FROM memory_notices n WHERE kind='possible_conflict' AND id NOT IN (SELECT notice_id FROM memory_notices_done d WHERE d.tenant_id=n.tenant_id);
INSERT OR IGNORE INTO memory_supersessions (tenant_id, id, pair, winner, loser, why, step, status, at, decided_by, decided_at) SELECT n.tenant_id, 'sup_' || n.id, MIN(n.memory_id, n.other_id) || '|' || MAX(n.memory_id, n.other_id), n.memory_id, n.other_id, '说法相反', 'rule', 'both', n.at, n.recipient, d.at
	FROM memory_notices n JOIN memory_notices_done d ON d.tenant_id=n.tenant_id AND d.notice_id=n.id
	JOIN memory_current a ON a.tenant_id=n.tenant_id AND a.id=n.memory_id AND a.status='active' JOIN memory_current b ON b.tenant_id=n.tenant_id AND b.id=n.other_id AND b.status='active'
	WHERE n.kind='possible_conflict' ORDER BY d.at;
INSERT INTO memory_supersession_log (tenant_id, supersession_id, action, actor, at) SELECT tenant_id, id, 'proposed', step, at FROM memory_supersessions ORDER BY at, id;
INSERT INTO memory_supersession_log (tenant_id, supersession_id, action, actor, at) SELECT tenant_id, id, status, decided_by, decided_at FROM memory_supersessions WHERE status='both' ORDER BY decided_at, id;
`;
export const SUPERSESSION_MIGRATION = { id: "memory-6", sql: SCHEMA };
/** 只管得了低的那条的人说「两条都对」：只对他自己不再提醒 */
export const QUIET_MIGRATION = { id: "memory-8", sql: "CREATE TABLE memory_supersession_quiet (tenant_id TEXT NOT NULL, supersession_id TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, supersession_id, actor)) STRICT;" };
/** 升级前就在等确认的提议没领过号：补上，各记一个从头开始的窗口。文档切出来的等确认时再比 */
export const PROPOSALS_MIGRATION = { id: "memory-9", sql: `
ALTER TABLE memory_compare ADD COLUMN proposals INTEGER NOT NULL DEFAULT 0;
CREATE TEMP TABLE memory_unordered AS SELECT c.tenant_id, c.id, COALESCE((SELECT MAX(seq) FROM memory_order o WHERE o.tenant_id=c.tenant_id), 0) + ROW_NUMBER() OVER (PARTITION BY c.tenant_id ORDER BY c.rowid) AS seq
	FROM memory_current c WHERE c.status='proposed' AND c.layer NOT IN ('task','working') AND json_extract(c.entry, '$.source.kind')<>'document' AND NOT EXISTS (SELECT 1 FROM memory_order o WHERE o.tenant_id=c.tenant_id AND o.memory_id=c.id);
INSERT INTO memory_order (tenant_id, memory_id, seq) SELECT tenant_id, id, seq FROM memory_unordered;
INSERT INTO memory_compare (tenant_id, memory_id, lo, hi, stock) SELECT tenant_id, id, 0, seq, 1 FROM memory_unordered WHERE seq>1;
DROP TABLE memory_unordered;
` };

const pairOf = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
const toPublic = (r: Row): Supersession => ({
	id: r.id, winner: r.winner, loser: r.loser, why: r.why, step: r.step, status: r.status, auto: r.auto === 1, at: r.at,
	...(r.decided_by === null ? {} : { by: r.decided_by }), ...(r.decided_at === null ? {} : { decidedAt: r.decided_at }),
});

export class SupersessionStore {
	readonly #db: TnaDb;

	constructor(db: TnaDb) {
		this.#db = db;
	}

	// ───────────── 取代关系 ─────────────

	#rows(tenantId: string, where: string, ...params: SQLInputValue[]): Supersession[] {
		return this.#db.all<Row & Record<string, unknown>>(`SELECT * FROM memory_supersessions WHERE tenant_id=? AND ${where}`, tenantId, ...params).map(toPublic);
	}
	get(tenantId: string, id: string): Supersession | undefined {
		return this.#rows(tenantId, "id=?", id)[0];
	}
	of(tenantId: string, a: string, b: string): Supersession | undefined {
		return this.#rows(tenantId, "pair=?", pairOf(a, b))[0];
	}
	/** 新的在前；before = 上一页最后那条；namespaces = 只要这些范围的 */
	list(tenantId: string, status?: SupersessionStatus, limit = -1, before?: Supersession, namespaces?: readonly string[]): Supersession[] {
		const where = [...(status === undefined ? [] : ["status=?"]), ...(before ? ["(at, id) < (?, ?)"] : []),
			...(namespaces ? ["(SELECT namespace FROM memory_current c WHERE c.tenant_id=memory_supersessions.tenant_id AND c.id=winner) IN (SELECT value FROM json_each(?))"] : [])];
		return this.#rows(tenantId, `${["1=1", ...where].join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`, ...(status === undefined ? [] : [status]), ...(before ? [before.at, before.id] : []), ...(namespaces ? [JSON.stringify(namespaces)] : []), limit);
	}
	/** 有没结论的提议的范围 */
	openScopes(tenantId: string): { namespace: string; layer: MemoryEntry["layer"] }[] {
		return this.#db.all<{ namespace: string; layer: MemoryEntry["layer"] }>("SELECT DISTINCT c.namespace, c.layer FROM memory_supersessions s JOIN memory_current c ON c.tenant_id=s.tenant_id AND c.id IN (s.winner, s.loser) WHERE s.tenant_id=? AND s.status='proposed' ORDER BY c.namespace", tenantId).map((r) => ({ ...r }));
	}
	/** 一个范围里没结论、两条都还作数的 */
	openIn(tenantId: string, namespace: string, limit: number, skip = 0): Supersession[] {
		return this.#db.all<Row & Record<string, unknown>>(`SELECT s.* FROM memory_supersessions s JOIN memory_current w ON w.tenant_id=s.tenant_id AND w.id=s.winner JOIN memory_current l ON l.tenant_id=s.tenant_id AND l.id=s.loser
			WHERE s.tenant_id=? AND s.status='proposed' AND (w.namespace=? OR l.namespace=?) AND w.status IN ('active','proposed') AND l.status IN ('active','proposed') ORDER BY s.at DESC, s.id DESC LIMIT ? OFFSET ?`, tenantId, namespace, namespace, limit, skip).map(toPublic);
	}
	/** 它靠取代别人上位的那些 */
	wonBy(tenantId: string, winner: string): Supersession[] {
		return this.#rows(tenantId, "winner=? AND status='applied' ORDER BY at, id", winner);
	}
	/** 这些条目之间还没有结论的 */
	openAmong(tenantId: string, ids: readonly string[]): Supersession[] {
		const set = JSON.stringify(ids);
		return this.#rows(tenantId, "status='proposed' AND winner IN (SELECT value FROM json_each(?)) AND loser IN (SELECT value FROM json_each(?)) ORDER BY winner, loser", set, set);
	}
	log(tenantId: string, id: string): SupersessionLog[] {
		return this.#db.all<{ action: SupersessionStatus; actor: string; at: number }>("SELECT action, actor, at FROM memory_supersession_log WHERE tenant_id=? AND supersession_id=? ORDER BY seq", tenantId, id).map((r) => ({ ...r }));
	}

	#record(tenantId: string, id: string, action: SupersessionStatus, actor: string): void {
		this.#db.run("INSERT INTO memory_supersession_log (tenant_id, supersession_id, action, actor, at) VALUES (?,?,?,?,?)", tenantId, id, action, actor, this.#db.clock.now());
	}
	/** 同一对已经有了就返回 undefined */
	propose(tenantId: string, s: Pick<Supersession, "winner" | "loser" | "why" | "step">): Supersession | undefined {
		const id = this.#db.newId("sup");
		const { changes } = this.#db.run("INSERT OR IGNORE INTO memory_supersessions (tenant_id, id, pair, winner, loser, why, step, status, at) VALUES (?,?,?,?,?,?,?,'proposed',?)",
			tenantId, id, pairOf(s.winner, s.loser), s.winner, s.loser, s.why, s.step, this.#db.clock.now());
		if (changes === 0) return undefined;
		this.#record(tenantId, id, "proposed", s.step);
		return this.get(tenantId, id)!;
	}
	settle(tenantId: string, id: string, to: { status: SupersessionStatus; by: string; auto?: boolean; winner?: string; loser?: string; loserWas?: MemoryEntry["status"]; pins?: string[] }): void {
		this.#db.run("UPDATE memory_supersessions SET status=?, decided_by=?, decided_at=?, auto=?, winner=COALESCE(?, winner), loser=COALESCE(?, loser), loser_was=COALESCE(?, loser_was), pins=COALESCE(?, pins) WHERE tenant_id=? AND id=?",
			to.status, to.by, this.#db.clock.now(), to.auto ? 1 : 0, to.winner ?? null, to.loser ?? null, to.loserWas ?? null, to.pins ? JSON.stringify(to.pins) : null, tenantId, id);
		this.#record(tenantId, id, to.status, to.auto ? "orchestrator" : to.by);
	}
	/** 取代它的那条要删了，这一段取代改记在 winner 名下。winner 和它之间须还没有记录 */
	inherit(tenantId: string, s: Supersession, winner: string, auto: boolean, pins: readonly string[]): void {
		this.#db.run("UPDATE memory_supersessions SET winner=?, pair=?, auto=?, pins=? WHERE tenant_id=? AND id=?", winner, pairOf(winner, s.loser), auto ? 1 : 0, JSON.stringify(pins), tenantId, s.id);
	}
	quiet(tenantId: string, id: string, actor: string): void {
		this.#db.run("INSERT OR IGNORE INTO memory_supersession_quiet (tenant_id, supersession_id, actor, at) VALUES (?,?,?,?)", tenantId, id, actor, this.#db.clock.now());
	}
	isQuiet(tenantId: string, id: string, actor: string): boolean {
		return this.#db.get("SELECT 1 AS ok FROM memory_supersession_quiet WHERE tenant_id=? AND supersession_id=? AND actor=?", tenantId, id, actor) !== undefined;
	}
	loserWas(tenantId: string, id: string): MemoryEntry["status"] {
		return this.#db.get<{ s: MemoryEntry["status"] | null }>("SELECT loser_was AS s FROM memory_supersessions WHERE tenant_id=? AND id=?", tenantId, id)?.s ?? "active";
	}
	/** 取代时新条目从旧条目那里接过去的置顶 */
	pinsTaken(tenantId: string, id: string): string[] {
		return JSON.parse(this.#db.get<{ pins: string | null }>("SELECT pins FROM memory_supersessions WHERE tenant_id=? AND id=?", tenantId, id)?.pins ?? "[]") as string[];
	}

	// ───────────── 比对进度 ─────────────

	/** 领一个新序号，并记下欠着的比对：上一次领号之后进来的都还没和它比（第一次就是全部）。active：更早的提议也要比 */
	enroll(tenantId: string, memoryId: string, asks = false, active = false): void {
		const last = this.#db.get<{ seq: number }>("SELECT seq FROM memory_order WHERE tenant_id=? AND memory_id=?", tenantId, memoryId)?.seq ?? 0;
		const seq = (this.#db.get<{ n: number | null }>("SELECT MAX(seq) AS n FROM memory_order WHERE tenant_id=?", tenantId)?.n ?? 0) + 1;
		this.#db.run("INSERT INTO memory_order (tenant_id, memory_id, seq) VALUES (?,?,?) ON CONFLICT (tenant_id, memory_id) DO UPDATE SET seq=excluded.seq", tenantId, memoryId, seq);
		this.#db.run("INSERT INTO memory_compare (tenant_id, memory_id, lo, hi, asks) VALUES (?,?,?,?,?)", tenantId, memoryId, last, seq, asks ? 1 : 0);
		// 等确认时欠的那一段还没比完：它从头再比，那时已经连提议一起比了
		if (active && last > 1) this.#db.run("INSERT INTO memory_compare (tenant_id, memory_id, lo, hi, asks, proposals) VALUES (?,?,0,?,?,1) ON CONFLICT (tenant_id, memory_id, lo) DO UPDATE SET hi=excluded.hi, ruled=0, ruled_to=NULL, tries=0, next_at=0", tenantId, memoryId, last, asks ? 1 : 0);
	}
	/** 字面还没比的窗口；ruled = 字面比完、等模型的 */
	window(tenantId: string, ruled: boolean, now: number): Window | undefined {
		const r = this.#db.get<WindowRow & Record<string, unknown>>("SELECT * FROM memory_compare WHERE tenant_id=? AND ruled=? AND next_at<=? ORDER BY stock, rowid LIMIT 1", tenantId, ruled ? 1 : 0, now);
		return r && toWindow(r);
	}
	windows(tenantId: string): Window[] {
		return this.#db.all<WindowRow & Record<string, unknown>>("SELECT * FROM memory_compare WHERE tenant_id=? ORDER BY rowid", tenantId).map(toWindow);
	}
	/** 序号在 lo 和 hi 之间、这些范围里的条目，最近进来的在前 */
	within(tenantId: string, w: Pick<Window, "memoryId" | "lo" | "hi">, namespaces: readonly string[], statuses: Statuses, limit = -1): { seq: number; entry: MemoryEntry }[] {
		return this.#db.all<{ seq: number; entry: string }>(`SELECT o.seq, c.entry FROM memory_order o JOIN memory_current c ON c.tenant_id=o.tenant_id AND c.id=o.memory_id
			WHERE o.tenant_id=? AND o.seq>? AND o.seq<? AND o.memory_id<>? AND c.namespace IN (SELECT value FROM json_each(?)) AND c.status IN (SELECT value FROM json_each(?)) ORDER BY o.seq DESC LIMIT ?`,
		tenantId, w.lo, w.hi, w.memoryId, JSON.stringify(namespaces), JSON.stringify(statuses), limit).map((r) => ({ seq: r.seq, entry: JSON.parse(r.entry) as MemoryEntry }));
	}
	/** 这些范围里条目的序号 */
	seqs(tenantId: string, namespaces: readonly string[], statuses: Statuses): { id: string; seq: number }[] {
		return this.#db.all<{ id: string; seq: number }>("SELECT c.id, o.seq FROM memory_current c JOIN memory_order o ON o.tenant_id=c.tenant_id AND o.memory_id=c.id WHERE c.tenant_id=? AND c.namespace IN (SELECT value FROM json_each(?)) AND c.status IN (SELECT value FROM json_each(?)) ORDER BY o.seq", tenantId, JSON.stringify(namespaces), JSON.stringify(statuses)).map((r) => ({ ...r }));
	}
	/** 这一条和谁已经有结论或提议 */
	paired(tenantId: string, id: string): Set<string> {
		return new Set(this.#rows(tenantId, "(winner=? OR loser=?)", id, id).map((s) => (s.winner === id ? s.loser : s.winner)));
	}
	/** 字面比完了，等模型的。later = 眼下没有模型：留着，以后配上了按存量补 */
	ruled(tenantId: string, w: Window, later: boolean): void {
		this.#db.run("UPDATE memory_compare SET ruled=1, stock=MAX(stock, ?) WHERE tenant_id=? AND memory_id=? AND lo=?", later ? 1 : 0, tenantId, w.memoryId, w.lo);
	}
	/** 字面比到 seq 了，还没比完 */
	ruling(tenantId: string, w: Window, seq: number): void {
		this.#db.run("UPDATE memory_compare SET ruled_to=? WHERE tenant_id=? AND memory_id=? AND lo=?", seq, tenantId, w.memoryId, w.lo);
	}
	/** 比到 hi 为止（不含）的都比过了 */
	advance(tenantId: string, w: Window, hi: number): void {
		this.#db.run("UPDATE memory_compare SET hi=?, tries=0, next_at=0 WHERE tenant_id=? AND memory_id=? AND lo=?", hi, tenantId, w.memoryId, w.lo);
	}
	postpone(tenantId: string, w: Window, nextAt: number): void {
		this.#db.run("UPDATE memory_compare SET tries=tries+1, next_at=? WHERE tenant_id=? AND memory_id=? AND lo=?", nextAt, tenantId, w.memoryId, w.lo);
	}
	done(tenantId: string, w: Window): void {
		this.#db.run("DELETE FROM memory_compare WHERE tenant_id=? AND memory_id=? AND lo=?", tenantId, w.memoryId, w.lo);
	}
}
