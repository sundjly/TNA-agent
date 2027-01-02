/** 编排器各部分共享的上下文：配置查询、权限、编排自己的持久状态、在途工作登记。 */
import { hashOf, sha256, TnaError } from "../db.ts";
import type { MemoryAuthority } from "../memory/gate.ts";
import { MemoryService } from "../memory/service.ts";
import { AutonomyService } from "../review/autonomy.ts";
import { FocusStore } from "../review/focus.ts";
import type { InboxDraft } from "../review/inbox.ts";
import { PaceMonitor } from "../review/pace.ts";
import { TaskService } from "../task/service.ts";
import { TaskStore } from "../task/store.ts";
import { TraceStore } from "../trace/store.ts";
import type { Actor, Ctx, DecisionRequest, Task, TaskEventBody, Usage, MemoryEntry, Unreleased } from "../types.ts";
import type { Dry, DryExecutor } from "./capacity.ts";
import { looksLikeRunnerAgent } from "../agents/runner-types.ts";
import type { CounterInfo } from "../evidence/counter.ts";
import { COMMAND_FATE, COMMAND_OUTCOME } from "./command-log.ts";
import type { ProjectConfig, TenantConfig } from "./commands.ts";
import type { Gathered } from "./evidence.ts";
import type { RunHandle, WorkBase, WorkspaceDiff } from "./ports.ts";
import type { RunReason } from "./prompt.ts";
import { type Baseline, BASELINE_MIGRATION } from "./baseline.ts";
import { COMPARE_MIGRATION, dropCorrections } from "./conflicts.ts";
import { LEFTOVER_MIGRATION } from "./leftovers.ts";
import { RECALL_MIGRATION } from "./recall.ts";
import { SESSION_NOTE_MIGRATIONS } from "./session-notes.ts";
import type { AgentReport } from "./report.ts";
import { ABORT_GRACE_MS, type AgentCatalog, type Settings } from "./settings.ts";
import { TASK_MEMORY_MIGRATION } from "./task-memory.ts";
import { TRIAGE_MIGRATION } from "./triage.ts";
import { Templates } from "./templates.ts";
import type { Check } from "./verification.ts";
import type { BatchVerdict } from "./verifier.ts";
import type { ReviewedBatch } from "./irreversible.ts";
import { Flights, type Prices, Purse } from "./purse.ts";
import { type FailureKind, failureReport } from "./failure-report.ts";
import { WATCH_MIGRATION } from "./watch.ts";

export interface ActiveRun {
	runId: string;
	repo: string;
	sessionRef: string;
	/** 提示词落库：崩在「记下 run.started」与「执行端收到」之间时，重启后发的必须是同一份 */
	promptBlob: string;
	manifestId: string;
	/** advise：L0 的只读运行，结果只是给人的建议 */
	purpose: "plan" | "work" | "advise";
	approvers: string[];
	/** 开跑时定下的执行者：崩溃后接回必须还是它；旧记录里没有 */
	executor?: { agent?: string; model?: string; label: string };
	/** 从哪份成果起步；没有这一项 = 同仓库里没有排在前面的子任务 */
	base?: WorkBase | null;
	/** 提示词里带了哪些补充消息 */
	messageIds: string[];
	/** 提示词里带了哪些决策答复 */
	answered?: string[];
	freshSession?: boolean;
}

/** 运行做完了但有步骤没人批复：结果先扣着等人决定 */
export interface Held {
	run: ActiveRun;
	report: AgentReport;
	reportMissing: boolean;
	operations: string[];
	/** 批准过、说不清执行了没有的 */
	unsure?: string[];
	diff?: Omit<WorkspaceDiff, "text"> & { blob: string };
}

export interface HeldAsk {
	runId: string;
	prefix: string;
	request: Pick<DecisionRequest, "kind" | "question" | "options" | "recommended" | "timeout">;
}

/** 只对同一次提交、同一棵树作数 */
export interface Verified {
	seq: number;
	tree?: string;
	checks: Check[];
	counter?: CounterInfo;
	gathered: Gathered;
	batches: Record<string, BatchVerdict>;
	/** 不可逆复核看完的批次；升级前停下的没有 */
	reviewed?: Record<string, ReviewedBatch>;
}

export interface Submission {
	seq: number;
	/** 产出这份结果的执行者，独立验证要避开它 */
	executor?: string;
	runId: string;
	repo: string;
	manual: boolean;
	artifactId?: string;
	tree?: string;
	files?: string[];
	/** 源码改了多少行（加的和删的），测试、文档、依赖不数；算不出来就没有 */
	lines?: number;
	/** 提交时就已确定的未验证项（报告缺失、声称与实际不符等） */
	unverified: string[];
}

/** 人指出错了的一条记忆，和它进过的那份清单 */
/** late = 运行期间改的，正在跑的这次没看到；看不出它用过，先不打断 */
/** by：只成了提议、在委派人自己的任务里先生效的那条 */
export interface Correction { memoryId: string; manifestId: string; late?: true; by?: string }

/** 任务事件表达不了、但重启后必须还在的编排状态 */
export interface OrchState {
	nextReason?: RunReason;
	feedback?: string;
	/** 非空：下一次运行只要求重写报告块 */
	repair?: { reason: string; purpose: ActiveRun["purpose"]; messageIds: string[]; answered?: string[] };
	formatRepairs: number;
	selfRetries: number;
	/** 开工前在起点上跑过判据；没有这一项 = 还没跑 */
	baseline?: Baseline;
	/** 不再自动换备选 agent：换过一次、送审过，或有人接手过，里面有人的心血 */
	noFallback?: boolean;
	/** 工作区是新的：之前几轮的变更说明对不上现在的 diff */
	renewed?: boolean;
	/** 反证找出的缺口已经让 agent 自己补过一轮 */
	hardened?: boolean;
	lost: number;
	seq: number;
	activeRun?: ActiveRun;
	held?: Held;
	submission?: Submission;
	/** 被抽中人工复核的提交序号 */
	sampled?: number;
	reworked?: boolean;
	/** 请求内容本身被模型端拒绝：会话历史里带着它，接着跑只会再被拒 */
	poisoned?: boolean;
	/** 会话或工作区已经无法恢复 */
	sessionGone?: boolean;
	/** 还没有一次做完的运行看过的更正 */
	corrections?: Correction[];
	/** 换了全新会话，下一轮要带上历次人工决定与修改意见 */
	replayHistory?: boolean;
	/** agent 声明过几次外部等待 */
	waits?: number;
	/** 对话超长换过一次新会话；再超长就算失败 */
	overflowed?: boolean;
	/** 连着因为没有容量被拒的这一段（§6.5.3） */
	dry?: Dry;
	/** 正在（或刚刚）为哪个执行者的额度问人；同一个执行者只由一个任务问 */
	askedFor?: string;
	/** 现在这个工作区里还有谁写过代码：做到一半没额度、换备选接手之前的那几个 */
	authors?: string[];
	/** 下一次运行开新的 agent 会话，工作区不换 */
	freshSession?: boolean;
	/** 历次指示放不下已经在任务上说过 */
	historyDropped?: boolean;
	/** 打断额度用完时扣下的 agent 提问 */
	heldQuestion?: { run: ActiveRun; decision: Pick<DecisionRequest, "question" | "options" | "recommended"> };
	/** 同上，计划、受阻、有步骤没做成这几类：措辞已经定好，追加后原样问 */
	heldAsk?: HeldAsk;
	/** 谁的哪个提问还压在摘要里（人\0条目）：转进收件箱时补推一次 */
	digested?: string[];
	/** 验证因预算停在半路时已经做完的部分 */
	verified?: Verified;
	/** 要求修改时没有勾选的评论 */
	ignoredComments?: string[];
	/** 上一次开跑用的起点（前一个子任务成果的树 id，null = 它没有改动） */
	baseTree?: string | null;
	/** 起点换过，还没有一次跑完的运行看过 */
	moved?: boolean;
	/** 换过几次全新的会话与工作区 */
	sessionEpoch?: number;
	/** 已经带进过提示词的决策请求 */
	answered: string[];
	/** 进过提示词的补充消息与评论；工作区重置时清空 */
	consumed?: string[];
	/** 撤销归属后还要从成果里拿掉的话，下一次提交后清空 */
	retracted?: string[];
	/** 当前提交对应的运行带过的补充消息 */
	seen?: string[];
	/** 当前契约草案考虑过的补充消息 */
	drafted?: string[];
	progress?: string;
	/** 超出上限没记下的条数；true = 以前没数过 */
	commandsDropped?: number | true;
	/** 执行端报的命令状态前后矛盾过 */
	commandsContradicted?: true;
}

export interface Driver {
	key: string;
	tenantId: string;
	taskId: string;
	runId: string;
	/** 验证驱动对应的提交序号 */
	seq: number;
	handle?: RunHandle;
	/** 在等人批复网关审批：不占执行槽 */
	parked: boolean;
	/** abort = 结果作废；stop = 进程要停，什么都别再写 */
	dead?: "abort" | "stop";
	released: Promise<void>;
	release: () => void;
	done?: Promise<void>;
	progressAt: number;
	/** 本次运行的计时：base = 开跑时已记的活跃时长，ms = 之后没在等人的时间，charged = 巡检代记、执行端还会再报一次的部分 */
	clock?: { base: number; ms: number; at: number; charged: number };
	/** 当前这一步没有任何副作用（等模型）：放弃时不必等它结束 */
	discardable?: boolean;
	/** 正在送往执行端的审批答复 */
	answering?: Promise<void>[];
	redeliveries?: Map<string, number>;
	/** 驱动作废时触发，让在途的模型调用停下 */
	cancel: AbortController;
	/** 工作区里正跑着停不下来的命令：等它结束才能让位 */
	busy?: boolean;
}

const SCHEMA = `
CREATE TABLE tna_orch_state (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tenant_id, task_id)) STRICT;
CREATE TABLE tna_orch_commands (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, command TEXT NOT NULL) STRICT;
CREATE INDEX tna_orch_commands_task ON tna_orch_commands (tenant_id, task_id);
CREATE TABLE tna_orch_approvals (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL, approval_id TEXT NOT NULL, request_id TEXT NOT NULL, delivered INTEGER NOT NULL, PRIMARY KEY (tenant_id, task_id, run_id, approval_id)) STRICT;
CREATE TABLE tna_orch_messages (tenant_id TEXT NOT NULL, id TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, action TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE INDEX tna_orch_messages_actor ON tna_orch_messages (tenant_id, actor, at);
CREATE TABLE tna_orch_learned (tenant_id TEXT NOT NULL, memory_id TEXT NOT NULL, task_id TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY (tenant_id, memory_id, message_id)) STRICT;
CREATE TABLE tna_orch_triggers (tenant_id TEXT NOT NULL, source TEXT NOT NULL, delivery_id TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY (tenant_id, source, delivery_id)) STRICT;
CREATE TABLE tna_orch_interrupts (tenant_id TEXT NOT NULL, actor TEXT NOT NULL, day INTEGER NOT NULL, item TEXT NOT NULL, PRIMARY KEY (tenant_id, actor, day, item)) STRICT;
CREATE TABLE tna_orch_released (tenant_id TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY (tenant_id, session)) STRICT;
CREATE TABLE tna_orch_delivery (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, repo TEXT NOT NULL, submission INTEGER NOT NULL, tree TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, task_id, repo, submission)) STRICT;
CREATE TABLE tna_orch_outcomes (tenant_id TEXT NOT NULL, task_type TEXT NOT NULL, repo TEXT NOT NULL, task_id TEXT NOT NULL, outcome TEXT NOT NULL, PRIMARY KEY (tenant_id, task_type, repo, task_id, outcome)) STRICT;
CREATE TABLE tna_orch_extensions (tenant_id TEXT NOT NULL, repo TEXT NOT NULL, ext TEXT NOT NULL, PRIMARY KEY (tenant_id, repo, ext)) STRICT;
CREATE TABLE tna_orch_idem (tenant_id TEXT NOT NULL, actor TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (tenant_id, actor, key)) STRICT;
`;

const DELIVERY_RETRY = `
ALTER TABLE tna_orch_delivery ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tna_orch_delivery ADD COLUMN next_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX tna_orch_delivery_due ON tna_orch_delivery (status, next_at);
`;

/** escalated = 已经出现在收件箱，手动重置退避后也不再藏起来 */
const DELIVERY_ESCALATION = `
ALTER TABLE tna_orch_delivery ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0;
UPDATE tna_orch_delivery SET escalated=1 WHERE status='conflict' OR attempts>=2;
`;

/** 非空 = 已经推到本机仓库，正在往代码托管送 */
const DELIVERY_STAGE = "ALTER TABLE tna_orch_delivery ADD COLUMN stage TEXT;";

/** settled = 放行确实送到了执行端，或有人在执行端那边批复过；reported = 已经问过人且按原样提交 */
const APPROVAL_OUTCOME = `
ALTER TABLE tna_orch_approvals ADD COLUMN operation TEXT NOT NULL DEFAULT '';
ALTER TABLE tna_orch_approvals ADD COLUMN settled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tna_orch_approvals ADD COLUMN reported INTEGER NOT NULL DEFAULT 0;
`;

/** 旧的原样接受里，没有够长查看记录的不再算进连续次数。门槛同 review/pace.ts 的 minAttentionMs */
const UNCOUNTED = {
	id: "orch-uncounted-accepts",
	sql: `UPDATE review_outcomes SET counted=0 WHERE outcome='accepted_as_is' AND NOT EXISTS (
	SELECT 1 FROM review_pace p WHERE p.tenant_id=review_outcomes.tenant_id AND p.task_id=review_outcomes.task_id AND p.actor=review_outcomes.by_id AND p.action='accept'
	AND p.attention_ms >= CASE p.risk WHEN 'R0' THEN 5000 WHEN 'R1' THEN 10000 WHEN 'R2' THEN 40000 ELSE 100000 END);`,
};

/** 从前接受一次需求，每个子任务各记一次：同一次接受在同一个单元只留最早那条计数（§7.1）。接着撤下证据已经不满 20 次的提议，攒够了会重新提 */
const ONCE_PER_ACCEPT = {
	id: "orch-once-per-accept",
	sql: `UPDATE review_outcomes SET counted=0 WHERE outcome='accepted_as_is' AND counted=1 AND EXISTS (
	SELECT 1 FROM tna_tasks t JOIN tna_tasks s ON s.tenant_id=t.tenant_id AND s.parent=t.parent
	JOIN review_outcomes o ON o.tenant_id=s.tenant_id AND o.task_id=s.id AND o.outcome='accepted_as_is' AND o.counted=1
	WHERE t.tenant_id=review_outcomes.tenant_id AND t.id=review_outcomes.task_id AND o.task_type=review_outcomes.task_type AND o.repo=review_outcomes.repo AND o.seq<review_outcomes.seq);
UPDATE review_proposals SET status='dismissed', resolved_by='system', resolved_at=created_at, watermark=0 WHERE kind='auto_accept' AND status='open' AND (
	SELECT COUNT(DISTINCT o.task_id) FROM json_each(review_proposals.evidence) e JOIN review_outcomes o ON o.tenant_id=review_proposals.tenant_id AND o.task_id=e.value
	AND o.task_type=review_proposals.task_type AND o.repo=review_proposals.repo AND o.outcome='accepted_as_is' AND o.counted=1) < 20;`,
};

const JOURNAL = `
CREATE TABLE tna_orch_journal (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL, call_id TEXT NOT NULL, action TEXT NOT NULL, command INTEGER NOT NULL, outside INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY (tenant_id, task_id, run_id, call_id)) STRICT;
`;

const AUTO_CONFIRMED = `
CREATE TABLE tna_orch_auto (tenant_id TEXT NOT NULL, project TEXT NOT NULL, task_type TEXT NOT NULL, source TEXT NOT NULL, task_id TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX tna_orch_auto_rule ON tna_orch_auto (tenant_id, project, task_type, source, at);
`;

export const L0_WAIT = "自主等级为 L0，agent 不执行；请接管或调高等级";
export const ADVICE_WAIT = "agent 给了建议，没有动手；看过之后接管，或调高等级让它做";
export const isL0Wait = (task: Task): boolean => task.waitingOn?.reason === L0_WAIT || task.waitingOn?.reason === ADVICE_WAIT;

/** 用了 token 而一分钱没记：费用上限看不见这笔 */
export const unpriced = (u: Usage): { unpriced?: true } => (u.costUsd === 0 && u.inputTokens + u.outputTokens + u.cacheReadTokens > 0 ? { unpriced: true } : {});

export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 对值本身和它的直接属性做替换：命令结果里的记忆条目只出现在这两层 */
function mapShallow(value: unknown, fn: (v: unknown) => unknown): unknown {
	const top = fn(value);
	if (top !== value || value === null || typeof value !== "object" || Array.isArray(value)) return top;
	return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fn(v)]));
}

/** 幂等表不留记忆正文，否则彻底删除删不干净 */
const stripMemory = (result: unknown): unknown => mapShallow(result, (v) => {
	const e = v as { id?: unknown; layer?: unknown; namespace?: unknown; content?: unknown } | null;
	return typeof e?.id === "string" && typeof e.layer === "string" && typeof e.namespace === "string" && typeof e.content === "string" ? { $memory: e.id } : v;
});

export const driverKey = (tenantId: string, taskId: string): string => `${tenantId}\0${taskId}`;
/** 每任务每仓库稳定，且满足执行端 [A-Za-z0-9_-]{1,64} 的要求 */
export const sessionRefOf = (tenantId: string, taskId: string, repo: string, epoch: number): string => `tna-${sha256(`${tenantId}\0${taskId}\0${repo}${epoch ? `\0${epoch}` : ""}`).slice(0, 40)}`;

export const humanExecuted = (task: Task): boolean => task.ownership.executor.startsWith("human:");
export const isParent = (task: Task): boolean => task.relations.children.length > 0;
export const approversOf = (task: Task): string[] => [...new Set([task.ownership.delegator, ...task.ownership.reviewers])];

/** 任务会写哪些仓库（范围里没有可写仓库时为空） */
export function writableRepos(scope: Task["scope"]): string[] {
	const repos = (scope?.resources ?? [])
		.filter((r) => r.access === "write" && r.kind !== "service")
		.map((r) => (r.kind === "path" ? r.id.slice(0, r.id.indexOf(":")) : r.id));
	return [...new Set(repos)];
}

export class Core {
	readonly settings: Settings;
	readonly store: TaskStore;
	readonly tasks: TaskService;
	readonly memory: MemoryService;
	readonly autonomy: AutonomyService;
	readonly pace: PaceMonitor;
	readonly focus: FocusStore;
	readonly trace: TraceStore;
	readonly templates: Templates;
	readonly drivers = new Map<string, Driver>();
	readonly jobs = new Map<string, Promise<void>>();
	/** 哪些执行者现在没有容量（租户\0执行者）。只在内存里：重启后最多多撞一次 */
	readonly dry = new Map<string, DryExecutor>();
	started = false;
	stopped = false;
	#tenants: Map<string, TenantConfig>;
	#pumpQueued = false;
	/** 推到本机仓库之后的下一站（代码托管）。这个仓库没配就返回空；送的过程抛错按卡住的交付处理 */
	publisher: (tenantId: string, repo: string) => ((task: Task, commit: string, submission: number, upstream: Task | undefined) => Promise<void>) | undefined = () => undefined;
	/** 集成模块往收件箱里放的条目 */
	/** 接了代码托管与发布的才知道；没接就没有自动的上线信号可等 */
	unreleased: ((task: Task) => Unreleased[]) | undefined;
	inboxExtras: ((ctx: Ctx, mine: (task: Task) => boolean) => InboxDraft[]) | undefined;
	/** 验证阶段各路模型调用见过的最贵一次，预留余额用 */
	readonly prices: Prices = new Map();
	readonly #flights = new Flights();
	/** 由调度器装上 */
	pump: () => void = () => {};
	/** 由 conflicts.ts 装上：有欠着的比对、多了一对等人定的矛盾 */
	compare: (tenantId: string) => void = () => {};
	conflictRaised: (tenantId: string, namespace: string) => void = () => {};
	/** 任务上记了一笔花费之后，或要再花一笔之前：在跑的运行超了预算就停下。由门面装上 */
	enforceBudget: (tenantId: string, taskId: string) => void = () => {};

	constructor(settings: Settings) {
		this.settings = settings;
		const { db } = settings;
		this.#tenants = new Map(settings.tenants.map((t) => [t.id, t]));
		this.store = new TaskStore(db, { requireTwoPeople: settings.requireTwoPeople });
		this.tasks = new TaskService(this.store, db);
		this.memory = new MemoryService(db, { authority: this.#authority(), promptInUse: (tenantId, blob) => this.#promptInUse(tenantId, blob), canExpand: settings.agentTools,
			conflicts: { model: settings.judge !== undefined, pending: (tenantId) => this.compare(tenantId), proposed: (tenantId, namespace) => this.conflictRaised(tenantId, namespace), restored: (tenantId, memoryId) => dropCorrections(this, tenantId, memoryId) } });
		this.autonomy = new AutonomyService(db, settings.sample ? { sample: settings.sample } : {});
		this.pace = new PaceMonitor(db);
		this.focus = new FocusStore(db);
		this.trace = new TraceStore(db);
		db.migrate([{ id: "orch-1", sql: SCHEMA }, { id: "orch-2", sql: DELIVERY_RETRY }, { id: "orch-3", sql: DELIVERY_ESCALATION }, { id: "orch-4", sql: APPROVAL_OUTCOME }, { id: "orch-delivery-stage", sql: DELIVERY_STAGE }, { id: "orch-journal", sql: JOURNAL }, { id: "orch-auto-confirm", sql: AUTO_CONFIRMED }, TASK_MEMORY_MIGRATION, RECALL_MIGRATION, COMPARE_MIGRATION, TRIAGE_MIGRATION, ...SESSION_NOTE_MIGRATIONS, COMMAND_FATE, COMMAND_OUTCOME, UNCOUNTED, LEFTOVER_MIGRATION, WATCH_MIGRATION, ONCE_PER_ACCEPT, BASELINE_MIGRATION]);
		this.templates = new Templates(this);
		// 运行结束总会落事件：借此删掉当时还不能删的已 erase 提示词
		this.store.subscribe((e) => this.memory.purgePrompts(e.tenantId));
	}

	#authority(): MemoryAuthority {
		return {
			isAdmin: (tenantId, actorId) => this.#tenants.get(tenantId)?.admins.includes(actorId) ?? false,
			admins: (tenantId) => this.#tenants.get(tenantId)?.admins ?? [],
			isProjectOwner: (tenantId, projectId, actorId) => this.project(tenantId, projectId)?.owners.includes(actorId) ?? false,
			projectOwners: (tenantId, projectId) => this.project(tenantId, projectId)?.owners ?? [],
			isProjectMember: (tenantId, projectId, actorId) => this.isMember(tenantId, projectId, actorId),
			canReadTask: (tenantId, taskId, actorId) => {
				const task = this.store.find(this.sys(tenantId), taskId);
				return !!task && this.isMember(tenantId, task.project, actorId);
			},
			canActOnTask: (tenantId, taskId, actorId) => {
				const task = this.store.find(this.sys(tenantId), taskId);
				return !!task && this.mayAct({ tenantId, actor: { kind: "human", id: actorId } }, task);
			},
		};
	}

	/** 与 launchRun 接回旧运行的条件一致：还会读回提示词的运行 */
	#promptInUse(tenantId: string, blob: string): boolean {
		return this.settings.db.all<{ task_id: string }>("SELECT task_id FROM tna_orch_state WHERE tenant_id=? AND instr(data, ?)>0", tenantId, blob).some(({ task_id }) => {
			const run = this.state(tenantId, task_id).activeRun;
			const task = this.store.find(this.sys(tenantId), task_id);
			return !!run && run.promptBlob === blob && run.runId === task?.currentRunId && ["ready", "running", "waiting"].includes(task.state);
		});
	}

	// ───────────── 配置与权限 ─────────────

	now(): number {
		return this.settings.db.clock.now();
	}
	newId(prefix: string): string {
		return this.settings.db.newId(prefix);
	}
	tx<T>(fn: () => T): T {
		return this.settings.db.tx(fn);
	}

	tenantIds(): string[] {
		return [...this.#tenants.keys()];
	}
	tenant(tenantId: string): TenantConfig | undefined {
		return this.#tenants.get(tenantId);
	}
	project(tenantId: string, projectId: string): ProjectConfig | undefined {
		return this.#tenants.get(tenantId)?.projects.find((p) => p.id === projectId);
	}
	projectOfRepo(tenantId: string, repo: string): ProjectConfig | undefined {
		return this.#tenants.get(tenantId)?.projects.find((p) => p.repos.some((r) => r.id === repo));
	}
	isMember(tenantId: string, projectId: string, actorId: string): boolean {
		const p = this.project(tenantId, projectId);
		return !!p && (p.members.includes("*") || p.members.includes(actorId) || p.owners.includes(actorId));
	}
	#within(ctx: Ctx, project: string): boolean {
		return this.isMember(ctx.tenantId, project, ctx.actor.id) && (ctx.actor.only === undefined || ctx.actor.only.includes(project));
	}

	visibleProjects(ctx: Ctx): ProjectConfig[] {
		if (ctx.actor.kind !== "human") return [];
		return (this.#tenants.get(ctx.tenantId)?.projects ?? []).filter((p) => this.#within(ctx, p.id));
	}

	/** 看不见与不存在同样是 not_found */
	readable(ctx: Ctx, taskId: string): Task {
		const task = this.#tenants.has(ctx.tenantId) ? this.store.find(ctx, taskId) : undefined;
		if (!task || ctx.actor.kind !== "human" || !this.#within(ctx, task.project)) throw new TnaError("not_found", "任务不存在");
		return task;
	}
	mayAct(ctx: Ctx, task: Task): boolean {
		const id = ctx.actor.id;
		return task.ownership.delegator === id || task.ownership.reviewers.includes(id) || (this.project(task.tenantId, task.project)?.owners.includes(id) ?? false);
	}
	/** 可读且可操作；只读者得到 forbidden，看不见的人得到 not_found */
	actable(ctx: Ctx, taskId: string): Task {
		const task = this.readable(ctx, taskId);
		if (!this.mayAct(ctx, task)) throw new TnaError("forbidden", "只有委派人、审阅人或项目负责人可以操作这个任务");
		return task;
	}

	sys(tenantId: string): Ctx {
		return { tenantId, actor: { kind: "system", id: "orchestrator" } };
	}
	/** 这个租户能用的 agent：别的租户接进来的机器看不见也选不中 */
	agents(tenantId: string): AgentCatalog["list"] {
		return (this.settings.agents?.list ?? []).filter((a) => a.tenantId === undefined || a.tenantId === tenantId);
	}
	/** 这个任务交给谁做；label 同时用于展示、留痕与「是否同一个模型」的判断 */
	executorOf(task: Pick<Task, "tenantId" | "project" | "contract">, purpose: ActiveRun["purpose"] = "work"): { agent?: string; model?: string; label: string; remote: boolean } {
		const { agents, executorModel } = this.settings;
		if (!agents) return { label: executorModel, remote: !this.settings.agentTools };
		const list = this.agents(task.tenantId);
		const chosen = task.contract?.executor ?? this.project(task.tenantId, task.project)?.executor;
		// 接入的机器离开了名单：不悄悄换成别的 agent，开跑时说清楚是哪台不在，由人决定接回来还是换一个
		if (chosen && looksLikeRunnerAgent(chosen.agent) && !list.some((a) => a.id === chosen.agent)) {
			return { agent: chosen.agent, ...(chosen.model ? { model: chosen.model } : {}), label: chosen.model ? `${chosen.agent}/${chosen.model}` : chosen.agent, remote: true };
		}
		// 配置里已经删掉的 agent 退回默认，不让任务卡死
		const known = list.find((a) => a.id === chosen?.agent);
		const agent = known ?? list.find((a) => a.id === agents.default)!;
		const model = (known && chosen?.model) ?? (purpose === "work" ? undefined : agent.planModel) ?? agent.model;
		return { agent: agent.id, ...(model ? { model } : {}), label: model ? `${agent.id}/${model}` : agent.id, remote: agent.remote === true };
	}
	agent(task: Pick<Task, "tenantId" | "project" | "contract">): Ctx {
		return { tenantId: task.tenantId, actor: { kind: "agent", id: `agent:${this.executorOf(task).label}` } };
	}

	append(tenantId: string, actor: Actor, taskId: string, ...bodies: TaskEventBody[]): Task {
		return this.store.append({ tenantId, actor }, taskId, bodies);
	}

	/**
	 * 命令级幂等：同一 (租户, 人, 键) 重放返回首次结果。R3 的两步接受尤其需要：
	 * 客户端重试第一次确认绝不能被当成第二次。
	 */
	once<T>(ctx: Ctx, command: string, args: unknown, fn: (plain: Ctx) => T): T {
		const plain: Ctx = { tenantId: ctx.tenantId, actor: ctx.actor };
		const key = ctx.idempotencyKey;
		if (key === undefined) return this.tx(() => fn(plain));
		return this.tx(() => {
			const hash = hashOf({ command, args });
			const seen = this.seen(ctx, hash);
			if (seen !== undefined) return this.#restore(ctx.tenantId, JSON.parse(seen)) as T;
			const result = fn(plain);
			this.remember(ctx, hash, result);
			return result;
		});
	}
	seen(ctx: Ctx, hash: string): string | undefined {
		if (ctx.idempotencyKey === undefined) return undefined;
		const row = this.settings.db.get<{ hash: string; result: string }>("SELECT hash, result FROM tna_orch_idem WHERE tenant_id=? AND actor=? AND key=?", ctx.tenantId, ctx.actor.id, ctx.idempotencyKey);
		if (row && row.hash !== hash) throw new TnaError("idempotency_mismatch", "同一幂等键对应了不同的内容");
		return row?.result;
	}
	remember(ctx: Ctx, hash: string, result: unknown): void {
		if (ctx.idempotencyKey === undefined) return;
		this.settings.db.run("INSERT OR IGNORE INTO tna_orch_idem (tenant_id, actor, key, hash, result) VALUES (?,?,?,?,?)", ctx.tenantId, ctx.actor.id, ctx.idempotencyKey, hash, JSON.stringify(stripMemory(result ?? null)));
	}

	/** 按存下的 id 重新取记忆正文；已经彻底删除的取不回来 */
	#restore(tenantId: string, value: unknown): unknown {
		return mapShallow(value, (v) => {
			const id = (v as { $memory?: unknown } | null)?.$memory;
			if (typeof id !== "string") return v;
			const entry = this.memory.store.get(this.sys(tenantId), id);
			if (!entry) throw new TnaError("not_found", "记忆不存在");
			return entry;
		});
	}

	// ───────────── 编排状态 ─────────────

	state(tenantId: string, taskId: string): OrchState {
		const row = this.settings.db.get<{ data: string }>("SELECT data FROM tna_orch_state WHERE tenant_id=? AND task_id=?", tenantId, taskId);
		return row ? JSON.parse(row.data) as OrchState : { formatRepairs: 0, selfRetries: 0, lost: 0, seq: 0, answered: [] };
	}
	/** 读改写；fn 同步，事务内完成 */
	update(tenantId: string, taskId: string, fn: (s: OrchState) => void): OrchState {
		return this.tx(() => {
			const s = this.state(tenantId, taskId);
			fn(s);
			this.settings.db.run(
				"INSERT INTO tna_orch_state (tenant_id, task_id, data) VALUES (?,?,?) ON CONFLICT (tenant_id, task_id) DO UPDATE SET data=excluded.data",
				tenantId, taskId, JSON.stringify(s),
			);
			return s;
		});
	}

	// ───────────── 在途工作 ─────────────

	/** 给了租户就只数它的：别的租户在忙什么不该从这个数里看出来 */
	usedSlots(tenantId?: string): number {
		let used = 0;
		for (const d of this.drivers.values()) if (!d.parked && (tenantId === undefined || d.tenantId === tenantId)) used++;
		return used;
	}

	/** 合并成一次调度，避免每个事件都扫一遍任务表 */
	kick(): void {
		if (this.#pumpQueued || !this.started || this.stopped) return;
		this.#pumpQueued = true;
		setImmediate(() => {
			this.#pumpQueued = false;
			if (this.stopped) return;
			try {
				this.pump();
			} catch (err) {
				console.error("[tna] 调度失败", err);
			}
		});
	}
	get pumpQueued(): boolean {
		return this.#pumpQueued;
	}

	/** 登记一个任务的独占驱动；work 结束或被放弃后才让位 */
	drive(tenantId: string, taskId: string, init: { runId: string; seq?: number; parked?: boolean }, work: (d: Driver) => Promise<void>): void {
		const key = driverKey(tenantId, taskId);
		if (this.drivers.has(key)) return;
		let resolve = () => {};
		const promise = new Promise<void>((r) => { resolve = r; });
		const driver: Driver = { key, tenantId, taskId, runId: init.runId, seq: init.seq ?? 0, parked: init.parked ?? false, released: promise, release: resolve, progressAt: 0, cancel: new AbortController() };
		this.drivers.set(key, driver);
		driver.done = Promise.race([work(driver), driver.released])
			.catch((err) => {
				if (!driver.dead) this.fail(tenantId, taskId, `编排内部错误：${errorText(err)}`);
			})
			.finally(() => {
				this.drivers.delete(key);
				this.kick();
			});
	}

	/** 放弃任务当前的驱动（结果作废） */
	abort(tenantId: string, taskId: string): void {
		const d = this.drivers.get(driverKey(tenantId, taskId));
		if (!d || d.dead) return;
		d.dead = "abort";
		d.cancel.abort();
		// 命令还在工作区里跑时提前让位，新一轮 agent 会和它抢同一批文件；命令自带时限
		const timer = setTimeout(d.release, d.busy ? this.settings.checkTimeoutMs + ABORT_GRACE_MS : ABORT_GRACE_MS);
		timer.unref();
		this.stopHandle(d);
		if (d.discardable) d.release();
	}
	stopHandle(d: Driver): void {
		void d.handle?.abort().catch((err) => console.error("[tna] 中止运行失败", err));
	}

	/** 模型调用的花费记到任务上；终态任务不再记账 */
	meter(tenantId: string, taskId: string): (usage: Usage) => void {
		return (usage) => {
			try {
				const task = this.store.find(this.sys(tenantId), taskId);
				if (!task || task.state === "accepted" || task.state === "cancelled") return;
				this.append(tenantId, this.sys(tenantId).actor, taskId, { type: "usage.recorded", usage, ...unpriced(usage) });
				this.enforceBudget(tenantId, taskId);
			} catch (err) {
				console.error("[tna] 记录模型用量失败", err);
			}
		};
	}

	/** 这个任务的余额：同一时刻在途的几路调用都从它放行 */
	purse(tenantId: string, taskId: string): Purse {
		return new Purse((reserved) => {
			const task = this.store.find(this.sys(tenantId), taskId);
			if (!task) return [];
			const usage = { ...task.usage, costUsd: task.usage.costUsd + reserved.costUsd, activeMs: task.usage.activeMs + reserved.activeMs };
			return this.tasks.checkBudget({ ...task, usage }).exceeded.filter((d) => d !== "interrupts");
		}, this.prices, this.#flights, driverKey(tenantId, taskId));
	}

	/** 模型类调用不许无限等 */
	async withTimeout<T>(work: Promise<T>, ms = this.settings.modelTimeoutMs): Promise<T> {
		let timer: NodeJS.Timeout | undefined;
		const expired = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new TnaError("unavailable", "调用超时")), ms);
			timer.unref();
		});
		try {
			return await Promise.race([work, expired]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** 不属于任务驱动的后台工作（起草、交付）；同一键同时只跑一个 */
	job(key: string, work: () => Promise<void>): Promise<void> {
		const current = this.jobs.get(key);
		if (current) return current;
		const promise = work()
			.catch((err) => console.error(`[tna] 后台任务 ${key.replaceAll("\0", "/")} 失败`, err))
			.finally(() => {
				this.jobs.delete(key);
				this.kick();
			});
		this.jobs.set(key, promise);
		return promise;
	}

	/** 异步失败的唯一归宿：落一条事件。本身绝不抛错 */
	fail(tenantId: string, taskId: string, reason: string, kind?: FailureKind): void {
		if (this.stopped) return;
		try {
			this.tx(() => {
				const task = this.store.find(this.sys(tenantId), taskId);
				if (!task || task.state === "accepted" || task.state === "cancelled" || task.state === "failed") return;
				this.append(tenantId, this.sys(tenantId).actor, taskId, { type: "task.failed", reason: clip(reason, 500), report: failureReport(task, this.store.events(this.sys(tenantId), taskId), reason, kind) });
				this.update(tenantId, taskId, (s) => { delete s.activeRun; });
			});
		} catch (err) {
			console.error("[tna] 记录任务失败时出错", err);
		}
	}

	/** 任务在某仓库当前使用的会话（即工作区） */
	sessionOf(tenantId: string, taskId: string, repo: string): string {
		return sessionRefOf(tenantId, taskId, repo, this.state(tenantId, taskId).sessionEpoch ?? 0);
	}

	/**
	 * 撤掉还挂着的网关审批：对应的运行已经不在了。
	 * interrupted = 运行是被打断的，审批并不是没人理才过去的，之后不必追问
	 */
	withdrawApprovals(tenantId: string, taskId: string, interrupted = true): void {
		const ctx = this.sys(tenantId);
		const task = this.store.get(ctx, taskId);
		const open = task.decisionRequests.filter((r) => r.status === "open");
		const stale = open.filter((r) => r.kind === "step_approval");
		if (stale.length === 0) return;
		if (interrupted) for (const r of stale) this.settings.db.run("UPDATE tna_orch_approvals SET reported=1 WHERE tenant_id=? AND task_id=? AND request_id=?", tenantId, taskId, r.id);
		const bodies: TaskEventBody[] = stale.map((r) => ({ type: "decision.resolved", requestId: r.id, option: r.recommended, by: ctx.actor, status: "withdrawn" }));
		if (stale.length === open.length) bodies.push({ type: "waiting.left", to: "running", reason: "对应的运行已结束" });
		this.store.append(ctx, taskId, bodies);
	}
}
