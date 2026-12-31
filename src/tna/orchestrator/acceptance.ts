/** 审阅卡、自动验收、验收后的记账与交付（技术方案 §4.3、§7.2）。 */
import { TnaError } from "../db.ts";
import { buildCard } from "../review/card.ts";
import type { Outcome } from "../review/autonomy.ts";
import type { Ctx, ReviewCard, Task } from "../types.ts";
import { DELIVERY_BACKOFF_MIN } from "./settings.ts";
import { type Core, clip, driverKey, errorText, isParent, sessionRefOf, writableRepos } from "./context.ts";
import type { DeliverInput } from "./ports.ts";
import { compareRivals } from "./rivals.ts";
import { stepReview } from "./triage.ts";
import { repoOf } from "./run-loop.ts";
import { baseFor } from "./stack.ts";

export const childrenOf = (core: Core, task: Task): Task[] => task.relations.children.map((id) => core.store.get(core.sys(task.tenantId), id));
export const liveChildren = (core: Core, task: Task): Task[] => childrenOf(core, task).filter((c) => c.state !== "cancelled");

/** 同一个人看卡片与点接受走的是同一个函数：mustInspect 与节奏提档不能两样 */
export function cardFor(core: Core, ctx: Ctx, task: Task): ReviewCard {
	const pace = ctx.actor.kind === "human" ? core.pace.assess(ctx, ctx.actor.id, task.taskType) : { depthBump: 0 as const };
	const card = buildCard({
		task,
		...(isParent(task) ? { children: liveChildren(core, task) } : {}),
		reviewDepthBump: pace.depthBump,
		...(pace.warning ? { paceWarning: pace.warning } : {}),
		requireTwoPeople: core.settings.requireTwoPeople,
		sampled: task.state === "in_review" && isSampledNow(core, task),
	});
	const steps = stepReview(core, task);
	const off = deviations(core, ctx, task);
	return { ...card, ...(off.length ? { deviations: off } : {}), ...(task.relations.rivals?.length ? { rivals: compareRivals(core, task) } : {}), ...(steps ? { stepReview: steps } : {}) };
}

/** 最近这次运行没照着做的规矩：委派人纠正过或说过期、负责人还没定的，和在任务里剔除了的（技术方案 §5.3.2） */
export function deviations(core: Core, ctx: Ctx, task: Task): NonNullable<ReviewCard["deviations"]> {
	const found = new Map<string, NonNullable<ReviewCard["deviations"]>[number]>();
	for (const t of isParent(task) ? liveChildren(core, task) : [task]) {
		const id = t.manifests.at(-1);
		if (id === undefined) continue;
		// 看卡的人看不见的内容，清单里已经换掉了
		const { items } = core.memory.manifest(ctx, id);
		// 能不能看到让位给谁也按人过滤，所以从存的那份认
		for (const { memoryId, pendingSupersededBy: by, unconfirmed } of core.memory.store.getManifest(t.tenantId, id)!.manifest.items) {
			if (!by || by.supersession !== undefined || unconfirmed) continue;
			const lead = core.memory.store.get(core.sys(t.tenantId), by.memoryId);
			if (lead?.status === "active") continue;
			const said = (which: string): string => clip(items.find((i) => i.memoryId === which)?.content ?? "", 200);
			found.set(`${memoryId} ${by.memoryId}`, { memoryId, rule: said(memoryId), instead: said(by.memoryId), by: t.ownership.delegator });
		}
		for (const { rule, instead, ...d } of core.memory.departures(ctx, id)) found.set(`${d.memoryId} ${d.how}`, { ...d, rule: clip(rule || d.memoryId, 200), ...(instead ? { instead: clip(instead, 200) } : {}) });
	}
	return [...found.values()];
}

/** 自主授权的单元：任务类型 × 仓库。父任务涉及哪些看子任务，但同一个单元只算一次，记在父任务名下：人只接受了一次 */
export function unitsOf(core: Core, task: Task): { taskType: string; repo: string; taskId: string }[] {
	const live = liveChildren(core, task);
	const units = new Map<string, { taskType: string; repo: string; taskId: string }>();
	for (const t of !isParent(task) ? [task] : live.length ? live : childrenOf(core, task)) {
		const repos = writableRepos(t.scope);
		for (const repo of repos.length ? repos : [repoOf(core, t)]) units.set(`${t.taskType}\0${repo}`, { taskType: t.taskType, repo, taskId: task.id });
	}
	return [...units.values()];
}

/** 接受的人看得够不够认真：不够的不计入连续次数；节奏报警期间不提议放宽授权 */
export interface AcceptQuality { counted: boolean; hold: boolean }

export function recordOutcome(core: Core, ctx: Ctx, task: Task, outcome: Outcome, quality?: AcceptQuality): void {
	for (const unit of unitsOf(core, task)) core.autonomy.recordOutcome(ctx, { ...unit, outcome, by: ctx.actor.id, ...quality });
}

/** 抽中了却没人看成就离开了审阅：留一条记录，不当作通过 */
export function recordUnseenSample(core: Core, ctx: Ctx, task: Task): void {
	if (isSampledNow(core, task) && !core.autonomy.recorded(ctx, task.id, "spot_check_pass", "spot_check_fail")) recordOutcome(core, ctx, task, "spot_check_none");
}

/** 取消也是一种结论：要求修改或接管之后取消的、打开看过结果就取消的，算没通过。子任务并在父任务上算，拒绝的已经记过 */
export function recordCancelled(core: Core, task: Task): void {
	const ctx = core.sys(task.tenantId);
	if (task.relations.parent) return;
	recordUnseenSample(core, ctx, task);
	const seen = core.pace.viewedMs(task.tenantId, task.id, task.submissions) !== undefined;
	if ((seen || core.state(task.tenantId, task.id).reworked) && !core.autonomy.recorded(ctx, task.id, "rejected")) recordOutcome(core, ctx, task, "abandoned");
}

/**
 * 把人写的修改意见记到单元上。界面自动填的不算；先按关键词归并，归不出来又配了模型时再问一次。
 * 模型不可用、答不合格式都只是少一条提议，不影响退回。
 */
export function recordChanges(core: Core, ctx: Ctx, task: Task, said: readonly string[], theme?: string): void {
	const mine = [...new Set(said.map((t) => clip(t, 500)))].filter(Boolean);
	if (mine.length === 0 && theme === undefined) return;
	const { db, sameTheme } = core.settings;
	for (const { taskType, repo, taskId } of unitsOf(core, task)) {
		const unit = { taskType, repo };
		const proposed = (mine.length ? mine : [theme!]).map((text, i) => core.autonomy.recordChangeTheme(ctx, { ...unit, taskId, text, ...(theme !== undefined && i === 0 ? { theme } : {}) }));
		const run = proposed.some(Boolean) || !sameTheme ? undefined : core.autonomy.changeRun(ctx, unit);
		if (!run) continue;
		db.afterCommit(() => void core.job(`theme\0${ctx.tenantId}\0${JSON.stringify([taskType, repo, taskId])}`, async () => {
			const seqs = await core.withTimeout(sameTheme!({ tasks: run.map((t) => ({ said: t.said.map((s) => ({ id: s.seq, text: s.text })) })) }, core.meter(ctx.tenantId, task.id))).catch(() => []);
			if (!core.stopped && seqs.length > 0) core.autonomy.proposeTheme(core.sys(ctx.tenantId), unit, seqs);
		}));
	}
}

export const isSampledNow = (core: Core, task: Task): boolean => {
	const s = core.state(task.tenantId, task.id);
	return s.sampled !== undefined && s.sampled === s.submission?.seq;
};

/** 在让任务进入 in_review 的同一事务里调用，因此不需要单独的恢复逻辑 */
export function autoDecide(core: Core, tenantId: string, taskId: string): void {
	const ctx: Ctx = { tenantId, actor: { kind: "policy", id: "auto-accept" } };
	const task = core.store.get(ctx, taskId);
	// 比稿要人挑：先做完的那份不能因为够格自动验收就赢了
	if (task.relations.rivals?.length) return;
	const card = buildCard({ task, ...(isParent(task) ? { children: liveChildren(core, task) } : {}), requireTwoPeople: core.settings.requireTwoPeople });
	const decision = core.autonomy.decideAutoAccept(ctx, task, card);
	if (decision.sampled) core.update(tenantId, taskId, (s) => { s.sampled = s.submission!.seq; });
	if (!decision.accept) return;
	try {
		core.tx(() => {
			if (isParent(task)) core.tasks.acceptWithChildren(ctx, taskId, { policyId: decision.policyId! });
			else core.store.append(ctx, taskId, [{ type: "task.accepted", policyId: decision.policyId!, confirmations: [] }]);
			finishAccepted(core, ctx, taskId, "auto_accepted");
		});
	} catch (err) {
		// 状态机拒绝策略验收（如子任务有未处理评论）：留给人审
		if (!(err instanceof TnaError) || (err.code !== "forbidden" && err.code !== "invalid_transition")) throw err;
	}
}

/** 验收事务内：记结果、记见过的文件类型、登记待交付 */
export function finishAccepted(core: Core, ctx: Ctx, taskId: string, outcome: Outcome, quality?: AcceptQuality): void {
	const task = core.store.get(ctx, taskId);
	recordOutcome(core, ctx, task, outcome, quality);
	const { db } = core.settings;
	for (const t of [task, ...childrenOf(core, task).filter((c) => c.state === "accepted")]) {
		const submission = core.state(t.tenantId, t.id).submission;
		if (isParent(t) || !submission) continue;
		if (!submission.tree || !submission.files?.length) {
			db.afterCommit(() => release(core, t));
			continue;
		}
		for (const file of submission.files) {
			const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
			const dot = name.lastIndexOf(".");
			db.run("INSERT OR IGNORE INTO tna_orch_extensions (tenant_id, repo, ext) VALUES (?,?,?)", t.tenantId, submission.repo, dot > 0 ? name.slice(dot + 1) : name);
		}
		db.run("INSERT OR IGNORE INTO tna_orch_delivery (tenant_id, task_id, repo, submission, tree, status, at) VALUES (?,?,?,?,?,'pending',?)",
			t.tenantId, t.id, submission.repo, submission.seq, submission.tree, core.now());
		db.afterCommit(() => startDeliveries(core));
	}
}

/** 终态任务的工作区：有未完成交付的仓库先留着；成功释放后记账，启动时只补没记账的 */
export function release(core: Core, task: Task): void {
	// 没有范围 = 从没开过工作区；项目被删改后这里也查不出仓库
	if (!task.scope) return;
	const repos = writableRepos(task.scope);
	for (const repo of repos.length ? repos : [repoOf(core, task)]) {
		const { tenantId, id } = task;
		void core.job(`release\0${tenantId}\0${id}\0${repo}`, async () => {
			// 运行还没停稳就删工作区，会和它抢
			const driver = core.drivers.get(driverKey(tenantId, id));
			await driver?.done;
			const { db } = core.settings;
			if (core.stopped || db.get("SELECT 1 AS ok FROM tna_orch_delivery WHERE tenant_id=? AND task_id=? AND repo=? AND status NOT IN ('done','abandoned')", tenantId, id, repo)) return;
			for (let epoch = core.state(tenantId, id).sessionEpoch ?? 0; epoch >= 0; epoch--) {
				const session = sessionRefOf(tenantId, id, repo, epoch);
				if (core.stopped) return;
				if (db.get("SELECT 1 AS ok FROM tna_orch_released WHERE tenant_id=? AND session=?", tenantId, session)) continue;
				await core.settings.executor.release(session);
				if (!core.stopped) db.run("INSERT OR IGNORE INTO tna_orch_released (tenant_id, session) VALUES (?,?)", tenantId, session);
			}
		});
	}
}

export interface DeliveryRow extends Record<string, unknown> { tenant_id: string; task_id: string; repo: string; submission: number; tree: string; status: string }
export const DELIVERY_COLUMNS = "tenant_id, task_id, repo, submission, tree, status";
export const deliveryJob = (tenantId: string, taskId: string, repo: string): string => `deliver\0${tenantId}\0${taskId}\0${repo}`;
export const startDelivery = (core: Core, row: DeliveryRow): Promise<void> => core.job(deliveryJob(row.tenant_id, row.task_id, row.repo), () => deliver(core, row));

/** 启动待交付与退避到点的项。冲突（远端内容不同）不自动重试 */
export function startDeliveries(core: Core): void {
	if (!core.started || core.stopped) return;
	const rows = core.settings.db.all<DeliveryRow>(
		`SELECT ${DELIVERY_COLUMNS} FROM tna_orch_delivery WHERE status='pending' OR (status IN ('failed','manual') AND next_at<=?)`, core.now());
	for (const row of rows) {
		if (core.tenant(row.tenant_id)) void startDelivery(core, row);
	}
}

async function deliver(core: Core, row: DeliveryRow): Promise<void> {
	const { tenant_id: tenantId, task_id: taskId, repo, submission } = row;
	const ctx = core.sys(tenantId);
	const task = core.store.get(ctx, taskId);
	const base = baseFor(core, task);
	const before = base && core.settings.db.get<{ status: string }>("SELECT status FROM tna_orch_delivery WHERE tenant_id=? AND task_id=? AND repo=? ORDER BY submission DESC", tenantId, base.task.id, repo)?.status;
	// 前一个还在路上：它到了会再来叫。放弃了的要告诉人，不然会一直等下去
	if (before !== undefined && before !== "done" && before !== "abandoned") return;
	const onto = before === "done" ? base!.task.delivery.findLast((d) => d.repo === repo)?.commit : undefined;
	const input: DeliverInput = {
		tenantId, taskId, repo, sessionRef: core.sessionOf(tenantId, taskId, repo),
		message: `tna: ${task.title}\n\nTNA-Task: ${taskId}`,
		// 取自任务状态而非时钟：重试得到同一个提交
		date: task.enteredAt.accepted!,
		expectedTree: row.tree,
		...(onto ? { onto } : {}),
	};
	const where = [tenantId, taskId, repo, submission] as const;
	const match = "WHERE tenant_id=? AND task_id=? AND repo=? AND submission=?";
	const mark = (status: string, detail: string | null, notBefore = 0) => core.tx(() => {
		const { attempts } = core.settings.db.get<{ attempts: number }>(`SELECT attempts FROM tna_orch_delivery ${match}`, ...where)!;
		const wait = DELIVERY_BACKOFF_MIN[Math.min(attempts, DELIVERY_BACKOFF_MIN.length - 1)]! * 60_000;
		const escalate = status === "conflict" || (status !== "done" && attempts >= 1) ? 1 : 0;
		core.settings.db.run(`UPDATE tna_orch_delivery SET status=?, detail=?, attempts=?, next_at=?, escalated=MAX(escalated, ?) ${match}`, status, detail, attempts + 1, Math.max(core.now() + wait, notBefore), escalate, ...where);
	});
	try {
		if (before === "abandoned") throw new TnaError("conflict", `前一个子任务「${base!.task.title}」的分支没有推送，这个接着它做的也推不了。自己处理完可以放弃这次推送`);
		const commit = await core.trace.begin(task, { kind: "deliver", name: `推送 tna/${taskId}`, attrs: { repo, branch: `tna/${taskId}` } }).run(
			() => core.tasks.effects.perform(ctx, taskId,
				{ key: `deliver:${taskId}:${repo}:${submission}`, class: "branch_push", description: `推送 tna/${taskId}（${repo}）`, args: input },
				{ execute: () => core.settings.deliverer.deliver(input), reconcile: () => core.settings.deliverer.reconcile(input) }),
			(commit) => ({ attrs: { commit: String(commit) } }));
		if (core.stopped) return;
		const publish = core.publisher(tenantId, repo);
		core.tx(() => {
			if (!core.store.get(ctx, taskId).delivery.some((d) => d.repo === repo && d.commit === commit)) {
				core.append(tenantId, ctx.actor, taskId, { type: "delivery.recorded", delivery: { repo, branch: `tna/${taskId}`, commit, at: core.now() } });
			}
			if (publish) core.settings.db.run(`UPDATE tna_orch_delivery SET stage='publish' ${match}`, ...where);
			else mark("done", null);
		});
		if (publish) {
			await publish(core.store.get(ctx, taskId), commit, submission, base?.task);
			if (core.stopped) return;
			mark("done", null);
		}
		release(core, task);
		// 接着它做的那个在等
		if (task.relations.parent !== undefined) startDeliveries(core);
	} catch (err) {
		if (core.stopped) return;
		// 验收不回退；交付问题进收件箱。unavailable = 查不清推没推出去，要人看
		const code = err instanceof TnaError ? err.code : undefined;
		// 冲突项重试时账本对账仍说不清 = 远端还是对不上
		const status = code === "conflict" || (code === "unavailable" && row.status === "conflict") ? "conflict" : code === "unavailable" ? "manual" : "failed";
		mark(status, clip(errorText(err), 300), (err as { retryAt?: number }).retryAt);
	}
}
