/**
 * 接入的机器（技术方案 §6.5.2）：别的机器上跑着 `tna runner`，主动连过来领活，用它自己装的 agent 做。
 *
 * 这边只多出一个「在别处跑」的执行端：工作区的准备、事后复查、验收、交付都还在这台上，
 * 所以接入的 agent 能和本机 agent 接力、比稿、互相复核。开跑前把工作区的内容给过去，
 * 收工时把那边的内容收回来（runner-sync.ts）。
 *
 * 连接是那台机器发起的长轮询：它在路由器后面也连得上，这边不需要能找到它。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { TnaError } from "../db.ts";
import type { Executor, RunHandle, RunHooks, RunOutcome, RunSpec } from "../orchestrator/ports.ts";
import { ID, Store, type WorkspaceGit } from "../orchestrator/workspace-git.ts";
import { MAX_HISTORY_BYTES, SyncRepo } from "./runner-sync.ts";
import { type EventsReply, type PollReply, RUNNER_AGENT_ID, runnerAgentId, type RunnerAgent, type RunnerCommand, type RunnerEvent, type RunnerJob, type RunnerOutcome, type SyncPayload } from "./runner-types.ts";

export interface RunnerHubConfig {
	/** 名单与同步用的仓库放在这里，必须在工作区之外 */
	stateDir: string;
	workspaceRoot: string;
	repos: Record<string, { source?: string; setup?: string }>;
	/** 与本机执行端共用：快照取自同一份工作区 */
	git: () => WorkspaceGit;
	/** 一次轮询最多挂这么久 */
	pollMs?: number;
	/** 派出去的活这么久没被领走，就当那台机器没连着 */
	takeMs?: number;
	/** 手上有活的机器这么久没来问，就当它断开了 */
	silentMs?: number;
	now?: () => number;
}

/** 谁在连：同一个人的同一台设备是同一台机器 */
export interface RunnerCaller {
	key: string;
	tenantId: string;
	owner: string;
}

interface RunnerRecord {
	key: string;
	tenantId: string;
	owner: string;
	/** 名单里用的短名，也是存档的文件名 */
	id: string;
	machine: string;
	agents: RunnerAgent[];
	/** 等它下次来问时告诉它可以删的工作区 */
	release: string[];
}

interface Live {
	seenAt: number;
	/** 它挂着的那次轮询连接断了，之后还没再来过：不用等到超时就知道它不在了 */
	hungUp: boolean;
	polling: number;
	commands: RunnerCommand[];
	wake: Set<() => void>;
}

interface Job {
	spec: RunSpec;
	hooks: RunHooks;
	runner: RunnerRecord;
	payload: RunnerJob;
	state: "pending" | "running";
	since: number;
	/** 领走之后它又来问过几次 */
	polls: number;
	/** 下一个该收的事件序号 */
	next: number;
	/** 开跑时给过去的那个提交 */
	issued?: string;
	finish(outcome: RunOutcome): void;
}

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "machine";
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** 刚重启时还没接回的运行不算「不认」：先让它们接回来 */
const RESUME_GRACE_MS = 60_000;
const FINISHED_KEPT_MS = 60 * 60_000;

export class RunnerHub implements Executor {
	readonly #config: RunnerHubConfig;
	readonly #store: Store;
	readonly #records = new Map<string, RunnerRecord>();
	readonly #live = new Map<string, Live>();
	readonly #jobs = new Map<string, Job>();
	/** 最近结束的运行：迟到的事件和结果据此回「不认了」 */
	readonly #finished = new Map<string, number>();
	readonly #started: number;
	readonly #timer: NodeJS.Timeout;
	#closed = false;

	constructor(config: RunnerHubConfig) {
		this.#config = config;
		this.#store = new Store(config.stateDir);
		this.#started = this.#now();
		const dir = join(config.stateDir, "runners");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as RunnerRecord;
			this.#records.set(record.key, record);
		}
		// 上次没发完就停了的历史文件
		rmSync(join(config.stateDir, "tmp"), { recursive: true, force: true });
		this.#timer = setInterval(() => this.#sweep(), 1000);
		this.#timer.unref();
	}

	#now(): number {
		return (this.#config.now ?? Date.now)();
	}

	get pollMs(): number {
		return this.#config.pollMs ?? 20_000;
	}

	#liveOf(record: RunnerRecord): Live {
		let live = this.#live.get(record.key);
		if (!live) this.#live.set(record.key, live = { seenAt: 0, hungUp: false, polling: 0, commands: [], wake: new Set() });
		return live;
	}

	#online(record: RunnerRecord): boolean {
		const live = this.#live.get(record.key);
		return live !== undefined && (live.polling > 0 || (!live.hungUp && this.#now() - live.seenAt < this.pollMs + 10_000));
	}

	#wake(record: RunnerRecord): void {
		for (const wake of this.#liveOf(record).wake) wake();
	}

	#save(record: RunnerRecord): void {
		this.#store.write("runners", record.id, record);
	}

	#agent(agentId: string): { record: RunnerRecord; agent: RunnerAgent } | undefined {
		for (const record of this.#records.values()) {
			const agent = record.agents.find((a) => runnerAgentId(a.id, record.id) === agentId);
			if (agent) return { record, agent };
		}
		return undefined;
	}

	// ───────────────────────────── 名单 ─────────────────────────────

	serves(agentId: string): boolean {
		return this.#agent(agentId) !== undefined;
	}

	/** 接入的 agent，写进可选的 agent 名单；那台机器没连着的带 offline */
	catalog(): { id: string; name: string; kind: string; model?: string; planModel?: string; models?: string[]; remote: true; offline?: true }[] {
		return [...this.#records.values()].flatMap((record) => record.agents.map(({ id, name, kind, model, planModel, models }) => ({
			id: runnerAgentId(id, record.id), name: `${name} @ ${record.machine}`, kind,
			...(model ? { model } : {}), ...(planModel ? { planModel } : {}), ...(models?.length ? { models } : {}),
			remote: true as const, ...(this.#online(record) ? {} : { offline: true as const }),
		})));
	}

	hello(caller: RunnerCaller, input: { machine: string; agents: RunnerAgent[] }): { runner: string; agents: { id: string; name: string }[]; pollMs: number } {
		const agents = input.agents.filter((a, i, all) => RUNNER_AGENT_ID.test(a.id) && all.findIndex((b) => b.id === a.id) === i);
		if (!agents.length) throw new TnaError("invalid_input", "这台机器上没有能用的 agent");
		let record = this.#records.get(caller.key);
		if (!record) {
			const base = slug(input.machine);
			const taken = new Set([...this.#records.values()].map((r) => r.id));
			let id = base;
			for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 21)}-${n}`;
			record = { key: caller.key, tenantId: caller.tenantId, owner: caller.owner, id, machine: input.machine, agents: [], release: [] };
			this.#records.set(caller.key, record);
		}
		record.machine = input.machine;
		record.agents = agents;
		this.#save(record);
		Object.assign(this.#liveOf(record), { seenAt: this.#now(), hungUp: false });
		return { runner: record.id, agents: agents.map((a) => ({ id: runnerAgentId(a.id, record.id), name: a.name })), pollMs: this.pollMs };
	}

	/** 这台机器不再接活：从名单里拿掉，手上的活算丢了 */
	leave(caller: RunnerCaller): { left: boolean } {
		const record = this.#records.get(caller.key);
		if (!record) return { left: false };
		for (const job of this.#jobs.values()) if (job.runner === record) job.finish({ kind: "lost", reason: `${record.machine} 不再接活了` });
		this.#records.delete(caller.key);
		this.#wake(record);
		this.#live.delete(caller.key);
		rmSync(join(this.#config.stateDir, "runners", `${record.id}.json`), { force: true });
		return { left: true };
	}

	#must(caller: RunnerCaller): RunnerRecord {
		const record = this.#records.get(caller.key);
		// 名单里没有它（这边换过数据目录，或它被拿掉了）：让它重新报到
		if (!record) throw new TnaError("not_found", "这台机器还没有接进来，先报到");
		return record;
	}

	// ───────────────────────────── 那台机器来问 ─────────────────────────────

	/** hungUp：那边的连接断了就触发（进程退了、网断了） */
	async poll(caller: RunnerCaller, running: readonly string[], waitMs = this.pollMs, hungUp?: AbortSignal): Promise<PollReply> {
		const record = this.#must(caller);
		const live = this.#liveOf(record);
		live.seenAt = this.#now();
		live.hungUp = false;
		live.polling++;
		try {
			let reply = this.#collect(record, live, running);
			if (reply || this.#closed) return reply ?? { jobs: [], commands: [], release: [], gone: [] };
			await new Promise<void>((done) => {
				const wake = () => {
					clearTimeout(timer);
					live.wake.delete(wake);
					hungUp?.removeEventListener("abort", wake);
					done();
				};
				const timer = setTimeout(wake, Math.min(waitMs, this.pollMs));
				live.wake.add(wake);
				hungUp?.addEventListener("abort", wake, { once: true });
			});
			reply = this.#records.get(caller.key) === record ? this.#collect(record, live, running) : undefined;
			return reply ?? { jobs: [], commands: [], release: [], gone: [] };
		} finally {
			live.polling--;
			live.seenAt = this.#now();
			if (hungUp?.aborted && live.polling === 0) live.hungUp = true;
		}
	}

	#collect(record: RunnerRecord, live: Live, running: readonly string[]): PollReply | undefined {
		const known = new Set(running);
		const jobs: RunnerJob[] = [];
		for (const job of [...this.#jobs.values()]) {
			if (job.runner !== record) continue;
			const { runId } = job.spec;
			if (job.state === "pending") {
				// 这边重启过、那边还在跑：接回去，不重发
				if (!known.has(runId)) jobs.push(job.payload);
				job.state = "running";
				job.since = this.#now();
			} else if (known.has(runId)) job.polls++;
			// 给出去了它却不认得，也从没为它来要过东西：上次的回复它没收到，再给一次
			else if (job.issued === undefined && job.next === 0) jobs.push(job.payload);
			// 做到一半再来问却不认得它：那边的进程重启了
			else if (job.polls++ > 0) job.finish({ kind: "lost", reason: `${record.machine} 上的运行不见了（那边重启过）` });
		}
		const now = this.#now();
		const gone = running.filter((runId) => {
			const job = this.#jobs.get(runId);
			if (job) return job.runner !== record;
			return !this.#closed && (this.#finished.has(runId) || now - this.#started > RESUME_GRACE_MS);
		});
		const commands = live.commands.splice(0);
		const release = record.release.splice(0);
		if (release.length) this.#save(record);
		return jobs.length || commands.length || release.length || gone.length ? { jobs, commands, release, gone } : undefined;
	}

	#jobOf(caller: RunnerCaller, runId: string): Job | "retry" | undefined {
		const record = this.#must(caller);
		const live = this.#liveOf(record);
		live.seenAt = this.#now();
		live.hungUp = false;
		const job = this.#jobs.get(runId);
		if (job) return job.runner === record ? job : undefined;
		// 正在关：这次运行重启之后会接回来，让那边先等着
		return this.#closed || (!this.#finished.has(runId) && this.#now() - this.#started <= RESUME_GRACE_MS) ? "retry" : undefined;
	}

	#sync(sessionRef: string): Promise<SyncRepo> {
		return new SyncRepo(join(this.#config.stateDir, "sync", `${sessionRef}.git`)).ensure();
	}

	/** 开跑前：把工作区现在的内容给那台机器。have = 它手上这个会话最新的提交 */
	async workspace(caller: RunnerCaller, runId: string, have?: string): Promise<SyncPayload> {
		const job = this.#jobOf(caller, runId);
		if (!job || job === "retry") throw new TnaError("not_found", "没有这次运行，或者它已经结束了");
		const { sessionRef } = job.spec;
		try {
			const sync = await this.#sync(sessionRef);
			const tree = await this.#config.git().withSnapshot(sessionRef, (snapshot) => snapshot.keep(sync.dir));
			const base = await sync.has(have) ? have : undefined;
			const commit = await sync.wrap(tree, base);
			const bundle = await sync.bundle(commit, base);
			job.issued = commit;
			const head = this.#config.git().session(sessionRef).base;
			return { commit, ...(base ? { base } : {}), bundle: bundle.toString("base64"), ...(head ? { head } : {}) };
		} catch (err) {
			job.finish({ kind: "failed", reason: `没能把工作区给 ${job.runner.machine}：${errorText(err)}` });
			throw err;
		}
	}

	/**
	 * 工作区的起点提交连同历史，做成一个文件给那台机器下载：它那边的工作区才有 git 历史，和这边的一样。
	 * have = 它已经有的提交。undefined = 不用给（起点是空仓库，或它已经有了）。发完由调用方删掉文件。
	 * 做不出来只是这次没有历史，活照做，所以不在这里结束运行。
	 */
	async history(caller: RunnerCaller, runId: string, have: readonly string[]): Promise<{ file: string; size: number } | undefined> {
		const job = this.#jobOf(caller, runId);
		if (!job || job === "retry") throw new TnaError("not_found", "没有这次运行，或者它已经结束了");
		const dir = join(this.#config.stateDir, "tmp");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// 请求超时之后才做完的那些，没人来取
		for (const name of readdirSync(dir)) if (this.#now() - statSync(join(dir, name)).mtimeMs > 3600_000) rmSync(join(dir, name), { force: true });
		const file = join(dir, `history-${randomBytes(8).toString("hex")}.bundle`);
		try {
			const made = await this.#config.git().baseBundle(job.spec.sessionRef, file, have);
			if (!made?.sent) return undefined;
			const { size } = statSync(file);
			if (size > MAX_HISTORY_BYTES) throw new TnaError("unavailable", `仓库的历史有 ${Math.ceil(size / 1024 / 1024)} MB，超过能给接入的机器的 ${MAX_HISTORY_BYTES / 1024 / 1024} MB`);
			return { file, size };
		} catch (err) {
			rmSync(file, { force: true });
			throw err;
		}
	}

	events(caller: RunnerCaller, runId: string, seq: number, events: readonly RunnerEvent[]): EventsReply {
		const job = this.#jobOf(caller, runId);
		if (job === "retry") return { retry: true };
		if (!job) return { gone: true };
		// 重发的那一段已经记过；这边重启过就从它发来的地方接着收
		const skip = Math.max(0, job.next - seq);
		job.next = Math.max(job.next, seq + events.length);
		const { hooks } = job;
		try {
			for (const event of events.slice(skip)) {
				if (event.kind === "usage") hooks.onUsage(event.usage);
				else if (event.kind === "command") hooks.onCommand(event.command);
				else if (event.kind === "denied") hooks.onToolDenied(event.denial);
				else if (event.kind === "approval") hooks.onApproval(event.request);
				else if (event.kind === "progress") hooks.onProgress(event.text);
				else if (event.kind === "effect") hooks.onEffect?.(event.effect);
				else hooks.onStep?.(event.step);
			}
		} catch (err) {
			// 记不下来的运行不能继续跑
			this.#command(job.runner, { runId, kind: "abort" });
			job.finish({ kind: "failed", reason: `记录运行失败：${errorText(err)}` });
			return { gone: true };
		}
		return {};
	}

	/** 收工：先把那边的内容收进工作区，再报结果。哪种结果都收：做了一半的改动也留着 */
	async result(caller: RunnerCaller, runId: string, outcome: RunnerOutcome, workspace?: SyncPayload): Promise<EventsReply> {
		const job = this.#jobOf(caller, runId);
		if (job === "retry") return { retry: true };
		if (!job) return { gone: true };
		const { sessionRef } = job.spec;
		let final: RunOutcome = outcome;
		if (workspace) {
			try {
				const sync = await this.#sync(sessionRef);
				await sync.accept(Buffer.from(workspace.bundle, "base64"), workspace.commit, workspace.base);
				await sync.checkout(join(this.#config.workspaceRoot, sessionRef), workspace.commit, job.issued ?? workspace.base);
			} catch (err) {
				final = { kind: "failed", reason: `没能把 ${job.runner.machine} 上的改动收回来：${errorText(err)}` };
			}
		}
		job.finish(final);
		return {};
	}

	#command(record: RunnerRecord, command: RunnerCommand): void {
		this.#liveOf(record).commands.push(command);
		this.#wake(record);
	}

	#sweep(): void {
		const now = this.#now();
		for (const [runId, at] of this.#finished) if (now - at > FINISHED_KEPT_MS) this.#finished.delete(runId);
		for (const job of [...this.#jobs.values()]) {
			const { machine } = job.runner;
			if (job.state === "pending" && now - job.since > (this.#config.takeMs ?? 30_000)) job.finish({ kind: "failed", reason: `${machine} 没连着：在那台机器上运行 tna runner，再重试` });
			else if (job.state === "running" && !this.#online(job.runner) && now - this.#liveOf(job.runner).seenAt > (this.#config.silentMs ?? 60_000)) job.finish({ kind: "lost", reason: `${machine} 断开了` });
		}
	}

	// ───────────────────────────── 执行端 ─────────────────────────────

	start(spec: RunSpec, hooks: RunHooks): RunHandle {
		const existing = this.#jobs.get(spec.runId);
		const found = this.#agent(spec.agent ?? "");
		const refused = this.#closed ? "执行器已关闭" : existing ? "这次运行已经派出去了" : !found ? `没有这个接入的 agent：${spec.agent}` : found.record.tenantId !== spec.tenantId ? `${found.record.machine} 不是这个团队接进来的` : undefined;
		if (refused || !found) {
			return {
				result: Promise.resolve({ kind: "failed", reason: refused! }),
				resolveApproval: () => Promise.reject(new TnaError("conflict", refused!)),
				abort: () => Promise.resolve(),
			};
		}
		const { record, agent } = found;
		const setup = this.#config.repos[spec.repo]?.setup;
		let settle!: (outcome: RunOutcome) => void;
		const result = new Promise<RunOutcome>((done) => { settle = done; });
		const job: Job = {
			spec, hooks, runner: record, state: "pending", since: this.#now(), polls: 0, next: 0,
			payload: {
				runId: spec.runId, sessionRef: spec.sessionRef, tenantId: spec.tenantId, taskId: spec.taskId, repo: spec.repo, prompt: spec.prompt, agent: agent.id,
				...(spec.agentModel ? { agentModel: spec.agentModel } : {}), ...(spec.readOnly ? { readOnly: true } : {}), ...(spec.stepApproval ? { stepApproval: true } : {}),
				...(spec.maxCostUsd === undefined ? {} : { maxCostUsd: spec.maxCostUsd }), ...(spec.ran?.length ? { ran: [...spec.ran] } : {}),
				...(spec.freshConversation ? { freshConversation: true } : {}), ...(spec.approvers?.length ? { approvers: [...spec.approvers] } : {}), ...(setup ? { setup } : {}),
			},
			finish: (outcome) => {
				if (this.#jobs.get(spec.runId) !== job) return;
				this.#jobs.delete(spec.runId);
				// 关掉时只是这边不等了，那边还在做：不记成结束，迟到的事件才不会被回「不认了」
				if (!this.#closed) this.#finished.set(spec.runId, this.#now());
				settle(outcome);
			},
		};
		this.#jobs.set(spec.runId, job);
		// 记下这个会话在哪台机器上有工作区：任务结束时让它删掉
		this.#store.write("runner-sessions", spec.sessionRef, { runners: [...new Set([...(this.#store.read<{ runners: string[] }>("runner-sessions", spec.sessionRef)?.runners ?? []), record.key])] });
		try {
			if (!this.#online(record)) hooks.onProgress(`等 ${record.machine} 连上来`);
		} catch (err) {
			job.finish({ kind: "failed", reason: `记录运行失败：${errorText(err)}` });
		}
		this.#wake(record);
		return {
			result,
			resolveApproval: async (approvalId, allow, actor) => {
				if (this.#jobs.get(spec.runId) !== job) throw new TnaError("conflict", "运行已经结束");
				this.#command(record, { runId: spec.runId, kind: "approval", approvalId, allow, actor });
			},
			abort: async () => {
				if (job.state === "pending") return job.finish({ kind: "aborted" });
				if (this.#jobs.get(spec.runId) === job) this.#command(record, { runId: spec.runId, kind: "abort" });
			},
		};
	}

	/** 验收命令与 diff 都在这台的工作区里做，由本机执行端负责；这里用不上 */
	exec(): Promise<never> {
		return Promise.reject(new TnaError("unavailable", "接入的机器不跑验收命令"));
	}

	diff(): Promise<never> {
		return Promise.reject(new TnaError("unavailable", "改动从这台的工作区里看"));
	}

	async release(sessionRef: string): Promise<void> {
		if (!ID.test(sessionRef)) return;
		const known = this.#store.read<{ runners: string[] }>("runner-sessions", sessionRef);
		for (const key of known?.runners ?? []) {
			const record = this.#records.get(key);
			if (!record) continue;
			record.release = [...new Set([...record.release, sessionRef])].slice(-500);
			this.#save(record);
			this.#wake(record);
		}
		rmSync(join(this.#config.stateDir, "sync", `${sessionRef}.git`), { recursive: true, force: true });
		rmSync(join(this.#config.stateDir, "runner-sessions", `${sessionRef}.json`), { force: true });
	}

	async close(): Promise<void> {
		this.#closed = true;
		clearInterval(this.#timer);
		// 那边的运行还在继续；这边只是不等了，重启后凭同一个 runId 接回
		for (const job of [...this.#jobs.values()]) job.finish({ kind: "lost", reason: "执行器已关闭" });
		for (const record of this.#records.values()) this.#wake(record);
	}
}
