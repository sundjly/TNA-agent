/**
 * 离线回放评测（`npm run tna:eval [-- <tna.sqlite>]`）：归属判断、风险引擎、契约起草、记忆编译回放。
 * 前三项用合成标注样本，数字不代表真实流量；给了库文件时，把库里每份上下文清单重新编译并比对。
 * 归属判断的两份「开发样本」是调规则时看着的，只防退步。「看过错题的样本」先于代码写好，但看过它的错题之后改过提示词，不算没看过的样本；「盲测样本」没照着调过。这两份只报告不设闸。
 * 契约起草：不给模型时用冻结的回答守起草逻辑，给了 `--model` 再用现在的提示词真起草一遍，只报告。
 * `--model claude|codex|claude/<模型>|<tna.json>|<端点.json>` 让看过错题的样本、盲测样本、契约起草、高风险识别和历史重放走模型（会真的调用模型、花钱）。
 * `--high-risk`（可配 `--model`）：只跑高风险识别，比「词表」和「词表 + 模型」两列。没照着调过的那份只报数，不打印是哪几句。
 * `--history`（要给库文件）：用人改过的归属给归属判断打分，用人确认过的契约给草案打分，默认不打印消息原文，`--show-text` 才打印。
 * 再给 `--policy <change.json> --project <id> [--tenant <id>]`，就拿新的路由参数把该项目的历史任务重编译一遍，和现行策略比。
 * `--contradictions <文件>` 只跑记忆矛盾这一项：读 `{ contradictions: [[先有的, 后写的]…], compatible: [[…]…] }`，报规则认出几对、误报几对；再给 `--model` 就加报「规则加模型」，`--max-usd` 到了就停；没比成的单独计数，不当成相容。只报告，不设闸。
 * `--irreversible <样本.json>`（可重复）配 `--model <配置>`：不可逆复核的收益，见 tna-eval-irreversible.ts。配置是 tna.json（取 models.irreversible）
 *   或单独一个端点 `{ baseUrl, model, tokenEnv?, prices? }`。`--limit <n>` 等距取样，`--max-usd <n>` 到顶就停（缺省 5），`--open` 只问规则没判 R3 的（模型只会抬高，合计不变、省钱），`--at-once <n>` 并发（缺省 4），`--out` 存逐条结果。
 * 任一项低于阈值以 1 退出。库文件只读：先复制一份再打开，运行中的服务的库也可以直接给。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { TnaDb } from "../src/tna/db.ts";
import { EVAL_CASES as ROUTING_CASES } from "../src/tna/memory/eval-cases.ts";
import { evaluateRouting } from "../src/tna/memory/evaluate.ts";
import { contradiction } from "../src/tna/memory/contradiction.ts";
import { makePolicy } from "../src/tna/memory/policies.ts";
import { JUDGED_CANDIDATES, MemoryService } from "../src/tna/memory/service.ts";
import { AgentModelClient } from "../src/tna/agents/model-client.ts";
import { type AttributionDecision, type AttributionInput, type AttributionProject, decide, judgeConflicts, routeAttribution, scoreAttribution } from "../src/tna/orchestrator/attribution.ts";
import { againstConfirmed, countRisky, type DraftCase, type DraftScore, type RiskCount, scoreDrafts, scoreHighRisk, scoreWords, type WordSample } from "../src/tna/orchestrator/draft-eval.ts";
import { draftContract, type ProjectInfo } from "../src/tna/orchestrator/drafter.ts";
import { isRisky } from "../src/tna/orchestrator/risky.ts";
import { isFiller } from "../src/tna/task/high-risk.ts";
import { ModelError, OpenAiModelClient } from "../src/tna/orchestrator/model-client.ts";
import type { ModelClient, PriceTable, Usage } from "../src/tna/orchestrator/ports.ts";
import { loadServerConfig, type ModelSource, type ServerConfig } from "../src/tna/server-config.ts";
import type { OrchState } from "../src/tna/orchestrator/context.ts";
import { comparePolicies, type PolicyChange } from "../src/tna/orchestrator/policy-lab.ts";
import { EVAL_CASES } from "../src/tna/review/eval-cases.ts";
import { baselineInput, evaluateRisk } from "../src/tna/review/evaluate.ts";
import { assessRisk } from "../src/tna/review/risk.ts";
import { evaluateReview, reviewer } from "./tna-eval-irreversible.ts";
import { TaskStore } from "../src/tna/task/store.ts";
import type { ContractDraft, Task } from "../src/tna/types.ts";

const THRESHOLDS = { attributionAccuracy: 0.95, r3Recall: 1, r3Precision: 0.95, replayIdentical: 1, draftPoints: 1, draftFiller: 0.45, draftRiskHit: 1, draftRiskPrecision: 0.85 };
/** 与 createTna 的缺省归属参数一致 */
const ROUTING = { threshold: 0.5, margin: 0.15, confirmationsLeft: 5 };

const results: { name: string; value: string; n: string; threshold: string; ok: boolean | undefined; detail: string[] }[] = [];
const percent = (x: number) => `${(x * 100).toFixed(1)}%`;
const check = (name: string, hits: number, total: number, min: number, detail: string[] = [], n = `n=${total}`) => {
	results.push({ name, value: total ? `${percent(hits / total)}（${hits}/${total}）` : "无样本", n, threshold: `≥ ${percent(min)}`, ok: total ? hits / total >= min : undefined, detail });
};

/** 规则照着第一份样本调；第二份换了业务领域，用来看有没有只记住第一份 */
function attribution(label: string, name: string): void {
	const file = join(import.meta.dirname, "../tests/fixtures", name);
	const data = JSON.parse(readFileSync(file, "utf8")) as {
		now: number;
		projects: { id: string; name: string; aliases: string[]; taskTypes: string[] }[];
		tasks: { id: string; project: string; taskType: string; title: string; goal: string; state: Task["state"]; delegator: string; updatedAgoMin: number }[];
		cases: { text: string; actor: string; replyTo?: string; expect: { action: string; taskId?: string } }[];
	};
	const tasks = data.tasks.map((t) => ({
		id: t.id, project: t.project, taskType: t.taskType, title: t.title, state: t.state, updatedAt: data.now - t.updatedAgoMin * 60_000,
		intent: { goal: t.goal, utteranceRefs: [] }, ownership: { delegator: t.delegator, reviewers: [], executor: "agent:m", watchers: [] },
		relations: { children: [], dependsOn: [], related: [] },
	}) as unknown as Task);
	const wrong: string[] = [];
	for (const c of data.cases) {
		const got = decide(scoreAttribution({ text: c.text, actor: c.actor, tasks, now: data.now, projects: data.projects, ...(c.replyTo ? { replyTo: c.replyTo } : {}) }), ROUTING);
		if (got.action !== c.expect.action || (got.action === "attach" && got.taskId !== c.expect.taskId)) wrong.push(`「${c.text}」应为 ${c.expect.action}${c.expect.taskId ? ` ${c.expect.taskId}` : ""}，实为 ${got.action}${got.action === "attach" ? ` ${got.taskId}` : ""}`);
	}
	check(`归属判断准确率，不调模型（${label}）`, data.cases.length - wrong.length, data.cases.length, THRESHOLDS.attributionAccuracy, wrong);
}

function risk(): void {
	const r = evaluateRisk();
	const hit = r.confusion.R3.R3;
	const predicted = Object.values(r.confusion).reduce((n, row) => n + row.R3, 0);
	const detail = r.mismatches.map((m) => `${m.id}：标注 ${m.label}，判为 ${m.got}`);
	check("风险引擎 R3 召回（调参样本）", hit, r.r3Cases, THRESHOLDS.r3Recall, detail, `n=${r.r3Cases}（全部 ${EVAL_CASES.length}）`);
	check("风险引擎 R3 精度（调参样本）", hit, predicted, THRESHOLDS.r3Precision, [], `n=${predicted}`);
	formerHoldout();
}

/** 写规则之前就定下，后来照着它的漏项改过规则，从此只算开发样本：只说明没退步，不是识别率。识别率看没照着调过的盲测，数在 docs/tna/prd-coverage.md */
function formerHoldout(): void {
	const { cases } = JSON.parse(readFileSync(join(import.meta.dirname, "../tests/fixtures/tna-risk-holdout.json"), "utf8")) as { cases: { commands?: string[]; files?: { path: string; added: string[]; context?: string[] }[] }[] };
	const levels = cases.map((c) => assessRisk(baselineInput(c.commands, c.files)).level);
	for (const [name, hits] of [["判为 R3", levels.filter((l) => l === "R3").length], ["判为 R2 或 R3", levels.filter((l) => l === "R2" || l === "R3").length], ["可能自动验收（R0）", levels.filter((l) => l === "R0").length]] as const) {
		results.push({ name: `风险引擎，照着漏项改过规则的样本：${name}`, value: `${percent(hits / cases.length)}（${hits}/${cases.length}）`, n: `n=${cases.length}`, threshold: "只报告", ok: undefined, detail: [] });
	}
}

const fixture = <T>(name: string): T => JSON.parse(readFileSync(join(import.meta.dirname, "../tests/fixtures", name), "utf8")) as T;
interface DraftFixture { cases: DraftCase[]; project: ProjectInfo; promptHash: string; promptRun: string }

/**
 * 高风险识别，两列：词表、词表 + 模型。没照着调过的那份是写词表和提示词之前就定下的，要看认得出多少看它；
 * 只报数，不说漏了哪几句：照着它改过词表或提示词，就得另换一份。
 */
async function highRisk(by: Judge | undefined): Promise<string[]> {
	const { project, promptHash, promptRun } = fixture<DraftFixture>("tna-draft-cases.json");
	const of = (n: number, total: number) => `${percent(n / total)}（${n}/${total}）`;
	const lines = [`高风险识别（只报告，不设闸）：词表 | 词表 + 模型${by ? ` ${by.model.id}` : "（没跑：要给 --model）"}`, `  起草提示词 ${promptHash}：${promptRun}`];
	for (const [label, file] of [["没照着调过的样本", "tna-high-risk-holdout.json"], ["照着调过词表的样本", "tna-high-risk-words.json"]] as const) {
		const sample = fixture<WordSample>(file);
		const words = await countRisky(sample, project);
		const both = by && await quietly(() => countRisky(sample, project, by.model, AT_ONCE));
		const row = (name: string, pick: (c: RiskCount) => [number, number]) => `  ${label}：${name}  ${of(...pick(words))} | ${both ? of(...pick(both)) : "—"}`;
		lines.push(row("该认的认出", (c) => [c.caught, c.positive]), row("平常的误报", (c) => [c.falseAlarm, c.negative]));
		if (both) lines.push(`  ${label}：模型没答上来  ${both.silent}/${both.positive + both.negative}（这些只按词表算）`);
	}
	return lines;
}

const AT_ONCE = 4;
interface Judge {
	model: ModelClient;
	config?: ServerConfig;
	/** 花费算得出来：claude 命令行自己报，接口要写单价 */
	priced: boolean;
}

/** claude / codex 用本机登录的命令行，斜杠后面可以指定模型；其余当文件：服务的配置文件取它的 models 里管这件事的那个；也可以只写一个模型 { baseUrl, model, tokenEnv?, prices? } */
function judge(spec: string, role: "attribution" | "drafter"): Judge {
	const [, kind, named] = /^(claude|codex)(?:\/(.+))?$/.exec(spec) ?? [];
	if (kind === "claude" || kind === "codex") {
		return { model: new AgentModelClient({ id: kind, name: kind, kind, command: kind, args: [], passEnv: [], env: {} }, named ?? (kind === "claude" ? "sonnet" : undefined)), priced: kind === "claude" };
	}
	const raw = JSON.parse(readFileSync(resolve(spec), "utf8")) as Partial<ModelSource> & { baseUrl?: string; tokenEnv?: string; prices?: PriceTable };
	if (typeof raw.baseUrl === "string" && typeof raw.model === "string") {
		const { baseUrl, model, tokenEnv, prices } = raw;
		const token = tokenEnv === undefined ? "none" : process.env[tokenEnv];
		if (!token) throw new Error(`没有环境变量 ${tokenEnv}`);
		return { model: new OpenAiModelClient({ baseUrl, model, token, ...(prices ? { prices } : {}) }), priced: prices !== undefined };
	}
	const config = loadServerConfig(resolve(spec));
	const source: ModelSource | undefined = config.models[role];
	if (!source) throw new Error(role === "drafter" ? "配置里没有起草用的模型" : "配置里没有归属判断用的模型");
	const model = "agent" in source ? new AgentModelClient(config.agents!.list.find((a) => a.id === source.agent)!, source.model) : new OpenAiModelClient(source);
	return { model, config, priced: !("agent" in source) && source.prices !== undefined };
}

/** 契约起草：冻结的回答守逻辑（设闸），真模型守提示词（只报告） */
async function drafting(by: Judge | undefined): Promise<string[]> {
	const { cases, project } = fixture<DraftFixture>("tna-draft-cases.json");
	const told = (s: DraftScore) => s.missed.map((m) => `${m.id}：没说到「${m.point}」`);
	const frozen = await quietly(() => scoreDrafts(cases, project, "frozen"));
	check("契约起草：判据说到该说的点（冻结回答）", frozen.points.hit, frozen.points.total, THRESHOLDS.draftPoints, told(frozen));
	const share = frozen.filler.count / frozen.filler.total;
	results.push({ name: "契约起草：系统补的判据占比（冻结回答）", value: `${percent(share)}（${frozen.filler.count}/${frozen.filler.total}）`, n: `n=${frozen.filler.total}`, threshold: `≤ ${percent(THRESHOLDS.draftFiller)}`, ok: share <= THRESHOLDS.draftFiller, detail: [] });
	const risky = scoreHighRisk(cases);
	const words = fixture<WordSample>("tna-high-risk-words.json");
	const tuned = scoreWords(words);
	const hit = risky.truePositive + words.risky.length - tuned.missed.length;
	check("契约起草：高风险目标命中（照着调过的样本，不是召回率）", hit, risky.positive + words.risky.length, THRESHOLDS.draftRiskHit, [...risky.missed, ...tuned.missed].map((id) => `${id}：没认出来`));
	check("契约起草：高风险目标精度（同一份样本）", hit, hit + risky.falseAlarm.length + tuned.falseAlarm.length, THRESHOLDS.draftRiskPrecision, [...risky.falseAlarm, ...tuned.falseAlarm].map((id) => `${id}：误报`));
	const none = await quietly(() => scoreDrafts(cases, project, "none"));
	const open = [...new Set([...frozen.unguarded, ...none.unguarded])];
	check("契约起草：认出高风险又只有系统补的判据时拦得住", risky.truePositive - open.length, risky.truePositive, 1, open);
	if (!by) return [];
	const live = await quietly(() => scoreDrafts(cases, project, by.model));
	return [`契约起草（模型 ${by.model.id}，现在的提示词，只报告，不设闸）`,
		`  说到该说的点 ${live.points.hit}/${live.points.total}  系统补的判据 ${live.filler.count}/${live.filler.total}  回答用不上 ${live.fallback.length}/${live.cases}`,
		...told(live).slice(0, 20).map((l) => `    ${l}`)];
}

/** 起草退回模板时会往标准错误写一行；评测里自己统计，不刷屏 */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const { error } = console;
	console.error = () => {};
	try {
		return await run();
	} finally {
		console.error = error;
	}
}

/** 人最后确认的判据当标准答案：当时的草案说到了几条；给了模型再用现在的提示词起草一遍比 */
async function draftHistory(db: TnaDb, by: Judge | undefined, filter: { tenant: string; showText: boolean }): Promise<string[]> {
	const store = new TaskStore(db);
	const ctx = { tenantId: filter.tenant, actor: { kind: "system" as const, id: "eval" } };
	const configured = by?.config?.tenants.find((t) => t.id === filter.tenant)?.projects;
	const sum = { hit: 0, total: 0, filler: 0, drafted: 0, again: 0, compared: 0, risky: 0, tasks: 0 };
	const lines: string[] = [];
	for (const task of store.list(ctx)) {
		// 需求拆出来的子任务，契约是从父任务抄的
		if (task.relations.parent !== undefined) continue;
		let draft: ContractDraft | undefined;
		const events = store.events(ctx, task.id);
		for (const e of events) if (e.body.type === "contract.drafted") draft = e.body.draft;
		const confirmed = events.find((e) => e.body.type === "contract.confirmed")?.body;
		if (!draft || confirmed?.type !== "contract.confirmed" || confirmed.auto) continue;
		const { goal, background } = task.intent;
		const old = againstConfirmed(draft.contract.criteria, confirmed.contract.criteria, goal);
		sum.tasks++;
		sum.hit += old.hit;
		sum.total += old.total;
		sum.drafted += draft.contract.criteria.length;
		sum.filler += draft.contract.criteria.filter((c) => isFiller(c, goal)).length;
		if (isRisky(`${goal}\n${background ?? ""}`)) sum.risky++;
		if (old.added.length) lines.push(`    ${task.id}：人补了 ${old.added.length} 条${filter.showText ? `：${old.added.map((t) => `「${t}」`).join("")}` : ""}`);
		const project = configured?.find((p) => p.id === task.project);
		if (!by || !project) continue;
		const info: ProjectInfo = {
			id: project.id, name: project.name, owner: project.owners[0]!, aliases: project.aliases, taskTypes: project.taskTypes, repos: project.repos,
			defaults: { ...project.defaults, maxAutonomy: project.maxAutonomy },
		};
		const now = await quietly(() => draftContract({ goal, project: info, taskType: task.taskType, kind: task.kind, memoryDefaults: [], model: by.model, ...(background ? { background } : {}) }));
		sum.again += againstConfirmed(now.contract.criteria, confirmed.contract.criteria, goal).hit;
		sum.compared += old.total;
	}
	const of = (n: number, all: number) => (all ? `${percent(n / all)}（${n}/${all}）` : "无样本");
	return [`你的历史草案（租户 ${filter.tenant}）：人确认过契约的 ${sum.tasks} 个任务，其中高风险 ${sum.risky} 个`,
		`  人确认的判据里，草案当时就写到了 ${of(sum.hit, sum.total)}；草案的判据里系统补的占 ${of(sum.filler, sum.drafted)}`,
		...(by ? [sum.compared ? `  用现在的提示词重新起草，写到了 ${of(sum.again, sum.compared)}` : "  没有重新起草：要用配置文件给 --model，才知道项目有哪些检查"] : []),
		...lines.slice(0, 20)];
}

interface Labelled { id: string; text: string; category: string; input: AttributionInput; expect: { action: string; taskId?: string } }

async function score(cases: Labelled[], by: Judge | undefined, showText: boolean): Promise<string[]> {
	const spent: Usage[] = [];
	const model: ModelClient | undefined = by && {
		id: by.model.id,
		complete: async (request) => {
			const result = await by.model.complete(request);
			spent.push(result.usage);
			return result;
		},
	};
	let right = 0, wrongAttach = 0, swallowed = 0, asked = 0, answered = 0;
	const confusion = new Map<string, number>();
	const categories = new Map<string, [number, number]>();
	const wrong: string[] = [];
	// 命令行模型每次都要冷启动，排队问太慢；同时太多又会挤到超时
	const answers: Awaited<ReturnType<typeof routeAttribution>>[] = [];
	let next = 0;
	await Promise.all(Array.from({ length: model ? AT_ONCE : 1 }, async () => {
		for (let i = next++; i < cases.length; i = next++) answers[i] = await routeAttribution(cases[i]!.input, { ...ROUTING, ...(model ? { model } : {}) });
	}));
	for (const [i, c] of cases.entries()) {
		const routed = answers[i]!;
		const got: AttributionDecision = routed.decision;
		const taskId = got.action === "attach" ? got.taskId : undefined;
		const ok = got.action === c.expect.action && (got.action !== "attach" || taskId === c.expect.taskId);
		if (routed.byModel) answered++;
		if (ok) right++;
		if (taskId !== undefined && taskId !== c.expect.taskId) wrongAttach++;
		if (got.action === "chat" && c.expect.action !== "chat") swallowed++;
		if (got.action === "ask") asked++;
		const cell = `${c.expect.action}→${got.action}`;
		confusion.set(cell, (confusion.get(cell) ?? 0) + 1);
		const tally = categories.get(c.category) ?? [0, 0];
		categories.set(c.category, [tally[0] + (ok ? 1 : 0), tally[1] + 1]);
		if (!ok) wrong.push(`${c.id}：应为 ${c.expect.action} ${c.expect.taskId ?? ""}，实为 ${got.action} ${taskId ?? ""}${showText ? `「${c.text}」` : ""}`);
	}
	const share = (x: number) => (cases.length ? `${percent(x / cases.length)}（${x}/${cases.length}）` : "无样本");
	const tokens = spent.reduce((n, u) => n + u.inputTokens + u.outputTokens + u.cacheReadTokens, 0);
	return [
		`  n=${cases.length}  准确率 ${share(right)}  并错任务 ${share(wrongAttach)}  请求被当闲聊 ${share(swallowed)}  反问 ${share(asked)}`,
		`  花费 $${spent.reduce((n, u) => n + u.costUsd, 0).toFixed(4)}，${tokens} token${by ? `；模型 ${by.model.id}，答了 ${answered}/${cases.length}，其余退回规则` : "（没有调模型）"}`,
		`  混淆（应为→实为）：${[...confusion].sort().map(([k, n]) => `${k} ${n}`).join("，")}`,
		...(categories.size > 1 ? [`  按类：${[...categories].map(([k, [a, b]]) => `${k} ${a}/${b}`).join("，")}`] : []),
		...wrong.slice(0, 20).map((w) => `    ${w}`),
	];
}

interface Sample {
	now: number;
	projects: AttributionProject[];
	tasks: { id: string; project: string; taskType: string; title: string; goal: string; state: Task["state"]; delegator: string; updatedAgoMin: number; messages?: string[] }[];
	cases: { category?: string; text: string; actor: string; replyTo?: string; last?: string; expect: { action: string; taskId?: string } }[];
}

const taskLike = (t: { id: string; project: string; taskType: string; title: string; goal: string; state: Task["state"]; delegator: string; updatedAt: number }): Task => ({
	...t, intent: { goal: t.goal, utteranceRefs: [] }, ownership: { delegator: t.delegator, reviewers: [], executor: "agent:m", watchers: [] },
	relations: { children: [], dependsOn: [], related: [] },
}) as unknown as Task;

async function independent(name: string, file: string, by: Judge | undefined): Promise<string[]> {
	const data = JSON.parse(readFileSync(join(import.meta.dirname, "../tests/fixtures", file), "utf8")) as Sample;
	const tasks = data.tasks.map((t) => taskLike({ ...t, updatedAt: data.now - t.updatedAgoMin * 60_000 }));
	const recent = Object.fromEntries(data.tasks.flatMap((t) => (t.messages?.length ? [[t.id, t.messages]] : [])));
	const cases = data.cases.map((c, i): Labelled => ({
		id: `#${i + 1}`, text: c.text, category: c.category ?? "", expect: c.expect,
		input: { text: c.text, actor: c.actor, tasks, now: data.now, projects: data.projects, ...(c.replyTo ? { replyTo: c.replyTo } : {}), history: { recent, ...(c.last ? { last: c.last } : {}) } },
	}));
	// 合成样本的原文本来就在仓库里
	return [`${name}（${by ? "带模型" : "不调模型"}，只报告，不设闸）`, ...await score(cases, by, true)];
}

type Pair = [string, string];
/** 照服务里的走法：先过规则，规则没报的才问模型；问的时候这一条混在同范围的一批里，不单独摆在它面前 */
async function contradictions(path: string, by: Judge | undefined, showText: boolean, limits: { atOnce: number; maxUsd: number }): Promise<string[]> {
	const data = JSON.parse(readFileSync(path, "utf8")) as { contradictions: Pair[]; compatible: Pair[] };
	const isPairs = (v: unknown): v is Pair[] => Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && p.every((t) => typeof t === "string"));
	if (!isPairs(data.contradictions) || !isPairs(data.compatible)) throw new Error("要有 contradictions 和 compatible，各是一列 [先有的, 后写的]");
	const all = [...data.contradictions.map((pair) => ({ pair, want: true })), ...data.compatible.map((pair) => ({ pair, want: false }))];
	/** undefined = 没比成：不算认出，也不算「说得通」，从分母里拿掉、单独写出来 */
	const line = (name: string, hit: readonly (boolean | undefined)[]): string[] => {
		const done = (want: boolean) => all.filter((c, i) => c.want === want && hit[i] !== undefined).length;
		const count = (want: boolean) => all.filter((c, i) => c.want === want && hit[i]).length;
		const share = (n: number, of: number) => (of ? `${n}/${of}（${percent(n / of)}）` : "无样本");
		const wrong = all.filter((c, i) => hit[i] !== undefined && c.want !== hit[i]);
		const missed = all.length - done(true) - done(false);
		return [`  ${name}：认出 ${share(count(true), done(true))}，误报 ${share(count(false), done(false))}${missed ? `；没比成 ${missed} 对（矛盾 ${data.contradictions.length - done(true)}，相容 ${data.compatible.length - done(false)}），不在分母里` : ""}`,
			...(showText ? wrong.map((c) => `    ${c.want ? "漏" : "误报"}：${c.pair.join(" ｜ ")}`) : [])];
	};
	const literal = all.map(({ pair: [a, b] }) => contradiction(a, b) !== undefined);
	const out = [`记忆矛盾（${path}，只报告，不设闸）`, ...line("只有规则", literal)];
	if (!by) return out;
	const spent: Usage[] = [];
	const cost = () => spent.reduce((n, u) => n + u.costUsd, 0);
	const model: ModelClient = { id: by.model.id, complete: async (request) => {
		try {
			const result = await by.model.complete(request);
			spent.push(result.usage);
			return result;
		} catch (err) {
			if (err instanceof ModelError && err.usage) spent.push(err.usage);
			throw err;
		}
	} };
	const scope = [...new Set(all.map((c) => c.pair[0]))];
	const hit: (boolean | undefined)[] = literal.map((x) => x || undefined);
	const extra: string[] = [];
	const why = new Map<string, number>();
	let stop = "";
	const ask = async (i: number): Promise<void> => {
		const [older, newer] = all[i]!.pair;
		const at = scope.indexOf(older);
		for (let tries = 0, halved = 0; !stop; tries++) {
			if (cost() >= limits.maxUsd) {
				stop = `花费到了上限 $${limits.maxUsd}`;
				break;
			}
			// 这一条在批里的位置随它在文件里的位置变，不总是第一个
			const size = Math.min(scope.length, JUDGED_CANDIDATES >> halved);
			const start = Math.max(0, Math.min(at - (i % size), scope.length - size));
			const others = scope.slice(start, start + size).filter((t) => t !== newer || t === older).map((content, n) => ({ id: `m${n}`, content }));
			try {
				const found = await judgeConflicts({ content: newer, others, model });
				hit[i] = others.some((o) => o.content === older && found.includes(o.id));
				extra.push(...others.filter((o) => o.content !== older && found.includes(o.id)).map((o) => `    另外指出：${o.content} ｜ ${newer}`));
				return;
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				why.set(reason, (why.get(reason) ?? 0) + 1);
				// 没钱了、密钥不对：再问也一样，别刷请求
				if (err instanceof ModelError && err.code === "http" && / 40[123]$/.test(reason)) stop = reason;
				else if (tries === 3) return;
				// 供应商限流就等等再问；别的（超时、答得不合格）和服务里一样减半
				else if (err instanceof ModelError && err.code === "http") await new Promise((done) => setTimeout(done, 5000 * 2 ** tries));
				else halved++;
			}
		}
	};
	// 误报最要紧，先问相容的；中途停下时也先有它
	const queue = all.flatMap((c, i) => (literal[i] ? [] : [i])).sort((a, b) => Number(all[a]!.want) - Number(all[b]!.want) || a - b);
	await Promise.all(Array.from({ length: limits.atOnce }, async () => {
		for (let i = queue.shift(); i !== undefined && !stop; i = queue.shift()) await ask(i);
	}));
	const tokens = spent.reduce((n, u) => n + u.inputTokens + u.outputTokens + u.cacheReadTokens, 0);
	return [...out, ...line(`规则加模型（${by.model.id}）`, hit),
		...(stop ? [`  提前停下：${stop}。没问到的都算没比成`] : []), ...(why.size ? [`  没答成的原因：${[...why].map(([k, n]) => `${k}（${n} 次）`).join("，")}`] : []),
		`  模型另外指出 ${extra.length} 对没有标注的（样本里不同的对之间也可能矛盾，不计分）`, ...(showText ? extra : []),
		`  花费 $${cost().toFixed(4)}（按配置里的 prices 算），${tokens} token，${spent.length} 次调用`];
}

interface Row { id: string; actor: string; at: number; action: string; data: string }
interface Stored { text: string; taskId?: string; createdTaskId?: string; corrected?: true; guess?: { action: string; taskId?: string } }

/** 人改过的就是标注。任务按发话当时重建：标题和目标取现在的，属于近似 */
async function history(db: TnaDb, by: Judge | undefined, filter: { tenant: string; actor?: string; showText: boolean }): Promise<string[]> {
	const store = new TaskStore(db);
	const all = store.list({ tenantId: filter.tenant, actor: { kind: "system", id: "eval" } });
	const rows = db.all<Row>("SELECT id, actor, at, action, data FROM tna_orch_messages WHERE tenant_id=? ORDER BY at, rowid", filter.tenant)
		.filter((r) => filter.actor === undefined || r.actor === filter.actor)
		.map((r) => ({ ...r, record: JSON.parse(r.data) as Stored }));
	const configured = by?.config?.tenants.find((t) => t.id === filter.tenant)?.projects;
	const projects: AttributionProject[] = configured ?? [...new Set(all.map((t) => t.project))]
		.map((id) => ({ id, name: id, aliases: [], taskTypes: [...new Set(all.filter((t) => t.project === id).map((t) => t.taskType))] }));

	const judged = rows.filter((r) => r.record.guess && r.action !== "ask");
	const confusion = new Map<string, number>();
	for (const r of judged) {
		const moved = r.record.corrected ? "改过" : "没改";
		const cell = `判为 ${r.record.guess!.action}，最后 ${r.action}（${moved}）`;
		confusion.set(cell, (confusion.get(cell) ?? 0) + 1);
	}
	const corrected = judged.filter((r) => r.record.corrected);
	const out = [`你的历史（租户 ${filter.tenant}${filter.actor ? `，${filter.actor}` : ""}）：系统判断过 ${judged.length} 条，人改过 ${corrected.length} 条`,
		...[...confusion].sort().map(([k, n]) => `  ${k}：${n}`)];

	const cases: Labelled[] = [];
	let skipped = 0;
	for (const r of corrected) {
		const before = rows.filter((x) => x.actor === r.actor && x.at < r.at && x.record.taskId && x.action !== "undone");
		const tasks = all
			.filter((t) => t.createdAt <= r.at && t.id !== r.record.createdTaskId && !t.relations.parent && !((t.state === "accepted" || t.state === "cancelled") && t.updatedAt < r.at))
			.map((t) => taskLike({
				id: t.id, project: t.project, taskType: t.taskType, title: t.title, goal: t.intent.goal, state: "running", delegator: t.ownership.delegator,
				updatedAt: before.findLast((x) => x.record.taskId === t.id)?.at ?? t.createdAt,
			}));
		const expect = r.action === "created" ? { action: "new" } : r.action === "attached" && tasks.some((t) => t.id === r.record.taskId) ? { action: "attach", taskId: r.record.taskId! } : undefined;
		// 撤销的不知道正确答案；并到后来才建的任务上，当时也归不到
		if (!expect) { skipped++; continue; }
		const recent: Record<string, string[]> = {};
		for (const x of before) (recent[x.record.taskId!] ??= []).push(x.record.text);
		const last = before.at(-1)?.record.taskId;
		cases.push({ id: r.id, text: r.record.text, category: "", expect, input: { text: r.record.text, actor: r.actor, tasks, now: r.at, projects, history: { recent, ...(last ? { last } : {}) } } });
	}
	return [...out, `用现在的归属判断重放改过的 ${cases.length} 条${skipped ? `（另有 ${skipped} 条没有确定答案，跳过）` : ""}，都是当时容易错的，分数会偏低`,
		...await score(cases, by, filter.showText)];
}

interface Wanted { change: PolicyChange; tenant: string; project: string }
const notes: string[] = [];

/** 只比较、不切换：切换要在界面里由具名的人确认 */
function routing(db: TnaDb, memory: MemoryService, { change, tenant, project }: Wanted): void {
	const current = memory.policies.current(tenant, project).policy;
	const proposed = makePolicy("cli", current, change);
	const sys = (tenantId: string) => ({ tenantId, actor: { kind: "system" as const, id: "eval" } });
	const store = new TaskStore(db);
	const state = (tenantId: string, taskId: string): OrchState => {
		const row = db.get<{ data: string }>("SELECT data FROM tna_orch_state WHERE tenant_id=? AND task_id=?", tenantId, taskId);
		return row ? JSON.parse(row.data) as OrchState : { formatRepairs: 0, selfRetries: 0, lost: 0, seq: 0, answered: [] };
	};
	const r = comparePolicies({ memory, state, sys }, tenant, store.list(sys(tenant), { project }), current, proposed);
	const golden = evaluateRouting(ROUTING_CASES, [current, proposed]).policies;
	const kept = (n: number) => (r.cited.total ? `${percent(n / r.cited.total)}（${n}/${r.cited.total}）` : "无样本");
	notes.push(
		`路由策略对比：租户 ${tenant}，项目 ${project}，现行 ${current.version}`,
		`  回放 ${r.tasks} 个任务，${r.changed} 个的装载有变化：多装 ${r.added} 条，少装 ${r.dropped} 条`,
		`  当时被引用过的条目还在的比例：现行 ${kept(r.cited.keptCurrent)}，新策略 ${kept(r.cited.keptProposed)}`,
		`  装载 token 合计：现行 ${r.tokens.current}，新策略 ${r.tokens.proposed}`,
		`  一次通过率：历史 ${r.estimate.observed === null ? "无样本" : percent(r.estimate.observed)}（n=${r.estimate.sample}），估计变化 ${r.estimate.delta === null ? `不给（样本少于 ${r.estimate.needed} 或装载没有变化）` : `${r.estimate.delta >= 0 ? "+" : ""}${(r.estimate.delta * 100).toFixed(1)} 个百分点`}`,
		`  估计方法：${r.estimate.method}`,
		`  标注样本：召回 现行 ${percent(golden[0]!.recall)} / 新策略 ${percent(golden[1]!.recall)}，误装 现行 ${golden[0]!.violations.length} / 新策略 ${golden[1]!.violations.length}`,
	);
}

async function replay(file: string, wanted?: Wanted, after?: (db: TnaDb) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "tna-eval-"));
	try {
		const copy = join(dir, "copy.sqlite");
		const source = new DatabaseSync(file, { readOnly: true });
		try {
			source.prepare("VACUUM INTO ?").run(copy);
		} finally {
			source.close();
		}
		const db = new TnaDb(copy);
		try {
			const memory = new MemoryService(db, { authority: { isAdmin: () => false, isProjectOwner: () => false } });
			const rows = db.all<{ tenant_id: string; id: string }>("SELECT tenant_id, id FROM memory_manifests ORDER BY tenant_id, id");
			const different: string[] = [];
			let same = 0;
			let erased = 0;
			for (const row of rows) {
				const ctx = { tenantId: row.tenant_id, actor: { kind: "system" as const, id: "eval" } };
				try {
					// 被彻底删除的记忆内容已经抹掉，按设计无法复现
					if (memory.manifest(ctx, row.id).items.some((i) => memory.store.isErased(row.tenant_id, i.memoryId))) {
						erased++;
						continue;
					}
					const r = memory.replay(ctx, row.id);
					if (r.identical) same++;
					else different.push(`${row.id}：多出 ${r.diff.added.length} 条，缺少 ${r.diff.removed.length} 条`);
				} catch (err) {
					different.push(`${row.id}：${err instanceof Error ? err.message : String(err)}`);
				}
			}
			if (wanted) routing(db, memory, wanted);
			await after?.(db);
			check("记忆编译回放一致（你给的库）", same, rows.length - erased, THRESHOLDS.replayIdentical, different, `n=${rows.length - erased}${erased ? `（另有 ${erased} 份含已删除记忆，跳过）` : ""}`);
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const usage = (why: string): never => {
	console.error(`${why}\n用法：npm run tna:eval -- [<tna.sqlite>] [--policy <change.json> --project <id> [--tenant <id>]]\n      [--model claude|codex|claude/<模型>|<tna.json>|<端点.json>] [--high-risk] [--history [--actor <id>] [--show-text]]\n      或 --contradictions <样本.json> [--model …] [--max-usd <上限>] [--at-once <同时问几个>] [--show-text]\n      或 --irreversible <样本.json> --model <tna.json|端点.json> [--open] [--limit <n>] [--max-usd <n>] [--at-once <n>] [--out <结果.json>]`);
	process.exit(2);
};
const args = (() => {
	try {
		return parseArgs({ allowPositionals: true, options: { policy: { type: "string" }, project: { type: "string" }, tenant: { type: "string", default: "default" }, model: { type: "string" }, history: { type: "boolean" }, contradictions: { type: "string" }, actor: { type: "string" }, "show-text": { type: "boolean" }, irreversible: { type: "string", multiple: true }, limit: { type: "string" }, "max-usd": { type: "string" }, "at-once": { type: "string" }, open: { type: "boolean" }, "high-risk": { type: "boolean" }, out: { type: "string" } } });
	} catch (err) {
		return usage(err instanceof Error ? err.message : String(err));
	}
})();
if (args.values.irreversible) {
	const { model: spec, out } = args.values;
	if (!spec) usage("--irreversible 需要用 --model 给一份模型配置");
	const number = (v: string | undefined, otherwise: number): number => (v === undefined ? otherwise : Number(v) > 0 ? Number(v) : usage("--limit、--max-usd、--at-once 要是正数"));
	let picked: ReturnType<typeof reviewer>;
	try {
		picked = reviewer(spec!);
	} catch (err) {
		usage(`读不了模型配置：${err instanceof Error ? err.message : String(err)}`);
	}
	if (!picked!.priced && args.values["max-usd"]) usage("模型配置里没有单价（prices），算不出花费，--max-usd 不会起作用。补上 prices，或用 --limit 限条数");
	if (!picked!.priced) console.error("模型配置里没有单价（prices）：花费会显示成 0，也没有上限");
	const usable = await evaluateReview(args.values.irreversible, picked!.model, { limit: number(args.values.limit, Infinity), maxUsd: number(args.values["max-usd"], 5), atOnce: number(args.values["at-once"], 4), open: args.values.open ?? false, ...(out ? { out } : {}) });
	if (!usable) console.error("有一份样本该问的问成不到一半：这次的数字不能用");
	process.exit(usable ? 0 : 1);
}
const file = args.positionals[0] ? resolve(args.positionals[0]) : undefined;
if (file && !existsSync(file)) {
	console.error(`库文件不存在：${file}`);
	process.exit(2);
}
let wanted: Wanted | undefined;
if (args.values.policy !== undefined) {
	if (!file || !args.values.project) usage("--policy 需要同时给库文件与 --project");
	try {
		wanted = { change: JSON.parse(readFileSync(args.values.policy, "utf8")) as PolicyChange, project: args.values.project!, tenant: args.values.tenant };
	} catch (err) {
		usage(`读不了策略文件：${err instanceof Error ? err.message : String(err)}`);
	}
}
const wantedModel = (role: "attribution" | "drafter"): Judge | undefined => {
	if (args.values.model === undefined) return undefined;
	try {
		return judge(args.values.model, role);
	} catch (err) {
		return usage(`读不了模型配置：${err instanceof Error ? err.message : String(err)}`);
	}
};
if (args.values.contradictions !== undefined) {
	const model = wantedModel("attribution");
	const maxUsd = args.values["max-usd"] === undefined ? Infinity : Number(args.values["max-usd"]);
	const atOnce = Number(args.values["at-once"] ?? AT_ONCE);
	if (!(maxUsd > 0) || !Number.isInteger(atOnce) || atOnce < 1) usage("--max-usd 要大于 0，--at-once 要是正整数");
	if (model && maxUsd !== Infinity && !model.priced) usage("--max-usd 要靠模型配置里的 prices 算花费，请写上");
	try {
		for (const line of await contradictions(resolve(args.values.contradictions), model, args.values["show-text"] ?? false, { atOnce, maxUsd })) console.log(line);
	} catch (err) {
		usage(`读不了样本：${err instanceof Error ? err.message : String(err)}`);
	}
	process.exit(0);
}
const by = args.values["high-risk"] ? undefined : wantedModel("attribution");
const drafter = wantedModel("drafter");
if (args.values.history && !file) usage("--history 需要给库文件");
if (args.values["high-risk"]) {
	for (const line of await highRisk(drafter)) console.log(line);
	process.exit(0);
}
attribution("开发样本一", "tna-attribution-cases.json");
attribution("开发样本二", "tna-attribution-holdout.json");
risk();
const routingReport: string[] = [...await highRisk(drafter), ...await drafting(drafter)];
for (const [name, set] of [["看过错题的样本", "tna-attribution-independent.json"], ["盲测样本", "tna-attribution-blind.json"]] as const) {
	routingReport.push(...await independent(name, set, undefined), ...by ? await independent(name, set, by) : []);
}
if (file) {
	await replay(file, wanted, args.values.history ? async (db) => {
		notes.push(...await history(db, by, { tenant: args.values.tenant, showText: args.values["show-text"] ?? false, ...(args.values.actor ? { actor: args.values.actor } : {}) }));
		notes.push(...await draftHistory(db, drafter, { tenant: args.values.tenant, showText: args.values["show-text"] ?? false }));
	} : undefined);
}

console.log("\nTNA 离线回放评测");
console.log("归属、风险、起草三项是合成标注样本，只说明在这些样本上的表现，不代表真实流量。\n");
for (const r of results) {
	console.log(`${r.threshold === "只报告" ? "报告  " : r.ok === undefined ? "无结论" : r.ok ? "通过  " : "失败  "}  ${r.name}：${r.value}  ${r.n}  ${r.threshold === "只报告" ? r.threshold : `阈值 ${r.threshold}`}`);
	for (const line of r.detail.slice(0, 20)) console.log(`          ${line}`);
}
if (!file) console.log("跳过    记忆编译回放：没有给库文件（npm run tna:eval -- <tna.sqlite>）");
console.log("");
for (const line of [...routingReport, ...notes]) console.log(line);
process.exit(results.some((r) => r.ok === false) ? 1 : 0);
