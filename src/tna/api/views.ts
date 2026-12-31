import { liveAt } from "../task/machine.ts";
import { TnaError } from "../db.ts";
import { hasAuthority } from "../memory/gate.ts";
import { publicReason } from "../review/autonomy.ts";
import type { AutonomyLevel, Ctx, InboxItem, MemoryEntry, RiskLevel, Task, TaskEvent, TaskEventBody } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";

export const HIDDEN_ID = "[无权查看]";
const HIDDEN_WAIT = "等待其他任务";

export type TaskSummary = Pick<Task, "id" | "kind" | "taskType" | "project" | "title" | "state" | "ball" | "waitingOn" | "size" | "createdAt" | "updatedAt" | "version">
	& { risk?: RiskLevel; parent?: string; children: number; blocking: number; autonomy?: AutonomyLevel; costUsd: number; delegator: string; executor: string } & Pick<Task, "pullRequests" | "releasedAt">;

export type MemoryView = MemoryEntry & { canDecide: boolean };

/**
 * 单次请求（或单条推送）内的可见性视角：任务引用、计数、记忆命名空间都从这里过一遍。
 * 结果只缓存在本对象里，成员关系变化在下一次请求即生效。
 */
export class View {
	readonly app: TnaAppPort;
	readonly ctx: Ctx;
	#readable = new Map<string, boolean>();
	#projects: Set<string> | undefined;

	constructor(app: TnaAppPort, ctx: Ctx) {
		this.app = app;
		this.ctx = ctx;
	}

	canRead(taskId: string): boolean {
		let known = this.#readable.get(taskId);
		if (known === undefined) {
			try {
				this.app.readableTask(this.ctx, taskId);
				known = true;
			} catch (err) {
				if (!(err instanceof TnaError && (err.code === "not_found" || err.code === "forbidden"))) throw err;
				known = false;
			}
			this.#readable.set(taskId, known);
		}
		return known;
	}

	task(taskId: string): Task {
		return this.app.readableTask(this.ctx, taskId);
	}

	get projectIds(): Set<string> {
		return this.#projects ??= new Set(this.app.projects(this.ctx).map((p) => p.id));
	}

	/** 把看不见的任务 id 从任意结构的文本里抹掉 */
	#scrub<T>(value: T, hidden: readonly string[]): T {
		if (hidden.length === 0) return value;
		let json = JSON.stringify(value);
		for (const id of hidden) json = json.replaceAll(id, HIDDEN_ID);
		return JSON.parse(json) as T;
	}

	#hidden(ids: (string | undefined)[]): string[] {
		return [...new Set(ids.filter((id): id is string => id !== undefined && !this.canRead(id)))];
	}

	publicTask(task: Task): Task {
		const r = task.relations;
		const hidden = this.#hidden([r.parent, ...r.children, ...r.dependsOn, ...r.related, r.duplicateOf, ...(r.rivals ?? []), ...(task.waitingOn?.taskIds ?? [])]);
		if (hidden.length === 0) return task;
		const seen = (ids: string[]) => ids.filter((id) => !hidden.includes(id));
		const out: Task = { ...task, relations: { children: seen(r.children), dependsOn: seen(r.dependsOn), related: seen(r.related), ...(r.rivals ? { rivals: seen(r.rivals) } : {}) } };
		if (r.parent !== undefined && !hidden.includes(r.parent)) out.relations.parent = r.parent;
		if (r.duplicateOf !== undefined && !hidden.includes(r.duplicateOf)) out.relations.duplicateOf = r.duplicateOf;
		// 依赖类等待的说明可能带着别人任务的标题，整句替换
		if (out.waitingOn?.kind === "dependency") {
			out.waitingOn = { kind: "dependency", reason: HIDDEN_WAIT, ...(out.waitingOn.taskIds ? { taskIds: seen(out.waitingOn.taskIds) } : {}) };
		}
		return this.#scrub(out, hidden);
	}

	/** 正在等它的、本人看得见的下游任务数 */
	blocking(taskId: string): number {
		return this.app.tasks.blockingChain(this.ctx, taskId).filter((t) => this.canRead(t.id)).length;
	}

	summary(task: Task): TaskSummary {
		const t = this.publicTask(task);
		return {
			id: t.id, kind: t.kind, taskType: t.taskType, project: t.project, title: t.title, state: t.state, ball: t.ball,
			createdAt: t.createdAt, updatedAt: t.updatedAt, version: t.version,
			...(t.waitingOn ? { waitingOn: t.waitingOn } : {}), ...(t.size ? { size: t.size } : {}),
			...(t.risk ? { risk: t.risk.level } : {}), ...(t.relations.parent === undefined ? {} : { parent: t.relations.parent }),
			children: t.relations.children.filter((id) => this.canRead(id)).length, blocking: this.blocking(t.id),
			...(t.contract ? { autonomy: t.contract.autonomy } : {}), costUsd: t.usage.costUsd, delegator: t.ownership.delegator, executor: t.ownership.executor,
			...(t.pullRequests ? { pullRequests: t.pullRequests } : {}), ...(liveAt(t) === undefined ? {} : { releasedAt: liveAt(t)! }),
		};
	}

	publicEvents(raw: TaskEvent[]): TaskEvent[] {
		// 早先的降级原因带着漏掉的缺陷类别，事件又不能改：给人看之前抹掉
		const events = raw.map((e) => (e.body.type === "autonomy.changed" ? { ...e, body: { ...e.body, reason: publicReason(e.body.reason) } } : e));
		const hidden = this.#hidden(events.flatMap(({ body: b }) => {
			switch (b.type) {
				case "task.created": return [b.parent, ...(b.dependsOn ?? [])];
				case "relation.added":
				case "relation.removed": return [b.taskId];
				case "waiting.entered": return b.on.taskIds ?? [];
				case "contract.confirmed": return [b.inheritedFrom];
				default: return [];
			}
		}));
		if (hidden.length === 0) return events;
		return this.#scrub(events.map((e) => {
			let body: TaskEventBody = e.body;
			if (body.type === "task.created" && body.dependsOn) body = { ...body, dependsOn: body.dependsOn.filter((id) => !hidden.includes(id)) };
			if (body.type === "waiting.entered" && body.on.kind === "dependency" && body.on.taskIds?.some((id) => hidden.includes(id))) {
				body = { ...body, on: { kind: "dependency", reason: HIDDEN_WAIT, taskIds: body.on.taskIds.filter((id) => !hidden.includes(id)) } };
			}
			return { ...e, body };
		}), hidden);
	}

	/** 文本里可能引用了 task 的关联任务 */
	scrubFor<T>(task: Task, value: T): T {
		const r = task.relations;
		return this.#scrub(value, this.#hidden([r.parent, ...r.children, ...r.dependsOn, ...r.related, r.duplicateOf, ...(task.waitingOn?.taskIds ?? [])]));
	}

	/** 收件箱里不属于任何任务的条目：带着项目的看项目；个人与组织范围的，限定了项目的令牌看不到。人自己开的会话只有本人有 */
	untaskedVisible(i: InboxItem): boolean {
		if (i.session) return true;
		return i.project === "" ? this.ctx.actor.only === undefined : this.projectIds.has(i.project);
	}

	/**
	 * 记忆服务之外的第二道门：任务层与项目层按任务 / 项目可读性过滤
	 * （记忆服务不知道任务归属哪个项目）。
	 */
	memoryVisible(e: MemoryEntry): boolean {
		const colon = e.namespace.indexOf(":");
		const kind = e.namespace.slice(0, colon);
		const owner = e.namespace.slice(colon + 1);
		if (kind === "project" || kind === "procedural") return this.projectIds.has(owner);
		if (kind === "task") return this.canRead(owner);
		// 限定了项目的令牌多半给了别的系统，个人记忆不跟着出去
		if (kind === "user" && this.ctx.actor.only !== undefined) return false;
		if (kind === "working") return e.proposedBy === this.ctx.actor.id;
		return true;
	}

	memory(id: string): MemoryEntry {
		const entry = this.app.memory.get(this.ctx, id);
		if (!this.memoryVisible(entry)) throw new TnaError("not_found", "记忆不存在");
		return entry;
	}

	memoryView(entry: MemoryEntry): MemoryView {
		return { ...entry, canDecide: hasAuthority(this.app.memory.authority, this.ctx.tenantId, this.ctx.actor, entry.layer, entry.namespace) };
	}
}
