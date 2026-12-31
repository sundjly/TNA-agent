/**
 * 人自己开的会话（不是 TNA 派的运行）收工时有要人看的地方：在收件箱里记一条。
 * 只是告知：代码在那台机器上，这里看不到也不验证，所以它不是任务，没有契约、证据和验收。
 * 要人看的，同一个会话在同一段历史里只占一条（start）；确实改干净了才自己消失，说不准的都留着等人看。
 * 没有测试看着的只是通知，一个会话只留最新一条，免得把要人看的挤掉。人看过了的同一批，那个会话接着干活也不再提。
 */
import { TnaError } from "../db.ts";
import type { Identity } from "../evidence/local.ts";
import type { InboxDraft } from "../review/inbox.ts";
import type { Ctx } from "../types.ts";
import type { Core } from "./context.ts";
import { locateSession } from "./session-memory.ts";

export const SESSION_NOTE_MIGRATIONS = [{
	id: "orch-session-notes-1",
	sql: `CREATE TABLE tna_orch_session_notes (tenant_id TEXT NOT NULL, id TEXT NOT NULL, actor TEXT NOT NULL, project TEXT NOT NULL, repo TEXT NOT NULL, session TEXT NOT NULL,
	outcome TEXT NOT NULL, summary TEXT NOT NULL, branch TEXT, machine TEXT, at INTEGER NOT NULL, closed_at INTEGER, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE UNIQUE INDEX tna_orch_session_notes_open ON tna_orch_session_notes (tenant_id, actor, repo, session) WHERE closed_at IS NULL;`,
}, {
	id: "orch-session-notes-2",
	sql: "ALTER TABLE tna_orch_session_notes ADD COLUMN mark TEXT;",
}, {
	id: "orch-session-notes-3",
	sql: `ALTER TABLE tna_orch_session_notes ADD COLUMN start TEXT NOT NULL DEFAULT '';
DROP INDEX tna_orch_session_notes_open;
CREATE UNIQUE INDEX tna_orch_session_notes_open ON tna_orch_session_notes (tenant_id, actor, repo, session, start) WHERE closed_at IS NULL;`,
}];

/** needs_you：改了测试的期望，退回一轮还在；unwatched：有改动没有测试看着；clean：查过了没有问题 */
export const SESSION_OUTCOMES = ["needs_you", "unwatched", "clean"] as const;
export type SessionOutcome = typeof SESSION_OUTCOMES[number];

export interface SessionReport extends Identity {
	session: string;
	outcome: SessionOutcome;
	/** 一行结论，收工钩子当时对人说的那句 */
	summary?: string;
	/** 那台机器给的编号：从哪个提交、哪段历史里比出来的。说「干净」只算这一个的 */
	start?: string;
	/** 要看的是哪几处的指纹。没给就分不清是不是看过的那一批，宁可再提一次 */
	mark?: string;
	branch?: string;
	/** 哪台机器 */
	machine?: string;
}

interface Row { id: string; project: string; repo: string; outcome: SessionOutcome; summary: string; branch: string | null; machine: string | null; at: number; mark?: string | null }

/** 放了两周还没看的不再占着收件箱 */
const KEEP_MS = 14 * 86_400_000;
const line = (text: string | undefined, max: number): string => (text ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, max);

/** 返回 item = 收件箱里新冒出来或变了的那一条；没有 = 不属于哪个项目、没变化，或只是把旧的消掉了（changed） */
export function reportSession(core: Core, ctx: Ctx, input: SessionReport): { id?: string; item?: InboxDraft; changed?: true } {
	const at = locateSession(core, ctx, input);
	if (!at || ctx.actor.kind !== "human") return {};
	const { db } = core.settings;
	const actor = ctx.actor.id;
	const now = core.now();
	const start = input.start ?? "";
	return db.tx(() => {
		const open = db.get<Row & Record<string, unknown>>("SELECT id, project, repo, outcome, summary, branch, machine, at, mark FROM tna_orch_session_notes WHERE tenant_id=? AND actor=? AND repo=? AND session=? AND start=? AND closed_at IS NULL",
			ctx.tenantId, actor, at.repo, input.session, start);
		if (input.outcome === "clean") {
			// 看过的也一起忘掉：改干净之后再犯，是新的一回
			db.run("DELETE FROM tna_orch_session_notes WHERE tenant_id=? AND actor=? AND repo=? AND session=? AND start=?", ctx.tenantId, actor, at.repo, input.session, start);
			return open ? { changed: true } : {};
		}
		const summary = line(input.summary, 300);
		const branch = line(input.branch, 120) || null;
		const machine = line(input.machine, 60) || null;
		const mark = input.mark ?? null;
		if (open) {
			const same = open.outcome === input.outcome && open.summary === summary && (open.mark ?? null) === mark;
			// 同一件事不重新排到前面，也不再提醒一次
			if (!same) db.run("UPDATE tna_orch_session_notes SET outcome=?, summary=?, branch=?, machine=?, mark=?, at=? WHERE tenant_id=? AND id=?", input.outcome, summary, branch, machine, mark, now, ctx.tenantId, open.id);
			return same ? { id: open.id } : { id: open.id, item: itemOf(core, ctx, { ...open, outcome: input.outcome, summary, branch, machine, at: now }) };
		}
		const seen = mark === null ? undefined : db.get<{ id: string }>("SELECT id FROM tna_orch_session_notes WHERE tenant_id=? AND actor=? AND repo=? AND session=? AND outcome=? AND mark=? AND closed_at IS NOT NULL",
			ctx.tenantId, actor, at.repo, input.session, input.outcome, mark);
		if (seen) return { id: seen.id };
		// 那几处一直没提交、别的提交了：还是同一批，另记一行（各自的「干净」各算各的），但不再提醒、也不多显示
		const twin = mark !== null && db.get("SELECT id FROM tna_orch_session_notes WHERE tenant_id=? AND actor=? AND repo=? AND session=? AND outcome=? AND mark=? AND closed_at IS NULL",
			ctx.tenantId, actor, at.repo, input.session, input.outcome, mark) !== undefined;
		if (input.outcome === "unwatched") db.run("DELETE FROM tna_orch_session_notes WHERE tenant_id=? AND actor=? AND repo=? AND session=? AND outcome='unwatched' AND closed_at IS NULL", ctx.tenantId, actor, at.repo, input.session);
		const id = db.newId("sn");
		db.run("INSERT INTO tna_orch_session_notes (tenant_id, id, actor, project, repo, session, outcome, summary, branch, machine, at, mark, start) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
			ctx.tenantId, id, actor, at.project, at.repo, input.session, input.outcome, summary, branch, machine, now, mark, start);
		return twin ? { id, changed: true } : { id, item: itemOf(core, ctx, { id, project: at.project, repo: at.repo, outcome: input.outcome, summary, branch, machine, at: now }) };
	});
}

/** 看过了。只有本人的，别人的和不存在的一样 */
export function dismissSession(core: Core, ctx: Ctx, id: string): void {
	// 同一批的几行一起算看过
	const done = core.settings.db.run(`UPDATE tna_orch_session_notes SET closed_at=? WHERE tenant_id=? AND actor=? AND closed_at IS NULL AND (id=? OR (mark IS NOT NULL AND (repo, session, outcome, mark) IN
	(SELECT repo, session, outcome, mark FROM tna_orch_session_notes WHERE tenant_id=? AND actor=? AND id=? AND closed_at IS NULL)))`, core.now(), ctx.tenantId, ctx.actor.id, id, ctx.tenantId, ctx.actor.id, id);
	if (done.changes === 0) throw new TnaError("not_found", "没有这条会话记录，或者已经看过了");
}

function itemOf(core: Core, ctx: Ctx, r: Row): InboxDraft {
	const needs = r.outcome === "needs_you";
	const repo = core.project(ctx.tenantId, r.project)?.repos.find((x) => x.id === r.repo)?.name ?? r.repo;
	const where = `${repo}${r.branch ? `（${r.branch}）` : ""}`;
	return {
		id: `session:${r.id}`, category: needs ? "exception" : "notice", taskId: "", title: r.summary ? `${where}：${r.summary}` : where, project: r.project, blocking: 0,
		since: r.at, digestible: true,
		ask: needs ? "你自己开的会话收工了：它改了测试的期望，要你看一眼" : "你自己开的会话收工了：有改动没有测试看着",
		session: { id: r.id, repo: r.repo, ...(r.branch ? { branch: r.branch } : {}), ...(r.machine ? { machine: r.machine } : {}) },
	};
}

export function sessionInbox(core: Core, ctx: Ctx): InboxDraft[] {
	if (ctx.actor.kind !== "human") return [];
	const visible = new Set(core.visibleProjects(ctx).map((p) => p.id));
	const batches = new Set<string>();
	return core.settings.db.all<Row & { session: string } & Record<string, unknown>>(
		"SELECT id, project, repo, session, outcome, summary, branch, machine, at, mark FROM tna_orch_session_notes WHERE tenant_id=? AND actor=? AND closed_at IS NULL AND at>? ORDER BY outcome='needs_you' DESC, at DESC LIMIT 200",
		ctx.tenantId, ctx.actor.id, core.now() - KEEP_MS).filter((r) => {
		const batch = JSON.stringify([r.repo, r.session, r.outcome, r.mark]);
		return visible.has(r.project) && (r.mark === null || (!batches.has(batch) && batches.add(batch)));
	}).map((r) => itemOf(core, ctx, r));
}
