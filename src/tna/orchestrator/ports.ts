/**
 * 编排器依赖的端口（技术方案 §3）。只放类型：编排器不认识网关协议、模型 HTTP 或 git。
 */
import type { Fork } from "../evidence/counter.ts";
import type { ReconcileResult, EffectIo } from "../task/effects.ts";
import type { Usage } from "../types.ts";

export type { EffectIo, ReconcileResult, Usage };

/** 接力的起点：同一仓库里排在前面的子任务已经送审的那份成果 */
export interface WorkBase {
	sessionRef: string;
	/** 送审那一刻的内容；它的工作区对不上就不接 */
	tree: string;
	message: string;
	date: number;
}

export interface RunSpec {
	/** 同时作为执行端的幂等键：同一 runId 再次 start = 接回同一次运行，不重复生成 */
	runId: string;
	tenantId: string;
	taskId: string;
	repo: string;
	/** 每任务稳定：同一任务的后续运行续用同一个 durable 会话。[A-Za-z0-9_-]{1,64} */
	sessionRef: string;
	prompt: string;
	/** 仅作记录：网关执行端的模型由网关配置决定 */
	model?: string;
	/** 仅对有本地 source 的仓库、且会话首次建工作区时生效 */
	baseRef?: string;
	/** null = 前面的子任务没有改动，从仓库现状起步。与工作区记着的起点不同时，先把已有改动搬到新起点上再开跑 */
	base?: WorkBase | null;
	/**
	 * 可能批复本次运行审批的人。必须在开跑前给出：网关在成员变更时会作废所有待审批项，
	 * 事后再授权等于直接拒绝。
	 */
	approvers?: readonly string[];
	// ───── 以下只有本机 agent 执行端认；网关执行端忽略 ─────
	/** 用哪个 agent，缺省用部署默认的 */
	agent?: string;
	/** 该 agent 用哪个模型，缺省用它自己的设置 */
	agentModel?: string;
	/** 只出计划或建议：不许改动任何东西 */
	readOnly?: boolean;
	/** 连抓网页、搜索也不许（只给建议的运行） */
	noWeb?: true;
	/** 每个会改东西的动作都要人批 */
	stepApproval?: boolean;
	/** 还剩多少预算，超了由 agent 自己停 */
	maxCostUsd?: number;
	/** 中断前已经执行成功、有外部效果的命令（打过码）：原样再来要人批 */
	ran?: readonly string[];
	/** 不续接原来的 agent 会话（它已经长到接不下去），工作区照旧 */
	freshConversation?: true;
}

export interface ApprovalRequest {
	approvalId: string;
	summary: string;
	command?: string;
	path?: string;
	reason: string;
	expiresAt: number;
	/** 这一步的调用编号。只有保证「没收到放行就绝不执行」的执行端才给：等批复时中断的，就能算没执行 */
	callId?: string;
	/** 有它才能选「这个任务里同一步都允许」；不可逆的没有 */
	grantKey?: string;
}

/** 程序说不清的一步，执行前先问编排器 */
export interface StepRequest {
	tool: string;
	command?: string;
	path?: string;
	cwd?: string;
	/** 为什么要看：程序说不清哪几段，或名单为什么点名 */
	why: string;
	/** 策略名单要求人批的；没有过滤 agent 时照旧问人 */
	listed: boolean;
	/** 写文件时要写进去的内容 */
	change?: string;
	/** 命令要跑的脚本与它们直接引用的文件 */
	scripts?: { path: string; text: string }[];
	/** 要跑但读不到内容的脚本 */
	missing?: string[];
}

/** by：过滤 agent 的模型、grant:<人>，或 none（没有过滤 agent，照名单放行） */
export type StepVerdict = { allow: true; by: string } | { allow: false; reason: string; grantKey?: string };

/** 比命令文字用：空格多一个少一个算同一条。换行、引号里和转义过的空格会改变意思，不动 */
export const sameText = (command: string): string =>
	command.trim().replace(/\\[\s\S]|'[^']*'?|"(?:\\[\s\S]|[^"\\])*"?|[ \t]+/g, (part) => (/^[ \t]/.test(part) ? " " : part));

export interface ToolDenial {
	tool: string;
	command?: string;
	path?: string;
	rule: string;
	reason: string;
	/** 问过人、没批下来；没有 by = 时限内没人答复；stopped = 还没等到答复，运行就停了。没有这一项 = 策略直接拒的 */
	approval?: { by?: string; stopped?: true };
	/** 从输出文字里认出来的，不是执行端报的：agent 自己也打得出那行字，不能当作没执行 */
	inferred?: true;
}

/**
 * 运行里的一步，只供链路追踪。callId / id 在一次运行内稳定：重连、接回之后同一步会再报一遍，按它去重。
 * ran 只在没放行的调用又来了结果时给：真跑过、确实没跑；不给 = 只知道报了失败，分不清。
 * 事件不带时间：执行端与编排器的时钟不保证一致，由收到的一方计时。
 */
export type RunStep =
	| { kind: "tool"; phase: "start" | "end"; callId: string; tool: string; command?: string; path?: string; ok?: boolean; replayed?: boolean; ran?: boolean }
	| { kind: "denied"; callId?: string; denial: ToolDenial }
	/** first = 开始收到回复；end = 这一轮回复收完 */
	| { kind: "model"; phase: "first" }
	| { kind: "model"; phase: "end" }
	| { kind: "model"; phase: "error"; message: string };

/** 回调必须同步返回；任何一个抛错，运行即中止并以 failed 结束（记不下来的运行不能继续跑） */
export interface RunHooks {
	/** 自上次回调以来的增量，不是累计值 */
	onUsage(delta: Usage): void;
	/** agent 提出的命令，裁决之前就报；没有别的消息就算执行过。同一次调用的 onStep 紧跟着报 */
	onCommand(command: string): void;
	/** 策略拒绝的；人拒绝的、没人批的只走 onStep */
	onToolDenied(denial: ToolDenial): void;
	/** 重连或进程重启后同一审批可能再次上报，按 approvalId 去重 */
	onApproval(request: ApprovalRequest): void;
	/** 不接就按名单办：没点名的放行，点了名的问人 */
	onReview?(step: StepRequest): Promise<StepVerdict>;
	/** 有人（不是超时）在执行端批复了这个审批 */
	onApprovalAnswered?(approvalId: string): void;
	onProgress(text: string): void;
	/** 放行了一个会改东西的调用（执行之前，不带 ok），以及它的结果。记不下来就不放行 */
	onEffect?(effect: { callId: string; action: string; command: boolean; ok?: boolean }): void;
	onStep?(step: RunStep): void;
}

/** 模型账号没有容量：额度用完、被限流、模型端过载。resetAt = 对方说的恢复时刻；topUp = 余额或消费上限用完，等不回来 */
export interface Capacity { resetAt?: number; topUp?: boolean }

export type RunOutcome =
	| { kind: "completed"; finalText: string }
	| { kind: "aborted" }
	/** 接不回原来的运行：可用新 runId 重开。sessionGone = 会话或工作区本身没了，要换 sessionRef */
	| { kind: "lost"; reason: string; sessionGone?: boolean }
	| { kind: "failed"; reason: string; sessionGone?: boolean; capacity?: Capacity };

export interface RunHandle {
	/** 永不 reject */
	result: Promise<RunOutcome>;
	resolveApproval(approvalId: string, allow: boolean, actor: string): Promise<void>;
	abort(): Promise<void>;
}

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

export interface WorkspaceDiff {
	/** 相对起点提交的全部改动（含已提交与未跟踪文件） */
	text: string;
	files: string[];
	/** 空字符串 = 起点是空仓库 */
	baseCommit: string;
	headCommit: string;
	/** 本次快照内容的树 id：审阅与交付用它确认是同一份东西 */
	tree: string;
	/** text 或 files 超过上限被截断 */
	truncated: boolean;
}

export interface Executor {
	start(run: RunSpec, hooks: RunHooks): RunHandle;
	/**
	 * 把工作区建好、准备命令跑完，但不启动 agent；之后同一 sessionRef 的 start 接着用它。
	 * 返回起点提交（空字符串 = 空仓库）。没有这个方法 = 开工前不先跑判据
	 */
	prepare?(spec: Pick<RunSpec, "tenantId" | "taskId" | "repo" | "sessionRef">, signal: AbortSignal): Promise<{ baseCommit: string }>;
	/** 不经过执行端的策略引擎：命令只能来自人确认过的契约（技术方案 §6.3） */
	exec(sessionRef: string, command: string, timeoutMs: number): Promise<ExecResult>;
	diff(sessionRef: string): Promise<WorkspaceDiff>;
	/** 能不能保证 readOnly 的运行什么都动不了；没有这个方法 = 不能，L0 就不让它出建议 */
	readsOnly?(agent: string | undefined): boolean;
	/** 能不能让后一个子任务从前一个的成果起步；没有这个方法 = 不能 */
	relays?(repo: string): boolean;
	/** 把工作区里的改动搬到新起点上，返回有冲突的文件（里面留着冲突标记） */
	rebase?(sessionRef: string, base: WorkBase | null): Promise<string[]>;
	/** 开一份工作区的副本，反证在里面做；没有这个方法 = 不做反证 */
	fork?(sessionRef: string, signal: AbortSignal): Promise<Fork>;
	/** 终结会话并删除工作区；此后该 sessionRef 不可再用 */
	release(sessionRef: string): Promise<void>;
}

export interface ModelRequest {
	system: string;
	user: string;
	maxTokens?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface ModelClient {
	id: string;
	complete(request: ModelRequest): Promise<{ text: string; usage: Usage }>;
}

export interface PriceTable {
	inputPerMTok: number;
	outputPerMTok: number;
	cacheReadPerMTok: number;
}

export interface DeliverInput {
	tenantId: string;
	taskId: string;
	repo: string;
	sessionRef: string;
	message: string;
	/** 提交时间（ms）：取自任务状态而不是时钟，重试才能得到同一个提交 */
	date: number;
	/** 审阅时看到的 WorkspaceDiff.tree；不一致即拒绝交付 */
	expectedTree?: string;
	/** 前一个子任务已经交付的提交：本次的提交接在它后面 */
	onto?: string;
}

export interface Deliverer {
	/** 返回已推送的提交 id */
	deliver(input: DeliverInput): Promise<string>;
	reconcile(input: DeliverInput): Promise<ReconcileResult>;
}
