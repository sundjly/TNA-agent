/**
 * 接入的机器（`tna runner`）用的接口（docs/tna/http-api.md §15）：报到、领活、报过程、交结果。
 * 只给那个程序用；访问令牌用不了（不在 TOKEN_ROUTES 里），因为领到的活里有提示词和整份工作区。
 *
 * 每台机器有自己的一份凭证（platform = runner 的设备），只能调这里的接口：
 * 那台机器上的 agent 读得到它，但拿着它批准不了、验收不了。机器的身份就是它的设备编号，移除设备就是不再接活。
 */
import { createReadStream, rmSync } from "node:fs";
import type { Devices } from "../devices/store.ts";
import type { RunnerCaller, RunnerHub } from "../agents/runner-hub.ts";
import { MAX_BUNDLE_BYTES, SHA } from "../agents/runner-sync.ts";
import { LIMITS, MAX_PART_BYTES, RUNNER_AGENT_ID, type RunnerEvent, type RunnerOutcome } from "../agents/runner-types.ts";
import { TnaError } from "../db.ts";
import type { TnaAppPort } from "./app-port.ts";
import { Reply } from "./http.ts";
import { type ApiRequest, route, type Route } from "./router.ts";
import { arr, bool, described, int, invalid, num, obj, oneOf, opt, type Schema, str } from "./schema.ts";

export type RunnerPort = Pick<RunnerHub, "hello" | "leave" | "poll" | "workspace" | "history" | "events" | "upload" | "result">;

const ID = str(64);
const sha: Schema<string> = described({ type: "string", pattern: SHA.source }, (v, p) => (typeof v === "string" && SHA.test(v) ? v : invalid(p, "不是提交 id")));
const agentId: Schema<string> = described({ type: "string", pattern: RUNNER_AGENT_ID.source }, (v, p) => (typeof v === "string" && RUNNER_AGENT_ID.test(v) ? v : invalid(p, "只能是小写字母、数字和 -，最长 24")));
const AGENT = obj({ id: agentId, name: str(64), kind: oneOf(["claude", "codex", "acp", "pi"]), model: opt(str(100)), planModel: opt(str(100)), models: opt(arr(str(100), 20)) });

const text = (max: number) => str(max, 0);
const DENIAL = obj({ tool: text(LIMITS.name), command: opt(text(LIMITS.command)), path: opt(text(LIMITS.path)), rule: text(LIMITS.name), reason: text(LIMITS.reason), approval: opt(obj({ by: opt(text(LIMITS.name)), stopped: opt(bool) })) });
const count = num(0, 1e12);
const kinds: Record<RunnerEvent["kind"], Schema<unknown>> = {
	usage: obj({ kind: oneOf(["usage"]), usage: obj({ inputTokens: count, outputTokens: count, cacheReadTokens: count, costUsd: num(0, 1e6), activeMs: count }) }),
	command: obj({ kind: oneOf(["command"]), command: text(LIMITS.command) }),
	denied: obj({ kind: oneOf(["denied"]), denial: DENIAL }),
	approval: obj({ kind: oneOf(["approval"]), request: obj({ approvalId: str(100), summary: text(LIMITS.text), command: opt(text(LIMITS.command)), path: opt(text(LIMITS.path)), reason: text(LIMITS.reason), expiresAt: num(0, 1e15), grantKey: opt(text(LIMITS.path)) }) }),
	progress: obj({ kind: oneOf(["progress"]), text: text(LIMITS.text) }),
	effect: obj({ kind: oneOf(["effect"]), effect: obj({ callId: text(LIMITS.name), action: text(LIMITS.command), command: bool, ok: opt(bool) }) }),
	step: obj({ kind: oneOf(["step"]), step: (v, p) => {
		const kind = (v as { kind?: unknown } | null)?.kind;
		if (kind === "tool") return obj({ kind: oneOf(["tool"]), phase: oneOf(["start", "end"]), callId: text(LIMITS.name), tool: text(LIMITS.name), command: opt(text(LIMITS.command)), path: opt(text(LIMITS.path)), ok: opt(bool), replayed: opt(bool), ran: opt(bool) })(v, p);
		if (kind === "denied") return obj({ kind: oneOf(["denied"]), callId: opt(text(LIMITS.name)), denial: DENIAL })(v, p);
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
	if (kind === "lost") return obj({ kind: oneOf(["lost"]), reason: str(LIMITS.reason) })(v, p);
	if (kind === "failed") return obj({ kind: oneOf(["failed"]), reason: str(LIMITS.reason), capacity: opt(obj({ resetAt: opt(num(0, 1e15)), topUp: opt(bool) })) })(v, p);
	return invalid(p, "不认识的结果");
});
const SYNC = obj({ base: opt(sha), commit: sha, size: int(1, MAX_BUNDLE_BYTES) });
const PART = Math.ceil(MAX_PART_BYTES / 3) * 4;

export function runnerRoutes(app: TnaAppPort, devices: Pick<Devices, "enrollRunner" | "revoke">, hub: RunnerPort | undefined, waitMs: number): Route[] {
	const on = (): RunnerPort => hub ?? (() => { throw new TnaError("unavailable", "这个 TNA 没有配置本机 agent，接不了别的机器"); })();
	/** 接进来的机器会收到这个团队里派给它的所有活，和自建的 CI 机器是一回事：只有管理员能接 */
	const who = (r: Pick<ApiRequest, "caller" | "ctx">): RunnerCaller => {
		if (!app.isAdmin(r.ctx)) throw new TnaError("forbidden", "只有管理员能把机器接进来");
		const { device } = r.caller;
		if (device?.platform !== "runner") throw new TnaError("forbidden", "先换一份只能领活的凭证（POST /runners/enroll）");
		return { key: device.id, tenantId: r.ctx.tenantId, owner: r.ctx.actor.id };
	};
	/** 先看是谁再看能不能接：没权限的人问不出这台 TNA 配没配本机 agent */
	const at = (r: Pick<ApiRequest, "caller" | "ctx">): { hub: RunnerPort; caller: RunnerCaller } => {
		const caller = who(r);
		return { hub: on(), caller };
	};
	return [
		route("POST", "/runners/enroll", { body: obj({ name: str(60) }) }, (r) => {
			if (!app.isAdmin(r.ctx)) throw new TnaError("forbidden", "只有管理员能把机器接进来");
			// 丢了的手机不能自己再放进来一台；命令行配对的电脑可以，移除那台时接进来的一起作废
			const { device } = r.caller;
			if (device && device.platform !== "cli") throw new TnaError("forbidden", "请在电脑上做这件事");
			on();
			return devices.enrollRunner(r.ctx, r.body.name, device?.id);
		}),
		route("POST", "/runners/hello", { body: obj({ machine: str(64), agents: arr(AGENT, 12) }) }, (r) => {
			const { hub, caller } = at(r);
			return hub.hello(caller, r.body);
		}),
		route("POST", "/runners/leave", {}, (r) => {
			const { hub, caller } = at(r);
			const left = hub.leave(caller);
			// 凭证一起作废：那台机器上还开着的 runner 下一次来问就知道该退了，不会自己又报到回来
			devices.revoke(r.ctx, caller.key);
			return left;
		}),
		// 长轮询：有活、有批复、有要停的就马上回，否则挂到 waitMs
		route("POST", "/runners/poll", { body: obj({ running: arr(ID, 512), acked: opt(arr(ID, 512)), released: opt(arr(ID, 512)) }) }, (r) => {
			const { hub, caller } = at(r);
			// 挂着的时候那边断了（进程退了、网断了）：马上知道它不在了，不用等到超时
			const hungUp = new AbortController();
			const onClose = () => hungUp.abort();
			const { socket } = r.req;
			socket.once("close", onClose);
			return hub.poll(caller, r.body, waitMs, hungUp.signal).finally(() => socket.off("close", onClose));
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
				const remove = () => rmSync(made.file, { force: true });
				// 做好之前那边就断开了：不会再有 close
				if (res.destroyed) return remove();
				res.on("close", remove);
				res.writeHead(200, { "content-type": "application/octet-stream", "content-length": made.size });
				createReadStream(made.file).on("error", () => res.destroy()).pipe(res);
			});
		}),
		route("POST", "/runners/runs/:runId/events", { body: obj({ seq: int(0, 1e9), events: arr(EVENT, LIMITS.events) }), maxBytes: 4 * 1024 * 1024 }, (r) => {
			const { hub, caller } = at(r);
			return hub.events(caller, r.params.runId!, r.body.seq, r.body.events);
		}),
		// 改动分块传：一个请求要在 15 秒内收完，慢的上行传不完一整份；断了也只重传一块
		route("POST", "/runners/runs/:runId/upload", { body: obj({ commit: sha, offset: int(0, MAX_BUNDLE_BYTES), data: str(PART) }), maxBytes: PART + 4096 }, (r) => {
			const { hub, caller } = at(r);
			return hub.upload(caller, r.params.runId!, r.body.commit, r.body.offset, Buffer.from(r.body.data, "base64"));
		}),
		route("POST", "/runners/runs/:runId/result", { body: obj({ outcome: OUTCOME, workspace: opt(SYNC) }), maxBytes: LIMITS.finalText * 4 + 64 * 1024 }, (r) => {
			const { hub, caller } = at(r);
			return hub.result(caller, r.params.runId!, r.body.outcome, r.body.workspace);
		}),
	];
}
