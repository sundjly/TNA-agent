/**
 * 手机核心代码在主工程的测试里也过一次类型检查。
 *
 * 手机工程有自己的依赖和 tsconfig，仓库根的 `npm run typecheck` 不看它；重名的方法（后一个悄悄盖掉前一个）、
 * 调错的接口只有打包应用的那条流水线才发现。这里不装手机工程的依赖就能查，约一两秒。
 * 界面（`.tsx`）要 React Native 的类型，仍由手机工程自己的 `npm run typecheck` 查。
 */
import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = join(import.meta.dirname, "..");
const files = globSync("apps/mobile/src/core/*.ts", { cwd: ROOT }).map((f) => join(ROOT, f));

/** 查出来的错，一行一个。`overlay` 顶替某个文件的内容，用来证明它真的会红 */
function check(overlay: Record<string, string> = {}): string[] {
	const options: ts.CompilerOptions = {
		noEmit: true, strict: true, noUncheckedIndexedAccess: true, allowImportingTsExtensions: true, skipLibCheck: true,
		target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
		lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
		types: ["node"], typeRoots: [join(fileURLToPath(import.meta.resolve("@types/node/package.json")), "../..")],
	};
	const host = ts.createCompilerHost(options);
	const read = host.readFile.bind(host), source = host.getSourceFile.bind(host);
	host.readFile = (name) => overlay[name] ?? read(name);
	host.getSourceFile = (name, target, ...rest) => overlay[name] === undefined ? source(name, target, ...rest) : ts.createSourceFile(name, overlay[name], target);
	return ts.getPreEmitDiagnostics(ts.createProgram(files, options, host)).flatMap((d) => {
		const text = ts.flattenDiagnosticMessageText(d.messageText, "\n");
		// 只有手机工程才装的加密库；主工程里没有，不算错
		if (d.code === 2307 && /module '@noble\//.test(text)) return [];
		const at = d.file ? `${relative(ROOT, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}` : "";
		return [`${at} TS${d.code} ${text}`];
	});
}

test("手机核心代码过类型检查：没有重名的方法", () => {
	assert.ok(files.some((f) => f.endsWith("connection.ts")), "没找到手机核心代码，等于没查");
	assert.deepEqual(check(), []);
});

test("重名的方法查得出来", () => {
	const file = files.find((f) => f.endsWith("connection.ts"))!;
	const twice = ts.sys.readFile(file)!.replace("async followNote(", "async follow(");
	assert.match(check({ [file]: twice }).join("\n"), /connection\.ts:\d+ TS2393 /);
});
