/**
 * 接入的机器（`tna runner`）用的接口（docs/tna/http-api.md §15）：报到、领活、报过程、交结果。
 * 只给那个程序用；访问令牌用不了（不在 TOKEN_ROUTES 里），因为领到的活里有提示词和整份工作区。
 */
import { createReadStream, rmSync } from "node:fs";
import type { RunnerCaller, RunnerHub } from "../agents/runner-hub.ts";
import { MAX_BUNDLE_BYTES, SHA } from "../agents/runner-sync.ts";
import { LIMITS, RUNNER_AGENT_ID, type RunnerEvent, type RunnerOutcome } from "../agents/runner-types.ts";
import { TnaError } from "../db.ts";
import type { TnaAppPort } from "./app-port.ts";
import { Reply } from "./http.ts";
import { type ApiRequest, route, type Route } from "./router.ts";
import { arr, bool, described, int, invalid, num, obj, oneOf, opt, type Schema, str } from "./schema.ts";

export type RunnerPort = Pick<RunnerHub, "hello" | "leave" | "poll" | "workspace" | "history" | "events" | "result">;

const ID = str(64);
const sha: Schema<string> = described({ type: "string", pattern: SHA.source }, (v, p) => (typeof v === "string" && SHA.test(v) ? v : invalid(p, "不是提交 id")));
const agentId: Schema<string> = described({ type: "string", pattern: RUNNER_AGENT_ID.source }, (v, p) => (typeof v === "string" && RUNNER_AGENT_ID.test(v) ? v : invalid(p, "只能是小写字母、数字和 -，最长 24")));
const AGENT = obj({ id: agentId, name: str(64), kind: oneOf(["claude", "codex", "acp", "pi"]), model: opt(str(100)), planModel: opt(str(100)), models: opt(arr(str(100), 20)) });

const text = (max: number) => str(max, 0);
const DENIAL = obj({ tool: text(200), command: opt(text(LIMITS.command)), path: opt(text(4096)), rule: text(200), reason: text(LIMITS.reason) });
const count = num(0, 1e12);
const kinds: Record<RunnerEvent["kind"], Schema<unknown>> = {
	usage: obj({ kind: oneOf(["usage"]), usage: obj({ inputTokens: count, outputTokens: count, cacheReadTokens: count, costUsd: num(0, 1e6), activeMs: count }) }),
	command: obj({ kind: oneOf(["command"]), command: text(LIMITS.command) }),
	denied: obj({ kind: oneOf(["denied"]), denial: DENIAL }),
	approval: obj({ kind: oneOf(["approval"]), request: obj({ approvalId: ID, summary: text(LIMITS.text), command: opt(text(LIMITS.command)), path: opt(text(4096)), reason: text(LIMITS.reason), expiresAt: num(0, 1e15), grantKey: opt(text(4096)) }) }),
	progress: obj({ kind: oneOf(["progress"]), text: text(LIMITS.text) }),
	effect: obj({ kind: oneOf(["effect"]), effect: obj({ callId: text(200), action: text(LIMITS.command), command: bool, ok: opt(bool) }) }),
	step: obj({ kind: oneOf(["step"]), step: (v, p) => {
		const kind = (v as { kind?: unknown } | null)?.kind;
		if (kind === "tool") return obj({ kind: oneOf(["tool"]), phase: oneOf(["start", "end"]), callId: text(200), tool: text(200), command: opt(text(LIMITS.command)), path: opt(text(4096)), ok: opt(bool), replayed: opt(bool) })(v, p);
		if (kind === "denied") return obj({ kind: oneOf(["denied"]), callId: opt(text(200)), denial: DENIAL })(v, p);
		if (kind === "model") return obj({ kind: oneOf(["model"]), phase: oneOf(["first", "end", "error"]), message: opt(text(LIMITS.reason)) })(v, p);
		return invalid(p, "不认识的步骤");
	} }),
};
const EVENT: Schema<RunnerEvent> = described({ type: "object" }, (v, p) => {
	const kind = (v as { kind?: unknown } | null)?.kind;
	const schema = typeof kind === "string" && Object.hasOwn(kinds, kind) ? kinds[kind as RunnerEvent["kind"]] : undefined;
	return schema ? schema(v, p) as RunnerEvent : invalid(p, "不认识的事件");
});
const OUTCOME: Schema<RunnerOutcome> = described({ type: "object" }, (v, p) => {
	const kind = (v as { kind?: unknown } | null)?.kind;
	if (kind === "completed") return obj({ kind: oneOf(["completed"]), finalText: str(LIMITS.finalText) })(v, p);
	if (kind === "aborted") return obj({ kind: oneOf(["aborted"]) })(v, p);
	if (kind === "lost" || kind === "failed") return obj({ kind: oneOf(["lost", "failed"]), reason: str(LIMITS.reason) })(v, p);
	return invalid(p, "不认识的结果");
});
/** base64 之后的大小，外加别的字段 */
const B64 = Math.ceil(MAX_BUNDLE_BYTES / 3) * 4;
const SYNC = obj({ base: opt(sha), commit: sha, bundle: str(B64) });

export function runnerRoutes(app: TnaAppPort, hub: RunnerPort | undefined, waitMs: number): Route[] {
	const on = (): RunnerPort => hub ?? (() => { throw new TnaError("unavailable", "这个 TNA 没有配置本机 agent，接不了别的机器"); })();
	/** 接进来的机器会收到这个团队里派给它的所有活，和自建的 CI 机器是一回事：只有管理员能接 */
	const who = (r: Pick<ApiRequest, "caller" | "ctx">): RunnerCaller => {
		if (!app.isAdmin(r.ctx)) throw new TnaError("forbidden", "只有管理员能把机器接进来");
		return { key: `${r.ctx.tenantId}:${r.caller.device ? `device:${r.caller.device.id}` : `actor:${r.ctx.actor.id}`}`, tenantId: r.ctx.tenantId, owner: r.ctx.actor.id };
	};
	/** 先看是谁再看能不能接：没权限的人问不出这台 TNA 配没配本机 agent */
	const at = (r: Pick<ApiRequest, "caller" | "ctx">): { hub: RunnerPort; caller: RunnerCaller } => {
		const caller = who(r);
		return { hub: on(), caller };
	};
	return [
		route("POST", "/runners/hello", { body: obj({ machine: str(64), agents: arr(AGENT, 12) }) }, (r) => {
			const { hub, caller } = at(r);
			return hub.hello(caller, r.body);
		}),
		route("POST", "/runners/leave", {}, (r) => {
			const { hub, caller } = at(r);
			return hub.leave(caller);
		}),
		// 长轮询：有活、有批复、有要停的就马上回，否则挂到 waitMs
		route("POST", "/runners/poll", { body: obj({ running: arr(ID, 64) }) }, (r) => {
			const { hub, caller } = at(r);
			// 挂着的时候那边断了（进程退了、网断了）：马上知道它不在了，不用等到超时
			const hungUp = new AbortController();
			const onClose = () => hungUp.abort();
			const { socket } = r.req;
			socket.once("close", onClose);
			return hub.poll(caller, r.body.running, waitMs, hungUp.signal).finally(() => socket.off("close", onClose));
		}),
		route("POST", "/runners/runs/:runId/workspace", { body: obj({ have: opt(sha) }) }, (r) => {
			const { hub, caller } = at(r);
			return hub.workspace(caller, r.params.runId!, r.body.have);
		}),
		// 不是 JSON：直接把 bundle 文件流出去，仓库多大都不进内存。204 = 不用给
		route("POST", "/runners/runs/:runId/history", { body: obj({ have: arr(sha, 64) }) }, async (r) => {
			const { hub, caller } = at(r);
			const made = await hub.history(caller, r.params.runId!, r.body.have);
			return new Reply((res) => {
				if (!made) return void res.writeHead(204).end();
				res.on("close", () => rmSync(made.file, { force: true }));
				res.writeHead(200, { "content-type": "application/octet-stream", "content-length": made.size });
				createReadStream(made.file).on("error", () => res.destroy()).pipe(res);
			});
		}),
		route("POST", "/runners/runs/:runId/events", { body: obj({ seq: int(0, 1e9), events: arr(EVENT, LIMITS.events) }), maxBytes: 4 * 1024 * 1024 }, (r) => {
			const { hub, caller } = at(r);
			return hub.events(caller, r.params.runId!, r.body.seq, r.body.events);
		}),
		route("POST", "/runners/runs/:runId/result", { body: obj({ outcome: OUTCOME, workspace: opt(SYNC) }), maxBytes: B64 + LIMITS.finalText * 4 + 64 * 1024 }, (r) => {
			const { hub, caller } = at(r);
			return hub.result(caller, r.params.runId!, r.body.outcome, r.body.workspace);
		}),
	];
}
