/** 编排器门面：实现 TnaCommands，组合任务、记忆、审阅三个模块。 */
import { toEnglish } from "../../../web/tna/i18n.js";
import { TnaError } from "../db.ts";
import { isFiller, plainText } from "../task/high-risk.ts";
import type { MemoryInput } from "../memory/gate.ts";
import { isOwnSession, type MemoryService, type WriteResult } from "../memory/service.ts";
import type { AutonomyService } from "../review/autonomy.ts";
import { checkInspection, groupHomogeneous } from "../review/card.ts";
import { type FocusStore, focusState, localDay } from "../review/focus.ts";
import { buildInbox, type InboxDraft, type InboxInput, pointsAtStake } from "../review/inbox.ts";
import { minAttentionMs, type PaceMonitor } from "../review/pace.ts";
import { personalText } from "../review/themes.ts";
import { liveAt } from "../task/machine.ts";
import { renderBrief, type TaskService } from "../task/service.ts";
import type { TaskStore } from "../task/store.ts";
import type { TraceStore } from "../trace/store.ts";
import type {
	AutonomyLevel, Budget, Ctx, Criterion, ExecutorChoice, InboxItem, MemoryEntry, PolicyProposal, ReviewCard, ReviewComment, Task, TaskEvent, TaskEventBody, Unreleased,
} from "../types.ts";
import { cardFor, childrenOf, DELIVERY_COLUMNS, type DeliveryRow, deliveryJob, finishAccepted, isSampledNow, liveChildren, recordCancelled, recordChanges, recordOutcome, recordUnseenSample, release, startDeliveries, startDelivery } from "./acceptance.ts";
import type {
	AcceptInput, ConfirmInput, CorrectionContext, MemoryChange, RecallAction, WorkspaceRef, InboxResult, MessageInput, MessageResult, ProjectConfig, TnaCommands, TriggerInput,
} from "./commands.ts";
import { flagStep, setFilter } from "./triage.ts";
import { resolveBaseline } from "./baseline.ts";
import { compareMemories, conflictInbox, dropCorrections, interruptForConflict, replacedInbox } from "./conflicts.ts";
import { clip, Core, isL0Wait, L0_WAIT, driverKey, humanExecuted, isParent, writableRepos } from "./context.ts";
import { eraseMine, type ErasedMine } from "./erase-mine.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { type SessionInput, type SessionMemory, sessionMemory } from "./session-memory.ts";
import { dismissSession, reportSession, type SessionReport, sessionInbox } from "./session-notes.ts";
import { anchorText, evidenceConfig } from "./evidence.ts";
import { Learning } from "./learning.ts";
import * as messages from "./messages.ts";
import { causeLabel, dropRecall, openRecall, recallInbox, type RecallView, recallView, replacedRecall, resolveRecall } from "./recall.ts";
import { rememberInbox } from "./review-memory.ts";
import { noteCorrections, renewWorkspace, rerunAffected, restartRun } from "./rerun.ts";
import { adviceFeedback, followFeedback, handBackFeedback } from "./prompt.ts";
import { tryNow } from "./capacity.ts";
import { mayStandIn, noteOpened, sweepDigested } from "./reversibility.ts";
import { askDecision, askHeld, deliverApprovals, enforceBudget, needsPlan, repoOf, resolveSkipped, sameMessages, sweepRunTime } from "./run-loop.ts";
import { settleUnknown } from "./journal.ts";
import { listLeftovers, openLeftovers, settleLeftover } from "./leftovers.ts";
import { pump } from "./scheduler.ts";
import { seenNews, setWatcher, tellWatchers, watchNews } from "./watch.ts";
import { type TnaAppOptions, withDefaults } from "./settings.ts";
import { createChildren, narrow, planSubtasks, reopenParent } from "./subtasks.ts";
import { checkFallback, checkRivals, enterRivals, liveRivals, oneSeat } from "./rivals.ts";

const SURFACES = ["contract", "decision", "review", "other"] as const;

const settled = (task: Task): boolean => task.state === "accepted" || task.state === "cancelled";

function text(value: unknown, name: string, max = 4000): string {
	// 只有零宽字符这类看不见的，也是空的
	if (typeof value !== "string" || !value.replace(/\p{C}/gu, "").trim() || value.length > max) throw new TnaError("invalid_input", `${name}为空或过长`);
	return value.trim();
}
const millis = (value: number | undefined): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);


export class TnaApp implements TnaCommands {
	#core: Core;
	#timer: NodeJS.Timeout | undefined;
	readonly learning: Learning;

	constructor(options: TnaAppOptions) {
		this.#core = new Core(withDefaults(options));
		this.learning = new Learning(this.#core, this);
		this.#core.pump = () => pump(this.#core);
		this.#core.compare = (tenantId) => compareMemories(this.#core, tenantId);
		this.#core.conflictRaised = (tenantId, namespace) => interruptForConflict(this.#core, tenantId, namespace);
		this.#core.enforceBudget = (tenantId, taskId) => enforceBudget(this.#core, tenantId, taskId);
		this.#core.store.subscribe((e) => this.#onEvent(e));
		this.#core.autonomy.onChange = (ctx, unit, why) => this.#tighten(ctx.tenantId, unit, why);
	}

	get store(): TaskStore { return this.#core.store; }
	get tasks(): TaskService { return this.#core.tasks; }
	get memory(): MemoryService { return this.#core.memory; }
	get autonomy(): AutonomyService { return this.#core.autonomy; }
	get pace(): PaceMonitor { return this.#core.pace; }
	get focus(): FocusStore { return this.#core.focus; }
	get interruptLimit(): number { return this.#core.settings.interruptLimit; }
	get trace(): TraceStore { return this.#core.trace; }
	/** 只给同进程的集成模块（src/tna/integrations）用；接口层走上面的命令 */
	get core(): Core { return this.#core; }
	/** 运行内的记忆工具：执行端按 runId 调用 */
	get agentMemory(): AgentMemory { return this.learning.agentMemory; }

	// ───────────────────────────── 生命周期 ─────────────────────────────

	async start(): Promise<void> {
		const core = this.#core;
		if (core.started) return;
		core.started = true;
		core.stopped = false;
		this.#timer = setInterval(() => this.#sweep(), core.settings.sweepMs);
		this.#timer.unref();
		// 运行与验证由调度器接回；这里只补不经调度器的两类：待交付与没起草完的
		startDeliveries(core);
		for (const tenantId of core.tenantIds()) {
			compareMemories(core, tenantId);
			// 崩溃可能发生在进入终态与释放工作区之间
			for (const task of core.store.list(core.sys(tenantId), { states: ["accepted", "cancelled"] })) {
				try {
					listLeftovers(core, tenantId, task.id);
					release(core, task);
				} catch (err) {
					console.error(`[tna] 释放任务 ${task.id} 的工作区失败`, err);
				}
			}
			for (const task of core.store.list(core.sys(tenantId), { states: ["draft", "clarifying"], parent: null })) {
				if (task.state === "draft" || !sameMessages(core, task, core.state(tenantId, task.id).drafted ?? [])) void messages.draftTask(core, tenantId, task.id);
			}
		}
		core.kick();
	}

	async stop(): Promise<void> {
		const core = this.#core;
		core.stopped = true;
		core.started = false;
		clearInterval(this.#timer);
		const drivers = [...core.drivers.values()];
		for (const d of drivers) {
			// 只放手不中止：重启后凭同一 runId 接回
			d.dead = "stop";
			d.release();
		}
		await Promise.allSettled(drivers.map((d) => d.done));
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([Promise.allSettled(core.jobs.values()), new Promise<void>((r) => { timer = setTimeout(r, 5000); })]);
		clearTimeout(timer);
	}

	async idle(timeoutMs = 30_000): Promise<void> {
		const core = this.#core;
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			await new Promise<void>((r) => setImmediate(r));
			const busy = core.pumpQueued || core.jobs.size > 0 || [...core.drivers.values()].some((d) => !d.parked || d.dead);
			if (!busy) return;
			if (Date.now() > deadline) throw new TnaError("unavailable", "等待空闲超时");
			await new Promise<void>((r) => setTimeout(r, 2));
		}
	}

	slots(tenantId?: string): { used: number; total: number } {
		return { used: this.#core.usedSlots(tenantId), total: this.#core.settings.slots };
	}

	/** 有本机 agent 却没配过滤模型：说不清的一步只记录、不拦（triage.ts）。网关和接入的机器不走这条路 */
	stepsUnfiltered(tenantId: string): boolean {
		const { triage, agents } = this.#core.settings;
		return !triage && agents !== undefined && this.#core.agents(tenantId).some((a) => !a.remote);
	}

	#sweep(): void {
		const core = this.#core;
		if (core.stopped) return;
		try {
			sweepDigested(core, (ctx) => this.inbox(ctx), (ctx, item) => this.#tellNotice(ctx, item));
		} catch (err) {
			console.error("[tna] 摘要转收件箱检查失败", err);
		}
		try {
			core.tasks.sweepDecisions(core.now(), (task, request) => mayStandIn(core, task, request));
		} catch (err) {
			console.error("[tna] 决策超时结算失败", err);
		}
		messages.expireAsks(core);
		try {
			sweepRunTime(core);
		} catch (err) {
			console.error("[tna] 运行时长检查失败", err);
		}
		startDeliveries(core);
		for (const tenantId of core.tenantIds()) compareMemories(core, tenantId);
		this.learning.sweep();
		core.kick();
	}

	/** 事件提交之后的反应：送审批答复、丢弃作废的运行、记打断、调度 */
	#onEvent(e: TaskEvent): void {
		const core = this.#core;
		const { tenantId, taskId, body } = e;
		switch (body.type) {
			case "decision.resolved": {
				const driver = core.drivers.get(driverKey(tenantId, taskId));
				if (driver) queueMicrotask(() => {
					if (!core.stopped) deliverApprovals(core, driver);
				});
				break;
			}
			case "task.failed": case "task.taken_over":
				core.abort(tenantId, taskId);
				break;
			case "task.cancelled": {
				core.abort(tenantId, taskId);
				// 不经 cancelTask 取消的（超预算、受阻后选了停止）在这里补
				listLeftovers(core, tenantId, taskId);
				const task = core.store.find(core.sys(tenantId), taskId);
				if (!task) break;
				try {
					recordCancelled(core, task);
				} catch (err) {
					console.error(`[tna] 取消的任务 ${taskId} 没记上结果`, err);
				}
				release(core, task);
				break;
			}
			case "decision.requested": this.#interrupt(tenantId, taskId, `decision:${taskId}:${body.request.id}`); break;
			case "contract.drafted": this.#interrupt(tenantId, taskId, `contract:${taskId}`); break;
			case "review.ready": this.#interrupt(tenantId, taskId, `review:${taskId}`); break;
		}
		if (body.type === "task.failed") this.#interrupt(tenantId, taskId, `exception:${taskId}`);
		tellWatchers(core, e);
		this.learning.onEvent(e);
		core.kick();
	}

	#interrupt(tenantId: string, taskId: string, item: string): void {
		const core = this.#core;
		const task = core.store.find(core.sys(tenantId), taskId);
		// 子任务的验收并在父任务上，不单独打扰
		if (!task || (item.startsWith("review:") && task.relations.parent)) return;
		for (const person of new Set([task.ownership.delegator, ...task.ownership.reviewers])) {
			core.settings.db.run("INSERT OR IGNORE INTO tna_orch_interrupts (tenant_id, actor, day, item) VALUES (?,?,?,?)", tenantId, person, localDay(core.focus.get(tenantId, person).timeZone, core.now()), item);
		}
	}

	// ───────────────────────────── 查询 ─────────────────────────────

	projects(ctx: Ctx): ProjectConfig[] {
		return this.#core.visibleProjects(ctx);
	}
	isAdmin(ctx: Ctx): boolean {
		// 令牌没有管理员身份：管理动作必须本人在界面上做
		return ctx.actor.kind === "human" && ctx.actor.via === undefined && (this.#core.tenant(ctx.tenantId)?.admins.includes(ctx.actor.id) ?? false);
	}
	isProjectOwner(ctx: Ctx, projectId: string): boolean {
		return ctx.actor.kind === "human" && (this.#core.project(ctx.tenantId, projectId)?.owners.includes(ctx.actor.id) ?? false);
	}
	sessionMemory(ctx: Ctx, input: SessionInput): SessionMemory {
		return sessionMemory(this.#core, ctx, input);
	}
	/** 人自己开的会话收工：有要看的进收件箱，改干净了就消掉 */
	reportSession(ctx: Ctx, input: SessionReport): { id?: string } {
		const { id, item, changed } = reportSession(this.#core, ctx, input);
		if (item || changed) this.#tellNotice(ctx, item);
		return id === undefined ? {} : { id };
	}
	dismissSession(ctx: Ctx, id: string): { ok: true } {
		dismissSession(this.#core, ctx, id);
		this.#tellNotice(ctx);
		return { ok: true };
	}
	readonly #noticed = new Set<(ctx: Ctx, item?: { id: string }) => void>();
	/** 这不是任务事件，事件流和推送听不到：单独说一声。谁出错都不该让钩子那头失败 */
	#tellNotice(ctx: Ctx, item?: { id: string }): void {
		for (const fn of this.#noticed) {
			try {
				fn(ctx, item);
			} catch {
				// 提醒没发出去，收件箱里照样有
			}
		}
	}
	/** 不由任务事件引起的收件箱变化；没有 item = 少了一条 */
	onInboxNotice(fn: (ctx: Ctx, item?: { id: string }) => void): () => void {
		this.#noticed.add(fn);
		return () => void this.#noticed.delete(fn);
	}
	readableTask(ctx: Ctx, taskId: string): Task {
		return this.#core.readable(ctx, taskId);
	}

	// ───────────────────────────── 委派 ─────────────────────────────

	async postMessage(ctx: Ctx, input: MessageInput): Promise<MessageResult> {
		const before = this.#core.now();
		const result = await messages.postMessage(this.#core, ctx, input);
		this.learning.observeMessage(ctx, input, result, before);
		return result;
	}
	reassignMessage(ctx: Ctx, messageId: string, to: { taskId: string } | { newTask: true; project?: string }): Promise<MessageResult> {
		return messages.reassignMessage(this.#core, ctx, messageId, to);
	}
	async undoMessage(ctx: Ctx, messageId: string): Promise<MessageResult> {
		return messages.undoMessage(this.#core, ctx, messageId);
	}
	mergeTask(ctx: Ctx, taskId: string, into: string): Task {
		return messages.mergeTask(this.#core, ctx, taskId, into);
	}
	trigger(tenantId: string, input: TriggerInput): Promise<Task> {
		return messages.trigger(this.#core, tenantId, input);
	}

	// ───────────────────────────── 任务 ─────────────────────────────

	async redraft(ctx: Ctx, taskId: string, input: { goal?: string; background?: string }): Promise<Task> {
		const core = this.#core;
		core.once(ctx, "redraft", { taskId, input }, (plain) => {
			const task = core.actable(plain, taskId);
			if ((task.state !== "draft" && task.state !== "clarifying") || task.relations.parent) throw new TnaError("invalid_transition", "只有待确认的契约可以重新起草");
			if (input.goal === undefined && input.background === undefined) return null;
			const goal = input.goal === undefined ? task.intent.goal : text(input.goal, "目标");
			// 契约页填的背景是对待澄清问题的补充：接在原有内容后面
			const background = [task.intent.background, input.background?.trim()].filter(Boolean).join("\n");
			if (background.length > 32_000) throw new TnaError("invalid_input", "背景过长");
			core.store.append(plain, taskId, [{ type: "intent.revised", goal, ...(background ? { background } : {}) }]);
			return null;
		});
		await messages.draftTask(core, ctx.tenantId, taskId);
		return core.store.get(ctx, taskId);
	}

	/** 人请求的自主等级，压到项目上限与该单元的授权之内 */
	#cappedAutonomy(ctx: Ctx, task: Task, repos: string[], requested: AutonomyLevel): AutonomyLevel {
		if (!["L0", "L1", "L2", "L3", "L4"].includes(requested)) throw new TnaError("invalid_input", "未知的自主等级");
		const max = this.#core.project(ctx.tenantId, task.project)!.maxAutonomy;
		return messages.lowestAutonomy(requested, max, ...repos.map((repo) => this.#core.autonomy.effective(ctx, task.taskType, repo, requested)));
	}

	#criteria(task: Task, edits: NonNullable<ConfirmInput["criteria"]>): Criterion[] {
		const project = this.#core.project(task.tenantId, task.project)!;
		const drafted = new Map(task.draft!.contract.criteria.map((c) => [c.id, c]));
		const used = new Set<string>();
		return edits.map((edit, i) => {
			const source = edit.id === undefined ? undefined : drafted.get(edit.id);
			let id = source?.id ?? `u${i + 1}`;
			while (used.has(id)) id = `${id}_${i + 1}`;
			used.add(id);
			const criterion: Criterion = { id, text: text(edit.text, "判据", 500), check: edit.check, status: "pending", evidenceRefs: [] };
			let repo = edit.repo ?? source?.repo;
			// 界面用英文时原样送回来的是译文，不算人改过
			if (source && isFiller(source, task.intent.goal) && source.check === edit.check && [source.text, toEnglish(source.text)].some((was) => plainText(was) === plainText(criterion.text))) criterion.filler = true;
			if (edit.check === "machine") {
				// 命令只能来自人看过的草案或项目配置，不接受请求里直接给
				const configured = edit.checkId === undefined ? undefined
					: project.repos.filter((r) => edit.repo === undefined || r.id === edit.repo).flatMap((r) => r.checks.filter((c) => c.id === edit.checkId).map((c) => ({ command: c.command, repo: r.id })))[0];
				const command = configured?.command ?? (edit.checkId === undefined ? source?.command : undefined);
				if (!command) throw new TnaError("invalid_input", "机器判据只能沿用草案命令或引用项目配置的检查");
				criterion.command = command;
				repo = configured?.repo ?? repo;
			}
			if (repo !== undefined && project.repos.length > 1) criterion.repo = repo;
			return criterion;
		});
	}

	notHighRisk(ctx: Ctx, taskId: string, input: { expectedVersion: number; reason?: string }): Task {
		const core = this.#core;
		return core.once(ctx, "notHighRisk", { taskId, input }, (plain) => {
			const task = core.actable(plain, taskId);
			if (plain.actor.via !== undefined) throw new TnaError("forbidden", "是不是高风险只能本人在界面或命令行说");
			core.store.expect(plain, task.id, task.version, input.expectedVersion);
			if (task.state !== "clarifying") throw new TnaError("invalid_transition", "当前没有待确认的契约草案");
			const reason = input.reason?.trim();
			core.store.append(plain, taskId, [{ type: "high_risk.dismissed", ...(reason ? { reason: text(reason, "原因") } : {}) }]);
			return core.store.get(plain, taskId);
		});
	}

	confirmContract(ctx: Ctx, taskId: string, input: ConfirmInput): Task {
		const core = this.#core;
		return core.once(ctx, "confirm", { taskId, input }, (plain) => {
			const task = core.actable(plain, taskId);
			if (task.relations.parent) throw new TnaError("invalid_transition", "子任务契约从父任务继承");
			core.store.expect(plain, task.id, task.version, input.expectedVersion);
			if (task.state !== "clarifying" || !task.draft) throw new TnaError("invalid_transition", "当前没有待确认的契约草案");
			// 规模只能由人选：agent 自估有高估动机，会虚增北极星指标（PRD §13.2）
			if (task.kind === "requirement" && !input.size) throw new TnaError("invalid_input", "请先选定需求规模（S、M 或 L）");
			const { draft } = task;
			const edited = input.criteria ? this.#criteria(task, input.criteria) : draft.contract.criteria;
			// 保留哪些仓库由子任务说了算；不分解时看保留下来的判据
			const { scope, criteria } = narrow(draft.scope, edited, input.subtasks?.length ? input.subtasks : draft.subtasks, input.criteria !== undefined, new Set(draft.contract.criteria.map((c) => c.id)));
			const budget: Budget = input.budget ?? draft.contract.budget;
			const repos = writableRepos(scope);
			const autonomy = this.#cappedAutonomy(plain, task, repos.length ? repos : [repoOf(core, { ...task, scope })], input.autonomy ?? draft.contract.autonomy);
			const contract = {
				criteria, budget,
				constraints: input.constraints?.map((c) => text(c, "约束", 500)) ?? draft.contract.constraints,
				autonomy,
				...(autonomy === "L4" ? { grants: core.autonomy.l4Grants(plain, task.taskType, repos) } : {}),
				...(input.executor ? { executor: this.#executor(plain.tenantId, input.executor) } : {}),
				...(input.fallback ? { fallback: this.#executor(plain.tenantId, input.fallback) } : {}),
			};
			// 草案分解引用的判据可能被人删掉了，planSubtasks 之后按现存判据取
			const plans = planSubtasks(task.intent.goal, scope, contract, input.subtasks ?? draft.subtasks, (repo) => core.settings.executor.relays?.(repo) ?? false)
				.map((p) => (p.executor ? { ...p, executor: this.#executor(plain.tenantId, p.executor) } : p));
			const rivals = (input.rivals ?? []).map((r) => this.#executor(plain.tenantId, r));
			checkRivals(core, task, contract, rivals, plans.length > 0);
			checkFallback(core, task, contract, rivals.length > 0);
			const watched = plain.actor.via === undefined ? core.pace.credit(plain, taskId, millis(input.tookMs)) : 0;
			const confirmed = core.store.append(plain, taskId, [
				{ type: "contract.confirmed", contract, scope, subtasks: plans, ...(input.size ? { size: input.size } : {}), ...(millis(input.tookMs) ? { tookMs: millis(input.tookMs) } : {}) },
				...(watched ? [{ type: "attention.recorded" as const, actor: plain.actor.id, surface: "contract" as const, ms: watched }] : []),
			], { expectedVersion: input.expectedVersion });
			if (plans.length) createChildren(core, plain, confirmed, plans);
			if (rivals.length) {
				const names = new Map(this.agents(plain.tenantId).map((a) => [a.id, a.name]));
				enterRivals(core, plain, { ...confirmed, draft }, contract, scope, rivals.map((executor) => ({ executor, name: executor.model ? `${names.get(executor.agent)} ${executor.model}` : names.get(executor.agent)! })));
			}
			return core.store.get(plain, taskId);
		});
	}

	#cancel(ctx: Ctx, task: Task, reason: string): void {
		for (const child of childrenOf(this.#core, task)) if (!settled(child)) messages.cancelTask(this.#core, ctx, child, reason);
		messages.cancelTask(this.#core, ctx, task, reason);
		reopenParent(this.#core, ctx.actor, task);
	}

	cancel(ctx: Ctx, taskId: string, reason: string): Task {
		return this.#core.once(ctx, "cancel", { taskId, reason }, (plain) => {
			this.#cancel(plain, this.#core.actable(plain, taskId), text(reason, "取消原因"));
			return this.#core.store.get(plain, taskId);
		});
	}

	settleLeftover(ctx: Ctx, taskId: string, id: string, outcome: "undone" | "kept", note: string): Task {
		return settleLeftover(this.#core, ctx, taskId, id, outcome, note);
	}

	retry(ctx: Ctx, taskId: string, reason: string): Task {
		const core = this.#core;
		return core.once(ctx, "retry", { taskId, reason }, (plain) => {
			const before = core.actable(plain, taskId);
			// 等额度的：人刚充了值、或者知道已经恢复，现在就再试
			if (before.waitingOn?.kind === "capacity") {
				text(reason, "重试原因");
				tryNow(core, before);
				return core.store.append(plain, taskId, [core.tasks.leaveWaiting(before, `人要求现在就再试：${reason}`)]);
			}
			const task = core.store.append(plain, taskId, [{ type: "task.retried", reason: text(reason, "重试原因") }]);
			core.update(plain.tenantId, taskId, (s) => {
				s.formatRepairs = s.selfRetries = s.lost = 0;
				delete s.activeRun;
				delete s.repair;
				delete s.submission;
				delete s.heldQuestion;
				delete s.heldAsk;
				delete s.overflowed;
				delete s.freshSession;
				const renew = s.poisoned || s.sessionGone;
				s.nextReason = renew || task.runs === 0 ? "first" : "resumed";
				const notes = [s.feedback, `上一次运行失败后，人要求重试：${reason}`];
				if (renew) {
					notes.push(`${s.poisoned ? "上一次运行发给模型的内容被拒绝" : "原来的会话或工作区无法恢复"}。工作区已重置，之前的改动都丢失了，请从头做。`);
					renewWorkspace(core, plain.tenantId, taskId, s);
				}
				s.feedback = notes.filter(Boolean).join("\n");
			});
			return task;
		});
	}

	takeOver(ctx: Ctx, taskId: string): Task {
		const core = this.#core;
		return core.once(ctx, "takeOver", taskId, (plain) => {
			const task = core.actable(plain, taskId);
			if (liveChildren(core, task).length) throw new TnaError("invalid_transition", "分解过的需求请接管具体的子任务");
			if (task.state === "in_review") recordUnseenSample(core, plain, task);
			const taken = core.store.append(plain, taskId, [{ type: "task.taken_over", by: plain.actor.id }]);
			core.update(plain.tenantId, taskId, (s) => {
				delete s.activeRun;
				delete s.repair;
				delete s.held;
				delete s.heldQuestion;
				delete s.heldAsk;
				delete s.nextReason;
				// 开工前没答完的问题随接管撤下；交还回来时工作区已经不是起点了
				if (s.baseline?.red.some((r) => r.ruling === undefined)) delete s.baseline;
				s.noFallback = true;
				s.reworked = true;
			});
			reopenParent(core, plain.actor, task);
			return taken;
		});
	}

	submitManual(ctx: Ctx, taskId: string, summary: string): Task {
		const core = this.#core;
		return core.once(ctx, "submitManual", { taskId, summary }, (plain) => {
			const task = core.actable(plain, taskId);
			if (task.ownership.executor !== `human:${plain.actor.id}`) throw new TnaError("forbidden", "只有接管人可以提交");
			const note = text(summary, "提交说明");
			// 审阅要求返工后仍在本人手里：先把状态拉回执行中
			if (task.state === "changes_requested") core.store.append(plain, taskId, [{ type: "task.taken_over", by: plain.actor.id }]);
			const state = core.update(plain.tenantId, taskId, (s) => {
				const seq = ++s.seq;
				s.submission = { seq, runId: `manual-${seq}`, repo: repoOf(core, task), manual: true, unverified: [] };
			});
			return core.store.append(plain, taskId, [{
				type: "work.submitted", runId: state.submission!.runId,
				changeGroups: [{ intent: "人工提交", summary: note, files: [], artifactRefs: [] }],
				notes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] },
			}]);
		});
	}

	setWatcher(ctx: Ctx, taskId: string, who: string | undefined, on: boolean): Task {
		return setWatcher(this.#core, ctx, taskId, who, on);
	}

	handBack(ctx: Ctx, taskId: string, note: string): Task {
		const core = this.#core;
		return core.once(ctx, "handBack", { taskId, note }, (plain) => {
			const task = core.actable(plain, taskId);
			const { ownership } = task;
			if (!ownership.executor.startsWith("human:")) throw new TnaError("invalid_transition", "这个任务没有被人接管");
			const owner = core.project(plain.tenantId, task.project)!.owners.includes(plain.actor.id);
			if (ownership.executor !== `human:${plain.actor.id}` && !owner) throw new TnaError("forbidden", "只有接管人或项目负责人能交还给 agent");
			if (task.state !== "running" && task.state !== "changes_requested") throw new TnaError("invalid_transition", "已经提交了，等检查和审阅；要接着改，先要求修改再交还");
			if (!task.contractConfirmed) throw new TnaError("invalid_transition", "契约还没确认，agent 不能动手：接管之前没有确认过，请另建任务");
			if (task.contract?.autonomy === "L0") throw new TnaError("invalid_transition", "自主等级是 L0，交还之后 agent 也不会动手：先调高等级");
			const said = note.trim();
			const agent = core.agent(task).actor.id;
			const back = core.store.append(plain, taskId, [
				{ type: "ownership.changed", ownership: { ...ownership, executor: agent }, reason: said, back: true },
				{ type: "decision.recorded", decision: { id: core.newId("dec"), at: core.now(), by: plain.actor, question: "交还给 agent", choice: `由 ${ownership.executor.slice("human:".length)} 交还给 ${agent}`, rationale: said, alternatives: [] } },
			]);
			const brief = renderBrief(core.tasks.brief(plain, taskId));
			core.update(plain.tenantId, taskId, (s) => {
				delete s.submission;
				delete s.repair;
				if (task.state === "running") s.nextReason = "resumed";
				s.feedback = handBackFeedback(plain.actor.id, said, brief);
			});
			return back;
		});
	}

	handoff(ctx: Ctx, taskId: string, to: string, note: string): Task {
		const core = this.#core;
		return core.once(ctx, "handoff", { taskId, to, note }, (plain) => {
			const task = core.actable(plain, taskId);
			if (!core.isMember(plain.tenantId, task.project, to)) throw new TnaError("invalid_input", "接收人不是项目成员");
			for (const t of [task, ...liveChildren(core, task).filter((c) => !settled(c))]) {
				core.tasks.handoff(plain, t.id, to, note ?? "");
				// 审批人名单在开跑时就定了：换人必须重开
				if (core.state(plain.tenantId, t.id).activeRun) restartRun(core, plain.tenantId, t.id, "resumed");
			}
			return core.store.get(plain, taskId);
		});
	}

	agents(tenantId: string): ReturnType<TnaCommands["agents"]> {
		const { agents } = this.#core.settings;
		return this.#core.agents(tenantId).map(({ id, name, model, models, offline }) => ({ id, name, ...(model ? { model } : {}), ...(models?.length ? { models } : {}), default: id === agents!.default, ...(offline ? { offline: true } : {}) }));
	}

	#executor(tenantId: string, choice: ExecutorChoice): ExecutorChoice {
		if (!this.agents(tenantId).some((a) => a.id === choice.agent)) throw new TnaError("invalid_input", `没有配置这个 agent：${choice.agent}`);
		if (choice.model !== undefined && !/^\w[\w./:@[\]-]{0,99}$/.test(choice.model)) throw new TnaError("invalid_input", "模型名不合法");
		return { agent: choice.agent, ...(choice.model ? { model: choice.model } : {}) };
	}

	setExecutor(ctx: Ctx, taskId: string, executor: ExecutorChoice, reason: string): Task {
		const core = this.#core;
		return core.once(ctx, "setExecutor", { taskId, executor, reason }, (plain) => {
			const task = core.actable(plain, taskId);
			if (!task.contract) throw new TnaError("invalid_transition", "契约确认后才能更换 agent");
			const chosen = this.#executor(plain.tenantId, executor);
			for (const t of [task, ...liveChildren(core, task).filter((c) => !settled(c))]) {
				core.store.append(plain, t.id, [{ type: "executor.changed", executor: chosen, reason: reason ?? "" }]);
				core.update(plain.tenantId, t.id, (s) => {
					// 新 agent 没见过之前的对话：历次决定要写进提示词，也没法只补一个报告块
					s.replayHistory = true;
					delete s.repair;
				});
				if (core.state(plain.tenantId, t.id).activeRun && !humanExecuted(t)) restartRun(core, plain.tenantId, t.id, "resumed");
				// 等的是原来那个的额度；验证途中等的是验证模型的，和换谁执行无关
				else if (t.waitingOn?.kind === "capacity" && !t.resumeTo) core.store.append(plain, t.id, [core.tasks.leaveWaiting(t, "换了 agent，不用等了")]);
			}
			return core.store.get(plain, taskId);
		});
	}

	/** 落下新的自主等级，并停掉这个等级下不该继续的运行 */
	#relevel(ctx: Ctx, task: Task, level: AutonomyLevel, reason: string): void {
		const core = this.#core;
		const { tenantId, id } = task;
		const parent = task.relations.parent;
		if (parent !== undefined) level = messages.lowestAutonomy(level, core.store.get(ctx, parent).contract!.autonomy);
		const next = core.store.append(ctx, id, [{ type: "autonomy.changed", level, reason }]);
		const purpose = core.state(tenantId, id).activeRun?.purpose;
		if (level === "L0" && (next.state === "running" || next.state === "waiting") && !humanExecuted(next) && !isParent(next)) {
			// 停掉在跑的运行；没有运行可停的等待由调度器在答复后接手
			if (purpose && purpose !== "advise") restartRun(core, tenantId, id, "resumed");
			if (purpose !== "advise" && core.store.get(ctx, id).state === "running") core.store.append(ctx, id, [{ type: "waiting.entered", on: { kind: "human", reason: L0_WAIT } }]);
		} else if (purpose === "work" && (needsPlan(core, next) || (level === "L1" && task.contract!.autonomy > "L1"))) {
			// 计划没批过却在改代码，或降到逐步审批而这次运行没开审批：停掉重开
			restartRun(core, tenantId, id, "resumed");
			core.update(tenantId, id, (s) => { delete s.repair; });
		} else if (level !== "L0" && purpose === "advise") {
			restartRun(core, tenantId, id, "resumed");
			core.update(tenantId, id, (s) => { delete s.repair; });
		} else if (level !== "L0" && next.state === "waiting" && isL0Wait(next)) {
			if (next.advice) core.update(tenantId, id, (s) => {
				s.nextReason = "resumed";
				s.feedback = adviceFeedback(next.advice!.text);
			});
			core.store.append(ctx, id, [{ type: "waiting.left", to: "running", reason: "自主等级已调高" }]);
		}
	}

	/** 授权收紧立即作用到这个单元里所有未结束的任务；只降不抬 */
	#tighten(tenantId: string, unit: { taskType: string; repo: string }, why: string): void {
		const core = this.#core;
		const ctx = core.sys(tenantId);
		for (const listed of core.store.list(ctx, { states: ["ready", "running", "waiting", "verifying", "in_review", "changes_requested", "failed"] })) {
			if (listed.taskType !== unit.taskType) continue;
			const task = core.store.get(ctx, listed.id);
			const current = task.contract?.autonomy;
			if (current === undefined) continue;
			const repos = writableRepos(task.scope);
			if (repos.length === 0 && core.project(tenantId, task.project)) repos.push(repoOf(core, task));
			if (unit.repo !== "*" && !repos.includes(unit.repo)) continue;
			const level = messages.lowestAutonomy(current, ...repos.map((repo) => core.autonomy.effective(ctx, task.taskType, repo, current)));
			if (level === current) continue;
			this.#relevel(ctx, task, level, `授权收紧：${why}`);
			// 别的仓库的子任务也不能高过收紧后的父任务
			for (const child of liveChildren(core, task)) {
				const own = core.store.get(ctx, child.id);
				if (!settled(own) && own.contract!.autonomy > level) this.#relevel(ctx, own, level, `授权收紧：${why}`);
			}
		}
	}

	setAutonomy(ctx: Ctx, taskId: string, level: AutonomyLevel, reason: string): Task {
		const core = this.#core;
		return core.once(ctx, "setAutonomy", { taskId, level, reason }, (plain) => {
			const task = core.actable(plain, taskId);
			if (!task.contract) throw new TnaError("invalid_transition", "契约确认后才能调整自主等级");
			for (const t of [task, ...liveChildren(core, task).filter((c) => !settled(c))]) {
				this.#relevel(plain, t, this.#cappedAutonomy(plain, t, writableRepos(t.scope), level), reason ?? "");
			}
			return core.store.get(plain, taskId);
		});
	}

	reportDefect(ctx: Ctx, taskId: string, description: string): Task {
		const core = this.#core;
		return core.once(ctx, "reportDefect", { taskId, description }, (plain) => {
			const task = core.actable(plain, taskId);
			if (task.state !== "accepted") throw new TnaError("invalid_transition", "只有已验收的任务记逃逸缺陷");
			core.store.append(plain, taskId, [{ type: "defect.escaped", description: text(description, "缺陷描述"), reportedBy: plain.actor.id }]);
			recordOutcome(core, plain, task, "escaped");
			openRecall(core, plain, { kind: "defect", taskId }, true);
			return core.store.get(plain, taskId);
		});
	}

	spotCheck(ctx: Ctx, taskId: string, pass: boolean, note?: string): Task {
		const core = this.#core;
		return core.once(ctx, "spotCheck", { taskId, pass, note }, (plain) => {
			const task = core.actable(plain, taskId);
			const sampled = task.state === "in_review" && isSampledNow(core, task);
			if (!sampled && task.acceptedBy?.actor.kind !== "policy") throw new TnaError("invalid_transition", "这个任务不需要抽检");
			const looked = core.pace.viewedMs(plain.tenantId, taskId, task.submissions, plain.actor.id) ?? -1;
			if (pass && (plain.actor.via !== undefined || looked < minAttentionMs(task.risk!.level))) throw new TnaError("forbidden", "先打开这次提交看够时间，才能记抽检通过");
			if (note) this.#comment(plain, taskId, note);
			recordOutcome(core, plain, task, pass ? "spot_check_pass" : "spot_check_fail");
			return core.store.get(plain, taskId);
		});
	}

	// ───────────────────────────── 收件箱与决策 ─────────────────────────────

	inbox(ctx: Ctx): InboxResult {
		const core = this.#core;
		const { db } = core.settings;
		const prefs = core.focus.get(ctx.tenantId, ctx.actor.id);
		const focus = focusState(prefs, core.now());
		const interruptLimit = core.focus.limitOf(ctx.tenantId, ctx.actor.id, core.settings.interruptLimit);
		const projects = new Set(core.visibleProjects(ctx).map((p) => p.id));
		if (projects.size === 0) return { items: [], digest: [], groups: [], interruptsToday: 0, interruptLimit };
		const actor = ctx.actor.id;
		const now = core.now();
		const tasks = core.store.list(ctx, { states: ["draft", "clarifying", "ready", "running", "waiting", "verifying", "in_review", "changes_requested", "failed"] })
			.filter((t) => projects.has(t.project));
		const mine = (t: Task) => t.ownership.delegator === actor || t.ownership.reviewers.includes(actor);

		const extras: InboxDraft[] = [];
		const extra = (task: Task, category: InboxItem["category"], id: string, ask: string, since: number, delivery?: InboxItem["delivery"]) => extras.push({
			...(delivery ? { delivery } : {}),
			id, category, taskId: task.id, title: task.title, project: task.project, blocking: 0, ask, since,
			digestible: category !== "exception", ...(task.risk ? { risk: task.risk.level } : {}),
		});
		const notices: InboxInput["notices"] = [];
		for (const t of tasks) {
			if (t.state === "in_review" && isSampledNow(core, t)) notices.push({ id: `spot:${t.id}`, taskId: t.id, kind: "spot_check", ask: "抽中复核：请仔细审阅", since: t.enteredAt.in_review ?? t.updatedAt });
			if ((t.state === "ready" || t.state === "changes_requested") && t.contract?.autonomy === "L0" && !isParent(t) && mine(t)) extra(t, "exception", `exception:${t.id}`, L0_WAIT, t.updatedAt);
		}
		for (const { task, ask, at } of watchNews(core, ctx)) {
			// 不要他做什么：不带任务的风险，否则 R3 的任务一动就越过每日上限打断他
			if (projects.has(task.project) && !mine(task)) extra({ ...task, risk: undefined }, "notice", `watch:${task.id}`, ask, at);
		}
		for (const { task_id, at } of openLeftovers(core, ctx.tenantId)) {
			const t = core.store.find(ctx, task_id);
			if (!t || !projects.has(t.project) || !mine(t)) continue;
			const left = t.leftovers!.filter((l) => !l.outcome);
			extra(t, "exception", `leftover:${t.id}`, `任务取消了，但之前已经做了 ${left.length} 件碰到外面的事，没有自动撤销，逐条看怎么处理：${clip(left.map((l) => l.what).join("；"), 300)}`, at);
		}
		for (const row of db.all<{ task_id: string; repo: string; status: NonNullable<InboxItem["delivery"]>["status"]; detail: string | null; attempts: number; at: number; stage: string | null }>(
			"SELECT task_id, repo, status, detail, attempts, at, stage FROM tna_orch_delivery WHERE tenant_id=? AND escalated=1 AND status IN ('conflict','failed','manual')", ctx.tenantId)) {
			const t = core.store.find(ctx, row.task_id);
			if (!t || !projects.has(t.project) || !mine(t)) continue;
			const ask = row.stage ? `代码已经在本机仓库的 tna/${t.id}，但还没送到 GitHub（已尝试 ${row.attempts} 次）：${row.detail ?? ""}`
				: row.status === "conflict" ? `交付分支 tna/${t.id} 与远端内容冲突，不会自动重试；处理远端后点重试，或放弃：${row.detail ?? ""}`
				: row.status === "manual" ? `无法确认分支 tna/${t.id} 是否已推送：系统不会重复推送，会继续核对，也请到远端看一下`
				: `分支 tna/${t.id} 还没推上去（已尝试 ${row.attempts} 次，稍后自动重试；任务仍是已验收）：${row.detail ?? ""}`;
			extra(t, "exception", `delivery:${t.id}:${row.repo}`, ask, row.at, { repo: row.repo, status: row.status });
		}
		for (const p of core.autonomy.listProposals(ctx, "open")) {
			const project = core.projectOfRepo(ctx.tenantId, p.repo);
			const t = core.store.find(ctx, p.evidenceTaskIds.at(-1) ?? "");
			if (t && project && project.owners.includes(actor)) extra(t, "notice", `proposal:${p.id}`, p.summary, p.createdAt);
		}
		for (const p of this.learning.inboxProposals(ctx)) extra(p.task, "notice", p.id, p.ask, p.since);
		const byId = new Map(tasks.map((t) => [t.id, t]));
		const seated = oneSeat(tasks);
		const quick = (items: InboxItem[]) => items.map((i) => this.learning.quickConfirm(i, byId.get(i.taskId)));

		extras.push(...messages.pendingAsks(core, ctx));
		extras.push(...recallInbox(core, ctx));
		extras.push(...sessionInbox(core, ctx));
		const plants = this.learning.calibration.inboxItems(ctx);
		const planted = new Set(plants.map((p) => p.id));
		extras.push(...plants);
		extras.push(...(core.inboxExtras?.(ctx, (t) => projects.has(t.project) && mine(t)) ?? []));

		const day = localDay(prefs.timeZone, now);
		const today = db.all<{ item: string }>("SELECT item FROM tna_orch_interrupts WHERE tenant_id=? AND actor=? AND day=?", ctx.tenantId, actor, day).map((r) => r.item);
		// 收件箱要算两遍（第二遍扣掉今天已用的打断额度），下游链只查一次
		const chains = new Map<string, Task[]>();
		const chain = (id: string): Task[] => chains.get(id) ?? chains.set(id, core.tasks.blockingChain(ctx, id)).get(id)!;
		const visible = (id: string): Task[] => chain(id).filter((t) => projects.has(t.project));
		// 看不见的项目里有谁在等、多大，不能从点数和排序里透出来
		const find = (id: string): Task | undefined => {
			const t = byId.get(id) ?? core.store.find(ctx, id);
			return t && projects.has(t.project) ? t : undefined;
		};
		const points = (id: string): number => {
			const task = find(id);
			return task ? pointsAtStake([task, ...visible(id)], find) : 0;
		};
		// 已经结束的任务不挡着谁了；埋点不是任务，查不到
		const blocking = (id: string): number => {
			const task = find(id);
			return task && !settled(task) ? visible(id).length : 0;
		};
		const input: InboxInput = { tasks: seated, extras, free: (i) => planted.has(i.id), blocking, waited: (id) => chain(id).length > 0, points, actor, interruptLimit, interruptsToday: 0, notices, hold: (i) => focus.hold(i) };
		const all = buildInbox(input);
		const open = new Set([...all.items, ...all.digest].map((i) => i.id));
		// 已处理掉的那些打断也占今天的额度
		const conflicts = conflictInbox(core, ctx);
		for (const c of conflicts) open.add(c.id);
		const gone = today.filter((id) => !open.has(id)).length;
		const { items, digest } = buildInbox({ ...input, interruptsToday: gone });
		// 矛盾排在任务后面占额度：用完就进摘要
		let room = interruptLimit - gone - items.length;
		for (const c of conflicts) (!focus.hold(c) && room-- > 0 ? items : digest).push(c);
		digest.push(...replacedInbox(core, ctx), ...rememberInbox(core, ctx));
		return {
			items: quick(items),
			digest: quick(digest),
			// 抽检是自动验收的刹车，抽中的必须逐个看
			groups: groupHomogeneous(tasks.filter((t) => mine(t) && !isSampledNow(core, t) && !t.relations.rivals?.length)),
			interruptsToday: today.length,
			interruptLimit,
			...(focus.quietUntil === undefined ? {} : { quietUntil: focus.quietUntil }),
			...(focus.nextDigestAt === undefined ? {} : { nextDigestAt: focus.nextDigestAt }),
		};
	}

	resolveDecision(ctx: Ctx, taskId: string, requestId: string, option: number, note?: string): Task {
		const core = this.#core;
		const routed = messages.answerAsk(core, ctx, requestId, option);
		if (routed) return routed;
		return core.once(ctx, "resolveDecision", { taskId, requestId, option, note }, (plain) => {
			const task = core.actable(plain, taskId);
			const request = task.decisionRequests.find((r) => r.id === requestId);
			if (!request) throw new TnaError("not_found", "没有这个决策请求");
			if (request.kind === "step_approval") {
				// 执行端只认开跑时指定的审批人，别人的答复会无声地丢掉
				if (!core.state(plain.tenantId, taskId).activeRun?.approvers.includes(plain.actor.id)) throw new TnaError("forbidden", "只有本次运行的委派人或审阅人能批复这一步");
			}
			core.tasks.resolveDecision(plain, taskId, requestId, option, note);
			if (requestId.startsWith("blocked") && option === request.options.length - 1) core.store.append(plain, taskId, [{ type: "task.cancelled", reason: "agent 受阻后选择停止" }]);
			if (requestId.startsWith("unsettled")) {
				if (option === 2) core.store.append(plain, taskId, [{ type: "task.cancelled", reason: "无法确认中断时的操作是否生效，选择停止" }]);
				else settleUnknown(core, plain.tenantId, taskId, option === 0);
			}
			if (requestId.startsWith("baseline")) resolveBaseline(core, plain, task, requestId, option);
			if (requestId.startsWith("skipped")) resolveSkipped(core, plain.tenantId, taskId, option);
			const { heldQuestion, heldAsk, nextReason } = core.state(plain.tenantId, taskId);
			if (request.kind === "budget" && option === 0 && (heldQuestion || heldAsk)) {
				const resumed = core.store.get(plain, taskId);
				// 扣着的这段时间上下文变过就不问旧问题了，重跑会再提
				const still = nextReason === undefined && resumed.state === "running";
				core.update(plain.tenantId, taskId, (s) => {
					delete s.heldQuestion;
					delete s.heldAsk;
					if (!still) delete s.held;
				});
				// 降到只读建议了：那件事不再由 agent 做，它当时想问的也不用答
				// 「中断时的操作做没做」「有步骤没执行」不算：外面可能已经变了，必须有人答
				const advising = resumed.contract?.autonomy === "L0";
				const moot = advising && (heldAsk?.prefix === "plan" || heldAsk?.prefix === "blocked");
				if (still && heldQuestion && !advising) askDecision(core, resumed, heldQuestion.run, heldQuestion.decision);
				else if (still && heldAsk && !moot) askHeld(core, resumed, heldAsk);
			}
			const after = core.store.get(plain, taskId);
			if (after.state === "cancelled") {
				core.update(plain.tenantId, taskId, (s) => { delete s.activeRun; });
				reopenParent(core, plain.actor, after);
			} else if (request.kind === "plan_approval" && option === 1) {
				core.update(plain.tenantId, taskId, (s) => {
					s.nextReason = "changes";
					s.feedback = `计划被退回：${note ?? "请换一个做法"}`;
				});
			}
			return after;
		});
	}

	followReply(ctx: Ctx, taskId: string, requestId: string): Task {
		const core = this.#core;
		return core.once(ctx, "followReply", { taskId, requestId }, (plain) => {
			const request = core.actable(plain, taskId).decisionRequests.find((r) => r.id === requestId);
			// 受阻、有步骤没做成这几类要按选项收尾，留言说不清是哪一项
			if (request && !requestId.startsWith("decision")) throw new TnaError("invalid_transition", "这个问题要点一个选项");
			const task = core.tasks.followReply(plain, taskId, requestId);
			core.update(plain.tenantId, taskId, (s) => {
				s.nextReason = "changes";
				s.feedback = followFeedback(request!.question);
			});
			return task;
		});
	}

	// ───────────────────────────── 审阅 ─────────────────────────────

	observed(ctx: Ctx, taskId: string): void {
		if (ctx.actor.kind !== "human" || ctx.actor.via !== undefined) return;
		this.#core.pace.opened(ctx, taskId);
		const task = this.#core.store.find(ctx, taskId);
		if (task?.state === "in_review" || task?.state === "accepted") this.#core.pace.viewed(ctx, taskId, task.submissions);
		noteOpened(this.#core, ctx, taskId);
		seenNews(this.#core, ctx, taskId);
	}

	card(ctx: Ctx, taskId: string, watching = true): { card: ReviewCard; version: number } {
		const task = this.#core.readable(ctx, taskId);
		if (watching) this.observed(ctx, taskId);
		return { card: cardFor(this.#core, ctx, task), version: task.version };
	}

	/** 这个人在这份提交上一共看了多久：离开页面时先报过的也算，不只看点接受那一下 */
	#watched(ctx: Ctx, task: Task): number {
		const since = task.stateSince ?? task.enteredAt.in_review ?? 0;
		return this.#core.store.events(ctx, task.id).reduce((ms, { body, at }) => (body.type === "attention.recorded" && body.surface === "review" && body.actor === ctx.actor.id && at >= since ? ms + body.ms : ms), 0);
	}

	/** 返回认下的时长；0 = 没有记录 */
	#seen(ctx: Ctx, task: Task, card: ReviewCard, action: "accept" | "request_changes" | "reject", reported: number): number {
		// 令牌背后的 agent 不花人的注意力，也不算这个人的审阅节奏
		if (ctx.actor.via !== undefined) return 0;
		const ms = this.#core.pace.credit(ctx, task.id, reported);
		if (ms) this.#core.store.append(ctx, task.id, [{ type: "attention.recorded", actor: ctx.actor.id, surface: "review", ms }]);
		this.#core.pace.record(ctx, { taskId: task.id, taskType: task.taskType, risk: card.risk, action, attentionMs: this.#watched(ctx, task) });
		return ms;
	}

	accept(ctx: Ctx, taskId: string, input: AcceptInput): { task: Task; confirmed: number; required: number } {
		const core = this.#core;
		return core.once(ctx, "accept", { taskId, input }, (plain) => {
			const task = core.actable(plain, taskId);
			if (task.relations.parent) throw new TnaError("invalid_transition", "子任务随父任务一起验收，请在父任务上接受");
			core.store.expect(plain, task.id, task.version, input.expectedVersion);
			if (task.state !== "in_review") throw new TnaError("invalid_transition", "任务不在待审阅状态");
			const card = cardFor(core, plain, task);
			checkInspection(card, input.inspected ?? []);
			const sampled = isSampledNow(core, task);
			const { required } = card.confirmations;
			const parent = isParent(task);
			const unviewed = this.#seen(plain, task, card, "accept", millis(input.attentionMs)) === 0 && plain.actor.via === undefined;
			if (required === 2 && !task.reviewConfirmations?.length) {
				const confirmed = parent ? core.tasks.confirmWithChildren(plain, taskId) : core.store.append(plain, taskId, [{ type: "review.confirmed", by: plain.actor.id }]);
				return { task: confirmed, confirmed: 1, required };
			}
			const quality = {
				counted: plain.actor.via === undefined && this.#watched(plain, task) >= minAttentionMs(card.risk),
				hold: core.pace.assess(plain, plain.actor.id, task.taskType).warning !== undefined,
			};
			if (parent) core.tasks.acceptWithChildren(plain, taskId, { unviewed });
			else core.store.append(plain, taskId, [{ type: "task.accepted", confirmations: [], ...(unviewed ? { unviewed } : {}) }]);
			finishAccepted(core, plain, taskId, core.state(plain.tenantId, taskId).reworked || liveChildren(core, task).some((c) => core.state(plain.tenantId, c.id).reworked) ? "accepted_after_changes" : "accepted_as_is", quality);
			// 看得不够的不算抽检通过：抽中就是要有人真的看过
			if (sampled) recordOutcome(core, plain, task, quality.counted ? "spot_check_pass" : "spot_check_none");
			for (const rival of liveRivals(core, task)) this.#cancel(plain, rival, "已接受另一个 agent 做的那份");
			return { task: core.store.get(plain, taskId), confirmed: required, required };
		});
	}

	/** 任务工作区在执行端的编号，以及送审的是哪一份内容；接管与活预览用 */
	workspace(ctx: Ctx, taskId: string): WorkspaceRef {
		const core = this.#core;
		const task = core.actable(ctx, taskId);
		if (isParent(task)) throw new TnaError("invalid_transition", "分解过的需求没有自己的工作区，请打开具体的子任务");
		const repo = repoOf(core, task);
		const diff = task.artifacts.findLast((a) => a.kind === "diff" && a.runId === task.submissionRunId);
		return {
			repo, sessionRef: core.sessionOf(ctx.tenantId, taskId, repo), config: evidenceConfig(core, ctx.tenantId, repo) ?? {},
			...(task.state === "in_review" && diff?.meta ? { submitted: { baseCommit: String(diff.meta.baseCommit), tree: String(diff.meta.tree) } } : {}),
		};
	}

	/** 父任务的返工落到哪些子任务：评论锚定到了某个子任务的产物就只退那几个，否则全部 */
	#reworkTargets(task: Task, commentIds: string[]): Task[] {
		const children = liveChildren(this.#core, task).filter((c) => c.state === "in_review");
		const anchored = new Set(task.comments.filter((c) => commentIds.includes(c.id) && c.anchor).map((c) => c.anchor!.artifactId));
		const hit = children.filter((c) => c.artifacts.some((a) => anchored.has(a.id)) || c.evidence.some((e) => anchored.has(e.id)) || c.comments.some((x) => commentIds.includes(x.id)));
		return hit.length ? hit : children;
	}

	requestChanges(ctx: Ctx, taskId: string, input: { expectedVersion: number; summary: string; commentIds?: string[]; cause?: ReviewComment["cause"]; theme?: string; attentionMs?: number }): Task {
		const core = this.#core;
		return core.once(ctx, "requestChanges", { taskId, input }, (plain) => {
			const task = core.actable(plain, taskId);
			core.store.expect(plain, task.id, task.version, input.expectedVersion);
			if (task.state !== "in_review") throw new TnaError("invalid_transition", "任务不在待审阅状态");
			const summary = text(input.summary, "修改说明");
			const commentIds = input.commentIds ?? [];
			const card = cardFor(core, plain, task);
			const sampled = isSampledNow(core, task);
			const parent = isParent(task);
			const withdrawn = new Set([task, ...liveChildren(core, task)].flatMap((t) => t.comments).filter((c) => c.status === "withdrawn").map((c) => c.id));
			const targets = parent ? this.#reworkTargets(task, commentIds.filter((id) => !withdrawn.has(id))) : [task];
			this.#seen(plain, task, card, "request_changes", millis(input.attentionMs));
			const all = [task, ...(parent ? liveChildren(core, task) : [])];
			const picked = all.flatMap((t) => t.comments.filter((c) => commentIds.includes(c.id)));
			if (commentIds.some((id) => !all.some((t) => t.comments.some((c) => c.id === id)))) throw new TnaError("invalid_input", "引用了不存在的评论");
			const standing = picked.filter((c) => c.status !== "withdrawn");
			const own = (t: Task) => standing.filter((c) => t.comments.some((x) => x.id === c.id)).map((c) => c.id);
			const changes = (ids: string[]): TaskEventBody => ({ type: "changes.requested", summary, commentIds: ids, ...(input.cause ? { cause: input.cause } : {}) });
			core.store.append(plain, taskId, [changes(own(task))]);
			for (const target of targets) {
				if (parent) core.store.append(plain, target.id, [changes(own(target))]);
				core.update(plain.tenantId, target.id, (s) => {
					s.nextReason = "changes";
					// 评论原文进了返工意见，撤销归属时要当作已经用过
					s.consumed = [...new Set([...s.consumed ?? [], ...own(target)])];
					// 记在父任务上的评论，子任务自己的评论里没有，位置得在这里带上
					s.feedback = [summary, ...standing.map((c) => (own(target).includes(c.id) ? c.text : c.text + anchorText(c.anchor)))].join("\n");
					if (input.commentIds) s.ignoredComments = target.comments.filter((c) => c.status === "open" && !commentIds.includes(c.id)).map((c) => c.id);
					s.reworked = true;
					s.selfRetries = s.formatRepairs = 0;
					delete s.hardened;
				});
				if (plain.actor.via === undefined) {
					const auto = [target, task].flatMap((t) => t.verifier?.findings.map((f) => f.text) ?? []);
					const notes = standing.filter((c) => own(target).includes(c.id) || own(task).includes(c.id));
					recordChanges(core, plain, target, [summary, ...notes.map((c) => c.text)].map((s) => personalText(s, auto)), input.theme);
				}
			}
			core.update(plain.tenantId, taskId, (s) => { s.reworked = true; });
			if (!parent) reopenParent(core, plain.actor, task);
			if (sampled) recordOutcome(core, plain, task, "spot_check_fail");
			return core.store.get(plain, taskId);
		});
	}

	reject(ctx: Ctx, taskId: string, input: { expectedVersion: number; reason: string; attentionMs?: number }): Task {
		const core = this.#core;
		return core.once(ctx, "reject", { taskId, input }, (plain) => {
			const task = core.actable(plain, taskId);
			core.store.expect(plain, task.id, task.version, input.expectedVersion);
			const reason = text(input.reason, "拒绝原因");
			if (settled(task)) throw new TnaError("invalid_transition", "任务已经结束");
			if (task.state === "in_review") {
				this.#seen(plain, task, cardFor(core, plain, task), "reject", millis(input.attentionMs));
				recordOutcome(core, plain, task, "rejected");
				if (isSampledNow(core, task)) recordOutcome(core, plain, task, "spot_check_fail");
			}
			this.#cancel(plain, task, `rejected: ${reason}`);
			return core.store.get(plain, taskId);
		});
	}

	dismissFinding(ctx: Ctx, taskId: string, input: { expectedVersion: number; evidenceId: string; reason: string }): Task {
		const core = this.#core;
		return core.once(ctx, "dismissFinding", { taskId, input }, (plain) => {
			const task = core.actable(plain, taskId);
			if (plain.actor.via !== undefined) throw new TnaError("forbidden", "驳回验证意见只能本人在界面或命令行做");
			core.store.expect(plain, task.id, task.version, input.expectedVersion);
			const holder = [task, ...liveChildren(core, task)].find((t) => t.evidence.some((e) => e.id === input.evidenceId));
			if (!holder || holder.state !== "in_review") throw new TnaError("invalid_transition", "没有这条可以驳回的验证意见");
			core.store.append(plain, holder.id, [{ type: "finding.dismissed", evidenceId: input.evidenceId, reason: text(input.reason, "误报原因") }]);
			return core.store.get(plain, taskId);
		});
	}

	flagStep(ctx: Ctx, taskId: string, stepId: string): Task {
		const core = this.#core;
		return core.once(ctx, "flagStep", { taskId, stepId }, (plain) => {
			const task = core.actable(plain, taskId);
			if (plain.actor.via !== undefined) throw new TnaError("forbidden", "这件事只能本人在界面或命令行做");
			flagStep(core, plain, task, stepId);
			return task;
		});
	}

	setStepFilter(ctx: Ctx, projectId: string, on: boolean): { on: boolean } {
		const core = this.#core;
		return core.once(ctx, "setStepFilter", { projectId, on }, (plain) => {
			const project = core.project(plain.tenantId, projectId);
			if (!project || !core.isMember(plain.tenantId, projectId, plain.actor.id)) throw new TnaError("not_found", "没有这个项目");
			if (plain.actor.via !== undefined || !project.owners.includes(plain.actor.id)) throw new TnaError("forbidden", "只有项目负责人本人能开关过滤 agent");
			return setFilter(core, plain, projectId, on);
		});
	}

	#comment(ctx: Ctx, taskId: string, body: string, anchor?: ReviewComment["anchor"], cause?: ReviewComment["cause"]): { task: Task; commentId: string } {
		const core = this.#core;
		const commentId = core.newId("cmt");
		const task = core.store.append(ctx, taskId, [{
			type: "comment.added",
			comment: { id: commentId, at: core.now(), by: ctx.actor.via ?? ctx.actor.id, text: text(body, "评论"), status: "open", ...(anchor ? { anchor } : {}), ...(cause ? { cause } : {}) },
		}]);
		return { task, commentId };
	}

	comment(ctx: Ctx, taskId: string, input: { text: string; anchor?: ReviewComment["anchor"]; cause?: ReviewComment["cause"] }): { task: Task; commentId: string } {
		return this.#core.once(ctx, "comment", { taskId, input }, (plain) => {
			this.#core.readable(plain, taskId);
			return this.#comment(plain, taskId, input.text, input.anchor, input.cause);
		});
	}

	/** taskId 可以是父任务：审阅卡上的评论包含子任务的 */
	withdrawComment(ctx: Ctx, taskId: string, commentId: string): Task {
		const core = this.#core;
		return core.once(ctx, "withdrawComment", { taskId, commentId }, (plain) => {
			const task = core.readable(plain, taskId);
			const holder = [task, ...childrenOf(core, task)].find((t) => t.comments.some((c) => c.id === commentId));
			if (!holder) throw new TnaError("not_found", "评论不存在");
			const author = holder.comments.find((c) => c.id === commentId)!.by;
			if (author !== plain.actor.id && !core.mayAct(plain, holder)) throw new TnaError("forbidden", "只有评论作者或能操作任务的人可以撤回");
			core.store.append(plain, holder.id, [{ type: "comment.withdrawn", commentId }]);
			return core.store.get(plain, taskId);
		});
	}

	// ───────────────────────────── 交付 ─────────────────────────────

	/** 需要人处理的交付项 */
	#stuckDeliveries(ctx: Ctx, taskId: string, repo?: string): DeliveryRow[] {
		const task = this.#core.actable(ctx, taskId);
		const rows = this.#core.settings.db.all<DeliveryRow>(
			`SELECT ${DELIVERY_COLUMNS} FROM tna_orch_delivery WHERE tenant_id=? AND task_id=? AND status IN ('conflict','failed','manual')`, ctx.tenantId, taskId)
			.filter((r) => repo === undefined || r.repo === repo);
		if (task.state !== "accepted" || rows.length === 0) throw new TnaError("invalid_transition", "没有需要处理的交付");
		return rows;
	}

	/** 立即再试并重置退避；冲突项只对账或普通推送，远端不同仍回到冲突 */
	async retryDelivery(ctx: Ctx, taskId: string, repo?: string): Promise<Task> {
		const core = this.#core;
		const repos = core.once(ctx, "retryDelivery", { taskId, repo }, (plain) => {
			const rows = this.#stuckDeliveries(plain, taskId, repo);
			for (const row of rows) {
				core.settings.db.run("UPDATE tna_orch_delivery SET attempts=0, next_at=0, escalated=1 WHERE tenant_id=? AND task_id=? AND repo=? AND submission=?",
					row.tenant_id, row.task_id, row.repo, row.submission);
				core.settings.db.afterCommit(() => void startDelivery(core, row));
			}
			return rows.map((r) => r.repo);
		});
		await Promise.all(repos.map((r) => core.jobs.get(deliveryJob(ctx.tenantId, taskId, r))));
		return core.readable(ctx, taskId);
	}

	/** 人已经自己处理掉了：不再尝试，原因记进任务日志 */
	abandonDelivery(ctx: Ctx, taskId: string, repo: string, reason: string): Task {
		const core = this.#core;
		return core.once(ctx, "abandonDelivery", { taskId, repo, reason }, (plain) => {
			const rows = this.#stuckDeliveries(plain, taskId, repo);
			const why = text(reason, "放弃原因");
			if (core.jobs.has(deliveryJob(plain.tenantId, taskId, repo))) throw new TnaError("conflict", "正在尝试交付，请稍后再试");
			for (const row of rows) {
				core.settings.db.run("UPDATE tna_orch_delivery SET status='abandoned' WHERE tenant_id=? AND task_id=? AND repo=? AND submission=?",
					row.tenant_id, row.task_id, row.repo, row.submission);
			}
			const task = core.store.append(plain, taskId, [{
				type: "decision.recorded",
				decision: { id: core.newId("dec"), at: core.now(), by: plain.actor, question: `分支 tna/${taskId}（${repo}）的交付`, choice: "放弃自动交付", rationale: why, alternatives: ["重试"] },
			}]);
			core.settings.db.afterCommit(() => {
				release(core, task);
				// 接着它做的那个在等：马上告诉人它也推不了
				if (task.relations.parent !== undefined) startDeliveries(core);
			});
			return task;
		});
	}

	unreleased(ctx: Ctx, taskId: string): Unreleased[] {
		return this.#core.unreleased?.(this.#core.readable(ctx, taskId)) ?? [];
	}

	/** 上线时间决定观察期和交付周期，所以只认具名的委派人或项目负责人本人，审阅人和代人办事的都不行 */
	recordRelease(ctx: Ctx, taskId: string, input: { note: string; at?: number; ackClosed?: boolean }): Task {
		const core = this.#core;
		return core.once(ctx, "recordRelease", { taskId, ...input }, (plain) => {
			const task = core.readable(plain, taskId);
			const { actor } = plain;
			const owner = core.project(plain.tenantId, task.project)?.owners.includes(actor.id) ?? false;
			if (actor.via !== undefined || actor.onBehalfOf !== undefined || (task.ownership.delegator !== actor.id && !owner)) throw new TnaError("forbidden", "只有委派人或项目负责人本人可以登记上线");
			const at = input.at ?? core.now();
			if (!Number.isSafeInteger(at) || at > core.now()) throw new TnaError("invalid_input", "上线时间不能晚于现在");
			if (task.releases?.some((r) => r.status !== "abandoned" && (r.status !== "released" || liveAt(task) !== undefined))) throw new TnaError("conflict", "这个任务有发布审批在走，请在发布那里处理");
			const landed = this.#landedAt(plain.tenantId, task);
			if (at < landed.at) throw new TnaError("invalid_input", "上线时间不能早于最后一次合并、交付或发布");
			const note = text(input.note, "说明");
			if (landed.closed.length > 0 && input.ackClosed !== true) throw new TnaError("conflict", `PR ${landed.closed.map((p) => `#${p.number}（${p.repo}）`).join("、")} 关掉了，没有合并：确认改动是从别的途径上线的，才能登记`);
			const repos = task.scope?.resources.filter((r) => r.kind === "repo").map((r) => r.id) ?? [];
			return core.store.append(plain, taskId, [{ type: "release.recorded", repo: repos.join("、") || task.project, at, ref: "manual", by: actor.id, how: "manual", note, ...(landed.closed.length > 0 ? { closedPulls: landed.closed } : {}) }]);
		});
	}

	/** 代码全部到位的时间；还有 PR 开着、交付没推完就不能说上线了。放弃了交付的、关掉了没合并的（closed），由登记的人自己负责 */
	#landedAt(tenantId: string, root: Task): { at: number; closed: { repo: string; number: number }[] } {
		const core = this.#core;
		const closed: { repo: string; number: number }[] = [];
		let at = Math.max(0, ...(root.releases ?? []).filter((r) => r.status === "released").map((r) => r.at));
		for (const t of [root, ...root.relations.children.map((id) => core.store.get(core.sys(tenantId), id))]) {
			if (t.state !== "accepted") continue;
			const open = t.pullRequests?.find((p) => p.state === "open");
			if (open) throw new TnaError("conflict", `PR #${open.number}（${open.repo}）还没有合并，不能登记上线`);
			const stuck = core.settings.db.get<{ repo: string }>("SELECT repo FROM tna_orch_delivery WHERE tenant_id=? AND task_id=? AND status NOT IN ('done','abandoned')", tenantId, t.id);
			if (stuck) throw new TnaError("conflict", `${stuck.repo} 的交付还没有完成，不能登记上线`);
			closed.push(...(t.pullRequests ?? []).filter((p) => p.state === "closed").map(({ repo, number }) => ({ repo, number })));
			at = Math.max(at, ...t.delivery.map((d) => d.at), ...(t.pullRequests ?? []).map((p) => p.mergedAt ?? 0));
		}
		// 合并时间来自 GitHub 的时钟，可能比这边快
		return { at: Math.min(at, core.now()), closed };
	}

	recordAttention(ctx: Ctx, taskId: string, surface: "contract" | "decision" | "review" | "other", ms: number): void {
		this.#core.once(ctx, "attention", { taskId, surface, ms }, (plain) => {
			this.#core.readable(plain, taskId);
			if (!SURFACES.includes(surface) || !(Number.isFinite(ms) && ms >= 0)) throw new TnaError("invalid_input", "注意力记录不合法");
			const watched = this.#core.pace.credit(plain, taskId, ms);
			if (watched) this.#core.store.append(plain, taskId, [{ type: "attention.recorded", actor: plain.actor.id, surface, ms: watched }]);
			return null;
		});
	}

	// ───────────────────────────── 记忆与治理 ─────────────────────────────

	/** 人在某个任务的清单上动手时，那个任务装过就重做，不看 agent 自述。不能操作它的人按在别处改算 */
	#viewing(ctx: Ctx, manifestId: string | undefined): Task | undefined {
		if (manifestId === undefined) return undefined;
		const task = this.#core.readable(ctx, this.#core.memory.manifest(ctx, manifestId).taskId);
		return this.#core.mayAct(ctx, task) ? task : undefined;
	}

	correctMemory(ctx: Ctx, memoryId: string, content: string, at: CorrectionContext = {}): MemoryChange {
		const core = this.#core;
		return core.once(ctx, "correctMemory", { memoryId, content, ...at }, (plain) => {
			const candidate = this.learning.skills.correct(plain, memoryId, content);
			if (candidate) return { memory: candidate, rerun: false };
			const from = this.#viewing(plain, at.manifestId);
			const { entry, superseded, replaced = [] } = core.memory.correct(plain, memoryId, content);
			// 只成了提议：别人的任务照旧，他自己委派的任务从现在起按改过的做。组织级的没有这个例外，等管理员确认
			const rerun = superseded ? rerunAffected(core, plain.actor, plain.tenantId, [...new Set([memoryId, superseded, ...replaced])], { from })
				: entry.status === "proposed" && entry.layer !== "org" && entry.supersedes === memoryId ? rerunAffected(core, plain.actor, plain.tenantId, core.memory.outdatedBy(plain, entry), { from, mine: entry.id }) : false;
			// 说「原来就是错的」的只是点名的那条，顺带换掉的按过时算
			const recall = superseded ? { ...replacedRecall(core, plain, replaced.filter((id) => id !== superseded), false), ...replacedRecall(core, plain, [superseded], at.was === "wrong") } : {};
			return { memory: entry, ...(superseded ? { superseded } : {}), rerun, ...recall };
		});
	}

	/** 确认一条提议或同主题新写同样可能取代旧条目，引用过它的结果要重做 */
	confirmMemory(ctx: Ctx, memoryId: string): MemoryChange {
		return this.#core.once(ctx, "confirmMemory", { memoryId }, (plain) => {
			return this.#afterReplace(plain, this.#core.memory.confirm(plain, memoryId));
		});
	}

	/** 拒绝或撤回一条提议。提议人的任务要是已经按它做了，带着更正重来 */
	rejectMemory(ctx: Ctx, memoryId: string): { memory: MemoryEntry; rerun: boolean } {
		const core = this.#core;
		return core.once(ctx, "rejectMemory", { memoryId }, (plain) => {
			const memory = core.memory.reject(plain, memoryId);
			const own = memory.supersedes !== undefined && memory.layer !== "org" && memory.source.kind === "human_stated";
			return { memory, rerun: own && rerunAffected(core, plain.actor, plain.tenantId, [memoryId]) };
		});
	}

	writeMemory(ctx: Ctx, input: MemoryInput): MemoryChange {
		return this.#core.once(ctx, "writeMemory", input, (plain) => this.#afterReplace(plain, this.#core.memory.write(plain, input)));
	}

	#afterReplace(ctx: Ctx, { entry, superseded, replaced }: WriteResult): MemoryChange {
		const rerun = replaced ? rerunAffected(this.#core, ctx.actor, ctx.tenantId, replaced) : false;
		return { memory: entry, ...(superseded ? { superseded } : {}), rerun, ...(replaced ? replacedRecall(this.#core, ctx, replaced, false) : {}) };
	}

	recallMemory(ctx: Ctx, memoryId: string): { recall?: string } {
		const core = this.#core;
		return core.once(ctx, "recallMemory", { memoryId }, (plain) => {
			// 追回会把学到的记忆退回待确认，要能管这条记忆的人才行
			const e = core.memory.requireDecide(plain, memoryId);
			const recall = openRecall(core, plain, { kind: "memory", memoryId: e.id }, true);
			return recall ? { recall: recall.id } : {};
		});
	}

	recall(ctx: Ctx, recallId: string): RecallView {
		return recallView(this.#core, ctx, recallId);
	}

	actRecall(ctx: Ctx, recallId: string, input: RecallAction): RecallView {
		const core = this.#core;
		return core.once(ctx, "actRecall", { recallId, ...input }, (plain) => {
			const view = recallView(core, plain, recallId);
			const entry = view.tasks.find((t) => t.taskId === input.taskId);
			if (!entry) throw new TnaError("not_found", "追回记录里没有这个任务");
			const task = core.actable(plain, input.taskId);
			if (entry.resolved) throw new TnaError("conflict", "这个任务已经处理过了");
			const done = { by: plain.actor.id, at: core.now() };
			if (input.action === "fine") resolveRecall(core, plain, recallId, task.id, { ...done, action: "fine" });
			else if (task.state !== "accepted") {
				rerunAffected(core, plain.actor, plain.tenantId, entry.via, { from: task, only: true });
				// 失败或还没开跑的任务没有可打断的运行：下一次开跑时带上更正
				noteCorrections(core, task, new Set(entry.via));
				resolveRecall(core, plain, recallId, task.id, { ...done, action: "rerun" });
			} else resolveRecall(core, plain, recallId, task.id, { ...done, action: "fix", fixTaskId: this.#fixTask(plain, view, task, entry.via) });
			return recallView(core, plain, recallId);
		});
	}

	/** 新开一个任务去修；原任务的记录不动 */
	#fixTask(ctx: Ctx, view: RecallView, task: Task, via: string[]): string {
		const core = this.#core;
		const project = core.project(ctx.tenantId, task.project)!;
		const created = messages.createTask(core, ctx, ctx.actor.id, project, {
			kind: "task", taskType: task.taskType, utteranceRefs: [], goal: `复查并修正「${task.title}」`,
			background: `${causeLabel(view.cause)}。已验收的任务 ${task.id} 可能受影响（追回记录 ${view.id}）。只改依赖它的地方，其余保留。`,
		});
		// 错在哪一条由提示词按编号取原文：原文不进任务事件，彻底删除时删得掉
		noteCorrections(core, created, new Set(via), task);
		core.settings.db.afterCommit(() => void messages.draftTask(core, ctx.tenantId, created.id));
		return created.id;
	}

	/** 不能拍板的人标过期，记成给负责人的意见（ask），在他自己委派的任务里先生效；组织级的除外，只通知管理员 */
	staleMemory(ctx: Ctx, memoryId: string, replacementId?: string, at: CorrectionContext = {}): { memory: MemoryEntry; rerun: boolean; recall?: string; ask?: string } {
		const core = this.#core;
		return core.once(ctx, "staleMemory", { memoryId, replacementId, ...at }, (plain) => {
			const from = this.#viewing(plain, at.manifestId);
			if (!core.memory.mayDecide(plain, memoryId)) {
				const { id } = core.memory.ask(plain, { memoryId, kind: "stale", ...(replacementId === undefined ? {} : { replacementId }) });
				const memory = core.memory.get(plain, memoryId);
				return { memory, rerun: memory.layer !== "org" && rerunAffected(core, plain.actor, plain.tenantId, [memoryId], { from, own: true }), ask: id };
			}
			const memory = core.memory.markStale(plain, memoryId, replacementId);
			const rerun = rerunAffected(core, plain.actor, plain.tenantId, [memoryId], { from });
			return { memory, rerun, ...replacedRecall(core, plain, [memoryId], at.was === "wrong") };
		});
	}

	/** 撤销标过期。还没带进运行的更正拿掉；已经重跑过的不再重跑 */
	restoreMemory(ctx: Ctx, memoryId: string): { memory: MemoryEntry } {
		const core = this.#core;
		return core.once(ctx, "restoreMemory", { memoryId }, (plain) => {
			const memory = core.memory.restore(plain, memoryId);
			dropCorrections(core, plain.tenantId, memoryId);
			dropRecall(core, plain.tenantId, memoryId);
			return { memory };
		});
	}

	/** 置顶给一类任务。不能拍板的人记成意见，先在他自己的任务里置顶（组织级的除外）；取消时收回自己的意见 */
	pinMemory(ctx: Ctx, memoryId: string, taskType: string, on: boolean): { memory: MemoryEntry; ask?: string } {
		const { memory } = this.#core;
		return this.#core.once(ctx, "pinMemory", { memoryId, taskType, on }, (plain) => {
			const own = on ? undefined : memory.asks(plain, false).find((a) => a.by === plain.actor.id && a.memoryId === memoryId && a.kind === "pin" && a.taskType === taskType);
			if (own) memory.answer(plain, own.id, false);
			else if (on && !memory.mayDecide(plain, memoryId)) return { memory: memory.get(plain, memoryId), ask: memory.ask(plain, { memoryId, kind: "pin", taskType }).id };
			else return { memory: on ? memory.pin(plain, memoryId, taskType) : memory.unpin(plain, memoryId, taskType) };
			return { memory: memory.get(plain, memoryId) };
		});
	}

	/** 答复一条意见：同意就对所有人生效，不同意（或自己收回）就恢复原样 */
	answerAsk(ctx: Ctx, askId: string, accept: boolean): { memory: MemoryEntry; rerun: boolean; recall?: string } {
		const core = this.#core;
		return core.once(ctx, "answerAsk", { askId, accept }, (plain) => {
			const ask = core.memory.answer(plain, askId, accept);
			if (!accept) {
				if (ask.kind === "stale") dropCorrections(core, plain.tenantId, ask.memoryId, ask.by);
				return { memory: core.memory.get(plain, ask.memoryId), rerun: false };
			}
			if (ask.kind === "pin") return { memory: core.memory.pin(plain, ask.memoryId, ask.taskType!), rerun: false };
			const memory = core.memory.markStale(plain, ask.memoryId, ask.replacementId);
			return { memory, rerun: rerunAffected(core, plain.actor, plain.tenantId, [ask.memoryId]), ...replacedRecall(core, plain, [ask.memoryId], false) };
		});
	}

	eraseMyMemories(ctx: Ctx, confirm: string): ErasedMine {
		return this.#core.once(ctx, "eraseMyMemories", { confirm }, (plain) => eraseMine(this.#core, plain, confirm));
	}

	removeFromManifest(ctx: Ctx, manifestId: string, memoryId: string): { rerun: boolean } {
		const core = this.#core;
		return core.once(ctx, "removeFromManifest", { manifestId, memoryId }, (plain) => {
			const { taskId } = core.memory.manifest(plain, manifestId);
			// 自己开的会话没有任务要重跑
			const task = isOwnSession(taskId) ? undefined : core.actable(plain, taskId);
			core.memory.removeForTask(plain, manifestId, memoryId);
			if (!task) return { rerun: false };
			// 需求上剔除：子任务各自的清单里也要记上，否则重跑时又装回来
			for (const child of isParent(task) ? liveChildren(core, task) : []) {
				const latest = child.manifests.at(-1);
				if (latest && core.memory.manifest(plain, latest).items.some((i) => i.memoryId === memoryId)) core.memory.removeForTask(plain, latest, memoryId);
			}
			return { rerun: rerunAffected(core, plain.actor, plain.tenantId, [memoryId], { from: task, only: true }) };
		});
	}

	/** content：确认记忆提议前改过措辞 */
	resolveProposal(ctx: Ctx, proposalId: string, confirm: boolean, content?: string): PolicyProposal {
		const core = this.#core;
		return core.once(ctx, "resolveProposal", { proposalId, confirm, ...(content === undefined ? {} : { content }) }, (plain) => {
			const proposal = core.autonomy.listProposals(plain).find((p) => p.id === proposalId);
			const project = proposal && core.projectOfRepo(plain.tenantId, proposal.repo);
			const admin = this.isAdmin(plain);
			if (!proposal || (!admin && !(project && core.isMember(plain.tenantId, project.id, plain.actor.id)))) throw new TnaError("not_found", "提议不存在");
			if (!admin && !project!.owners.includes(plain.actor.id)) throw new TnaError("forbidden", "只有项目负责人或管理员可以处理提议");
			if (!confirm) return core.autonomy.dismiss(plain, proposalId);
			const resolved = core.autonomy.confirm(plain, proposalId);
			if (proposal.kind === "memory") this.learning.acceptMemoryProposal(plain, proposal, content);
			return resolved;
		});
	}
}
