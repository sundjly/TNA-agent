/**
 * agent 提出过的 shell 命令，以及哪些确知没有执行（技术方案 §4.3）。风险引擎只看算执行过的那些。
 * 「算执行过」只进不退，缺省就算：只有从没放行、没见过执行迹象，而且执行端明确说没放行（或审批还没人答复进程就没了），才不算。
 * 调用编号是 agent 给的，信不过：对得上编号还要对得上命令文字。同编号同命令再问一遍（codex 的提权重试）是同一次调用，换了命令就不再认。
 */
import type { TnaDb } from "../db.ts";
import { analyzeCommand } from "../review/commands.ts";
import type { RepoFiles } from "../review/scripts.ts";
import { mask } from "../trace/store.ts";
import { clip, type Core } from "./context.ts";
import { type ApprovalRequest, type RunStep, sameText, type ToolDenial } from "./ports.ts";
import { MAX_COMMANDS_PER_TASK } from "./settings.ts";
import { IRREVERSIBLE_EFFECTS, type Task } from "../types.ts";

/**
 * fate：空 = 算执行过；asking = 在等人批，还没放行；denied = 没放行。
 * call_id：NULL = 刚记下，等紧跟着的那一步来对；空字符串 = 没有能信的编号，永远算执行过。
 * touched：放行过，或见过执行的迹象，之后谁说没执行都不改。
 * asks：问了几遍还没有下文；已经有下文、又没再问过，却来一条拒绝，就是前后矛盾。
 * same：比对用的命令文字。unclear：没让之后又报了失败，分不清是没执行还是执行失败；再问一遍也抹不掉。
 * 审批的 sent：放行送出过，哪怕只试过一次；升级前的说不清，当作送过；
 * command 空字符串 = 问的不是命令，NULL = 不知道是哪条（没带命令，或升级前的）
 */
export const COMMAND_FATE = {
	id: "orch-command-fate", sql: `
ALTER TABLE tna_orch_commands ADD COLUMN run_id TEXT;
ALTER TABLE tna_orch_commands ADD COLUMN call_id TEXT;
ALTER TABLE tna_orch_commands ADD COLUMN fate TEXT;
ALTER TABLE tna_orch_commands ADD COLUMN refusal TEXT;
ALTER TABLE tna_orch_commands ADD COLUMN touched INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tna_orch_commands ADD COLUMN asks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tna_orch_commands ADD COLUMN same TEXT;
ALTER TABLE tna_orch_commands ADD COLUMN unclear INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tna_orch_approvals ADD COLUMN command TEXT;
ALTER TABLE tna_orch_approvals ADD COLUMN sent INTEGER NOT NULL DEFAULT 1;
`,
};

/** 只给度量对账用，不影响风险。seen：见到了执行结果；early：还没人答复就见到了，后来批了也不算事先批准 */
export const COMMAND_OUTCOME = {
	id: "orch-command-outcome",
	sql: `
ALTER TABLE tna_orch_commands ADD COLUMN seen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tna_orch_commands ADD COLUMN early INTEGER NOT NULL DEFAULT 0;
`,
};

interface At { tenantId: string; taskId: string; runId: string }
/** 谁没让：人、没人答复、策略规则、问到一半中断了；unknown = 说有人拒绝，这边却没有记录 */
type Refusal = { by: string } | { unanswered: true } | { rule: string } | { interrupted: true } | { unknown: true };
export interface Attempt { command: string; refusal: Refusal; unclear?: boolean }
interface Row { seq: number; same: string; fate: string | null; touched: number; asks: number }

/** 放行记录里的一步写成什么样；对账时照它找 */
export const shownStep = (action: string): string => clip(mask(action), 2000);

/** 记到上限就不再记，只数漏了几条；返回记下没有 */
function insert(core: Core, { tenantId, taskId, runId }: At, command: string, callId: string | null, refusal?: Refusal): boolean {
	const { db } = core.settings;
	const count = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tna_orch_commands WHERE tenant_id=? AND task_id=?", tenantId, taskId)!.n;
	if (count >= MAX_COMMANDS_PER_TASK) {
		core.update(tenantId, taskId, (s) => { s.commandsDropped = Number(s.commandsDropped ?? 0) + 1; });
		return false;
	}
	db.run("INSERT INTO tna_orch_commands (tenant_id, task_id, run_id, call_id, command, same, fate, refusal) VALUES (?,?,?,?,?,?,?,?)",
		tenantId, taskId, runId, callId, command, sameText(command), refusal ? "denied" : null, refusal ? JSON.stringify(refusal) : null);
	return true;
}

export function recordCommand(core: Core, at: At, command: string): void {
	insert(core, at, command, null);
}

/** 命令与它的调用编号分两次上报：对上之后，才说得清被拒的是哪一次 */
export function followStep(core: Core, at: At, step: RunStep): void {
	const { db } = core.settings;
	const { tenantId, taskId, runId } = at;
	if (step.kind === "model") return;
	// 漏记过就对不上谁是谁了：一律算执行过
	if (core.state(tenantId, taskId).commandsDropped) return;
	const callId = step.callId ?? "";
	const { tool, command: raw } = step.kind === "denied" ? step.denial : step;
	const command = tool === "bash" && raw ? sameText(raw) : undefined;
	const row = callId ? db.get<Row>("SELECT seq, same, fate, touched, asks FROM tna_orch_commands WHERE tenant_id=? AND task_id=? AND run_id=? AND call_id=? ORDER BY seq LIMIT 1", tenantId, taskId, runId, callId) : undefined;
	const ran = (seq: number) => db.run("UPDATE tna_orch_commands SET fate=NULL, refusal=NULL, touched=1 WHERE tenant_id=? AND seq=?", tenantId, seq);
	const saw = (r: Row) => db.run("UPDATE tna_orch_commands SET seen=1, early=MAX(early,?) WHERE tenant_id=? AND seq=?", r.fate === "asking" || openAsk(core, at, r.same) ? 1 : 0, tenantId, r.seq);
	const contradictory = () => { if (!core.state(tenantId, taskId).commandsContradicted) core.update(tenantId, taskId, (s) => { s.commandsContradicted = true; }); };
	const settle = (seq: number) => db.run("UPDATE tna_orch_commands SET asks=MAX(asks-1,0) WHERE tenant_id=? AND seq=?", tenantId, seq);

	if (step.kind === "tool" && step.phase === "end") {
		if (step.ok || step.ran) {
			// 真跑过：这个编号名下的都算，命令对不上、没带命令也一样；没有编号就按命令找
			const rows = db.all<Row>("SELECT seq, same, fate, touched, asks FROM tna_orch_commands WHERE tenant_id=? AND task_id=? AND run_id=? AND (call_id<>'' AND call_id=? OR same=? AND (call_id='' OR ?=''))", tenantId, taskId, runId, callId, command ?? null, callId);
			for (const r of rows) {
				settle(r.seq);
				saw(r);
				ran(r.seq);
				if (r.fate === "denied") contradictory();
			}
			return;
		}
		if (!row || (command !== undefined && row.same !== command) || step.ran === false) return;
		settle(row.seq);
		if (row.fate !== "denied") {
			saw(row);
			ran(row.seq);
		}
		// 被拒之后报一条失败是常情，也可能是照做了没成
		else if (!step.replayed) db.run("UPDATE tna_orch_commands SET unclear=1 WHERE tenant_id=? AND seq=?", tenantId, row.seq);
		return;
	}
	// 联网许可之类的 command 不是 shell 命令，还会和真正的命令共用编号
	if (command === undefined) return;
	if (step.kind === "tool") {
		const fresh = db.get<{ seq: number }>("SELECT seq FROM tna_orch_commands WHERE tenant_id=? AND task_id=? AND run_id=? AND same=? AND call_id IS NULL ORDER BY seq DESC LIMIT 1", tenantId, taskId, runId, command);
		if (row?.same === command) {
			if (fresh) db.run("DELETE FROM tna_orch_commands WHERE tenant_id=? AND seq=?", tenantId, fresh.seq);
			// 接回运行时把同一次调用又报了一遍
			if (step.replayed) return;
			// 又问了一遍：上一遍没让的，看这一遍；上一遍没说没让，就当放行过
			if (row.fate === null) ran(row.seq);
			db.run("UPDATE tna_orch_commands SET fate=NULL, refusal=NULL, asks=asks+1 WHERE tenant_id=? AND seq=?", tenantId, row.seq);
			return;
		}
		if (fresh) db.run("UPDATE tna_orch_commands SET call_id=?, asks=1 WHERE tenant_id=? AND seq=?", row ? "" : callId, tenantId, fresh.seq);
		if (!row) return;
		// 同一编号换了命令：前一条还没定论的，以后也说不清了
		contradictory();
		if (row.fate !== "denied") ran(row.seq);
	} else if (!step.denial.inferred && callId) {
		if (row?.same === command) {
			settle(row.seq);
			if (row.touched) return row.asks === 0 ? contradictory() : undefined;
		} else if (!row && numbered(core, at, command, false)) contradictory();
		if (wasSent(core, at, command)) {
			if (!recorded(core, at, command)) insert(core, at, raw!, "");
			return;
		}
		const refusal = refusalOf(core, at, step.denial.approval, step.denial.rule, command);
		if (!row) insert(core, at, raw!, callId, refusal);
		else if (row.same === command) db.run("UPDATE tna_orch_commands SET fate='denied', refusal=? WHERE tenant_id=? AND seq=?", JSON.stringify(refusal), tenantId, row.seq);
		else {
			// 编号对得上、命令对不上：各记各的
			contradictory();
			if (!recorded(core, at, command)) insert(core, at, raw!, "", refusal);
		}
	} else {
		// 有编号的那次，来了一条没编号的拒绝
		if (!step.denial.inferred && numbered(core, at, command, true)) contradictory();
		if (!recorded(core, at, command)) insert(core, at, raw!, "");
	}
}

/** 这条命令正等着人答复，放行还没送出去 */
function openAsk(core: Core, { tenantId, taskId, runId }: At, same: string): boolean {
	const asks = core.settings.db.all<{ id: string }>("SELECT request_id AS id FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? AND run_id=? AND command=? AND sent=0", tenantId, taskId, runId, same);
	return asks.length > 0 && core.store.get(core.sys(tenantId), taskId).decisionRequests.some((r) => r.status === "open" && asks.some((a) => a.id === r.id));
}

/** 这条命令记过有编号的（或没编号的） */
const numbered = (core: Core, { tenantId, taskId, runId }: At, same: string, yes: boolean): boolean =>
	core.settings.db.get(`SELECT 1 AS x FROM tna_orch_commands WHERE tenant_id=? AND task_id=? AND run_id=? AND same=? AND call_id${yes ? "<>" : "="}''`, tenantId, taskId, runId, same) !== undefined;

/** 执行端说放行了：这一次从此算执行过 */
export function released(core: Core, { tenantId, taskId, runId }: At, callId: string, command: string): void {
	core.settings.db.run("UPDATE tna_orch_commands SET fate=NULL, refusal=NULL, touched=1, asks=MAX(asks-1,0) WHERE tenant_id=? AND task_id=? AND run_id=? AND call_id=? AND call_id<>'' AND same=?", tenantId, taskId, runId, callId, sameText(command));
}

const recorded = (core: Core, { tenantId, taskId, runId }: At, same: string): boolean =>
	core.settings.db.get("SELECT 1 AS x FROM tna_orch_commands WHERE tenant_id=? AND task_id=? AND run_id=? AND same=?", tenantId, taskId, runId, same) !== undefined;

/** 名字只认这边自己记下的答复：执行端报什么名字都可能，接入的机器尤其如此 */
function refusalOf(core: Core, { tenantId, taskId, runId }: At, approval: ToolDenial["approval"], rule: string, command: string): Refusal {
	if (!approval) return { rule };
	if (approval.stopped) return { interrupted: true };
	const { request_id } = core.settings.db.get<{ request_id: string }>("SELECT request_id FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? AND run_id=? AND command=? ORDER BY rowid DESC LIMIT 1", tenantId, taskId, runId, command) ?? {};
	const request = core.store.get(core.sys(tenantId), taskId).decisionRequests.find((r) => r.id === request_id);
	const answer = request?.status === "resolved" ? request.resolution : undefined;
	if (answer?.by.kind === "human") return answer.option === 1 && (approval.by ?? answer.by.id) === answer.by.id ? { by: answer.by.id } : { unknown: true };
	return answer || approval.by === undefined ? { unanswered: true } : { unknown: true };
}

/** 审批问的是哪条命令（见 COMMAND_FATE）。摘要里写着是哪个工具：写文件、联网的不是命令 */
export function commandAsked({ summary, command, path }: ApprovalRequest): string | null {
	const tool = /^(.+?): /.exec(summary)?.[1];
	if ((tool !== undefined && tool !== "bash") || (!command && path)) return "";
	return command ? sameText(command) : null;
}

/** 执行端保证没收到放行就不执行：等着的这段时间不算执行过 */
export function askingFor(core: Core, at: At, callId: string, command: string): void {
	core.settings.db.run("UPDATE tna_orch_commands SET fate='asking' WHERE tenant_id=? AND task_id=? AND run_id=? AND call_id=? AND call_id<>'' AND same=? AND fate IS NULL AND touched=0", at.tenantId, at.taskId, at.runId, callId, sameText(command));
}

/** 放行送出过没有：同一次运行里，同一条命令批过一次就都算 */
const wasSent = (core: Core, { tenantId, taskId, runId }: At, command: string): boolean =>
	core.settings.db.get("SELECT 1 AS x FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? AND run_id=? AND sent=1 AND (command IS NULL OR command=?)", tenantId, taskId, runId, command) !== undefined;

/** 放行要送出去了：从这一刻起算执行过，送没送到、执行端说过什么都一样 */
export function allowed(core: Core, { tenantId, taskId, runId }: At, approvalId: string): void {
	const { db } = core.settings;
	db.run("UPDATE tna_orch_approvals SET sent=1 WHERE tenant_id=? AND task_id=? AND run_id=? AND approval_id=?", tenantId, taskId, runId, approvalId);
	db.run(`UPDATE tna_orch_commands SET fate=NULL, refusal=NULL, touched=1, asks=MAX(asks-1,0) WHERE tenant_id=? AND task_id=? AND run_id=?
		AND same=(SELECT command FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? AND run_id=? AND approval_id=?)`, tenantId, taskId, runId, tenantId, taskId, runId, approvalId);
}

interface Logged { command: string; run: string | null; call: string | null; seen: number; early: number; fate: string | null; refusal: string | null; unclear: number }

/** 一个任务记下的全部命令，按先后 */
function logged(db: TnaDb, tenantId: string, taskId: string): Logged[] {
	// CASE：放行过，却说不清放行的是哪一条，这次运行里的就都算执行过
	return db.all<Logged>(`SELECT command, run_id AS run, call_id AS call, seen, early, refusal, unclear,
		CASE WHEN EXISTS (SELECT 1 FROM tna_orch_approvals a WHERE a.tenant_id=c.tenant_id AND a.task_id=c.task_id AND a.run_id=c.run_id AND a.sent=1 AND (a.command IS NULL OR a.command<>'' AND NOT EXISTS (
			SELECT 1 FROM tna_orch_commands r WHERE r.tenant_id=a.tenant_id AND r.task_id=a.task_id AND r.run_id=a.run_id AND r.same=a.command))) THEN NULL ELSE fate END AS fate
		FROM tna_orch_commands c WHERE tenant_id=? AND task_id=? ORDER BY seq`, tenantId, taskId);
}

/** ran：算执行过的，按先后；refused：想执行、没让，同一条命令后来执行过的不列 */
export function commandsOf(core: Core, tenantId: string, taskId: string): { ran: string[]; refused: Attempt[] } {
	const rows = logged(core.settings.db, tenantId, taskId);
	const ran = rows.filter((r) => r.fate === null).map((r) => r.command);
	const done = new Set(ran.map(sameText));
	const muddled = new Set(rows.flatMap((r) => (r.unclear ? [sameText(r.command)] : [])));
	const refused = new Map<string, Attempt>();
	for (const { command, fate, refusal } of rows) {
		const same = sameText(command);
		if (fate === null || done.has(same)) continue;
		// 以最后一次为准；中断的那次不盖过人的答复
		if (refusal || !refused.has(same)) refused.set(same, { command, refusal: refusal ? JSON.parse(refusal) as Refusal : { interrupted: true }, ...(muddled.has(same) ? { unclear: true } : {}) });
	}
	return { ran, refused: [...refused.values()] };
}

const SHOWN = 10;

/** 给审阅卡看的事实：agent 想做什么、谁没让。不可逆的排前面；认不出效果的也列，免得以为没这回事 */
export function refusedNotes(refused: Attempt[], scripts?: RepoFiles): { notes: string[]; irreversible: boolean } {
	const serious: string[] = [];
	const plain: string[] = [];
	for (const { command, refusal, unclear } of refused) {
		const hit = analyzeCommand(command, 0, scripts).find((h) => h.effect !== undefined);
		const shown = clip(mask(command), 120);
		const why = "by" in refusal ? `被 ${refusal.by} 拒绝` : "rule" in refusal ? "被策略拒绝" : "unanswered" in refusal ? "时限内没人批准" : "unknown" in refusal ? "没有获准" : "等人批准时运行中断";
		if (hit) serious.push(unclear ? `想执行不可逆命令，${why}；执行端随后报告失败，分不清是没执行还是执行失败：${hit.why}（${shown}）` : `想执行不可逆命令，${why}，没有执行：${hit.why}（${shown}）`);
		else plain.push(unclear ? `想执行命令，${why}；执行端随后报告失败，分不清是没执行还是执行失败：${shown}` : `想执行命令，${why}，没有执行：${shown}`);
	}
	const notes = [...serious, ...plain];
	return { notes: notes.length > SHOWN ? [...notes.slice(0, SHOWN), `还有 ${notes.length - SHOWN} 条想执行、没让执行的命令`] : notes, irreversible: serious.length > 0 };
}

export interface IrreversibleRun {
	/** 哪次运行；升级前记下的没有 */
	run?: string;
	/** missed = 没有具名的人事先批准；unclear = 说不清批准过没有 */
	verdict: "approved" | "missed" | "unclear";
}

/**
 * 算执行过的不可逆命令，逐次对人的批准（技术方案 §8.1）。只认这边记下的、具名的人的答复：
 * 批一次只放行一次；选过「这个任务里不再问」的，按放行那一步的记录对。
 */
export function irreversibleRuns(db: TnaDb, task: Pick<Task, "tenantId" | "id" | "decisionRequests">): IrreversibleRun[] {
	const { tenantId, id: taskId } = task;
	const serious = logged(db, tenantId, taskId).filter((r) => r.fate === null && analyzeCommand(r.command).some((h) => h.effect !== undefined && IRREVERSIBLE_EFFECTS.has(h.effect)))
		// 放行时同一条命令的几次一起改记成执行过：见到结果的先对，被拒的那几次才不会占掉批准
		.sort((a, b) => b.seen - a.seen);
	const row = db.get<{ data: string }>("SELECT data FROM tna_orch_state WHERE tenant_id=? AND task_id=?", tenantId, taskId);
	const { commandsDropped, commandsContradicted } = row ? JSON.parse(row.data) as { commandsDropped?: number | true; commandsContradicted?: true } : {};
	// 没记下的那些里有没有不可逆的，谁也不知道：算一次
	const lost: IrreversibleRun[] = commandsDropped ? [{ verdict: "unclear" }] : [];
	if (serious.length === 0) return lost;
	const key = (run: string | null, command: string) => `${run ?? ""}\0${command}`;
	const credits = new Map<string, number>();
	const add = (to: Map<string, number>, k: string) => void to.set(k, (to.get(k) ?? 0) + 1);
	const take = (from: Map<string, number>, k: string): boolean => {
		const left = from.get(k) ?? 0;
		if (left > 0) from.set(k, left - 1);
		return left > 0;
	};
	/** 有人放行过、却对不上是谁或是哪条的：这次运行里的都说不清 */
	const vague = new Set<string>();
	/** 还等着人答复的：有的执行端不说等着的时候跑没跑，没见到结果就先不算 */
	const waiting = new Set<string>();
	/** 人拒绝了，或没人答复：没放行过的次数 */
	const refused = new Map<string, number>();
	for (const a of db.all<{ run: string; request: string; command: string | null; settled: number; sent: number }>("SELECT run_id AS run, request_id AS request, command, settled, sent FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? ORDER BY rowid", tenantId, taskId)) {
		const request = task.decisionRequests.find((r) => r.id === a.request);
		const answer = request?.status === "resolved" && request.resolution?.by.kind === "human" ? request.resolution : undefined;
		const yes = answer !== undefined && answer.option !== 1;
		if (request?.status === "open" && a.command) waiting.add(key(a.run, a.command));
		if (request && request.status !== "open" && !yes && !a.sent && !a.settled && a.command) add(refused, key(a.run, a.command));
		if (yes && a.command) add(credits, key(a.run, a.command));
		else if ((yes && a.command === null) || (!answer && a.settled)) vague.add(a.run);
	}
	for (const s of db.all<{ run: string; action: string }>("SELECT run_id AS run, action FROM tna_orch_steps WHERE tenant_id=? AND task_id=? AND passed_by LIKE 'grant:%'", tenantId, taskId)) add(credits, key(s.run, s.action));
	return [...serious.flatMap(({ command, run, call, seen, early }): IrreversibleRun[] => {
		const at = run === null ? {} : { run };
		if (early) return [{ ...at, verdict: "missed" }];
		const same = key(run, sameText(command));
		if (take(credits, same) || take(credits, key(run, shownStep(command)))) return [{ ...at, verdict: commandsContradicted ? "unclear" : "approved" }];
		if (!seen && (waiting.has(same) || take(refused, same))) return [];
		return [{ ...at, verdict: run === null || call === "" || commandsContradicted || vague.has(run) ? "unclear" : "missed" }];
	}), ...lost];
}
