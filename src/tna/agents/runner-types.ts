/** 接入的机器（tna runner）与常开的那台之间说的话。两边都按这里的上限截断与校验。 */
import type { ApprovalRequest, Capacity, RunStep, ToolDenial, Usage } from "../orchestrator/ports.ts";
import type { AgentKind } from "./types.ts";

/** 接入的机器报上来的 agent：id 是它在那台机器上的名字 */
export interface RunnerAgent {
	id: string;
	name: string;
	kind: AgentKind;
	model?: string;
	planModel?: string;
	models?: string[];
}

export const RUNNER_AGENT_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
/** 在可选的 agent 名单里叫什么：机器名在后，一眼看得出不在这台上 */
export const runnerAgentId = (agent: string, machine: string): string => `${agent}-at-${machine}`;
export const looksLikeRunnerAgent = (id: string): boolean => /^[a-z0-9-]+-at-[a-z0-9-]+$/.test(id);

export interface RunnerJob {
	runId: string;
	sessionRef: string;
	tenantId: string;
	taskId: string;
	repo: string;
	prompt: string;
	/** 那台机器上的 agent 名字 */
	agent: string;
	agentModel?: string;
	readOnly?: boolean;
	noWeb?: true;
	stepApproval?: boolean;
	maxCostUsd?: number;
	ran?: string[];
	freshConversation?: true;
	approvers?: string[];
	/** 工作区第一次建好时跑一次（装依赖之类），来自常开那台的配置 */
	setup?: string;
}

export type RunnerEvent =
	| { kind: "usage"; usage: Usage }
	| { kind: "command"; command: string }
	| { kind: "denied"; denial: ToolDenial }
	| { kind: "approval"; request: ApprovalRequest }
	| { kind: "progress"; text: string }
	| { kind: "effect"; effect: { callId: string; action: string; command: boolean; ok?: boolean } }
	| { kind: "step"; step: RunStep };

/** id：收到之后在下一次来问时带回来，这边才不再给。回应在路上丢了就会再给一次，所以两种都可以重复执行 */
export type RunnerCommand = { id: string; runId: string } & (
	| { kind: "abort" }
	| { kind: "approval"; approvalId: string; allow: boolean; actor: string }
);

export interface PollInput {
	/** 那边正在跑的运行 */
	running: readonly string[];
	/** 已经照做的命令 */
	acked?: readonly string[];
	/** 已经删掉工作区的会话 */
	released?: readonly string[];
}

export interface PollReply {
	jobs: RunnerJob[];
	commands: RunnerCommand[];
	/** 这些任务结束了，那台机器上的工作区可以删了 */
	release: string[];
	/** 那台机器说还在跑、这边已经不认的运行：停掉 */
	gone: string[];
}

export interface SyncPayload {
	/** 对方已有的提交；不给 = bundle 里是完整的一份 */
	base?: string;
	commit: string;
	/** base64 的 git bundle */
	bundle: string;
	/** 只在给那台机器时有：工作区的起点提交。那边新建工作区时停在它上面，历史另外下载 */
	head?: string;
}

/** 交回来的改动：内容先用 upload 分块传好，这里只说是哪一份 */
export interface Handback { base?: string; commit: string; size: number }

/** gone = 这次运行这边已经不认了；retry = 这边刚重启，还没接回这次运行，过一会儿再发 */
export interface EventsReply { gone?: true; retry?: true }
/** size = 这一份已经收到这么多，从这里接着传 */
export interface UploadReply extends EventsReply { size?: number }
/** resend = 改动没收全（这边重启过），从头传一遍再报；rejected = 改动收不进来，运行按失败记了，那边自己留一份 */
export interface ResultReply extends EventsReply { resend?: true; rejected?: true }

/** 那台机器上的会话没了不等于这边的没了：不带 sessionGone，重开时从头同步一份过去 */
export type RunnerOutcome = { kind: "completed"; finalText: string } | { kind: "aborted" } | { kind: "lost"; reason: string } | { kind: "failed"; reason: string; capacity?: Capacity };

/** 一块不超过这么多：每秒 20 KB 的上行也能在一个请求的时限内传完 */
export const MAX_PART_BYTES = 256 * 1024;

export const LIMITS = { command: 16_000, path: 4096, name: 200, text: 8_000, reason: 2_000, finalText: 1_000_000, events: 500 } as const;
