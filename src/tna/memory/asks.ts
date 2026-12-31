/**
 * 不能拍板的人对一条记忆提的意见（技术方案 §5.3）：说它过期了，或者要给某类任务置顶。
 * 负责人答复之前只在提的人自己委派的任务里生效。只存编号，不存正文
 */
import type { TnaDb } from "../db.ts";
import type { CompileAsk } from "./compiler.ts";

export interface MemoryAsk {
	id: string;
	memoryId: string;
	kind: "stale" | "pin";
	/** 给哪一类任务置顶 */
	taskType?: string;
	/** 说它过期时指的替代条目 */
	replacementId?: string;
	by: string;
	at: number;
	status: "open" | "accepted" | "declined" | "withdrawn";
}
interface Row { id: string; memory_id: string; kind: MemoryAsk["kind"]; task_type: string; replacement: string | null; actor: string; at: number; status: MemoryAsk["status"] }

export const ASKS_MIGRATION = {
	id: "memory-7",
	sql: `
CREATE TABLE memory_asks (tenant_id TEXT NOT NULL, id TEXT NOT NULL, memory_id TEXT NOT NULL, kind TEXT NOT NULL, task_type TEXT NOT NULL, replacement TEXT, actor TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open', decided_by TEXT, decided_at INTEGER, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE UNIQUE INDEX memory_asks_open ON memory_asks (tenant_id, actor, memory_id, kind, task_type) WHERE status='open';
CREATE INDEX memory_asks_memory ON memory_asks (tenant_id, memory_id);`,
};

const toAsk = (r: Row): MemoryAsk => ({
	id: r.id, memoryId: r.memory_id, kind: r.kind, by: r.actor, at: r.at, status: r.status,
	...(r.task_type ? { taskType: r.task_type } : {}), ...(r.replacement === null ? {} : { replacementId: r.replacement }),
});

export class AskStore {
	readonly #db: TnaDb;

	constructor(db: TnaDb) {
		this.#db = db;
	}

	#rows(tenantId: string, where: string, ...params: string[]): MemoryAsk[] {
		return this.#db.all<Row & Record<string, unknown>>(`SELECT * FROM memory_asks WHERE tenant_id=? AND ${where} ORDER BY at, id`, tenantId, ...params).map(toAsk);
	}
	get(tenantId: string, id: string): MemoryAsk | undefined {
		return this.#rows(tenantId, "id=?", id)[0];
	}
	open(tenantId: string): MemoryAsk[] {
		return this.#rows(tenantId, "status='open'");
	}
	/** 编译要的：这个人自己提的、还没答复的 */
	by(tenantId: string, actor: string): CompileAsk[] {
		return this.#rows(tenantId, "status='open' AND actor=?", actor).map(({ memoryId, kind, taskType }) => ({ memoryId, kind, ...(taskType === undefined ? {} : { taskType }) }));
	}
	/** 他最近一次说这条过期时要换成哪一条 */
	replacementOf(tenantId: string, actor: string, memoryId: string): string | undefined {
		return this.#db.get<{ replacement: string | null }>("SELECT replacement FROM memory_asks WHERE tenant_id=? AND actor=? AND memory_id=? AND kind='stale' ORDER BY at DESC, rowid DESC LIMIT 1", tenantId, actor, memoryId)?.replacement ?? undefined;
	}
	/** 同一个人对同一条提过同样的，返回原来那条 */
	add(tenantId: string, a: Pick<MemoryAsk, "memoryId" | "kind" | "taskType" | "replacementId" | "by">): { ask: MemoryAsk; fresh: boolean } {
		const id = this.#db.newId("ask");
		const { changes } = this.#db.run("INSERT OR IGNORE INTO memory_asks (tenant_id, id, memory_id, kind, task_type, replacement, actor, at) VALUES (?,?,?,?,?,?,?,?)",
			tenantId, id, a.memoryId, a.kind, a.taskType ?? "", a.replacementId ?? null, a.by, this.#db.clock.now());
		const ask = this.#rows(tenantId, "status='open' AND actor=? AND memory_id=? AND kind=? AND task_type=?", a.by, a.memoryId, a.kind, a.taskType ?? "")[0]!;
		return { ask, fresh: changes > 0 };
	}
	close(tenantId: string, id: string, status: Exclude<MemoryAsk["status"], "open">, by: string): void {
		this.#db.run("UPDATE memory_asks SET status=?, decided_by=?, decided_at=? WHERE tenant_id=? AND id=? AND status='open'", status, by, this.#db.clock.now(), tenantId, id);
	}
	/** 这一条被彻底删掉了 */
	forget(tenantId: string, memoryId: string): void {
		this.#db.run("DELETE FROM memory_asks WHERE tenant_id=? AND (memory_id=? OR replacement=?)", tenantId, memoryId, memoryId);
	}
}
