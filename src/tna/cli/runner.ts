/**
 * `tna runner`：把这台机器上装的 agent 接到登录的那台 TNA 上。
 *
 * 连接由这边发起（长轮询），所以在路由器后面也行。领到活就在这台机器上开工作区、用这里的 agent 做，
 * 每一步照这里的策略把关；过程报回去，收工时把改动交回去。审阅、验收、交付都在那台上做。
 * 这里只存两样东西：工作区（连同 agent 的会话）和上次同步到哪——都能从那台重新要。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { acquireKernelLock, KernelLockError } from "../../kernel-lock.ts";
import type { PolicyEngine } from "../../policy/engine.ts";
import { AgentExecutor, stopLeftovers } from "../agents/executor.ts";
import { SyncRepo } from "../agents/runner-sync.ts";
import { type EventsReply, type Handback, LIMITS, MAX_PART_BYTES, type PollReply, type ResultReply, RUNNER_AGENT_ID, type RunnerAgent, type RunnerEvent, type RunnerJob, type RunnerOutcome, type SyncPayload, type UploadReply } from "../agents/runner-types.ts";
import type { AgentConfig } from "../agents/types.ts";
import type { RunHandle, RunHooks, RunSpec } from "../orchestrator/ports.ts";
import { ID, Store } from "../orchestrator/workspace-git.ts";

export interface RunnerOptions {
	/** 向那台 TNA 发一个 POST；失败时抛出的错误带 status（0 = 连不上） */
	call(path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
	/** 把一个 POST 的回应原样存进 file（仓库历史，可能很大，不进内存）；false = 那台说不用给 */
	download(path: string, body: unknown, file: string, signal: AbortSignal): Promise<boolean>;
	/** 这台机器上放工作区和记录的目录 */
	dir: string;
	machine: string;
	agents: AgentConfig[];
	policy: PolicyEngine;
	/** 放着登录信息的目录，agent 不许碰 */
	secretDirs?: readonly string[];
	say(line: string): void;
	/** 触发即断开：停掉手上的活，把做了一半的改动交回去 */
	signal: AbortSignal;
	approvalTimeoutMs?: number;
	stallTimeoutMs?: number;
	/** 连不上时隔多久再试 */
	retryMs?: number;
	/** 结果一直交不回去，多久之后不再试 */
	giveUpMs?: number;
}

interface Env extends RunnerOptions {
	workspaceRoot: string;
	stateDir: string;
	store: Store;
	retryMs: number;
	giveUpMs: number;
	/** 同一个仓库的历史一次只取一份 */
	histories: Map<string, Promise<unknown>>;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const statusOf = (err: unknown): number | undefined => (typeof (err as { status?: unknown } | null)?.status === "number" ? (err as { status: number }).status : undefined);
/** 再发也是一样的结果：请求本身被拒了 */
const refused = (err: unknown): boolean => {
	const status = statusOf(err);
	return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
};
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** 那台有的字段上限；超过的截断，否则整批会被拒 */
const CAPS: Record<string, number> = { command: LIMITS.command, action: LIMITS.command, path: LIMITS.path, tool: LIMITS.name, by: LIMITS.name, rule: LIMITS.name, callId: LIMITS.name, reason: LIMITS.reason, message: LIMITS.reason, summary: LIMITS.text, text: LIMITS.text };
const fit = <T>(value: T, key = ""): T => {
	if (typeof value === "string") return clip(value.replaceAll("\0", "␀"), CAPS[key] ?? LIMITS.text) as T;
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fit(v, k)])) as T;
};
const DAY = 86_400_000;
/** 交不回去的改动留多久 */
const KEPT_MS = 30 * DAY;
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((done) => {
	if (signal?.aborted) return done();
	const timer = setTimeout(done, ms);
	signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
});

/** 删掉这台机器上某个会话的一切，之后同一个会话可以从头再来。和 AgentExecutor.release 清的是同一批，另外连「用过」的记录也不留 */
function forget(env: Env, sessionRef: string): void {
	for (const kind of ["sessions", "agent-sessions", "runner-sync"]) rmSync(join(env.stateDir, kind, `${sessionRef}.json`), { force: true });
	for (const dir of [join(env.workspaceRoot, sessionRef), join(env.stateDir, "agent-conversations", sessionRef), join(env.stateDir, "relay", sessionRef), join(env.dir, "sync", `${sessionRef}.git`)]) rmSync(dir, { recursive: true, force: true });
}

class LocalRun {
	readonly job: RunnerJob;
	readonly done: Promise<void>;
	readonly #env: Env;
	readonly #queue: RunnerEvent[] = [];
	#sent = 0;
	#pumping: Promise<void> | undefined;
	#handle: RunHandle | undefined;
	#executor: AgentExecutor | undefined;
	#aborted = false;
	/** 那台已经不认这次运行了：停下，什么都不用再报 */
	#dropped = false;
	/** 要人批的一步送不到人那里：这次运行只能算失败 */
	#unasked: string | undefined;
	#stopping = false;

	/** after：同一个会话上一次运行收完尾才开始，两个 agent 不能同时改一个工作区 */
	constructor(env: Env, job: RunnerJob, after: Promise<unknown>) {
		this.#env = env;
		this.job = job;
		this.done = after.then(() => this.#main()).catch((err: unknown) => env.say(`${job.taskId}：${errorText(err)}`));
	}

	abort(): void {
		this.#aborted = true;
		void this.#handle?.abort();
	}

	approve(approvalId: string, allow: boolean, actor: string): void {
		void this.#handle?.resolveApproval(approvalId, allow, actor).catch(() => undefined);
	}

	get dropped(): boolean {
		return this.#dropped;
	}

	drop(): void {
		this.#dropped = true;
		this.abort();
	}

	async stop(): Promise<void> {
		this.#stopping = true;
		await this.#close();
		await this.done;
	}

	#closing: Promise<void> | undefined;
	#closed: AgentExecutor | undefined;
	/** 停下的那一刻执行端可能还没建出来，所以收尾时还会再调一次；同一个执行端只关一遍 */
	#close(): Promise<void> {
		const executor = this.#executor;
		if (!executor) return Promise.resolve();
		if (this.#closed !== executor) {
			this.#closed = executor;
			this.#closing = executor.close().catch(() => undefined);
		}
		return this.#closing!;
	}

	#push(event: RunnerEvent): void {
		this.#queue.push(fit(event));
		this.#pump();
	}

	#pump(): void {
		this.#pumping ??= this.#drain().finally(() => {
			this.#pumping = undefined;
			if (this.#queue.length && !this.#dropped) this.#pump();
		});
	}

	async #drain(): Promise<void> {
		const { call, retryMs, say } = this.#env;
		/** 上一批整个被拒：里面这么多条逐条重发，只丢真有问题的那条 */
		let single = 0;
		while (this.#queue.length && !this.#dropped) {
			// 一批不超过约 512 KB：一条很长的命令不会让整批被拒
			let size = 0;
			let count = 0;
			while (count < this.#queue.length && count < (single ? 1 : 200) && (count === 0 || size < 512 * 1024)) size += JSON.stringify(this.#queue[count++]).length;
			const batch = this.#queue.slice(0, count);
			let reply: EventsReply;
			try {
				reply = await call(`/runners/runs/${this.job.runId}/events`, { seq: this.#sent, events: batch }) as EventsReply;
			} catch (err) {
				const status = statusOf(err);
				if (status === 401 || status === 403) {
					// 这台机器被移除了：没有地方可报了，停手
					this.#queue.length = 0;
					return this.abort();
				}
				// 404 = 那台换过数据目录，主循环会重新报到
				if (!refused(err) || status === 404) {
					await sleep(retryMs);
					continue;
				}
				if (count > 1) {
					single = count;
					continue;
				}
				const [event] = batch;
				say(`${this.job.taskId}：有一条过程没报上去（${event!.kind}）：${clip(errorText(err), 300)}`);
				if (event!.kind === "approval") {
					// 人看不到就永远没人批：不干等到超时
					this.#unasked = clip(`有一步要人批，但没能送到人那里：${errorText(err)}`, LIMITS.reason);
					this.abort();
				}
				reply = {};
			}
			if (reply.gone) return this.drop();
			if (reply.retry) {
				await sleep(retryMs);
				continue;
			}
			this.#queue.splice(0, count);
			this.#sent += count;
			if (single) single--;
		}
	}

	async #flush(deadline: number): Promise<void> {
		while ((this.#queue.length || this.#pumping) && !this.#dropped && Date.now() < deadline) {
			this.#pump();
			await Promise.race([this.#pumping, sleep(1000)]);
		}
	}

	#hooks(): RunHooks {
		return {
			onUsage: (usage) => this.#push({ kind: "usage", usage }),
			onCommand: (command) => this.#push({ kind: "command", command }),
			onToolDenied: (denial) => this.#push({ kind: "denied", denial }),
			// 截断过的命令要让批的人知道后面还有。编号不带过去：隔着网络，那边说不准放行到没到，中断了照旧按执行过算
			onApproval: ({ callId: _, ...request }) => this.#push({ kind: "approval", request: (request.command?.length ?? 0) > LIMITS.command ? { ...request, reason: `命令共 ${request.command!.length} 字，这里只显示开头 ${LIMITS.command} 字，剩下的到那台机器上看：${request.reason}` } : request }),
			onProgress: (text) => this.#push({ kind: "progress", text }),
			onEffect: (effect) => this.#push({ kind: "effect", effect }),
			onStep: (step) => this.#push({ kind: "step", step }),
		};
	}

	/**
	 * 让 sync 里有 head 这个提交连同它之前的历史。这台机器上每个仓库留一份历史，各个会话借它的对象；
	 * 缺了才向那台要，只要没有的那一段。拿不到不算失败：这次的工作区只有快照。
	 */
	async #history(sync: SyncRepo, head: string): Promise<boolean> {
		const env = this.#env;
		const { repo, runId } = this.job;
		const name = createHash("sha256").update(repo).digest("hex").slice(0, 16);
		const before = env.histories.get(name) ?? Promise.resolve();
		const mine = before.then(async () => {
			const history = await new SyncRepo(join(env.dir, "history", `${name}.git`)).ensure();
			if (!await history.has(head)) {
				const file = join(env.dir, "history", `${name}-${randomBytes(6).toString("hex")}.bundle`);
				try {
					const got = await env.download(`/runners/runs/${runId}/history`, { have: await history.tips() }, file, AbortSignal.any([env.signal, AbortSignal.timeout(3600_000)]));
					if (!got) return false;
					await history.receive(file, head);
				} finally {
					rmSync(file, { force: true });
				}
			}
			sync.borrow(history);
			return sync.has(head);
		});
		env.histories.set(name, mine.catch(() => undefined));
		try {
			return await mine;
		} catch (err) {
			if (!this.#stopping && !this.#dropped) env.say(`没拿到 ${repo} 的 git 历史，这次的工作区只有快照：${clip(errorText(err), 300)}`);
			return false;
		}
	}

	async #main(): Promise<void> {
		const env = this.#env;
		const { job } = this;
		const { runId, sessionRef } = job;
		const workspace = join(env.workspaceRoot, sessionRef);
		let outcome: RunnerOutcome;
		let payload: (Handback & { bundle: Buffer }) | undefined;
		const sync = new SyncRepo(join(env.dir, "sync", `${sessionRef}.git`));
		try {
			const known = env.store.read("agent-runs", runId) !== undefined;
			// 工作区不在了（被手动删过）：旧记录一起清掉，当成第一次
			if (!known && !existsSync(join(workspace, ".git"))) forget(env, sessionRef);
			await sync.ensure();
			const noted = env.store.read<{ commit: string; head?: string }>("runner-sync", sessionRef);
			let base = await sync.has(noted?.commit) ? noted!.commit : undefined;
			const executor = this.#executor = new AgentExecutor({
				agents: env.agents, defaultAgent: env.agents[0]!.id, policy: env.policy, secretDirs: env.secretDirs ?? [], workspaceRoot: env.workspaceRoot, stateDir: env.stateDir,
				repos: { [job.repo]: { source: sync.dir, ...(job.setup ? { setup: job.setup } : {}) } },
				approvalTimeoutMs: env.approvalTimeoutMs ?? 24 * 3600_000, stallTimeoutMs: env.stallTimeoutMs ?? 15 * 60_000,
			});
			const spec: RunSpec = {
				runId, sessionRef, tenantId: job.tenantId, taskId: job.taskId, repo: job.repo, prompt: job.prompt, agent: job.agent,
				...(job.agentModel ? { agentModel: job.agentModel } : {}), ...(job.readOnly ? { readOnly: true } : {}), ...(job.noWeb ? { noWeb: true as const } : {}), ...(job.stepApproval ? { stepApproval: true } : {}),
				...(job.maxCostUsd === undefined ? {} : { maxCostUsd: job.maxCostUsd }), ...(job.ran ? { ran: job.ran } : {}),
				...(job.freshConversation ? { freshConversation: true } : {}), ...(job.approvers ? { approvers: job.approvers } : {}),
			};
			// 这次运行这台机器已经认得（两边都重启过）：工作区里可能有没交回去的改动，不拿那台的覆盖
			if (!this.#dropped && !this.#stopping && !known) {
				const given = await this.#begin(base);
				await sync.accept(Buffer.from(given.bundle, "base64"), given.commit, given.base);
				const head = given.head && await this.#history(sync, given.head) ? given.head : undefined;
				await sync.point(head ?? given.commit);
				const fresh = !existsSync(join(workspace, ".git"));
				// 有历史：先建一份停在起点上的工作区，再把现在的内容放上去。git log 是真的历史，
				// git status 是这个任务到现在为止的改动，和那台上的工作区一样
				if (fresh && head) await executor.git.prepare(spec);
				if (!fresh || head) await sync.checkout(workspace, given.commit, fresh ? head : base);
				if (!fresh && head && noted?.head !== head) await sync.rehead(workspace);
				base = given.commit;
				const at = head ?? (fresh ? undefined : noted?.head);
				env.store.write("runner-sync", sessionRef, { commit: base, ...(at ? { head: at } : {}) });
			}
			if (this.#aborted || this.#stopping || this.#dropped) outcome = this.#stopping ? { kind: "lost", reason: `${env.machine} 上的 tna runner 停了` } : { kind: "aborted" };
			else {
				const handle = this.#handle = executor.start(spec, this.#hooks());
				if (this.#aborted) void handle.abort();
				const local = await handle.result;
				if ((local.kind === "failed" || local.kind === "lost") && local.sessionGone) {
					// 这台机器上的工作区没了，那台上的还在：清掉这边的记录，重开时从头要一份
					forget(env, sessionRef);
					outcome = { kind: "lost", reason: `${env.machine} 上的工作区没了，重开时从头同步` };
				} else {
					outcome = this.#stopping ? { kind: "lost", reason: `${env.machine} 上的 tna runner 停了` }
						: local.kind === "completed" ? { kind: "completed", finalText: clip(local.finalText, LIMITS.finalText) }
						: this.#unasked ? { kind: "failed", reason: this.#unasked }
						: local.kind === "aborted" ? local : { kind: local.kind, reason: clip(local.reason || "没有说明原因", LIMITS.reason), ...(local.kind === "failed" && local.capacity ? { capacity: local.capacity } : {}) };
					// 只出计划的运行没有改动可交
					if (!job.readOnly && !this.#dropped && existsSync(join(workspace, ".git"))) {
						try {
							const tree = await executor.git.withSnapshot(sessionRef, (snapshot) => snapshot.keep(sync.dir));
							const commit = await sync.wrap(tree, base);
							const bundle = await sync.bundle(commit, base);
							payload = { commit, ...(base ? { base } : {}), size: bundle.length, bundle };
						} catch (err) {
							outcome = { kind: "failed", reason: clip(`${env.machine} 没能把改动交回去：${errorText(err)}`, LIMITS.reason) };
						}
					}
				}
			}
		} catch (err) {
			outcome = { kind: "failed", reason: clip(`${env.machine}：${errorText(err)}`, LIMITS.reason) };
		}
		await this.#close();
		const deadline = Date.now() + env.giveUpMs;
		await this.#flush(deadline);
		if (this.#dropped) return;
		const failed = await this.#report(outcome, payload, deadline);
		if (failed) env.say(`${job.taskId}：结果没交回去（${failed}）。${payload ? await this.#keep(sync, payload.commit) : "没有改动要留"}`);
	}

	/** 开跑前要工作区。偶尔断一下网不该让整次运行失败 */
	async #begin(base: string | undefined): Promise<SyncPayload> {
		const env = this.#env;
		for (let left = 5; ; left--) {
			try {
				return await env.call(`/runners/runs/${this.job.runId}/workspace`, base ? { have: base } : {}) as SyncPayload;
			} catch (err) {
				if (refused(err) || left <= 0 || this.#aborted || this.#stopping || this.#dropped) throw err;
				await sleep(env.retryMs, env.signal);
			}
		}
	}

	/** 工作区会被下一轮覆盖、任务结束时会被删，所以另存一份 */
	async #keep(sync: SyncRepo, commit: string): Promise<string> {
		const dir = join(this.#env.dir, "undelivered");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = join(dir, `${this.job.runId}.bundle`);
		try {
			await sync.save(commit, file);
			return `改动另存在 ${file}，留 30 天；在仓库里运行 git fetch ${file} refs/tna/out 再 git checkout FETCH_HEAD -- . 就能取出来`;
		} catch (err) {
			return `改动还在 ${join(this.#env.workspaceRoot, this.job.sessionRef)}，另存一份没成功：${errorText(err)}`;
		}
	}

	/** 交结果；返回没交成的原因 */
	async #report(outcome: RunnerOutcome, payload: (Handback & { bundle: Buffer }) | undefined, deadline: number): Promise<string | undefined> {
		const env = this.#env;
		const { runId, sessionRef } = this.job;
		const at = `/runners/runs/${runId}`;
		const { bundle, ...workspace } = payload ?? { bundle: Buffer.alloc(0) };
		let sent = payload ? 0 : bundle.length;
		for (;;) {
			let reply: (UploadReply & ResultReply) | undefined;
			try {
				if (payload && sent < bundle.length) {
					reply = await env.call(`${at}/upload`, { commit: payload.commit, offset: sent, data: bundle.subarray(sent, sent + MAX_PART_BYTES).toString("base64") }) as UploadReply;
					if (reply.size !== undefined) {
						sent = Math.min(reply.size, bundle.length);
						continue;
					}
				} else reply = await env.call(`${at}/result`, { outcome, ...(payload ? { workspace } : {}) }) as ResultReply;
			} catch (err) {
				// 那台还是旧版，不认识这一项：去掉再交，它照旧当失败，改动不丢
				if (statusOf(err) === 400 && outcome.kind === "failed" && outcome.capacity) {
					outcome = { kind: "failed", reason: outcome.reason };
					continue;
				}
				if (refused(err) && statusOf(err) !== 404) return errorText(err);
			}
			if (reply?.gone) return undefined;
			if (reply?.rejected) return "那台收不进去";
			if (reply && !reply.retry && !reply.resend) {
				// 两边都有了这个提交，下次只传它之后的
				if (payload) env.store.write("runner-sync", sessionRef, { ...env.store.read<{ head?: string }>("runner-sync", sessionRef), commit: payload.commit });
				return undefined;
			}
			if (reply?.resend) sent = 0;
			if (Date.now() >= deadline) return "一直连不上";
			await sleep(env.retryMs);
		}
	}
}

export const publicAgent = (a: AgentConfig): RunnerAgent => ({
	id: a.id, name: a.name ?? a.id, kind: a.kind, ...(a.model ? { model: a.model } : {}), ...(a.planModel ? { planModel: a.planModel } : {}), ...(a.models?.length ? { models: a.models } : {}),
});

/** 领到的活先看一眼：编号会变成这台机器上的目录名 */
const sound = (job: RunnerJob, env: Env): boolean => ID.test(job.runId) && ID.test(job.sessionRef) && RUNNER_AGENT_ID.test(job.agent) && env.agents.some((a) => a.id === job.agent);

export async function runRunner(options: RunnerOptions): Promise<void> {
	mkdirSync(options.dir, { recursive: true, mode: 0o700 });
	let lock: ReturnType<typeof acquireKernelLock>;
	try {
		lock = acquireKernelLock(join(options.dir, "runner.lock.sqlite"), "tna runner ");
	} catch (err) {
		if (err instanceof KernelLockError && err.reason === "held") throw new Error("这台机器上已经开着一个 tna runner：两个会抢同一批活、改同一个工作区。先停掉那个");
		throw err;
	}
	try {
		await serve(options);
	} finally {
		lock.release();
	}
}

async function serve(options: RunnerOptions): Promise<void> {
	const env: Env = {
		...options, workspaceRoot: join(options.dir, "workspaces"), stateDir: join(options.dir, "state"), store: new Store(join(options.dir, "state")),
		retryMs: options.retryMs ?? 3000, giveUpMs: options.giveUpMs ?? 10 * 60_000, histories: new Map(),
	};
	for (const dir of [env.workspaceRoot, env.stateDir, join(options.dir, "history")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
	// 上次没下完就停了的
	for (const name of readdirSync(join(options.dir, "history"))) if (name.endsWith(".bundle")) rmSync(join(options.dir, "history", name), { force: true });
	const kept = join(options.dir, "undelivered");
	for (const name of existsSync(kept) ? readdirSync(kept) : []) if (Date.now() - statSync(join(kept, name)).mtimeMs > KEPT_MS) rmSync(join(kept, name), { force: true });
	const { call, say, signal } = options;
	const left = await stopLeftovers(env.stateDir);
	if (left) say(`上次没正常退出，先停掉了还在跑的 ${left} 个 agent`);
	const hello = async () => await call("/runners/hello", { machine: options.machine, agents: options.agents.map(publicAgent) }) as { runner: string; agents: { id: string; name: string }[] };
	const joined = await hello();
	say(`已接入，现在可以把活派给这台机器上的 ${joined.agents.map((a) => a.name).join("、")}（在 TNA 里叫 ${joined.agents.map((a) => a.id).join("、")}）。按 Ctrl-C 断开`);
	const active = new Map<string, LocalRun>();
	try {
		await loop(env, active, hello);
	} finally {
		// 不管为什么退出，都不能把 agent 留在后台自己跑
		if (active.size) say("正在停下手上的活，把做了一半的改动交回去");
		await Promise.all([...active.values()].map((run) => run.stop()));
	}
}

async function loop(env: Env, active: Map<string, LocalRun>, hello: () => Promise<unknown>): Promise<void> {
	const { call, say, signal } = env;
	let down = false;
	let acked: string[] = [];
	let released: string[] = [];
	/** 要删、但那个会话的运行还没收完尾的工作区 */
	const doomed = new Set<string>();
	while (!signal.aborted) {
		let reply: PollReply;
		try {
			// 那台已经不认的、正在收尾的不报：报了它只会一直说不认
			const running = [...active.values()].filter((run) => !run.dropped).map((run) => run.job.runId);
			reply = await call("/runners/poll", { running, acked, released }, AbortSignal.any([signal, AbortSignal.timeout(120_000)])) as PollReply;
		} catch (err) {
			if (signal.aborted) break;
			const status = statusOf(err);
			// 那台不认得这台机器了（它换过数据目录）：重新报到
			if (status === 404) {
				try {
					await hello();
					continue;
				} catch (again) {
					if (refused(again)) throw again;
				}
			} else if (refused(err)) throw err;
			if (!down) say("连不上了，会一直重试");
			down = true;
			await sleep(env.retryMs, signal);
			continue;
		}
		if (down) say("又连上了");
		down = false;
		// 先停掉那台已经不认的，再接新的
		for (const runId of reply.gone) active.get(runId)?.drop();
		for (const job of reply.jobs) {
			if (active.has(job.runId)) continue;
			if (!sound(job, env)) {
				say(`那台派来的活这台机器做不了，没有接：${clip(String(job.runId), 80)}`);
				await call(`/runners/runs/${encodeURIComponent(job.runId)}/result`, { outcome: { kind: "failed", reason: `${env.machine} 上没有 ${clip(String(job.agent), 60)}，或者派来的编号不合法` } }).catch(() => sleep(env.retryMs, signal));
				continue;
			}
			const run = new LocalRun(env, job, Promise.all([...active.values()].filter((other) => other.job.sessionRef === job.sessionRef).map((other) => other.done)));
			active.set(job.runId, run);
			say(`开始：${job.taskId}（${job.agent}）`);
			void run.done.then(() => {
				active.delete(job.runId);
				say(`收工：${job.taskId}`);
			});
		}
		for (const command of reply.commands) {
			const run = active.get(command.runId);
			if (command.kind === "abort") run?.abort();
			else run?.approve(command.approvalId, command.allow, command.actor);
		}
		// 下一次来问时说一声收到了，那台才不再给；这次的回应要是丢了，它会再给一遍
		acked = reply.commands.map((command) => command.id);
		const busy = new Set([...active.values()].map((run) => run.job.sessionRef));
		for (const sessionRef of reply.release) if (ID.test(sessionRef)) doomed.add(sessionRef);
		released = [...doomed].filter((sessionRef) => !busy.has(sessionRef));
		for (const sessionRef of released) {
			forget(env, sessionRef);
			doomed.delete(sessionRef);
		}
		// 还不能删的，那台会一直催：别转空圈
		if (doomed.size && !reply.jobs.length && !reply.commands.length) await sleep(Math.min(1000, env.retryMs), signal);
	}
}
