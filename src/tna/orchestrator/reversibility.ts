/**
 * agent 的提问能不能到点替人选（技术方案 §4.4）。缺省一直等人；规则没命中、复核模型又明确说推荐项撤得回、
 * 不放宽检查，才放开。提问是执行者写的，只当数据；没答成、没看全一律等人。
 */
import { wantsHuman } from "../review/reversibility.ts";
import { standsIn } from "../task/machine.ts";
import type { Ctx, DecisionRequest, InboxItem, Task } from "../types.ts";
import { type ActiveRun, type Core, writableRepos } from "./context.ts";
import type { DecisionQuestion } from "./reversibility-prompt.ts";
import { repoOf } from "./run-loop.ts";

/** 报告里的样稿存到这么长为止：到了这个长度就可能截过 */
const PREVIEW_CUT = 8000;
/** 余额里这一路叫什么 */
const CLEAR = "reversible";

/** 看得全才算看过：图片、可能截过的、取不回来的样稿都返回 undefined */
function readable(core: Core, tenantId: string, request: Pick<DecisionRequest, "question" | "options" | "recommended">): DecisionQuestion | undefined {
	const options: DecisionQuestion["options"] = [];
	for (const { label, consequence, preview, previewLost } of request.options) {
		const blob = preview && preview.kind !== "image" ? core.settings.db.getBlob(tenantId, preview.blob) : undefined;
		if (previewLost || (preview && !blob)) return undefined;
		const text = blob && Buffer.from(blob.bytes).toString("utf8");
		if (text !== undefined && text.length >= PREVIEW_CUT) return undefined;
		options.push({ label, consequence, ...(text !== undefined ? { preview: text } : {}) });
	}
	return { question: request.question, options, recommended: request.recommended };
}

const broke = (core: Core, task: Task): boolean => core.tasks.checkBudget(task).exceeded.some((d) => d !== "interrupts");

/** 供应商、区域、思考强度这类词，和四位以上的数字（日期），都不改变是哪个模型 */
const NOISE = /^(?:us|eu|apac|global|anthropic|openai|google|vertex|bedrock|azure|latest|thinking|preview|low|medium|high|xhigh|max|fast|\d{4,})$/;
/** 名字拆成词和版本号；[1m]、-v1:0、日期后缀先去掉 */
const words = (id: string): string[] => (id.toLowerCase().slice(id.lastIndexOf("/") + 1)
	.replace(/\[[^\]]*\]|\d{4}-\d{2}-\d{2}|\bv\d+(?::\d+)?$/g, "").match(/[a-z]+|\d+/g) ?? []).filter((w) => !NOISE.test(w));

/**
 * 能不能认定这是两个不同的模型。没写、只有别名（没有版本号）、或者一个只比另一个多几个词的，都不能认定：
 * 宁可当成同一个，等人答。
 */
export function surelyDifferent(a: string | undefined, b: string | undefined): boolean {
	const [x, y] = [words(a ?? ""), words(b ?? "")];
	if (![x, y].every((w) => w.some((t) => /\d/.test(t)))) return false;
	const covers = (whole: string[], part: string[]) => part.every((t) => whole.includes(t));
	return !covers(x, y) && !covers(y, x);
}

/** 一次运行实际用的是哪个模型；有几种 agent 可选时，没写明模型就是不知道 */
const modelOf = (core: Core, executor: ActiveRun["executor"]): string | undefined => (executor === undefined ? undefined : core.settings.agents ? executor.model : executor.label);

/** 此刻的授权：项目上限和每个仓库的单元都还在 L2 及以上，没有被降级或撤销 */
function granted(core: Core, task: Task): boolean {
	const project = core.project(task.tenantId, task.project);
	const repos = task.scope ? writableRepos(task.scope) : [];
	if (!project || project.maxAutonomy < "L2") return false;
	return (repos.length ? repos : [repoOf(core, task)]).every((repo) => core.autonomy.standing(core.sys(task.tenantId), task.taskType, repo) >= "L2");
}

/** 父任务上的留言也是在说这件事 */
const answeredAbove = (core: Core, task: Task, since: number): boolean => {
	const { parent } = task.relations;
	return parent !== undefined && core.store.events(core.sys(task.tenantId), parent).some((e) => e.at >= since && e.actor.kind === "human" && (e.body.type === "comment.added" || e.body.type === "utterance.attached"));
};

/** 结算前再看一遍：提问之后授权收了、父任务上有人留了话，都不替人选 */
export const mayStandIn = (core: Core, task: Task, request: DecisionRequest): boolean => granted(core, task) && !answeredAbove(core, task, request.createdAt);

/** 此刻还能不能替人选。只读建议和验证途中冒出来的提问一律等人 */
function eligible(core: Core, task: Task | undefined, requestId: string): boolean {
	const request = task?.state === "waiting" ? task.decisionRequests.find((r) => r.id === requestId && r.status === "open") : undefined;
	if (!task || !request || task.resumeTo === "verifying" || (request.runId !== undefined && request.runId === task.adviceRunId)) return false;
	return request.replied === undefined && standsIn(task) && !broke(core, task) && mayStandIn(core, task, request);
}

/** 提问写进去之后，在后台判一次能不能到点替人选。writer 是提问那一轮实际的执行者。进程停了就不再判：那就一直等人 */
export function clearLater(core: Core, task: Task, request: DecisionRequest, writer: ActiveRun["executor"]): void {
	const { clearDecision, modelTimeoutMs } = core.settings;
	const { tenantId, id } = task;
	if (!clearDecision || !eligible(core, task, request.id)) return;
	// 写提问的（做计划那轮是另一个模型）和接着干活的，都不能给自己判
	if (![writer, core.executorOf(task)].every((executor) => surelyDifferent(clearDecision.id, modelOf(core, executor)))) return;
	const shown = readable(core, tenantId, request);
	if (!shown || wantsHuman([shown.question, ...shown.options.flatMap((o) => [o.label, o.consequence, o.preview ?? ""])])) return;
	core.settings.db.afterCommit(() => void core.job(`clear\0${tenantId}\0${id}\0${request.id}`, async () => {
		const still = (): boolean => !core.stopped && eligible(core, core.store.find(core.sys(tenantId), id), request.id);
		const purse = core.purse(tenantId, id);
		// 和验证共用余额：不够就不判，一直等人
		const settle = await purse.admit(CLEAR, AbortSignal.timeout(modelTimeoutMs))();
		if (!settle) return;
		let ok = false;
		try {
			if (still()) ok = await core.withTimeout(clearDecision.judge(shown, purse.meter(CLEAR, core.meter(tenantId, id))), modelTimeoutMs + 1000).catch(() => false);
		} finally {
			settle();
		}
		if (ok !== true) return;
		core.tx(() => {
			if (still()) core.append(tenantId, core.sys(tenantId).actor, id, { type: "decision.cleared", requestId: request.id, model: clearDecision.id });
		});
	}));
}

/** 判定过、还没人看到的提问 */
const unseen = (task: Task): string[] => (task.state === "waiting" && standsIn(task) ? task.decisionRequests.filter((r) => r.status === "open" && r.clearedBy !== undefined && r.shownAt === undefined && r.replied === undefined).map((r) => r.id) : []);

/** 本人看到了：时限从这里起算。进了收件箱、发了推送都不算，只有答得了的人真的打开才算 */
export function noteOpened(core: Core, ctx: Ctx, taskId: string): void {
	const task = core.store.find(ctx, taskId);
	const ids = task ? unseen(task) : [];
	if (ids.length === 0 || !core.mayAct(ctx, task!)) return;
	core.append(ctx.tenantId, core.sys(ctx.tenantId).actor, taskId, { type: "decision.shown", requestIds: ids, to: ctx.actor.id });
}

/** 提问从摘要转进收件箱（过了零点、免打扰结束）：当初没推过，这时补推一次 */
export function sweepDigested(core: Core, inbox: (ctx: Ctx) => { items: readonly InboxItem[]; digest: readonly InboxItem[] }, tell: (ctx: Ctx, item: { id: string }) => void): void {
	for (const tenantId of core.tenantIds()) {
		const seen = new Map<string, { items: Set<string>; digest: Set<string> }>();
		const boxOf = (person: string) => {
			const known = seen.get(person);
			if (known) return known;
			const { items, digest } = inbox({ tenantId, actor: { kind: "human", id: person } });
			const box = { items: new Set(items.map((i) => i.id)), digest: new Set(digest.map((i) => i.id)) };
			seen.set(person, box);
			return box;
		};
		for (const task of core.store.list(core.sys(tenantId), { states: ["waiting"] })) {
			const open = task.decisionRequests.filter((r) => r.status === "open").map((r) => `decision:${task.id}:${r.id}`);
			if (open.length === 0) continue;
			const before = core.state(tenantId, task.id).digested ?? [];
			const now: string[] = [];
			const moved: [string, string][] = [];
			for (const person of new Set([task.ownership.delegator, ...task.ownership.reviewers])) {
				const box = boxOf(person);
				for (const id of open) {
					const key = `${person}\0${id}`;
					if (box.digest.has(id)) now.push(key);
					else if (before.includes(key) && box.items.has(id)) moved.push([person, id]);
				}
			}
			if (now.join() === before.join()) continue;
			// 先记下再推：重启后宁可少推一次，不重复打扰
			core.update(tenantId, task.id, (s) => {
				if (now.length) s.digested = now;
				else delete s.digested;
			});
			for (const [person, id] of moved) tell({ tenantId, actor: { kind: "human", id: person } }, { id });
		}
	}
}
