/**
 * `tna skills [dir]`：把随包带的 skill（skills/ 下每个目录一份 SKILL.md）放进一个 agent 的 skill 目录。
 * 它补的是没有收工钩子的 agent：以前只能靠人每次交代一句「收工前跑一下 check」。
 * 只放、只拿自己放的：每份旁边记下放进去时的内容哈希，人改过的既不覆盖也不删。
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { git } from "../evidence/local.ts";

/** 源码里是仓库根目录的 skills/，发布的包里是包根目录的 skills/：相对位置一样 */
export const BUNDLED = resolve(import.meta.dirname, "../../../skills");
/** Claude Code 读的项目级 skill 目录 */
export const CLAUDE_SKILLS = ".claude/skills";
const FILE = "SKILL.md";
/** 记着放进去的那一份长什么样 */
const MARK = ".tna-skill";

export interface Skill { name: string; text: string }
export type SkillAction = "installed" | "updated" | "current" | "kept" | "removed" | "absent";
export interface SkillResult { name: string; path: string; action: SkillAction }

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const readOr = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/** 这个目录里有没有我们放过的 skill */
export const hasOurs = (root: string, dir: string): boolean => bundledSkills().some(({ name }) => existsSync(join(resolve(root, dir), name, MARK)));

/** 随包带了哪些 skill */
export function bundledSkills(from = BUNDLED): Skill[] {
	if (!existsSync(from)) return [];
	return readdirSync(from, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(from, e.name, FILE))).map((e) => ({ name: e.name, text: readFileSync(join(from, e.name, FILE), "utf8") })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 放进去（off 为真时拿掉）。dir 相对 root，也可以是绝对路径。
 * 「我们放的」只认旁边的记号：记号在、内容和记号对得上、文件没进 git。
 * 内容碰巧一样但没有记号的（比如团队把 skill 提交进了仓库）不算我们的：不写记号，也不删。
 * kept：那里的一份不是我们放的，或者放进去之后被人改过，原样留着。
 */
export function installSkills(root: string, dir: string, off = false, skills: readonly Skill[] = bundledSkills()): SkillResult[] {
	const base = isAbsolute(dir) ? dir : resolve(root, dir);
	const results = skills.map(({ name, text }): SkillResult => {
		const home = join(base, name);
		const [path, mark] = [join(home, FILE), join(home, MARK)];
		const [now, wrote] = [readOr(path), readOr(mark)?.trim()];
		const ours = now !== undefined && wrote !== undefined && sha(now) === wrote && !tracked(root, path);
		if (off) {
			if (now === undefined) return { name, path, action: "absent" };
			if (!ours) return { name, path, action: "kept" };
			rmSync(path);
			rmSync(mark, { force: true });
			// 只收自己这两层：skill 的目录和放 skill 的目录。再往上（如 .claude）可能是别人建的，空着也留下
			for (const empty of [home, base]) {
				try {
					rmdirSync(empty);
				} catch {
					// 里面还有别的东西
					break;
				}
			}
			return { name, path, action: "removed" };
		}
		if (now === text) return { name, path, action: "current" };
		if (now !== undefined && !ours) return { name, path, action: "kept" };
		mkdirSync(home, { recursive: true });
		writeFileSync(path, text);
		writeFileSync(mark, `${sha(text)}\n`);
		return { name, path, action: now === undefined ? "installed" : "updated" };
	});
	const lines = (action: SkillAction) => results.filter((r) => r.action === action).map((r) => excludeLine(root, base, r.name)).filter((line): line is string => line !== undefined);
	if (off) unexclude(root, lines("removed"));
	else exclude(root, lines("installed"));
	return results;
}

/** 进了 git 的文件是团队的，不是我们放的 */
function tracked(root: string, path: string): boolean {
	const inside = relative(root, path);
	return !inside.startsWith("..") && !isAbsolute(inside) && Boolean(git(root, "ls-files", "--", inside));
}

/** 排除名单里代表这个 skill 的那一行；目录不在仓库里就没有 */
function excludeLine(root: string, base: string, name: string): string | undefined {
	const inside = relative(root, join(base, name)).replaceAll("\\", "/");
	return inside.startsWith("..") || isAbsolute(inside) ? undefined : `/${inside}/`;
}

const excludeFile = (root: string): string | undefined => {
	const file = git(root, "rev-parse", "--git-path", "info/exclude");
	return file ? resolve(root, file) : undefined;
};

/** 放进去的是这台电脑上的副本：没被忽略的记到只属于本机的排除名单里，不替整个团队做主 */
function exclude(root: string, lines: readonly string[]): void {
	const path = lines.length ? excludeFile(root) : undefined;
	if (!path) return;
	const have = new Set((readOr(path) ?? "").split("\n"));
	const add = lines.filter((line) => !have.has(line) && git(root, "check-ignore", "-q", `${line.slice(1)}${FILE}`) === undefined);
	if (!add.length) return;
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `\n${add.join("\n")}\n`);
}

/** 拿掉的时候把自己记的那几行也拿掉 */
function unexclude(root: string, lines: readonly string[]): void {
	const path = lines.length ? excludeFile(root) : undefined;
	const text = path ? readOr(path) : undefined;
	if (!path || text === undefined) return;
	const kept = text.split("\n").filter((line) => !lines.includes(line)).join("\n").replace(/\n{3,}/g, "\n\n");
	if (kept !== text) writeFileSync(path, kept);
}
