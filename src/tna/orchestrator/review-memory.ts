/** 审阅沉淀（PRD §8.6）：人的修改意见变成项目记忆。人可以一键记下；要求修改时写的意见由系统提议，负责人一起确认 */
import { TnaError } from "../db.ts";
import type { MemoryInput } from "../memory/gate.ts";
import { scanSecrets } from "../../modelgw/secrets.ts";
import type { Ctx, InboxItem, PolicyProposal, ReviewComment, Task, TaskEvent } from "../types.ts";
import type { Core } from "./context.ts";

export interface MemoryProposalPayload { content: string; author: string; quote: string; ref: string }

const MAX_PER_EVENT = 20;
const MIN_CHARS = 6;

/** 卡片上带着子任务的评论，所以父任务路径下也要找得到 */
function findComment(core: Core, task: Task, commentId: string): ReviewComment {
	const all = [task, ...task.relations.children.map((id) => core.store.get(core.sys(task.tenantId), id))];
	const comment = all.flatMap((t) => t.comments).find((c) => c.id === commentId);
	if (!comment || comment.status === "withdrawn") throw new TnaError("not_found", "评论不存在");
	return comment;
}

/** 评论 → 一条写入请求。改过措辞的以改后的为准，原话留在来源里 */
export function fromComment(core: Core, ctx: Ctx, taskId: string, commentId: string, content?: string): MemoryInput {
	const task = core.actable(ctx, taskId);
	const comment = findComment(core, task, commentId);
	return {
		namespace: `project:${task.project}`, layer: "project", content: content?.trim() || comment.text,
		source: { kind: "human_stated", ref: `review:${taskId}#${commentId}`, author: comment.by, quote: comment.text },
	};
}

/** 人的每条修改意见都提议记成项目约定，走统一的写入门控。一次修改合成一条通知，负责人一起处理 */
export function proposeFromReview(core: Core, e: TaskEvent): void {
	const { body } = e;
	if (body.type !== "changes.requested" || e.actor.kind !== "human") return;
	const ctx = core.sys(e.tenantId);
	const task = core.store.find(ctx, e.taskId);
	if (!task || task.relations.parent) return;
	const picked = task.comments.filter((c) => body.commentIds.includes(c.id) && c.status !== "withdrawn");
	const sources = picked.length ? picked.map((c) => ({ text: c.text, by: c.by, ref: `review:${task.id}#${c.id}` })) : [{ text: body.summary, by: e.actor.id, ref: `review:${task.id}#${e.seq}` }];
	const norm = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
	const known = new Set(core.memory.store.list(ctx, { namespace: `project:${task.project}` }).filter((m) => m.status === "active" || m.status === "proposed" || m.source.ref.startsWith("review:")).map((m) => norm(m.content)));
	const proposed: string[] = [];
	for (const s of sources.slice(0, MAX_PER_EVENT)) {
		const content = s.text.trim();
		// 带凭据的话不能再抄一份；太短的（「不对」「重做」）记下来也没用
		if ([...content].length < MIN_CHARS || known.has(norm(content)) || scanSecrets(content, 1).length > 0) continue;
		known.add(norm(content));
		try {
			// 以提意见的人的名义：在他自己的任务里先带上，他能撤回。评论是代人办事的令牌写的，就仍由系统转述
			const by: Ctx = core.isMember(e.tenantId, task.project, s.by) ? { tenantId: e.tenantId, actor: { kind: "human", id: s.by } } : ctx;
			proposed.push(core.memory.propose(by, { namespace: `project:${task.project}`, layer: "project", content, source: { kind: "human_stated", ref: s.ref, author: s.by, quote: content } }).entry.id);
		} catch (err) {
			if (!(err instanceof TnaError) || err.code !== "gate_rejected") throw err;
		}
	}
	if (proposed.length === 0) return;
	for (const recipient of core.project(e.tenantId, task.project)?.owners ?? []) {
		// 上一轮的还没处理完就并在一起：通知按任务列出还等着的每一条
		if (core.memory.notices({ tenantId: e.tenantId, actor: { kind: "human", id: recipient } }).some((n) => n.kind === "review_proposed" && n.otherId === task.id && !proposed.includes(n.memoryId))) continue;
		core.memory.store.addNotice(e.tenantId, { recipient, kind: "review_proposed", memoryId: proposed[0]!, otherId: task.id, message: "审阅时提的修改意见，建议记成项目约定：一起确认，或逐条看" });
	}
}

/** 等负责人一起确认的修改意见，一个任务合成一条，只进摘要 */
export function rememberInbox(core: Core, ctx: Ctx): InboxItem[] {
	if (ctx.actor.kind !== "human") return [];
	const mine = new Set(core.visibleProjects(ctx).filter((p) => p.owners.includes(ctx.actor.id)).map((p) => p.id));
	return core.memory.notices(ctx).flatMap((n): InboxItem[] => {
		if (n.kind !== "review_proposed" || !n.proposals) return [];
		const task = core.store.find(ctx, n.otherId);
		if (!task || !mine.has(task.project)) return [];
		return [{
			id: `remember:${task.id}`, category: "notice", taskId: "", title: task.title, project: task.project, blocking: 0, score: 0, since: n.at, digestible: true,
			ask: `${n.proposals.length} 条修改意见建议记成项目约定`,
			remember: { notice: n.id, task: task.id, memories: n.proposals, texts: n.proposals.map((id) => core.memory.get(ctx, id).content) },
		}];
	});
}

/** 升级前留下的旧提议（kind=memory）仍能处理。确认提议时写成谁的话：由确认的负责人拍板，来源里留着提意见的人与原话 */
export function fromProposal(core: Core, p: PolicyProposal, content?: string): MemoryInput {
	const project = core.projectOfRepo(p.tenantId, p.repo);
	const { content: suggested, author, quote, ref } = p.payload as Partial<MemoryProposalPayload>;
	if (!project || !suggested || !author || !ref) throw new TnaError("invalid_transition", "提议的内容不完整");
	return {
		namespace: `project:${project.id}`, layer: "project", content: content?.trim() || suggested,
		source: { kind: "human_stated", ref, author, quote: quote ?? suggested },
	};
}
