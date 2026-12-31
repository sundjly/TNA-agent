/** 一次删掉本人的全部记忆（PRD §7.7 M-10，技术方案 §5.3）。记忆在记忆模块，修改意见抄下的原文在审阅的表里，所以放在这里合 */
import { TnaError } from "../db.ts";
import type { Ctx } from "../types.ts";
import type { Core } from "./context.ts";

export interface ErasedMine {
	memories: number;
	proposals: number;
	themes: number;
	/** 别人从他的话改过来的：删不到。只数他看得见的；note 不管有没有都一样 */
	left: { count: number; ask: string[]; note: string };
}

/** 他（或 others = 除他以外的人）在各任务里写过的修改意见。事件只追加、不改，这里只用来认出别处抄的那一份 */
function said(core: Core, ctx: Ctx, others = false): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>();
	const add = (taskId: string, text: string): void => void (out.get(taskId) ?? out.set(taskId, new Set()).get(taskId)!).add(text);
	const rows = core.settings.db.all<{ task_id: string; actor: string; body: string }>(
		"SELECT task_id, actor, body FROM tna_task_events WHERE tenant_id=? AND json_extract(body, '$.type')='changes.requested' AND json_extract(actor, '$.id')" + (others ? "<>?" : "=?"), ctx.tenantId, ctx.actor.id);
	for (const { task_id, body } of rows) add(task_id, (JSON.parse(body) as { summary: string }).summary);
	return out;
}

/** 须是本人。返回各删了多少，不带内容 */
export function eraseMine(core: Core, ctx: Ctx, confirm: string): ErasedMine {
	if (ctx.actor.kind !== "human" || ctx.actor.via !== undefined || ctx.actor.only !== undefined) throw new TnaError("forbidden", "只有本人可以删除自己的全部记忆");
	if (confirm !== ctx.actor.id) throw new TnaError("invalid_input", "请重输自己的名字来确认，删除后不能恢复");
	const { db } = core.settings;
	const { tenantId } = ctx;
	return core.tx(() => {
		const mine = said(core, ctx);
		// 同一个任务里别人也说过同一句的，抄下的那一份算别人的
		const others = said(core, ctx, true);
		for (const [taskId, texts] of others) for (const text of texts) mine.get(taskId)?.delete(text);
		const words = new Set([...mine.values()].flatMap((s) => [...s]));
		let proposals = 0;
		for (const p of core.autonomy.listProposals(core.sys(tenantId))) {
			const own = p.kind === "memory" ? p.payload.author === ctx.actor.id : p.kind === "default_criterion" && typeof p.payload.text === "string" && words.has(p.payload.text) && p.evidenceTaskIds.some((id) => mine.get(id)?.has(p.payload.text as string)) && !p.evidenceTaskIds.some((id) => others.get(id)?.has(p.payload.text as string));
			if (!own) continue;
			db.run("DELETE FROM review_proposals WHERE tenant_id=? AND id=?", tenantId, p.id);
			proposals++;
			if (p.kind !== "default_criterion" || p.status !== "confirmed") continue;
			// 正在用的默认验收标准没了，负责人得知道
			for (const recipient of core.projectOfRepo(tenantId, p.repo)?.owners ?? []) {
				if (recipient !== ctx.actor.id) core.memory.store.addNotice(tenantId, { recipient, kind: "erased", memoryId: "", otherId: p.id, message: `默认验收标准 ${p.id} 被原话作者 ${ctx.actor.id} 删除了，新任务不再自动带上它` });
			}
		}
		let themes = 0;
		for (const [taskId, texts] of mine) for (const text of texts) themes += db.run("DELETE FROM review_themes WHERE tenant_id=? AND task_id=? AND text=?", tenantId, taskId, text).changes;
		const { erased, left } = core.memory.eraseMine(ctx);
		return { memories: erased, proposals, themes, left };
	});
}
