/**
 * 真的把应用打开走一遍：向导 → 选仓库 → 自动登录 → 交办到验收 → 关窗后服务还在 → 深链 → 别处点来的配对链接先问人 → 配对连上第二台 → 断线重连 → 退出时收干净 → 再打开都还在。
 *
 * 用法：node scripts/smoke.js [--shots 目录] [--packaged 装好的可执行文件 [--sandboxed]]
 * --sandboxed：装好的应用得开着页面沙箱跑（Linux 上 .deb 带的 AppArmor 授权真的生效了），关着跑算失败。
 * 先跑过 scripts/prepare.js。脚本自己编译一份带 automation 标签的应用（automation.go），
 * 经 mygo-automation 看窗口、点菜单、在页面里跑脚本。Linux 上没有显示器时包一层：
 *   xvfb-run -a dbus-run-session -- node scripts/smoke.js
 * Windows 上没有 WSL，只走连接别处那一半。
 *
 * 发出去的安装包不带 automation，脚本看不到它的窗口。--packaged 只核对安装包本身：
 * 它用自己带的服务端和 Node 把本机服务跑起来，第二次启动交给第一个，退出时把服务停掉。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => {
	const at = args.indexOf(name);
	return at < 0 ? undefined : resolve(args.splice(at, 2)[1]);
};
const shots = flag("--shots");
const packaged = flag("--packaged");
const sandboxed = args.includes("--sandboxed");
const here = resolve(import.meta.dirname, "..");
const root = resolve(here, "../..");
const POSIX = process.platform !== "win32";
const exe = POSIX ? "" : ".exe";
const server = join(here, "resources/server");
const cli = join(server, "src/tna/cli.js");
const goArch = { x64: "amd64", arm64: "arm64" }[process.arch];
const bundledNode = join(here, "resources", `${process.platform}-${goArch}`, "runtime/node");
const dir = mkdtempSync(join(tmpdir(), "tna-desktop-"));
const step = (text) => console.log(`· ${text}`);
if (shots) mkdirSync(shots, { recursive: true });
assert.ok(existsSync(cli), "先跑 node scripts/prepare.js");
if (POSIX) assert.ok(existsSync(bundledNode), "先跑 node scripts/prepare.js：缺自带的 Node");

const build = join(here, "build/smoke");
mkdirSync(build, { recursive: true });
const app = packaged ?? join(build, `tna-desktop${exe}`);
const automation = join(build, `mygo-automation${exe}`);
if (!packaged) {
	step("编译带 automation 的应用");
	execFileSync("go", ["build", "-tags", "automation", "-o", app, "."], { cwd: here, stdio: "inherit" });
	execFileSync("go", ["build", "-o", automation, "github.com/egoist/mygo/plugins/automation/cmd/mygo-automation"], { cwd: here, stdio: "inherit" });
}

const freePort = () => new Promise((done) => {
	const probe = createServer().listen(0, "127.0.0.1", () => {
		const { port } = probe.address();
		probe.close(() => done(port));
	});
});
const until = async (what, check, ms = 45_000) => {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`等不到：${what}`);
		await new Promise((r) => setTimeout(r, 200));
	}
};

const repo = join(dir, "shop");
mkdirSync(repo);
const git = (...a) => execFileSync("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", ...a], { cwd: repo });
writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "shop", scripts: { test: "node --test" } }));
git("init", "-q", "-b", "main");
git("add", "-A");
git("commit", "-qm", "init");

// 只有一个假的 Claude Code：每次写同一个文件；当验证者时答复「通过」
const bin = join(dir, "bin");
mkdirSync(bin);
if (POSIX) {
	const report = `\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "加了问候", changeGroups: [{ intent: "问候", summary: "新文件", files: ["hello.txt"] }] })}\n\`\`\``;
	writeFileSync(join(bin, "steps.json"), JSON.stringify([{ write: "hello.txt", content: "hi\n" }, { say: report }]));
	writeFileSync(join(bin, "claude"), `#!/bin/sh
if [ "$1" = --version ]; then echo "9.9.9 (fake)"; exit; fi
case "$*" in *conclusion*) FAKE_STEPS='[{"say":"{\\"conclusion\\":\\"pass\\",\\"findings\\":[]}"}]';; *) FAKE_STEPS=$(cat "${join(bin, "steps.json")}");; esac
export FAKE_STEPS
exec "${process.execPath}" "${join(root, "tests/fixtures/fake-agent.mjs")}" claude "$@"
`);
	chmodSync(join(bin, "claude"), 0o755);
}
// 应用拿到的 PATH 里没有 agent，要靠登录 shell 才找得到：和从程序坞里启动一样
const homeDir = join(dir, "home");
mkdirSync(homeDir);
writeFileSync(join(homeDir, ".bash_profile"), `export PATH="${bin}:$PATH"\n`);
const pick = join(dir, "pick");
const save = join(dir, "save");
// 深链的确认框也点不了：要点的按钮名写进这个文件（没写就是取消），问过的话记在旁边的 .asked 里
const answer = join(dir, "answer");
// 三个系统上都是 Unix 套接字
const socket = join(dir, "app.sock");
const profile = join(dir, "profile");
const environment = (home) => ({
	...process.env, TNA_HOME: home, TNA_LANG: "en", ANTHROPIC_API_KEY: "placeholder", ...(POSIX ? { HOME: homeDir, SHELL: "/bin/bash" } : {}),
	// 装好的应用用它自己带的服务端和 Node；源码构建的指到 resources/ 里那一份
	...(packaged ? {} : {
		// 和装好的应用一样：服务器的网页调不了外壳
		MYGO_ENV: "production", MYGO_AUTOMATION: socket, MYGO_AUTOMATION_SESSION: `smoke-${process.pid}`,
		TNA_SERVER_DIR: server, TNA_SMOKE_PICK: pick, TNA_SMOKE_SAVE: save, TNA_SMOKE_ANSWER: answer, ...(POSIX ? { TNA_NODE: bundledNode } : {}),
	}),
});
/** 命令行用的也是应用自带的那个 Node */
const node = POSIX ? bundledNode : process.execPath;
const tna = (home, ...a) => {
	const done = spawnSync(node, ["--disable-warning=ExperimentalWarning", cli, ...a], { cwd: repo, encoding: "utf8", env: { ...environment(home), PATH: `${bin}${delimiter}${process.env.PATH}` }, timeout: 60_000 });
	assert.equal(done.status, 0, `tna ${a.join(" ")} → ${done.status}\n${done.stdout}${done.stderr}`);
	return done.stdout.trim();
};

const mine = join(dir, "mine");
let running;
/** 应用自己往标准错误里说的话：平时不看，出了事才翻出来 */
const errors = join(dir, "app.err");
const stderrOf = () => (process.env.DEBUG_SMOKE ? "inherit" : openSync(errors, "a"));
/** 出了事：让应用把每个 goroutine 正卡在哪儿说出来（Go 收到 SIGQUIT 会打印后退出），连同它之前说的一起给人看 */
const scene = async () => {
	const log = join(profile, "tna.log");
	if (existsSync(log)) console.error(`── tna.log ──\n${readFileSync(log, "utf8").split("\n").slice(-30).join("\n")}`);
	const alive = running && running.exitCode === null && running.signalCode === null;
	// 卡在系统库里的话 Go 自己的调用栈看不到：有 gdb 就先把每个线程停在哪儿问出来
	if (process.platform === "linux" && alive) {
		// 不去网上找调试符号：网页引擎的符号有几百兆，等不起
		const bt = spawnSync("sudo", ["-n", "gdb", "-p", String(running.pid), "-batch", "-iex", "set debuginfod enabled off", "-iex", "set pagination off", "-ex", "bt 80", "-ex", "info threads"], { encoding: "utf8", timeout: 60_000 });
		const lines = (bt.stdout ?? "").split("\n").filter((line) => /^(Thread|#|\*?\s+\d+\s)/.test(line));
		console.error(`── gdb：主线程停在哪儿 ──\n${lines.slice(0, 300).join("\n") || `没问出来（${bt.status ?? bt.signal ?? bt.error}）：${(bt.stderr ?? "").slice(-600)}`}`);
	}
	if (POSIX && alive) {
		running.kill("SIGQUIT");
		await Promise.race([running.exited, new Promise((r) => setTimeout(r, 5000))]);
	}
	if (existsSync(errors)) {
		const lines = readFileSync(errors, "utf8").split("\n");
		const at = lines.findIndex((line) => /^(SIG[A-Z]+: |fatal error: |panic: )/.test(line));
		const said = at < 0 ? lines : lines.slice(0, at);
		console.error(`── 应用的标准错误 ──\n${said.slice(-60).join("\n")}`);
		if (at >= 0) console.error(`── 每个 goroutine 停在哪儿 ──\n${lines.slice(at, at + 1500).join("\n")}`);
	}
};
/** 卡住了就早点说 */
const STEP_MS = 20_000;
const auto = (...a) => {
	const done = spawnSync(automation, a, { encoding: "utf8", env: environment(mine), timeout: STEP_MS });
	if (done.status !== 0) throw new Error(`mygo-automation ${a.join(" ").slice(0, 200)} → ${done.status} ${done.stderr || done.error}`);
	return done.stdout.trim();
};
const attempt = (...a) => {
	try {
		return auto(...a);
	} catch {
		return undefined;
	}
};
/** 刚开的窗口可能还没有地址 */
const windowsNow = () => (JSON.parse(attempt("windows", "--json") ?? '{"windows":[]}').windows ?? []).map((w) => ({ ...w, url: w.url ?? "", title: w.title ?? "" }));
/** 在某个窗口的页面里跑一段脚本；页面正在跳转时返回 undefined */
const run = (id, script) => {
	const out = attempt("eval", "--json", "--window", String(id), script);
	return out === undefined ? undefined : JSON.parse(out);
};
const text = (id) => run(id, "document.body.innerText") ?? "";
const seen = (id, what, ms) => until(`「${what}」`, () => text(id).includes(what), ms);
const press = (id, label) => assert.equal(run(id, `const b = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(label)}); b?.click(); return Boolean(b)`), true, `没有按钮：${label}`);
const submit = (id, value) => assert.equal(run(id, `const i = document.querySelector("input[name=target]"); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event("input", { bubbles: true })); i.form.requestSubmit(); return true`), true);
const trayTip = () => JSON.parse(attempt("trays", "--json") ?? '{"trays":[]}').trays?.[0]?.tooltip ?? "";
const shot = (id, name) => shots && attempt("screenshot", "--window", String(id), join(shots, `${name}.png`));
const open = async (...extra) => {
	running = spawn(app, [`--user-data-dir=${profile}`, ...extra], { env: environment(mine), stdio: ["ignore", "ignore", stderrOf()] });
	const exited = new Promise((done) => running.once("exit", done));
	running.exited = exited;
	await until("应用起来", () => attempt("open", "--socket", socket) !== undefined, 60_000);
	return until("第一个窗口", () => windowsNow()[0], 60_000);
};
/** 像系统那样把一条 tna:// 链接递给开着的应用：再启动一次，它交给第一个就退出 */
const hand = (link) => assert.equal(spawnSync(app, [`--user-data-dir=${profile}`, link], { env: environment(mine), timeout: 30_000 }).status, 0, "第二次启动把链接交给第一个就退出");
/** 深链的确认框到现在问过的话 */
const asked = () => (existsSync(`${answer}.asked`) ? readFileSync(`${answer}.asked`, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
const savedServers = () => (existsSync(join(profile, "settings.json")) ? JSON.parse(readFileSync(join(profile, "settings.json"), "utf8")).servers ?? [] : []);
/** 等一会儿再看：用来确认「什么都没发生」 */
const settle = () => new Promise((r) => setTimeout(r, 2000));
const quit = async () => {
	// macOS 的退出在应用菜单里
	auto("menu", ...(process.platform === "darwin" ? ["TNA"] : ["File"]), "Quit TNA");
	await Promise.race([running.exited, new Promise((_, no) => setTimeout(() => no(new Error("30 秒内没有退出")), 30_000))]);
	running = undefined;
};

if (packaged) {
	try {
		const launch = (...extra) => {
			const child = spawn(app, [`--user-data-dir=${profile}`, ...extra], { env: environment(mine), stdio: ["ignore", "ignore", stderrOf()] });
			child.exited = new Promise((done) => child.once("exit", done));
			return child;
		};
		const within = (what, promise, ms = 30_000) => Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error(`等不到：${what}`)), ms))]);
		if (POSIX) tna(mine, "add", repo);
		step("打开装好的应用");
		running = launch();
		await until("应用写下自己的设置", () => existsSync(join(profile, "settings.json")), 60_000);
		if (POSIX) {
			step("它用自己带的服务端和 Node 把本机服务跑起来");
			const { url } = await until("本机服务启动", () => existsSync(join(mine, "run.json")) && JSON.parse(readFileSync(join(mine, "run.json"), "utf8")), 90_000);
			assert.equal((await fetch(`${url}/auth/config`)).status, 200);
		}
		if (sandboxed) {
			step("页面沙箱开着：页面进程是包在 bwrap 里跑的");
			// 开着沙箱时，网页引擎把页面进程交给 bwrap 去起：应用的子进程里看得到它
			const wrapped = () => spawnSync("ps", ["-eo", "ppid=,args="], { encoding: "utf8" }).stdout.split("\n").some((line) => {
				const [, parent, command] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
				return Number(parent) === running.pid && /(^|\/)bwrap .*WebKitWebProcess/.test(command);
			});
			try {
				await until("包在 bwrap 里的页面进程", wrapped, 30_000);
			} catch (err) {
				const log = existsSync(join(profile, "tna.log")) ? readFileSync(join(profile, "tna.log"), "utf8") : "";
				throw new Error(/web sandbox off/.test(log) ? "应用是关着页面沙箱跑的：.deb 带的 AppArmor 授权没生效" : err.message);
			}
		}
		step("第二次启动：把链接交给第一个就退出");
		assert.equal(await within("第二次启动退出", launch("tna://open?to=%23%2Fpolicy").exited), 0);
		assert.equal(running.exitCode, null, "第一个还在");
		step("退出：本机服务一起停");
		running.kill();
		await within("退出", running.exited);
		running = undefined;
		if (POSIX) assert.equal(existsSync(join(mine, "run.json")), false, "本机服务已停");
		console.log("安装包走通了");
	} catch (err) {
		console.error(err);
		await scene();
		process.exitCode = 1;
	} finally {
		running?.kill("SIGKILL");
		if (POSIX && existsSync(join(mine, "run.json"))) spawnSync(node, [cli, "stop"], { env: environment(mine), timeout: 20_000 });
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
		} catch (err) {
			console.error(`临时目录没删掉：${err.message}`);
		}
	}
	process.exit();
}

let remote;
let relay;
let stranger;
let secondOrigin;
try {
	step("打开应用");
	const first = (await open()).id;
	await seen(first, "Choose a repository…");
	shot(first, "1-welcome");

	if (POSIX) {
		step("选一个不是 git 仓库的文件夹：说清楚，不卡住");
		const plain = join(dir, "plain");
		mkdirSync(plain);
		writeFileSync(pick, plain);
		press(first, "Choose a repository…");
		await seen(first, "Not a git repository");

		step("选仓库，自动启动并登录");
		writeFileSync(pick, repo);
		press(first, "Choose a repository…");
		await until("登录进去", () => run(first, `Boolean(document.querySelector("#view") && document.querySelector("#side"))`), 60_000);
		const base = new URL(windowsNow().find((w) => w.id === first).url).origin;
		assert.match(base, /^http:\/\/127\.0\.0\.1:/);
		await until("网页认出自己在桌面应用里", () => run(first, "document.documentElement.dataset.host") === "desktop");
		assert.equal(run(first, "globalThis.tnaHost.platform"), { darwin: "darwin", linux: "linux" }[process.platform]);
		assert.equal(run(first, `globalThis.mygo ? mygo.call("Shell.State").then(() => "called", () => "refused") : "refused"`), "refused", "网页调不了外壳的接口");
		assert.equal(run(first, `globalThis.mygo ? mygo.call("Shell.Act", "log", null).then(() => "called", () => "refused") : "refused"`), "refused", "网页调不了外壳的接口");

		step("交办 → 确认 → 独立验证 → 验收，托盘跟着变");
		assert.match(trayTip(), /Nothing is waiting for you/);
		const { task } = JSON.parse(tna(mine, "delegate", "加一个问候文件", "hello.txt", "--kind", "task", "--json"));
		const id = task.id.slice(5, 13);
		tna(mine, "wait", id, "--timeout", "30");
		await until("托盘显示待办", () => /1 waiting for you/.test(trayTip()));
		tna(mine, "confirm", id);
		tna(mine, "wait", id, "--timeout", "60");
		shot(first, "2-inbox");
		const { card } = JSON.parse(tna(mine, "review", id, "--json"));
		tna(mine, "accept", id, ...(card.mustInspect.length ? ["--inspected", card.mustInspect.join(",")] : []));
		await until("托盘清零", () => /Nothing is waiting for you/.test(trayTip()));

		step("关掉窗口：应用与服务都还在，深链把它带回来");
		// 窗口菜单里的「关闭」只有 Linux 和 Windows 有；macOS 上这一步靠人点红灯，脚本点不了
		if (process.platform === "linux") {
			auto("menu", "--window", String(first), "Window", "Close Window");
			await until("窗口藏起来", () => windowsNow().every((w) => !w.visible));
			assert.equal(running.exitCode, null, "应用还在");
		}
		assert.equal((await fetch(`${base}/auth/config`)).status, 200);
		hand("tna://open?to=%23%2Fpolicy");
		await until("深链把窗口带回来", () => {
			const w = windowsNow().find((w) => w.id === first);
			return w?.visible && w.url.endsWith("#/policy");
		});
	}

	step("别处点来的配对链接指着没连过的服务器：先问，取消就什么都不做");
	// 一台没见过的服务器：只数有没有人来敲门
	let knocks = 0;
	stranger = createHttpServer((_, res) => {
		knocks += 1;
		res.end("{}");
	});
	await new Promise((done) => stranger.listen(0, "127.0.0.1", done));
	const strange = `http://127.0.0.1:${stranger.address().port}`;
	const untouched = new Set(windowsNow().map((w) => w.id));
	hand(`tna://pair?${new URLSearchParams([["url", strange], ["code", "ABCDE-FGHJK"], ["name", "stranger"]])}`);
	await until("确认框问了一句", () => asked().length === 1);
	assert.equal(asked()[0].message, "Connect to this server?");
	assert.ok(asked()[0].detail.startsWith(`${strange}\nName given in the link: stranger\n`), asked()[0].detail);
	assert.deepEqual(asked()[0].buttons, ["Connect", "Cancel"]);
	await settle();
	assert.equal(knocks, 0, "没答应就不去探测");
	assert.deepEqual(savedServers(), [], "没答应就不记下");
	assert.deepEqual(windowsNow().map((w) => w.id).filter((id) => !untouched.has(id)), [], "没答应就不开窗口");

	step("用配对链接连上第二台");
	const other = join(dir, "other");
	const port = await freePort();
	if (POSIX) {
		tna(other, "add", repo, "--port", String(port));
		remote = spawn(node, [cli, "start", "--no-open"], { cwd: repo, env: { ...environment(other), PATH: `${bin}${delimiter}${process.env.PATH}` }, stdio: "ignore" });
		await until("第二台启动", () => fetch(`http://127.0.0.1:${port}/auth/config`).then((r) => r.ok, () => false));
	} else {
		// Windows 上 agent 跑不了，服务端本身可以：直接起生产入口给应用连
		remote = spawn(process.execPath, [join(here, "scripts/smoke-server.js"), String(port), dir], { stdio: "inherit" });
		// 端口先通，配对码后写：等文件，不等端口
		await until("第二台启动", () => existsSync(join(dir, "pairing.json")));
	}
	// 不在一个网络里的样子：第二台只连着中转，不开放端口
	if (POSIX) {
		const at = await freePort();
		relay = spawn(node, [cli, "relay", "serve", "--port", String(at)], { cwd: dir, env: environment(other), stdio: "ignore" });
		await until("中转启动", () => fetch(`http://127.0.0.1:${at}/healthz`).then((r) => r.ok, () => false));
		tna(other, "remote", "relay", `http://127.0.0.1:${at}`);
		tna(other, "remote", "set", "relay");
	}
	const { link: issued } = POSIX ? JSON.parse(tna(other, "device", "pair", "--yes", "--json")) : JSON.parse(readFileSync(join(dir, "pairing.json"), "utf8"));
	const link = issued.replace(/&n=[^&]*/, "&n=studio");
	const before = new Set(windowsNow().map((w) => w.id));
	const added = (what, ok = () => true) => until(what, () => windowsNow().find((w) => !before.has(w.id) && ok(w)));
	let small = first;
	if (POSIX) {
		auto("menu", "--window", String(first), "Servers", "Connect to another TNA…");
		small = (await added("「连接」小窗", (w) => w.title === "Connect to another TNA")).id;
		before.add(small);
		await seen(small, "Paste a pairing link");
		submit(small, "http://example.com");
		await seen(small, "Addresses on the public internet must use https");
		shot(small, "3-connect");
	}
	submit(small, link);
	const second = (await added("第二台的窗口", (w) => w.url.includes("/pair"))).id;
	await seen(second, "Connect to studio");
	shot(second, "4-pair");
	if (POSIX) assert.ok(!windowsNow().some((w) => w.id === small), "连上之后小窗收掉");
	press(second, "Connect");
	await until("第二台登录进去", () => run(second, `Boolean(document.querySelector("#side"))`));
	const me = run(second, `fetch("/api/v1/me").then((r) => r.json())`);
	assert.ok(me.device, "以设备身份登录");
	const secondWindow = windowsNow().find((w) => w.id === second);
	secondOrigin = new URL(secondWindow.url).origin;
	assert.notEqual(secondOrigin, `http://127.0.0.1:${port}`, "走的是本机转发，不是直接连");
	assert.equal(secondWindow.title, "studio — TNA");
	shot(second, "5-second");
	assert.equal(asked().length, 1, "人自己在应用里填的链接不用再问");

	step("别处点来的配对链接指着连过的服务器：带配对码的先问，不带的直接打开");
	// 第二台自己的地址（同一把钥匙），前面再塞一个没见过的，名字也另起一个：说的还是连过的那一台，多出来的不看
	const urls = await until("第二台记进设置", () => savedServers()[0]?.urls);
	assert.ok(urls.length > 0, "第二台是经隧道连的");
	const relink = (code) => `tna://pair?${new URLSearchParams([["url", strange], ...urls.map((u) => ["url", u]), ...(code ? [["code", code]] : []), ["name", "renamed"]])}`;
	const whereNow = () => windowsNow().find((w) => w.id === second)?.url ?? "";
	hand(relink("ABCDE-FGHJK"));
	await until("确认框问了第二句", () => asked().length === 2);
	assert.equal(asked()[1].message, "Sign in to studio again with the pairing code from this link?");
	assert.ok(!asked()[1].detail.includes(strange), "给人看的是记着的地址，不是链接里多出来的");
	assert.deepEqual(asked()[1].buttons, ["Continue", "Cancel"]);
	await settle();
	assert.ok(!whereNow().includes("/pair"), "没答应就不去配对页");
	assert.ok(run(second, `Boolean(document.querySelector("#side"))`), "没答应就还在原来的页面");
	writeFileSync(answer, "Continue");
	hand(relink("ABCDE-FGHJM"));
	// 配对页一打开就把地址里的配对码抹掉，所以认页面，不认地址
	await until("答应了就去配对页", () => whereNow().includes("/pair") && text(second).includes("Connect to studio"));
	assert.equal(asked().length, 3);
	hand(relink(""));
	await until("不带配对码：回到登录着的页面", () => !whereNow().includes("/pair") && run(second, `Boolean(document.querySelector("#side"))`));
	assert.equal(asked().length, 3, "连过的服务器、不带配对码：不问");
	assert.equal(savedServers().length, 1, "还是那一台，没有多记");
	assert.deepEqual(savedServers()[0].urls, urls, "链接改不了记着的地址");
	assert.equal(knocks, 0, "链接里多出来的地址没人去碰");
	assert.equal(windowsNow().find((w) => w.id === second).title, "studio — TNA", "链接里另起的名字不算数");

	step("页面下载东西：先问存到哪儿，取消就不下");
	const download = (name) => run(second, `const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["from the page"], { type: "text/plain" })); a.download = ${JSON.stringify(name)}; document.body.append(a); a.click(); a.remove(); return true`);
	const saved = join(dir, "kept", "report.txt");
	mkdirSync(join(dir, "kept"));
	writeFileSync(save, saved);
	assert.equal(download("report.txt"), true);
	await until("文件存到人选的地方", () => existsSync(saved) && readFileSync(saved, "utf8") === "from the page");
	if (POSIX) {
		// 人点了取消：哪儿都不存，「下载」文件夹里也没有
		writeFileSync(save, "");
		assert.equal(download("cancelled.txt"), true);
		await new Promise((done) => setTimeout(done, 2_000));
		assert.equal(existsSync(join(homeDir, "Downloads", "cancelled.txt")), false, "取消了还是下到了「下载」里");
		assert.equal(existsSync(join(homeDir, "Downloads", "report.txt")), false, "选了别处，「下载」里不该再有一份");
	}

	step("第二台断了：说清楚，恢复后自己连回去");
	if (POSIX) {
		remote.kill();
		await new Promise((r) => remote.once("exit", r));
		run(second, "location.reload()");
		await seen(second, "Can't reach studio");
		shot(second, "6-offline");
		remote = spawn(node, [cli, "start", "--no-open"], { cwd: repo, env: { ...environment(other), PATH: `${bin}${delimiter}${process.env.PATH}` }, stdio: "ignore" });
		await until("自己连回去", () => run(second, `Boolean(document.querySelector("#side"))`), 60_000);
	}

	step("退出：自己启动的服务一起停，别人的不碰");
	await quit();
	if (POSIX) assert.equal(existsSync(join(mine, "run.json")), false, "本机服务已停");
	assert.equal((await fetch(`http://127.0.0.1:${port}/auth/config`)).status, 200);

	step("再打开：记得连过哪里，不用重新配对");
	await open();
	const again = await until("第二台的窗口", () => windowsNow().find((w) => w.url.startsWith(secondOrigin) && run(w.id, `Boolean(document.querySelector("#side"))`)), 60_000);
	assert.ok(run(again.id, `fetch("/api/v1/me").then((r) => r.json())`).device);
	if (POSIX) await until("本机也自己启动了", () => existsSync(join(mine, "run.json")));
	await quit();
	console.log("桌面应用走通了");
} catch (err) {
	// 先说原因：后面取现场、清理都可能再出错
	console.error(err);
	for (const w of windowsNow()) {
		console.error(w.id, w.title, w.url, text(w.id).slice(0, 500));
		shot(w.id, `failed-${w.id}`);
	}
	await scene();
	process.exitCode = 1;
} finally {
	attempt("close");
	running?.kill();
	remote?.kill();
	relay?.kill();
	stranger?.close();
	if (POSIX && existsSync(join(mine, "run.json"))) spawnSync(node, [cli, "stop"], { env: environment(mine), timeout: 20_000 });
	await new Promise((r) => setTimeout(r, 1000));
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
	} catch (err) {
		// Windows 上网页引擎的后台进程放手慢：临时目录没删掉不算应用的错，也不能盖住真正的错误
		console.error(`临时目录没删掉：${err.message}`);
	}
}
