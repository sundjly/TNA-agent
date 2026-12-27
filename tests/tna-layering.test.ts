/**
 * 依赖方向的围栏（技术方案 §3）：`api → orchestrator → {task, memory, review} → {db, types}`。
 * 三个领域模块互不引用，只由编排器组合；编排器不往上引用接口、命令行和集成。
 * 扫的是源码里的 import，不跑代码。现有的越界一处处具名列在 EXCEPTIONS 里：只许减，不许悄悄加。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const TNA = "src/tna";

/** 每一层除了自己的目录，还能引用什么。写的是 src/tna 下的目录名或文件名 */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
	task: ["types.ts", "db.ts"],
	memory: ["types.ts", "db.ts"],
	review: ["types.ts", "db.ts", "zoned.ts"],
};
/** 编排器不许碰的：在它上面的，和「拿掉它其余部分照常运行」的 */
const ABOVE_ORCHESTRATOR: readonly string[] = ["api", "cli", "cli.ts", "main.ts", "mcp", "integrations", "enterprise", "devices", "push", "relay", "practice"];

/** 现有的越界：`从哪个文件 → 引用了什么`，各写一句为什么留着 */
const EXCEPTIONS: Readonly<Record<string, string>> = {
	"src/tna/review/risk.ts → src/tna/evidence/counter.ts": "风险要读反证的结论；counter.ts 自己只带类型引用回 review 与 orchestrator",
	"src/tna/review/card.ts → web/tna/constraints.js": "约束的写法前后端共用一份解析",
	"src/tna/review/constraints.ts → web/tna/constraints.js": "同上",
	"src/tna/memory/gate.ts → src/modelgw/secrets.ts": "写入门控复用模型网关的密钥扫描",
	"src/tna/memory/service.ts → src/modelgw/secrets.ts": "同上",
};

export interface Edge { from: string; to: string }

/** 去掉注释再找：注释里举的例子不算引用 */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** 一个文件引用了哪些相对路径（静态 import / export from / 动态 import） */
export function importsOf(path: string, source: string): Edge[] {
	const found = new Set<string>();
	for (const m of code(source).matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g)) found.add(m[1]!);
	return [...found].map((spec) => ({ from: path, to: posix.normalize(posix.join(posix.dirname(path), spec)) }));
}

/** src/tna/review/card.ts → review；src/tna/db.ts → db.ts；仓库别处 → undefined */
function layerOf(path: string): string | undefined {
	if (!path.startsWith(`${TNA}/`)) return undefined;
	return path.slice(TNA.length + 1).split("/")[0];
}

/** 越界的引用：没在 EXCEPTIONS 里的都算 */
export function violations(edges: readonly Edge[], exceptions: Readonly<Record<string, string>> = EXCEPTIONS): string[] {
	const out: string[] = [];
	for (const { from, to } of edges) {
		const layer = layerOf(from);
		if (layer === undefined) continue;
		const target = layerOf(to);
		if (target === layer) continue;
		const key = `${from} → ${to}`;
		if (key in exceptions) continue;
		const allowed = ALLOWED[layer];
		if (allowed) {
			if (target === undefined || !allowed.includes(target)) out.push(key);
		} else if (layer === "orchestrator" && target !== undefined && ABOVE_ORCHESTRATOR.includes(target)) {
			out.push(key);
		}
	}
	return out.sort();
}

function walk(dir: string): string[] {
	return readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = posix.join(dir, entry.name);
		return entry.isDirectory() ? walk(path) : /\.ts$/.test(entry.name) ? [path] : [];
	});
}

const LAYERS = [...Object.keys(ALLOWED), "orchestrator"];
const edges = LAYERS.flatMap((layer) => walk(`${TNA}/${layer}`)).flatMap((path) => importsOf(path, readFileSync(join(REPO, path), "utf8")));

test("扫得到东西 —— 否则下面几条是空转", () => {
	for (const layer of LAYERS) assert.ok(edges.some((e) => layerOf(e.from) === layer), `${layer} 一条 import 都没扫到`);
	assert.ok(edges.some((e) => e.from.startsWith(`${TNA}/orchestrator/`) && layerOf(e.to) === "task"), "编排器引用 task 这条边应该在");
	// 多行 import、带 type 的、动态的都认得
	assert.deepEqual(importsOf("src/tna/task/a.ts", 'import {\n\ta,\n\ttype B,\n} from "../db.ts";\nexport type { C } from "./c.ts";\nconst m = await import("../types.ts");\nimport "../zoned.ts";\n// import x from "../memory/store.ts";').map((e) => e.to).sort(), ["src/tna/db.ts", "src/tna/task/c.ts", "src/tna/types.ts", "src/tna/zoned.ts"]);
});

test("task、memory、review 互不引用，也不往上引用编排器和接口", () => {
	assert.deepEqual(violations(edges.filter((e) => layerOf(e.from) !== "orchestrator")), [], "领域模块只能引用自己、types.ts 和 db.ts：要组合几个模块，放到 orchestrator/ 里做");
});

test("编排器不往上引用接口、命令行和集成", () => {
	assert.deepEqual(violations(edges.filter((e) => layerOf(e.from) === "orchestrator")), [], "orchestrator/ 需要的能力由上层经端口（ports.ts）传进来");
});

test("故意加一条反向引用会被抓到", () => {
	const reverse = (from: string, spec: string) => violations(importsOf(from, `import { x } from "${spec}";`), {});
	assert.deepEqual(reverse("src/tna/task/store.ts", "../memory/store.ts"), ["src/tna/task/store.ts → src/tna/memory/store.ts"]);
	assert.deepEqual(reverse("src/tna/memory/gate.ts", "../review/risk.ts"), ["src/tna/memory/gate.ts → src/tna/review/risk.ts"]);
	assert.deepEqual(reverse("src/tna/review/card.ts", "../orchestrator/core.ts"), ["src/tna/review/card.ts → src/tna/orchestrator/core.ts"]);
	assert.deepEqual(reverse("src/tna/review/card.ts", "../api/http.ts"), ["src/tna/review/card.ts → src/tna/api/http.ts"]);
	assert.deepEqual(reverse("src/tna/task/store.ts", "../../gateway/server.ts"), ["src/tna/task/store.ts → src/gateway/server.ts"]);
	assert.deepEqual(reverse("src/tna/orchestrator/core.ts", "../api/http.ts"), ["src/tna/orchestrator/core.ts → src/tna/api/http.ts"]);
	assert.deepEqual(reverse("src/tna/orchestrator/core.ts", "../integrations/github.ts"), ["src/tna/orchestrator/core.ts → src/tna/integrations/github.ts"]);
	// 允许的方向不报
	assert.deepEqual(reverse("src/tna/orchestrator/core.ts", "../task/store.ts"), []);
	assert.deepEqual(reverse("src/tna/review/card.ts", "../db.ts"), []);
});

test("例外清单没有过期的条目", () => {
	const live = new Set(edges.map((e) => `${e.from} → ${e.to}`));
	assert.deepEqual(Object.keys(EXCEPTIONS).filter((key) => !live.has(key)), [], "这条越界已经不存在了：从 EXCEPTIONS 里删掉");
	// 每条例外确实是越界，不是多写的
	assert.deepEqual(violations(edges, {}), Object.keys(EXCEPTIONS).sort());
});

test("扫的目录和技术方案写的一致", () => {
	const design = readFileSync(join(REPO, "docs/tna/technical-design.md"), "utf8");
	assert.ok(design.includes("`api → orchestrator → {task, memory, review} → {db, types}`"), "技术方案 §3 的依赖方向改了：这份围栏要跟着改");
	assert.ok(design.includes(relative(REPO, fileURLToPath(import.meta.url)).replaceAll("\\", "/")), "技术方案 §3 要写明由哪个测试守着");
});
