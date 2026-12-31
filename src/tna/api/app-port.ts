import type { MemoryInput } from "../memory/gate.ts";
import type { MemoryService } from "../memory/service.ts";
import type { TnaCommands } from "../orchestrator/commands.ts";
import type { Learning } from "../orchestrator/learning.ts";
import type { SessionInput, SessionMemory } from "../orchestrator/session-memory.ts";
import type { SessionReport } from "../orchestrator/session-notes.ts";
import type { AutonomyService } from "../review/autonomy.ts";
import type { FocusStore } from "../review/focus.ts";
import type { PaceMonitor } from "../review/pace.ts";
import type { TaskService } from "../task/service.ts";
import type { TaskStore } from "../task/store.ts";
import type { TraceStore } from "../trace/store.ts";
import type { Ctx, InboxItem, MemoryEntry } from "../types.ts";

/** API 层依赖的编排器形状；TnaApp 实现它。只声明类型，避免依赖具体实现 */
export interface TnaAppPort extends TnaCommands {
	readonly tasks: TaskService;
	readonly store: TaskStore;
	readonly memory: MemoryService;
	readonly autonomy: AutonomyService;
	readonly pace: PaceMonitor;
	readonly trace: TraceStore;
	readonly focus: FocusStore;
	/** 管理员定的每人每日打断上限 */
	readonly interruptLimit: number;
	/** 没有它就不提供导入、模板、技能、策略与校准那一组接口 */
	readonly learning?: Learning;
	sessionMemory(ctx: Ctx, input: SessionInput): SessionMemory;
	reportSession(ctx: Ctx, input: SessionReport): { id?: string };
	dismissSession(ctx: Ctx, id: string): { ok: true };
	/** 不由任务事件引起的收件箱变化（人自己开的会话报上来的） */
	onInboxNotice(fn: (ctx: Ctx, item?: { id: string }) => void): () => void;
	rejectMemory(ctx: Ctx, memoryId: string): { memory: MemoryEntry; rerun: boolean };
	restoreMemory(ctx: Ctx, memoryId: string): { memory: MemoryEntry };
	pinMemory(ctx: Ctx, memoryId: string, taskType: string, on: boolean): { memory: MemoryEntry; ask?: string };
	answerAsk(ctx: Ctx, askId: string, accept: boolean): { memory: MemoryEntry; rerun: boolean; recall?: string };
	eraseMyMemories(ctx: Ctx, confirm: string): { memories: number; proposals: number; themes: number; left: { count: number; ask: string[]; note: string } };
	confirmMemory(ctx: Ctx, memoryId: string): { memory: MemoryEntry; superseded?: string; rerun: boolean };
	writeMemory(ctx: Ctx, input: MemoryInput): { memory: MemoryEntry; superseded?: string; rerun: boolean };
}
