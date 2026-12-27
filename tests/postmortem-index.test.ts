/**
 * 事故复盘的围栏：编号不重复、不跳号，索引不落后，每篇结构完整，守卫测试真的存在。
 * 清单型文档没人校验就会过期（别人的仓库里索引停在 325 篇、同一个编号有三篇），所以由测试来数。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const DIR = "docs/postmortem";
const NAME = /^(\d{3})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const OTHER: readonly string[] = ["README.md", "TEMPLATE.md"];
const SECTIONS: readonly string[] = ["症状", "根因", "修复", "验证", "教训", "试过没采用的"];
const WHEN: readonly string[] = ["验收前", "验收后"];
const NO_GUARD = "还没有";

/** 一篇复盘的开头三项 */
const field = (text: string, name: string): string | undefined => new RegExp(`^- ${name}：(.+)$`, "m").exec(text)?.[1]?.trim();
const sectionsOf = (text: string): Map<string, string> => new Map(text.split(/^## /m).slice(1).map((part) => [part.split("\n")[0]!.trim(), part.split("\n").slice(1).join("\n").trim()]));

/** 一篇复盘哪里不完整；template 为真时只看结构，不看填的值 */
export function postProblems(name: string, text: string, exists: (path: string) => boolean, template = false): string[] {
	const out: string[] = [];
	const number = template ? "NNN" : NAME.exec(name)?.[1];
	if (!new RegExp(`^# ${number} \\S`).test(text)) out.push(`${name}：第一行要是「# ${number} 故障模式」`);
	const [date, when, guard] = [field(text, "日期"), field(text, "发现时机"), field(text, "守卫")];
	if (date === undefined || when === undefined || guard === undefined) out.push(`${name}：开头要有 日期、发现时机、守卫 三项`);
	if (!template) {
		if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) out.push(`${name}：日期写成 YYYY-MM-DD`);
		if (when !== undefined && !WHEN.includes(when)) out.push(`${name}：发现时机只能是 ${WHEN.join(" 或 ")}`);
		if (guard !== undefined && guard !== NO_GUARD) {
			const paths = [...guard.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
			if (!paths.length) out.push(`${name}：守卫写成反引号里的测试文件，或者「${NO_GUARD}」`);
			for (const path of paths) if (!/^tests\/[\w.-]+\.test\.ts$/.test(path) || !exists(path)) out.push(`${name}：守卫测试不存在 ${path}`);
		}
	}
	const sections = sectionsOf(text);
	for (const title of SECTIONS) {
		if (!sections.has(title)) out.push(`${name}：缺小节「${title}」`);
		else if (!sections.get(title)) out.push(`${name}：小节「${title}」是空的`);
	}
	return out;
}

/** 整个目录哪里不对：文件名、编号、索引 */
export function indexProblems(names: readonly string[], readme: string): string[] {
	const out: string[] = [];
	const posts = names.filter((name) => !OTHER.includes(name)).sort();
	for (const name of posts) if (!NAME.test(name)) out.push(`${name}：文件名要是 NNN-小写字母数字和连字符.md`);
	const numbered = posts.filter((name) => NAME.test(name));
	const numbers = numbered.map((name) => Number(NAME.exec(name)![1]));
	for (const [i, n] of numbers.entries()) {
		if (numbers.indexOf(n) !== i) out.push(`${numbered[i]}：编号 ${String(n).padStart(3, "0")} 重复了`);
	}
	const unique = [...new Set(numbers)];
	for (const [i, n] of unique.entries()) if (n !== i + 1) {
		out.push(`编号要从 001 连着排：第 ${i + 1} 篇的编号是 ${String(n).padStart(3, "0")}`);
		break;
	}
	const linked = [...readme.matchAll(/\]\((\d{3}-[^)]+\.md)\)/g)].map((m) => m[1]!);
	for (const name of numbered) if (!linked.includes(name)) out.push(`${name}：README 的索引里没有这一篇`);
	for (const name of linked) if (!numbered.includes(name)) out.push(`README 的索引指向不存在的 ${name}`);
	return out;
}

const names = readdirSync(join(REPO, DIR));
const read = (name: string): string => readFileSync(join(REPO, DIR, name), "utf8");
const inRepo = (path: string): boolean => existsSync(join(REPO, path));

test("目录里只有复盘、说明和模板；编号连着排不重复；索引一篇不落", () => {
	for (const name of OTHER) assert.ok(names.includes(name), `${DIR}/${name} 不见了`);
	assert.deepEqual(indexProblems(names, read("README.md")), []);
});

test("每一篇都写全了，守卫测试真的存在", () => {
	assert.deepEqual(names.filter((name) => !OTHER.includes(name) && NAME.test(name)).flatMap((name) => postProblems(name, read(name), inRepo)), []);
});

test("模板和这里查的结构是同一套", () => {
	assert.deepEqual(postProblems("TEMPLATE.md", read("TEMPLATE.md"), inRepo, true), []);
	const template = read("TEMPLATE.md");
	for (const when of WHEN) assert.ok(field(template, "发现时机")!.includes(when), `模板里要写明可以填「${when}」`);
	assert.ok(field(template, "守卫")!.includes(NO_GUARD));
	// 说明里讲的做法没有过期
	const readme = read("README.md");
	assert.match(readme, /逃逸缺陷/);
	assert.match(readme, /VOAH/);
	assert.match(readme, /tests\/postmortem-index\.test\.ts/);
});

test("写错了会被抓到", () => {
	const good = (number: string, guard = "`tests/a.test.ts`", when = "验收后") => `# ${number} 快照盖掉了新消息\n\n- 日期：2026-12-27\n- 发现时机：${when}\n- 守卫：${guard}\n\n${SECTIONS.map((s) => `## ${s}\n\n写了内容`).join("\n\n")}\n`;
	const has = (path: string) => path === "tests/a.test.ts";
	assert.deepEqual(postProblems("001-a.md", good("001"), has), []);
	assert.deepEqual(postProblems("001-a.md", good("001", NO_GUARD, "验收前"), has), []);
	assert.deepEqual(postProblems("001-a.md", good("002"), has), ["001-a.md：第一行要是「# 001 故障模式」"]);
	assert.deepEqual(postProblems("001-a.md", good("001", "`tests/gone.test.ts`"), has), ["001-a.md：守卫测试不存在 tests/gone.test.ts"]);
	assert.deepEqual(postProblems("001-a.md", good("001", "以后再说"), has), ["001-a.md：守卫写成反引号里的测试文件，或者「还没有」"]);
	assert.deepEqual(postProblems("001-a.md", good("001", undefined, "上线后"), has), ["001-a.md：发现时机只能是 验收前 或 验收后"]);
	assert.deepEqual(postProblems("001-a.md", good("001").replace("## 根因\n\n写了内容\n\n", ""), has), ["001-a.md：缺小节「根因」"]);
	assert.deepEqual(postProblems("001-a.md", good("001").replace("## 教训\n\n写了内容", "## 教训\n"), has), ["001-a.md：小节「教训」是空的"]);
	assert.deepEqual(postProblems("001-a.md", good("001").replace("- 日期：2026-12-27\n", ""), has), ["001-a.md：开头要有 日期、发现时机、守卫 三项"]);

	const index = (...files: string[]) => files.map((f) => `| [${f.slice(0, 3)}](${f}) | x | 验收后 | 还没有 |`).join("\n");
	assert.deepEqual(indexProblems(["README.md", "TEMPLATE.md"], ""), []);
	assert.deepEqual(indexProblems(["README.md", "001-a.md", "002-b.md"], index("001-a.md", "002-b.md")), []);
	// 别人仓库里真出过的：同一个编号三篇
	assert.deepEqual(indexProblems(["011-a.md", "011-b.md"], index("011-a.md", "011-b.md")), ["011-b.md：编号 011 重复了", "编号要从 001 连着排：第 1 篇的编号是 011"]);
	assert.deepEqual(indexProblems(["001-a.md", "003-c.md"], index("001-a.md", "003-c.md")), ["编号要从 001 连着排：第 2 篇的编号是 003"]);
	assert.deepEqual(indexProblems(["001-a.md", "002-b.md"], index("001-a.md")), ["002-b.md：README 的索引里没有这一篇"]);
	assert.deepEqual(indexProblems(["001-a.md"], index("001-a.md", "002-b.md")), ["README 的索引指向不存在的 002-b.md"]);
	assert.deepEqual(indexProblems(["001_Bad Name.md"], ""), ["001_Bad Name.md：文件名要是 NNN-小写字母数字和连字符.md"]);
});
