/**
 * 用仓库自己的 `tna check` 查这次改动：`node scripts/self-check.ts [--base <提交>] [--seconds <秒>] [--fail]`。
 * 跑的是检出来的源码，不是 npm 上的包：查的就是这个 PR 自己。
 * 全套测试近两百个文件，一次检查的时限里跑不完，所以只交给它和改动相关的那几个测试文件（直接或隔着几层引用了改到的源码）。
 * 一个相关的都没有时也照样跑一遍：删掉的、被跳过的测试要标得出来。
 * 缺省只标出来、不让任务失败：被改松的测试退出码照样是 0，加 --fail 才是 1。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { parseArgs } from "node:util";

/** 一次最多交给它几个测试文件；再多就查不完 */
export const MAX_TESTS = 8;
/** 没有哪个测试和改动相关时拿它垫底：检查总得跑一遍，删掉的测试、被跳过的测试才标得出来 */
export const FALLBACK = "tests/tna-layering.test.ts";
const TEST = /^tests\/[\w.-]+\.test\.ts$/;
const CODE = /\.(?:ts|js|mjs)$/;

export interface Related { tests: string[]; dropped: number }

/**
 * 一个文件提到了仓库里的哪些代码文件：凡是写成相对路径的字符串都算。
 * 不只认 import：不少测试是把 `resolve(import.meta.dirname, "../src/tna/cli.ts")` 当子进程起的。
 */
export function importsOf(path: string, source: string): string[] {
	return [...new Set([...source.matchAll(/["'`](\.{1,2}\/[^"'`\s]+\.(?:ts|js|mjs))["'`]/g)].map((m) => posix.normalize(posix.join(posix.dirname(path), m[1]!))))];
}

/**
 * 和这次改动相关的测试：改到的测试文件本身，加上直接或隔着几层引用了改到的源码的测试。
 * files 是仓库里所有代码文件的路径和内容。改到的测试排在最前（「改测试换绿灯」查的就是它们），其余离得近的在前。
 */
export function relatedTests(changed: readonly string[], files: ReadonlyMap<string, string>, max = MAX_TESTS): Related {
	const touched = changed.filter((path) => TEST.test(path) && files.has(path)).sort();
	const importers = new Map<string, string[]>();
	for (const [path, source] of files) for (const target of importsOf(path, source)) importers.set(target, [...(importers.get(target) ?? []), path]);
	// 从改到的源码沿「谁引用了它」一层层往外走，记下每个测试离它几层
	const distance = new Map<string, number>(changed.filter((path) => !TEST.test(path) && CODE.test(path)).map((path) => [path, 0]));
	for (let layer = [...distance.keys()], depth = 1; layer.length; depth++) {
		const next: string[] = [];
		for (const path of layer) for (const importer of importers.get(path) ?? []) if (!distance.has(importer)) distance.set(importer, depth), next.push(importer);
		layer = next;
	}
	const reached = [...distance].filter(([path]) => TEST.test(path) && !touched.includes(path)).sort(([a, x], [b, y]) => x - y || a.localeCompare(b)).map(([path]) => path);
	const all = [...touched, ...reached];
	return { tests: all.slice(0, max), dropped: Math.max(0, all.length - max) };
}

/** 退出码怎么算：check 的 1 是测试被改松了或没过，2 是没查成；都不拦，除非要求拦。被信号杀掉（没有退出码）算没查成 */
export function outcome(code: number | null, fail: boolean): { exit: number; warning?: string } {
	if (code === 0) return { exit: 0 };
	if (code === 1) return { exit: fail ? 1 : 0, warning: "tna check：这次改动里有测试被改松了，或者测试没过，见上面标出的行" };
	if (code === 2 || code === null) return { exit: 0, warning: "tna check：没有查成，这次改动没有结论" };
	return { exit: code };
}

function main(): number {
	const root = resolve(import.meta.dirname, "..");
	const { values } = parseArgs({ options: { base: { type: "string" }, seconds: { type: "string", default: "300" }, fail: { type: "boolean", default: false } } });
	const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
	const base = values.base ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "HEAD");
	// 从分叉点算起：目标分支后来的提交不是这个 PR 改的
	const from = base === "HEAD" ? "HEAD" : git("merge-base", base, "HEAD");
	const untracked = git("ls-files", "--others", "--exclude-standard").split("\n");
	const changed = [...new Set([...git("diff", "--name-only", from).split("\n"), ...untracked].filter(Boolean))];
	const note = (text: string) => {
		console.log(text);
		if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
	};
	// 删掉的文件也算改了代码：删测试正是要查的事
	if (!changed.some((path) => CODE.test(path))) return note(`tna check：改了 ${changed.length} 个文件，里面没有代码和测试，这次没有可查的。`), 0;
	const files = new Map([...git("ls-files").split("\n"), ...untracked].filter((path) => CODE.test(path) && existsSync(join(root, path))).map((path) => [path, readFileSync(join(root, path), "utf8")]));
	const related = relatedTests(changed, files);
	if (related.tests.length) note(`tna check：和这次改动相关的测试 ${related.tests.length} 个${related.dropped ? `（另有 ${related.dropped} 个没排上，离改动更远）` : ""}：${related.tests.join(" ")}`);
	else note(`tna check：没有哪个测试引用了改到的文件。照样查一遍测试有没有被删、被跳过，用 ${FALLBACK} 垫底；「没有测试看着」的那几行这次说明不了什么。`);
	const tests = related.tests.length ? related.tests : [FALLBACK];
	const run = spawnSync(process.execPath, [join(root, "src/tna/cli.ts"), "check", root, "--base", from, "--command", `node --test ${tests.join(" ")}`, "--seconds", values.seconds], { stdio: "inherit" });
	if (run.error) throw run.error;
	const { exit, warning } = outcome(run.status, values.fail);
	if (warning) console.log(process.env.GITHUB_ACTIONS === "true" ? `::warning::${warning}` : warning);
	return exit;
}

// 经符号链接的路径运行时两边写法不同：按真实路径比，否则什么都不做还退出 0
if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) process.exit(main());
