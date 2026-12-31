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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditInput } from "../../audit/log.ts";
import { TnaError } from "../db.ts";
import type { Executor, RunHandle, RunHooks, RunOutcome, RunSpec } from "../orchestrator/ports.ts";
import { ID, Store, type WorkspaceGit } from "../orchestrator/workspace-git.ts";
import { MAX_BUNDLE_BYTES, MAX_HISTORY_BYTES, SyncRepo } from "./runner-sync.ts";
import { type EventsReply, type Handback, type PollInput, type PollReply, type ResultReply, RUNNER_AGENT_ID, runnerAgentId, type RunnerAgent, type RunnerCommand, type RunnerEvent, type RunnerJob, type RunnerOutcome, type SyncPayload, type UploadReply } from "./runner-types.ts";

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
	/** 这台机器的凭证还有没有效；没效了就从名单里拿掉，手上的活算丢了 */
	usable?: (key: string) => boolean;
	/** 那台机器上每一步做了什么、谁批的，和本机 agent 记在同一条审计链上 */
	audit?: { append(entry: AuditInput): unknown };
	now?: () => number;
}

/** 谁在连：每台机器有自己的凭证，key 就是它的设备编号 */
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
	/** 可以删的工作区。它说删掉了才划掉 */
	release: string[];
	/** 要它做的事。它说收到了才划掉：回应会在路上丢，这边也会重启 */
	commands: RunnerCommand[];
}

interface Live {
	seenAt: number;
	/** 它挂着的那次轮询连接断了，之后还没再来过：不用等到超时就知道它不在了 */
	hungUp: boolean;
	polling: number;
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
	/** 已经收到的那一段改动 */
	upload?: { commit: string; file: string; size: number };
	/** 正在把改动收进工作区。同一次运行只收一份，收完之前运行不算结束 */
	delivering?: Promise<ResultReply>;
	/** 收的过程中运行在别处被判失败了：收完按它算 */
	overruled?: RunOutcome;
	/** 改动收下了（或者本来就没有要收的） */
	delivered?: true;
	finish(outcome: RunOutcome): void;
}

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "machine";
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** 刚重启时还没接回的运行不算「不认」：先让它们接回来 */
const RESUME_GRACE_MS = 60_000;
const FINISHED_KEPT_MS = 60 * 60_000;
const TEMP_KEPT_MS = 60 * 60_000;
const NOTHING: PollReply = { jobs: [], commands: [], release: [], gone: [] };

export class RunnerHub implements Executor {
	readonly #config: RunnerHubConfig;
	readonly #store: Store;
	readonly #records = new Map<string, RunnerRecord>();
	readonly #live = new Map<string, Live>();
	readonly #jobs = new Map<string, Job>();
	/** 最近结束的运行：迟到的事件和结果据此回「不认了」。delivered = 改动收下了，只是回应可能没送到 */
	readonly #finished = new Map<string, { tenantId: string; at: number; delivered: boolean }>();
	/** 同一个会话的同步仓库和工作区一次只有一处在动 */
	readonly #busy = new Map<string, Promise<unknown>>();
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
		// 上次没发完的历史、没收完的改动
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
		if (!live) this.#live.set(record.key, live = { seenAt: 0, hungUp: false, polling: 0, wake: new Set() });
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
	catalog(): { id: string; tenantId: string; name: string; kind: string; model?: string; planModel?: string; models?: string[]; remote: true; offline?: true }[] {
		return [...this.#records.values()].flatMap((record) => record.agents.map(({ id, name, kind, model, planModel, models }) => ({
			id: runnerAgentId(id, record.id), tenantId: record.tenantId, name: `${name} @ ${record.machine}`, kind,
			...(model ? { model } : {}), ...(planModel ? { planModel } : {}), ...(models?.length ? { models } : {}),
			remote: true as const, ...(this.#online(record) ? {} : { offline: true as const }),
		})));
	}

	hello(caller: RunnerCaller, input: { machine: string; agents: RunnerAgent[] }): { runner: string; agents: { id: string; name: string }[]; pollMs: number } {
		const agents = input.agents.filter((a, i, all) => RUNNER_AGENT_ID.test(a.id) && all.findIndex((b) => b.id === a.id) === i);
		if (!agents.length) throw new TnaError("invalid_input", "这台机器上没有能用的 agent");
		this.#prune();
		let record = this.#records.get(caller.key);
		if (!record) {
			const base = slug(input.machine);
			const taken = new Set([...this.#records.values()].map((r) => r.id));
			let id = base;
			for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 21)}-${n}`;
			record = { key: caller.key, tenantId: caller.tenantId, owner: caller.owner, id, machine: input.machine, agents: [], release: [], commands: [] };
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
		if (record) this.#drop(record);
		return { left: record !== undefined };
	}

	#drop(record: RunnerRecord): void {
		// 正在收改动的那次让它收完：半份改动比没有更糟
		for (const job of [...this.#jobs.values()]) if (job.runner === record && !job.delivering) job.finish({ kind: "lost", reason: `${record.machine} 不再接活了` });
		this.#records.delete(record.key);
		this.#wake(record);
		this.#live.delete(record.key);
		rmSync(join(this.#config.stateDir, "runners", `${record.id}.json`), { force: true });
	}

	/** 设备被移除、过期，或接它进来的那台被移除：机器跟着离开名单 */
	#prune(): void {
		const { usable } = this.#config;
		if (usable) for (const record of [...this.#records.values()]) if (!usable(record.key)) this.#drop(record);
	}

	#must(caller: RunnerCaller): RunnerRecord {
		const record = this.#records.get(caller.key);
		// 名单里没有它（这边换过数据目录，或它被拿掉了）：让它重新报到
		if (!record) throw new TnaError("not_found", "这台机器还没有接进来，先报到");
		return record;
	}

	// ───────────────────────────── 那台机器来问 ─────────────────────────────

	/** hungUp：那边的连接断了就触发（进程退了、网断了） */
	async poll(caller: RunnerCaller, input: PollInput, waitMs = this.pollMs, hungUp?: AbortSignal): Promise<PollReply> {
		const record = this.#must(caller);
		const { running, acked = [], released = [] } = input;
		if (acked.length || released.length) {
			record.commands = record.commands.filter((c) => !acked.includes(c.id));
			record.release = record.release.filter((ref) => !released.includes(ref));
			this.#save(record);
		}
		const live = this.#liveOf(record);
		live.seenAt = this.#now();
		live.hungUp = false;
		live.polling++;
		try {
			let reply = this.#collect(record, running);
			if (reply || this.#closed) return reply ?? NOTHING;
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
			// 挂着的时候可能被移除了、连接也可能断了：活只给还能收到它的那一头
			this.#prune();
			reply = this.#records.get(caller.key) === record && !hungUp?.aborted ? this.#collect(record, running) : undefined;
			return reply ?? NOTHING;
		} finally {
			live.polling--;
			live.seenAt = this.#now();
			if (hungUp?.aborted && live.polling === 0) live.hungUp = true;
		}
	}

	#collect(record: RunnerRecord, running: readonly string[]): PollReply | undefined {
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
			else if (!job.delivering && job.polls++ > 0) job.finish({ kind: "lost", reason: `${record.machine} 上的运行不见了（那边重启过）` });
		}
		const now = this.#now();
		const gone = running.filter((runId) => {
			const job = this.#jobs.get(runId);
			// 别的租户的运行当作没有：否则从回答里看得出它在不在跑
			if (job && job.spec.tenantId === record.tenantId) return job.runner !== record;
			return !this.#closed && (this.#over(record, runId) !== undefined || now - this.#started > RESUME_GRACE_MS);
		});
		const commands = record.commands.slice(0, 200);
		const release = record.release.slice(0, 200);
		return jobs.length || commands.length || release.length || gone.length ? { jobs, commands, release, gone } : undefined;
	}

	#jobOf(caller: RunnerCaller, runId: string): Job | "retry" | undefined {
		const record = this.#must(caller);
		const live = this.#liveOf(record);
		live.seenAt = this.#now();
		live.hungUp = false;
		const job = this.#jobs.get(runId);
		if (job && job.spec.tenantId === record.tenantId) return job.runner === record ? job : undefined;
		// 正在关：这次运行重启之后会接回来，让那边先等着
		return this.#closed || (!this.#over(record, runId) && this.#now() - this.#started <= RESUME_GRACE_MS) ? "retry" : undefined;
	}

	/** 最近结束的运行，只认自己租户的 */
	#over(record: RunnerRecord, runId: string): { delivered: boolean } | undefined {
		const done = this.#finished.get(runId);
		return done?.tenantId === record.tenantId ? done : undefined;
	}

	/** 排队：前一个做完才轮到 */
	#alone<T>(sessionRef: string, work: () => Promise<T>): Promise<T> {
		const mine = (this.#busy.get(sessionRef) ?? Promise.resolve()).then(work);
		const settled = mine.then(() => undefined, () => undefined).then(() => {
			if (this.#busy.get(sessionRef) === settled) this.#busy.delete(sessionRef);
		});
		this.#busy.set(sessionRef, settled);
		return mine;
	}

	#sync(sessionRef: string): Promise<SyncRepo> {
		return new SyncRepo(join(this.#config.stateDir, "sync", `${sessionRef}.git`)).ensure();
	}

	/** 开跑前：把工作区现在的内容给那台机器。have = 它手上这个会话最新的提交 */
	async workspace(caller: RunnerCaller, runId: string, have?: string): Promise<SyncPayload> {
		const job = this.#jobOf(caller, runId);
		if (!job || job === "retry") throw new TnaError("not_found", "没有这次运行，或者它已经结束了");
		const { sessionRef } = job.spec;
		return this.#alone(sessionRef, async () => {
			if (this.#jobs.get(runId) !== job || job.delivering) throw new TnaError("not_found", "没有这次运行，或者它已经结束了");
			return this.#snapshot(job, have);
		});
	}

	async #snapshot(job: Job, have: string | undefined): Promise<SyncPayload> {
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
		const file = this.#temp("history");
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

	#temp(kind: string): string {
		const dir = join(this.#config.stateDir, "tmp");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// 请求超时之后才做完的那些，没人来取
		for (const name of readdirSync(dir)) if (Date.now() - statSync(join(dir, name)).mtimeMs > TEMP_KEPT_MS) rmSync(join(dir, name), { force: true });
		return join(dir, `${kind}-${randomBytes(8).toString("hex")}.bundle`);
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
				this.#note(job, event);
				if (event.kind === "usage") hooks.onUsage(event.usage);
				else if (event.kind === "command") hooks.onCommand(event.command);
				else if (event.kind === "denied") hooks.onToolDenied(event.denial);
				else if (event.kind === "approval") hooks.onApproval(event.request);
				else if (event.kind === "progress") hooks.onProgress(event.text);
				else if (event.kind === "effect") hooks.onEffect?.(event.effect);
				else hooks.onStep?.(event.step);
			}
		} catch (err) {
			// 记不下来的运行不能继续跑：那边看到「不认了」就停
			job.finish({ kind: "failed", reason: `记录运行失败：${errorText(err)}` });
			return { gone: true };
		}
		return {};
	}

	/** 那边每一步报上来就记进审计。抛错 = 留不下痕，由调用方停掉这次运行 */
	#note(job: Job, event: RunnerEvent): void {
		const log = (entry: Omit<AuditInput, "sessionId" | "actor" | "repo" | "team">) => this.#audit(job, entry);
		if (event.kind === "approval") {
			const { summary, command, path } = event.request;
			log({ kind: "approval.request", callId: event.request.approvalId, summary: summary.slice(0, 300), ...(command ? { command } : {}), ...(path ? { path } : {}) });
		}
		if (event.kind !== "step") return;
		const { step } = event;
		if (step.kind === "denied") {
			const { tool, command, path, rule, reason } = step.denial;
			log({ kind: "policy.verdict", summary: `拒绝 ${tool}：${reason}`.slice(0, 300), tool, verdict: "deny", rule, ...(step.callId ? { callId: step.callId } : {}), ...(command ? { command } : {}), ...(path ? { path } : {}) });
		} else if (step.kind === "tool") {
			const { callId, tool, command, path } = step;
			if (step.phase === "start") log({ kind: "tool.call", callId, tool, summary: `${tool}: ${command ?? path ?? ""}`.slice(0, 300), ...(command ? { command } : {}), ...(path ? { path } : {}) });
			else log({ kind: "tool.result", callId, tool, summary: `${tool} ${step.ok ? "完成" : "失败"}`, ok: step.ok === true });
		}
	}

	#audit(job: Job, entry: Omit<AuditInput, "sessionId" | "actor" | "repo" | "team">): void {
		const { spec } = job;
		this.#config.audit?.append({ sessionId: spec.sessionRef, actor: `agent:${spec.agent}`, repo: spec.repo, team: spec.tenantId, ...entry });
	}

	/** 收改动的一块。回应里是已经收到多少：断过、这边重启过，那边都从这里接着传 */
	upload(caller: RunnerCaller, runId: string, commit: string, offset: number, data: Buffer): UploadReply {
		const job = this.#jobOf(caller, runId);
		if (job === "retry") return { retry: true };
		if (!job) return { gone: true };
		if (job.delivering) return { size: job.upload?.size ?? 0 };
		if (job.upload?.commit !== commit || !existsSync(job.upload.file)) {
			if (job.upload) rmSync(job.upload.file, { force: true });
			job.upload = { commit, file: this.#temp("upload"), size: 0 };
			writeFileSync(job.upload.file, "", { mode: 0o600 });
		}
		const { upload } = job;
		if (offset === upload.size) {
			if (offset + data.length > MAX_BUNDLE_BYTES) throw new TnaError("invalid_input", "同步的内容过大");
			appendFileSync(upload.file, data);
			upload.size += data.length;
		}
		return { size: upload.size };
	}

	/**
	 * 收工：先把那边的内容收进工作区，再报结果。哪种结果都收：做了一半的改动也留着。
	 * 一次运行只收一份：复查在运行结束之后做，结束之后工作区就不能再被它改动。同时来的第二份等第一份的回音。
	 */
	result(caller: RunnerCaller, runId: string, outcome: RunnerOutcome, workspace?: Handback): Promise<ResultReply> | ResultReply {
		const job = this.#jobOf(caller, runId);
		if (job === "retry") return { retry: true };
		// 上次收下了，只是回应没送到
		if (!job) return this.#over(this.#must(caller), runId)?.delivered ? {} : { gone: true };
		if (job.delivering) return job.delivering;
		// 只出计划的运行不该改东西，交回来也不要
		const back = job.spec.readOnly ? undefined : workspace;
		const { upload } = job;
		if (back && (upload?.commit !== back.commit || upload.size !== back.size || !existsSync(upload.file))) return { resend: true };
		return job.delivering = this.#alone(job.spec.sessionRef, () => this.#deliver(job, outcome, back)).finally(() => { job.delivering = undefined; });
	}

	async #deliver(job: Job, outcome: RunnerOutcome, back: Handback | undefined): Promise<ResultReply> {
		const { sessionRef } = job.spec;
		let final: RunOutcome = outcome;
		let rejected = false;
		if (back) {
			try {
				const sync = await this.#sync(sessionRef);
				await sync.accept(job.upload!.file, back.commit, back.base);
				await sync.checkout(join(this.#config.workspaceRoot, sessionRef), back.commit, job.issued ?? back.base);
			} catch (err) {
				rejected = true;
				final = { kind: "failed", reason: `没能把 ${job.runner.machine} 上的改动收回来：${errorText(err)}` };
			}
		}
		// 收的时候这边开始关了：不记结果，重启后那边再交一遍，收同一份内容不会有变化
		if (this.#closed) return { retry: true };
		job.delivering = undefined;
		if (!rejected) job.delivered = true;
		job.finish(job.overruled ?? final);
		return rejected ? { rejected: true } : {};
	}

	#command(record: RunnerRecord, command: { runId: string } & ({ kind: "abort" } | { kind: "approval"; approvalId: string; allow: boolean; actor: string })): void {
		record.commands.push({ id: randomBytes(9).toString("base64url"), ...command });
		this.#save(record);
		this.#wake(record);
	}

	#sweep(): void {
		const now = this.#now();
		for (const [runId, { at }] of this.#finished) if (now - at > FINISHED_KEPT_MS) this.#finished.delete(runId);
		this.#prune();
		for (const job of [...this.#jobs.values()]) {
			const { machine } = job.runner;
			if (job.delivering) continue;
			if (job.state === "pending" && now - job.since > (this.#config.takeMs ?? 30_000)) job.finish({ kind: "failed", reason: `${machine} 没连着：在那台机器上运行 tna runner，再重试` });
			else if (job.state === "running" && !this.#online(job.runner) && now - this.#liveOf(job.runner).seenAt > (this.#config.silentMs ?? 60_000)) job.finish({ kind: "lost", reason: `${machine} 断开了` });
		}
	}

	// ───────────────────────────── 执行端 ─────────────────────────────

	start(spec: RunSpec, hooks: RunHooks): RunHandle {
		const existing = this.#jobs.get(spec.runId);
		const found = this.#agent(spec.agent ?? "");
		const refused = this.#closed ? "执行器已关闭" : existing ? "这次运行已经派出去了" : !found || found.record.tenantId !== spec.tenantId ? `没有这个接入的 agent：${spec.agent}` : undefined;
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
				...(spec.agentModel ? { agentModel: spec.agentModel } : {}), ...(spec.readOnly ? { readOnly: true } : {}), ...(spec.noWeb ? { noWeb: true as const } : {}), ...(spec.stepApproval ? { stepApproval: true } : {}),
				...(spec.maxCostUsd === undefined ? {} : { maxCostUsd: spec.maxCostUsd }), ...(spec.ran?.length ? { ran: [...spec.ran] } : {}),
				...(spec.freshConversation ? { freshConversation: true } : {}), ...(spec.approvers?.length ? { approvers: [...spec.approvers] } : {}), ...(setup ? { setup } : {}),
			},
			finish: (outcome) => {
				if (this.#jobs.get(spec.runId) !== job) return;
				// 工作区正在被改：等它停下来才算结束，接下来的复查看到的才是最后的样子
				if (job.delivering && !this.#closed) return void (job.overruled ??= outcome);
				this.#jobs.delete(spec.runId);
				if (job.upload) rmSync(job.upload.file, { force: true });
				// 关掉时只是这边不等了，那边还在做：不记成结束，迟到的事件才不会被回「不认了」
				if (!this.#closed) this.#finished.set(spec.runId, { tenantId: spec.tenantId, at: this.#now(), delivered: job.delivered === true });
				settle(outcome);
				if (this.#closed || !record.commands.some((c) => c.runId === spec.runId)) return;
				record.commands = record.commands.filter((c) => c.runId !== spec.runId);
				if (this.#records.get(record.key) === record) this.#save(record);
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
				// 留不下痕就不放行
				this.#audit(job, { kind: "approval.decision", callId: approvalId, summary: allow ? "批准" : "拒绝", verdict: allow ? "allow" : "deny", approver: actor });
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
		// 正往工作区里写的等它写完
		await Promise.allSettled([...this.#jobs.values()].map((job) => job.delivering));
		// 那边的运行还在继续；这边只是不等了，重启后凭同一个 runId 接回
		for (const job of [...this.#jobs.values()]) job.finish({ kind: "lost", reason: "执行器已关闭" });
		for (const record of this.#records.values()) this.#wake(record);
	}
}
