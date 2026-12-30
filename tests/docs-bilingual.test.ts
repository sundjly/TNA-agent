/**
 * 给人看的使用文档：中英两份成对、结构一致，教的每条 tna 命令都过得了命令行自己的解析，站内链接不断。
 * 文档是要和命令行同步的文案，两种语言各改各的就会悄悄走样；这份测试是引用它们的那一个。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LOCAL_FLAGS } from "../src/tna/cli.ts";
import { parseCall } from "../src/tna/cli/args.ts";
import { commands, findCommand } from "../src/tna/cli/commands.ts";
import { EXTRA } from "../src/tna/cli/daily.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

/** [中文, 英文]。加一份翻译就在这里加一对 */
const PAIRS: readonly (readonly [string, string])[] = [
	["README.zh-CN.md", "README.md"],
	["docs/tna/usage.md", "docs/tna/usage.en.md"],
	["docs/tna/README.md", "docs/tna/README.en.md"],
	["docs/tna/apps.md", "docs/tna/apps.en.md"],
	["docs/tna/relay.md", "docs/tna/relay.en.md"],
	["docs/tna/isolation-review.md", "docs/tna/isolation-review.en.md"],
	["docs/gateway.md", "docs/gateway.en.md"],
	["docs/receipt.zh.md", "docs/receipt.md"],
];
/** 一步一步教命令的那两份：命令少了多半是代码块没标 bash，抽不出来 */
const GUIDES: readonly string[] = ["docs/tna/usage.md", "docs/tna/usage.en.md"];
/** 命令行的三种叫法 */
const CALL = /^(?:npx (?:-y )?tna-cli|tna)(?= |$)/;

/** 去掉围栏代码块，剩下的才是正文 */
const prose = (markdown: string): string => markdown.replace(/^[ \t]*```[\s\S]*?^[ \t]*```[ \t]*$/gm, "");

export interface Shape { h2: number; h3: number; fences: number; rows: number; images: number }

/** 翻译不该改的东西：几个小节、几段代码、几行表格、几张图 */
export function shapeOf(markdown: string): Shape {
	const text = prose(markdown);
	const count = (re: RegExp, from = text): number => from.match(re)?.length ?? 0;
	return { h2: count(/^## /gm), h3: count(/^### /gm), fences: count(/^[ \t]*```/gm, markdown) / 2, rows: count(/^[ \t]*\|/gm), images: count(/!\[[^\]]*\]\(/g) };
}

/** bash 代码块里的命令，连同行内反引号里以 tna 开头的 */
export function taughtCommands(markdown: string): string[] {
	const blocks = [...markdown.matchAll(/^[ \t]*```bash\n([\s\S]*?)^[ \t]*```/gm)].flatMap((m) => m[1]!.split("\n"));
	const inline = [...prose(markdown).matchAll(/`((?:npx (?:-y )?tna-cli|tna)(?: [^`]*)?)`/g)].map((m) => m[1]!);
	return [...blocks, ...inline].flatMap((line) => line.split(/ && | \| /)).map((l) => l.replace(/\s+#.*$/, "").trim()).filter((l) => CALL.test(l));
}

/** 按 shell 的写法切词；只认引号 */
const words = (line: string): string[] => [...line.matchAll(/((?:[^\s"']+|"[^"]*"|'[^']*')+)/g)].map((m) => m[1]!.replace(/"([^"]*)"|'([^']*)'/g, (_, a: string | undefined, b: string | undefined) => a ?? b ?? ""));

/** 去掉开头的 tna，占位符（<仓库目录>、…）各当成一个词 */
const argvOf = (line: string): string[] => words(line.replace(CALL, "").replace(/<[^>]*>/g, "PLACEHOLDER").replace(/…/g, "x"));

/** 这一行用的是哪条命令；和命令行入口一样，命令名在前、旗标在后，一个词都没有或者给的是目录就是「启动」 */
function resolve(line: string): { name: string; rest: string[] } | undefined {
	const argv = argvOf(line);
	if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "--help" || argv[0] === "-h") return { name: "help", rest: [] };
	const at = argv.findIndex((a) => a.startsWith("-"));
	const before = argv.slice(0, at < 0 ? undefined : at);
	const flags = at < 0 ? [] : argv.slice(at);
	if (!before.length || before[0] === "PLACEHOLDER" || /^[~./]/.test(before[0]!)) return { name: "start", rest: [...before, ...flags] };
	const found = findCommand(before);
	if (found) return { name: found.command.name, rest: [...found.rest, ...flags] };
	// 「tna memory」这样只写了一组命令的名字，命令行会列出这一组
	return before.length === 1 && !flags.length && commands.some((c) => c.name.startsWith(`${before[0]} `)) ? { name: "help", rest: [] } : undefined;
}

/** 一条命令哪里不对：没有这条命令，或者写了它不认识的旗标、多出来的参数。必填项和值的形状不查：文档里常常只提命令名、值写的是占位符 */
export function commandProblem(line: string): string | undefined {
	const found = resolve(line);
	if (!found) return `没有这条命令：${line}`;
	const command = commands.find((c) => c.name === found.name)!;
	try {
		parseCall(command, found.rest, { ...LOCAL_FLAGS[command.name], ...EXTRA[command.name] });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/不认识|多出来的参数/.test(message)) return `${line}\n  ${message}`;
	}
	return undefined;
}

/** 两种语言里应该一样的部分：哪条命令、带了哪些旗标。参数的值会跟着翻译变，不比 */
export const signature = (line: string): string => [resolve(line)?.name ?? line, ...argvOf(line).filter((a) => a.startsWith("--")).map((a) => a.split("=")[0]!)].join(" ");

/** GitHub 给标题生成锚点的办法：小写，去掉标点，空格换成连字符，重名的加序号 */
export function anchorsOf(markdown: string): Set<string> {
	const seen = new Map<string, number>();
	const out = new Set<string>();
	for (const [, title] of prose(markdown).matchAll(/^#{1,6} +(.+?) *$/gm)) {
		const base = title!.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "").toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, "").replace(/ /g, "-");
		const n = seen.get(base) ?? 0;
		seen.set(base, n + 1);
		out.add(n ? `${base}-${n}` : base);
	}
	return out;
}

/** 这份文档里指不到地方的站内链接 */
export function brokenLinks(path: string, markdown: string, load: (path: string) => string | undefined): string[] {
	const out: string[] = [];
	for (const [, target] of prose(markdown).matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
		if (/^[a-z][a-z0-9+.-]*:/i.test(target!)) continue;
		const [file = "", anchor] = target!.split("#") as [string, string | undefined];
		const at = file === "" ? path : normalize(join(dirname(path), file));
		const text = file === "" ? markdown : load(at);
		if (text === undefined) out.push(`${path} → ${target}：没有这个文件`);
		else if (anchor && at.endsWith(".md") && !anchorsOf(text).has(decodeURIComponent(anchor))) out.push(`${path} → ${target}：没有这个小节`);
	}
	return out;
}

const load = (path: string): string | undefined => {
	const full = join(REPO, path);
	if (!existsSync(full)) return undefined;
	return path.endsWith(".md") ? readFileSync(full, "utf8") : "";
};

describe("中英两份使用文档", () => {
	test("每一对都在，开头互相指得到", () => {
		for (const [zh, en] of PAIRS) {
			const name = (path: string): string => path.split("/").pop()!;
			assert.ok(read(zh).split("\n").slice(0, 6).some((l) => l.includes(`](${name(en)})`)), `${zh} 的开头要有指向 ${name(en)} 的链接`);
			assert.ok(read(en).split("\n").slice(0, 6).some((l) => l.includes(`](${name(zh)})`)), `${en} 的开头要有指向 ${name(zh)} 的链接`);
		}
	});

	test("结构一致：小节、代码块、表格行、图片一样多", () => {
		for (const [zh, en] of PAIRS) assert.deepEqual(shapeOf(read(en)), shapeOf(read(zh)), `${en} 和 ${zh} 的结构不一样：改了一份，另一份也要改`);
	});

	test("教的命令一样：两份里出现的 tna 命令是同一组", () => {
		for (const [zh, en] of PAIRS) assert.deepEqual(taughtCommands(read(en)).map(signature), taughtCommands(read(zh)).map(signature), `${en} 和 ${zh} 教的命令不一样`);
	});

	test("站内链接都指得到：文件在，小节也在", () => {
		const files = [...new Set(PAIRS.flat())];
		assert.deepEqual(files.flatMap((path) => brokenLinks(path, read(path), load)), []);
	});

	test("教的每条命令都存在，旗标是那条命令认得的", () => {
		for (const path of new Set(PAIRS.flat())) assert.deepEqual(taughtCommands(read(path)).map(commandProblem).filter(Boolean), [], path);
		for (const path of GUIDES) {
			const count = taughtCommands(read(path)).length;
			assert.ok(count >= 80, `${path} 里只找到 ${count} 条命令：代码块要用 \`\`\`bash`);
		}
	});
});

describe("写错了会被抓到", () => {
	test("命令", () => {
		for (const ok of ["tna check --demo", "tna", "tna --no-open", "tna --port 9000", "tna <仓库目录>", 'tna delegate "给登录接口加上限流"', "tna decide 3f9a21c0 2", "tna key <provider> --remove", "tna guard --off", "tna memory correct", "tna help memory add", 'tna confirm 3f9a21c0 --step codex="写后端" --step claude="写前端"', "tna tonight --model", "npx tna-cli doctor", "npx -y tna-cli inbox", "npx tna-cli ~/code/myapp", "tna relay deploy", "tna memory"]) assert.equal(commandProblem(ok), undefined, ok);
		assert.match(commandProblem("tna chek")!, /没有这条命令/);
		assert.match(commandProblem("tna check --demos")!, /不认识 --demos/);
		assert.match(commandProblem("tna guard --uninstall")!, /不认识 --uninstall/);
		assert.match(commandProblem("tna accept 3f9a21c0 extra")!, /多出来的参数/);
		assert.match(commandProblem("tna memory forget")!, /没有这条命令/);
		assert.match(commandProblem("npx -y tna-cli chek")!, /没有这条命令/);
		assert.equal(signature('tna check --ok "为什么"'), signature('tna check --ok "why"'));
		assert.notEqual(signature("tna guard --strict"), signature("tna guard --ask"));
		assert.equal(signature("tna <仓库目录>"), "start");
	});

	test("从文档里找命令", () => {
		const doc = "运行 `tna up`，或 `tna logs --lines 100`；`tnax` 不算。\n\n```bash\ntna confirm 1 && tna wait 1\nnpm ci\n```\n\n```\ntna not-bash\n```\n";
		assert.deepEqual(taughtCommands(doc), ["tna confirm 1", "tna wait 1", "tna up", "tna logs --lines 100"]);
	});

	test("结构", () => {
		const zh = "# 标题\n\n## 一\n\n| a |\n|---|\n| 1 |\n\n```bash\n## 不是标题\n| 不是表格 |\n```\n";
		assert.deepEqual(shapeOf(zh), { h2: 1, h3: 0, fences: 1, rows: 3, images: 0 });
		assert.equal(shapeOf(`${zh}\n\`\`\`\n没标语言的也算\n\`\`\`\n`).fences, 2);
		assert.notDeepEqual(shapeOf(`${zh}\n### 多一节\n`), shapeOf(zh));
	});

	test("链接和锚点", () => {
		assert.deepEqual([...anchorsOf("# A\n## 3. 查测试靠不靠得住\n## 和 T3 Code、Orca 的对比\n## What did it decide for you?\n## `tna` 命令\n## 一\n## 一\n")], ["a", "3-查测试靠不靠得住", "和-t3-codeorca-的对比", "what-did-it-decide-for-you", "tna-命令", "一", "一-1"]);
		const files: Record<string, string> = { "docs/a.md": "# A\n## 小节\n", "config/x.yaml": "" };
		const look = (path: string): string | undefined => files[path];
		assert.deepEqual(brokenLinks("docs/b.md", "[好](a.md#小节) [好](#这里) [好](../config/x.yaml) [好](https://example.com/x.md#y)\n## 这里\n", look), []);
		assert.deepEqual(brokenLinks("docs/b.md", '[坏](gone.md "带标题的")\n', look), ["docs/b.md → gone.md：没有这个文件"]);
		assert.deepEqual(brokenLinks("docs/b.md", "[坏](a.md#没有) [坏](gone.md) [坏](#哪里)\n```\n[不算](nope.md)\n```\n", look), ["docs/b.md → a.md#没有：没有这个小节", "docs/b.md → gone.md：没有这个文件", "docs/b.md → #哪里：没有这个小节"]);
	});
});
