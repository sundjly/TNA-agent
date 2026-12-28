/**
 * 随包带的 skill：正文里教的每条命令都真的存在、参数对得上（用命令行自己的解析器逐条试），
 * 说明里的清单不落后，放进去和拿掉只动自己放的那一份。
 * skill 是一份要和命令行同步的文案；没有这份测试，改一次参数它就悄悄过期。
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LOCAL_FLAGS } from "../src/tna/cli.ts";
import { parseCall, requireAll } from "../src/tna/cli/args.ts";
import { findCommand } from "../src/tna/cli/commands.ts";
import { EXTRA, HANDLERS } from "../src/tna/cli/daily.ts";
import { BUNDLED, bundledSkills, CLAUDE_SKILLS, installSkills } from "../src/tna/cli/skills.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(REPO, "src/tna/cli.ts");
/** skill 里统一这样调：没装的机器上也跑得起来 */
const PREFIX = "npx -y tna-cli ";
const scratch = mkdtempSync(join(tmpdir(), "tna-skill-files-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** 按 shell 的写法切词；只认引号，别的写法 skill 里不该出现 */
function words(line: string): string[] {
	return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
}

/** 代码块里的每一行命令 */
export const commandLines = (markdown: string): string[] => [...markdown.matchAll(/^[ \t]*```bash\n([\s\S]*?)^[ \t]*```/gm)].flatMap((m) => m[1]!.split("\n").map((l) => l.trim()).filter(Boolean));

/** 一行命令哪里不对；对的返回它用的命令名 */
export function checkLine(line: string): { name?: string; problem?: string } {
	if (!line.startsWith(PREFIX)) return { problem: `要写成 ${PREFIX}… ：${line}` };
	const argv = words(line.slice(PREFIX.length));
	const found = findCommand(argv);
	if (!found) return { problem: `没有这条命令：${line}` };
	try {
		const call = parseCall(found.command, found.rest, { ...LOCAL_FLAGS[found.command.name], ...EXTRA[found.command.name] });
		// 和命令行入口一样：有自己处理函数的命令会补上一些字段（要回答哪个问题、看哪份补丁），其余的必填项都得给
		if (!HANDLERS[found.command.name]) requireAll(found.command, call);
		const missing = found.command.args.filter((a) => a.required && !call.given.has(a.field) && call.globals[a.field] === undefined && found.command.route !== undefined).map((a) => `<${a.field}>`);
		if (missing.length) throw new Error(`还缺 ${missing.join("、")}`);
	} catch (err) {
		return { name: found.command.name, problem: `${line}\n  ${err instanceof Error ? err.message : String(err)}` };
	}
	return { name: found.command.name };
}

const frontmatter = (text: string): Record<string, string> => Object.fromEntries((/^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "").split("\n").map((l) => /^(\w+):\s*(.*)$/.exec(l)).filter((m) => m !== null).map((m) => [m[1]!, m[2]!]));
const skills = bundledSkills();
const used = (text: string): string[] => [...new Set(commandLines(text).map((l) => checkLine(l).name).filter((n): n is string => n !== undefined))];

describe("skill 的内容", () => {
	test("带了两个 skill，目录就在包里放 skills/ 的位置", () => {
		assert.equal(BUNDLED, join(REPO, "skills"));
		assert.deepEqual(skills.map((s) => s.name), ["tna-check", "tna-delegate"]);
		assert.match(readFileSync(join(REPO, "scripts/build-package.ts"), "utf8"), /for \(const path of \[[^\]]*"skills"/, "发布的包里要带上 skills/");
	});

	test("开头写了名字和什么时候用：名字和目录一致", () => {
		for (const { name, text } of skills) {
			const meta = frontmatter(text);
			assert.equal(meta.name, name);
			assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
			assert.ok(name.length <= 64);
			assert.ok(meta.description && meta.description.length >= 40 && meta.description.length <= 1024, `${name} 的 description 要说清什么时候用`);
			assert.match(meta.description, /\bUse (?:when|after)\b/, `${name} 的 description 要写明什么情况下用它`);
		}
	});

	test("教的每条命令都存在，参数过得了命令行自己的解析", () => {
		for (const { name, text } of skills) {
			const lines = commandLines(text);
			assert.ok(lines.length >= 3, `${name} 里没找到几条命令：代码块要用 \`\`\`bash`);
			assert.deepEqual(lines.map((l) => checkLine(l).problem).filter(Boolean), [], name);
		}
	});

	test("正文里提到的旗标，都是它用到的命令认得的", () => {
		const global = ["json", "out", "yes", "data", "help"];
		for (const { name, text } of skills) {
			const known = new Set([...global, ...used(text).flatMap((command) => Object.keys({ ...LOCAL_FLAGS[command], ...EXTRA[command] }))]);
			const mentioned = [...new Set([...text.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map((m) => m[1]!))];
			assert.deepEqual(mentioned.filter((flag) => !known.has(flag)), [], `${name} 提到了命令不认识的旗标`);
		}
	});

	test("该由人定的事，skill 里写明了不许自己做主", () => {
		const delegate = skills.find((s) => s.name === "tna-delegate")!.text;
		// 和令牌、MCP 的边界一致（技术方案 §8.2）：确认、验收、否决不由代办的身份做
		const taught = used(delegate);
		for (const command of ["confirm", "accept", "reject"]) {
			assert.ok(!taught.includes(command), `tna-delegate 不该教 agent 运行 ${command}：那是人担责任的一步`);
			assert.match(delegate, new RegExp(`Do not run[^\\n]*\`${command}\``), `tna-delegate 要写明不许自行 ${command}`);
		}
		assert.match(delegate, /Do not pick an option with `decide` on your own judgement/);
		assert.match(delegate, /irreversible/);
		const check = skills.find((s) => s.name === "tna-check")!.text;
		assert.match(check, /Do not edit tests to make this check pass/);
		assert.match(check, /Do not run `tna check --ok`/);
	});

	test("说明里的清单不落后：每个 skill 一行，用到的命令列全", () => {
		const readme = readFileSync(join(REPO, "skills/README.md"), "utf8");
		const rows = new Map([...readme.matchAll(/^\| `skills\/([\w-]+)\/SKILL\.md` \|[^|]*\| ([^|]+) \|$/gm)].map((m) => [m[1]!, [...m[2]!.matchAll(/`([^`]+)`/g)].map((c) => c[1]!)]));
		assert.deepEqual([...rows.keys()].sort(), skills.map((s) => s.name));
		for (const { name, text } of skills) assert.deepEqual([...rows.get(name)!].sort(), used(text).sort(), `${name} 用到的命令和说明里列的不一样`);
		assert.match(readme, /还没有实测过/, "没验证过的事要留在说明里，验证过了再删");
	});

	test("写错了会被抓到", () => {
		assert.equal(checkLine("npx -y tna-cli check --for-agent").problem, undefined);
		assert.equal(checkLine('npx -y tna-cli changes TASK_ID "Keep the old rounding"').name, "changes");
		assert.match(checkLine("npx -y tna-cli check --for-agents").problem!, /不认识 --for-agents/);
		assert.match(checkLine("npx -y tna-cli chek").problem!, /没有这条命令/);
		assert.match(checkLine("npx -y tna-cli changes TASK_ID").problem!, /还缺/);
		assert.match(checkLine("npx -y tna-cli review").problem!, /还缺 <id>/);
		assert.equal(checkLine("npx -y tna-cli decide TASK_ID 2").problem, undefined);
		assert.match(checkLine("npx -y tna-cli accept TASK_ID extra").problem!, /多出来的参数/);
		assert.match(checkLine("tna check").problem!, /要写成/);
		assert.deepEqual(commandLines("text\n\n   ```bash\n   npx -y tna-cli inbox\n   ```\n\n```\nnot bash\n```\n"), ["npx -y tna-cli inbox"]);
	});
});

describe("放进去和拿掉", () => {
	const fresh = (): string => mkdtempSync(join(scratch, "home-"));
	const filesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".md")).sort() : []);

	test("放进去的和包里的一字不差；再放一次什么都不变", () => {
		const root = fresh();
		assert.deepEqual(installSkills(root, "agent/skills").map((r) => r.action), ["installed", "installed"]);
		for (const { name, text } of skills) assert.equal(readFileSync(join(root, "agent/skills", name, "SKILL.md"), "utf8"), text);
		assert.deepEqual(installSkills(root, "agent/skills").map((r) => r.action), ["current", "current"]);
	});

	test("人改过的不覆盖也不删；没改过的跟着新版本更新", () => {
		const root = fresh();
		installSkills(root, "s");
		const edited = join(root, "s/tna-check/SKILL.md");
		writeFileSync(edited, "my own notes");
		const newer = skills.map((s) => ({ ...s, text: `${s.text}\nnew line\n` }));
		assert.deepEqual(installSkills(root, "s", false, newer).map((r) => [r.name, r.action]), [["tna-check", "kept"], ["tna-delegate", "updated"]]);
		assert.equal(readFileSync(edited, "utf8"), "my own notes");
		assert.match(readFileSync(join(root, "s/tna-delegate/SKILL.md"), "utf8"), /new line/);
		assert.deepEqual(installSkills(root, "s", true, newer).map((r) => [r.name, r.action]), [["tna-check", "kept"], ["tna-delegate", "removed"]]);
		assert.deepEqual(filesIn(join(root, "s")), ["tna-check/SKILL.md"]);
	});

	test("那里本来就有同名的、不是我们放的：不碰", () => {
		const root = fresh();
		mkdirSync(join(root, "s/tna-check"), { recursive: true });
		writeFileSync(join(root, "s/tna-check/SKILL.md"), "someone else's skill");
		assert.deepEqual(installSkills(root, "s").map((r) => r.action), ["kept", "installed"]);
		assert.deepEqual(installSkills(root, "s", true).map((r) => r.action), ["kept", "removed"]);
		assert.equal(readFileSync(join(root, "s/tna-check/SKILL.md"), "utf8"), "someone else's skill");
	});

	test("内容一样但没有记号的不是我们放的：不写记号，拿掉时也不删", () => {
		const root = fresh();
		for (const { name, text } of skills) {
			mkdirSync(join(root, "s", name), { recursive: true });
			writeFileSync(join(root, "s", name, "SKILL.md"), text);
		}
		assert.deepEqual(installSkills(root, "s").map((r) => r.action), ["current", "current"]);
		assert.deepEqual(readdirSync(join(root, "s/tna-check")), ["SKILL.md"], "别人的目录里不留我们的记号");
		assert.deepEqual(installSkills(root, "s", true).map((r) => r.action), ["kept", "kept"]);
		assert.deepEqual(filesIn(join(root, "s")), ["tna-check/SKILL.md", "tna-delegate/SKILL.md"]);
	});

	test("拿掉之后只收自己那两层目录，上面的和别人的东西留着；本来没有就什么都不做", () => {
		const root = fresh();
		installSkills(root, ".agents/skills");
		assert.deepEqual(installSkills(root, ".agents/skills", true).map((r) => r.action), ["removed", "removed"]);
		// .agents 可能是别人建的：空着也不删
		assert.deepEqual(readdirSync(root), [".agents"]);
		assert.deepEqual(readdirSync(join(root, ".agents")), []);
		mkdirSync(join(root, ".claude"));
		writeFileSync(join(root, ".claude/settings.json"), "{}");
		installSkills(root, CLAUDE_SKILLS);
		installSkills(root, CLAUDE_SKILLS, true);
		assert.deepEqual(readdirSync(join(root, ".claude")), ["settings.json"]);
		assert.deepEqual(installSkills(root, CLAUDE_SKILLS, true).map((r) => r.action), ["absent", "absent"]);
	});
});

describe("命令行", () => {
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
	// 这套测试可能就是 TNA 起的 agent 在跑：带着那个记号，命令行什么都不肯做
	const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "TNA_AGENT_RUN" && !key.startsWith("GIT_")));
	const run = (cwd: string, ...args: string[]) => new Promise<{ code: number; out: string }>((done) => {
		execFile(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...clean, TNA_LANG: "en", TNA_HOME: join(scratch, "tna-home"), NODE_NO_WARNINGS: "1" } }, (err, stdout, stderr) => done({ code: err ? Number(err.code) || 1 : 0, out: `${stdout}${stderr}` }));
	});
	const repo = (): string => {
		const dir = mkdtempSync(join(scratch, "repo-"));
		git(dir, "init", "-q");
		writeFileSync(join(dir, "a.txt"), "a\n");
		git(dir, "add", "a.txt");
		git(dir, "commit", "-qm", "first");
		return dir;
	};

	test("tna skills：缺省放进 .claude/skills，不进 git；给了目录就放那里；--off 拿掉", async () => {
		const dir = repo();
		const first = await run(dir, "skills");
		assert.equal(first.code, 0, first.out);
		assert.match(first.out, /Skill in place: \.claude\/skills\/tna-check\/SKILL\.md/);
		assert.equal(git(dir, "status", "--porcelain"), "", "放进去的是本机的副本，不该出现在 git status 里");
		const other = await run(dir, "skills", ".agents/skills");
		assert.equal(other.code, 0, other.out);
		assert.ok(existsSync(join(dir, ".agents/skills/tna-delegate/SKILL.md")));
		assert.match(other.out, /tna skills \.agents\/skills --off/);
		writeFileSync(join(dir, ".agents/skills/tna-check/SKILL.md"), "edited");
		const kept = await run(dir, "skills", ".agents/skills", "--off");
		assert.equal(kept.code, 1, "有一份没动：要让调用的人知道");
		assert.match(kept.out, /Left alone: \.agents\/skills\/tna-check\/SKILL\.md/);
		assert.equal((await run(dir, "skills", "--off")).code, 0);
		assert.ok(!existsSync(join(dir, ".claude/skills")));
	});

	test("写的目录从当前目录算；放在仓库根目录也不弄脏 git；拿掉时把排除名单里自己那几行也拿掉", async () => {
		const dir = repo();
		mkdirSync(join(dir, "packages/app"), { recursive: true });
		assert.equal((await run(join(dir, "packages/app"), "skills", ".agents/skills")).code, 0);
		assert.ok(existsSync(join(dir, "packages/app/.agents/skills/tna-check/SKILL.md")), "相对的是当前目录，不是仓库根目录");
		assert.equal((await run(dir, "skills", ".")).code, 0);
		assert.ok(existsSync(join(dir, "tna-check/SKILL.md")));
		assert.equal(git(dir, "status", "--porcelain"), "");
		const exclude = join(dir, ".git/info/exclude");
		assert.match(readFileSync(exclude, "utf8"), /^\/tna-check\/$/m);
		assert.equal((await run(dir, "skills", ".", "--off")).code, 0);
		assert.equal((await run(join(dir, "packages/app"), "skills", ".agents/skills", "--off")).code, 0);
		assert.doesNotMatch(readFileSync(exclude, "utf8"), /tna-check|tna-delegate/);
		assert.equal(git(dir, "status", "--porcelain"), "");
	});

	test("团队把 skill 提交进了仓库：guard 不留记号、不弄脏工作区，--off 不删它们", async () => {
		const dir = repo();
		for (const { name, text } of skills) {
			mkdirSync(join(dir, ".claude/skills", name), { recursive: true });
			writeFileSync(join(dir, ".claude/skills", name, "SKILL.md"), text);
		}
		git(dir, "add", "-A");
		git(dir, "commit", "-qm", "skills");
		assert.equal((await run(dir, "guard")).code, 0);
		// 工作区一脏，tna check 就会改用 HEAD 当对比基线，分支上已提交的改动就不查了
		assert.equal(git(dir, "status", "--porcelain"), "");
		const off = await run(dir, "guard", "--off");
		assert.equal(off.code, 0, off.out);
		assert.doesNotMatch(off.out, /Skill removed|Left alone/);
		assert.equal(git(dir, "status", "--porcelain"), "", "进了 git 的 skill 不是我们放的");
		assert.equal((await run(dir, "skills", "--off")).code, 1, "直接要求拿掉时要说清楚没动");
		assert.ok(existsSync(join(dir, ".claude/skills/tna-delegate/SKILL.md")));
	});

	test("tna guard：装钩子时一并放好 skill，--no-skills 不放，--off 一并拿掉", async () => {
		const dir = repo();
		const installed = await run(dir, "guard");
		assert.equal(installed.code, 0, installed.out);
		assert.ok(existsSync(join(dir, ".claude/settings.local.json")));
		assert.ok(existsSync(join(dir, ".claude/skills/tna-check/SKILL.md")));
		assert.equal(git(dir, "status", "--porcelain"), "");
		const removed = await run(dir, "guard", "--off");
		assert.equal(removed.code, 0, removed.out);
		assert.ok(!existsSync(join(dir, ".claude/skills")));

		const bare = repo();
		assert.equal((await run(bare, "guard", "--no-skills")).code, 0);
		assert.ok(existsSync(join(bare, ".claude/settings.local.json")));
		assert.ok(!existsSync(join(bare, ".claude/skills")));
	});
});
