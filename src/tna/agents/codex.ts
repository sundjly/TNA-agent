/**
 * Codex 驱动：`codex app-server`（按行 JSON-RPC）。
 * approvalPolicy=untrusted 时每条命令、每次改文件都会先来问；沙箱仍然开着，两层叠加。
 */
import type { Capacity } from "../orchestrator/ports.ts";
import { unwrapShell } from "./guard.ts";
import { spawnAgent } from "./proc.ts";
import { RpcError, RpcPeer } from "./rpc.ts";
import { type AgentResult, type AgentRunContext, type TokenTotals, type ToolAction, ZERO } from "./types.ts";

const CALL_TIMEOUT_MS = 60_000;

interface Tokens { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number }
interface Item { type: string; id: string; text?: string; status?: string; command?: string; cwd?: string; exitCode?: number | null; server?: string; tool?: string; changes?: { path: string; diff?: string; kind?: { move_path?: string | null } }[] }

const totalsOf = (t: Tokens | undefined): TokenTotals => {
	const cacheRead = t?.cachedInputTokens ?? 0;
	return { input: Math.max(0, (t?.inputTokens ?? 0) - cacheRead), output: t?.outputTokens ?? 0, cacheRead, cost: 0 };
};

interface Window { usedPercent?: number; resetsAt?: number | null }
interface Limits { primary?: Window; secondary?: Window; rateLimitReachedType?: string }

/** 协议里的错误码说了算；几时恢复看用满的那个窗口，都满了等晚的 */
function capacityOf(info: unknown, limits: Limits): Capacity | undefined {
	const code = typeof info === "string" ? info : Object.keys((info ?? {}) as object)[0] ?? "";
	const http = typeof info === "object" ? (Object.values(info ?? {})[0] as { httpStatusCode?: unknown } | undefined)?.httpStatusCode : undefined;
	if (/SpendLimitExceeded$/.test(code) || (code === "usageLimitExceeded" && /credits_depleted$/.test(limits.rateLimitReachedType ?? ""))) return { topUp: true };
	if (code !== "usageLimitExceeded") return code === "rateLimitExceeded" || code === "serverOverloaded" || http === 429 ? {} : undefined;
	const resets = [limits.primary, limits.secondary].flatMap((w) => (w && (w.usedPercent ?? 0) >= 100 && w.resetsAt ? [w.resetsAt * 1000] : []));
	return resets.length ? { resetAt: Math.max(...resets) } : {};
}

export async function runCodex(context: AgentRunContext): Promise<AgentResult> {
	const { agent, oneShot, conversation } = context;
	const model = context.model ?? agent.model;
	const { child, exited, stderr, stop } = spawnAgent(context, [...agent.args, "app-server"]);

	const items = new Map<string, Item>();
	const asked = new Set<string>();
	let threadId = "";
	let turnId = "";
	let finalText = "";
	let failure: string | undefined;
	let info: unknown;
	let limits: Limits = {};
	let usage: TokenTotals | undefined;
	let settle: (result: AgentResult) => void = () => {};
	const finished = new Promise<AgentResult>((done) => { settle = done; });

	const decide = async (callId: string, action: ToolAction): Promise<{ decision: "accept" | "decline" }> => {
		asked.add(callId);
		return { decision: (await context.authorize(callId, action)).allow ? "accept" : "decline" };
	};

	const peer = new RpcPeer(child.stdout, child.stdin, {
		touch: context.touch,
		onRequest: async (method, params) => {
			const callId = String(params.approvalId ?? params.itemId ?? params.callId ?? "");
			switch (method) {
				case "item/commandExecution/requestApproval": {
					if (params.networkApprovalContext) return decide(callId, { kind: "web", tool: "network", command: String(params.networkApprovalContext.host ?? "") });
					const command = params.command ?? items.get(params.itemId)?.command;
					return decide(callId, { kind: "bash", tool: "shell", command: unwrapShell(String(command ?? "")), ...(params.cwd ? { cwd: String(params.cwd) } : {}) });
				}
				case "item/fileChange/requestApproval": {
					// 要的是整个目录的写权限，不给
					if (params.grantRoot) return { decision: "decline" };
					const changes = items.get(params.itemId)?.changes ?? [];
					return decide(callId, { kind: "write", tool: "apply_patch", paths: changes.flatMap((c) => [c.path, ...(c.kind?.move_path ? [c.kind.move_path] : [])]), ...(changes.length && changes.every((c) => c.diff) ? { content: changes.map((c) => c.diff).join("\n") } : {}) });
				}
				case "item/permissions/requestApproval": return { permissions: {}, scope: "turn" };
				case "mcpServer/elicitation/request": {
					const own = params.serverName === "tna";
					return { action: own ? "accept" : "decline", content: own ? {} : null, _meta: null };
				}
				case "item/tool/requestUserInput": return { answers: {} };
				default: throw new RpcError(`不支持的请求：${method}`, -32601);
			}
		},
		onNotification: (method, params) => {
			if (params.threadId !== undefined && threadId && params.threadId !== threadId) return;
			switch (method) {
				case "item/started": {
					const item = params.item as Item;
					items.set(item.id, item);
					if (item.type === "agentMessage" || item.type === "reasoning") context.onModel("first");
					break;
				}
				case "item/completed": {
					const item = params.item as Item;
					if (item.type === "agentMessage" && item.text) {
						finalText = item.text;
						context.onText(item.text);
					}
					if (item.type === "commandExecution" || item.type === "fileChange") {
						if (asked.has(item.id)) context.onToolEnd(item.id, item.status === "completed" && !item.exitCode, item.status === "declined" ? false : item.status === "completed" || item.status === "failed" ? true : undefined);
						// 没问过就做了：策略形同虚设，立即停
						else if (item.status === "completed") settle({ kind: "failed", reason: "Codex 没有先请求许可就执行了操作，已停止；请检查它的审批设置" });
					}
					break;
				}
				case "thread/tokenUsage/updated": {
					if (turnId && params.turnId !== turnId) break;
					const total = totalsOf(params.tokenUsage?.total);
					const last = totalsOf(params.tokenUsage?.last);
					const before = usage ?? { input: total.input - last.input, output: total.output - last.output, cacheRead: total.cacheRead - last.cacheRead, cost: 0 };
					usage = total;
					context.onUsage({
						input: Math.max(0, total.input - before.input), output: Math.max(0, total.output - before.output),
						cacheRead: Math.max(0, total.cacheRead - before.cacheRead), cost: 0,
					});
					context.onModel("end");
					break;
				}
				case "error":
					if (params.willRetry) break;
					failure = String(params.error?.message ?? "未知错误");
					info = params.error?.codexErrorInfo;
					break;
				case "account/rateLimits/updated":
					limits = { ...limits, ...Object.fromEntries(Object.entries((params.rateLimits ?? {}) as Limits).filter(([, v]) => v !== null)) };
					break;
				case "turn/completed": {
					const { status, error } = params.turn;
					if (status === "completed") settle({ kind: "completed", text: finalText });
					else {
						const capacity = capacityOf(error?.codexErrorInfo ?? info, limits);
						settle({ kind: "failed", reason: `Codex 报错：${error?.message ?? failure ?? status}`, ...(capacity ? { capacity } : {}) });
					}
					break;
				}
			}
		},
	}, { jsonrpc: false });

	void exited.then(({ code, signal, error }) => {
		const detail = error ?? stderr().slice(-600);
		settle(error || (code !== 0 && !threadId) ? { kind: "failed", reason: `Codex 启动失败：${detail || `退出码 ${code}`}` } : { kind: "lost", reason: `Codex 意外退出（${signal ?? code}）${detail ? `：${detail}` : ""}` });
	});

	const drive = async (): Promise<void> => {
		await peer.call("initialize", { clientInfo: { name: "tna", title: "TNA", version: "1.0.0" }, capabilities: null }, CALL_TIMEOUT_MS);
		peer.notify("initialized");
		const config: Record<string, unknown> = {
			"shell_environment_policy.ignore_default_excludes": false,
			...(context.readOnly || oneShot ? {} : { "sandbox_workspace_write.network_access": true }),
			// 它自己的搜索在服务端执行，不经过命令审批
			...(context.noWeb ? { web_search: "disabled" } : {}),
			...(context.mcp ? { mcp_servers: { tna: { url: context.mcp.url, http_headers: { Authorization: `Bearer ${context.mcp.token}` }, default_tools_approval_mode: "approve" } } } : {}),
		};
		const common = {
			cwd: context.cwd, approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: context.readOnly || oneShot ? "read-only" : "workspace-write", config,
			...(model ? { model } : {}), ...(oneShot ? { baseInstructions: oneShot.system, ephemeral: true } : {}),
		};
		if (conversation) {
			try {
				await peer.call("thread/resume", { threadId: conversation.id, excludeTurns: true, ...common }, CALL_TIMEOUT_MS);
				threadId = conversation.id;
			} catch (err) {
				if (err instanceof RpcError) return settle({ kind: "failed", reason: "找不到之前的会话", resumeLost: true });
				throw err;
			}
		} else {
			const started = await peer.call("thread/start", common, CALL_TIMEOUT_MS);
			threadId = started.thread.id;
		}
		if (!oneShot) context.onConversation({ id: threadId, totals: ZERO });
		const turn = await peer.call("turn/start", { threadId, input: [{ type: "text", text: context.prompt, text_elements: [] }] }, CALL_TIMEOUT_MS);
		turnId = turn.turn.id;
	};
	try {
		drive().catch((err: unknown) => settle({ kind: "failed", reason: `Codex 协议错误：${err instanceof Error ? err.message : String(err)}` }));
		return await finished;
	} finally {
		await stop();
	}
}
