/** 起草的回放评测：和 `npm run tna:eval` 同一份样本。提示词或逻辑变差，这里先红。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { againstConfirmed, type DraftCase, sameCriterion, scoreDrafts, scoreHighRisk, scoreWords, type WordSample } from "../src/tna/orchestrator/draft-eval.ts";
import { draftContract, type ProjectInfo } from "../src/tna/orchestrator/drafter.ts";
import type { Criterion } from "../src/tna/types.ts";
import { as, harness } from "./fixtures/tna-fakes.ts";

const { cases, project, promptHash } = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/tna-draft-cases.json"), "utf8")) as { cases: DraftCase[]; project: ProjectInfo; promptHash: string };
const SCRIPT = join(import.meta.dirname, "../scripts/tna-eval.ts");

test("评测脚本不用模型就给出起草一类的结果，全部过闸", () => {
	const out = execFileSync(process.execPath, [SCRIPT], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const lines = out.split("\n").filter((l) => l.includes("契约起草"));
	assert.equal(lines.length, 5, out);
	for (const l of lines) assert.match(l, /^通过/, l);
});

test("没有模型时全是系统补的判据，一个点都没说到；高风险的一件都不许漏拦", async () => {
	const s = await scoreDrafts(cases, project, "none");
	assert.equal(s.points.hit, 0);
	assert.equal(s.filler.count, s.filler.total);
	assert.deepEqual(s.unguarded, []);
	assert.deepEqual(scoreHighRisk(cases).missed, [], "认不出的写在明处：多漏一个就是退步");
});

test("模型编的检查和夹带的命令不采用，改成人来判断", async () => {
	const c = cases.find((x) => x.id === "unknown-check")!;
	const draft = await draftContract({ goal: c.goal, project, taskType: c.taskType, kind: "task", memoryDefaults: [], model: { id: "m", complete: async () => ({ text: c.answer, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 } }) } });
	assert.doesNotMatch(JSON.stringify(draft.contract), /curl/);
	assert.equal(draft.contract.criteria[0]!.check, "human");
});

test("提示词变了要先真起草一遍", async () => {
	let system = "";
	await draftContract({ goal: "x", project, taskType: "chore", kind: "task", memoryDefaults: [], model: { id: "m", complete: async (r) => {
		system = r.system;
		return { text: "{}", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 } };
	} } });
	assert.equal(createHash("sha256").update(system).digest("hex").slice(0, 16), promptHash,
		"起草提示词变了：跑 npm run tna:eval -- --model claude，看过「契约起草」那一段再更新 tests/fixtures/tna-draft-cases.json 的 promptHash");
});

test("拿人确认的判据比：字面差不多的算同一条，命令要一样，系统补的不算", () => {
	const c = (text: string, more: Partial<Criterion> = {}): Criterion => ({ id: text, text, check: "human", status: "pending", evidenceRefs: [], ...more });
	assert.ok(sameCriterion(c("导出的文件只含当前筛选的订单"), c("导出的文件只包含当前筛选出的订单")));
	assert.ok(!sameCriterion(c("单测通过", { command: "npm test" }), c("单测通过", { command: "npm run lint" })));
	const r = againstConfirmed([c("接口超时后提示重试")], [c("接口超时后会提示重试"), c("失败时写日志"), c("单测通过", { filler: true })], "x");
	assert.deepEqual(r, { hit: 1, total: 2, added: ["失败时写日志"] });
});

test("--history：用库里人确认过的契约给草案打分，缺省不打印原文", async () => {
	const h = harness();
	await h.app.start();
	try {
		const id = await h.delegate("改登录文案");
		const draft = h.task(id).draft!;
		h.app.confirmContract(as("alice"), id, { expectedVersion: h.task(id).version, criteria: [...draft.contract.criteria, { id: "n1", text: "英文界面也改了", check: "human" }] });
		await h.idle();
		const file = h.db.get<{ file: string }>("SELECT file FROM pragma_database_list WHERE name='main'")!.file;
		const run = (...more: string[]) => execFileSync(process.execPath, [SCRIPT, file, "--history", "--tenant", "t1", ...more], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		const out = run();
		assert.match(out, /你的历史草案（租户 t1）：人确认过契约的 1 个任务/);
		assert.match(out, /人补了 1 条\n/);
		assert.doesNotMatch(out, /英文界面也改了/);
		assert.match(run("--show-text"), /「英文界面也改了」/);
	} finally {
		await h.close();
	}
});

const sample = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

test("搬走、替换、清空存着的东西，转账、群发、改网络入口、直接写了危险命令的，都算高风险；改代码结构和界面的不算", () => {
	const words = JSON.parse(sample("tna-high-risk-words.json")) as WordSample;
	assert.ok(words.risky.length >= 30 && words.plain.length >= 14);
	assert.deepEqual(scoreWords(words), { missed: [], falseAlarm: [] });
});

test("没照着调过的样本原样留着，只报告；调过的那份不叫召回率", () => {
	assert.equal(createHash("sha256").update(sample("tna-high-risk-holdout.json")).digest("hex"), "3fad6f372b157be85bfc2204873a15290911c3248db9e91787694f62dc805da9", "这份是在改词表之前定下的：不许照着词表改它；照着它改过词表，就换一份新的并更新这里");
	const out = execFileSync(process.execPath, [SCRIPT], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	assert.equal(out.split("\n").filter((l) => /^报告\s+高风险认词，没照着调过的样本/.test(l)).length, 2, out);
	assert.doesNotMatch(out, /高风险目标召回/);
});
