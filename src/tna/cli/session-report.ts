/**
 * 收工钩子的后半段：人自己开的会话有要看的地方，报给 TNA 进收件箱；后来改干净了，再报一次把那条消掉。
 * 只发结论那一行、它的指纹、分支名和机器名，不发代码。报不上不出声：收工不能因为它慢下来。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { git } from "../evidence/local.ts";
import type { Outcome } from "./ledger.ts";
import { sessionTarget } from "./session-start.ts";

const BUDGET_MS = 1500;
const KEEP = 20;
type Reported = "needs_you" | "unwatched" | "clean";
interface Body { session: string; outcome: Reported; summary?: string; mark?: string; branch?: string }
/** sessions：报过哪些会话，没报过的查干净了不必再联网说一声。pending：上次没报上的那一条，下次收工补报 */
interface Noted { /** 对哪一台说的。换了一台就都不算数：不能把给这台的补给那台 */ to?: string; sessions: string[]; pending?: Body }
const notedFile = (root: string): string => resolve(root, git(root, "rev-parse", "--git-path", "tna-noted.json")!);
function noted(root: string): Noted {
	try {
		const found = JSON.parse(readFileSync(notedFile(root), "utf8")) as Partial<Noted>;
		return { ...(typeof found.to === "string" ? { to: found.to } : {}), sessions: Array.isArray(found.sessions) ? found.sessions.filter((x): x is string => typeof x === "string") : [], ...(found.pending && typeof found.pending.session === "string" ? { pending: found.pending } : {}) };
	} catch {
		return { sessions: [] };
	}
}

/** turn 没给 = 这一轮没有新结论（没改动、同一份不重复查）：只补报上次没报上的 */
export async function reportTurn(root: string, input: { cwd?: unknown; session_id?: unknown }, turn: { outcome: Outcome; summary?: string; mark?: string } | undefined, env: NodeJS.ProcessEnv = process.env): Promise<void> {
	const kept = noted(root);
	if (!turn && !kept.pending) return;
	const to = sessionTarget(input.cwd, env);
	if (!to) return;
	// 本机的端口每次启动可能不同，还是同一台
	const where = to.far ? to.url : "local";
	const before: Noted = kept.to === where ? kept : { sessions: [] };
	const outcome = turn?.outcome === "fixed" ? "clean" : turn?.outcome;
	const session = (typeof input.session_id === "string" ? input.session_id : "").slice(0, 128);
	// 退回去让它补的还没完，没查成的说不出什么
	const told = outcome === "needs_you" || outcome === "unwatched" || outcome === "clean" ? outcome : undefined;
	if (!told && !before.pending) return;
	const branch = told ? git(root, "branch", "--show-current") : undefined;
	const fresh: Body | undefined = told ? { session, outcome: told, ...(turn?.summary ? { summary: turn.summary.slice(0, 300) } : {}), ...(turn?.mark ? { mark: turn.mark } : {}), ...(branch ? { branch: branch.slice(0, 120) } : {}) } : undefined;
	// 同一个会话有了新结论，旧的那条不必再补
	const body = fresh ?? before.pending;
	if (!body || (body.outcome === "clean" && !before.sessions.includes(body.session) && before.pending?.session !== body.session)) return;
	const out = await to.client.json("POST", "/sessions/report", { body: { ...to.at, ...body, machine: hostname().slice(0, 60) }, signal: AbortSignal.timeout(BUDGET_MS) }).catch(() => undefined) as { id?: string } | undefined;
	const rest = before.sessions.filter((s) => s !== body.session);
	// 没报上：记下来下次补。服务端没认出项目（没有 id）就不必记这个会话
	const next: Noted = !out ? { to: where, sessions: before.sessions, pending: body } : { to: where, sessions: body.outcome === "clean" || !out.id ? rest : [...rest, body.session].slice(-KEEP) };
	writeFileSync(notedFile(root), JSON.stringify(next));
}
