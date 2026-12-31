/**
 * 改坏的那一份还能不能解析（技术方案 §6.3.1）：解析不了的，检查挂了也不说明有检查盯着。只解析，不执行。
 * JS、TS 用 Node 自带的解析器，Python 用本机的 python3；别的语言、JSX、原文就解析不了的，回答不了。
 */
import { execFile } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";

const JS = /\.[mc]?js$/i;
const TS = /\.[mc]?ts$/i;
const PYTHON = /\.py$/i;
const TIMEOUT_MS = 10_000;
/** 3 = 语法错误；其他非零是解析器自己的毛病 */
const PARSE = "import ast,sys\ntry: ast.parse(sys.stdin.buffer.read())\nexcept (SyntaxError, ValueError): sys.exit(3)";

/** 去掉类型之后的代码；undefined = 语法错误，null = 说不清 */
function stripped(text: string): string | undefined | null {
	for (const mode of ["strip", "transform"] as const) {
		try {
			// 新版 @types/node 按新版 Node 写，不列 transform；手机工程用的就是那一份。真不认的 Node 会报参数错，落到「说不清」
			return stripTypeScriptTypes(text, { mode } as { mode: "strip" });
		} catch (err) {
			const { code } = err as { code?: string };
			if (code === "ERR_INVALID_TYPESCRIPT_SYNTAX") return undefined;
			// 枚举之类只有转换模式认得
			if (code !== "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return null;
		}
	}
	return null;
}

const python = (text: string): Promise<boolean | null> => new Promise((done) => {
	const child = execFile("python3", ["-I", "-c", PARSE], { timeout: TIMEOUT_MS }, (err) => done(!err ? true : err.code === 3 ? false : null));
	child.stdin?.on("error", () => {});
	child.stdin?.end(text);
});

/**
 * 返回一个判断：这份改法值不值得试。语法错误的不值得；只动了类型、运行起来没有区别的也不值得（永远不会有测试发现）。
 * 没有可用的解析器时返回 undefined，调用方只能靠改法本身的规矩。
 */
export async function parserFor(path: string, original: string): Promise<((mutant: string) => Promise<boolean>) | undefined> {
	if (PYTHON.test(path)) return await python(original) ? async (mutant) => await python(mutant) !== false : undefined;
	if (!JS.test(path) && !TS.test(path)) return undefined;
	const squeeze = (s: string) => s.replace(/\s+/g, "");
	const before = stripped(original);
	// JS 里去得掉类型，说明它其实不是合法的 JS
	if (typeof before !== "string" || (JS.test(path) && before !== original)) return undefined;
	return async (mutant) => {
		const after = stripped(mutant);
		if (after === null) return true;
		return after !== undefined && squeeze(after) !== squeeze(before) && (TS.test(path) || after === mutant);
	};
}
