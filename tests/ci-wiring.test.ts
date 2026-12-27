/**
 * CI 里对自己的 PR 跑 tna check 这条线不被顺手拆掉：任务在、跑的是检出来的源码、拿得到完整历史。
 * 另测挑测试文件和算退出码的两个纯函数。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { FALLBACK, importsOf, MAX_TESTS, outcome, relatedTests } from "../scripts/self-check.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

interface Step { uses?: string; run?: string; with?: Record<string, unknown>; "continue-on-error"?: boolean }
interface Job { if?: string; needs?: string | string[]; steps?: Step[]; "continue-on-error"?: boolean }
const ci = parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, Job> };

test("ci.yml 有对自己的 PR 跑 tna check 的任务", () => {
	const job = ci.jobs["self-check"];
	assert.ok(job, "self-check 任务不见了");
	assert.equal(job.if, "github.event_name == 'pull_request'", "只在 PR 上跑：推到 main 和发版时没有可比的目标分支");
	const steps = job.steps ?? [];
	assert.equal(steps.find((s) => s.uses?.startsWith("actions/checkout@"))?.with?.["fetch-depth"], 0, "要完整历史才找得到和目标分支的分叉点");
	assert.ok(steps.some((s) => s.run === "node scripts/self-check.ts"), "要跑 scripts/self-check.ts");
	const step = steps.find((s) => s.run?.includes("scripts/self-check.ts"));
	assert.equal(step?.run, "node scripts/self-check.ts", "不加 || true 之类的尾巴");
	assert.notEqual(step?.["continue-on-error"], true, "这一步不许再放行一次");
	assert.notEqual(job["continue-on-error"], true, "脚本自己决定拦不拦；任务层面再放行一次，连「没查成」都看不见了");
	assert.ok(!steps.some((s) => /npx\b.*tna-cli/.test(s.run ?? "")), "查的是这个 PR 的源码，不是 npm 上发过的版本");
});

test("self-check 跑的是仓库里的源码", () => {
	const script = read("scripts/self-check.ts");
	assert.match(script, /join\(root, "src\/tna\/cli\.ts"\), "check"/);
	assert.ok(!/npx/.test(script.replace(/\/\*[\s\S]*?\*\//g, "")));
});

test("相关的测试：改到的测试在前，引用了改到的源码的在后（近的先），别的不带", () => {
	const files = new Map([
		["tests/a.test.ts", 'import { a } from "../src/a.ts";'],
		["tests/b.test.ts", 'import { b } from "../src/b.ts";\nimport { a } from "../src/a.ts";'],
		["tests/c.test.ts", 'import { c } from "../src/c.ts";'],
		["tests/web.test.ts", 'import { w } from "../web/tna/w.js";'],
		["tests/far.test.ts", 'const { top } = await import("../src/top.ts");'],
		["src/top.ts", 'import { mid } from "./lib/mid.ts";'],
		["src/lib/mid.ts", 'import { a } from "../a.ts";\nimport { deep } from "./deep.ts";'],
		["src/lib/deep.ts", ""], ["src/a.ts", ""], ["src/b.ts", ""], ["src/c.ts", ""], ["web/tna/w.js", ""],
	]);
	assert.deepEqual(relatedTests(["src/b.ts"], files), { tests: ["tests/b.test.ts"], dropped: 0 });
	assert.deepEqual(relatedTests(["tests/c.test.ts", "src/b.ts"], files), { tests: ["tests/c.test.ts", "tests/b.test.ts"], dropped: 0 });
	assert.deepEqual(relatedTests(["web/tna/w.js"], files), { tests: ["tests/web.test.ts"], dropped: 0 });
	// 隔着几层引用的也找得到；直接引用的排在前面
	assert.deepEqual(relatedTests(["src/lib/deep.ts"], files), { tests: ["tests/far.test.ts"], dropped: 0 });
	assert.deepEqual(relatedTests(["src/a.ts"], files), { tests: ["tests/a.test.ts", "tests/b.test.ts", "tests/far.test.ts"], dropped: 0 });
	assert.deepEqual(relatedTests(["src/a.ts"], files, 2), { tests: ["tests/a.test.ts", "tests/b.test.ts"], dropped: 1 });
	// 文档、配置、已经删掉的测试都挑不出相关的测试
	assert.deepEqual(relatedTests(["README.md", "docs/a.md", "tests/gone.test.ts", "tests/fixtures/x.json"], files), { tests: [], dropped: 0 });
	// 不只认 import：把源码文件当子进程起的测试也算引用了它；包名不算
	assert.deepEqual(importsOf("tests/x.test.ts", 'import "../src/side.ts";\nexport * from "./helper.ts";\nimport y from "yaml";\nconst CLI = resolve(import.meta.dirname, "../src/cli.ts");'), ["src/side.ts", "tests/helper.ts", "src/cli.ts"]);
	assert.ok(MAX_TESTS >= 4 && MAX_TESTS <= 20);
});

test("一个相关的测试都没有时也照样查：删掉测试文件不能悄悄过去", () => {
	const script = read("scripts/self-check.ts");
	assert.ok(existsSync(join(REPO, FALLBACK)), "垫底的测试文件要存在");
	assert.match(script, /related\.tests\.length \? related\.tests : \[FALLBACK\]/);
	// 真的走一遍：在一个副本里删掉一个测试文件，脚本要把它标出来
	const copy = mkdtempSync(join(tmpdir(), "self-check-"));
	try {
		const git = (...args: string[]) => execFileSync("git", ["-C", copy, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
		for (const path of ["scripts/self-check.ts", "src", "web/tna", "config", "package.json", "tsconfig.json", FALLBACK, "docs/tna/technical-design.md"]) cpSync(join(REPO, path), join(copy, path), { recursive: true });
		symlinkSync(join(REPO, "node_modules"), join(copy, "node_modules"));
		writeFileSync(join(copy, ".gitignore"), "node_modules\n");
		writeFileSync(join(copy, "tests/gone.test.ts"), 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("x", () => assert.equal(1, 1));\n');
		git("init", "-q", "-b", "main");
		git("add", "-A");
		git("commit", "-qm", "base");
		rmSync(join(copy, "tests/gone.test.ts"));
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GITHUB_") && !key.startsWith("GIT_") && key !== "TNA_AGENT_RUN"));
		const run = spawnSync(process.execPath, [join(copy, "scripts/self-check.ts"), "--fail"], { cwd: copy, encoding: "utf8", env: { ...env, TNA_LANG: "zh", NODE_NO_WARNINGS: "1" } });
		assert.match(run.stdout, /没有哪个测试引用了改到的文件/);
		assert.match(run.stdout, /tests\/gone\.test\.ts/, run.stdout + run.stderr);
		assert.equal(run.status, 1, "删了测试文件：加 --fail 时要拦");
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
});

test("退出码：改松了只标不拦，--fail 才拦；没查成也说出来", () => {
	assert.deepEqual(outcome(0, false), { exit: 0 });
	assert.equal(outcome(1, false).exit, 0);
	assert.match(outcome(1, false).warning!, /改松/);
	assert.equal(outcome(1, true).exit, 1);
	assert.equal(outcome(2, true).exit, 0);
	assert.match(outcome(2, false).warning!, /没有查成/);
	// 别的退出码是脚本自己坏了，不能当成查过了
	assert.deepEqual(outcome(130, false), { exit: 130 });
	// 被信号杀掉没有退出码：不能说成「测试被改松了」
	assert.match(outcome(null, true).warning!, /没有查成/);
	assert.equal(outcome(null, true).exit, 0);
});
