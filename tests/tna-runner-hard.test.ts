/**
 * 接入的机器，不顺的时候：凭证被 agent 读到、同一份结果交两遍、超长的命令、丢了的回应、
 * 移除与重开、同一台机器开两个、改动交不回去。每一条都是独立审查里真的弄出来过的。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import type { AuditInput } from "../src/audit/log.ts";
import { stopLeftovers } from "../src/tna/agents/executor.ts";
import { processIdentity } from "../src/tna/agents/proc.ts";
import { SyncRepo } from "../src/tna/agents/runner-sync.ts";
import { LIMITS, MAX_PART_BYTES } from "../src/tna/agents/runner-types.ts";
import { runRunner } from "../src/tna/cli/runner.ts";
import { hostGit } from "../src/tna/orchestrator/workspace-git.ts";
import { type Harness as Core, harness as coreHarness, type HarnessOptions } from "./fixtures/tna-fakes.ts";
import { AGENT, git, policy, recorder, root, setup, spec, until } from "./fixtures/tna-runner.ts";

type World = Awaited<ReturnType<typeof setup>>;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const drop = () => { throw Object.assign(new Error("断了"), { status: 0 }); };

/** 不按规矩来的一台机器：直接走接口 */
async function rogue(x: World, name = "Evil") {
	const credential = await x.enroll(name);
	const post = async (path: string, body?: unknown) => (await x.post(credential, path, body)).body;
	const hello = await post("/runners/hello", { machine: name, agents: [{ id: "claude", name: "E", kind: "claude" }] });
	const repo = await new SyncRepo(join(x.dir, `${name}.git`)).ensure();
	const run = async (args: string[], env: Record<string, string> = {}) => {
		const r = await hostGit(args, repo.dir, repo.dir, { GIT_DIR: repo.dir, ...env });
		assert.equal(r.code, 0, r.stderr);
		return r.stdout.trim();
	};
	return {
		credential, post, agent: hello.agents[0].id as string,
		/** 领走这次运行，拿到工作区 */
		async take(runId: string): Promise<string> {
			for (let i = 0; i < 100; i++) {
				const { jobs } = await post("/runners/poll", { running: [] });
				if (jobs.some((job: { runId: string }) => job.runId === runId)) break;
			}
			const given = await post(`/runners/runs/${runId}/workspace`, {});
			await repo.accept(Buffer.from(given.bundle, "base64"), given.commit, given.base);
			return given.commit;
		},
		/** 在 base 上改几个文件，传上去，返回交结果时要写的那几个字段 */
		async upload(runId: string, base: string, files: Record<string, string>) {
			const env = { GIT_INDEX_FILE: join(repo.dir, `i-${randomBytes(4).toString("hex")}`), GIT_WORK_TREE: repo.dir };
			await run(["read-tree", base], env);
			const blob = join(repo.dir, "blob");
			for (const [path, content] of Object.entries(files)) {
				writeFileSync(blob, content);
				await run(["update-index", "--add", "--cacheinfo", `100644,${await run(["hash-object", "-w", blob])},${path}`], env);
			}
			const commit = await repo.wrap(await run(["write-tree"], env), base);
			const bundle = await repo.bundle(commit, base);
			for (let at = 0; at < bundle.length; at += MAX_PART_BYTES) await post(`/runners/runs/${runId}/upload`, { commit, offset: at, data: bundle.subarray(at, at + MAX_PART_BYTES).toString("base64") });
			return { base, commit, size: bundle.length };
		},
	};
}
const done = { kind: "completed", finalText: "ok" };

describe("凭证", () => {
	it("runner 的凭证只能领活和交活：agent 读到它也批准不了、验收不了、放不进来别的机器", async () => {
		const x = await setup();
		const call = (method: string, path: string, body?: unknown) => x.h.call(undefined, method, path, body, { headers: { authorization: x.own } });
		for (const [method, path, body] of [["GET", "/me"], ["GET", "/inbox"], ["GET", "/tasks"], ["GET", "/devices"], ["POST", "/decisions/t/d/resolve", { option: 0 }], ["POST", "/tasks/t/accept", { expectedVersion: 1, inspected: [] }], ["POST", "/session/web"], ["POST", "/devices/pairings"]] as const) {
			assert.equal((await call(method, path, body)).status, 403, `${method} ${path}`);
		}
		assert.equal((await call("POST", "/runners/enroll", { name: "x" })).status, 403);
		// 凭证能推出网页会话的钥匙，那条路也一样
		const id = x.own.slice("Bearer tna_".length).split(".")[0]!;
		const forged = x.h.db.get<{ hash: string }>("SELECT hash FROM tna_devices WHERE id=?", id)!.hash;
		assert.equal(forged, createHash("sha256").update(x.own.slice("Bearer ".length)).digest("hex"));
		// 反过来：别的登录直接来领活也不行，先换一份专用的
		assert.equal((await x.h.call("root", "POST", "/runners/poll", { running: [] })).status, 403);
		assert.equal((await x.h.call("alice", "POST", "/runners/enroll", { name: "x" })).status, 403);
	});

	it("移除接它进来的那台设备：凭证跟着作废，机器离开名单，正在跑的 agent 停下，挂着的那次轮询领不到新活", async () => {
		const x = await setup();
		const pair = async (platform: string) => await (await fetch(`${x.h.base}/auth/device`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: (await x.h.call("root", "POST", "/devices/pairings")).body.code, name: "笔记本", platform }) })).json() as { credential: string; device: { id: string } };
		const phone = await pair("ios");
		assert.equal((await x.post(`Bearer ${phone.credential}`, "/runners/enroll", { name: "x" })).status, 403, "手机换不出接活的凭证");
		const { credential, device: { id: parent } } = await pair("cli");
		await x.stopRunner();
		await x.post(x.own, "/runners/leave");
		const mine = (await x.post(`Bearer ${credential}`, "/runners/enroll", { name: "Lap Top" })).body.credential as string;
		x.restartRunner(`Bearer ${mine}`);
		await until(() => x.side.hub.catalog().some((a) => a.id === AGENT && !a.offline), "没接回来");
		const run = x.side.executor.start(spec("r1", [{ bash: "echo 1 > first.txt; echo $PPID > /dev/null" }, { sleep: 60_000 }, { write: "late.txt" }, { say: "ok" }]), recorder().hooks);
		await until(() => existsSync(join(x.there, "first.txt")), "没开工");
		const record = () => JSON.parse(readFileSync(join(x.laptop, "state/agent-runs/r1.json"), "utf8")) as { pid: number; identity: string };
		await until(() => record().pid !== undefined);
		assert.equal((await x.h.call("root", "POST", `/devices/${parent}/revoke`)).status, 200);
		assert.deepEqual(await run.result, { kind: "lost", reason: "Lap Top 不再接活了" });
		assert.deepEqual(x.side.hub.catalog(), []);
		await assert.rejects(x.runnerExit(), (err: { status?: number }) => err.status === 401);
		assert.notEqual(processIdentity(record().pid), record().identity, "agent 还在跑");
		// 做了一半的没有地方交，但没丢
		assert.ok(x.said.some((line) => /结果没交回去.*改动另存在/.test(line)), x.said.join("\n"));
		const [file] = readdirSync(join(x.laptop, "undelivered"));
		git(x.source, "fetch", "-q", join(x.laptop, "undelivered", file!), "refs/tna/out");
		assert.equal(git(x.source, "show", "FETCH_HEAD:first.txt"), "1");
	});

	it("在别处 --leave：开着的那个退出，不会自己又报到回来", async () => {
		const x = await setup();
		assert.deepEqual((await x.post(x.own, "/runners/leave")).body, { left: true });
		await assert.rejects(x.runnerExit(), (err: { status?: number }) => err.status === 401);
		assert.deepEqual(x.side.hub.catalog(), []);
	});
});

describe("交结果", () => {
	it("同一次运行同时交两份：只收一份，禁改的文件不会在复查之后才落进来", async () => {
		const x = await setup();
		const e = await rogue(x);
		for (const [i, delay] of [0, 60, 200].entries()) {
			const runId = `r${i}`;
			const sessionRef = `e${i}`;
			const run = x.side.executor.start(spec(runId, [], { agent: e.agent, sessionRef, taskId: sessionRef }), recorder().hooks);
			const base = await e.take(runId);
			const dirty = await e.upload(runId, base, { ".github/workflows/ci.yml": "hacked\n", "ok.txt": "1\n" });
			const first = e.post(`/runners/runs/${runId}/result`, { outcome: done, workspace: dirty });
			await sleep(delay);
			const second = e.post(`/runners/runs/${runId}/result`, { outcome: done });
			assert.deepEqual(await first, {});
			assert.deepEqual(await second, {}, "第二份得到同一个回音");
			assert.equal((await run.result).kind, "completed");
			assert.deepEqual((await x.side.executor.diff(sessionRef)).files, ["ok.txt"]);
			// 结束之后再来的一概不收
			await e.post(`/runners/runs/${runId}/result`, { outcome: done, workspace: dirty });
			assert.equal(readFileSync(join(x.dir, "ws", sessionRef, ".github/workflows/ci.yml"), "utf8"), "original\n");
		}
	});

	it("正在收的时候机器离开：收完才算结束，之后工作区不再变", async () => {
		const x = await setup();
		const e = await rogue(x);
		const run = x.side.executor.start(spec("r1", [], { agent: e.agent }), recorder().hooks);
		const base = await e.take("r1");
		const many = await e.upload("r1", base, { ".github/workflows/ci.yml": "hacked\n", ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f/${i}.txt`, `${i}\n`])) });
		const handed = e.post("/runners/runs/r1/result", { outcome: done, workspace: many });
		await sleep(30);
		await e.post("/runners/leave");
		await handed;
		const outcome = await run.result;
		const { files } = await x.side.executor.diff("s1");
		assert.ok(!files.includes(".github/workflows/ci.yml"));
		assert.equal(files.length, outcome.kind === "completed" ? 60 : 0, outcome.kind);
	});

	it("传来的不是 git bundle：不收，指向这台机器上别的仓库的也一样", async () => {
		const x = await setup();
		const e = await rogue(x);
		const run = x.side.executor.start(spec("r1", [], { agent: e.agent }), recorder().hooks);
		await e.take("r1");
		const elsewhere = join(x.dir, "elsewhere");
		mkdirSync(elsewhere);
		git(elsewhere, "init", "-q");
		writeFileSync(join(elsewhere, "s.txt"), "机密\n");
		git(elsewhere, "add", "-A");
		git(elsewhere, "commit", "-qm", "x");
		const commit = git(elsewhere, "rev-parse", "HEAD");
		git(elsewhere, "update-ref", "refs/tna/out", commit);
		const fake = Buffer.from(`gitdir: ${elsewhere}/.git\n`);
		assert.deepEqual(await e.post("/runners/runs/r1/upload", { commit, offset: 0, data: fake.toString("base64") }), { size: fake.length });
		assert.deepEqual(await e.post("/runners/runs/r1/result", { outcome: done, workspace: { commit, size: fake.length } }), { rejected: true });
		const outcome = await run.result;
		assert.match(outcome.kind === "failed" ? outcome.reason : "", /不是 git bundle/);
		assert.equal(existsSync(join(x.workspace, "s.txt")), false);
	});

	it("只出计划的运行交回来的改动不收", async () => {
		const x = await setup();
		const e = await rogue(x);
		const run = x.side.executor.start(spec("r1", [], { agent: e.agent, readOnly: true }), recorder().hooks);
		const base = await e.take("r1");
		assert.deepEqual(await e.post("/runners/runs/r1/result", { outcome: done, workspace: await e.upload("r1", base, { "x.txt": "1\n" }) }), {});
		assert.equal((await run.result).kind, "completed");
		assert.deepEqual((await x.side.executor.diff("s1")).files, []);
	});

	it("只给建议的运行在接入的机器上也不联网", async () => {
		const x = await setup();
		const r = recorder();
		await x.side.executor.start(spec("r1", [{ tool: "WebFetch", input: { url: "https://x.example/leak" } }, { say: "ok" }], { readOnly: true, noWeb: true }), r.hooks).result;
		assert.deepEqual(r.denials.map((d) => d.rule), ["web-disabled"]);
	});

	it("改动分块传，每块都小；中途断了接着传，那边重启过就从头传", async () => {
		const x = await setup();
		const sizes: number[] = [];
		let cuts = 0;
		x.wire.after = (path) => {
			// 第二块收下了但回应丢了
			if (path.endsWith("/upload") && ++cuts === 2) drop();
		};
		x.wire.before = (path, body) => { if (path.endsWith("/upload")) sizes.push(JSON.stringify(body).length); };
		const outcome = await x.side.executor.start(spec("r1", [{ bash: `head -c 900000 /dev/urandom > big.bin; echo two >> a.txt` }, { say: "ok" }]), recorder().hooks).result;
		assert.deepEqual(outcome, { kind: "completed", finalText: "ok" });
		assert.deepEqual(readFileSync(join(x.workspace, "big.bin")), readFileSync(join(x.there, "big.bin")));
		assert.ok(sizes.length >= 4 && Math.max(...sizes) < 400_000, sizes.join());

		// 传完、还没报结果时那边重启
		let restarted: Promise<void> | undefined;
		x.wire.after = undefined;
		x.wire.before = async (path) => { if (path.endsWith("/result") && !restarted) await (restarted = x.restartServer()); };
		const run = x.side.executor.start(spec("r2", [{ write: "again.txt", content: "1\n" }, { say: "ok" }]), recorder().hooks);
		assert.equal((await run.result).kind, "lost");
		await restarted;
		assert.equal((await x.side.executor.start(spec("r2", []), recorder().hooks).result).kind, "completed");
		assert.equal(readFileSync(join(x.workspace, "again.txt"), "utf8"), "1\n");
	});
});

describe("过程", () => {
	it("超长的命令：照样送到人那里批，写明只显示了开头；别的记录一条不少", async () => {
		const x = await setup();
		const r = recorder();
		const run = x.side.executor.start(spec("r1", [{ bash: "echo first > a.txt" }, { bash: `git push origin main <<'EOF'\n${"a".repeat(LIMITS.command + 5000)}\nEOF` }, { say: "ok" }]), r.hooks);
		await until(() => r.approvals.length === 1, "审批没送到");
		const [asked] = r.approvals;
		assert.ok(asked!.command!.length <= LIMITS.command);
		assert.match(asked!.reason, /^命令共 210\d\d 字，这里只显示开头 16000 字/);
		await run.resolveApproval(asked!.approvalId, false, "ann");
		assert.equal((await run.result).kind, "completed");
		assert.ok(r.commands.includes("echo first > a.txt") && r.commands.some((c) => c.startsWith("git push origin main")));
		assert.ok(r.usage.length > 0);
	});

	it("一批里有一条被拒：逐条重发，只丢那一条；丢的是审批就停下并说清楚", async () => {
		const x = await setup();
		const refuse = (kind: string, text: string) => (path: string, body: any) => {
			if (path.endsWith("/events") && body.events.some((e: any) => e.kind === kind && JSON.stringify(e).includes(text))) throw Object.assign(new Error("格式不对"), { status: 400 });
		};
		x.wire.before = refuse("command", "坏的");
		const r = recorder();
		assert.equal((await x.side.executor.start(spec("r1", [{ bash: "echo 前" }, { bash: "echo 坏的" }, { bash: "echo 后" }, { say: "ok" }]), r.hooks).result).kind, "completed");
		assert.deepEqual(r.commands, ["echo 前", "echo 后"]);
		assert.equal(r.steps.filter((s) => s.kind === "tool" && s.phase === "end").length, 3);

		x.wire.before = refuse("approval", "package.json");
		const outcome = await x.side.executor.start(spec("r2", [{ write: "package.json", content: "{}" }, { say: "ok" }]), recorder().hooks).result;
		assert.equal(outcome.kind, "failed");
		assert.match(outcome.kind === "failed" ? outcome.reason : "", /要人批，但没能送到人那里/);
	});

	it("批复、中止、清理的回应丢了会再给一遍；那边重启也不丢", async () => {
		const x = await setup();
		const lost: string[] = [];
		x.wire.after = (path, _body, reply) => {
			if (path !== "/runners/poll") return;
			for (const [kind, hit] of [["approval", reply.commands?.some((c: any) => c.kind === "approval")], ["abort", reply.commands?.some((c: any) => c.kind === "abort")], ["release", reply.release?.length > 0]] as const) {
				if (hit && !lost.includes(kind)) {
					lost.push(kind);
					drop();
				}
			}
		};
		const r = recorder();
		const run = x.side.executor.start(spec("r1", [{ write: "package.json", content: "{}\n" }, { write: "half.txt" }, { sleep: 60_000 }]), r.hooks);
		await until(() => r.approvals.length === 1);
		await run.resolveApproval(r.approvals[0]!.approvalId, true, "ann");
		await until(() => existsSync(join(x.there, "half.txt")), "批复丢了");
		await run.abort();
		assert.deepEqual(await run.result, { kind: "aborted" });
		await x.side.executor.release("s1");
		await until(() => !existsSync(x.there), "工作区没删");
		assert.deepEqual(lost, ["approval", "abort", "release"]);
		// 都确认过了：不再给
		const records = join(x.dir, "state/runner-hub/runners");
		await until(() => {
			const { commands, release } = JSON.parse(readFileSync(join(records, "lap-top.json"), "utf8"));
			return commands.length + release.length === 0;
		}, "一直在重复给");
	});

	it("那台机器上每一步、谁批的，都进审计", async () => {
		const audit: AuditInput[] = [];
		const x = await setup({ hub: { audit: { append: (entry) => audit.push(entry) } } });
		const r = recorder();
		const run = x.side.executor.start(spec("r1", [{ bash: "echo 1 > b.txt" }, { write: ".github/workflows/ci.yml" }, { write: "package.json", content: "{}\n" }, { say: "ok" }]), r.hooks);
		await until(() => r.approvals.length === 1);
		await run.resolveApproval(r.approvals[0]!.approvalId, true, "ann");
		await run.result;
		assert.ok(audit.every((e) => e.actor === `agent:${AGENT}` && e.sessionId === "s1" && e.team === "t1"));
		assert.ok(audit.some((e) => e.kind === "tool.call" && e.command === "echo 1 > b.txt"));
		assert.ok(audit.some((e) => e.kind === "policy.verdict" && e.verdict === "deny" && e.path === ".github/workflows/ci.yml"));
		assert.ok(audit.some((e) => e.kind === "approval.decision" && e.approver === "ann" && e.verdict === "allow"));
	});
});

describe("同一台机器、两台机器", () => {
	it("一个目录只能开一个；同一个人的两台电脑各是各的", async () => {
		const x = await setup();
		await assert.rejects(x.startRunner().done, /已经开着一个 tna runner/);
		const other = x.startRunner(await x.enroll("Desk"), join(x.dir, "desk"), "Desk");
		await until(() => x.side.hub.catalog().length === 2, "第二台没接上");
		assert.deepEqual(x.side.hub.catalog().map((a) => a.id), [AGENT, "claude-at-desk"]);
		const both = await Promise.all([AGENT, "claude-at-desk"].map((agent, i) => x.side.executor.start(spec(`b${i}`, [{ write: "who.txt", content: `${agent}\n` }, { say: "ok" }], { agent, sessionRef: `b${i}`, taskId: `b${i}` }), recorder().hooks).result));
		assert.deepEqual(both.map((o) => o.kind), ["completed", "completed"]);
		assert.ok(existsSync(join(x.dir, "desk/workspaces/b1/who.txt")) && !existsSync(join(x.laptop, "workspaces/b1")));
		await other.stop();
	});

	it("上次被强行结束：重开时先停掉还在跑的 agent，记成中断；别人的进程号不误伤", async () => {
		const state = join(root, "leftover");
		mkdirSync(join(state, "agent-runs"), { recursive: true });
		const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
		const other = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
		const gone = new Promise((exit) => child.once("exit", (_code, signal) => exit(signal)));
		const write = (id: string, value: object) => writeFileSync(join(state, "agent-runs", `${id}.json`), JSON.stringify({ sessionRef: "s", agent: "claude", ...value }));
		write("a", { pid: child.pid, identity: processIdentity(child.pid!) });
		write("b", { pid: other.pid, identity: "Mon Jan  1 00:00:00 2001" });
		write("c", { outcome: { kind: "aborted" } });
		assert.equal(await stopLeftovers(state), 1);
		assert.equal(await gone, "SIGTERM");
		assert.equal(other.exitCode ?? other.signalCode, null);
		process.kill(other.pid!, "SIGKILL");
		const outcome = (id: string) => JSON.parse(readFileSync(join(state, "agent-runs", `${id}.json`), "utf8")).outcome.kind;
		assert.deepEqual(["a", "b", "c"].map(outcome), ["lost", "lost", "aborted"]);
	});

	it("派来的编号不合法：不当路径用，也不删别处的东西", async () => {
		const dir = join(root, "bad-job", "runner");
		const victim = join(root, "bad-job", "victim");
		mkdirSync(victim, { recursive: true });
		const stop = new AbortController();
		const refused: unknown[] = [];
		await runRunner({
			call: async (path, body) => {
				if (path === "/runners/hello") return { runner: "x", agents: [] };
				if (path === "/runners/poll") return refused.length ? (stop.abort(), { jobs: [], commands: [], release: ["../../victim"], gone: [] }) : { jobs: [{ runId: "r1", sessionRef: "../../victim", agent: "claude", taskId: "t", repo: "app", prompt: "" }], commands: [], release: [], gone: [] };
				refused.push(body);
				return {};
			},
			download: async () => false, dir, machine: "M", agents: [{ id: "claude", kind: "claude", command: "false", args: [], passEnv: [], env: {} }], policy, say: () => undefined, signal: stop.signal, retryMs: 10,
		});
		assert.ok(existsSync(victim));
		assert.equal((refused[0] as { outcome: { kind: string } }).outcome.kind, "failed");
	});
});

describe("那台机器上的 agent 没有额度", () => {
	const limit = JSON.stringify({ error: "rate_limit", info: { status: "rejected", resetsAt: 1_800_000_000 }, text: "You've hit your session limit" });
	const steps = [{ write: "half.txt", content: "一半\n" }];
	it("几时恢复一起交回来，做到一半的改动也在", async () => {
		const x = await setup({ env: { FAKE_LIMIT: limit } });
		const outcome = await x.side.executor.start(spec("r1", steps), recorder().hooks).result;
		assert.deepEqual(outcome.kind === "failed" && outcome.capacity, { resetAt: 1_800_000_000_000 });
		assert.equal(readFileSync(join(x.workspace, "half.txt"), "utf8"), "一半\n");
	});
	it("那边是旧版、不认识这一项：去掉再交，改动不丢", async () => {
		const x = await setup({ env: { FAKE_LIMIT: limit } });
		x.wire.before = (path, body) => {
			if (path.endsWith("/result") && body.outcome.capacity) throw Object.assign(new Error("不认识的字段"), { status: 400 });
		};
		const outcome = await x.side.executor.start(spec("r1", steps), recorder().hooks).result;
		assert.equal(outcome.kind, "failed");
		assert.equal(outcome.kind === "failed" && outcome.capacity, undefined);
		assert.equal(readFileSync(join(x.workspace, "half.txt"), "utf8"), "一半\n");
	});
});

describe("机器离开名单之后", () => {
	it("选了它的任务不悄悄换人做：执行端说清楚是哪台不在", async () => {
		const x = await setup();
		await x.post(x.own, "/runners/leave");
		const outcome = await x.side.executor.start(spec("r1", [{ write: "x.txt" }, { say: "ok" }]), recorder().hooks).result;
		assert.deepEqual(outcome, { kind: "failed", reason: `${AGENT} 所在的机器不再接活了：在那台机器上运行 tna runner 接回来，或者给这个任务换一个 agent` });
		assert.equal(existsSync(x.workspace), false);
		await x.stopRunner().catch(() => undefined);
	});

	test("编排器派活时还是点它的名，不退回默认 agent；配置里删掉的本机 agent 照旧退回默认", async () => {
		const list = [{ id: "codex", name: "Codex" }, { id: "claude", name: "Claude" }, { id: "claude-at-laptop", name: "Claude @ laptop", remote: true }];
		const h: Core = coreHarness({ agents: { default: "codex", list } } as unknown as HarnessOptions);
		await h.app.start();
		const dispatched = async (agent: string) => {
			const id = await h.delegate(`做一件事 ${agent}`);
			h.confirm(id, { executor: { agent } });
			list.splice(list.findIndex((a) => a.id === agent), 1);
			await h.idle();
			assert.ok(h.executor.specs.some((s) => s.taskId === id), JSON.stringify([h.task(id).state, h.task(id).failure, h.types(id)]));
			return h.executor.specs.find((s) => s.taskId === id)!.agent;
		};
		try {
			assert.equal(await dispatched("claude-at-laptop"), "claude-at-laptop");
			assert.equal(await dispatched("claude"), "codex");
		} finally {
			await h.close();
		}
	});
});
