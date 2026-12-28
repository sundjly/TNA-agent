/**
 * 规则入口自己的围栏：AGENTS.md 里每条规则都指得到一个守卫测试或老实标「仅嘱咐」，
 * 提到的路径都存在，文件放得进 agent 原生会读的 32 KiB，CLAUDE.md 不另写一套规则。
 * 只写在文档里、没有测试引用的规则会过期；这份测试就是引用它的那一个。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string): string => readFileSync(join(REPO, path), "utf8");
const inRepo = (path: string): boolean => existsSync(join(REPO, path));

/** Codex 与 pi 读根目录规则文件的上限（技术方案 §5.2） */
const LIMIT = 32 * 1024;
const ADVICE = "仅嘱咐";
/** 没有测试守着的规则。往这里加一条，等于承认它全靠记得 */
const ADVICE_ONLY: readonly string[] = ["P1", "P2", "T1", "U6"];
/** 反引号里长这样的算仓库路径，必须存在 */
const PATH = /^(?:src|tests|docs|scripts|config|web|skills|deploy|apps|relay|\.github)\/[\w./@-]+$|^(?:AGENTS|CLAUDE|CHANGELOG|README)\.md$/;

export interface Rule { id: string; text: string; sources: string[]; guards: string[]; advice: boolean }

const ticked = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

export function rulesOf(markdown: string): Rule[] {
	return markdown.split("\n").flatMap((line) => {
		const cells = line.split("|").map((c) => c.trim());
		if (cells.length !== 6 || !/^[A-Z]\d+$/.test(cells[1]!)) return [];
		const [, id, text, source, guard] = cells as [string, string, string, string, string, string];
		return [{ id, text, sources: ticked(source), guards: ticked(guard), advice: guard === ADVICE }];
	});
}

/** 这份规则书哪里站不住；exists 换掉就能拿假文件系统试 */
export function problems(markdown: string, exists: (path: string) => boolean = inRepo, adviceOnly: readonly string[] = ADVICE_ONLY): string[] {
	const out: string[] = [];
	const rules = rulesOf(markdown);
	const seen = new Set<string>();
	for (const rule of rules) {
		if (seen.has(rule.id)) out.push(`${rule.id}：编号重复`);
		seen.add(rule.id);
		if (!rule.text) out.push(`${rule.id}：没写规则`);
		if (!rule.sources.length) out.push(`${rule.id}：没写出处`);
		for (const path of rule.sources) if (!exists(path)) out.push(`${rule.id}：出处不存在 ${path}`);
		if (rule.advice) {
			if (!adviceOnly.includes(rule.id)) out.push(`${rule.id}：标成了「${ADVICE}」，但不在 ADVICE_ONLY 里`);
			continue;
		}
		if (adviceOnly.includes(rule.id)) out.push(`${rule.id}：已经有守卫了，从 ADVICE_ONLY 里删掉`);
		if (!rule.guards.length) out.push(`${rule.id}：没有守卫，也没标「${ADVICE}」`);
		for (const path of rule.guards) {
			if (!/^tests\/[\w.-]+\.test\.ts$/.test(path)) out.push(`${rule.id}：守卫要写成 tests/ 下的测试文件 ${path}`);
			else if (!exists(path)) out.push(`${rule.id}：守卫测试不存在 ${path}`);
		}
	}
	for (const id of adviceOnly) if (!seen.has(id)) out.push(`${id}：ADVICE_ONLY 里有，规则表里没有`);
	// 代码块里的三个反引号会把配对打乱，先拿掉
	const prose = markdown.replace(/^```[\s\S]*?^```$/gm, "");
	for (const path of new Set(ticked(prose).filter((t) => PATH.test(t)))) if (!exists(path.replace(/\/$/, ""))) out.push(`提到的路径不存在 ${path}`);
	return out;
}

const agents = read("AGENTS.md");

test("表格解析得出来 —— 否则下面几条是空转", () => {
	const rules = rulesOf(agents);
	assert.ok(rules.length >= 30, `只解析出 ${rules.length} 条`);
	for (const group of ["G", "T", "U", "P"]) assert.ok(rules.some((r) => r.id.startsWith(group)), `${group} 组一条都没有`);
	assert.equal(agents.split("\n").filter((line) => /^\| [A-Z]\d+ \|/.test(line)).length, rules.length, "有的规则行列数不对，没被解析到");
});

test("每条规则都有出处，都有守卫测试或标明仅嘱咐，提到的路径都存在", () => {
	assert.deepEqual(problems(agents), []);
});

test("放得进 agent 原生会读的大小", () => {
	assert.ok(statSync(join(REPO, "AGENTS.md")).size < LIMIT, `AGENTS.md 超过 ${LIMIT} 字节：Codex 和 pi 不会把它当成自己读过的`);
});

test("CLAUDE.md 只指向 AGENTS.md，不另写一套", () => {
	const claude = read("CLAUDE.md");
	assert.match(claude, /^@AGENTS\.md$/m, "CLAUDE.md 要用 @AGENTS.md 引入");
	assert.ok(claude.length < 300, "CLAUDE.md 里写了别的东西：规则只放 AGENTS.md");
	assert.deepEqual(rulesOf(claude), []);
});

test("提到的 npm 命令都在 package.json 里", () => {
	const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
	const used = [...agents.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]!);
	assert.ok(used.length > 0);
	assert.deepEqual(used.filter((name) => !(name in scripts)), []);
});

// 口径本身由规则 T16 的两份测试守着；这里只管入口文件里还写着它
test("北极星写在规则入口里，指标代码里也还叫这个名字", () => {
	assert.match(agents, /VOAH/);
	assert.match(agents, /14 天/);
	assert.match(read("src/tna/api/metrics/value.ts"), /VOAH/, "指标代码里的 VOAH 不见了：AGENTS.md 的「北极星」一节要跟着改");
});

test("改坏了会被抓到", () => {
	const row = (id: string, source: string, guard: string) => `| ${id} | 一条规则 | ${source} | ${guard} |`;
	const has = (path: string) => path === "docs/a.md" || path === "tests/a.test.ts";
	const check = (text: string, advice: string[] = []) => problems(text, has, advice);
	assert.deepEqual(check(row("X1", "`docs/a.md`", "`tests/a.test.ts`")), []);
	assert.deepEqual(check(row("X1", "`docs/a.md`", ADVICE), ["X1"]), []);
	assert.deepEqual(check(row("X1", "`docs/a.md`", "`tests/gone.test.ts`")), ["X1：守卫测试不存在 tests/gone.test.ts", "提到的路径不存在 tests/gone.test.ts"]);
	assert.deepEqual(check(row("X1", "`docs/gone.md`", "`tests/a.test.ts`")), ["X1：出处不存在 docs/gone.md", "提到的路径不存在 docs/gone.md"]);
	assert.deepEqual(check(row("X1", "`docs/a.md`", "")), ["X1：没有守卫，也没标「仅嘱咐」"]);
	assert.deepEqual(check(row("X1", "`docs/a.md`", "`docs/a.md`")), ["X1：守卫要写成 tests/ 下的测试文件 docs/a.md"]);
	assert.deepEqual(check(row("X1", "`docs/a.md`", ADVICE)), ["X1：标成了「仅嘱咐」，但不在 ADVICE_ONLY 里"]);
	assert.deepEqual(check(row("X1", "`docs/a.md`", "`tests/a.test.ts`"), ["X1"]), ["X1：已经有守卫了，从 ADVICE_ONLY 里删掉"]);
	assert.deepEqual(check(`${row("X1", "`docs/a.md`", "`tests/a.test.ts`")}\n${row("X1", "`docs/a.md`", "`tests/a.test.ts`")}`), ["X1：编号重复"]);
	assert.deepEqual(check("正文里提到 `src/tna/gone.ts`"), ["提到的路径不存在 src/tna/gone.ts"]);
	assert.deepEqual(check("```bash\nnpm ci\n```\n\n代码块后面提到 `src/tna/gone.ts`，目录写成 `docs/` 开头的 `docs/a.md`"), ["提到的路径不存在 src/tna/gone.ts"]);
});
