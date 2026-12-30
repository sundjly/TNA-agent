/**
 * 接入的机器，全用真的走一遍：一台真的 TNA，另一个目录当「笔记本」——`tna login --pair`、`tna runner` 都是真的进程，
 * 任务从交办到送审经过真的编排器：笔记本上的 agent 写，常开那台上的 agent 复核。
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import type { AddressInfo } from "node:net";
import { createRelay } from "../src/tna/relay/server.ts";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { announce } from "../src/tna/cli/daemon.ts";
import { localToken, openHome } from "../src/tna/cli/home.ts";
import { startTna, type TnaRuntime } from "../src/tna/main.ts";
import { parseServerConfig } from "../src/tna/server-config.ts";

const CLI = resolve(import.meta.dirname, "../src/tna/cli.ts");
const FAKE = resolve(import.meta.dirname, "fixtures/fake-agent.mjs");
const me = userInfo().username;

describe("tna runner：笔记本上的 agent 接到常开的那台", () => {
	const dir = mkdtempSync(join(tmpdir(), "tna-runner-cli-"));
	const home = openHome({ TNA_HOME: join(dir, "home") });
	const laptop = { TNA_HOME: join(dir, "laptop"), HOME: join(dir, "laptop-user"), PATH: `${join(dir, "laptop-bin")}:${process.env.PATH}`, ANTHROPIC_API_KEY: "placeholder" };
	const source = join(dir, "shop");
	let runtime: TnaRuntime;
	let leave = () => {};
	let runner: ChildProcess | undefined;
	let said = "";

	const cli = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number; out: string; err: string }>((done) => {
		execFile(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
			cwd: source, env: { PATH: process.env.PATH, HOME: join(dir, "user"), TNA_HOME: home.dir, TNA_LANG: "zh", ...env }, encoding: "utf8", timeout: 90_000,
		}, (e, out, err) => done({ code: e ? Number(e.code ?? 1) : 0, out, err }));
	});
	const ok = async (args: string[], env: Record<string, string> = {}) => {
		const done = await cli(args, env);
		assert.equal(done.code, 0, `tna ${args.join(" ")}\n${done.out}${done.err}`);
		return done.out.trim();
	};
	const api = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(`${runtime.url}/api/v1${path}`, {
			method, headers: { authorization: `Bearer ${localToken(home)}`, "x-actor": me, ...(body === undefined ? {} : { "content-type": "application/json" }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		return { status: res.status, body: await res.json() as any };
	};
	const until = async (ready: () => boolean | Promise<boolean>, what: string) => {
		for (let i = 0; !(await ready()); i++) {
			assert.ok(i < 300, `${what}\n${said}`);
			await new Promise((r) => setTimeout(r, 100));
		}
	};

	before(async () => {
		mkdirSync(source);
		const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
		git("init", "-q", "-b", "main");
		writeFileSync(join(source, "package.json"), JSON.stringify({ name: "shop" }));
		git("add", "-A");
		git("commit", "-qm", "init");
		// 常开那台上只有一个 agent，每次都答「通过」：它只当复核的
		const reviewer = join(dir, "codex");
		writeFileSync(reviewer, `#!/bin/sh\nexport FAKE_STEPS='[{"say":"{\\"conclusion\\":\\"pass\\",\\"findings\\":[]}"}]'\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
		// 笔记本上只有一个假的 Claude Code：每次都写同一个文件
		const report = `\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "加了问候", changeGroups: [{ intent: "问候", summary: "新文件", files: ["hello.txt"] }] })}\n\`\`\``;
		mkdirSync(join(dir, "laptop-bin"));
		writeFileSync(join(dir, "laptop-bin/claude"), `#!/bin/sh
if [ "$1" = --version ]; then echo "9.9.9 (fake)"; exit; fi
FAKE_STEPS=${JSON.stringify(JSON.stringify([{ write: "hello.txt", content: "来自笔记本\n" }, { say: report }])).replaceAll("`", "\\`").replaceAll("$", "\\$")}
export FAKE_STEPS
exec "${process.execPath}" "${FAKE}" claude "$@"
`, { mode: 0o755 });
		runtime = await startTna(parseServerConfig({
			server: { port: 0 }, db: "tna.sqlite", auth: { mode: "demo", tokenEnv: "T", tenant: "local" },
			agents: { workspaceRoot: "ws", list: [{ id: "codex", kind: "codex", command: reviewer }] },
			models: { verifier: { different: [{ agent: "codex" }] } },
			tenants: [{ id: "local", admins: [me], projects: [{ id: "shop", name: "shop", owners: [me], repos: [{ id: "shop", name: "shop", source, checks: [] }], taskTypes: ["chore"], maxAutonomy: "L3", defaults: { budget: { timeMin: 30, costUsd: 5, interrupts: 5 }, autonomy: "L3" } }] }],
		}, { T: localToken(home) }, dir), () => {});
		leave = announce(home, runtime.url, "test");
		// 命令行只看这个文件在不在，不在就会去登记仓库
		writeFileSync(home.config, "");
	});

	after(async () => {
		runner?.kill("SIGKILL");
		leave();
		await runtime.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("中转没连上：说清楚怎么办，退出码不是 0；不用了是 0", async () => {
		// 只连本机一个没人听的端口
		const down = await cli(["remote", "relay", "http://127.0.0.1:1"]);
		assert.equal(down.code, 1, down.out + down.err);
		assert.match(down.out, /没有连上中转 127\.0\.0\.1:1：[^]*tna remote relay/);
		const json = await cli(["remote", "relay", "http://127.0.0.1:1", "--json"]);
		assert.deepEqual([json.code, JSON.parse(json.out).relay.state], [1, "failed"]);
		assert.equal((await cli(["remote"])).code, 0, "只是看一眼，不算出错");
		assert.match(await ok(["remote", "relay"]), /^手机访问开着/);
		assert.match(await ok(["remote", "set", "off"]), /^手机访问关着[^]*tna remote set network/);
	});

	test("中转是好的：换成别的走法、或只走中转，都是 0，不说地址写错了", async () => {
		const relay = createRelay({ webRoot: join(dir, "public") });
		await new Promise<void>((done) => relay.listen(0, "127.0.0.1", done));
		const url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
		try {
			assert.match(await ok(["remote", "relay", url]), /已连上中转/);
			const network = await cli(["remote", "set", "network"]);
			assert.equal(network.code, 0, network.out);
			assert.doesNotMatch(network.out, /写错了/);
			assert.match(await ok(["remote", "set", "relay"]), /已连上中转/);
		} finally {
			await cli(["remote", "relay"]);
			await cli(["remote", "set", "off"]);
			relay.close();
			relay.closeAllConnections();
		}
	});

	test("配对登录、接入、派活、送审、断开", async () => {
		// 没登录别处：说清楚先做什么
		const lonely = await cli(["runner"], laptop);
		assert.equal(lonely.code, 2, lonely.out + lonely.err);
		assert.match(lonely.err, /先接到常开的那台 TNA/);

		const on = await api("POST", "/remote", { mode: "proxy", url: "https://tna.example.com" });
		assert.equal(on.status, 200, JSON.stringify(on.body));
		const url = `http://127.0.0.1:${on.body.port}`;
		const pairing = await api("POST", "/devices/pairings");
		await ok(["login", url, "--pair", pairing.body.code], laptop);

		const open = async (...args: string[]) => {
			said = "";
			runner = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "runner", ...args], { env: { ...laptop, TNA_LANG: "zh" }, stdio: ["ignore", "pipe", "pipe"] });
			runner.stdout!.on("data", (chunk: Buffer) => { said += chunk; });
			runner.stderr!.on("data", (chunk: Buffer) => { said += chunk; });
			await until(() => said.includes("已接入"), "runner 没接上");
		};
		const exited = async () => {
			await until(() => runner!.exitCode !== null || runner!.signalCode !== null, "runner 没退出");
			return runner!.exitCode;
		};
		await open("--name", "laptop");
		// 用的是一份只能领活的凭证；登录还在这台电脑上，要说清楚
		assert.match(said, /这台电脑上还留着你的登录，能批准也能验收/);
		const own = join(laptop.TNA_HOME, "runner", "login.json");
		assert.equal(statSync(own).mode & 0o777, 0o600);
		const { credential } = JSON.parse(readFileSync(own, "utf8"));
		assert.equal((await fetch(`${url}/api/v1/inbox`, { headers: { authorization: `Bearer ${credential}` } })).status, 403);
		// 再开一个：说清楚，不抢活
		const twice = await cli(["runner", "--name", "laptop"], laptop);
		assert.equal(twice.code, 1);
		assert.match(twice.err, /已经开着一个 tna runner/);
		assert.match(said, /现在可以把活派给这台机器上的 Claude Code（在 TNA 里叫 claude-at-laptop）/);
		const agents = async () => ((await api("GET", "/me")).body.agents ?? []) as { id: string; name: string; offline?: boolean }[];
		assert.deepEqual((await agents()).map(({ id, name, offline }) => ({ id, name, offline })), [{ id: "codex", name: "codex", offline: undefined }, { id: "claude-at-laptop", name: "Claude Code @ laptop", offline: undefined }]);

		const { task } = JSON.parse(await ok(["delegate", "加一个问候文件", "hello.txt", "--kind", "task", "--project", "shop", "--json"]));
		const id = task.id.slice(5, 13);
		await ok(["wait", id, "--timeout", "30"]);
		await ok(["confirm", id, "--executor", JSON.stringify({ agent: "claude-at-laptop" })]);
		const ready = JSON.parse(await ok(["wait", id, "--timeout", "60", "--json"])).task;
		assert.equal(ready.state, "in_review", JSON.stringify(ready).slice(0, 2000));
		assert.equal(ready.verifier.conclusion, "pass", JSON.stringify(ready.verifier));
		// 写的是笔记本上的 agent，改动在这边看得到
		assert.match(await ok(["diff", id]), /^\+来自笔记本$/m);
		await ok(["diff", id, "--out", join(dir, "saved.patch")]);
		assert.equal(readFileSync(join(dir, "saved.patch"), "utf8"), (await cli(["diff", id])).out, "--out 存的是补丁本身");
		// 笔记本上的工作区带着仓库的历史（经真的命令行下载的），HEAD 就是仓库的那个提交
		const spaces = join(laptop.TNA_HOME, "runner", "workspaces");
		const [there] = readdirSync(spaces).filter((name) => !name.startsWith("."));
		assert.equal(execFileSync("git", ["-C", join(spaces, there!), "rev-parse", "HEAD"], { encoding: "utf8" }), execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }));
		assert.doesNotMatch(said, /没拿到/);
		assert.match(said, /开始：.*（claude）/);
		assert.match(said, /收工：/);

		// Ctrl-C：断开，名单里标成没连着
		runner!.kill("SIGINT");
		assert.equal(await exited(), 0, said);
		assert.match(said, /已断开。这台机器还留在可选的 agent 里/);
		await until(async () => (await agents()).find((a) => a.id === "claude-at-laptop")?.offline === true, "没标成没连着");
		assert.equal(await ok(["runner", "--leave"], laptop), "这台机器不再接活了，已经从可选的 agent 里拿掉");
		assert.deepEqual((await agents()).map((a) => a.id), ["codex"]);
		assert.equal(existsSync(own), false);

		// 只接活的电脑：不登录，一个配对码就够，电脑上从头到尾没有能批准的凭证
		await ok(["logout"], laptop);
		await open(url, "--pair", (await api("POST", "/devices/pairings")).body.code, "--name", "desk");
		assert.equal(existsSync(join(laptop.TNA_HOME, "remote.json")), false);
		assert.doesNotMatch(said, /还留着你的登录/);
		assert.ok((await agents()).some((a) => a.id === "claude-at-desk" && !a.offline));
		// 关掉终端窗口：和 Ctrl-C 一样收尾
		runner!.kill("SIGHUP");
		assert.equal(await exited(), 0, said);
		await open("--name", "desk");
		// 在那边移除这台设备：名单里没了，这边自己退出，说清楚
		const { devices } = (await api("GET", "/devices")).body as { devices: { id: string; platform: string }[] };
		const [device] = devices.filter((d) => d.platform === "runner");
		assert.equal((await api("POST", `/devices/${device!.id}/revoke`)).status, 200);
		assert.equal(await exited(), 1, said);
		assert.match(said, /那台不再认这台机器了/);
		assert.equal(existsSync(own), false);
		assert.deepEqual((await agents()).map((a) => a.id), ["codex"]);
	});
});
