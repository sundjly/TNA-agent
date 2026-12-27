/**
 * 收工钩子的后半段：人自己开的会话有要看的地方，报给 TNA 进收件箱；后来确实改干净了，再报一次把那条消掉。
 * 只发结论那一行、它的指纹、分支名和机器名，不发代码。报不上不出声：收工不能因为它慢下来。
 * 消掉只在说得准的时候：报过之后换过分支、退过提交、动过暂存，眼前没有不等于没有了，留给人点一下。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { git, writeAtomic } from "../evidence/local.ts";
import { ApiError } from "./client.ts";
import type { Outcome } from "./ledger.ts";
import { sessionTarget } from "./session-start.ts";

/** 一次收工总共花在上报上的时间 */
export const REPORT_MS = 1500;
/** 通知和「干净了」只留最近这些；要人看的不和它们抢位置 */
const KEEP = 20;
const KEEP_NEEDS = 200;
const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 300;
type Reported = "needs_you" | "unwatched" | "clean";
/** start 是发给服务端的编号，见 Note.key */
interface Body { session: string; start: string; outcome: Reported; summary?: string; mark?: string; branch?: string }
/** 报过、还没说改干净的一条。base：和哪个提交比的；at：报的时候 git 走到哪了；key：同一段历史里的同一条共用一个 */
interface Note { session: string; base: string; key: string; at: Place }
interface Place { log: string; stash: string }
/** pending：没报上的，下次收工补报 */
interface Noted { notes: Note[]; pending: Body[] }
/** 每一台各记各的：不能把给这台的补给那台 */
type File = Record<string, Noted>;

const gitPath = (root: string, name: string): string => resolve(root, git(root, "rev-parse", "--git-path", name)!);
const headLog = (root: string): string[] => {
	try {
		return readFileSync(gitPath(root, "logs/HEAD"), "utf8").split("\n").filter(Boolean);
	} catch {
		return [];
	}
};
/** 暂存的值会变回去：收进去、在别的工作树里拿出来，值和原来一样。它每动一次 refs 目录的时间都变，提交、建分支不变 */
const stashOf = (root: string): string => `${git(root, "rev-parse", "-q", "--verify", "refs/stash") ?? ""} ${statSync(resolve(root, git(root, "rev-parse", "--git-common-dir")!, "refs"), { throwIfNoEntry: false })?.mtimeMs ?? ""}`;
const placeOf = (root: string): Place => ({ log: headLog(root).at(-1) ?? "", stash: stashOf(root) });

/** 从那时到现在只往前走过（提交、快进），也没动过暂存：那时的改动要么还在眼前，要么真的没了 */
function straight(root: string, from: Place): boolean {
	if (!from.log || stashOf(root) !== from.stash) return false;
	const log = headLog(root);
	const at = log.indexOf(from.log);
	const steps = log.slice(at + 1);
	if (at < 0 || steps.length > 50) return false;
	return steps.every((line) => {
		const [was, now] = line.split(" ", 2);
		return was === now || git(root, "merge-base", "--is-ancestor", was!, now!) !== undefined;
	});
}

const notedFile = (root: string): string => gitPath(root, "tna-noted.json");
function noted(root: string): File {
	const text = (...xs: unknown[]) => xs.every((x) => typeof x === "string");
	try {
		const found = JSON.parse(readFileSync(notedFile(root), "utf8")) as Record<string, Partial<Noted>>;
		return Object.fromEntries(Object.entries(found).flatMap(([to, n]) => (Array.isArray(n?.notes) && Array.isArray(n.pending)
			? [[to, { notes: n.notes.filter((x) => text(x?.session, x?.base, x?.key, x?.at?.log, x?.at?.stash)), pending: n.pending.filter((b) => text(b?.session, b?.start, b?.outcome)) }]] : [])));
	} catch {
		return {};
	}
}

/** 两个会话可能同时收工：读了改、改了写，中间不让别人插进来。抢不到也照写，不能卡住收工 */
function edit<T>(root: string, change: (file: File) => T): T {
	const lock = `${notedFile(root)}.lock`;
	let held = false;
	for (const until = Date.now() + LOCK_WAIT_MS; !held && Date.now() < until;) {
		try {
			mkdirSync(lock);
			held = true;
		} catch {
			if (Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
			else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	try {
		const file = noted(root);
		const out = change(file);
		for (const n of Object.values(file)) {
			let [needs, rest] = [0, 0];
			n.pending = n.pending.filter((b) => (b.outcome === "needs_you" ? needs++ < KEEP_NEEDS : rest++ < KEEP));
			n.notes = n.notes.slice(-KEEP_NEEDS);
		}
		writeAtomic(notedFile(root), JSON.stringify(file));
		return out;
	} finally {
		if (held) rmSync(lock, { recursive: true, force: true });
	}
}

/**
 * turn 没给 = 这一轮没有新结论（没改动、同一份不重复查）：只补报上次没报上的。
 * 返回 true = 之前报的那条消掉了：同样的改动再出现，是新的一回，要重新查。
 */
export async function reportTurn(root: string, input: { cwd?: unknown; session_id?: unknown }, turn: { outcome: Outcome; start: string; summary?: string; mark?: string | undefined } | undefined, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	if (!turn && !Object.values(noted(root)).some((n) => n.pending.length)) return false;
	const to = sessionTarget(input.cwd, env);
	if (!to) return false;
	// 本机的端口每次启动可能不同，还是同一台
	const where = to.far ? to.url : "local";
	const outcome = turn?.outcome === "fixed" ? "clean" : turn?.outcome;
	const session = (typeof input.session_id === "string" ? input.session_id : "").slice(0, 128);
	// 先记下再发：发到一半被打断，下次还补得上
	const { queue, cleared } = edit(root, (file) => {
		const mine = file[where] ??= { notes: [], pending: [] };
		let gone = false;
		// 退回去让它补的还没完，没查成的说不出什么
		if (turn && (outcome === "needs_you" || outcome === "unwatched" || outcome === "clean")) {
			const same = mine.notes.find((n) => n.session === session && n.base === turn.start && straight(root, n.at));
			if (outcome !== "clean" || same) {
				const at = placeOf(root);
				const key = same?.key ?? createHash("sha256").update([git(root, "rev-parse", "--absolute-git-dir"), turn.start, at.log, at.stash].join("\0")).digest("hex").slice(0, 40);
				const branch = git(root, "branch", "--show-current");
				const fresh: Body = { session, start: key, outcome, ...(turn.summary ? { summary: turn.summary.slice(0, 300) } : {}), ...(turn.mark ? { mark: turn.mark } : {}), ...(branch ? { branch: branch.slice(0, 120) } : {}) };
				mine.notes = mine.notes.filter((n) => n !== same);
				if (outcome === "clean") gone = true;
				else mine.notes.push({ session, base: turn.start, key, at });
				// 同一条有了新结论，旧的那份才不必再补；别的都照样要补
				mine.pending = [fresh, ...mine.pending.filter((b) => b.session !== session || b.start !== key)];
			}
		}
		return { queue: [...mine.pending], cleared: gone };
	});
	if (!queue.length) return cleared;
	const signal = AbortSignal.timeout(REPORT_MS);
	const sent: { body: Body; known: boolean }[] = [];
	for (const body of queue) {
		try {
			const out = await to.client.json("POST", "/sessions/report", { body: { ...to.at, ...body, machine: hostname().slice(0, 60) }, signal }) as { id?: string };
			sent.push({ body, known: out.id !== undefined });
		} catch (err) {
			// 对方答了、只是不收这一条：接着试后面的。连不上就都留到下次，别一条条等
			if (!(err instanceof ApiError) || err.status < 400 || err.status >= 500) break;
		}
	}
	if (sent.length) edit(root, (file) => {
		const mine = file[where];
		if (!mine) return;
		// 发的这会儿可能又记了新的，只划掉发出去的那几份
		mine.pending = mine.pending.filter((b) => !sent.some((s) => isDeepStrictEqual(s.body, b)));
		// 服务端没认出项目（没有 id），没有要消掉的
		mine.notes = mine.notes.filter((n) => !sent.some((s) => !s.known && s.body.session === n.session && s.body.start === n.key));
	});
	return cleared;
}
