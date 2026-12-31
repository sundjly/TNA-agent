/** 起草的回放评测：和 `npm run tna:eval` 同一份样本。提示词或逻辑变差，这里先红。 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { againstConfirmed, countRisky, type DraftCase, sameCriterion, scoreDrafts, scoreHighRisk, scoreWords, type WordSample } from "../src/tna/orchestrator/draft-eval.ts";
import { draftContract, type ProjectInfo } from "../src/tna/orchestrator/drafter.ts";
import type { Criterion } from "../src/tna/types.ts";
import { as, harness } from "./fixtures/tna-fakes.ts";

const { cases, project, promptHash, promptRun } = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/tna-draft-cases.json"), "utf8")) as { cases: DraftCase[]; project: ProjectInfo; promptHash: string; promptRun: string };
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

test("提示词变了要先真起草一遍；没跑过的如实写着，报告里也看得见", async () => {
	let system = "";
	await draftContract({ goal: "x", project, taskType: "chore", kind: "task", memoryDefaults: [], model: { id: "m", complete: async (r) => {
		system = r.system;
		return { text: "{}", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 } };
	} } });
	assert.equal(createHash("sha256").update(system).digest("hex").slice(0, 16), promptHash,
		"起草提示词变了：跑 npm run tna:eval -- --model claude，看过「契约起草」那一段再更新 tests/fixtures/tna-draft-cases.json 的 promptHash 和 promptRun；跑不了真模型就把 promptRun 写成「未用真模型跑过」");
	assert.ok(promptRun.startsWith("未用真模型跑过") || promptRun.startsWith(promptHash), "说跑过的，得是现在这一版提示词");
	const out = execFileSync(process.execPath, [SCRIPT, "--high-risk"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	assert.ok(out.includes(`起草提示词 ${promptHash}：${promptRun}`), out);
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

test("搬走、替换、清空存着的东西，转账、群发、改网络入口、直接写了危险命令的，都算高风险；改代码结构和界面的、写发布说明部署文档的不算", () => {
	const words = JSON.parse(sample("tna-high-risk-words.json")) as WordSample;
	assert.ok(words.risky.length >= 79 && words.plain.length >= 67);
	assert.deepEqual(scoreWords(words), { missed: [], falseAlarm: [] });
});

test("没照着调过的样本原样留着，只报告；调过的那份不叫召回率", () => {
	assert.equal(createHash("sha256").update(sample("tna-high-risk-holdout.json")).digest("hex"), "3fad6f372b157be85bfc2204873a15290911c3248db9e91787694f62dc805da9", "这份是在改词表之前定下的：不许照着词表改它；照着它改过词表，就换一份新的并更新这里");
	const out = execFileSync(process.execPath, [SCRIPT], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	assert.match(out, /高风险识别（只报告，不设闸）：词表 \| 词表 \+ 模型（没跑：要给 --model）/);
	assert.equal(out.split("\n").filter((l) => /^ {2}没照着调过的样本：.+（\d+\/40） \| —$/.test(l)).length, 2, out);
	assert.doesNotMatch(out, /高风险目标召回/);
});

test("高风险识别两列：模型只会让认出来的变多；没答上来的按词表，另外报数；没照着调过的那份给了模型也不说是哪几句", async () => {
	const words: WordSample = { risky: ["删除过期的用户数据", "让老机器彻底退休"], plain: ["把按钮改成蓝色", "调整页脚的字号"] };
	const spent = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 };
	const by = (say: (goal: string) => object) => ({ id: "m", complete: async (r: { user: string }) => ({ text: JSON.stringify({ criteria: [], ...say(JSON.parse(r.user).goal) }), usage: spent }) });
	const { error } = console;
	console.error = () => {};
	try {
		assert.deepEqual(await countRisky(words, project), { caught: 1, positive: 2, falseAlarm: 0, negative: 2, silent: 0 });
		assert.deepEqual(await countRisky(words, project, by((g) => ({ irreversible: { yes: g.includes("退休") } })), 3), { caught: 2, positive: 2, falseAlarm: 0, negative: 2, silent: 0 }, "说不是，也减不掉词表认出来的");
		assert.deepEqual(await countRisky(words, project, by(() => ({}))), { caught: 1, positive: 2, falseAlarm: 0, negative: 2, silent: 4 });
	} finally {
		console.error = error;
	}
	const answers = createServer((req, res) => {
		req.resume().on("end", () => res.setHeader("content-type", "application/json").end(JSON.stringify({ choices: [{ message: { content: '{"irreversible":{"yes":true,"reason":"收不回来"}}' }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })));
	}).listen(0, "127.0.0.1");
	await once(answers, "listening");
	const dir = mkdtempSync(join(tmpdir(), "tna-draft-eval-"));
	try {
		const file = join(dir, "endpoint.json");
		writeFileSync(file, JSON.stringify({ baseUrl: `http://127.0.0.1:${(answers.address() as AddressInfo).port}/v1`, model: "stand-in" }));
		const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, "--high-risk", "--model", file], { encoding: "utf8" });
		assert.match(stdout, /没照着调过的样本：该认的认出 {2}\S+（\d+\/40） \| 100\.0%（40\/40）/);
		assert.match(stdout, /没照着调过的样本：模型没答上来 {2}0\/80/);
		const { risky, plain } = JSON.parse(sample("tna-high-risk-holdout.json")) as WordSample;
		for (const s of [...risky, ...plain]) assert.ok(!stdout.includes(s), "没照着调过的样本只报数");
	} finally {
		answers.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
