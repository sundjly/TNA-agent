#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/** `tna`：在仓库目录里运行就能交办任务；界面上能做的事，命令行里都有对应的命令。 */
import { execFile, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join, relative, resolve } from "node:path";
import { currentLang, resolveLang, setLang, ts } from "../../web/tna/i18n.js";
import { canScrub } from "./agents/claude.ts";
import { AgentModelClient } from "./agents/model-client.ts";
import { type DetectedAgent, detectAgents, KNOWN_AGENTS, olderThan } from "./agents/detect.ts";
import { AGENT_MARK } from "./agents/proc.ts";
import { findPi, KEY_PROVIDERS, qualified, savedKeys, saveKey } from "./agents/pi-keys.ts";
import { MIN_SBX, probeSandbox, type SandboxState } from "./agents/sandbox.ts";
import { type Call, fieldsOf, type Globals, parseCall, readInput, requireAll, typeName, UsageError, usage } from "./cli/args.ts";
import { ApiError, checkUrl, Client, forgetRemote, saveRemote, type Target, targetOf } from "./cli/client.ts";
import { AUTOMATIC, type Command, commands, daily, findCommand, grouped, inGroup, local } from "./cli/commands.ts";
import { announce, BACKGROUND, halt, launch, logTail, running } from "./cli/daemon.ts";
import { EXTRA, HANDLERS, memoryChanged, routed, taskChanged } from "./cli/daily.ts";
import { remoteFailed, VIEWS } from "./cli/views.ts";
import { addAgents, addPiModels, addPreview, addProject, createConfig, DEFAULT_PORT, type Home, localActor, localToken, needsPreview, openHome, projectAt, setSandbox, TOKEN_ENV } from "./cli/home.ts";
import { detectPreview, detectProject, gitRoot, hasCommits } from "./cli/project.ts";
import { bold, cyan, dim, generic, green, red, shortId, table, yellow } from "./cli/render.ts";
import type { TnaRuntime } from "./main.ts";
import type { ServerConfig } from "./server-config.ts";
import type { RemoteStatus } from "./devices/remote.ts";
import type { Task } from "./types.ts";

const ROOT = join(import.meta.dirname, "../..");
const env = process.env;
const NO_CONFIG = "还没有配置：在仓库目录里运行 tna 就会生成";
setLang(resolveLang(env.TNA_LANG, env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale));

const say = (line: string): void => console.log(ts(line));

/** 说清楚就行，不要堆栈 */
class Stop extends Error {
	readonly code: number;
	constructor(message: string, code = 1) {
		super(message);
		this.code = code;
	}
}

export const version = (): string => (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

async function loadConfig(home: Home): Promise<ServerConfig> {
	const { ConfigError, loadServerConfig } = await import("./server-config.ts");
	try {
		return loadServerConfig(home.config, { ...env, [TOKEN_ENV]: localToken(home) });
	} catch (err) {
		if (err instanceof ConfigError) throw new Stop(`${err.message}\n（${home.config}）`);
		throw err;
	}
}

const usable = (a: DetectedAgent): boolean => !a.outdated && a.signedIn !== false;

function noAgentHelp(found: DetectedAgent[]): string {
	const lines = found.map((a) => (a.outdated ? `${a.name} ${a.version} 太旧，至少要 ${a.minVersion}` : `${a.name} 还没登录：${ts(a.loginHint)}`));
	return ["没有找到能用的编码 agent。选一种，再运行一次 tna：", "  tna key openrouter    用自带的 pi：存一把 API 密钥就行，也可以用 anthropic、openai、google 等", "  开着 Ollama 或 LM Studio    pi 直接用本机的模型，不要密钥", `  装好并登录其中一个：${KNOWN_AGENTS.map((a) => a.name).join("、")}`, ...lines, "想先看看它是怎么回事：npx tna-cli try"].map((l) => ts(l)).join("\n");
}

/** 界面改动要能看到前后画面。命令是猜的：给人看过、点了头才写进配置，这里不运行它 */
async function proposePreview(home: Home, root: string, allowed: (command: string) => boolean): Promise<void> {
	const preview = needsPreview(home, root) ? detectPreview(root, allowed) : undefined;
	if (!preview) return;
	say(`认出了可以预览界面的命令：${preview.command}`);
	const { interactive, yes } = await import("./cli/daily.ts");
	if (!interactive()) return say("没有配置预览：在终端里运行 tna add 确认后写入配置");
	if (!await yes("配好后，界面改动会在任务的工作区里运行它并截取改动前后的画面。写进配置？")) return say("没有配置预览；界面改动会记为未验证");
	addPreview(home, root, preview);
	say(`已写入预览配置：${home.config}`);
}

/** 登记目录里的仓库；返回配置是否新建或改动 */
async function register(home: Home, dir: string | undefined, port: number, askPreview = false): Promise<void> {
	const root = gitRoot(resolve(dir ?? "."));
	if (dir !== undefined && !root) throw new Stop(`不是 git 仓库：${resolve(dir)}`);
	const fresh = !existsSync(home.config);
	if (!root) {
		if (fresh) throw new Stop("请在一个 git 仓库的目录里运行 tna，或者用 tna <仓库目录>");
		return;
	}
	if (!hasCommits(root)) throw new Stop("这个仓库还没有任何提交；先提交一次，agent 才有起点");
	const { PolicyEngine } = await import("../policy/engine.ts");
	const policy = PolicyEngine.fromYaml(readFileSync(join(ROOT, "config/policy.yaml"), "utf8"));
	const project = detectProject(root, policy);
	const propose = async () => {
		if (askPreview) await proposePreview(home, root, (command) => policy.evaluate({ tool: "bash", command }, { repo: project.name, team: "local" }).decision === "allow");
	};
	if (fresh) {
		const found = await detectAgents(home.keys);
		const agents = found.filter(usable);
		if (!agents.length) throw new Stop(noAgentHelp(found));
		createConfig(home, agents, project, port);
		say(`已生成配置：${home.config}`);
		say(`可用的 agent：${agents.map((a) => a.name).join("、")}`);
		const pi = agents.find((a) => a.pi)?.pi;
		if (pi) say(pi.ambient && agents.length > 1 ? `pi 用的是环境变量 ${pi.source}，按量计费：你选它时才会用到` : `pi 用的是 ${pi.provider}（${pi.source}）`);
	} else if (!addProject(home, project)) {
		if (askPreview) say(`这个仓库已经登记过了：${project.name}`);
		return propose();
	}
	say(`已登记仓库：${project.name}`);
	say(project.checks.length ? `自动验收命令：${project.checks.map((c) => c.command).join("、")}` : "没有认出测试命令：机器判据需要你在配置的 checks 里补上");
	if (project.setup) say(`每个任务的新工作区会先运行：${project.setup}`);
	await propose();
}

function openBrowser(url: string): void {
	const [command, ...args] = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
	execFile(command!, args, () => {});
}

/** 同一个端口上已经有一个本机 TNA：直接用它 */
async function alreadyRunning(url: string, token: string): Promise<boolean> {
	try {
		const res = await fetch(`${url}/api/v1/me`, { headers: { authorization: `Bearer ${token}`, "x-actor": encodeURIComponent(localActor()) }, signal: AbortSignal.timeout(1500) });
		return res.ok;
	} catch {
		return false;
	}
}

function untilSignal(runtime: Pick<TnaRuntime, "close">, note = "正在停止；没做完的任务下次启动会接着做（再按一次 Ctrl-C 强制退出）"): void {
	let stopping = false;
	const stop = () => {
		if (stopping) process.exit(1);
		stopping = true;
		say(note);
		setTimeout(() => process.exit(1), 15_000).unref();
		void runtime.close().then(() => process.exit(0), (err: unknown) => {
			console.error(ts(`关闭失败：${err instanceof Error ? err.message : String(err)}`));
			process.exit(1);
		});
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}

/** 令牌放在 # 后面：浏览器不会把它发给服务器，也就不会进访问日志 */
const signInLink = (url: string, token: string): string => `${url}/#login=${token}&actor=${encodeURIComponent(localActor())}`;

async function start(home: Home, dir: string | undefined, port: number, open: boolean): Promise<void> {
	const before = existsSync(home.config) ? readFileSync(home.config, "utf8") : undefined;
	const background = env[BACKGROUND] !== undefined;
	delete env[BACKGROUND];
	if (!background) await register(home, dir, port);
	const config = await loadConfig(home);
	const token = localToken(home);
	const link = (url: string) => signInLink(url, token);
	const known = `http://${config.listen.host}:${config.listen.port}`;
	if (config.listen.port && await alreadyRunning(known, token)) {
		say(`TNA 已经在运行：${known}`);
		if (readFileSync(home.config, "utf8") !== before) say("配置刚改过，要重启那个 TNA 才会生效：tna restart");
		console.log(link(known));
		if (open) openBrowser(link(known));
		return;
	}
	const { startTna } = await import("./main.ts");
	let runtime: TnaRuntime;
	try {
		runtime = await startTna(config, () => {});
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Stop(`端口 ${config.listen.port} 被别的程序占用：在 ${home.config} 里换一个 server.port`);
		throw err;
	}
	const leave = announce(home, runtime.url, version());
	process.on("exit", leave);
	untilSignal(runtime);
	if (background) return say(`TNA 已启动：${runtime.url}`);
	console.log(bold(`\n  TNA ${version()}`));
	console.log(`  ${cyan(link(runtime.url))}\n`);
	say("在浏览器里交办任务，或另开一个终端运行 tna delegate \"…\"。你验收后才会推出分支。按 Ctrl-C 停止。");
	if (!config.agents?.sandbox && (await probeSandbox(olderThan)).state === "ready") say("这台机器装了 Docker Sandboxes：运行 tna sandbox on，agent 就在各自的微型虚拟机里干活");
	if (open) openBrowser(link(runtime.url));
}

async function serve(file: string): Promise<void> {
	const { ConfigError, loadServerConfig } = await import("./server-config.ts");
	const { startTna } = await import("./main.ts");
	try {
		const runtime = await startTna(loadServerConfig(file));
		say(`TNA 已启动：${runtime.url}`);
		untilSignal(runtime);
	} catch (err) {
		if (err instanceof ConfigError) throw new Stop(err.message);
		throw err;
	}
}

async function doctor(home: Home, options: { probe: boolean; fix: boolean }): Promise<boolean> {
	let ok = true;
	const line = (state: "ok" | "warn" | "bad", text: string) => {
		if (state === "bad") ok = false;
		console.log(`${state === "ok" ? green("✓") : state === "warn" ? yellow("!") : red("✗")} ${ts(text)}`);
	};
	const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
	line(major > 22 || (major === 22 && minor >= 19) ? "ok" : "bad", `Node.js ${process.versions.node}（至少要 22.19）`);
	const git = await new Promise<string | undefined>((done) => execFile("git", ["--version"], (err, out) => done(err ? undefined : out.trim())));
	line(git ? "ok" : "bad", git ?? "没有找到 git");
	const found = await detectAgents(home.keys);
	for (const a of found) {
		if (a.outdated) line("warn", `${a.name} ${a.version} 太旧，至少要 ${a.minVersion}`);
		else if (a.signedIn === false) line("warn", `${a.name} 还没登录：${ts(a.loginHint)}`);
		else if (a.pi) line("ok", `自带的 pi：${a.pi.provider}（${a.pi.source}）`);
		else line("ok", `${a.name} ${a.version ?? ""}`.trim());
	}
	if (!found.some((a) => a.pi)) line("ok", "自带的 pi 还没有模型可用（可选）：运行 tna key openrouter 存一把密钥，或开着 Ollama");
	if (!found.some(usable)) line("bad", "没有能用的编码 agent");
	const isolation = await probeSandbox(olderThan);
	if (isolation.state === "ready" || isolation.state === "missing") line("ok", isolation.state === "ready" ? sandboxLine(isolation) : "没有装 Docker Sandboxes（可选）：agent 直接在本机运行，靠策略拦截");
	else line("warn", sandboxLine(isolation));
	if (!existsSync(home.config)) {
		line("warn", NO_CONFIG);
		return ok;
	}
	if (options.fix) {
		const added = addAgents(home, found.filter(usable));
		if (added.length) line("ok", `加进配置：${added.join("、")}`);
	}
	try {
		const config = await loadConfig(home);
		line("ok", `配置可用：${home.config}`);
		if (config.agents?.sandbox && isolation.state !== "ready") line("bad", "配置里开了沙箱，但 sbx 现在用不了：任务会失败；修好它，或运行 tna sandbox off");
		const projects = config.tenants.flatMap((t) => t.projects);
		for (const p of projects) for (const r of p.repos) line(r.checks.length ? "ok" : "warn", r.checks.length ? `仓库 ${r.name}：${r.checks.map((c) => c.command).join("、")}` : `仓库 ${r.name} 没有自动验收命令，每次都要你自己判断`);
		const keyed = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].find((name) => env[name]);
		if (keyed && !canScrub() && config.agents?.list.some((a) => a.kind === "claude")) line("warn", `agent 执行的命令读得到环境变量 ${keyed}：改用 claude 的 /login，或在 Linux 上安装 bubblewrap`);
		const pi = found.find((a) => a.pi)?.pi;
		if (pi?.ambient && !config.agents?.sandbox && config.agents?.list.some((a) => a.kind === "pi")) line("warn", `agent 执行的命令可能读到 TNA 进程的环境变量 ${pi.source}：用 tna key 存进文件，策略会拦住读取；要彻底隔开就 tna sandbox on`);
		if (options.probe) {
			await Promise.all((config.agents?.list ?? []).map(async (agent) => {
				const started = Date.now();
				try {
					const model = agent.fastModel ?? agent.model;
					await new AgentModelClient(agent, model).complete({ system: "Reply with exactly: ok", user: "ping", maxTokens: 16, timeoutMs: 90_000 });
					line("ok", `${agent.name ?? agent.id} 答复正常（${((Date.now() - started) / 1000).toFixed(1)} 秒）`);
				} catch (err) {
					line("bad", `${agent.name ?? agent.id} 用不了：${err instanceof Error ? err.message : String(err)}`);
				}
			}));
		}
	} catch (err) {
		line("bad", err instanceof Error ? err.message : String(err));
	}
	return ok;
}

// ───────────────────────────── pi 的密钥 ─────────────────────────────

async function readSecret(name: string): Promise<string> {
	if (!process.stdin.isTTY) return readInput("-").trim();
	const { createInterface } = await import("node:readline/promises");
	const { Writable } = await import("node:stream");
	// 不回显
	const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_chunk, _enc, done) => done() }), terminal: true });
	process.stdout.write(ts(`粘贴 ${name} 的 API 密钥（不会显示）：`));
	try {
		return (await rl.question("")).trim();
	} finally {
		rl.close();
		console.log();
	}
}

async function key(home: Home, id: string | undefined, options: { token?: string; remove: boolean }): Promise<number> {
	const saved = savedKeys(home.keys);
	if (id === undefined) {
		console.log(table(KEY_PROVIDERS.map((p) => [`  ${p.id}`, p.name, saved[p.id] ? green(ts("已存")) : p.env.find((e) => env[e]) ?? dim("—")])));
		const pi = await findPi(home.keys);
		say(pi ? `pi 现在用 ${pi.provider}（${pi.source}），默认模型 ${pi.tuning.model}` : "pi 还没有模型可用：tna key openrouter，或开着 Ollama");
		return 0;
	}
	const provider = KEY_PROVIDERS.find((p) => p.id === id);
	if (!provider) throw new UsageError(`不认识的服务商：${id}；可以用的有 ${KEY_PROVIDERS.map((p) => p.id).join("、")}`);
	if (options.remove) {
		if (!saved[id]) return say(`没有存过 ${provider.name} 的密钥`), 0;
		saveKey(home.keys, id, undefined);
		return say(`已删掉 ${provider.name} 的密钥`), 0;
	}
	const text = options.token === undefined ? await readSecret(provider.name) : options.token === "-" ? readInput("-").trim() : options.token;
	if (!/^\S{8,}$/.test(text)) throw new Stop("这不像一把密钥");
	saveKey(home.keys, id, text);
	const tuning = qualified(id, provider.tuning);
	say("正在用它问模型一句话…");
	try {
		await new AgentModelClient({ id: "pi", name: "pi", kind: "pi", command: "pi", args: [], passEnv: [], env: {}, keyFile: home.keys }, tuning.fastModel ?? tuning.model).complete({ system: "Reply with exactly: ok", user: "ping", timeoutMs: 60_000 });
	} catch (err) {
		// 不留下一把用不了的
		saveKey(home.keys, id, saved[id]?.key);
		throw new Stop(`没有存：${err instanceof Error ? err.message : String(err)}`);
	}
	say(`存好了，只有你能读：${home.keys}`);
	if (!existsSync(home.config)) return say("到你的 git 仓库目录里运行 tna 就能开始"), 0;
	if (!addPiModels(home, tuning)) addAgents(home, (await detectAgents(home.keys)).filter((a) => a.pi));
	say(`pi 可以用了，模型有 ${[tuning.model, ...(tuning.models ?? [])].join("、")}`);
	if (running(home)) say("运行 tna restart 后生效");
	return 0;
}

// ───────────────────────────── 沙箱 ─────────────────────────────

function sandboxLine(found: SandboxState): string {
	if (found.state === "ready") return `Docker Sandboxes 可用（sbx ${found.version}）`;
	if (found.state === "old") return `sbx ${found.version} 太旧，至少要 ${MIN_SBX}`;
	if (found.state === "broken") return `装了 sbx，但现在用不了：${found.reason}`;
	return "没有找到 sbx。安装方法：https://docs.docker.com/sandboxes";
}

async function sandbox(home: Home, mode: string | undefined): Promise<number> {
	if (mode !== undefined && mode !== "on" && mode !== "off") throw new UsageError("用法：tna sandbox [on|off]");
	if (!existsSync(home.config)) throw new Stop(NO_CONFIG);
	const found = await probeSandbox(olderThan);
	if (mode === undefined) {
		const on = (await loadConfig(home)).agents?.sandbox === "sbx";
		say(on ? "已开启：agent 与验收命令都在 Docker Sandboxes 里运行" : "没有开启：agent 直接在这台机器上运行，靠策略拦截");
		say(sandboxLine(found));
		return on && found.state !== "ready" ? 1 : 0;
	}
	if (mode === "on" && found.state !== "ready") throw new Stop(sandboxLine(found));
	const before = readFileSync(home.config, "utf8");
	setSandbox(home, mode === "on");
	try {
		await loadConfig(home);
	} catch (err) {
		// 比如某个 agent 没有现成的沙箱模板：不留下一份启动不了的配置
		writeFileSync(home.config, before);
		throw err;
	}
	say(mode === "on" ? "已开启。沙箱里读不到你在本机的登录，模型的凭证要单独交给 Docker 保管一次，例如：" : "已关闭");
	if (mode === "on") console.log("  sbx secret set anthropic\n  sbx secret set openai --oauth");
	if (running(home)) say("运行 tna restart 后生效");
	return 0;
}

// ───────────────────────────── 本机的起停 ─────────────────────────────

async function bringUp(home: Home): Promise<string> {
	const run = running(home);
	if (run) return run.url;
	const config = await loadConfig(home);
	const known = `http://${config.listen.host}:${config.listen.port}`;
	if (config.listen.port && await alreadyRunning(known, localToken(home))) return known;
	console.error(dim(ts("正在后台启动 TNA；用 tna stop 停止")));
	return (await launch(home, import.meta.filename).catch((err: Error) => { throw new Stop(`没有启动成功：${err.message}`); })).url;
}

/** 本机命令：没在运行就先在后台启动；还没有配置就先把当前仓库登记进来 */
async function localUrl(home: Home): Promise<string> {
	if (!existsSync(home.config)) await register(home, undefined, DEFAULT_PORT);
	return bringUp(home);
}

async function status(home: Home, json: boolean): Promise<number> {
	const target = targetOf(home, env, () => running(home)?.url ?? "");
	const run = running(home);
	const up = target.where !== "local" || run !== undefined;
	const info = { where: target.where, url: target.url || undefined, running: up, ...(target.where === "local" ? { pid: run?.pid, version: run?.version, home: home.dir } : {}),
		// 登录了团队服务器时，桌面应用仍要知道本机这份的情况
		local: { running: run !== undefined, url: run?.url, version: run?.version, configured: existsSync(home.config) } };
	if (json) console.log(JSON.stringify(info, null, 2));
	else if (target.where === "local") {
		say(run ? `在运行：${run.url}（进程 ${run.pid}，${run.version}）` : "没有在运行：tna up 在后台启动");
		if (run && run.version !== version()) say(`运行的是 ${run.version}，装的是 ${version()}：tna restart 换过去`);
	} else say(`连的是 ${target.url}${target.where === "env" ? "（用环境变量里的访问令牌）" : ""}`);
	return up ? 0 : 1;
}

// ───────────────────────────── 帮助 ─────────────────────────────

const lines = (list: readonly Command[]): string => table(list.map((c) => [`  ${usage(c)}`, ts(c.help)]));

function help(words: string[], all = false): number {
	const found = findCommand(words);
	const group = words.length ? inGroup(words.join(" ")) : [];
	if (found && !found.rest.length) {
		const { command } = found;
		console.log(`${bold(usage(command))}\n${ts(command.help)}`);
		const positional = new Set(command.args.map((a) => a.field));
		const flags = fieldsOf(command).filter((f) => !positional.has(f.name) && !AUTOMATIC.has(f.name));
		if (flags.length) console.log(`\n${table(flags.map((f) => [`  --${f.flag} ${typeName(f.json) && `<${typeName(f.json)}>`}`, f.required && !HANDLERS[command.name] ? ts("必填") : ""]))}`);
		if (command.route) console.log(dim(`\n${ts("所有命令都能加 --json（原样输出）、--out <文件>；长文本与 JSON 可以用 --<字段>-file <文件|-> 给，整个请求体可以用 --data")}\n${command.route}`));
	}
	if (group.length) console.log(`${found ? "\n" : ""}${lines(group)}`);
	if (found || group.length) return 0;
	if (words.length) return console.error(ts(`没有这个命令：${words.join(" ")}`)), 2;
	if (!all) {
		// 第一次看到的人只需要知道从哪下手；一屏放得下
		const part = (title: string, rows: [string, string][]) => `${bold(ts(title))}\n${table(rows.map(([use, text]) => [`  ${use}`, ts(text)]))}`;
		console.log([
			`${bold("TNA")} ${version()}`,
			part("你睡觉时，让陌生人用你的产品（要有 Claude Code）", [["tna tonight", "几个没见过它的 agent 来用，撞到的毛病当晚修好"], ["tna morning", "早上看原来和现在，留或扔"]]),
			part("查测试靠不靠得住（不用账号和配置，不动你的文件）", [["tna check", "测试是通过了，但有没有改测试凑绿、哪些行没人看守"], ["tna check --history", "在过去的提交里查同样的问题"], ["tna guard", "Claude Code 每次说做完时自动查一遍"]]),
			part("试一试，再用完整的 TNA 派活", [["tna try", "示例仓库里练一遍，不用登录"], ["tna", "在仓库里启动并打开浏览器；也可以写 tna start"], ["tna delegate <text>", "交办一件事"], ["tna inbox", "现在需要你处理的事"], ["tna review <id>", "看审阅卡"], ["tna accept <id>", "验收成果"]]),
			ts("tna help --all 列出全部命令，tna help <名字> 看细节"),
		].join("\n\n"));
		return 0;
	}
	const groups = new Map<string, Command[]>();
	for (const c of grouped) {
		const name = c.name.split(" ")[0]!;
		groups.set(name, [...(groups.get(name) ?? []), c]);
	}
	console.log(`${bold("TNA")} ${version()}\n\n${ts("在 git 仓库目录里运行 tna 就能开始。")}\n\n${bold(ts("每天用的"))}\n${lines(daily)}\n\n${bold(ts("本机与连接"))}\n${lines(local)}\n\n${bold(ts("其余功能（tna help <名字> 看细节）"))}`);
	console.log(table([...groups].map(([name, list]) => [`  ${name}`, list.length === 1 ? ts(list[0]!.help) : list.map((c) => c.name.slice(name.length + 1)).filter(Boolean).join("  ")])));
	say("\n任务编号可以只写前几位。配置、数据库和工作区都在 ~/.tna（可用 TNA_HOME 改）。");
	return 0;
}

// ───────────────────────────── 接口命令 ─────────────────────────────

const SHORT = /^(?:task_)?([0-9a-f]{4,19})$/;
/** 列表里显示的是短编号，照着敲就要能用 */
async function fullId(client: Client, text: string): Promise<string> {
	const prefix = SHORT.exec(text)?.[1];
	if (!prefix) return text;
	const hits = new Set<string>();
	for (let before: string | undefined, page = 0; page < 20; page++) {
		const out = await client.json("GET", "/tasks", { query: { limit: "200", ...(before ? { before } : {}) } }) as { tasks: { id: string }[]; next?: string };
		for (const t of out.tasks) if (t.id.startsWith(`task_${prefix}`)) hits.add(t.id);
		before = out.next;
		if (!before) break;
	}
	if (hits.size > 1) throw new UsageError(`有 ${hits.size} 个任务以 ${text} 开头，请多写几位`);
	return [...hits][0] ?? text;
}

async function output(res: Response, globals: Globals, wrote: boolean, name: string): Promise<number> {
	const isJson = (res.headers.get("content-type") ?? "").startsWith("application/json");
	if (globals.out !== undefined) {
		const { createWriteStream } = await import("node:fs");
		// 导出里有全部数据：只给自己读
		await pipeline(res.body as unknown as Readable, createWriteStream(resolve(globals.out), { mode: 0o600 }));
		say(`已写入 ${resolve(globals.out)}`);
		return 0;
	}
	if (isJson) {
		const value = await res.json() as Parameters<typeof generic>[0];
		// 中转没连上就不算成：脚本里接着配对只会得到一个连不上的码
		const code = wrote && name.startsWith("remote ") && remoteFailed(name, value as unknown as RemoteStatus) ? 1 : 0;
		console.log(globals.json ? JSON.stringify(value, null, 2) : readable(value, wrote, name));
		return code;
	}
	if (process.stdout.isTTY && res.headers.get("content-type")?.startsWith("image/")) throw new UsageError("这是一张图片，请用 --out <文件> 保存");
	for await (const chunk of res.body!) if (!process.stdout.write(chunk as Uint8Array)) await new Promise((done) => process.stdout.once("drain", done));
	return 0;
}

function readable(value: Parameters<typeof generic>[0], wrote: boolean, name: string): string {
	if (name === "message reassign") {
		const out = value as unknown as Parameters<typeof routed>[0];
		return [routed(out), ...(out.task ? [`→ ${cyan(`tna show ${shortId(out.task.id)}`)}`] : [])].join("\n");
	}
	const view = VIEWS[name];
	if (view) return view(value as never);
	// 写成了却打印「（没有）」，像是没成
	if (wrote && value !== null && typeof value === "object" && Object.keys(value).length === 0) return ts("完成");
	if (wrote && Object.keys(value as object).join() === "memory") return memoryChanged((value as unknown as { memory: Parameters<typeof memoryChanged>[0] }).memory);
	const { task, ...rest } = (value ?? {}) as unknown as { task?: Task } & { [key: string]: Parameters<typeof generic>[0] };
	if (task?.id === undefined || task.enteredAt === undefined) return generic(value);
	// 留言编号之类的，撤回时要用
	return [taskChanged(task), ...(Object.keys(rest).length ? [generic(rest)] : [])].join("\n");
}

async function invoke(command: Command, call: Call & { globals: Globals; given: ReadonlySet<string> }, home: Home): Promise<number> {
	const target = targetOf(home, env, () => "");
	const client = new Client(target.url ? target : { ...target, url: await localUrl(home) }, home);
	const [method = "", path = ""] = (command.route ?? " /tasks/:id").split(" ");
	for (const at of [call.params, call.body] as Record<string, unknown>[]) for (const key of ["id", "taskId", "into"]) {
		if (typeof at[key] === "string" && (key !== "id" || path.startsWith("/tasks/:id"))) at[key] = await fullId(client, at[key]);
	}
	const handler = HANDLERS[command.name];
	if (handler) {
		return (await handler({
			client, call,
			project: () => {
				const root = target.where === "local" && gitRoot(process.cwd());
				if (!root) return undefined;
				const project = projectAt(home, root);
				if (!project) throw new Stop("这个仓库还没有登记：先运行 tna add，再运行 tna restart；或者用 --project 指定项目");
				return project;
			},
		})) ?? 0;
	}
	const route = fieldsOf(command);
	// 以当前版本为准：别人刚改过也只是拿到最新的，服务端仍会核对状态是否允许
	if (!call.given.has("expectedVersion") && route.some((f) => f.name === "expectedVersion") && call.params.id) {
		call.body.expectedVersion = ((await client.json("GET", `/tasks/${encodeURIComponent(call.params.id)}`)) as { task: { version: number } }).task.version;
	}
	const url = path.replace(/:([A-Za-z]+)/g, (_, name: string) => encodeURIComponent(call.params[name]!));
	const hasBody = route.some((f) => f.at === "body");
	return await output(await client.send(method, url, { query: call.query, ...(hasBody ? { body: call.body } : {}) }), call.globals, method !== "GET", command.name);
}

// ───────────────────────────── 入口 ─────────────────────────────

/** 本机命令各自的旗标；skill 里教的命令也按它核对（tests/tna-skill-files.test.ts） */
export const LOCAL_FLAGS: Record<string, Record<string, { type: "string" | "boolean"; multiple?: true }>> = {
	try: { port: { type: "string" }, open: { type: "boolean" } }, start: { port: { type: "string" }, open: { type: "boolean" } }, up: { port: { type: "string" } }, restart: { port: { type: "string" } }, add: { port: { type: "string" } },
	doctor: { probe: { type: "boolean" }, fix: { type: "boolean" } }, logs: { lines: { type: "string" } }, login: { token: { type: "string" }, pair: { type: "string" }, sessions: { type: "boolean" } },
	key: { token: { type: "string" }, remove: { type: "boolean" } },
	check: { base: { type: "string" }, command: { type: "string", multiple: true }, seconds: { type: "string" }, "for-agent": { type: "boolean" }, hook: { type: "boolean" }, ask: { type: "boolean" }, demo: { type: "boolean" }, history: { type: "boolean" }, strict: { type: "boolean" }, stats: { type: "boolean" }, days: { type: "string" }, ok: { type: "string" }, trust: { type: "string" }, untrust: { type: "string" } }, receipt: { md: { type: "boolean" } }, "receipt verify": { rerun: { type: "boolean" }, seconds: { type: "string" } }, decided: { base: { type: "string" }, asked: { type: "string" }, model: { type: "string" }, "for-agent": { type: "boolean" }, keep: { type: "string" }, change: { type: "string", multiple: true } }, tonight: { people: { type: "string" }, fixes: { type: "string" }, usd: { type: "string" }, model: { type: "string" } }, morning: { open: { type: "boolean" } }, guard: { off: { type: "boolean" }, strict: { type: "boolean" }, ask: { type: "boolean" }, "no-prompts": { type: "boolean" }, "no-memory": { type: "boolean" }, "no-skills": { type: "boolean" }, "no-strict": { type: "boolean" }, "no-ask": { type: "boolean" } }, skills: { off: { type: "boolean" } }, help: { all: { type: "boolean" } },
	"relay serve": { port: { type: "string" }, host: { type: "string" } }, "relay deploy": { domain: { type: "string" } },
	runner: { leave: { type: "boolean" }, name: { type: "string" }, pair: { type: "string" } },
};

/** 退出码：0 没有问题，1 有要回头看的，2 没有查成 */
async function runCheck(dir: string, globals: Globals): Promise<number> {
	if (globals.hook === true) {
		let input: Record<string, unknown>;
		try {
			input = (JSON.parse(readInput("-")) ?? {}) as Record<string, unknown>;
		} catch {
			input = {};
		}
		// 提问钩子：不加载查测试的那一套，什么都不打印
		if (input.hook_event_name === "UserPromptSubmit") {
			try {
				(await import("./cli/ledger.ts")).onPrompt(input, env);
			} catch {
				// 记不下来不能挡住人提问
			}
			return 0;
		}
		if (input.hook_event_name === "SessionStart") {
			try {
				const { onSessionStart, SESSION_BUDGET_MS } = await import("./cli/session-start.ts");
				// 哪一步卡住了都不能让会话一直等
				setTimeout(() => process.exit(0), Math.max(0, SESSION_BUDGET_MS + 200 - process.uptime() * 1000)).unref();
				const answer = await onSessionStart(input, async () => (await import("./cli/guard.ts")).hookCommand(version()).replace(/ check --hook$/, ""), env);
				if (answer) console.log(JSON.stringify(answer));
			} catch {
				// 带不上记忆不能耽误开会话
			}
			return 0;
		}
		const { onStop } = await import("./cli/guard.ts");
		const answer = await onStop(input, env, globals.strict === true, globals.ask === true ? async ({ root: dir, session, said, expectations }) => {
			const { decided, decidedModel, forAgent } = await import("./cli/decided.ts");
			const { askedLately } = await import("./cli/ledger.ts");
			const self = (await import("./cli/guard.ts")).hookCommand(version()).replace(/ check --hook$/, "");
			const asked = askedLately(dir, session);
			const report = await decided(dir, { once: true, model: () => decidedModel(openHome().keys), ...(asked ? { asked } : {}), ...(said ? { said } : {}), expectations });
			return report.decisions.length ? forAgent(report, self) : "";
		} : undefined);
		if (answer) console.log(JSON.stringify(answer));
		return 0;
	}
	if (globals.stats === true) {
		const days = globals.days === undefined ? 30 : Number(globals.days);
		if (!(Number.isInteger(days) && days > 0 && days <= 3650)) throw new UsageError("--days 要是 1 到 3650 之间的整数");
		const root = gitRoot(dir);
		if (!root) throw new Stop("请在一个 git 仓库的目录里运行", 2);
		const { renderStats, stats } = await import("./cli/ledger.ts");
		const { invokedAs } = await import("./cli/check.ts");
		const found = stats(root, days);
		console.log(globals.json ? JSON.stringify(found, null, 2) : renderStats(found, invokedAs()));
		return 0;
	}
	const { approvalBlock, check, CheckProblem, demoRepo, exitCode, forAgent, invokedAs, progress, publish, render, retake, settle, verdict } = await import("./cli/check.ts");
	const { readSeen, remember } = await import("./cli/guard.ts");
	const seconds = globals.seconds === undefined ? undefined : Number(globals.seconds);
	if (seconds !== undefined && !(seconds > 0 && seconds <= 480)) throw new UsageError("--seconds 要在 1 到 480 之间");
	if (globals.history === true) {
		const { renderHistory, scanHistory } = await import("./cli/history.ts");
		try {
			const history = scanHistory(dir);
			console.log(globals.json ? JSON.stringify(history, null, 2) : renderHistory(history, invokedAs()));
			return 0;
		} catch (err) {
			throw err instanceof CheckProblem ? new Stop(err.message, 2) : err;
		}
	}
	const [why, rule, unrule] = [globals.ok, globals.trust, globals.untrust].map((v) => (v === undefined ? undefined : String(v).trim()));
	if ([why, rule, unrule].some((v) => v !== undefined)) {
		if (globals.json || globals["for-agent"] || globals.demo || (why === undefined) === (rule === undefined && unrule === undefined) || why === "") throw new UsageError("用法：tna check --ok \"为什么\"，或者单独用 --trust、--untrust");
		const { needTerminal, trust, untrust } = await import("./cli/approve.ts");
		try {
			needTerminal();
			const root = gitRoot(dir);
			if (!root) throw new CheckProblem(`不是 git 仓库：${dir}`);
			if (rule !== undefined) return await trust(root, rule), 0;
			if (unrule !== undefined) return await untrust(root, unrule), 0;
		} catch (err) {
			throw err instanceof CheckProblem ? new Stop(err.message, 2) : err;
		}
	}
	const demo = globals.demo === true ? demoRepo() : undefined;
	const root = demo ? undefined : gitRoot(dir);
	const { tnaDir } = await import("./evidence/local.ts");
	/** 快照对象留在 git 目录里，收据日后能按它重跑；写不了就算了，检查照做 */
	const keep = (() => {
		try {
			return root ? join(tnaDir(root), "objects") : undefined;
		} catch {
			return undefined;
		}
	})();
	const stop = new AbortController();
	const bar = progress(process.stderr);
	// 副本要收拾干净再走
	const quit = () => stop.abort();
	process.once("SIGINT", quit).once("SIGTERM", quit);
	try {
		if (demo) console.log(ts("\n  你让 agent「加上礼品包装费」。它说：「做完了，测试全部通过。」\n"));
		const report = await check(demo?.dir ?? dir, {
			onStep: bar.step, signal: stop.signal, ...(keep ? { keep } : {}), ...(seconds === undefined ? {} : { seconds }), ...(globals.base === undefined ? {} : { base: String(globals.base) }),
			...(demo ? { commands: ["node --test"] } : globals.command === undefined ? {} : { commands: String(globals.command).split("\n") }),
		});
		bar.end();
		if (!globals.json) console.log(globals["for-agent"] === true ? forAgent(report) : render(report, demo ? undefined : invokedAs()));
		if (demo) {
			say(`  在你自己的仓库里运行：${invokedAs()} check`);
			say(`  让 Claude Code 每次说做完时自己先查：${invokedAs()} guard`);
			return 0;
		}
		if (why !== undefined) {
			const { approveShown } = await import("./cli/approve.ts");
			if (await approveShown(root!, report, why)) {
				settle(root!, report);
				retake(root!, report, keep);
				console.log(["", `  ${bold(`${verdict(report).mark} ${verdict(report).text}`)}`, ...approvalBlock(report)].join("\n").trimEnd());
			}
		}
		let receipt: import("./evidence/receipt.ts").Receipt | undefined;
		const { markdown, receiptLine, record } = await import("./cli/receipt.ts");
		if (root) {
			const was = readSeen(root);
			remember(root, { ...was, tree: report.tree, report, manual: was.tree !== report.tree || was.manual === true });
			try {
				receipt = record(root, report, version());
			} catch (err) {
				console.error(ts(`收据没有写下来：${err instanceof Error ? err.message : String(err)}`));
			}
		}
		if (globals.json) console.log(JSON.stringify({ ...report, ...(receipt ? { receipt: receipt.id } : {}) }, null, 2));
		else {
			if (receipt && globals["for-agent"] !== true) console.log(dim(`  ${receiptLine(receipt)}`));
			publish(report, env, receipt ? `\n${markdown(receipt)}` : "");
		}
		return exitCode(report, globals.strict === true);
	} catch (err) {
		bar.end();
		if (stop.signal.aborted) throw new Stop("已停止", 130);
		throw err instanceof CheckProblem ? new Stop(err.message, 2) : err;
	} finally {
		process.off("SIGINT", quit).off("SIGTERM", quit);
		demo?.remove();
	}
}
/** 退出码：0 没有要你定的，或者都答完了；1 还有没答的；2 没有查成 */
async function runTonight(dir: string, globals: Globals): Promise<number> {
	const { tonight } = await import("./cli/tonight.ts");
	const { CheckProblem } = await import("./cli/check.ts");
	const { detectAgents } = await import("./agents/detect.ts");
	const root = gitRoot(dir);
	if (!root) throw new Stop(`不是 git 仓库：${dir}`, 2);
	if (spawnSync("git", ["-C", root, "rev-parse", "-q", "--verify", "HEAD"], { stdio: "ignore" }).status !== 0) throw new Stop("这个仓库还没有提交：tna tonight 从最后一次提交开始做，先提交一次", 2);
	const count = (name: string, fallback: number, max: number): number => {
		const n = globals[name] === undefined ? fallback : Number(globals[name]);
		if (!Number.isFinite(n) || n <= 0 || n > max) throw new UsageError(`--${name} 要在 1 到 ${max} 之间`);
		return n;
	};
	const [people, fixes, usd] = [Math.round(count("people", 3, 3)), Math.round(count("fixes", 5, 20)), count("usd", 20, 1000)];
	const agent = (await detectAgents()).find((a) => a.id === "claude" && !a.outdated && a.signedIn !== false);
	if (!agent) throw new Stop("tna tonight 目前只会用 Claude Code：装好并登录后再试", 2);
	const stop = new AbortController();
	const quit = () => stop.abort();
	process.once("SIGINT", quit).once("SIGTERM", quit);
	const started = Date.now();
	say("开始了，可以走开。它只在副本里动手，拿不准的步骤一律不做");
	try {
		const { id, kind, command, args } = agent;
		const night = await tonight(root, {
			agent: { id, kind, command, args, passEnv: [], env: {} }, model: String(globals.model ?? "sonnet"), judgeModel: "haiku", people, cards: fixes, maxCostUsd: usd, signal: stop.signal,
			onEvent: (text) => globals.json || console.log(`${dim(`${String(Math.round((Date.now() - started) / 60_000)).padStart(3)}m`)}  ${text}`),
		});
		if (globals.json) return console.log(JSON.stringify(night, null, 2)), 0;
		say(`\n${bold(ts(`修好 ${night.cards.length} 件，用了 ${Math.round(night.ms / 60_000)} 分钟，折合 $${night.costUsd.toFixed(2)}`))}`);
		if (night.cards.length) say("看前后对比，留或扔：tna morning");
		return 0;
	} catch (err) {
		if (stop.signal.aborted) throw new Stop("已停止", 130);
		throw err instanceof CheckProblem || (err instanceof Error && err.name === "ModelError") ? new Stop(err.message, 2) : err;
	}
}

async function runMorning(dir: string, globals: Globals): Promise<number> {
	const { branchOf, lastNight } = await import("./cli/tonight.ts");
	const root = gitRoot(dir);
	if (!root) throw new Stop(`不是 git 仓库：${dir}`, 2);
	const night = lastNight(root);
	if (!night) throw new Stop("还没有哪一晚：睡前运行 tna tonight", 2);
	if (globals.json) return console.log(JSON.stringify(night, null, 2)), 0;
	if (!night.cards.some((c) => c.state === "new")) return say("昨晚的都看过了"), 0;
	const { serveMorning } = await import("./cli/morning.ts");
	const page = await serveMorning(root, night);
	console.log(`  ${cyan(page.url)}`);
	if (globals.open !== false) openBrowser(page.url);
	await Promise.race([page.done, new Promise<void>((r) => process.once("SIGINT", () => r()).once("SIGTERM", () => r()))]);
	// 最后一次回答的结果先送到页面上
	await new Promise((r) => setTimeout(r, 400));
	page.close();
	const kept = night.cards.filter((c) => c.state === "kept").length;
	if (kept) say(`留下 ${kept} 件，在分支 ${branchOf(night)} 上：git merge ${branchOf(night)}`);
	return 0;
}

async function runDecided(dir: string, globals: Globals): Promise<number> {
	const { answer, askHere, decided, decidedModel, forAgent, nextStep, parseAnswer, render } = await import("./cli/decided.ts");
	const { CheckProblem } = await import("./cli/check.ts");
	const { askedLately } = await import("./cli/ledger.ts");
	const { git } = await import("./evidence/local.ts");
	const stop = new AbortController();
	const quit = () => stop.abort();
	process.once("SIGINT", quit).once("SIGTERM", quit);
	const live = process.stderr.isTTY;
	const wipe = () => live && process.stderr.write("\r\x1b[2K");
	try {
		const root = gitRoot(dir);
		if (!root) throw new CheckProblem(`不是 git 仓库：${dir}`);
		const by = git(root, "config", "user.name") ?? "you";
		if (globals.keep !== undefined || globals.change !== undefined) {
			const change = parseAnswer(String(globals.change ?? ""), 99)?.change;
			const all = globals.keep === "all";
			const keep = all ? undefined : String(globals.keep ?? "").split(/[\s,，]+/).filter(Boolean).map(Number);
			if (!change || keep?.some((n) => !Number.isInteger(n) || n < 1)) throw new UsageError("用法：tna decided --keep 1,3 --change \"2: 你想要的\"，或者 --keep all");
			// agent 替人记的，写明是转述的
			const { kept, instruction } = answer(root, { keep: keep ?? "all", change }, env.CLAUDECODE ? `${by} (via Claude Code)` : by);
			// 人答过了，收工时不必再进收件箱问一遍
			const { readSeen, remember } = await import("./cli/guard.ts");
			const { asked: held, ...seen } = readSeen(root);
			if (held) remember(root, seen);
			if (kept) say(`记下了 ${kept} 件，以后不再问，变了会告诉你（.tna/decisions.jsonl）`);
			if (instruction) console.log(instruction);
			if (instruction && env.CLAUDECODE) console.log(`\n${nextStep((await import("./cli/guard.ts")).hookCommand(version()).replace(/ check --hook$/, ""))}`);
			return 0;
		}
		const asked = globals.asked === undefined ? askedLately(root) : String(globals.asked);
		const report = await decided(dir, {
			signal: stop.signal, model: () => decidedModel(openHome().keys, globals.model === undefined ? undefined : String(globals.model)), onStep: (t) => live && process.stderr.write(`\r\x1b[2K  ${dim(t)}`),
			by: env.CLAUDECODE ? `${by} (via Claude Code)` : by, ...(asked ? { asked } : {}), ...(globals.base === undefined ? {} : { base: String(globals.base) }),
		});
		wipe();
		if (globals.json) return console.log(JSON.stringify(report, null, 2)), report.decisions.length ? 1 : 0;
		if (globals["for-agent"] === true) return console.log(forAgent(report, (await import("./cli/guard.ts")).hookCommand(version()).replace(/ check --hook$/, ""))), 0;
		console.log(render(report));
		if (!report.decisions.length) return 0;
		if (!process.stdin.isTTY || !process.stdout.isTTY) return 1;
		console.log("");
		const got = await askHere(report.decisions.length);
		if (!got) return 1;
		const { kept, instruction } = answer(root, got, by);
		if (kept) say(`  记下了 ${kept} 件，以后不再问，变了会告诉你（.tna/decisions.jsonl）`);
		if (instruction) console.log(`\n${dim(ts("  把下面这段发给写代码的 agent；它改完再运行一次 tna decided 就能看到结果"))}\n\n${instruction}`);
		return 0;
	} catch (err) {
		wipe();
		if (stop.signal.aborted) throw new Stop("已停止", 130);
		throw err instanceof CheckProblem || (err instanceof Error && err.name === "ModelError") ? new Stop(err.message, 2) : err;
	} finally {
		process.off("SIGINT", quit).off("SIGTERM", quit);
	}
}
async function runReceipt(ref: string | undefined, globals: Globals, check: boolean): Promise<number> {
	const root = gitRoot(process.cwd());
	if (!root) throw new Stop("请在一个 git 仓库的目录里运行", 2);
	const { markdown, show, verify } = await import("./cli/receipt.ts");
	const { find, intact } = await import("./evidence/receipt.ts");
	if (check) {
		const seconds = globals.seconds === undefined ? undefined : Number(globals.seconds);
		if (seconds !== undefined && !(seconds > 0 && seconds <= 480)) throw new UsageError("--seconds 要在 1 到 480 之间");
		const { CheckProblem } = await import("./cli/check.ts");
		return await verify(root, ref, { rerun: globals.rerun === true, ...(seconds === undefined ? {} : { seconds }) }, (line) => console.log(line))
			.catch((err) => { throw err instanceof CheckProblem ? new Stop(err.message, 2) : err; });
	}
	const found = find(root, ref);
	if (typeof found === "string") throw new Stop(found, 2);
	const { receipt, path } = found;
	console.log(globals.json ? readFileSync(path, "utf8").trimEnd() : globals.md === true ? markdown(receipt) : show(receipt));
	if (intact(receipt)) return 0;
	console.error(ts("内容和编号对不上：做出来之后被改过"));
	return 1;
}

/** 一行说清每个 skill 怎么样了；返回有没有留着没动的 */
function saySkills(results: import("./cli/skills.ts").SkillResult[]): boolean {
	const at = (path: string) => relative(process.cwd(), path) || path;
	for (const r of results) {
		if (r.action === "installed" || r.action === "updated") say(`已放好 skill：${at(r.path)}`);
		else if (r.action === "removed") say(`已拿掉 skill：${at(r.path)}`);
		else if (r.action === "kept") say(`没有动：${at(r.path)} 不是 tna 放的，或者放进去之后改过`);
	}
	return results.some((r) => r.action === "kept");
}

/** 退出码：0 都放好了（或都拿掉了）；1 有的没动，因为那里的不是我们放的 */
async function runSkills(dir: string | undefined, off: boolean): Promise<number> {
	const { bundledSkills, CLAUDE_SKILLS, installSkills } = await import("./cli/skills.ts");
	const root = gitRoot(process.cwd()) ?? process.cwd();
	if (!bundledSkills().length) throw new Stop("这个安装里没有带 skill", 2);
	// 写了目录就从当前目录算，和别的命令一样；没写就是仓库根目录下 Claude Code 读的那个
	const results = installSkills(root, dir ? resolve(process.cwd(), dir) : CLAUDE_SKILLS, off);
	const kept = saySkills(results);
	if (off) {
		if (results.every((r) => r.action === "absent")) say("那里没有 tna 放的 skill");
		return kept ? 1 : 0;
	}
	if (results.every((r) => r.action === "current")) say("已经是最新的");
	const { invokedAs } = await import("./cli/check.ts");
	if (!dir) say(`这是 Claude Code 读的目录。别的 agent 照它的文档把目录写在后面：${invokedAs()} skills <目录>`);
	const undo = [invokedAs(), "skills", ...(dir ? [dir] : []), "--off"].join(" ");
	say(`skill 什么时候被用由 agent 自己判断，不保证每次都触发；不想要了：${undo}`);
	return kept ? 1 : 0;
}

async function runGuard(globals: Globals): Promise<number> {
	const { chosen, hookCommand, install, rememberChoices } = await import("./cli/guard.ts");
	const { CheckProblem, hasTests, invokedAs } = await import("./cli/check.ts");
	const root = gitRoot(process.cwd());
	if (!root) throw new Stop("请在一个 git 仓库的目录里运行");
	const said = (name: string): boolean => globals[name] === true;
	for (const name of ["strict", "ask"]) if (said(name) && said(`no-${name}`)) throw new UsageError(`--${name} 和 --no-${name} 只能给一个`);
	const off = said("off");
	try {
		const { CLAUDE_SKILLS, hasOurs, installSkills } = await import("./cli/skills.ts");
		const before = off ? undefined : chosen(root, hasOurs(root, CLAUDE_SKILLS));
		// 再装一次只加不减：没提的照旧，免得加一个开关悄悄丢掉另一个，或把关掉的又打开
		const strict = said("strict") || (before?.strict === true && !said("no-strict"));
		const ask = said("ask") || (before?.ask === true && !said("no-ask"));
		const [prompts, memory, skills] = (["prompts", "memory", "skills"] as const).map((name) => !said(`no-${name}`) && before?.[name] !== false) as [boolean, boolean, boolean];
		if (before) {
			if (before.broken) say(`看不懂 .git/tna-guard.json（记着上次关掉了哪几样），按设置文件里装着的来`);
			if (before.conflict.length) say(`.git/tna-guard.json 里记着不要 ${before.conflict.map((name) => `--no-${name}`).join(" ")}，可现在装着：按装着的算，没有关掉。不是你改的话，留意一下是谁写的`);
			const on = [...(strict && !said("strict") ? ["--strict"] : []), ...(ask && !said("ask") ? ["--ask"] : [])];
			const less = (["prompts", "memory", "skills"] as const).filter((name) => !before[name] && !said(`no-${name}`)).map((name) => `--no-${name}`);
			if (on.length) say(`沿用之前的选择：${on.join(" ")}；不要了就加 ${on.map((f) => f.replace("--", "--no-")).join(" ")}`);
			if (less.length) say(`沿用之前的选择：${less.join(" ")}；要重新打开，先运行 ${invokedAs()} guard --off 再装（记下的话和放好的 skill 会一起删掉）`);
		}
		const command = off ? undefined : `${hookCommand(version())}${strict ? " --strict" : ""}${ask ? " --ask" : ""}`;
		const path = install(root, command, prompts, memory);
		if (!rememberChoices(root, off ? undefined : { strict, ask, prompts, memory, skills })) say("没能记下你关掉了哪几样（.git/tna-guard.json 写不进去），下次再装会重新打开");
		// 只有这一次明说了不记，才删已经记下的
		const forgot = (off || said("no-prompts")) && (await import("./cli/ledger.ts")).forgetPrompts(root);
		if (forgot) say("已删掉之前记下的话（.git/tna/asked.jsonl）");
		// 卸的时候只说拿掉了哪些；留着没动的是别人的，不用提
		if (off) return saySkills(installSkills(root, CLAUDE_SKILLS, true).filter((r) => r.action === "removed")), say(`已卸掉：${path}`), 0;
		say(`已装好：${path}`);
		// 钩子管得住 Claude Code 收工；skill 让它平时也知道怎么自查、怎么交办
		if (skills) saySkills(installSkills(root, CLAUDE_SKILLS));
		// 明说不要：以前放的也拿掉，免得一边记着不要、一边还在
		else if (said("no-skills")) saySkills(installSkills(root, CLAUDE_SKILLS, true).filter((x) => x.action === "removed"));
		say(strict ? "以后 Claude Code 在这个仓库里说做完时，会先查一遍测试：动过手脚或有行没人盯着，就让它自己补一轮，最多拦一次。" : "以后 Claude Code 在这个仓库里说做完时，会先查一遍测试：动过手脚就让它自己补一轮，最多拦一次；只是没人盯着的行告诉你，不拦。");
		if (!hasTests(root)) say("注意：没有认出这个仓库的测试命令，在 package.json 的 scripts.test 或 Makefile 的 test 里写上才查得成");
		say(ask ? "它做完一件事，还会列出替你定下的事让你点一次；每次另开一个会话读改动，几美分以内" : `想让它做完时把替你定下的事列出来给你点：${invokedAs()} guard --ask`);
		say(prompts ? `你交代的话只记在本仓库的 .git 里（最近 200 条，不提交、不上传）；不想记：${invokedAs()} guard --no-prompts` : "不记你交代的话");
		if (memory) say(`本机 TNA 在运行时，新开的会话会带上它为这个项目记下的记忆；不想要：${invokedAs()} guard --no-memory`);
		say(`不想要了：${invokedAs()} guard --off`);
		return 0;
	} catch (err) {
		throw err instanceof CheckProblem ? new Stop(err.message, 2) : err;
	}
}

async function runLocal(command: Command, params: Record<string, string>, globals: Globals): Promise<number> {
	const port = globals.port === undefined ? DEFAULT_PORT : Number(globals.port);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("端口不合法");
	switch (command.name) {
		case "help": return help((params.command ?? "").split(" ").filter(Boolean), globals.all === true);
		case "serve": return await serve(params.file!), 0;
		case "mcp": {
			const { McpSetupError, runMcp } = await import("./cli/mcp.ts");
			await runMcp(env).catch((err) => { throw err instanceof McpSetupError ? new Stop(err.message, 2) : err; });
			return 0;
		}
		case "check": return await runCheck(resolve(params.dir ?? "."), globals);
		case "decided": return await runDecided(resolve(params.dir ?? "."), globals);
		case "tonight": return await runTonight(resolve(params.dir ?? "."), globals);
		case "morning": return await runMorning(resolve(params.dir ?? "."), globals);
		case "receipt": return await runReceipt(params.id, globals, false);
		case "receipt verify": return await runReceipt(params.id, globals, true);
		case "guard": return await runGuard(globals);
		case "skills": return await runSkills(params.dir, globals.off === true);
		case "verify-export": return (await import("./cli/verify-export.ts")).verifyExportFile(params.file!, say);
		case "relay serve": {
			const { serveRelay } = await import("./relay/cli.ts");
			const host = String(globals.host ?? "127.0.0.1");
			const key = env.TNA_RELAY_KEY;
			if (!key && host !== "127.0.0.1") say("没有设 TNA_RELAY_KEY：谁都能拿这个中转去用（看不到你的内容，但会占你的流量）");
			const relay = await serveRelay({ host, port: globals.port === undefined ? 8790 : port, ...(key ? { key } : {}) });
			say(`中转在运行：http://${host}:${relay.port}`);
			for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void relay.close().then(() => process.exit(0)));
			return await new Promise<number>(() => {});
		}
		case "try": {
			const { startPractice } = await import("./practice/run.ts");
			say("正在准备练习…");
			const practice = await startPractice({ lang: currentLang(), ...(globals.port === undefined ? {} : { port }) });
			untilSignal(practice, "正在收拾，练习用的文件都会删掉");
			const link = signInLink(practice.url, practice.token);
			console.log(bold(ts("\n  TNA 练习")));
			console.log(`  ${cyan(link)}\n`);
			say("示例仓库里有三件事在等你：选一个方案、确认一份契约、审一件 agent 说做完了的活。");
			say("agent 照剧本走，不调用模型也不联网；策略、测试、改动和审阅都是真的。按 Ctrl-C 结束，什么都不留下。");
			if (globals.open !== false) openBrowser(link);
			return await new Promise<number>(() => {});
		}
		case "push-key": return console.log((await import("./push/webpush.ts")).generateVapidKey()), 0;
	}
	const home = openHome();
	if (globals.port !== undefined && ["start", "up", "add", "restart"].includes(command.name) && existsSync(home.config)) {
		const used = (await loadConfig(home)).listen.port;
		if (used !== port) say(`--port 只在第一次生成配置时起作用，这次仍用 ${used}；要换就改 ${home.config} 里的 server.port`);
	}
	switch (command.name) {
		case "start": return await start(home, params.dir, port, globals.open !== false), 0;
		case "add": {
			const before = existsSync(home.config) ? readFileSync(home.config, "utf8") : undefined;
			await register(home, params.dir ?? ".", port, true);
			if (running(home) && readFileSync(home.config, "utf8") !== before) say("运行 tna restart 后生效");
			return 0;
		}
		case "up":
			if (params.dir !== undefined || !existsSync(home.config) || gitRoot(process.cwd())) await register(home, params.dir, port);
			return say(`TNA 在运行：${await bringUp(home)}`), 0;
		case "stop": return (await halt(home)) ? (say("已停止"), 0) : (say("没有在后台运行"), 0);
		case "restart":
			if (!existsSync(home.config)) throw new Stop(NO_CONFIG);
			return await halt(home), say(`TNA 在运行：${await bringUp(home)}`), 0;
		case "link": {
			const run = running(home);
			if (!run) throw new Stop("没有在运行：tna up 在后台启动");
			return console.log(signInLink(run.url, localToken(home))), 0;
		}
		case "status": return status(home, globals.json);
		case "logs": {
			const count = Number(globals.lines ?? 50);
			if (!Number.isInteger(count) || count < 1) throw new UsageError("--lines 要的是数字");
			return console.log(logTail(home, count) || dim(ts("还没有日志"))), 0;
		}
		case "sandbox": return sandbox(home, params.mode);
		case "key": return key(home, params.provider, { remove: globals.remove === true, ...(globals.token === undefined ? {} : { token: String(globals.token) }) });
		case "doctor": return (await doctor(home, { probe: globals.probe === true, fix: globals.fix === true })) ? 0 : 1;
		case "relay deploy": {
			const domain = globals.domain === undefined ? undefined : String(globals.domain);
			if (domain !== undefined && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw new UsageError("--domain 要的是一个域名，例如 relay.example.com");
			const { deployRelay } = await import("./relay/cli.ts");
			say("会用 npx 运行 Cloudflare 的 wrangler，部署到你自己的账号；第一次用会打开浏览器让你登录。");
			const { url, key } = await deployRelay(join(home.dir, "relay"), domain ? { domain } : {}).catch((err: Error) => { throw new Stop(err.message); });
			say(`中转部署好了：${url}`);
			const { relay } = await new Client({ url: await localUrl(home), where: "local" }, home).json("POST", "/remote/relay", { body: { url, key } }) as { relay: { state: string; error?: string } };
			say(relay.state === "online" ? "这台电脑已经连上它。运行 tna device pair 配对手机，在哪都能用。" : "这台电脑会自己接着连它：新地址要过一两分钟才生效。用 tna remote 查看，连上后运行 tna device pair 配对手机。");
			return 0;
		}
		case "runner": {
			const { enrollRunner, forgetRunnerLogin, leaveRunner, pairRunner, runnerClient, runnerDir, runnerLogin } = await import("./cli/runner-login.ts");
			let own = runnerLogin(home);
			if (globals.leave === true) {
				const left = own !== undefined && await leaveRunner(home, own);
				forgetRunnerLogin(home);
				return say(left ? "这台机器不再接活了，已经从可选的 agent 里拿掉" : "这台机器本来就没有接进去"), 0;
			}
			const [{ runRunner }, { detectAgents }, { agentConfigOf }, { PolicyEngine }, { hostname }] = await Promise.all([import("./cli/runner.ts"), import("./agents/detect.ts"), import("./cli/home.ts"), import("../policy/engine.ts"), import("node:os")]);
			// pi 用的是存在本机的模型密钥，不经这条路
			const found = (await detectAgents()).filter((a) => !a.pi);
			const usable = found.filter((a) => !a.outdated && a.signedIn !== false);
			for (const a of found) if (!usable.includes(a)) say(a.outdated ? `${a.name} 版本太旧（${a.version}，至少要 ${a.minVersion}），不接` : `${a.name} 还没登录（${a.loginHint}），不接`);
			if (!usable.length) throw new UsageError("这台机器上没有装好并登录的 agent（Claude Code、Codex、OpenCode、Gemini CLI、Goose 都行）");
			const machine = String(globals.name ?? hostname()).slice(0, 64) || "machine";
			// 只接到登录的那台：本机的 TNA 直接用本机的 agent，用不着这个
			const target = targetOf(home, {}, () => "");
			const enroll = () => {
				if (target.where !== "team") throw new UsageError("先接到常开的那台 TNA：到它上面运行 tna device pair，再在这里运行 tna runner <https 地址> --pair <配对码>");
				return enrollRunner(home, new Client(target, home), machine);
			};
			if (globals.pair !== undefined || params.url !== undefined) {
				if (globals.pair === undefined || params.url === undefined) throw new UsageError("地址和配对码要一起给：tna runner <https 地址> --pair <配对码>");
				if (own) await leaveRunner(home, own).catch(() => undefined);
				own = await pairRunner(home, checkUrl(params.url), String(globals.pair), machine);
			} else if (own && target.where === "team" && own.url !== target.url) {
				// 换了一台登录：原来那台的名单里不该还留着它
				await leaveRunner(home, own).catch(() => undefined);
				own = undefined;
			}
			const saved = own !== undefined;
			own ??= await enroll();
			if (target.where === "team" && !saved) say("这台电脑上还留着你的登录，能批准也能验收。策略会拦着 agent 读它，但拦不住存心绕过的命令。只用来接活的电脑，更稳妥的是 tna logout，再运行 tna runner <https 地址> --pair <配对码>");
			let client = runnerClient(home, own);
			let connected = false;
			const stop = new AbortController();
			const onSignal = () => stop.abort();
			// 关掉终端窗口是 SIGHUP；那之后往终端写会出错，不能因此丢下 agent 就崩掉
			const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
			for (const name of signals) process.once(name, onSignal);
			for (const out of [process.stdout, process.stderr]) out.on("error", () => undefined);
			say(`正在接入 ${new URL(own.url).host}`);
			try {
				const run = () => runRunner({
					call: async (path, body, signal) => {
						// 工作区可能很大，别的都该很快有回音
						const out: unknown = await client.json("POST", path, { ...(body === undefined ? {} : { body }), signal: signal ?? AbortSignal.timeout(path.endsWith("/workspace") ? 600_000 : 90_000) });
						connected ||= path === "/runners/hello";
						return out;
					},
					download: async (path, body, file, signal) => {
						const res = await client.send("POST", path, { body, signal });
						if (res.status === 204 || !res.body) return false;
						await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), createWriteStream(file, { mode: 0o600 }));
						return true;
					},
					dir: runnerDir(home), secretDirs: [home.dir, runnerDir(home)], machine, agents: usable.map(agentConfigOf),
					policy: PolicyEngine.fromYaml(readFileSync(join(import.meta.dirname, "../../config/policy.yaml"), "utf8")), say, signal: stop.signal,
				});
				await run().catch(async (err: unknown) => {
					if (!(err instanceof ApiError) || err.status !== 401) throw err;
					forgetRunnerLogin(home);
					// 存着的那份早就作废了（移除过、太久没用）：还登录着就换一份新的
					if (connected || !saved || target.where !== "team" || target.url !== own.url) throw new Stop("那台不再认这台机器了：在别处运行过 tna runner --leave，或者它的设备被移除、过期了。想接着用就再接一次");
					client = runnerClient(home, await enroll());
					await run();
				});
			} finally {
				for (const name of signals) process.off(name, onSignal);
			}
			return say("已断开。这台机器还留在可选的 agent 里，派给它的活要等它再连上；不想留着：tna runner --leave"), 0;
		}
		case "logout": {
			let away: Target | undefined;
			try {
				away = targetOf(home, {}, () => "");
			} catch {
				// 登录文件坏了也要退得出来
			}
			const told = away?.remote ? await (await import("./cli/login.ts")).leave(away, home) : undefined;
			forgetRemote(home);
			say("已回到本机");
			if (away && told === false) say(`没能告诉 ${away.url}：在那台机器上运行 tna device remove 移除这台电脑`);
			return 0;
		}
		case "login": {
			const url = checkUrl(params.url!);
			const { browserLogin, pairLogin } = await import("./cli/login.ts");
			if (globals.pair !== undefined && globals.token !== undefined) throw new UsageError("--pair 和 --token 只能给一个");
			// 访问令牌是给脚本的，会话用的那两个接口不认它
			if (globals.sessions === true && globals.token !== undefined) throw new UsageError("--sessions 要在浏览器里登录，或用 --pair");
			const remote = globals.pair !== undefined ? await pairLogin(url, String(globals.pair))
				: globals.token === undefined
				? await browserLogin(url, (link) => { say("在浏览器里确认登录；没有自动打开就复制这个地址："); console.log(link); openBrowser(link); })
				: { url, kind: "bearer" as const, credential: globals.token === "-" ? readInput("-").trim() : String(globals.token) };
			const me = await new Client({ url, where: "team", remote }, home).json("GET", "/me") as { actor: string };
			if (globals.sessions === true) remote.sessions = true;
			saveRemote(home, remote);
			say(`已登录 ${url}，身份是 ${me.actor}`);
			// 别处的那台会因此知道这里有哪些仓库：开着就说清楚，没开就说怎么开
			if (remote.sessions) say("装过 tna guard 的仓库，手开的 Claude Code 会话从现在起都问它要记忆、收工报给它：发仓库地址、分支名、机器名、会话编号、一行结论和它的指纹，没在它那里登记的仓库也发。不想要就 tna logout");
			else if (globals.token === undefined) say(`手开的 Claude Code 会话不问它，也不往它那里报；想要就运行 tna login ${url} --sessions`);
			return 0;
		}
	}
	throw new Error(command.name);
}

export async function main(argv: string[]): Promise<number> {
	if (argv[0] === "--version" || argv[0] === "-v") return console.log(version()), 0;
	if (argv[0] === "--help" || argv[0] === "-h") return help([], argv.includes("--all"));
	try {
		// 命令名在前、旗标在后；一个词都没有就是「启动」
		const at = argv.findIndex((a) => a.startsWith("-"));
		const words = argv.slice(0, at < 0 ? undefined : at);
		let found = findCommand(words);
		if (!found) {
			const [first] = words;
			const path = first !== undefined && statSync(resolve(first), { throwIfNoEntry: false })?.isDirectory();
			if (first !== undefined && !path) {
				if (inGroup(first).length) return help([first]);
				const near = commands.filter((c) => c.name.split(" ").some((w) => w.startsWith(first.slice(0, 3)))).slice(0, 5);
				throw new UsageError(`没有这个命令，也没有这个目录：${first}${near.length ? `\n${near.map((c) => `  ${usage(c)}`).join("\n")}` : ""}\n用 tna help 看全部命令`);
			}
			found = { command: commands.find((c) => c.name === "start")!, rest: words };
		}
		const { command, rest } = found;
		const call = parseCall(command, [...rest, ...(at < 0 ? [] : argv.slice(at))], { ...LOCAL_FLAGS[command.name], ...EXTRA[command.name] });
		if (call.globals.help) return help(command.name.split(" "));
		// 验收、授权是人的事。agent 有别的路子绕过这里，真正挡住它的是策略与沙箱；这里防的是它顺手一试
		if (env[AGENT_MARK] && command.name !== "help" && call.globals.hook !== true) throw new Stop("这是 TNA 正在运行的 agent，不能反过来操作 TNA");
		for (const arg of command.args) if (arg.required && !command.route && call.params[arg.field] === undefined) throw new UsageError(`用法：${usage(command)}`);
		if (command.route || HANDLERS[command.name]) {
			// 先查参数再连服务：写错了命令不该顺手启动一个后台程序
			if (command.args.some((a) => a.required && !call.given.has(a.field))) throw new UsageError(`用法：${usage(command)}`);
			if (!HANDLERS[command.name]) requireAll(command, call);
			return await invoke(command, call, openHome());
		}
		return await runLocal(command, call.params, call.globals);
	} catch (err) {
		if (err instanceof UsageError) return console.error(ts(err.message)), 2;
		if (err instanceof ApiError) return console.error(ts(err.message)), 1;
		console.error(err instanceof Stop ? ts(err.message) : ts(`出错了：${err instanceof Error ? err.message : String(err)}`));
		return err instanceof Stop ? err.code : 1;
	}
}

// npm 装的命令是软链接，要比真实路径
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
	const code = await main(process.argv.slice(2));
	// 服务还开着时不能退；管道里的输出也要写完
	if (code !== 0) process.stdout.write("", () => process.exit(code));
}
