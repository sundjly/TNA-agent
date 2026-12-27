/**
 * Claude Code 的 SessionStart 钩子：把这个项目记下的记忆带进人自己开的会话。
 * 登录过别处的 TNA（tna login）就问那里，和 tna inbox 看的是同一个；否则问本机在跑的。
 * 没登录也没在运行、认不出项目、出错都什么也不说，只有服务在却问不到时说一声；绝不启动服务。单独成文件：开会话时少加载一些。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import { AGENT_MARK } from "../agents/proc.ts";
import { identify } from "../evidence/local.ts";
import type { SessionMemory } from "../orchestrator/session-memory.ts";
import { ApiError, Client, targetOf } from "./client.ts";
import { running } from "./daemon.ts";
import { openHome } from "./home.ts";

/** 人在等着：从进程启动算起，问不到就算了。平时一秒内，机器忙时要留够；没在运行的不会等到这里 */
export const SESSION_BUDGET_MS = 4000;

export async function onSessionStart(input: { cwd?: unknown; session_id?: unknown }, command: () => Promise<string>, env: NodeJS.ProcessEnv = process.env): Promise<object | undefined> {
	// TNA 派的运行提示词里已经带了记忆
	if (env[AGENT_MARK]) return undefined;
	const dir = env.TNA_HOME ?? join(homedir(), ".tna");
	const far = existsSync(join(dir, "remote.json"));
	if (!far && !existsSync(join(dir, "run.json"))) return undefined;
	const home = openHome(env);
	// 访问令牌是给脚本的，用不了这个接口：这里只认登录和本机
	const target = far ? targetOf(home, {}, () => "") : { url: running(home)?.url ?? "", where: "local" as const };
	const here = target.url ? identify(typeof input.cwd === "string" && existsSync(input.cwd) ? input.cwd : process.cwd()) : undefined;
	// 别的机器认不得这里的路径，只能按 origin 对；origin 指向本机另一个目录的也一样对不上
	const at = !here || !far ? here : here.origin !== undefined && !isAbsolute(here.origin) ? { commonDir: here.origin, origin: here.origin } : undefined;
	if (!at) return undefined;
	const run = await command();
	const deadline = Date.now() + Math.max(200, Math.floor(SESSION_BUDGET_MS - process.uptime() * 1000));
	const missed = { systemMessage: `TNA: ${ts(far ? `连不上 ${new URL(target.url).host}，这次没带上项目记忆` : "服务太忙，这次没带上项目记忆")}` };
	const found = await new Client(target, home).json("POST", "/memories/session", {
		body: { ...at, session: (typeof input.session_id === "string" ? input.session_id : "").slice(0, 128), run },
		signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
	}).catch((err: unknown) => {
		// 平时有、这次没有，人会以为 agent 知道：说一声
		if (Date.now() >= deadline - 50) return undefined;
		// 别处的那台关机、断网、登录过期都是常事，也要说
		if (far && err instanceof ApiError && (err.status === 0 || err.status === 401)) return err.status === 401 ? err : undefined;
		throw err;
	}) as SessionMemory | ApiError | undefined;
	if (found instanceof ApiError) return { systemMessage: `TNA: ${ts(`登录失效了，这次没带上项目记忆；重新登录：${run} login ${target.url}`)}` };
	if (!found) return missed;
	if (!found.text) return undefined;
	return {
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: found.text },
		systemMessage: `TNA: ${ts(`带进 ${found.count} 条项目记忆；看用了什么：${run} context show ${found.manifestId}`)}`,
	};
}
