/**
 * `tna runner`：把这台机器上装的 agent 接到登录的那台 TNA 上。
 *
 * 连接由这边发起（长轮询），所以在路由器后面也行。领到活就在这台机器上开工作区、用这里的 agent 做，
 * 每一步照这里的策略把关；过程报回去，收工时把改动交回去。审阅、验收、交付都在那台上做。
 * 这里只存两样东西：工作区（连同 agent 的会话）和上次同步到哪——都能从那台重新要。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PolicyEngine } from "../../policy/engine.ts";
import { AgentExecutor } from "../agents/executor.ts";
import { SyncRepo } from "../agents/runner-sync.ts";
import { type EventsReply, LIMITS, type PollReply, type RunnerAgent, type RunnerEvent, type RunnerJob, type RunnerOutcome, type SyncPayload } from "../agents/runner-types.ts";
import type { AgentConfig } from "../agents/types.ts";
import type { RunHandle, RunHooks, RunSpec } from "../orchestrator/ports.ts";
import { Store } from "../orchestrator/workspace-git.ts";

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
		this.#queue.push(event);
		this.#pump();
	}

	#pump(): void {
		this.#pumping ??= this.#drain().finally(() => {
			this.#pumping = undefined;
			if (this.#queue.length && !this.#dropped) this.#pump();
		});
	}

	async #drain(): Promise<void> {
		const { call, retryMs } = this.#env;
		while (this.#queue.length && !this.#dropped) {
			// 一批不超过约 512 KB：一条很长的命令不会让整批被拒
			let size = 0;
			let count = 0;
			while (count < this.#queue.length && count < 200 && (count === 0 || size < 512 * 1024)) size += JSON.stringify(this.#queue[count++]).length;
			const batch = this.#queue.slice(0, count);
			let reply: EventsReply;
			try {
				reply = await call(`/runners/runs/${this.job.runId}/events`, { seq: this.#sent, events: batch }) as EventsReply;
			} catch (err) {
				// 这一批本身被拒了：再发也一样，丢掉它，后面的照常报
				if (refused(err)) reply = {};
				else {
					await sleep(retryMs);
					continue;
				}
			}
			if (reply.gone) return this.drop();
			if (reply.retry) {
				await sleep(retryMs);
				continue;
			}
			this.#queue.splice(0, count);
			this.#sent += count;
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
			onCommand: (command) => this.#push({ kind: "command", command: clip(command, LIMITS.command) }),
			onToolDenied: (denial) => this.#push({ kind: "denied", denial }),
			onApproval: (request) => this.#push({ kind: "approval", request }),
			onProgress: (text) => this.#push({ kind: "progress", text: clip(text, LIMITS.text) }),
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
		let payload: SyncPayload | undefined;
		try {
			const known = env.store.read("agent-runs", runId) !== undefined;
			// 工作区不在了（被手动删过）：旧记录一起清掉，当成第一次
			if (!known && !existsSync(join(workspace, ".git"))) forget(env, sessionRef);
			const sync = await new SyncRepo(join(env.dir, "sync", `${sessionRef}.git`)).ensure();
			const noted = env.store.read<{ commit: string; head?: string }>("runner-sync", sessionRef);
			let base = await sync.has(noted?.commit) ? noted!.commit : undefined;
			const executor = this.#executor = new AgentExecutor({
				agents: env.agents, defaultAgent: env.agents[0]!.id, policy: env.policy, workspaceRoot: env.workspaceRoot, stateDir: env.stateDir,
				repos: { [job.repo]: { source: sync.dir, ...(job.setup ? { setup: job.setup } : {}) } },
				approvalTimeoutMs: env.approvalTimeoutMs ?? 24 * 3600_000, stallTimeoutMs: env.stallTimeoutMs ?? 15 * 60_000,
			});
			const spec: RunSpec = {
				runId, sessionRef, tenantId: job.tenantId, taskId: job.taskId, repo: job.repo, prompt: job.prompt, agent: job.agent,
				...(job.agentModel ? { agentModel: job.agentModel } : {}), ...(job.readOnly ? { readOnly: true } : {}), ...(job.stepApproval ? { stepApproval: true } : {}),
				...(job.maxCostUsd === undefined ? {} : { maxCostUsd: job.maxCostUsd }), ...(job.ran ? { ran: job.ran } : {}),
				...(job.freshConversation ? { freshConversation: true } : {}), ...(job.approvers ? { approvers: job.approvers } : {}),
			};
			// 这次运行这台机器已经认得（两边都重启过）：工作区里可能有没交回去的改动，不拿那台的覆盖
			if (!this.#dropped && !this.#stopping && !known) {
				const given = await env.call(`/runners/runs/${runId}/workspace`, base ? { have: base } : {}) as SyncPayload;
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
						: local.kind === "aborted" ? local : { kind: local.kind, reason: clip(local.reason, LIMITS.reason) };
					if (existsSync(join(workspace, ".git"))) {
						try {
							const tree = await executor.git.withSnapshot(sessionRef, (snapshot) => snapshot.keep(sync.dir));
							const commit = await sync.wrap(tree, base);
							payload = { commit, ...(base ? { base } : {}), bundle: (await sync.bundle(commit, base)).toString("base64") };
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
		if (!this.#dropped) await this.#report(outcome, payload, deadline);
	}

	async #report(outcome: RunnerOutcome, workspace: SyncPayload | undefined, deadline: number): Promise<void> {
		const env = this.#env;
		const { runId, sessionRef, taskId } = this.job;
		for (;;) {
			let reply: EventsReply | undefined;
			try {
				reply = await env.call(`/runners/runs/${runId}/result`, { outcome, ...(workspace ? { workspace } : {}) }) as EventsReply;
			} catch (err) {
				if (refused(err)) return env.say(`${taskId}：结果没交回去（${errorText(err)}）。改动还在这台机器上：${join(env.workspaceRoot, sessionRef)}`);
			}
			if (reply && !reply.retry) {
				// 两边都有了这个提交，下次只传它之后的
				if (!reply.gone && workspace) env.store.write("runner-sync", sessionRef, { commit: workspace.commit });
				return;
			}
			if (Date.now() >= deadline) return env.say(`${taskId}：一直连不上，结果没交回去。改动还在这台机器上：${join(env.workspaceRoot, sessionRef)}`);
			await sleep(env.retryMs);
		}
	}
}

export const publicAgent = (a: AgentConfig): RunnerAgent => ({
	id: a.id, name: a.name ?? a.id, kind: a.kind, ...(a.model ? { model: a.model } : {}), ...(a.planModel ? { planModel: a.planModel } : {}), ...(a.models?.length ? { models: a.models } : {}),
});

export async function runRunner(options: RunnerOptions): Promise<void> {
	const env: Env = {
		...options, workspaceRoot: join(options.dir, "workspaces"), stateDir: join(options.dir, "state"), store: new Store(join(options.dir, "state")),
		retryMs: options.retryMs ?? 3000, giveUpMs: options.giveUpMs ?? 10 * 60_000, histories: new Map(),
	};
	for (const dir of [env.workspaceRoot, env.stateDir, join(options.dir, "history")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
	// 上次没下完就停了的
	for (const name of readdirSync(join(options.dir, "history"))) if (name.endsWith(".bundle")) rmSync(join(options.dir, "history", name), { force: true });
	const { call, say, signal } = options;
	const hello = async () => await call("/runners/hello", { machine: options.machine, agents: options.agents.map(publicAgent) }) as { runner: string; agents: { id: string; name: string }[] };
	const joined = await hello();
	say(`已接入，现在可以把活派给这台机器上的 ${joined.agents.map((a) => a.name).join("、")}（在 TNA 里叫 ${joined.agents.map((a) => a.id).join("、")}）。按 Ctrl-C 断开`);
	const active = new Map<string, LocalRun>();
	let down = false;
	while (!signal.aborted) {
		let reply: PollReply;
		try {
			reply = await call("/runners/poll", { running: [...active.keys()] }, AbortSignal.any([signal, AbortSignal.timeout(120_000)])) as PollReply;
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
		const busy = new Set([...active.values()].map((run) => run.job.sessionRef));
		for (const sessionRef of reply.release) if (/^[A-Za-z0-9_-]{1,64}$/.test(sessionRef) && !busy.has(sessionRef)) forget(env, sessionRef);
	}
	if (active.size) say("正在停下手上的活，把做了一半的改动交回去");
	await Promise.all([...active.values()].map((run) => run.stop()));
}
