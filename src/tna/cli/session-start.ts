/**
 * Claude Code 的 SessionStart 钩子：把这个项目记下的记忆带进人自己开的会话。
 * 配对过别处的 TNA（tna login --pair，或登录时给了 --sessions）就问那里；否则问本机在跑的。
 * 都没有、认不出项目、出错都什么也不说，只有服务在却问不到时说一声；绝不启动服务。单独成文件：开会话时少加载一些。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import { AGENT_MARK } from "../agents/proc.ts";
import { identify, type Identity } from "../evidence/local.ts";
import type { SessionMemory } from "../orchestrator/session-memory.ts";
import { ApiError, Client, type Remote, targetOf } from "./client.ts";
import { running } from "./daemon.ts";
import { openHome } from "./home.ts";

/** 人在等着：从进程启动算起，问不到就算了。平时一秒内，机器忙时要留够；没在运行的不会等到这里 */
export const SESSION_BUDGET_MS = 4000;

/** 登录了别处，而且答应过让手开的会话也问那里。只登录公司的那台不算：不然它会收到这台电脑上每个仓库的地址 */
function shares(path: string): boolean {
	try {
		return (JSON.parse(readFileSync(path, "utf8")) as Remote).sessions === true;
	} catch {
		return false;
	}
}

/**
 * 人自己开的会话该问哪个 TNA、怎么报上这份检出。undefined = 没有可问的，或认不出这份检出。
 * far：问的是别处那台。两个钩子（开会话带记忆、收工进收件箱）用同一套认法。
 */
export function sessionTarget(cwd: unknown, env: NodeJS.ProcessEnv): { client: Client; url: string; far: boolean; at: Identity } | undefined {
	const dir = env.TNA_HOME ?? join(homedir(), ".tna");
	const far = shares(join(dir, "remote.json"));
	if (!far && !existsSync(join(dir, "run.json"))) return undefined;
	const home = openHome(env);
	// 访问令牌是给脚本的，用不了这两个接口：这里只认登录和本机
	const target = far ? targetOf(home, {}, () => "") : { url: running(home)?.url ?? "", where: "local" as const };
	const here = target.url ? identify(typeof cwd === "string" && existsSync(cwd) ? cwd : process.cwd()) : undefined;
	// 别的机器认不得这里的路径，只能按 origin 对；origin 指向本机另一个目录的也一样对不上
	const at = !here || !far ? here : here.origin !== undefined && !isAbsolute(here.origin) ? { commonDir: here.origin, origin: here.origin } : undefined;
	return at ? { client: new Client(target, home), url: target.url, far, at } : undefined;
}

export async function onSessionStart(input: { cwd?: unknown; session_id?: unknown }, command: () => Promise<string>, env: NodeJS.ProcessEnv = process.env): Promise<object | undefined> {
	// TNA 派的运行提示词里已经带了记忆
	const to = env[AGENT_MARK] ? undefined : sessionTarget(input.cwd, env);
	if (!to) return undefined;
	const { at, far } = to;
	const run = await command();
	// 从源码装的，写法里有本机路径：别处那台用不着知道，先占个一样长的位子
	const shown = far && /[\\/]/.test(run) ? `tna${"_".repeat(Math.max(4, run.length - 3))}` : run;
	const deadline = Date.now() + Math.max(200, Math.floor(SESSION_BUDGET_MS - process.uptime() * 1000));
	const missed = { systemMessage: `TNA: ${ts(far ? `连不上 ${new URL(to.url).host}，这次没带上项目记忆` : "服务太忙，这次没带上项目记忆")}` };
	const found = await to.client.json("POST", "/memories/session", {
		body: { ...at, session: (typeof input.session_id === "string" ? input.session_id : "").slice(0, 128), run: shown },
		signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
	}).catch((err: unknown) => {
		// 平时有、这次没有，人会以为 agent 知道：说一声
		if (Date.now() >= deadline - 50) return undefined;
		// 别处的那台关机、断网、登录过期都是常事，也要说
		if (far && err instanceof ApiError && (err.status === 0 || err.status === 401)) return err.status === 401 ? err : undefined;
		throw err;
	}) as SessionMemory | ApiError | undefined;
	if (found instanceof ApiError) return { systemMessage: `TNA: ${ts(`登录失效了，这次没带上项目记忆；重新登录：${run} login ${to.url}`)}` };
	if (!found) return missed;
	if (!found.text) return undefined;
	return {
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: found.text.replaceAll(shown, () => run) },
		systemMessage: `TNA: ${ts(`带进 ${found.count} 条项目记忆；看用了什么：${run} context show ${found.manifestId}`)}`,
	};
}
