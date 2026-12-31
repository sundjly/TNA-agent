/** 自检、独立验证与风险评估（技术方案 §6.3、§6.4）。没有副作用，重启后整段重做。 */
import { counterCheck, type CounterInfo, fixable, loosened } from "../evidence/counter.ts";
import { SHOTS_GAP } from "../evidence/ports.ts";
import { checkConstraints } from "../review/constraints.ts";
import { parseDiff } from "../review/diff.ts";
import { assessRisk, classifyFile, matchesCriteriaFile, MISSING_SHOTS, readScripts, RISK_ORDER, type RiskInput, touchesUi } from "../review/risk.ts";
import type { Span } from "../trace/store.ts";
import { verifyLater } from "./capacity.ts";
import { worst } from "./model-client.ts";
import { counterFeedback, fallbackFeedback } from "./prompt.ts";
import type { Criterion, EvidenceRef, ExecutorChoice, IrreversibleReview, RiskAssessment, RiskLevel, Task, TaskEventBody, VerifierReport } from "../types.ts";
import { excused } from "./baseline.ts";
import { renewWorkspace } from "./rerun.ts";
import { sourceLines } from "./rivals.ts";
import { autoDecide, deviations } from "./acceptance.ts";
import { clip, type Core, type Driver, errorText, humanExecuted, type Submission, type Verified } from "./context.ts";
import { commandsOf, refusedNotes } from "./command-log.ts";
import { evidenceConfig, type Gathered, gatherEvidence } from "./evidence.ts";
import type { Capacity, WorkspaceDiff } from "./ports.ts";
import { diffArtifact, repoOf, sameMessages, spendExceeded } from "./run-loop.ts";
import { baseFor, outdated, restack, workBase } from "./stack.ts";
import { describeFinding, reviewedCommands } from "../review/irreversible.ts";
import { noReviewer, type ReviewedBatch, wellFormed } from "./irreversible.ts";
import type { Purse } from "./purse.ts";
import type { Meter, VerifyRequest } from "./settings.ts";
import { type BudgetDimension, budgetLabel } from "../task/service.ts";
import { DEFAULT_MAX_BATCHES, inconsistentDiff } from "./verifier.ts";

const OUTPUT_LIMIT = 64 * 1024;
const FEEDBACK_TAIL = 2000;

const TEST_CONVENTIONS = [
	"**/tests/**", "**/test/**", "**/__tests__/**", "**/spec/**", "**/e2e/**", "**/fixtures/**", "**/testdata/**",
	"**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/test_*.py", "**/conftest.py", "**/pytest.ini",
	"**/jest.config.*", "**/vitest.config.*", "**/playwright.config.*", "**/.mocharc*",
];
const RUNNERS = /\b(npm|pnpm|yarn|bun|make|just|test|spec|jest|vitest|pytest|mocha|rspec|go|cargo|mvn|gradle|gradlew|check|verify|ci)\b/i;

/** 判据命令「依赖」哪些文件：宁可多列，改到了只是让人多看一眼 */
export function criteriaCommandFiles(commands: string[]): string[] {
	const out = new Set<string>();
	for (const command of commands) {
		for (const raw of command.split(/[\s;&|()<>]+/)) {
			const token = raw.replace(/^[^=]*=/, "").replace(/^["']+|["']+$/g, "").replace(/^\.\//, "");
			if (!token || token.startsWith("-") || token === "." || token.startsWith("/")) continue;
			if (token.includes("/") || /\.[a-z0-9]{1,6}$/i.test(token)) out.add(token);
		}
		if (!RUNNERS.test(command)) continue;
		for (const entry of TEST_CONVENTIONS) out.add(entry);
		for (const entry of ["**/package.json", "**/Makefile", "**/justfile", "**/tsconfig*.json", "scripts/**"]) out.add(entry);
	}
	return [...out];
}

export function launchVerification(core: Core, tenantId: string, taskId: string): void {
	const submission = core.state(tenantId, taskId).submission;
	if (!submission) {
		// 停在验证半路上等追加的时候上下文变了：那份提交作废，带着新的重跑
		if (core.state(tenantId, taskId).nextReason !== undefined) {
			core.append(tenantId, core.sys(tenantId).actor, taskId, { type: "self_check.failed", reason: "等待期间上下文变了，重新执行" });
			return;
		}
		core.fail(tenantId, taskId, "待验证的提交记录缺失");
		return;
	}
	core.drive(tenantId, taskId, { runId: submission.runId, seq: submission.seq }, async (driver) => {
		const span = core.trace.begin(core.store.get(core.sys(tenantId), taskId), {
			kind: "verify", name: `验证第 ${submission.seq} 次提交`, runId: submission.runId, attrs: { submission: submission.seq, repo: submission.repo },
		});
		await span.run(() => verify(core, driver, span), () => (driver.dead ? { status: "cancelled" } : undefined));
	});
}

function current(core: Core, driver: Driver): Task | undefined {
	if (driver.dead) return undefined;
	const task = core.store.find(core.sys(driver.tenantId), driver.taskId);
	return task?.state === "verifying" && core.state(driver.tenantId, driver.taskId).submission?.seq === driver.seq ? task : undefined;
}

export interface Check {
	criterion: Criterion;
	status: "pass" | "fail" | "needs_judgment";
	exitCode?: number;
	timedOut?: boolean;
	evidence: EvidenceRef;
	output: string;
	ms?: number;
}

async function runCheck(core: Core, driver: Driver, submission: Submission, criterion: Criterion): Promise<Check> {
	const { tenantId, taskId } = driver;
	const command = criterion.command!;
	const make = (status: Check["status"], output: string, extra: Partial<EvidenceRef> = {}): Check => ({
		criterion, status, output,
		evidence: {
			id: core.newId("ev"), kind: "log", title: clip(criterion.text, 200), criterionIds: [criterion.id], collectedBy: "system", command,
			runId: submission.runId, blob: core.settings.db.putBlob(tenantId, output.slice(-OUTPUT_LIMIT)), ...extra,
		},
	});
	const verdict = core.settings.policy.evaluate({ tool: "bash", command }, { repo: submission.repo, team: tenantId });
	// 判据命令不经执行端的策略引擎，只有明确放行的才跑
	if (verdict.decision !== "allow") {
		return make("needs_judgment", `策略不放行此命令，未执行：${verdict.rule}（${verdict.reason}）`, { ok: false });
	}
	driver.busy = true;
	const started = Date.now();
	try {
		const result = await core.settings.executor.exec(core.sessionOf(tenantId, taskId, submission.repo), command, core.settings.checkTimeoutMs);
		const passed = result.code === 0 && !result.timedOut;
		const check = make(passed ? "pass" : "fail", `${result.stdout}\n${result.stderr}${result.timedOut ? "\n（超时）" : ""}`, { kind: "test_result", ok: passed, exitCode: result.code });
		return { ...check, exitCode: result.code, timedOut: result.timedOut, ms: Date.now() - started };
	} catch (err) {
		return make("needs_judgment", `命令无法执行：${errorText(err)}`, { ok: false });
	} finally {
		driver.busy = false;
	}
}

async function verify(core: Core, driver: Driver, span: Span): Promise<void> {
	const { tenantId, taskId } = driver;
	let task = current(core, driver);
	if (!task) return;
	const submission = core.state(tenantId, taskId).submission!;
	if (bounce(core, task)) return;
	if (humanExecuted(task) && !await follow(core, driver, task)) return;
	const machine = (task.contract?.criteria ?? []).filter((c) => c.check === "machine" && (c.repo === undefined || c.repo === submission.repo));

	const capture = async (): Promise<WorkspaceDiff | undefined> => {
		driver.busy = true;
		const diff = await span.child({ kind: "diff", name: "采集改动" })
			.run(() => core.settings.executor.diff(core.sessionOf(tenantId, taskId, submission.repo)), (d) => ({ attrs: { files: d.files.length, bytes: d.text.length, ...(d.truncated ? { truncated: true } : {}) } }))
			.catch(() => undefined);
		driver.busy = false;
		return diff;
	};
	// 上次停在半路：内容一个字节没变，做完的部分才作数
	let saved = core.state(tenantId, taskId).verified;
	let kept: WorkspaceDiff | undefined;
	if (saved?.seq === submission.seq) {
		kept = await capture();
		if (!current(core, driver)) return;
		// 两次都没取到改动也不算没变：说不准就重来
		if (kept?.tree === undefined || kept.tree !== saved.tree) saved = undefined;
	} else saved = undefined;

	const checks: Check[] = saved?.checks ?? [];
	const before = core.state(tenantId, taskId).baseline;
	for (const criterion of saved ? [] : machine) {
		const check = await span.child({ kind: "check", name: criterion.text, attrs: { command: criterion.command!, criterion: criterion.id } })
			.run(() => runCheck(core, driver, submission, criterion), (c) => ({
				status: c.status === "pass" ? "ok" : c.status === "fail" ? "error" : "cancelled",
				attrs: {
					result: c.status, evidence: c.evidence.id,
					...(c.exitCode === undefined ? {} : { exitCode: c.exitCode }), ...(c.timedOut ? { timedOut: true } : {}),
					...(c.status === "needs_judgment" ? { reason: c.output } : {}),
				},
			}));
		if (!current(core, driver)) return;
		// 人说过不靠它判断的：没过也只是需人判断，不退回 agent
		checks.push(check.status === "fail" && excused(before, criterion.command) ? { ...check, status: "needs_judgment" } : check);
	}
	// 在检查跑完之后取：审阅的、交付的必须是同一份工作区内容
	const diff = saved ? kept : await capture();
	task = current(core, driver);
	if (!task) return;

	const failed = checks.filter((c) => c.status === "fail");
	const state = core.state(tenantId, taskId);
	if (checks.length > 0) span.set({ checks: checks.length, failed: failed.length });
	if (failed.length > 0 && state.selfRetries < core.settings.maxSelfCheckRetries && !humanExecuted(task)) {
		retry(core, tenantId, taskId, checks, failed);
		return;
	}
	const fallback = failed.length > 0 ? fallbackFor(core, task) : undefined;
	if (fallback) {
		handOver(core, task, checks, failed, fallback);
		return;
	}

	const counter = saved ? saved.counter : diff && worthCounter(core, diff, checks) && await span.child({ kind: "check", name: "反证：检查管不管用" })
		.run(() => counterReport(core, driver, submission, diff, checks), (c) => ({ status: c ? "ok" : "cancelled", ...(c ? { attrs: { tried: c.tried, caught: c.caught, ...(c.skipped ? { reason: c.skipped } : {}) } } : {}) }));
	task = current(core, driver);
	if (!task) return;
	if (counter && fixable(counter) && !state.hardened && !humanExecuted(task)) {
		strengthen(core, tenantId, taskId, checks, counter);
		return;
	}

	const results = (task.contract?.criteria ?? []).map((criterion) => {
		const check = checks.find((c) => c.criterion.id === criterion.id);
		return { criterionId: criterion.id, status: check?.status ?? "needs_judgment" as const, evidenceRefs: check ? [check.evidence.id] : [] };
	});

	const changed = diff && submission.tree !== undefined && diff.tree !== submission.tree;
	const artifact = diff && (changed || !submission.artifactId) ? diffArtifact(core, tenantId, submission.repo, submission.runId, diff) : undefined;
	const unverified = [...submission.unverified, ...checks.flatMap((c) => (c.status === "needs_judgment" ? excused(before, c.criterion.command) ?? [] : []))];
	if (changed) {
		const added = diff.files.filter((f) => !submission.files?.includes(f));
		unverified.push(`判据命令运行后工作区内容发生了变化${added.length ? `，新增：${added.slice(0, 10).join(", ")}` : ""}`);
	}

	let gathered: Gathered = saved?.gathered ?? { evidence: [], documents: [], unverified: [], failures: [] };
	if (diff && !saved) {
		driver.busy = true;
		// 只有真去采的时候才在链路里占一行
		const collect = () => gatherEvidence(core, task, submission, diff, core.sessionOf(tenantId, taskId, submission.repo), driver.cancel.signal);
		gathered = core.settings.evidence && diff.files.length > 0
			? await span.child({ kind: "check", name: "采集证据" }).run(collect, (g) => ({ attrs: { items: g.evidence.length, failed: g.failures.length } }))
			: gathered;
		driver.busy = false;
		if (!current(core, driver)) return;
	}
	unverified.push(...gathered.unverified, ...gathered.failures);

	const evidence = [...checks.map((c) => c.evidence), ...(counter ? [counterRef(core, submission, counter)] : []), ...gathered.evidence];
	const assessed: Task = {
		...task,
		// 上一版的截图之类不能替这一版作证
		evidence: [...task.evidence.filter((e) => e.runId === undefined || e.runId === submission.runId), ...evidence],
		contract: task.contract && { ...task.contract, criteria: task.contract.criteria.map((c, i) => ({ ...c, status: results[i]!.status, evidenceRefs: results[i]!.evidenceRefs })) },
	};
	const { ran, refused } = commandsOf(core, tenantId, taskId);
	const input: RiskInput = { ...riskInput(core, assessed, submission.repo, diff, ran), ...(counter ? { counter } : diff && noCounter(core, submission.repo, diff, checks)) };
	input.unclear = refused.flatMap((r) => (r.unclear ? [r.command] : []));
	input.scripts = await commandScripts(core, driver, submission.repo, ran);
	if (!current(core, driver)) return;
	// 分开读：没执行的脚本不占执行过的那些的名额
	const attempts = refused.length ? refusedNotes(refused, await commandScripts(core, driver, submission.repo, refused.map((r) => r.command))) : undefined;
	if (!current(core, driver)) return;
	// 大 diff 的分析是同步计算，前后各让一次事件循环
	await new Promise<void>((r) => setImmediate(r));
	if (!current(core, driver)) return;
	const preRisk = assessRisk(input);
	await new Promise<void>((r) => setImmediate(r));
	if (!current(core, driver)) return;

	driver.discardable = true;
	const base = baseFor(core, task);
	const batches = saved?.batches ?? {};
	const reviewed = saved?.reviewed ?? {};
	// 两次模型调用互不依赖，同时跑，共用一份余额：每次放行都把在途的算进去
	const purse = core.purse(tenantId, taskId);
	let dry: Capacity | undefined;
	const onCapacity = (capacity: Capacity): void => { dry = worst(dry, capacity); };
	const { authors } = state;
	const reviewing = irreversibleReview(core, assessed, input, diff, submission, purse, reviewed, onCapacity, core.meter(tenantId, taskId), driver.cancel.signal);
	const report = await verifierReport(core, {
		contract: assessed.contract!,
		goal: task.relations.parent === undefined ? task.intent.goal : `${task.intent.goal}（这是一个需求拆出的子任务，只负责仓库 ${submission.repo}；其他仓库由别的任务交付，没有出现在这里不算缺失${base ? `；它接着同仓库的子任务「${base.task.title}」做，那部分改动已经在起点里、单独审，不在这份 diff 中` : ""}）`,
		diffs: diff ? [{ repo: submission.repo, text: diff.text, files: diff.files, truncated: diff.truncated }] : [],
		checkResults: checks.map((c) => ({
			criterionId: c.criterion.id, status: c.status,
			...(c.exitCode === undefined ? {} : { exitCode: c.exitCode }), ...(c.timedOut === undefined ? {} : { timedOut: c.timedOut }),
		})),
		executorModel: submission.executor ?? core.executorOf(assessed).label,
		...(authors ? { authors } : {}),
		onCapacity,
		risk: preRisk.level,
		batches,
	}, diff !== undefined, purse, core.meter(tenantId, taskId), driver.cancel.signal);
	const irreversible = await reviewing;
	await new Promise<void>((r) => setImmediate(r));
	if (!current(core, driver)) return;

	const done: Verified = {
		seq: submission.seq, ...(diff ? { tree: diff.tree } : {}), checks: checks.map((c) => ({ ...c, output: c.output.slice(-FEEDBACK_TAIL) })),
		...(counter ? { counter } : {}), gathered, batches, reviewed,
	};
	if (purse.short.length > 0) {
		pause(core, driver, purse.short, done);
		return;
	}
	if (dry && pauseForCapacity(core, driver, dry, done)) return;

	evidence.push(...contradict(core, submission, report, results), ...raised(core, submission, irreversible));
	const constraints = checkConstraints(task.contract?.constraints ?? [], submission.repo, diff);
	for (const c of constraints) if (c.status === "unknown") unverified.push(`约束没能核对：${c.text}`);
	const broken = constraints.filter((c) => c.status === "violated").map((c) => `违反约束：${c.text}（${c.detail}）`);
	// 界面改了却看不到画面：一样没人看过长什么样
	const blind = !!diff && touchesUi(diff.files) && !evidenceConfig(core, tenantId, submission.repo)?.preview && !gathered.evidence.some((e) => e.kind === "screenshot");
	if (blind) unverified.push(NO_PREVIEW);
	const judged = { ...assessed, contract: assessed.contract && { ...assessed.contract, criteria: assessed.contract.criteria.map((c, i) => ({ ...c, status: results[i]!.status, evidenceRefs: results[i]!.evidenceRefs })) } };
	if (attempts?.irreversible) unverified.push("agent 想执行不可逆命令但没让，请确认它没有换别的办法做成");
	if (state.commandsContradicted) unverified.push("执行端上报的命令状态前后矛盾，按执行过处理");
	// 只写编号：审的人不一定看得见那条记忆，本人删掉原话时这里也不该留一份
	for (const d of deviations(core, core.sys(tenantId), task)) unverified.push(d.how === "removed" ? `${d.by} 在这个任务里剔除了规矩 ${d.memoryId}，没有照它做` : `按 ${d.by} 没确认的说法做，没有照项目规矩 ${d.memoryId}`);
	const risk = harden(assessRisk({ ...input, task: judged, verifier: report, irreversible }), diff, unverified, [...gathered.failures, ...broken], Number(state.commandsDropped ?? 0), blind);
	// 只是告知：没发生的事不抬等级
	risk.reasons.push(...attempts?.notes ?? []);
	// 最后一次调用才把预算用完：没有东西可停，但不能不说
	const over = spendExceeded(core, current(core, driver)!);
	if (over.length > 0) risk.reasons.push(`预算已经用超（${budgetLabel(over)}）：这份结果照常送审，再要返工会先问你要不要追加`);
	span.set({ risk: risk.level, verifier: report.conclusion });
	core.tx(() => {
		const fresh = current(core, driver);
		if (!fresh || bounce(core, fresh)) return;
		core.append(tenantId, core.sys(tenantId).actor, taskId,
			...evidence.map((e): TaskEventBody => ({ type: "evidence.attached", evidence: e })),
			...(artifact ? [artifact] : []),
			...gathered.documents,
			...(results.length ? [{ type: "criteria.evaluated" as const, results }] : []),
			{ type: "verifier.reported", report },
			...(constraints.length ? [{ type: "constraints.checked" as const, results: constraints }] : []),
			{ type: "irreversible.reviewed", review: irreversible },
			{ type: "risk.assessed", risk },
			{ type: "review.ready" },
		);
		core.update(tenantId, taskId, (s) => {
			const sub = s.submission!;
			delete s.verified;
			delete s.dry;
			if (artifact) sub.artifactId = artifact.artifact.id;
			if (diff) {
				sub.tree = diff.tree;
				sub.files = diff.files;
				const lines = sourceLines(diff);
				if (lines === undefined) delete sub.lines;
				else sub.lines = lines;
			}
			s.selfRetries = 0;
			s.noFallback = true;
		});
		restack(core, fresh);
		// 子任务随父任务一起验收
		if (!task!.relations.parent) autoDecide(core, tenantId, taskId);
	});
}

/** 预算在验证途中用完：做完的部分留着，追加之后接着验 */
function pause(core: Core, driver: Driver, exceeded: BudgetDimension[], done: Verified): void {
	const { tenantId, taskId } = driver;
	core.tx(() => {
		const fresh = current(core, driver);
		if (!fresh || bounce(core, fresh)) return;
		core.update(tenantId, taskId, (s) => { s.verified = done; });
		core.tasks.enterBudgetWait(core.sys(tenantId), taskId, exceeded, "验证停在半路，追加后接着验，做完的不重跑");
	});
}

/** 验证用的模型没有额度：恢复后接着验。返回 false = 等不起，照没能验证送审 */
function pauseForCapacity(core: Core, driver: Driver, capacity: Capacity, done: Verified): boolean {
	const { tenantId, taskId } = driver;
	return core.tx(() => {
		const fresh = current(core, driver);
		if (!fresh || bounce(core, fresh)) return true;
		if (!verifyLater(core, fresh, done.seq, capacity)) return false;
		core.update(tenantId, taskId, (s) => { s.verified = done; });
		return true;
	});
}

/** 人做到一半，前一个子任务的内容变了：提交时替他把改动搬过去，有冲突就退回给他。返回能不能接着验证 */
async function follow(core: Core, driver: Driver, task: Task): Promise<boolean> {
	const { tenantId, id } = task;
	if (!outdated(core, task) || !core.settings.executor.rebase) return true;
	const base = baseFor(core, task);
	driver.busy = true;
	const problem = await core.settings.executor.rebase(core.sessionOf(tenantId, id, repoOf(core, task)), workBase(core, base))
		.then((files) => (files.length ? `这些文件有冲突，里面留着 <<<<<<< 标记：${files.slice(0, 20).join("、")}` : undefined), (err) => `没有搬成：${errorText(err)}`);
	driver.busy = false;
	if (!current(core, driver)) return false;
	core.tx(() => {
		if (!problem?.startsWith("没有")) core.update(tenantId, id, (s) => { s.baseTree = base?.tree ?? null; });
		if (!problem) return;
		const { actor } = core.sys(tenantId);
		core.append(tenantId, actor, id, { type: "self_check.failed", reason: "前一个子任务的内容变了，要先把冲突处理掉再提交" }, {
			type: "comment.added", comment: { id: core.newId("cmt"), at: core.now(), by: actor.id, status: "open", text: clip(`前一个子任务的内容变了，你的改动要搬到它的新成果上。${problem}。处理完重新提交`, 1000) },
		});
		core.update(tenantId, id, (s) => { delete s.submission; });
	});
	return !problem;
}

/** 提交之后补充说明变了：退回重跑，不算自检失败的次数 */
function bounce(core: Core, task: Task): boolean {
	const { tenantId, id } = task;
	const state = core.state(tenantId, id);
	if (state.submission!.manual || humanExecuted(task) || sameMessages(core, task, state.seen ?? [])) return false;
	core.tx(() => {
		core.append(tenantId, core.sys(tenantId).actor, id, { type: "self_check.failed", reason: "提交之后补充说明有变化，带上最新内容重新执行" });
		core.update(tenantId, id, (s) => {
			s.nextReason = "changes";
			delete s.submission;
		});
	});
	return true;
}

const failureText = (failed: Check[]): string =>
	failed.map((c) => `判据「${c.criterion.text}」未通过（命令 ${c.criterion.command}，退出码 ${c.exitCode}）：\n${c.output.slice(-FEEDBACK_TAIL)}`).join("\n\n");

const reportFailed = (core: Core, tenantId: string, taskId: string, checks: Check[], failed: Check[]) => core.append(tenantId, core.sys(tenantId).actor, taskId,
	...checks.map((c): TaskEventBody => ({ type: "evidence.attached", evidence: c.evidence })),
	{ type: "criteria.evaluated", results: checks.map((c) => ({ criterionId: c.criterion.id, status: c.status, evidenceRefs: [c.evidence.id] })) },
	{ type: "self_check.failed", reason: clip(`机器判据未通过：${failed.map((c) => c.criterion.id).join(", ")}`, 500) },
);

function retry(core: Core, tenantId: string, taskId: string, checks: Check[], failed: Check[]): void {
	core.tx(() => {
		reportFailed(core, tenantId, taskId, checks, failed);
		core.update(tenantId, taskId, (s) => {
			s.selfRetries++;
			s.nextReason = "self_check_failed";
			s.feedback = failureText(failed);
			delete s.submission;
		});
	});
}

/** 换掉执行者的备选；不该换、换不了时没有 */
function fallbackFor(core: Core, task: Task): ExecutorChoice | undefined {
	const fallback = task.contract?.fallback;
	// 名单里没有它了就不换：executorOf 会退回部署默认的那个，人没点过它的名
	if (!fallback || core.state(task.tenantId, task.id).noFallback || humanExecuted(task) || !core.agents(task.tenantId).some((a) => a.id === fallback.agent && !a.offline)) return undefined;
	return core.executorOf({ ...task, contract: { ...task.contract!, executor: fallback } }).label === core.executorOf(task).label ? undefined : fallback;
}

/** 自检用尽：换成人事先点名的那个，新工作区从头做，把没过的检查带过去（技术方案 §6.6.1） */
function handOver(core: Core, task: Task, checks: Check[], failed: Check[], fallback: ExecutorChoice): void {
	const { tenantId, id } = task;
	const last = core.executorOf(task).label;
	core.tx(() => {
		reportFailed(core, tenantId, id, checks, failed);
		core.append(tenantId, core.sys(tenantId).actor, id, { type: "executor.changed", executor: fallback, reason: `${last} 自检用尽仍有检查不通过，换成契约里的备选从头做` });
		core.update(tenantId, id, (s) => {
			s.selfRetries = s.formatRepairs = 0;
			s.nextReason = "first";
			s.feedback = fallbackFeedback(last, failureText(failed));
			delete s.submission;
			delete s.repair;
			delete s.hardened;
			s.noFallback = true;
			renewWorkspace(core, tenantId, id, s);
		});
	});
}

/** 检查跑一次就要这么久的仓库，反证等不起 */
const SLOW_CHECKS_MS = 5 * 60_000;
const COUNTER_TOTAL_MS = 20 * 60_000;

const worthCounter = (core: Core, diff: WorkspaceDiff, checks: Check[]): boolean =>
	core.settings.executor.fork !== undefined && core.settings.counterMs > 0 && !diff.truncated && checks.length > 0 && checks.every((c) => c.status === "pass")
	&& diff.files.some((p) => classifyFile(p) !== "doc");

const notRun = (repo: string, why: string): CounterInfo => ({ repo, checks: [], dropped: [], idle: [], unreached: [], tried: 0, caught: 0, missed: [], left: 0, held: [], live: false, skipped: clip(why, 300) });

/** 压根没做反证的，只告诉风险引擎为什么，不当证据存。没有机器检查时不必说：那就是没有检查跑到 */
function noCounter(core: Core, repo: string, diff: WorkspaceDiff, checks: Check[]): { counter: CounterInfo } | undefined {
	if (checks.length === 0) return undefined;
	const { executor, counterMs } = core.settings;
	return { counter: notRun(repo, !executor.fork ? "执行端没有能拿来改坏的副本" : counterMs <= 0 ? "反证关掉了" : diff.truncated ? "改动太大，没有取全" : "检查没有全部通过") };
}

/** 做不成的写明原因，风险照旧按「没有证明」算 */
async function counterReport(core: Core, driver: Driver, submission: Submission, diff: WorkspaceDiff, checks: Check[]): Promise<CounterInfo | undefined> {
	const { executor, counterMs, checkTimeoutMs } = core.settings;
	if (!executor.fork) return undefined;
	const { repo } = submission;
	const skipped = (why: string) => notRun(repo, why);
	const commands = [...new Set(checks.map((c) => c.criterion.command!))];
	driver.busy = true;
	try {
		const files = parseDiff(diff.text);
		const once = checks.reduce((n, c) => n + (c.ms ?? 0), 0);
		if (once > SLOW_CHECKS_MS) return skipped(`检查跑一次要 ${Math.round(once / 60_000)} 分钟，太慢`);
		const signal = AbortSignal.any([driver.cancel.signal, AbortSignal.timeout(COUNTER_TOTAL_MS)]);
		const used = criteriaCommandFiles(commands);
		const fork = await executor.fork(core.sessionOf(driver.tenantId, driver.taskId, repo), signal);
		try {
			return {
				repo, ...await counterCheck({
					files, commands, fork, signal, budgetMs: counterMs, commandMs: checkTimeoutMs,
					isCheck: (p) => used.some((e) => matchesCriteriaFile(e, repo, p)),
					isTest: (p) => classifyFile(p) === "test", isInert: (p) => classifyFile(p) === "doc",
				}),
			};
		} finally {
			await fork.close();
		}
	} catch (err) {
		return driver.dead ? undefined : skipped(errorText(err));
	} finally {
		driver.busy = false;
	}
}

/** 命令跑过的仓库内脚本读出来给风险引擎；开不了副本或读不到就按看不出算 */
async function commandScripts(core: Core, driver: Driver, repo: string, commands: string[]): Promise<RiskInput["scripts"]> {
	const { executor } = core.settings;
	if (!executor.fork) return undefined;
	let fork: ReturnType<NonNullable<typeof executor.fork>> | undefined;
	driver.busy = true;
	try {
		return await readScripts(commands, async (path) => (await (fork ??= executor.fork!(core.sessionOf(driver.tenantId, driver.taskId, repo), driver.cancel.signal))).read(path));
	} catch {
		return undefined;
	} finally {
		driver.busy = false;
		await fork?.then((f) => f.close(), () => {});
	}
}

const counterRef = (core: Core, submission: Submission, counter: CounterInfo): EvidenceRef => ({
	id: core.newId("ev"), kind: "counter", title: "反证：检查管不管用", criterionIds: [], collectedBy: "system", runId: submission.runId, counter,
});

/** 缺口先让 agent 自己补一轮，不拿去占人的注意力；补完还在的才交给人 */
function strengthen(core: Core, tenantId: string, taskId: string, checks: Check[], counter: CounterInfo): void {
	const n = counter.missed.length + counter.idle.length + loosened(counter).length;
	core.tx(() => {
		core.append(tenantId, core.sys(tenantId).actor, taskId,
			...[...checks.map((c) => c.evidence), counterRef(core, core.state(tenantId, taskId).submission!, counter)].map((evidence): TaskEventBody => ({ type: "evidence.attached", evidence })),
			{ type: "self_check.failed", reason: `检查通过了，但反证找出 ${n} 处漏洞，先让 agent 补上测试` },
		);
		core.update(tenantId, taskId, (s) => {
			s.hardened = true;
			s.nextReason = "checks_weak";
			s.feedback = counterFeedback(counter);
			delete s.submission;
		});
	});
}

function riskInput(core: Core, task: Task, repo: string, diff: WorkspaceDiff | undefined, commands: string[]): RiskInput {
	const { db } = core.settings;
	const { tenantId, id, taskType } = task;
	const recent = core.autonomy.recentRecord(core.sys(tenantId), { taskType, repo });
	return {
		task,
		diffs: diff ? [{ repo, text: diff.text }] : [],
		commands,
		history: { ...core.autonomy.tally(core.sys(tenantId), { taskType, repo }), recent },
		knownExtensions: db.all<{ ext: string }>("SELECT ext FROM tna_orch_extensions WHERE tenant_id=? AND repo=?", tenantId, repo).map((r) => r.ext),
		criteriaCommandFiles: criteriaCommandFiles((task.contract?.criteria ?? []).flatMap((c) => c.command ?? [])),
	};
}

async function verifierReport(core: Core, request: VerifyRequest, haveDiff: boolean, purse: Purse, meter: Meter, cancel: AbortSignal): Promise<VerifierReport> {
	const unavailable = (why: string): VerifierReport => ({
		id: core.newId("vr"), model: "", independentModel: false, conclusion: "unavailable",
		findings: [{ severity: "warn", text: `独立验证不可用：${why}` }], at: core.now(),
	});
	// 没有改动内容时让验证器判断，等于让它对空气下结论
	if (!haveDiff) return unavailable("没有取到改动内容");
	// 批次串行、各有单次时限：总时限要容得下全部批次；超时后中止，别继续计费
	const expired = new AbortController();
	const signal = AbortSignal.any([cancel, expired.signal]);
	const take = purse.admit("verify", signal);
	const held: (() => void)[] = [];
	const admit = async () => {
		const release = await take();
		if (release) held.push(release);
		return release;
	};
	try {
		return await core.withTimeout(core.settings.verify({ ...request, admit, signal }, purse.meter("verify", meter)), core.settings.modelTimeoutMs * DEFAULT_MAX_BATCHES);
	} catch (err) {
		return unavailable(clip(errorText(err), 200));
	} finally {
		expired.abort();
		// 不理会中止的验证器也不能一直占着余额
		for (const release of held) release();
	}
}

/** 模型的不可逆复核（§6.4.2）。没取到改动、调用出错都算没看过，写明原因 */
async function irreversibleReview(core: Core, task: Task, input: RiskInput, diff: WorkspaceDiff | undefined, submission: Submission, purse: Purse, reviewed: Record<string, ReviewedBatch>, onCapacity: (capacity: Capacity) => void, meter: Meter, cancel: AbortSignal): Promise<IrreversibleReview> {
	const { reviewIrreversible, modelTimeoutMs } = core.settings;
	const { diffs } = input;
	const commands = reviewedCommands(input);
	const none = noReviewer({ diffs, commands, now: core.now() });
	if (!reviewIrreversible) return none;
	const signal = AbortSignal.any([cancel, AbortSignal.timeout(modelTimeoutMs * DEFAULT_MAX_BATCHES)]);
	try {
		const review: IrreversibleReview | undefined = await reviewIrreversible({
			diffs: diffs.map((d) => ({ ...d, truncated: diff?.truncated ?? false })), commands,
			executorModel: submission.executor ?? core.executorOf(task).label, goal: task.intent.goal, signal, onCapacity, ...(core.state(task.tenantId, task.id).authors ? { authors: core.state(task.tenantId, task.id).authors! } : {}),
			admit: purse.admit("irreversible", signal), reviewed,
		}, purse.meter("irreversible", meter));
		if (!wellFormed(review)) return { ...none, status: "failed", why: "模型的回答不合格式" };
		if (diff) return review;
		// 只看了命令
		return { ...review, status: review.status === "complete" || review.status === "partial" ? "partial" : "failed", why: [review.why, "没有取到改动内容"].filter(Boolean).join("；") };
	} catch (err) {
		return { ...none, status: "failed", why: clip(errorText(err), 200) };
	}
}

/** 模型认为不可逆的逐条落成证据：人标「说错了」时按它指认，误报率从这里数 */
function raised(core: Core, submission: Submission, review: IrreversibleReview): EvidenceRef[] {
	return review.findings.map((finding) => {
		finding.evidenceId = core.newId("ev");
		return {
			id: finding.evidenceId, kind: "irreversible", title: describeFinding(finding),
			ok: false, criterionIds: [], collectedBy: "verifier", runId: submission.runId,
		};
	});
}

export const NO_PREVIEW = "界面截图没有采到：没有配置预览。在仓库目录运行 tna add 按提示配好";

/**
 * 阻断意见各落成一条证据；指着某条标准的，那条就是被推翻了。只会改成未通过，从不改成通过。
 * 机器检查已经没过的不重复记。
 */
function contradict(core: Core, submission: Submission, report: VerifierReport, results: { criterionId: string; status: Criterion["status"]; evidenceRefs: string[] }[]): EvidenceRef[] {
	const out: EvidenceRef[] = [];
	const failed = new Set(results.filter((r) => r.status === "fail").map((r) => r.criterionId));
	for (const finding of report.findings) {
		if (finding.severity !== "blocker" || (finding.criterionId !== undefined && failed.has(finding.criterionId))) continue;
		const proof: EvidenceRef = {
			id: core.newId("ev"), kind: "verifier", title: finding.text, ok: false, collectedBy: "verifier", runId: submission.runId,
			criterionIds: finding.criterionId === undefined ? [] : [finding.criterionId],
		};
		out.push(proof);
		finding.evidenceId = proof.id;
		const result = results.find((r) => r.criterionId === finding.criterionId);
		if (result) {
			result.status = "fail";
			result.evidenceRefs = [...result.evidenceRefs, proof.id];
		}
	}
	return out;
}

/** 编排器自己知道的缺口并进风险结论：只能抬高 */
function harden(risk: RiskAssessment, diff: WorkspaceDiff | undefined, unverified: string[], failures: string[], commandsDropped: number, blind: boolean): RiskAssessment {
	const reasons = [...risk.reasons];
	const gaps = [...unverified];
	let level = risk.level;
	const atLeast = (min: RiskLevel) => { if (RISK_ORDER[level] < RISK_ORDER[min]) level = min; };
	if (!diff || diff.truncated) {
		atLeast("R3");
		reasons.push(`分析失败：${diff ? "diff 超过采集上限被截断" : "无法采集 diff"}`);
		gaps.push(diff ? "diff 被截断，末尾的改动没有经过任何检查" : "没有取到改动内容，本次改动没有经过任何检查");
	}
	const mismatch = diff && !diff.truncated ? inconsistentDiff(diff) : undefined;
	if (mismatch) {
		atLeast("R3");
		reasons.push(`分析失败：diff 正文与改动文件清单不一致（${mismatch}）`);
		gaps.push("diff 正文与改动文件清单不一致，有改动没有经过任何检查");
	}
	if (diff && /^[+-]Subproject commit /m.test(diff.text)) {
		atLeast("R2");
		gaps.push("改动包含子模块指针（gitlink），其指向的内容没有经过任何检查");
	}
	// 实测结果是坏的：不会因为判据都过了就算没事
	if (failures.length > 0) {
		atLeast("R2");
		reasons.push(...failures);
	}
	if (blind) atLeast("R2");
	if (commandsDropped) {
		atLeast("R3");
		const gap = `命令超出记录上限，至少 ${commandsDropped} 条没有记下，分析不了它们做了什么`;
		reasons.push(`分析失败：${gap}`);
		gaps.push(gap);
	}
	if (gaps.length > 0) atLeast("R1");
	return { ...risk, level, reasons, unverified: [...new Set([...risk.unverified.filter((u) => u !== MISSING_SHOTS || !gaps.some((g) => g.startsWith(SHOTS_GAP))), ...gaps])] };
}
