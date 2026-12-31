/** TnaApp 的构造选项与注入点类型。模型相关能力全部以函数注入，编排器不认识任何模型协议。 */
import type { StepQuestion } from "./triage.ts";
import type { RouteHistory } from "./attribution.ts";
import type { Checkout } from "../memory/importer.ts";
import type { PolicyContext, Verdict } from "../../policy/engine.ts";
import type { ActionDescriptor } from "../../protocol/types.ts";
import { TnaError, type TnaDb } from "../db.ts";
import type { EvidenceCollector } from "../evidence/ports.ts";
import type { AutonomyLevel, Budget, Contract, ContractDraft, Criterion, RiskLevel, Task, VerifierReport, Usage, GrantRef, IrreversibleReview } from "../types.ts";
import type { ProjectConfig, TenantConfig } from "./commands.ts";
import type { ContractTemplate } from "./drafter.ts";
import type { Capacity, Deliverer, Executor } from "./ports.ts";
import type { ReadRepo } from "./repo-scan.ts";
import type { DecisionQuestion } from "./reversibility-prompt.ts";
import type { BatchVerdict } from "./verifier.ts";
import type { ReviewedBatch } from "./irreversible.ts";
import type { Admit } from "./purse.ts";
import type { RiskAnswer } from "./risky.ts";

export interface DraftRequest {
	goal: string;
	/** 这类任务上有效的 L4 授权 */
	grants?: GrantRef[];
	background?: string;
	/** 委派人看得到的记忆，已按权限编译；只当资料 */
	memory?: string;
	project: {
		id: string;
		name: string;
		owner: string;
		aliases: string[];
		repos: ProjectConfig["repos"];
		defaults: { budget: Budget; autonomy: AutonomyLevel; maxAutonomy: AutonomyLevel };
		taskTypes: string[];
	};
	taskType: string;
	kind: Task["kind"];
	memoryDefaults: Criterion[];
	template?: ContractTemplate;
	relays?: (repo: string) => boolean;
	agents?: { id: string; name: string }[];
	/** 自动确认之前单独问过、说会动到收不回来的东西 */
	risk?: RiskAnswer;
	/** 上一份草案里模型说过会：这次没答上来才用 */
	riskBefore?: RiskAnswer;
	/** 预算已经用完：不许再调用模型，按规则起草 */
	noModel?: true;
}
export type DraftFn = (request: DraftRequest, meter: Meter) => Promise<ContractDraft>;
/** 不起草、只问会不会动到收不回来的东西；没答上来返回 undefined */
export type AskRiskFn = (about: { title: string; goal: string; background?: string }, meter: Meter) => Promise<RiskAnswer | undefined>;

/** 模型适配器报告一次调用的花费 */
export type Meter = (usage: Usage) => void;

export type RouteResult =
	| { action: "attach"; taskId: string; reason: string }
	| { action: "new"; project?: string; kind?: Task["kind"]; taskType?: string; reason: string }
	| { action: "ask"; options: { taskId: string; title: string; confidence: number; reason: string }[]; reason: string; project?: string; taskType?: string }
	| { action: "chat"; project?: string; reason: string };
export type RouteFn = (text: string, actor: string, tasks: Task[], projects: ProjectConfig[], confirmationsLeft: number, meter: Meter, history?: RouteHistory) => Promise<RouteResult>;

export interface VerifyRequest {
	contract: Contract;
	goal: string;
	diffs: { repo: string; text: string; files: string[]; truncated: boolean }[];
	checkResults: { criterionId: string; status: "pass" | "fail" | "needs_judgment"; exitCode?: number; timedOut?: boolean }[];
	executorModel: string;
	/** 之前也在这个工作区里写过代码的：独立验证同样要避开 */
	authors?: string[];
	/** 预风险 */
	risk: RiskLevel;
	/** 只用同模型那一档（校准用） */
	only?: "same";
	signal?: AbortSignal;
	/** 每次调用模型之前问一声还能不能花；不能就停，返回什么都不作数 */
	admit?: Admit;
	/** 验过的批次，按内容记：停下来之后再验时沿用 */
	batches?: Record<string, BatchVerdict>;
	/** 模型没有容量时说一声 */
	onCapacity?: (capacity: Capacity) => void;
}
export type VerifyFn = (request: VerifyRequest, meter: Meter) => Promise<VerifierReport>;

/** 看过问题、全部选项和样稿之后，说推荐项撤不撤得回（§4.4）；id 是哪个模型 */
export interface DecisionClearer { id: string; judge(question: DecisionQuestion, meter: Meter): Promise<boolean> }
/** 不可逆复核（技术方案 §6.4.2）：自己不抛错，没看成也给出写明原因的结论 */
export type ReviewIrreversibleFn = (request: { diffs: { repo: string; text: string; truncated: boolean }[]; commands: string[]; executorModel: string; authors?: string[]; goal: string; signal: AbortSignal; onCapacity?: (capacity: Capacity) => void; admit?: Admit; reviewed?: Record<string, ReviewedBatch> }, meter: Meter) => Promise<IrreversibleReview>;

/** 与 PolicyEngine 同形：可直接传入引擎实例 */
export interface CommandPolicy {
	evaluate(action: ActionDescriptor, ctx: PolicyContext): Verdict;
}

export interface AgentCatalog {
	/** 任务和项目都没指定时用它 */
	default: string;
	/**
	 * planModel：出计划用的模型，通常比执行用的强。
	 * remote：在隔离网关里或接入的机器上跑，那边没有记忆工具，L1 改为先批计划。
	 * tenantId：只有这个租户能用（它自己接进来的机器）；没有就是全部署的。读名单一律走 core.agents(tenantId)。
	 * offline：接入的机器这会儿没连着。名单可以是现算的（接入的机器随时来去），所以每次用都重新读
	 */
	list: { id: string; name: string; model?: string; planModel?: string; models?: string[]; remote?: boolean; kind?: string; offline?: boolean; tenantId?: string }[];
}

/** 返回 others 里与 content 不能同时照做的条目 id；花费经 meter 报给编排器 */
export type JudgeFn = (request: { content: string; others: { id: string; content: string }[] }, meter: Meter) => Promise<string[]>;

/** 每个任务里说过的几条修改意见，有没有同一件事在每个任务里都说过；有就各返回一条的编号，没有返回空 */
export type ThemeFn = (request: { tasks: { said: { id: number; text: string }[] }[] }, meter: Meter) => Promise<number[]>;

/** 过滤 agent：程序说不清的一步先由它看。抛错与超时都按问人处理 */
export interface TriageAgent {
	id: string;
	timeoutMs: number;
	judge(question: StepQuestion, meter: Meter, signal: AbortSignal): Promise<{ allow: boolean; reason: string }>;
}

export interface TnaAppOptions {
	db: TnaDb;
	tenants: TenantConfig[];
	executor: Executor;
	/** 只有一个固定执行端时的模型名；配了 agents 时由任务选的 agent 决定 */
	executorModel: string;
	agents?: AgentCatalog;
	deliverer: Deliverer;
	draft: DraftFn;
	/** 配了起草模型才有；没有就只看词表 */
	askRisk?: AskRiskFn;
	route: RouteFn;
	verify: VerifyFn;
	/** 不给就只靠规则认不可逆动作，审阅卡上标明 */
	reviewIrreversible?: ReviewIrreversibleFn;
	/** 不给就从不替人选：agent 的提问一直等人 */
	clearDecision?: DecisionClearer;
	/** 独立与同模型两档验证器都配了：同模型那档另行校准 */
	calibrateSameModel?: boolean;
	policy: CommandPolicy;
	slots?: number;
	interruptLimit?: number;
	/** 归属拿不准时每人每天最多问几次，超出后默认新建任务 */
	askLimit?: number;
	requireTwoPeople?: boolean;
	checkTimeoutMs?: number;
	/** 起草、归属、验证这类模型调用的总时限 */
	modelTimeoutMs?: number;
	/** 每次提交花多久故意改坏代码、看有没有检查发现；0 = 不做反证 */
	counterMs?: number;
	/** 开工前先在起点上跑一遍判据，本来就不过的先问人 */
	baseline?: boolean;
	maxSelfCheckRetries?: number;
	maxFormatRepairs?: number;
	sweepMs?: number;
	/** 执行端已把 AgentMemory 接成 agent 工具；没接时长条目直接装全文，不叫 agent 去展开 */
	agentTools?: boolean;
	/** 不给就只按字面找矛盾 */
	judge?: JudgeFn;
	/** 措辞不同的审阅意见是不是同一件事；不给就只按关键词归并 */
	sameTheme?: ThemeFn;
	/** 抽检怎么抽；不给就按库内私有种子算。只给测试用，配置文件里没有这一项 */
	sample?: (seed: string, taskId: string, rate: number) => boolean;
	/** 不给就按策略名单办 */
	triage?: TriageAgent;
	/** 冷启动导入：读一个仓库里的约定文档与工具配置 */
	readRepo?: ReadRepo;
	/** 运行前看一眼仓库里的说明文件：agent 自己读什么、导入过的规则还在不在。没有它就都照装 */
	repoCheckout?: (repo: string, sessionRef: string) => Pick<Checkout, "read" | "head"> | undefined;
	/** 仓库在本机的目录：认出人自己开的会话在哪个项目里 */
	repoSource?: (repo: string) => string | undefined;
	/** 采集截图、性能对比与文档；没有它就如实记成未验证 */
	evidence?: EvidenceCollector;
	/** `tna try` 的练习 */
	practice?: boolean;
}

type Optional = "askRisk" | "agents" | "evidence" | "judge" | "sameTheme" | "sample" | "triage" | "reviewIrreversible" | "clearDecision" | "repoCheckout" | "repoSource" | "calibrateSameModel" | "practice";
export type Settings = Required<Omit<TnaAppOptions, Optional>> & Pick<TnaAppOptions, Optional>;

export function withDefaults(options: TnaAppOptions): Settings {
	return {
		slots: 8, interruptLimit: 10, askLimit: 5, requireTwoPeople: false, checkTimeoutMs: 10 * 60_000, modelTimeoutMs: 120_000, counterMs: 60_000, baseline: true,
		maxSelfCheckRetries: 2, maxFormatRepairs: 2, sweepMs: 15_000, agentTools: false,
		readRepo: () => Promise.reject(new TnaError("unavailable", "没有配置仓库来源，无法扫描")),
		...options,
	};
}

/** 中止后执行端迟迟不给结果时，多久收回执行槽 */
export const ABORT_GRACE_MS = 30_000;
/** 等槽超过这么久的任务插到队首，避免低优先级任务饿死 */
export const STARVATION_MS = 10 * 60_000;
export const AGENT_DECISION_TIMEOUT_MIN = 30;
export const PLAN_TIMEOUT_MIN = 24 * 60;
/** agent 声明的外部等待最长这么久，之后交给人 */
export const MAX_WAIT_MS = 7 * 86_400_000;
/** 一个任务自己最多等这么多次：每次续跑都花钱 */
export const MAX_WAITS = 10;
/** 没说什么时候恢复时，隔多久再试（分钟），超出后按最后一档 */
export const CAPACITY_BACKOFF_MIN = [5, 10, 20, 40, 60];
/** 没说什么时候恢复的，连着被拒这么久就问人；验证途中最多也等这么久（比 5 小时的额度窗口长一点） */
export const CAPACITY_BLIND_MS = 6 * 3_600_000;
/** 说了恢复时间的，最长等这么久：最长的额度窗口是一周 */
export const CAPACITY_LONGEST_MS = 8 * 86_400_000;
/** 要等这么久以上，才换契约里的备选接着做 */
export const CAPACITY_SWITCH_MS = 30 * 60_000;
/** 同一任务连续接不回运行这么多次就停下来交给人 */
export const MAX_LOST_RUNS = 3;
/** 交付重试的退避（分钟），超出后按最后一档 */
export const DELIVERY_BACKOFF_MIN = [1, 5, 15, 60, 240];
export const MAX_COMMANDS_PER_TASK = 5000;
