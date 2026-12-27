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

/** 一次收工总共花在上报上的时间 */
export const REPORT_MS = 1500;
const KEEP = 20;
type Reported = "needs_you" | "unwatched" | "clean";
interface Body { session: string; start: string; outcome: Reported; summary?: string; mark?: string; branch?: string }
/** open：报过、还没说改干净的，没报过的查干净了不必再联网说一声。pending：没报上的，下次收工补报 */
interface Noted { open: string[]; pending: Body[] }
/** 每一台各记各的：不能把给这台的补给那台 */
type File = Record<string, Noted>;
const keyOf = (b: Body): string => `${b.session} ${b.start}`;
const notedFile = (root: string): string => resolve(root, git(root, "rev-parse", "--git-path", "tna-noted.json")!);
function noted(root: string): File {
	try {
		const found = JSON.parse(readFileSync(notedFile(root), "utf8")) as Record<string, Partial<Noted>>;
		return Object.fromEntries(Object.entries(found).flatMap(([to, n]) => (Array.isArray(n?.open) && Array.isArray(n.pending)
			? [[to, { open: n.open.filter((x) => typeof x === "string"), pending: n.pending.filter((b) => typeof b?.session === "string" && typeof b.start === "string") }]] : [])));
	} catch {
		return {};
	}
}

/** turn 没给 = 这一轮没有新结论（没改动、同一份不重复查）：只补报上次没报上的 */
export async function reportTurn(root: string, input: { cwd?: unknown; session_id?: unknown }, turn: { outcome: Outcome; start: string; summary?: string; mark?: string | undefined } | undefined, env: NodeJS.ProcessEnv = process.env): Promise<void> {
	const file = noted(root);
	if (!turn && !Object.values(file).some((n) => n.pending.length)) return;
	const to = sessionTarget(input.cwd, env);
	if (!to) return;
	// 本机的端口每次启动可能不同，还是同一台
	const where = to.far ? to.url : "local";
	const before = file[where] ?? { open: [], pending: [] };
	const outcome = turn?.outcome === "fixed" ? "clean" : turn?.outcome;
	const session = (typeof input.session_id === "string" ? input.session_id : "").slice(0, 128);
	const queue = [...before.pending];
	// 退回去让它补的还没完，没查成的说不出什么
	if (turn && (outcome === "needs_you" || outcome === "unwatched" || outcome === "clean")) {
		const branch = git(root, "branch", "--show-current");
		const fresh: Body = { session, start: turn.start, outcome, ...(turn.summary ? { summary: turn.summary.slice(0, 300) } : {}), ...(turn.mark ? { mark: turn.mark } : {}), ...(branch ? { branch: branch.slice(0, 120) } : {}) };
		// 同一个会话从同一个提交算起有了新结论，旧的那条才不必再补；别的会话的、已经提交了的，照样要补
		const old = queue.findIndex((b) => keyOf(b) === keyOf(fresh));
		if (old >= 0) queue.splice(old, 1);
		if (outcome !== "clean" || old >= 0 || before.open.includes(keyOf(fresh))) queue.unshift(fresh);
	}
	if (!queue.length) return;
	const signal = AbortSignal.timeout(REPORT_MS);
	let { open } = before;
	const pending: Body[] = [];
	for (const body of queue) {
		// 前面的没报上，后面的多半也报不上：留着，别一条条等
		const out = pending.length ? undefined : await to.client.json("POST", "/sessions/report", { body: { ...to.at, ...body, machine: hostname().slice(0, 60) }, signal }).catch(() => undefined) as { id?: string } | undefined;
		if (!out) {
			pending.push(body);
			continue;
		}
		open = open.filter((k) => k !== keyOf(body));
		// 服务端没认出项目（没有 id）就不必记
		if (body.outcome !== "clean" && out.id) open.push(keyOf(body));
	}
	writeFileSync(notedFile(root), JSON.stringify({ ...file, [where]: { open: open.slice(-KEEP), pending: pending.slice(0, KEEP) } }));
}
