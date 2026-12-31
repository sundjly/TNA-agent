/** 每天都用的命令：把接口的数据排成人能直接读、直接决定的样子。其余命令走通用输出。 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { ts } from "../../../web/tna/i18n.js";
import {
	addSubtask, AUTONOMY_LABELS, BLOCK_LABELS, categoryLabel, confirmRequest, contractForm, contractProblem, criterionLabel, decisionTiming, describeEvent, canFollow, repliedHint,
	type ContractForm, EFFECT_LABELS, executorName, formatDuration, formatTime, formatUsd, label, MEMORY_STATUS_LABELS, progressText, riskInfo, stateLabel, VERIFIER_LABELS, riskNotes,
} from "../../../web/tna/model.js";
import { parseConstraint } from "../../../web/tna/constraints.js";
import { qrText } from "../../../web/tna/qr.js";
import { connectStream } from "../../../web/tna/sse.js";
import type { ContractDraft, DecisionRequest, InboxItem, MemoryEntry, ReviewCard, Task } from "../types.ts";
import type { TaskSummary } from "../api/views.ts";
import type { Call, Globals } from "./args.ts";
import { UsageError } from "./args.ts";
import { ApiError, type Client } from "./client.ts";
import type { RecallView } from "../orchestrator/recall.ts";
import { bold, clean, cyan, dim, generic, green, red, shortId, table, yellow } from "./render.ts";

export interface Context {
	client: Client;
	call: Call & { globals: Globals; given: ReadonlySet<string> };
	/** 当前目录的仓库对应哪个项目 */
	project(): string | undefined;
}
type Handler = (c: Context) => Promise<number | void>;

/** 界面词典里没有的说法，走服务端词典 */
const say = (text = ""): void => console.log(ts(text));
export const interactive = (): boolean => !!process.stdin.isTTY && !!process.stdout.isTTY;
const taskPath = (id: string, rest = ""): string => `/tasks/${encodeURIComponent(id)}${rest}`;
const text = (value: string): string => clean(ts(value));
const list = (items: string[], mark = "-"): string => items.map((i) => `  ${mark} ${text(i)}`).join("\n");
const heading = (title: string): string => `\n${bold(ts(title))}`;

async function ask(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await rl.question(`${ts(question)} `)).trim();
	} finally {
		rl.close();
	}
}
export const yes = async (question: string): Promise<boolean> => /^(?:y|yes|是|好)$/i.test(await ask(`${ts(question)} [y/N]`));

function save(file: string, content: string | Buffer): true {
	const path = resolve(file);
	// 里面有全部数据：只给自己读
	writeFileSync(path, content, { mode: 0o600 });
	say(`已写入 ${path}`);
	return true;
}
/** 要原样输出的：--out 写进文件，--json 打到标准输出 */
const raw = ({ call }: Context, value: unknown): boolean => {
	if (call.globals.out !== undefined) return save(call.globals.out, `${JSON.stringify(value, null, 2)}\n`);
	if (call.globals.json) console.log(JSON.stringify(value, null, 2));
	return call.globals.json;
};

/** 等待的原因就是下面要列的那个问题：不说两遍 */
const asked = (task: Task): boolean => openDecisions(task).some((r) => r.question === task.waitingOn?.reason);

type TaskView = Task & { draft?: ContractDraft };
interface TaskReply { task: TaskView; draftHash?: string; progress?: Parameters<typeof progressText>[0]; children: TaskSummary[] }
const openDecisions = (task: Task): DecisionRequest[] => task.decisionRequests.filter((r) => r.status === "open");

// ── 契约 ──

function contractText(task: TaskView, steps: ContractForm["subtasks"] = contractForm(task).subtasks): string {
	const draft = task.draft!;
	const c = draft.contract;
	const lines = [
		heading("验收标准"),
		...c.criteria.map((x) => `  ${x.check === "machine" ? green("●") : yellow("○")} ${text(x.text)}${x.repo ? dim(` [${x.repo}]`) : ""}${x.command ? `\n    ${dim(clean(x.command))}` : ""}`),
		dim(ts("  ● 机器检查  ○ 由你判断")),
	];
	// 开工前就说清哪几条系统会核对、哪几条只是嘱咐
	if (c.constraints.length) lines.push(heading("约束"), ...c.constraints.map((x) => `  - ${text(x)}  ${dim(ts(parseConstraint(x) ? "提交时对照改动核对" : "只写给 agent 看，系统不核对"))}`));
	if (steps.length) {
		lines.push(heading("拆成子任务"), ...steps.map((s) => {
			const notes = [...(s.executor ? [clean(s.executor)] : []), ...(s.dependsOn.length ? [ts(`排在 ${s.dependsOn.map((k) => clean(k)).join("、")} 后面`)] : [])];
			return `  - ${clean(s.key)} [${s.repo}] ${text(s.goal)}${notes.length ? dim(`  ${notes.join(" · ")}`) : ""}`;
		}));
	}
	lines.push(heading("预算与自主等级"), ts(`  ${c.budget.timeMin} 分钟，${formatUsd(c.budget.costUsd)}，最多打断 ${c.budget.interrupts} 次；${label(AUTONOMY_LABELS, c.autonomy)}`));
	if (draft.suggestedSize) lines.push(ts(`  建议规模 ${draft.suggestedSize}`));
	const risk = riskNotes(task);
	if (risk.length) lines.push(heading(task.notHighRisk ? "不算高风险" : "算成了高风险"), ...risk.map((l) => `  ${yellow("!")} ${text(l)}`), ...(task.notHighRisk ? [] : [dim(ts(`  其实不是：tna task not-high-risk ${shortId(task.id)}`))]));
	if (draft.openQuestions.length) lines.push(heading("起草时拿不准的地方"), list(draft.openQuestions, "?"), dim(ts(`  补充说明：tna task redraft ${shortId(task.id)} --background "…"`)));
	return lines.join("\n");
}

function decisionText(task: Task, request: DecisionRequest): string {
	return [
		`${bold(yellow("?"))} ${bold(text(request.question))}`,
		...request.options.map((o, i) => `  ${cyan(String(i + 1))}. ${text(o.label)}${i === request.recommended ? dim(ts("（推荐）")) : ""}${o.consequence ? `\n     ${dim(text(o.consequence))}` : ""}`),
		dim(`  ${decisionTiming(request, Date.now())}`),
		...(request.replied ? [yellow(`  ${repliedHint(request, "")}`)] : []),
		dim(`  tna decide ${shortId(task.id)} <1-${request.options.length}>`),
		...(canFollow(request) ? [dim(`  tna task follow ${shortId(task.id)} ${request.id}`)] : []),
	].join("\n");
}

function next(task: Task): string | undefined {
	const id = shortId(task.id);
	if (task.state === "clarifying") return `tna confirm ${id}`;
	if (task.state === "in_review") return `tna review ${id}`;
	if (task.state === "failed") return `tna task retry ${id} "…"`;
	if (["ready", "running", "verifying", "changes_requested"].includes(task.state)) return `tna wait ${id}`;
	return undefined;
}

/** 对任务做了一件事之后的回话：是哪个任务、现在到哪、下一步。整个任务对象用 --json 看 */
export function taskChanged(task: Task): string {
	const step = next(task);
	return [`${bold(clean(task.title))}  ${dim(task.id)}`, `${stateLabel(task.state)} · ${clean(task.project)}`, ...(step ? [`→ ${cyan(step)}`] : [])].join("\n");
}

type MemoryBrief = Pick<MemoryEntry, "id" | "status" | "namespace" | "content">;
/** 记忆动过之后的回话：一行，编号留着接着用 */
export const memoryChanged = (m: MemoryBrief): string => table([[cyan(m.id), label(MEMORY_STATUS_LABELS, m.status), m.namespace, m.content]]);

function taskText({ task, progress, children }: TaskReply): string {
	const lines = [`${bold(clean(task.title))}  ${dim(task.id)}`, `${stateLabel(task.state)} · ${clean(task.project)} · ${formatUsd(task.usage.costUsd)}`];
	if (task.intent.goal !== task.title) lines.push("", clean(task.intent.goal));
	if (task.unpriced) lines.push(yellow(ts("! 有的模型没配价格，花费记成 0：费用预算对它不起作用，只有时长预算管用")));
	if (task.waitingOn && !asked(task)) lines.push("", `${yellow("!")} ${text(task.waitingOn.reason)}`);
	if (task.state === "failed" && task.failure) lines.push("", `${red("✗")} ${text(task.failure.reason)}`);
	const report = task.state === "failed" ? task.failure?.report : undefined;
	if (report) {
		lines.push(...report.tried.map((t) => `  ${ts("之前没通过")}  ${text(t.text)}${t.times > 1 ? ` ×${t.times}` : ""}`));
		lines.push(`  ${ts(`跑了 ${report.runs} 次，花了 ${formatUsd(report.costUsd)}，用时 ${Math.round(report.activeMs / 60_000)} 分钟`)}`, ...report.next.map((n) => `→ ${ts(n)}`));
	}
	for (const r of openDecisions(task)) lines.push("", decisionText(task, r));
	if (task.state === "clarifying" && task.draft) lines.push(contractText(task));
	if (task.leftovers) {
		const todo = task.leftovers.find((l) => !l.outcome);
		lines.push(heading("取消前已经做了的（没有自动撤销）"), table(task.leftovers.map((l) => [`  ${l.outcome ? green("✓") : yellow("!")} ${l.id}`, text(l.what), dim(ts(l.outcome === "undone" ? "已经收拾了" : l.outcome === "kept" ? "留着" : l.certain ? "" : "说不清做没做成"))])));
		if (todo) lines.push("", `→ ${cyan(`tna task leftover ${shortId(task.id)} ${todo.id} undone|kept`)}`);
	}
	if (task.advice) lines.push(heading("agent 的建议"), clean(task.advice.text).split("\n").map((l) => `  ${ts(l)}`).join("\n"));
	if (task.plan.length && task.state !== "clarifying") lines.push(heading("计划"), ...task.plan.map((s) => `  ${s.status === "done" ? green("✓") : s.status === "active" ? cyan("▸") : " "} ${text(s.text)}`));
	if (progress) lines.push(heading("子任务"), `  ${progressText(progress)}`);
	if (children.length) lines.push(table(children.map((c) => [`  ${shortId(c.id)}`, stateLabel(c.state), c.title, dim(clean(executorName([], c.executor)))])));
	for (const d of task.delivery) lines.push("", `${ts("已推送分支")} [${d.repo}] ${clean(d.branch)} ${dim(d.commit.slice(0, 12))}`);
	const step = next(task);
	if (step) lines.push("", `→ ${cyan(step)}`);
	return lines.join("\n");
}

/** 历史快照：不给任何可以照着敲的命令 */
function pastText({ task, history }: { task: TaskView; history: { seq: number; time: number; version: number } }): string {
	const lines = [
		yellow(ts(`历史快照（只读）：第 ${history.seq} / ${history.version} 条事件，${formatTime(history.time)}`)),
		`${bold(clean(task.title))}  ${dim(task.id)}`, `${stateLabel(task.state)} · ${clean(task.project)} · ${formatUsd(task.usage.costUsd)}`,
	];
	if (task.intent.goal !== task.title) lines.push("", clean(task.intent.goal));
	if (task.contract) lines.push("", ts(`自主等级：${label(AUTONOMY_LABELS, task.contract.autonomy)}`), ...task.contract.criteria.map((x) => `  ${text(x.text)}  ${dim(criterionLabel(x.status))}`));
	if (task.waitingOn && !asked(task)) lines.push("", `${yellow("!")} ${text(task.waitingOn.reason)}`);
	for (const r of openDecisions(task)) lines.push("", `${yellow("?")} ${text(r.question)}`, list(r.options.map((o) => o.label)));
	return lines.join("\n");
}

const show: Handler = async (c) => {
	const out = (await c.client.json("GET", taskPath(c.call.params.id!), { query: c.call.query })) as TaskReply & { history?: { seq: number; time: number; version: number } };
	if (!raw(c, out)) console.log(out.history ? pastText({ task: out.task, history: out.history }) : taskText(out));
};

// ── 审阅卡 ──

const CONSTRAINT_WORDS = { met: "守住了", violated: "越过了", unknown: "没能核对", advice: "只写给 agent 看，系统不核对" };
const finding = (f: NonNullable<ReviewCard["verifier"]>["findings"][number]): string => `${f.severity === "blocker" ? red("✗") : f.severity === "warn" ? yellow("!") : "·"} ${text(f.text)}${f.dismissed ? dim(`  ${ts("已标为误报")}`) : ""}`;

/** 一条标准连同推翻它的意见；驳回命令跟在意见后面 */
function criterionLines(card: ReviewCard, x: ReviewCard["criteria"][number]): string {
	const against = card.evidence.filter((e) => x.evidenceRefs.includes(e.id) && e.ok === false);
	const live = against.filter((e) => !e.dismissed);
	const refuted = x.status === "fail" && live.length > 0 && live.every((e) => e.kind === "verifier");
	return [
		`  ${x.status === "pass" ? green("✓") : x.status === "fail" ? red("✗") : yellow("○")} ${text(x.text)}  ${dim(refuted ? ts("被推翻") : criterionLabel(x.status))}`,
		...against.filter((e) => e.kind === "verifier").map((e) => e.dismissed
			? dim(`      ${ts("已标为误报")}：${clean(e.dismissed.reason)}`)
			: `      ${text(e.title)}\n      ${dim(ts(`说错了？tna task dismiss-finding ${shortId(card.taskId)} ${e.id} "为什么"`))}`),
	].join("\n");
}
const constraintLine = (x: ReviewCard["constraints"][number]): string =>
	`  ${x.status === "met" ? green("✓") : x.status === "violated" ? red("✗") : yellow("○")} ${text(x.text)}  ${dim(ts(CONSTRAINT_WORDS[x.status]))}${x.detail ? `\n      ${dim(text(x.detail))}` : ""}`;

/** 模型认为不可逆的：每条一行，说错了怎么标跟在后面 */
const raisedLines = (card: ReviewCard): string[] => card.evidence.filter((e) => e.kind === "irreversible").map((e) => {
	const line = `  - ${text(e.title)}${card.batch && e.repo ? dim(`  ${clean(e.repo)}`) : ""}`;
	return `${line}\n      ${dim(e.dismissed ? `${ts("已标为误报")}：${clean(e.dismissed.reason)}` : ts(`说错了？tna task dismiss-finding ${shortId(card.taskId)} ${e.id} "为什么"`))}`;
});

const SECTIONS: Record<string, (card: ReviewCard) => string[]> = {
	criteria: (c) => [...c.criteria.map((x) => criterionLines(c, x)), ...c.constraints.map(constraintLine)],
	unverified: (c) => (c.unverified.length ? [list(c.unverified, yellow("!"))] : []),
	risk: (c) => [`  ${riskInfo(c.risk).label}`, ...(c.riskReasons.length ? [list(c.riskReasons)] : []),
		...raisedLines(c),
		...(c.irreversibleReview?.status === "off" ? [dim(`  ${ts("没有配复核模型，不可逆动作只靠规则认")}`)] : c.irreversibleReview?.status === "nothing" ? [dim(`  ${ts("只改了文档和测试代码，没有要让模型看的")}`)] : []), ...(c.sensitiveSurfaces.length ? [ts(`  敏感位置：${c.sensitiveSurfaces.join("、")}`)] : []),
		...(c.irreversible.length ? [red(ts(`  不可逆：${c.irreversible.map((e) => label(EFFECT_LABELS, e)).join("、")}`))] : [])],
	notes: (c) => (["tradeoffs", "rejectedOptions", "uncertainties"] as const).flatMap((k) => (c.agentNotes[k].length ? [dim(`  ${ts({ tradeoffs: "权衡", rejectedOptions: "放弃的做法", uncertainties: "没把握的地方" }[k])}`), list(c.agentNotes[k])] : [])),
	changes: (c) => [...c.changeGroups.flatMap((g) => [`  ${bold(text(g.intent))}`, ...(g.summary ? [`    ${text(g.summary)}`] : []), ...g.files.map((f) => `    ${clean(f)}`)]), dim(`  tna diff ${shortId(c.taskId)}`)],
	proof: (c) => counterLines(c),
	steps: (c) => (c.stepReview ? [
		...(c.stepReview.off ? [`  ${yellow("!")} ${ts(`${clean(c.stepReview.off.by)} 关掉了这个项目的过滤 agent：现在程序看不出的每一步都会问人。`)}\n      ${dim(ts(`重新打开：tna project filter ${clean(c.stepReview.project)} --on`))}`] : []),
		...c.stepReview.steps.map((s) => [
			`  ${s.flagged ? red("✗") : "·"} ${clean(s.action.replace(/\s+/g, " ")).slice(0, 160)}${s.times > 1 ? dim(` ×${s.times}`) : ""}`,
			`      ${dim(`${ts(s.by === "none" ? "没有过滤 agent，按策略名单放行" : s.by.startsWith("grant:") ? `${clean(s.by.slice(6))} 在这个任务里允许过` : `过滤 agent 放行（${clean(s.by)}）`)} · ${text(s.why)}${s.by === "none" ? "" : `  [${s.id}]`}`)}`,
		].join("\n")),
		...(c.stepReview.steps.some((s) => s.by !== "none") ? [`  ${dim(ts(`不该放行？tna task flag-step ${shortId(c.taskId)} <id>`))}`] : []),
	] : []),
	verifier: (c) => [`  ${label(VERIFIER_LABELS, c.verifier?.conclusion ?? "unavailable")}${c.verifier ? dim(`  ${clean(c.verifier.model)}`) : ""}`, ...(c.verifier?.findings ?? []).map((f) => {
		const n = c.criteria.findIndex((x) => x.id === f.criterionId);
		return f.evidenceId && n >= 0 ? `  ${dim(ts(`见第 ${n + 1} 条验收标准`))}` : `  ${finding(f)}${f.evidenceId && !f.dismissed ? dim(`  [${f.evidenceId}]`) : ""}`;
	})],
};
/** 反证：检查没看住的行直接列出来 */
function counterLines(card: ReviewCard): string[] {
	return card.evidence.flatMap(({ counter: c }) => {
		if (!c) return [];
		if (c.skipped !== undefined) return [dim(`  ${ts(`这次没有做反证：${c.skipped}`)}`)];
		return [
			...(c.old ? [`  ${c.old === "fail" ? red("✗") : c.dropped.length ? yellow("!") : green("✓")} ${ts(c.old === "fail" ? "改动前的检查放到新代码上不通过" : c.dropped.length ? `有 ${c.dropped.length} 处还能通过的旧测试被跳过、删掉或改写了` : "改动前的检查放到新代码上照样通过，没有靠改测试凑绿")}`] : []),
			...(c.fresh ? [`  ${c.fresh === "fail" ? green("✓") : yellow("!")} ${ts(c.fresh === "fail" ? "新测试放到旧代码上会失败，认得出这次改动" : "新测试放到旧代码上也能通过，看不出它测到了什么")}`] : []),
			...(c.tried ? [`  ${c.missed.length ? yellow("!") : green("✓")} ${ts(`把新代码故意改坏 ${c.tried} 处，检查发现了 ${c.caught} 处`)}`] : []),
			...c.missed.map((m) => `    ${clean(m.path)}:${m.line}  ${dim("-")} ${clean(m.from)}  ${dim("+")} ${clean(m.to)}`),
			...c.dropped.map((m) => m.kind === "file" ? `    ${clean(m.path)}  ${ts(`测试文件删掉了（${m.count} 条断言）`)}`
				: `    ${clean(m.path)}  ${m.kind === "skipped" ? `${ts("跳过了测试")}  ` : ""}${m.from ? `${dim("-")} ${clean(m.from)}` : ""}${m.to ? `  ${dim("+")} ${clean(m.to)}` : ""}`),
		];
	});
}
const section = (card: ReviewCard, id: string): string => {
	const lines = SECTIONS[id]?.(card) ?? [];
	if (id === "proof") return lines.length ? [heading("检查管不管用"), ...lines].join("\n") : "";
	if (id === "steps" && !lines.length) return "";
	return [heading(id === "steps" ? "没打扰你就放行的" : label(BLOCK_LABELS, id)), ...(lines.length ? lines : [ts("  没有")])].join("\n");
};

/** 这次没照着做的规矩：谁弄的、现在按什么 */
function departure(d: NonNullable<ReviewCard["deviations"]>[number]): string {
	const [rule, by, instead] = [clean(d.rule), clean(d.by), clean(d.instead ?? "")];
	if (d.how === "removed") return `本任务没有用规矩「${rule}」：${by} 在这个任务里剔除了它`;
	if (d.how !== "expired") return `本任务按未确认的说法偏离了项目规矩：「${rule}」，${by} 改成「${instead}」，负责人还没确认`;
	return instead ? `本任务没有用项目规矩「${rule}」：${by} 说它过期了，要换成「${instead}」，负责人还没确认` : `本任务没有用项目规矩「${rule}」：${by} 说它过期了，负责人还没确认`;
}

function cardHead(card: ReviewCard): string {
	const [first = "", ...rest] = card.verdictParts;
	const stood = card.decisions.filter((d) => d.by.kind === "system");
	const bad = card.criteria.some((x) => x.status === "fail") || card.constraints.some((x) => x.status === "violated") || card.verifier?.conclusion === "fail";
	return [
		`${bold(clean(card.title))}  ${dim(card.taskId)}`,
		`${stateLabel(card.state)} · ${riskInfo(card.risk).label}`,
		(bad ? red : bold)(text(first)), ...rest.map(text),
		...(card.deviations ?? []).map((d) => yellow(text(departure(d)))),
		...(stood.length ? [yellow(ts("没人答，系统按 agent 的推荐继续；不代表人批准")), ...stood.map((d) => `  ${text(d.question)} → ${text(d.choice)}`)] : []),
		...(card.paceWarning ? [yellow(text(card.paceWarning))] : []),
	].join("\n");
}
type CardReply = { card: ReviewCard; version: number };
const cardOf = (c: Context): Promise<CardReply> => c.client.json("GET", taskPath(c.call.params.id!, "/card"));

const review: Handler = async (c) => {
	const out = await cardOf(c);
	if (raw(c, out)) return;
	const { card } = out;
	console.log(cardHead(card));
	if (card.rivals) {
		console.log(`${heading("几个 agent 各做了一份")}\n${table(card.rivals.map((r) => [`  ${r.taskId === card.taskId ? cyan("▸") : " "} ${shortId(r.taskId)}`, clean(r.executor), stateLabel(r.state),
			r.state === "in_review" ? `${label(VERIFIER_LABELS, r.verifier ?? "unavailable")} · ${r.passed}/${r.total} · ${r.risk ?? ""}` : "", r.state === "in_review" ? ts(r.unproven === undefined ? "反证没有结论" : `${r.unproven} 处没被检查证明`) : "", r.state === "in_review" && r.lines !== undefined ? ts(`源码 ${r.lines} 行`) : "", formatUsd(r.costUsd)]))}`);
	}
	for (const id of Object.keys(SECTIONS)) {
		const said = section(card, id);
		if (said) console.log(said);
	}
	const proofs = card.evidence.filter((e) => e.kind !== "irreversible");
	if (proofs.length) console.log(`${heading("证据")}\n${table(proofs.map((e) => [`  ${e.ok === false ? "✗" : "✓"} ${e.id}`, e.kind, ts(e.title)]))}`);
	const open = card.comments.filter((x) => x.status === "open");
	if (open.length) console.log(`${heading("留言")}\n${table(open.map((x) => [`  ${x.id}`, x.text]))}`);
	if (!card.actions.includes("accept")) return;
	const id = shortId(card.taskId);
	console.log(`\n→ ${cyan(`tna accept ${id}`)}  ${cyan(`tna changes ${id} "…"`)}`);
};

/** 一个必看区块里要人逐条过目的东西 */
function mustSee(card: ReviewCard, id: string): string[] {
	const items: Partial<Record<string, string[]>> = {
		criteria: [...card.criteria.filter((x) => x.status !== "pass").map((x) => criterionLines(card, x)), ...card.constraints.filter((x) => x.status === "violated" || x.status === "unknown").map(constraintLine)],
		unverified: card.unverified.map((u) => `  ${yellow("!")} ${text(u)}`),
		risk: [...card.irreversible.map((e) => `  ${red(ts(`不可逆：${label(EFFECT_LABELS, e)}`))}`), ...card.riskReasons.map((r) => `  - ${text(r)}`), ...raisedLines(card), ...card.sensitiveSurfaces.map((s) => `  ${ts(`敏感位置：${s}`)}`)],
		notes: card.agentNotes.uncertainties.map((u) => `  ? ${text(u)}`),
		verifier: card.verifier?.findings.filter((f) => !f.dismissed && !f.evidenceId).map((f) => `  ${finding(f)}`),
		changes: card.changeGroups.map((g) => [`  ${bold(text(g.intent))} ${text(g.summary)}`, ...g.files.map((f) => `    ${clean(f)}`)].join("\n")),
	};
	const found = items[id] ?? [];
	return found.length ? found : [section(card, id)];
}

/** 必看的东西要真的看过：终端里一条条确认，脚本里要逐个点名区块，没有「全部跳过」 */
const accept: Handler = async (c) => {
	const { globals, body, params } = c.call;
	const started = Date.now();
	const { card, version } = await cardOf(c);
	if (!card.actions.includes("accept")) throw new UsageError(`现在还不能验收（${stateLabel(card.state)}）：tna show ${shortId(card.taskId)} 看现在到哪了`);
	const must = card.mustInspect;
	let inspected = ((body.inspected as string[] | undefined) ?? []).flatMap((x) => x.split(","));
	const terminal = interactive() && !globals.json;
	if (terminal) {
		console.log(cardHead(card));
		for (const id of must.filter((x) => !inspected.includes(x))) {
			console.log(heading(label(BLOCK_LABELS, id)));
			for (const item of mustSee(card, id)) {
				console.log(item);
				if (!await yes("看过了？")) return say("没有验收"), 1;
			}
			inspected.push(id);
		}
		if (!must.length) console.log(section(card, "criteria"));
		if (!await yes(card.confirmations.required > 1 ? `确认验收？（第 ${card.confirmations.by.length + 1} 次，共需 ${card.confirmations.required} 次）` : "确认验收？")) return say("没有验收"), 1;
	} else {
		const missing = must.filter((x) => !inspected.includes(x));
		// 不把参数值递到手边：照抄就等于没看
		if (missing.length) throw new UsageError(`这些区块要先看：${missing.map((x) => label(BLOCK_LABELS, x)).join("、")}\n在终端里运行 tna accept ${shortId(card.taskId)} 逐条确认；脚本里用 --inspected 点名，会记为没查看就接受`);
	}
	inspected = inspected.filter((x) => must.includes(x));
	const out = await c.client.json("POST", taskPath(params.id!, "/accept"), { body: { ...body, expectedVersion: body.expectedVersion ?? version, inspected, ...(terminal ? { attentionMs: Date.now() - started } : {}) } }) as { task: Task; confirmed: number; required: number };
	if (raw(c, out)) return;
	say(out.confirmed < out.required ? `已确认 ${out.confirmed}/${out.required} 次；这是不可逆的改动，还要再单独确认一次` : `已验收：${clean(out.task.title)}`);
};

/** --step 把没拆的任务拆开；--assign 改已有子任务由谁做 */
function divide(task: TaskView, form: ContractForm, globals: Globals): void {
	const steps = typeof globals.step === "string" ? globals.step.split("\n") : [];
	if (steps.length) {
		if (task.draft!.subtasks.length) throw new UsageError("草案已经拆好了子任务：用 --assign 换谁来做，或用 --subtasks 整个重写");
		if ((task.draft!.scope?.resources ?? []).filter((r) => r.kind === "repo" && r.access === "write").length > 1) throw new UsageError("这个任务改几个仓库，--step 说不清每一步改哪个：请用 --subtasks");
		for (const step of steps) {
			const [, executor = "", goal = ""] = /^(?:([^\s=]+)=)?(.*)$/s.exec(step)!;
			addSubtask(form, task.draft, { goal, executor });
		}
	}
	for (const pair of typeof globals.assign === "string" ? globals.assign.split(/[\n,]/).filter(Boolean) : []) {
		const at = pair.indexOf("=");
		const step = form.subtasks.find((s) => s.key === pair.slice(0, at).trim());
		if (at < 1 || !step) throw new UsageError(`--assign 要写成 子任务=agent，子任务有 ${form.subtasks.map((s) => s.key).join("、") || "-"}`);
		step.executor = pair.slice(at + 1).trim();
	}
}

const BUDGET = ["timeMin", "costUsd", "interrupts"] as const;
/** 旗标里改的几条先放进草案再打印：让人点头的得是真正要开工的那一份。写得不对的留给服务端说 */
function amended(task: TaskView, body: Record<string, unknown>): TaskView {
	const contract = { ...task.draft!.contract };
	if (typeof body.autonomy === "string") contract.autonomy = body.autonomy as typeof contract.autonomy;
	if (Array.isArray(body.constraints)) contract.constraints = body.constraints.map(String);
	const budget = body.budget as Partial<typeof contract.budget> | undefined;
	if (budget && BUDGET.every((k) => typeof budget[k] === "number")) contract.budget = budget as typeof contract.budget;
	if (Array.isArray(body.criteria) && body.criteria.every((x) => typeof x?.text === "string")) contract.criteria = body.criteria as typeof contract.criteria;
	return { ...task, draft: { ...task.draft!, contract } };
}

const confirm: Handler = async (c) => {
	const { params, body, globals } = c.call;
	const started = Date.now();
	const out = (await c.client.json("GET", taskPath(params.id!))) as TaskReply;
	const task = { ...out.task, ...(out.draftHash ? { draftHash: out.draftHash } : {}) };
	if (task.state !== "clarifying" || !task.draft) throw new UsageError(`现在不需要确认契约（${stateLabel(task.state)}）`);
	const missing = body.budget !== undefined && BUDGET.filter((k) => !Object.hasOwn(Object(body.budget), k));
	if (missing && missing.length) throw new UsageError(`--budget 的三项要一起给，还缺 ${missing.join("、")}。例如 --budget '${JSON.stringify(Object.fromEntries(BUDGET.map((k) => [k, (body.budget as Record<string, number>)?.[k] ?? task.draft!.contract.budget[k]])))}'`);
	const added = (typeof globals.add === "string" ? globals.add.split("\n") : []).map((x) => x.trim()).filter(Boolean).map((text) => ({ text, check: "human" as const }));
	if (added.length && body.criteria) throw new UsageError("--add 和 --criteria 不能一起用：--criteria 已经是整份标准");
	const form = contractForm(task);
	form.criteria.push(...added.map((x, i) => ({ key: `new-${i}`, ...x })));
	form.size = String(body.size ?? "");
	divide(task, form, globals);
	if (!globals.json) console.log(`${bold(clean(task.title))}\n${contractText(amended(task, added.length ? { ...body, criteria: [...task.draft.contract.criteria, ...added] } : body), form.subtasks)}\n`);
	if (task.kind === "requirement" && !form.size && interactive()) form.size = (await ask("需求规模（S、M、L）：")).toUpperCase();
	const problem = contractProblem(task, form);
	if (problem) throw new UsageError(task.kind === "requirement" && !form.size ? `${problem}：--size S|M|L` : problem);
	if (interactive() && !globals.yes && !await yes("按这份契约开始？")) return say("没有确认；补一条标准用 --add，改契约用 --criteria、--constraints、--budget，或 tna task redraft"), 1;
	const reply = await c.client.json("POST", taskPath(params.id!, "/confirm"), { body: { ...confirmRequest(task, form, Date.now() - started), ...body } }) as { task: Task };
	if (raw(c, reply)) return;
	say(`已开始：${stateLabel(reply.task.state)}`);
	console.log(`→ ${cyan(`tna wait ${shortId(task.id)}`)}`);
};

const DONE: Record<string, string> = { attached: "归入已有任务", created: "已建任务", ask: "拿不准该归到哪里，请你选", chat: "只当作对话，没有建任务", undone: "已撤销" };

interface Routed { messageId: string; action: string; reason: string; task?: { id: string; title: string; state: string }; options?: { taskId: string; title: string }[] }
/** 一句话归到了哪里 */
export const routed = (out: Routed): string => `${ts(DONE[out.action] ?? out.action)}${out.task ? `${ts("：")}${bold(clean(out.task.title))}  ${dim(shortId(out.task.id))}` : ""}  ${dim(text(out.reason))}`;

const delegate: Handler = async (c) => {
	const { body, globals } = c.call;
	if (body.taskId === undefined && body.project === undefined) {
		const project = c.project();
		if (project) body.project = project;
	}
	const out = await c.client.json("POST", "/messages", { body }) as Routed;
	if (raw(c, out)) return;
	console.log(routed(out));
	if (out.action === "ask") {
		for (const o of out.options ?? []) console.log(`  ${clean(o.title)}  ${cyan(`tna message reassign ${out.messageId} --task-id ${o.taskId}`)}`);
	}
	if (out.action === "ask" || out.action === "chat") console.log(`  ${ts("另建新任务")}  ${cyan(`tna message reassign ${out.messageId} --new-task`)}`);
	if (out.action !== "created" || !out.task) return;
	let reply = await c.client.json("GET", taskPath(out.task.id)) as TaskReply;
	for (let i = 0; reply.task.state === "draft" && i < 90 && !globals.yes; i++) {
		await new Promise((done) => setTimeout(done, 2000));
		reply = await c.client.json("GET", taskPath(out.task.id)) as TaskReply;
	}
	if (reply.task.state !== "clarifying" || !reply.task.draft) return;
	console.log(contractText(reply.task));
	console.log(`\n→ ${cyan(`tna confirm ${shortId(out.task.id)}`)}`);
};

const inbox: Handler = async (c) => {
	const out = await c.client.json("GET", "/inbox", { query: { viewing: "1" } }) as { items: InboxItem[]; digest: InboxItem[] };
	if (raw(c, out)) return;
	const items = [...out.items, ...out.digest];
	if (!items.length) return say("没有等你处理的事");
	// 为什么排在前面：停着多少需求点、多少任务在干等。谁都没有就不占这一列
	const why = (i: InboxItem) => [i.points ? ts(`关系到 ${i.points} 个需求点`) : "", i.blocking > 0 ? ts(`阻塞 ${i.blocking} 个任务`) : ""].filter(Boolean).join(" · ");
	const reasons = items.some((i) => why(i) !== "");
	const list = (rows: InboxItem[]) => table(rows.map((i) => [cyan(i.session ? i.session.id : i.conflicts || i.replaced || i.remember ? "memory" : shortId(i.taskId)), categoryLabel(i.category), i.since > 1e12 ? formatDuration(Date.now() - i.since) : "", ...(reasons ? [why(i)] : []), ts(i.ask), i.title]));
	if (out.items.length) console.log(list(out.items));
	if (out.digest.length) console.log(`${out.items.length ? "\n" : ""}${dim(ts(`有 ${out.digest.length} 件在等你，不急，先没有打扰你：`))}\n${list(out.digest)}`);
	for (const { decision, routes, ask } of items) {
		if (!routes || !decision) continue;
		console.log(`\n${ts(ask)}`);
		for (const [i, o] of decision.options.entries()) console.log(`  ${ts(o.label)}  ${cyan(`tna message reassign ${decision.id} ${routes[i] ? `--task-id ${routes[i]}` : "--new-task"}`)}`);
	}
	for (const { replaced } of items) if (replaced) console.log(`\n${replaced.loser} → ${replaced.winner}\n→ ${cyan(`tna memory restore ${replaced.id}`)}`);
	for (const { remember } of items) if (remember) console.log(`\n${remember.texts.join("\n")}\n→ ${cyan(remember.memories.map((id) => `tna memory confirm ${id}`).join("; "))}`);
	const first = items.find((i) => !i.replaced && !i.remember);
	if (!first) return;
	// 自己开的会话：代码在那台机器上，只能去那里看；看过了从这里拿掉
	if (first!.session) console.log(`\n→ ${first!.session.machine ? ts(`在 ${first!.session.machine} 上。到那个仓库里运行 tna check 看细节；看过了：`) : ts("到那个仓库里运行 tna check 看细节；看过了：")}${cyan(`tna session done ${first!.session.id}`)}`);
	else console.log(`\n→ ${cyan(first!.conflicts ? "tna memory supersessions proposed" : first!.recall ? `tna recall show ${first!.recall}` : `tna show ${shortId(first!.taskId)}`)}`);
};

// ── 记忆与追回 ──

function recallText(r: RecallView): string {
	const when = (t: RecallView["tasks"][number]): string => [
		t.acceptedAt === undefined ? stateLabel(t.state) : ts(`验收于 ${formatTime(t.acceptedAt)}（${t.acceptedBy}）`),
		t.resolved ? ts(t.resolved.action === "fine" ? "仍然没问题" : t.resolved.action === "fix" ? "已开修复任务" : "带着更正重跑") + ` · ${t.resolved.by}` : "",
	].filter(Boolean).join(" · ");
	const group = (strength: string, mark: string, title: (n: number) => string): string[] => {
		const hits = r.tasks.filter((t) => t.strength === strength);
		return hits.length ? [`  ${mark} ${ts(title(hits.length))}`, ...hits.map((t) => `      ${cyan(shortId(t.taskId))} ${text(t.project)} · ${text(t.title)} · ${when(t)}`)] : [];
	};
	return [
		...(r.causeText ? [`  ${dim(clean(r.causeText))}`] : []),
		...group("cited", red("✗"), (n) => `${n} 个任务的 agent 读过或说用过它`),
		...group("loaded", "·", (n) => `${n} 个任务装过它，没有用过的迹象`),
		...(r.hiddenTasks ? [`  · ${ts(`另有 ${r.hiddenTasks} 个任务你看不到`)}`] : []),
		...(r.learned.length ? [`  ${yellow("!")} ${ts(`${r.learned.length} 条记忆是从受影响的任务里学到的：`)}`, ...r.learned.map((l) => `      ${l.memoryId} ${ts(l.demoted ? "已退回待确认" : "请看一眼")} ${dim(clean(l.content))}`)] : []),
		...(r.hiddenMemories ? [`  ! ${ts(`另有 ${r.hiddenMemories} 条记忆你看不到`)}`] : []),
		...r.decisions.map((d) => `  ? ${text(d.question)} → ${text(d.choice)} (${clean(d.by)})`),
		...r.grants.map((g) => `  ${yellow("!")} ${ts(`靠这些任务攒出的自动验收授权仍生效：${g.taskType} · ${g.repo}（要收回用 tna grant rollback）`)}`),
		...(r.truncated ? [`  ${yellow("!")} ${ts(`只追了 ${r.depthCap} 层，再往后的没有查`)}`] : []),
		...(r.tasks.some((t) => !t.resolved) ? [`\n→ ${cyan(`tna recall act ${r.id} <taskId> fine|fix`)}`] : []),
	].join("\n");
}

const showRecall = async (c: Context, id: string): Promise<void> => {
	const out = await c.client.json("GET", `/recalls/${encodeURIComponent(id)}`) as RecallView;
	if (!raw(c, out)) console.log(recallText(out));
};

const recall: Handler = async (c) => {
	const out = await c.client.json("POST", `/memories/${encodeURIComponent(c.call.params.id!)}/recall`, { body: {} }) as { recall?: string };
	if (out.recall) return showRecall(c, out.recall);
	if (!raw(c, out)) say("没有需要追回的任务");
};
const recallShow: Handler = (c) => showRecall(c, c.call.params.id!);

/** 改掉或作废记忆时问清是哪一种；不在终端里又没给 --was 就按「以后不适用」，并说一声 */
const retire = (verb: "correct" | "stale"): Handler => async (c) => {
	const { params, body, given, globals } = c.call;
	let was = body.was as string | undefined;
	if (!given.has("was") && interactive() && !globals.json) was = await yes("它原来就是错的吗？是：追查用过它的任务；否：只是从今以后不适用") ? "wrong" : "outdated";
	const out = await c.client.json("POST", `/memories/${encodeURIComponent(params.id!)}/${verb}`, { body: { ...body, ...(was ? { was } : {}) } }) as { memory: MemoryBrief; recall?: string };
	if (raw(c, out)) return;
	console.log(memoryChanged(out.memory));
	if (!was) say("没有追查过去做完的任务；如果它原来就是错的，运行 tna memory recall");
	if (out.recall) console.log(`\n→ ${cyan(`tna recall show ${out.recall}`)}`);
};

const tasks: Handler = async (c) => {
	const out = await c.client.json("GET", "/tasks", { query: c.call.query }) as { tasks: { id: string; state: string; title: string; project: string; costUsd: number; updatedAt: number }[]; next?: string };
	if (raw(c, out)) return;
	if (!out.tasks.length) return say("还没有任务：tna delegate \"…\"");
	console.log(table(out.tasks.map((t) => [cyan(shortId(t.id)), stateLabel(t.state), formatTime(t.updatedAt), formatUsd(t.costUsd), t.project, t.title])));
	if (out.next) say(`还有更多：--before ${out.next}`);
};

const decide: Handler = async (c) => {
	const { params, body } = c.call;
	const { task } = await c.client.json("GET", taskPath(params.taskId!)) as TaskReply;
	const open = openDecisions(task);
	const request = params.requestId === undefined ? open[0] : open.find((r) => r.id === params.requestId);
	if (!request) throw new UsageError("这个任务没有等你回答的问题");
	if (params.requestId === undefined && open.length > 1) throw new UsageError(`有 ${open.length} 个问题，用 --request-id 指明：${open.map((r) => r.id).join("、")}`);
	let choice = body.option as number | undefined;
	if (choice === undefined) {
		console.log(decisionText(task, request));
		if (!interactive()) return 1;
		choice = Number(await ask("选第几项？"));
	}
	if (!Number.isInteger(choice) || choice < 1 || choice > request.options.length) throw new UsageError(`只有 1 到 ${request.options.length} 项`);
	const out = await c.client.json("POST", `/decisions/${encodeURIComponent(task.id)}/${encodeURIComponent(request.id)}/resolve`, { body: { ...body, option: choice - 1 } });
	if (!raw(c, out)) say(`已选：${text(request.options[choice - 1]!.label)}`);
};

const diff: Handler = async (c) => {
	const { params } = c.call;
	const { task } = await c.client.json("GET", taskPath(params.id!)) as TaskReply;
	const picked = params.artifactId === undefined ? task.artifacts.filter((a) => a.kind === "diff" && a.blob) : task.artifacts.filter((a) => a.id === params.artifactId);
	// 每次提交都留着自己的补丁，看最后一次的
	const lastRun = picked.at(-1)?.runId;
	const shown = params.artifactId === undefined ? picked.filter((a) => a.runId === lastRun) : picked;
	const file = c.call.globals.out;
	// --out 要的是补丁本身；--json 才是补丁的清单
	if ((file === undefined || c.call.globals.json) && raw(c, shown)) return;
	if (!shown.length && params.artifactId === undefined) return say("还没有改动");
	const patch: Buffer[] = [];
	for (const id of shown.length ? shown.map((a) => a.id) : [params.artifactId!]) {
		const res = await c.client.send("GET", taskPath(params.id!, `/artifacts/${encodeURIComponent(id)}`));
		if (file !== undefined) {
			patch.push(Buffer.from(await res.arrayBuffer()));
			if (res.headers.get("x-truncated")) console.error(yellow(ts("内容过长，只取了前面一段")));
			continue;
		}
		const body = await res.text();
		// 接管道时一个字节都不改，才能喂给 git apply
		process.stdout.write(process.stdout.isTTY ? clean(body).replace(/^([+-])(.*)$/gm, (line, mark: string) => (mark === "+" ? green(line) : red(line))) : body);
		if (res.headers.get("x-truncated")) console.error(yellow(ts("内容过长，只取了前面一段")));
	}
	if (file !== undefined) save(file, Buffer.concat(patch));
};

const releaseConfirm: Handler = async (c) => {
	const { params, body, given, globals } = c.call;
	if (!["attempt", "commit", "confirmed"].every((k) => given.has(k))) {
		const { task } = await c.client.json("GET", taskPath(params.id!)) as TaskReply;
		const release = (task.releases ?? []).find((r) => r.repo === body.repo);
		if (!release || release.status !== "ready") throw new UsageError(`这个仓库现在没有等待确认的发布${release ? `（${release.status}）` : ""}`);
		console.log([bold(text(release.label)), `${ts("提交")} ${release.commit}`, `${ts("将执行")} ${clean(release.command ?? "")}`, ...release.checks.map((x) => `${x.ok ? green("✓") : red("✗")} ${clean(x.command)}`)].join("\n"));
		if (!interactive()) throw new UsageError(`发布不可逆：核对上面的内容后，加上 --attempt ${release.attempt} --commit ${release.commit} --confirmed ${release.confirmations.length}`);
		if (!await yes("现在发布？")) return say("没有发布"), 1;
		Object.assign(body, { attempt: release.attempt, commit: release.commit, confirmed: release.confirmations.length });
	}
	const out = await c.client.json("POST", taskPath(params.id!, "/release/confirm"), { body });
	if (!raw({ ...c, call: { ...c.call, globals } }, out)) say("已确认发布");
};

const events: Handler = async (c) => {
	const out = await c.client.json("GET", taskPath(c.call.params.id!, "/events"), { query: c.call.query }) as { events: object[] };
	if (raw(c, out)) return;
	console.log(table(out.events.map((e) => describeEvent(e)).map((e) => [formatTime(e.at), e.who, e.text])));
};

const watch: Handler = async (c) => {
	if (c.call.globals.out !== undefined) throw new UsageError("watch 会一直输出，不能用 --out；要存下来就用 --json 接管道");
	const only = c.call.params.taskId;
	const titles = new Map<string, string>();
	let failed: ApiError | undefined;
	await new Promise<void>((done) => {
		let queue = Promise.resolve();
		const stream = connectStream({
			open: async (since, signal) => {
				const from = since || Number(c.call.query.since) || 0;
				return c.client.send("GET", "/stream", { ...(from ? { query: { since: String(from) } } : {}), signal }).catch((err: unknown) => {
					// 登录失效、没有权限：重连也没用
					if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
						failed = err;
						stream.stop();
						done();
					}
					throw err;
				});
			},
			onEvent: (e: { taskId: string; type: string; state: string; at: number }) => {
				if (only && e.taskId !== only) return;
				if (c.call.globals.json) return console.log(JSON.stringify(e));
				queue = queue.then(async () => {
					if (!titles.has(e.taskId)) titles.set(e.taskId, await c.client.json("GET", taskPath(e.taskId)).then((r: TaskReply) => r.task.title, () => ""));
					console.log(table([[dim(formatTime(e.at)), cyan(shortId(e.taskId)), stateLabel(e.state), e.type, titles.get(e.taskId)!]]));
				});
			},
			onReset: () => { if (!c.call.globals.json) console.error(dim(ts("断线期间的变化太多，中间的没有列出"))); },
			onStatus: (status) => { if (status === "retrying") console.error(dim(ts("连接断了，正在重连"))); },
		});
	});
	if (failed) throw failed;
};

const wait: Handler = async (c) => {
	const limit = Number(c.call.globals.timeout ?? Infinity);
	if (Number.isNaN(limit)) throw new UsageError("--timeout 要的是秒数");
	const deadline = Date.now() + limit * 1000;
	for (let shown = ""; ;) {
		const out = await c.client.json("GET", taskPath(c.call.params.id!)) as TaskReply;
		const { task } = out;
		const ended = ["accepted", "failed", "cancelled"].includes(task.state);
		if (ended || task.state === "in_review" || task.state === "clarifying" || openDecisions(task).length) {
			if (!raw(c, out)) console.log(taskText(out));
			return task.state === "failed" || task.state === "cancelled" ? 1 : 0;
		}
		if (task.state !== shown && !c.call.globals.json) console.error(dim(stateLabel(shown = task.state)));
		if (Date.now() > deadline) throw new ApiError(0, "unavailable", `等了 ${limit} 秒，还没有结果`);
		await new Promise((done) => setTimeout(done, 2000));
	}
};

// ── 手机 ──

interface Remote { configurable: boolean; mode: string; listening: boolean; error?: string }
async function pairDevice(c: Context): Promise<number | void> {
	const { client, call } = c;
	const remote = await client.json("GET", "/remote") as Remote;
	if (remote.configurable && remote.mode === "off") {
		// 这一步会让这台电脑开始接受网络连接，得本人点头
		if (!call.globals.yes && !(interactive() && await yes("手机访问还没打开。打开后，同一 Wi-Fi 或 Tailscale 里配对过的设备能连到这台电脑。现在打开？"))) {
			say("先运行 tna remote set network 打开手机访问，再配对");
			return 1;
		}
		await client.json("POST", "/remote", { body: { mode: "network" } });
	}
	const out = await client.json("POST", "/devices/pairings") as { code: string; link: string; urls: string[] };
	if (raw(c, out)) return;
	console.log(`\n${qrText(out.link)}\n`);
	say("用手机相机或 TNA 应用扫一扫。10 分钟内有效，只能用一次。");
	if (out.urls[0]) say(`应用里手动输入：${out.urls[0]}  配对码 ${out.code}`);
	else say(`扫不了就把这条链接粘贴到应用里：${out.link}`);
	// 命令行只连 https：凭证不能明文过网络
	const secure = out.urls.find((u) => u.startsWith("https://"));
	if (secure) say(`另一台电脑的命令行：tna login ${secure} --pair ${out.code}`);
	console.log(dim(ts("谁扫到都会以你的身份登录，别把它发出去。")));
}

const undo: Handler = async (c) => {
	const out = await c.client.json("POST", `/messages/${encodeURIComponent(c.call.params.id!)}/undo`) as { messageId: string; reason: string; canRecreate?: true; reconfirm?: string[] };
	if (raw(c, out)) return;
	say(out.reason);
	for (const id of out.reconfirm ?? []) console.log(`  ${ts("还对就重新确认")}  ${cyan(`tna memory confirm ${id}`)}  ${ts("不对就否决")}  ${cyan(`tna memory reject ${id}`)}`);
	if (out.canRecreate) console.log(`  ${ts("另建新任务")}  ${cyan(`tna message reassign ${out.messageId} --new-task`)}`);
};

const brief: Handler = async (c) => {
	const out = await c.client.json("GET", taskPath(c.call.params.id!, "/brief")) as { markdown: string };
	if (raw(c, out)) return;
	console.log(out.markdown.split("\n").map(text).join("\n"));
};

export const HANDLERS: Record<string, Handler> = { "task brief": brief, "message undo": undo, "device pair": pairDevice, delegate, inbox, tasks, show, confirm, decide, review, accept, diff, watch, wait, "release confirm": releaseConfirm, "task events": events, "memory recall": recall, "recall show": recallShow, "memory correct": retire("correct"), "memory stale": retire("stale") };
/** 命令自己加的旗标 */
export const EXTRA: Record<string, Record<string, { type: "string" | "boolean"; multiple?: true }>> = { confirm: { add: { type: "string", multiple: true }, step: { type: "string", multiple: true }, assign: { type: "string", multiple: true } }, wait: { timeout: { type: "string" } } };
