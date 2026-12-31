/**
 * 系统外注意力（技术方案 §8.1）：会议、线下沟通、盯守花的时间界面记不到，由人登记，计入 VOAH 的分母。
 * 只登记与作废，不修改也不删除：分母是谁填的、后来撤了什么，都要查得到。
 */
import { randomUUID } from "node:crypto";
import { type TnaDb, TnaError } from "../db.ts";
import type { Ctx } from "../types.ts";
import type { AdminAudit } from "./audit.ts";

const DAY = 86_400_000;
/** 按时段登记的，一段就是两周 */
export const PERIOD_DAYS = 14;
export const OUTSIDE_SOURCES = ["calendar", "self"] as const;
/** 不到 6 分钟的不值得登记；0 小时等于没登记 */
export const MIN_OUTSIDE_HOURS = 0.1;
/** 一个角色两周里花不到这么多小时；多半是单位填错了 */
export const MAX_OUTSIDE_HOURS = 2_000;

export interface OutsideTime {
	id: string;
	project: string;
	/** 按需求登记的有它，按时段登记的有 from / to */
	taskId?: string;
	from?: number;
	to?: number;
	role: string;
	hours: number;
	source: (typeof OUTSIDE_SOURCES)[number];
	note: string;
	by: string;
	at: number;
	voidedBy?: string;
	voidedAt?: number;
}
interface Row {
	id: string; project: string; task_id: string | null; from_at: number | null; to_at: number | null; role: string; hours: number; source: OutsideTime["source"];
	note: string; actor: string; at: number; voided_by: string | null; voided_at: number | null;
}
const view = (r: Row): OutsideTime => ({
	id: r.id, project: r.project, ...(r.task_id === null ? {} : { taskId: r.task_id }), ...(r.from_at === null ? {} : { from: r.from_at, to: r.to_at! }),
	role: r.role, hours: r.hours, source: r.source, note: r.note, by: r.actor, at: r.at, ...(r.voided_at === null ? {} : { voidedBy: r.voided_by!, voidedAt: r.voided_at }),
});

/** 只写日期的按 UTC 零点 */
function dayOf(text: string): number {
	const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(text) : Number.NaN;
	if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== text) throw new TnaError("invalid_input", "时段的第一天要写成 2026-01-05 这样");
	return at;
}

/** 落在统计时段里的小时数：按时段登记的按重叠的比例折算，按需求登记的按登记的时间归入 */
export function hoursWithin(r: OutsideTime, from: number, to: number): number | undefined {
	if (r.from === undefined || r.to === undefined) return r.at >= from && r.at <= to ? r.hours : undefined;
	const overlap = Math.min(to, r.to) - Math.max(from, r.from);
	return overlap <= 0 ? undefined : (r.hours * overlap) / (r.to - r.from);
}

/** 按时段登记的那些拼起来，有没有把这一段盖满 */
export function covers(records: readonly OutsideTime[], from: number, to: number): boolean {
	let reached = from;
	for (const r of records.filter((x) => x.from !== undefined).sort((a, b) => a.from! - b.from!)) if (r.from! <= reached) reached = Math.max(reached, r.to!);
	return to > from && reached >= to;
}

export class OutsideTimes {
	readonly #db: TnaDb;
	readonly #audit: AdminAudit;

	constructor(db: TnaDb, audit: AdminAudit) {
		this.#db = db;
		this.#audit = audit;
		db.migrate([{
			id: "enterprise-outside-time-1",
			sql: `CREATE TABLE IF NOT EXISTS tna_outside_time (tenant_id TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, task_id TEXT, from_at INTEGER, to_at INTEGER, role TEXT NOT NULL, hours REAL NOT NULL,
	source TEXT NOT NULL, note TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, voided_by TEXT, voided_at INTEGER, PRIMARY KEY (tenant_id, id)) STRICT;`,
		}]);
	}

	record(ctx: Ctx, input: { project: string; taskId?: string; from?: string; role: string; hours: number; source: OutsideTime["source"]; note?: string }): OutsideTime {
		if ((input.taskId === undefined) === (input.from === undefined)) throw new TnaError("invalid_input", "按需求登记给任务，按两周时段登记给第一天，两样选一样");
		const role = input.role.trim().toLowerCase();
		if (!/^[^\p{Cc}\p{Cf}]{1,40}$/u.test(role)) throw new TnaError("invalid_input", "角色为空、过长或含有特殊字符");
		if (!(input.hours >= MIN_OUTSIDE_HOURS && input.hours <= MAX_OUTSIDE_HOURS)) throw new TnaError("invalid_input", `小时数要在 ${MIN_OUTSIDE_HOURS} 到 ${MAX_OUTSIDE_HOURS} 之间`);
		const now = this.#db.clock.now();
		const from = input.from === undefined ? null : dayOf(input.from);
		const to = from === null ? null : from + PERIOD_DAYS * DAY;
		if (to !== null && to > now) throw new TnaError("invalid_input", "这两周还没有过完，过完再登记");
		return this.#db.tx(() => {
			const same = this.#db.get(`SELECT 1 AS x FROM tna_outside_time WHERE tenant_id=? AND project=? AND actor=? AND role=? AND voided_at IS NULL AND (task_id=? OR (from_at<? AND to_at>?))`,
				ctx.tenantId, input.project, ctx.actor.id, role, input.taskId ?? null, to, from);
			if (same) throw new TnaError("conflict", "这个角色在这段时间（或这个需求）上你已经登记过；填错了先作废那一条");
			const id = `ot_${randomUUID()}`;
			this.#db.run("INSERT INTO tna_outside_time (tenant_id, id, project, task_id, from_at, to_at, role, hours, source, note, actor, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
				ctx.tenantId, id, input.project, input.taskId ?? null, from, to, role, input.hours, input.source, input.note?.trim() ?? "", ctx.actor.id, now);
			this.#audit.record(ctx, "outside_time.recorded", id, { project: input.project, ...(input.taskId === undefined ? { from: input.from } : { taskId: input.taskId }), role, hours: input.hours, source: input.source });
			return this.get(ctx.tenantId, id)!;
		});
	}

	void(ctx: Ctx, id: string, reason: string): OutsideTime {
		return this.#db.tx(() => {
			const found = this.get(ctx.tenantId, id);
			if (!found) throw new TnaError("not_found", "没有这条登记");
			if (found.voidedAt !== undefined) throw new TnaError("conflict", "这条已经作废");
			this.#db.run("UPDATE tna_outside_time SET voided_by=?, voided_at=? WHERE tenant_id=? AND id=?", ctx.actor.id, this.#db.clock.now(), ctx.tenantId, id);
			this.#audit.record(ctx, "outside_time.voided", id, { project: found.project, hours: found.hours, reason });
			return this.get(ctx.tenantId, id)!;
		});
	}

	get(tenantId: string, id: string): OutsideTime | undefined {
		const row = this.#db.get<Row>("SELECT * FROM tna_outside_time WHERE tenant_id=? AND id=?", tenantId, id);
		return row && view(row);
	}

	list(tenantId: string, project: string): OutsideTime[] {
		return this.#db.all<Row>("SELECT * FROM tna_outside_time WHERE tenant_id=? AND project=? ORDER BY at DESC, id", tenantId, project).map(view);
	}

	all(tenantId: string): OutsideTime[] {
		return this.#db.all<Row>("SELECT * FROM tna_outside_time WHERE tenant_id=? ORDER BY at, id", tenantId).map(view);
	}
}
