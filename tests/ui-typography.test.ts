/**
 * 界面排版守卫（规则见 AGENTS.md「界面排版」）：字号、行高、字重、字体只走角色令牌，
 * 令牌出处是 web/tna/app.css 的 :root。解析是正则级的轻量解析，只够查这几类声明。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

/** 主应用的值：角色 → [字号, 行高]。全仓库只有这 8 个角色 */
const SCALE: Record<string, [string, string]> = {
	micro: ["11px", "16px"], meta: ["12px", "18px"], aux: ["13px", "20px"], body: ["14px", "22px"],
	read: ["15px", "24px"], title: ["16px", "24px"], head: ["20px", "28px"], figure: ["24px", "32px"],
};

const MAIN = "web/tna/app.css";
/** 网页界面：同一组里的文件共用令牌定义 */
const INTERFACES = [
	[MAIN, "web/tna/review.css"],
	["web/app.css"],
	["relay/public/relay.css"],
	["apps/desktop/src/ui/welcome.css"],
	["src/tna/cli/morning.html"],
];

interface Decl { prop: string; value: string; text: string }
interface Rule { selector: string; decls: Decl[] }

const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, " ");
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
const styleOf = (file: string, text: string): string =>
	file.endsWith(".html") ? [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]!).join("\n") : text;

/** 一对花括号里直接写的声明算一条规则；@media 里的、嵌套的同样各算一条。引号和括号里的 ; { } 不切 */
function parseRules(css: string): Rule[] {
	const rules: Rule[] = [];
	const stack: Rule[] = [];
	let buffer = "";
	const flush = () => {
		const rule = stack.at(-1);
		const match = /^\s*([-\w]+)\s*:([\s\S]*)$/.exec(buffer);
		if (rule && match) {
			const prop = match[1]!.startsWith("--") ? match[1]! : match[1]!.toLowerCase();
			const value = squash(match[2]!.replace(/!\s*important/i, ""));
			rule.decls.push({ prop, value, text: `${squash(rule.selector)} { ${squash(buffer)} }` });
		}
		buffer = "";
	};
	for (const [token] of stripComments(css).matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|[\s\S]/g)) {
		if (token === "{") {
			stack.push({ selector: buffer, decls: [] });
			buffer = "";
		} else if (token === ";") flush();
		else if (token === "}") {
			flush();
			const rule = stack.pop();
			if (rule) rules.push(rule);
		} else buffer += token;
	}
	return rules;
}

const FS = String.raw`var\(--fs-[\w-]+\)`;
const LH = String.raw`var\(--lh-[\w-]+\)`;
const FAMILY = String.raw`var\(--(?:font-ui|mono)\)`;
const ALLOWED: Record<string, RegExp> = {
	"font-size": new RegExp(`^(?:${FS}|inherit)$`),
	font: new RegExp(String.raw`^(?:inherit|(?:var\(--fw-(?:regular|strong)\) )?${FS}(?: ?/ ?(?:${LH}|1))? ${FAMILY})$`),
	"font-weight": /^(?:var\(--fw-(?:regular|strong)\)|inherit)$/,
	"line-height": new RegExp(`^(?:${LH}|1|inherit|normal)$`),
	"font-family": new RegExp(`^(?:${FAMILY}|inherit)$`),
};

/** a. 令牌定义之外不写裸值 */
const rawValues = (css: string): string[] =>
	parseRules(css).flatMap((rule) => rule.decls).filter((d) => Object.hasOwn(ALLOWED, d.prop) && !ALLOWED[d.prop]!.test(d.value)).map((d) => d.text);

/** b. 角色名之外的 --fs-* / --lh-*（定义或引用） */
const unknownRoles = (text: string): string[] =>
	[...new Set([...stripComments(text).matchAll(/(?<![\w-])--(?:fs|lh)-([\w-]*)/g)].filter((m) => !Object.hasOwn(SCALE, m[1]!)).map((m) => m[0]))];

/** c. 用了但整个界面都没定义的令牌 */
function undefinedTokens(sources: string[]): string[] {
	const defined = new Set(sources.flatMap(parseRules).flatMap((rule) => rule.decls.map((d) => d.prop)));
	const used = sources.flatMap((css) => [...stripComments(css).matchAll(/var\(\s*(--(?:fs|lh|fw)-[\w-]+|--font-ui(?![\w-]))/g)].map((m) => m[1]!));
	return [...new Set(used)].filter((name) => !defined.has(name));
}

/** d. 和主应用的定义对不上的字体栈、字重 */
function driftedTokens(css: string, main: string): string[] {
	const defs = (source: string) => parseRules(source).flatMap((rule) => rule.decls);
	const reference = new Map(defs(main).map((d) => [d.prop, d.value]));
	const expected: Record<string, string | undefined> = {
		"--font-ui": reference.get("--font-ui"), "--mono": reference.get("--mono"), "--fw-regular": "400", "--fw-strong": "600",
	};
	return defs(css).filter((d) => Object.hasOwn(expected, d.prop) && d.value !== expected[d.prop]).map((d) => `${d.text}（应为 ${expected[d.prop] ?? "主应用里的定义，但主应用没有"}）`);
}

/** e. 主应用的 8 对字号/行高 */
function wrongScale(css: string): string[] {
	const decls = parseRules(css).flatMap((rule) => rule.decls);
	return Object.entries(SCALE).flatMap(([role, pair]) => pair.flatMap((value, i) => {
		const name = `--${i === 0 ? "fs" : "lh"}-${role}`;
		const found = decls.filter((d) => d.prop === name);
		if (found.length === 0) return [`缺 ${name}: ${value}`];
		return found.filter((d) => d.value !== value).map((d) => `${d.text}（应为 ${value}）`);
	}));
}

/** f. 设了字号却没在同一条规则里设行高 */
const unpaired = (css: string): string[] => parseRules(css).flatMap(({ decls }) => {
	if (decls.some((d) => d.prop === "line-height")) return [];
	const size = decls.find((d) => d.prop === "font-size");
	// font 简写：带 /行高 才算成对；inherit 连行高一起继承
	const short = decls.findLast((d) => d.prop === "font");
	if (short && (short.value === "inherit" || short.value.includes("/"))) return [];
	const bare = size ?? (short && /var\(--fs-|\d(?:px|rem|em)\b/.test(short.value) ? short : undefined);
	return bare ? [bare.text] : [];
});

/** g. 界面根上缺的全局设置 */
function missingGlobals(sources: string[]): string[] {
	const root = sources.flatMap(parseRules).filter((rule) => /(?:^|,)\s*(?::root|html|body)(?![\w-])/.test(rule.selector)).flatMap((rule) => rule.decls);
	return [["-webkit-font-smoothing", "antialiased"], ["-moz-osx-font-smoothing", "grayscale"], ["text-autospace", "normal"]]
		.filter(([prop, value]) => !root.some((d) => d.prop === prop && d.value === value))
		.map(([prop, value]) => `${prop}: ${value}`);
}

/** i. 等宽文字没关自动中英间距：声明了等宽字体的选择器，以及本界面里出现过的 code/pre，都要在关掉它的规则里点名 */
function autospacedMono(sources: string[]): string[] {
	const rules = sources.flatMap(parseRules);
	// 按顶层逗号切选择器列表，:is(a, b) 里的不切
	const list = (selector: string) => squash(selector).split(/,(?![^()]*\))/).map((s) => s.trim());
	const off = new Set(rules.filter((r) => r.decls.some((d) => d.prop === "text-autospace" && d.value === "no-autospace")).flatMap((r) => list(r.selector)));
	const mono = rules.filter((r) => r.decls.some((d) => (d.prop === "font" || d.prop === "font-family") && d.value.includes("var(--mono)"))).flatMap((r) => list(r.selector));
	if (mono.length === 0) return [];
	const all = rules.flatMap((r) => list(r.selector));
	const tags = ["code", "pre"].filter((tag) => all.some((s) => new RegExp(String.raw`(?:^|[\s>+~])${tag}(?![\w-])`).test(s)));
	return [...new Set([...mono, ...tags])].filter((s) => !off.has(s));
}

/** h. 手机端的裸字号：fontSize: 数字，或 <T size={数字}>（Icon 的 size 是图标尺寸，不算） */
function rawMobileSizes(source: string): string[] {
	const code = stripComments(source).replace(/(^|\s)\/\/.*$/gm, "$1");
	const found = [...code.matchAll(/\bfontSize\s*:\s*-?\.?\d[\d.]*/g)].map((m) => m[0]);
	for (const start of code.matchAll(/<T(?=\s)/g)) {
		let depth = 0;
		let quote = "";
		for (let i = start.index + 2; i < code.length; i++) {
			const c = code[i];
			if (quote) { if (c === quote) quote = ""; }
			else if (c === '"' || c === "'" || c === "`") quote = c;
			else if (c === "{") depth++;
			else if (c === "}") depth--;
			else if (depth === 0 && c === ">") break;
			else if (depth === 0) {
				const size = /^\ssize=\{\s*-?\.?\d[\d.]*\s*\}/.exec(code.slice(i, i + 40));
				if (size) found.push(`<T …${size[0]}`);
			}
		}
	}
	return found;
}

const read = (file: string): string => readFileSync(join(REPO, file), "utf8");
const css = (file: string): string => styleOf(file, read(file));
const none = (file: string, problems: string[], what: string) =>
	assert.equal(problems.length, 0, `${file} ${what}（${problems.length} 处）：\n  ${problems.join("\n  ")}`);

for (const group of INTERFACES) {
	const name = group.join(" + ");
	for (const file of group) {
		test(`${file}：字号、行高、字重、字体只用令牌`, () => none(file, rawValues(css(file)), "有令牌之外的写法"));
		test(`${file}：角色名只有 8 个`, () => none(file, unknownRoles(read(file)), "出现了不认识的角色"));
		test(`${file}：字体和字重的定义与主应用一致`, () => none(file, driftedTokens(css(file), css(MAIN)), "的定义和主应用不一致"));
		test(`${file}：设了字号的规则同时设行高`, () => none(file, unpaired(css(file)), "有字号没配行高的规则"));
	}
	test(`${name}：用到的排版令牌在本界面有定义`, () => none(name, undefinedTokens(group.map(css)), "用了没定义的令牌"));
	test(`${name}：根上开抗锯齿和中英间距`, () => none(name, missingGlobals(group.map(css)), "缺全局声明"));
	test(`${name}：等宽文字关掉中英间距`, () => none(name, autospacedMono(group.map(css)), "没关自动中英间距"));
}

test(`${MAIN}：8 对字号和行高是规定值`, () => none(MAIN, wrongScale(css(MAIN)), "的字号/行高令牌不对"));

const MOBILE = [
	"apps/mobile/App.tsx",
	...readdirSync(join(REPO, "apps/mobile/src"), { recursive: true, encoding: "utf8" })
		.filter((file) => /\.tsx?$/.test(file)).map((file) => `apps/mobile/src/${file}`)
		.filter((file) => file !== "apps/mobile/src/ui/theme.ts").sort(),
];
for (const file of MOBILE) test(`${file}：不写数字字号`, () => none(file, rawMobileSizes(read(file)), "写了数字字号"));

// ---- 自检：检查函数本身对合规的不报、对违规的各报一条 ----

const GOOD = `
:root { --font-ui: system-ui, sans-serif; --mono: monospace; --fw-regular: 400; --fw-strong: 600; --fs-body: 14px; --lh-body: 22px; --fs-micro: 11px; --lh-micro: 16px; }
body { font: var(--fw-regular) var(--fs-body)/var(--lh-body) var(--font-ui); -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; text-autospace: normal; }
/* font-size: 99px; --fs-huge */
@media (max-width: 1px) { .a { font-size: var(--fs-micro); line-height: 1; font-weight: var(--fw-strong) !important; font-family: var(--mono) } }
.b::after { content: "; font-size: 9px }"; font: inherit; }
.c { font-size: inherit; line-height: inherit; font-weight: inherit; font-family: inherit; }
.d { font: var(--fs-micro) / 1 var(--mono); line-height: normal; }
`;

test("自检：合规写法一条都不报", () => {
	assert.deepEqual([rawValues(GOOD), unknownRoles(GOOD), undefinedTokens([GOOD]), driftedTokens(GOOD, GOOD), unpaired(GOOD), missingGlobals([GOOD])], [[], [], [], [], [], []]);
});

test("自检：令牌之外的写法各报一条", () => {
	for (const bad of [
		"font-size: 14px", "font-size: var(--font)", "font-size: var(--fs-body, 14px)",
		"font: 14px/1.6 system-ui", "font: var(--fs-body)/1.6 var(--font-ui)", "font: 600 var(--fs-body)/var(--lh-body) var(--mono)",
		"font-weight: 600", "font-weight: bold", "line-height: 1.6", "line-height: 20px", "font-family: monospace",
	]) assert.equal(rawValues(`@media print { .x { ${bad}; } }`).length, 1, bad);
});

test("自检：角色、定义、取值的违规各报一条", () => {
	assert.deepEqual(unknownRoles(".x { font-size: var(--fs-huge); }"), ["--fs-huge"]);
	assert.deepEqual(unknownRoles(":root { --lh-tiny: 1px; }"), ["--lh-tiny"]);
	assert.deepEqual(undefinedTokens([".x { font-weight: var(--fw-strong); }"]), ["--fw-strong"]);
	assert.deepEqual(undefinedTokens([".x { font-family: var(--font-ui); }", ":root { --font-ui: serif; }"]), []);
	for (const bad of ["--font-ui: serif", "--mono: serif", "--fw-regular: 500", "--fw-strong: 700"]) assert.equal(driftedTokens(`:root { ${bad}; }`, GOOD).length, 1, bad);
	const full = `:root { ${Object.entries(SCALE).map(([role, [size, height]]) => `--fs-${role}: ${size}; --lh-${role}: ${height};`).join(" ")} }`;
	assert.deepEqual(wrongScale(full), []);
	assert.equal(wrongScale(full.replace("--fs-read: 15px", "--fs-read: 17px")).length, 1);
	assert.equal(wrongScale(full.replace("--lh-head: 28px;", "")).length, 1);
});

test("自检：缺行高、缺全局声明各报一条", () => {
	assert.equal(unpaired(".x { font-size: var(--fs-body); } .y { line-height: var(--lh-body); }").length, 1);
	assert.equal(unpaired("@media print { .x { font: var(--fs-body) var(--mono); } }").length, 1);
	assert.deepEqual(missingGlobals(["body { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }"]), ["text-autospace: normal"]);
	assert.deepEqual(missingGlobals(["body { -webkit-font-smoothing: antialiased; text-autospace: normal; }"]), ["-moz-osx-font-smoothing: grayscale"]);
	assert.deepEqual(missingGlobals([":root { text-autospace: normal; } .x { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }"]), ["-webkit-font-smoothing: antialiased", "-moz-osx-font-smoothing: grayscale"]);
});

test("自检：等宽文字关掉中英间距", () => {
	assert.deepEqual(autospacedMono(["code, pre, .a { text-autospace: no-autospace; } .a { font-family: var(--mono); } .b code { color: red; }"]), []);
	assert.deepEqual(autospacedMono(["pre { text-autospace: no-autospace; } .a { font: var(--fs-meta) var(--mono); } .b code { color: red; }"]), [".a", "code"]);
});

test("自检：手机端只认 fontSize 和 <T size>", () => {
	assert.deepEqual(rawMobileSizes("<T size={TYPE.body.size}><Icon size={22} /></T>; <Icon size={22} />; const s = { fontSize: TYPE.body.size }; // fontSize: 3"), []);
	assert.equal(rawMobileSizes("const s = { fontSize: 14 };").length, 1);
	assert.equal(rawMobileSizes('<T tone="muted" onPress={() => go()}\n\tsize={13}>x</T>').length, 1);
});
