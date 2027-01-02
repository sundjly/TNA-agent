/** 接入的机器：常开的那台是真的执行端 + 真的 HTTP 接口，另一头是真的 runner + 照剧本走的假 agent。 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { PolicyEngine } from "../../src/policy/engine.ts";
import { AgentExecutor } from "../../src/tna/agents/executor.ts";
import { RunnerHub, type RunnerHubConfig } from "../../src/tna/agents/runner-hub.ts";
import type { AgentConfig } from "../../src/tna/agents/types.ts";
import type { RunnerPort } from "../../src/tna/api/routes-runners.ts";
import { runRunner } from "../../src/tna/cli/runner.ts";
import type { ApprovalRequest, RunHooks, RunSpec, RunStep, ToolDenial, Usage } from "../../src/tna/orchestrator/ports.ts";
import { type Harness, harness } from "../tna-api-fixture.test.ts";

export const root = mkdtempSync(join(tmpdir(), "tna-runner-"));
const closers: (() => Promise<unknown>)[] = [];
after(async () => {
	for (const close of closers.reverse()) await close().catch(() => undefined);
	rmSync(root, { recursive: true, force: true });
});
export const policy = PolicyEngine.fromYaml(readFileSync(join(import.meta.dirname, "../../config/policy.yaml"), "utf8"));
export const FAKE = join(import.meta.dirname, "fake-agent.mjs");
export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
export const until = async (ready: () => boolean, what = "等不到") => {
	for (let i = 0; !ready(); i++) {
		if (i > 1500) throw new Error(what);
		await new Promise((r) => setTimeout(r, 10));
	}
};
export const AGENT = "claude-at-lap-top";

let n = 0;
export async function setup(options: { hub?: Partial<RunnerHubConfig>; runnerPolicy?: PolicyEngine; env?: Record<string, string> } = {}) {
	const dir = join(root, `case-${++n}`);
	const source = join(dir, "repo");
	mkdirSync(join(source, ".github/workflows"), { recursive: true });
	writeFileSync(join(source, "a.txt"), "one\n");
	writeFileSync(join(source, "gone.txt"), "bye\n");
	writeFileSync(join(source, ".gitignore"), "node_modules/\n");
	writeFileSync(join(source, ".github/workflows/ci.yml"), "original\n");
	git(source, "init", "-q", "-b", "main");
	git(source, "add", "-A");
	git(source, "commit", "-qm", "init");
	// claude 的参数接在固定参数后面，假 agent 要第一个参数是模式：包一层脚本
	const claude = join(dir, "claude");
	writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" claude "$@"\n`, { mode: 0o755 });
	const agents: AgentConfig[] = [{ id: "claude", name: "Claude Code", kind: "claude", command: claude, args: [], passEnv: [], env: options.env ?? {} }];
	const ws = join(dir, "ws");
	const make = () => {
		const hub: RunnerHub = new RunnerHub({
			stateDir: join(dir, "state", "runner-hub"), workspaceRoot: ws, repos: { app: { source } }, git: () => executor.git, usable: (key) => devices(key),
			pollMs: 300, takeMs: 600, silentMs: 900, ...options.hub,
		});
		const executor = new AgentExecutor({
			agents, defaultAgent: "claude", policy, workspaceRoot: ws, stateDir: join(dir, "state"), repos: { app: { source } }, runners: hub,
			approvalTimeoutMs: 60_000, stallTimeoutMs: 60_000,
		});
		return { hub, executor };
	};
	let devices = (_key: string): boolean => true;
	const side = make();
	// 这边「重启」时换一套执行端，接口还是那一个
	const port: RunnerPort = {
		hello: (...a) => side.hub.hello(...a), leave: (...a) => side.hub.leave(...a), poll: (...a) => side.hub.poll(...a),
		workspace: (...a) => side.hub.workspace(...a), history: (...a) => side.hub.history(...a), events: (...a) => side.hub.events(...a), upload: (...a) => side.hub.upload(...a), result: (...a) => side.hub.result(...a),
	};
	const h: Harness = await harness({ runners: port });
	devices = (key) => h.db.get("SELECT 1 AS ok FROM tna_devices WHERE id=? AND revoked_at IS NULL", key) !== undefined;
	const enroll = async (name = "Lap Top") => `Bearer ${(await h.call("root", "POST", "/runners/enroll", { name })).body.credential}`;
	/** 拿 runner 自己的凭证发请求 */
	const post = (authorization: string, path: string, body?: unknown) => h.call(undefined, "POST", path, body, { headers: { authorization } });
	const own = await enroll();
	closers.push(() => h.close(), () => side.executor.close());

	const laptop = join(dir, "laptop");
	const said: string[] = [];
	let cut = false;
	let noHistory = false;
	/** 每次要历史，那边给了多少字节 */
	const fetched: number[] = [];
	/** 给测试插手：发出去之前、收到回应之后 */
	const wire: { before?: (path: string, body: any) => unknown; after?: (path: string, body: any, reply: any) => unknown } = {};
	const startRunner = (credential = own, dir = laptop, machine = "Lap Top") => {
		const stop = new AbortController();
		const done = runRunner({
			call: async (path, body) => {
				if (cut) throw Object.assign(new Error("连不上"), { status: 0 });
				await wire.before?.(path, body);
				const res = await post(credential, path, body);
				await wire.after?.(path, body, res.body);
				if (res.status !== 200) throw Object.assign(new Error(res.body?.error?.message ?? `HTTP ${res.status}`), { status: res.status });
				return res.body;
			},
			download: async (path, body, file) => {
				if (cut || noHistory) throw Object.assign(new Error("连不上"), { status: 0 });
				const res = await fetch(`${h.base}/api/v1${path}`, { method: "POST", headers: { authorization: credential, "content-type": "application/json" }, body: JSON.stringify(body) });
				if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
				const bytes = Buffer.from(await res.arrayBuffer());
				fetched.push(bytes.length);
				if (res.status === 204) return false;
				writeFileSync(file, bytes);
				return true;
			},
			dir, machine, agents, policy: options.runnerPolicy ?? policy, say: (line) => void said.push(line), signal: stop.signal, retryMs: 50, giveUpMs: 5000,
		});
		done.catch(() => undefined);
		return { stop: async () => { stop.abort(); await done; }, done };
	};
	let runner = startRunner();
	closers.push(() => runner.stop());
	await until(() => side.hub.catalog().some((a) => a.id === AGENT && !a.offline), "runner 没接上");
	return {
		dir, source, h, said, own, enroll, post, wire, startRunner, laptop, side, fetched,
		historyDown: (on: boolean) => { noHistory = on; },
		workspace: join(ws, "s1"), there: join(laptop, "workspaces", "s1"),
		stopRunner: () => runner.stop(),
		/** 它自己退出（没人让它停） */
		runnerExit: () => runner.done,
		restartRunner: (credential?: string) => { runner = startRunner(credential); },
		cut: (on: boolean) => { cut = on; },
		/** 换一套执行端，状态目录不变：相当于常开的那台重启 */
		restartServer: async () => {
			await side.executor.close();
			Object.assign(side, make());
		},
	};
}

export const spec = (runId: string, steps: object[], extra: Partial<RunSpec> = {}): RunSpec => ({
	runId, tenantId: "t1", taskId: "t1", repo: "app", sessionRef: "s1", prompt: `做事 <script>${JSON.stringify(steps)}</script>`, approvers: ["ann"], agent: AGENT, ...extra,
});

export function recorder(extra: Partial<RunHooks> = {}) {
	const seen = { usage: [] as Usage[], commands: [] as string[], denials: [] as ToolDenial[], approvals: [] as ApprovalRequest[], steps: [] as RunStep[], progress: [] as string[] };
	const hooks: RunHooks = {
		onUsage: (u) => void seen.usage.push(u), onCommand: (c) => void seen.commands.push(c), onToolDenied: (d) => void seen.denials.push(d),
		onApproval: (a) => void seen.approvals.push(a), onProgress: (t) => void seen.progress.push(t), onStep: (s) => void seen.steps.push(s), ...extra,
	};
	return { ...seen, hooks };
}
