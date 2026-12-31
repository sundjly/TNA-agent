/** 收件箱（技术方案 §7.4）。纯函数。 */
import { type InboxItem, type RiskLevel, SIZE_POINTS, type Task } from "../types.ts";

export interface InboxNotice {
	id: string;
	taskId: string;
	kind: "spot_check" | "superseded";
	ask: string;
	since: number;
	/** 指定接收人；缺省按任务的委派人与审阅人 */
	to?: string;
}

/** 别处来的条目（交付、追回、发布、会话报告、校准……）：不带分数，由这里按同一个算式算 */
export type InboxDraft = Omit<InboxItem, "score">;

export interface InboxInput {
	tasks: Task[];
	extras?: readonly InboxDraft[];
	/** 不占打断额度的条目（校准用的埋点）：额度用完时照样进摘要，免得一眼认出来 */
	free?: (item: InboxDraft) => boolean;
	/** 正在等该任务的下游任务数（含传递） */
	blocking: (taskId: string) => number;
	/** 有没有人在等，连看不见的项目也算：决定急不急，不显示是谁、多少。缺省看 blocking */
	waited?: (taskId: string) => boolean;
	/** 这件事牵着的需求点：它所属的需求，加上在等它的别的需求。没给或 0 = 不属于任何定了规模的需求 */
	points?: (taskId: string) => number;
	actor: string;
	/** 每人每日打断上限 */
	interruptLimit: number;
	interruptsToday: number;
	notices: InboxNotice[];
	/** 本人的免打扰与摘要时间：返回 true 的先放进摘要 */
	hold?: (item: InboxItem) => boolean;
}

const WEIGHT: Record<RiskLevel, number> = { R0: 1, R1: 2, R2: 4, R3: 8 };
const TERMINAL = new Set<Task["state"]>(["accepted", "cancelled"]);
/** 尚未评估风险时各类条目的取值 */
const UNKNOWN: Record<InboxItem["category"], RiskLevel> = { decision: "R1", review: "R3", exception: "R2", notice: "R1" };

const levelOf = (item: Pick<InboxItem, "risk" | "category">): RiskLevel => item.risk ?? UNKNOWN[item.category];

/**
 * 分数 = 风险 × 阻塞成本。阻塞成本按北极星的分子算：停着的需求点，加上干等着的任务数；没定规模的当 1 点。
 * 等了多久不进来，只在同分时排先后：乘进去会让放了几天的小事越过刚来的 R3。
 */
export const scoreOf = (item: Pick<InboxItem, "risk" | "category" | "points" | "blocking">): number => WEIGHT[levelOf(item)] * (Math.max(1, item.points ?? 0) + item.blocking);

/**
 * 一件事牵着多少需求点：传进来的是它自己和在等它的任务，各自往上找到所属的需求，同一个需求只算一次。
 * 还没确认契约的需求用起草时建议的规模；不属于需求的零散任务不计。
 */
export function pointsAtStake(tasks: readonly Task[], find: (id: string) => Task | undefined): number {
	const roots = new Map<string, Task>();
	for (let t of tasks) {
		for (let hops = 0; t.relations.parent !== undefined && hops < 32; hops++) {
			const up = find(t.relations.parent);
			if (!up) break;
			t = up;
		}
		roots.set(t.id, t);
	}
	let points = 0;
	for (const r of roots.values()) {
		const size = r.kind === "requirement" && !TERMINAL.has(r.state) ? r.size ?? r.draft?.suggestedSize : undefined;
		if (size) points += SIZE_POINTS[size];
	}
	return points;
}

const responsible = (t: Task, actor: string): boolean => t.ownership.delegator === actor || t.ownership.reviewers.includes(actor);

export function buildInbox(input: InboxInput): { items: InboxItem[]; digest: InboxItem[] } {
	const { actor } = input;
	const byId = new Map(input.tasks.map((t) => [t.id, t]));
	const all: InboxItem[] = [];

	const add = (item: InboxDraft) => all.push({ ...item, score: scoreOf(item) });
	const push = (task: Task, category: InboxItem["category"], id: string, ask: string, since: number, decision?: InboxItem["decision"]) => {
		const blocking = input.blocking(task.id);
		const points = input.points?.(task.id) ?? 0;
		// agent 停在一条命令前：风险是这条命令的，不是任务的。旧记录里没写的按最高算
		const level = decision?.kind === "step_approval" ? decision.risk ?? "R3" : task.risk?.level;
		const waited = input.waited?.(task.id) ?? blocking > 0;
		add({
			id, category, taskId: task.id, title: task.title, project: task.project, blocking, ask, since,
			// 等的人在看不见的项目里：条目上没有数字可依，直接不让免打扰扣下它
			digestible: level !== "R3" && decision?.kind !== "step_approval" && !(waited && (category === "decision" || blocking === 0)),
			...(level ? { risk: level } : {}), ...(points > 0 ? { points } : {}), ...(decision ? { decision } : {}),
		});
	};

	for (const task of input.tasks) {
		if (TERMINAL.has(task.state) || !responsible(task, actor)) continue;
		const parent = task.relations.parent ? byId.get(task.relations.parent) : undefined;
		// 子任务由父任务聚合；只有父任务确实能被同一个人看到时才隐藏
		const aggregated = parent !== undefined && !TERMINAL.has(parent.state) && parent.state !== "failed" && responsible(parent, actor);

		if (task.state === "failed") {
			push(task, "exception", `exception:${task.id}`, `任务失败，需要你决定重试或取消：${task.failure?.reason ?? "原因未知"}`, task.failure?.at ?? task.updatedAt);
			continue;
		}
		const open = task.decisionRequests.filter((r) => r.status === "open");
		for (const r of open) {
			push(task, r.kind === "budget" ? "exception" : "decision", `decision:${task.id}:${r.id}`, r.question, r.createdAt, r);
		}
		if (open.length === 0 && task.waitingOn?.kind === "budget") {
			push(task, "exception", `exception:${task.id}`, `预算用尽：${task.waitingOn.reason}`, task.stateSince ?? task.updatedAt);
		}
		// 等人处理但没有决策单（如缺凭据）：不提示就会一直静默等下去
		if (open.length === 0 && task.waitingOn?.kind === "human") {
			push(task, "exception", `exception:${task.id}`, `等待你处理：${task.waitingOn.reason}`, task.stateSince ?? task.updatedAt);
		}
		if (task.state === "clarifying" && !open.some((r) => r.kind === "contract")) {
			push(task, "decision", `contract:${task.id}`, "确认验收契约", task.stateSince ?? task.createdAt);
		}
		// 只聚合审阅；契约待确认的子任务若也隐藏，没人会知道它停着
		if (task.state === "in_review" && !aggregated) {
			push(task, "review", `review:${task.id}`, task.relations.rivals?.length ? "几个 agent 各做了一份：比一比，接受其中一份" : "审阅结果并决定是否接受", task.stateSince ?? task.updatedAt);
		}
	}

	for (const n of input.notices) {
		const task = byId.get(n.taskId);
		if (!task || (n.to !== undefined ? n.to !== actor : !responsible(task, actor))) continue;
		push(task, "notice", `notice:${n.id}`, n.ask, n.since);
	}

	for (const e of input.extras ?? []) {
		// 通知、会话报告、归属反问没有谁在等：阻塞成本就是它自己
		const stakes = e.category !== "notice" && !e.session && !e.routes;
		const points = stakes ? input.points?.(e.taskId) ?? 0 : 0;
		add({ ...e, ...(stakes ? { blocking: input.blocking(e.taskId) } : {}), ...(points > 0 ? { points } : {}) });
	}

	all.sort((a, b) => b.score - a.score || a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

	// 到了每天的上限只有 R3 和步骤审批（压进摘要就没人看到，agent 干等到超时）还打断；它们照常占额度，其余按分数分剩下的
	const always = (i: InboxItem): boolean => levelOf(i) === "R3" || i.decision?.kind === "step_approval";
	let slots = input.interruptLimit - input.interruptsToday - all.filter(always).length;
	const items: InboxItem[] = [];
	const digest: InboxItem[] = [];
	for (const item of all) {
		const interrupts = always(item) || (!input.hold?.(item) && slots > 0);
		if (interrupts && !always(item) && !input.free?.(item)) slots--;
		(interrupts ? items : digest).push(item);
	}
	return { items, digest };
}
