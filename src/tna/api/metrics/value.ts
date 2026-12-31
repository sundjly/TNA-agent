/** 北极星与它的护栏：14 天观察期、VOAH、交付周期、逃逸缺陷，以及相对基线的倍数。 */
import { liveAt } from "../../task/machine.ts";
import { type Baseline, type BaselineRow, MIN_OWN_SAMPLES, MIN_SAMPLES } from "../../enterprise/baseline.ts";
import { covers, hoursWithin, type OutsideTime, PERIOD_DAYS } from "../../enterprise/outside-time.ts";
import { type RequirementSize, SIZE_POINTS, type Task, type TaskEvent } from "../../types.ts";
import { type GroupRow, type MetricItem, middle, ratio, tally, treeOf } from "./common.ts";

export const OBSERVATION_MS = 14 * 86_400_000;

export interface Observed {
	task: Task;
	tree: Task[];
	/** 上线时间；没见到上线的是验收时间，只用来归入时段 */
	at: number;
	/** unreleased = 已验收、没见到上线：不进 VOAH，也没有周期 */
	state: "unreleased" | "observing" | "clean" | "defective";
}

export function observe(task: Task, byId: ReadonlyMap<string, Task>, eventsOf: (taskId: string) => readonly TaskEvent[], now: number): Observed | undefined {
	const accepted = task.enteredAt.accepted;
	if (task.state !== "accepted" || accepted === undefined) return undefined;
	const tree = treeOf(byId, task);
	const release = liveAt(task);
	const at = release ?? accepted;
	const defects = tree.flatMap((t) => {
		const own = eventsOf(t.id).filter((e) => e.body.type === "defect.escaped").map((e) => e.at);
		// 投影里有计数却找不到事件：时间不明，按期内算
		return own.length > 0 || t.escapedDefects === 0 ? own : [at];
	});
	// 倒填的上线时间跳不过观察期：从登记那一刻起算
	const told = eventsOf(task.id).find((e) => e.body.type === "release.recorded" && e.body.at === release && e.body.how === task.releasedHow)?.at ?? at;
	const end = Math.max(at, told) + OBSERVATION_MS;
	return { task, tree, at, state: release === undefined ? "unreleased" : defects.some((d) => d < end) ? "defective" : now < end ? "observing" : "clean" };
}

export interface ValueInput {
	/** 已验收的顶层任务，含不是需求的；逃逸缺陷率按它们算 */
	outcomes: readonly Observed[];
	byId: ReadonlyMap<string, Task>;
	requirements: Observed[];
	/** 时间段内每个任务上的注意力毫秒 */
	attention: ReadonlyMap<string, number>;
	/** 不分时间段的；计入分子的需求用它 */
	lifetime: ReadonlyMap<string, number>;
	now: number;
	/** 系统外时间，作废的不在内 */
	outside: readonly OutsideTime[];
	from: number;
	to: number;
	baselines: ReadonlyMap<string, Baseline>;
	/** 验收时记到了查看时间的需求；没记到的不是 0 小时，而是不知道 */
	measured: (r: Observed) => boolean;
	/** 期满且有记录的需求少于这么多，一两个样本说明不了什么 */
	minMeasured: number;
}

const HOUR = 3_600_000;
const pointsOf = (list: readonly Observed[]) => list.reduce((n, r) => n + (r.task.size ? SIZE_POINTS[r.task.size] : 0), 0);
/** 上游的时钟可能比这边快：不让提出时间晚过进入本系统的时间 */
const proposedAt = (r: Observed): number | undefined => (r.task.origin?.proposedAt === undefined ? undefined : Math.min(r.task.origin.proposedAt, r.task.createdAt));
const cycleOf = (r: Observed) => r.at - (proposedAt(r) ?? r.task.createdAt);
const shipped = (list: readonly Observed[]) => list.filter((r) => r.state !== "unreleased");

/** 进分子的：期满、没有缺陷、记到了查看时间 */
const countedIn = (input: ValueInput): Observed[] => input.requirements.filter((r) => r.state === "clean" && input.measured(r));
const idsOf = (list: readonly Observed[]) => new Set(list.flatMap((r) => r.tree.map((t) => t.id)));
/** 统计时段往前放宽到计入的需求里最早进入系统的那个：它们的时间要整个算进来 */
const startOf = (counted: readonly Observed[], from: number): number => Math.min(from === 0 ? Number.MAX_SAFE_INTEGER : from, ...counted.map((r) => r.task.createdAt));

/** 计入的系统外小时，分按需求登记的和按时段登记的；观察中的需求名下的不计，和线上的一样 */
function outsideHours(input: ValueInput): { project: string; taskId?: string; hours: number }[] {
	const held = heldTasks(input);
	const all = countedIn(input);
	const whole = idsOf(all);
	return input.outside.flatMap((r) => {
		if (r.taskId !== undefined && held.has(r.taskId)) return [];
		if (r.taskId !== undefined && whole.has(r.taskId)) return [{ project: r.project, taskId: r.taskId, hours: r.hours }];
		const own = r.taskId === undefined ? all.filter((o) => o.task.project === r.project) : [];
		const hours = hoursWithin(r, Math.min(input.from, startOf(own, input.from)), input.to);
		return hours === undefined ? [] : [{ project: r.project, ...(r.taskId === undefined ? {} : { taskId: r.taskId }), hours }];
	});
}
const heldTasks = (input: ValueInput) => new Set(input.requirements.filter((r) => r.state === "observing").flatMap((r) => r.tree.map((t) => t.id)));

/** 仍在观察期的需求，点数和花在它身上的注意力都先不算；进了分子的，注意力整个算进来。只动一边会让结果偏低或偏高 */
function settledAttention(input: ValueInput): Map<string, number> {
	const held = heldTasks(input);
	const whole = idsOf(countedIn(input));
	return new Map([...[...input.attention].filter(([id]) => !held.has(id) && !whole.has(id)), ...[...input.lifetime].filter(([id]) => whole.has(id))]);
}

/** 系统外时间登记齐了没有：每个计入的需求都登记过，或按时段的登记盖满了整段。返回还差什么 */
function outsideGap(input: ValueInput, project: string, counted: readonly Observed[]): string | undefined {
	const own = input.outside.filter((r) => r.project === project);
	const named = new Set(own.flatMap((r) => r.taskId ?? []));
	const told = counted.filter((r) => r.tree.some((t) => named.has(t.id))).length;
	if (told === counted.length) return undefined;
	// 最近两周还没过完，本来就不能登记
	if (covers(own, startOf(counted, input.from), Math.min(input.to, input.now - PERIOD_DAYS * 24 * HOUR))) return undefined;
	return own.length === 0 ? "线上时间不含会议" : `系统外时间只登记了 ${told}/${counted.length} 个需求`;
}

const uncalibrated = (samples: number): string => `基线样本全租户合计 ${samples} 条，不足 ${MIN_SAMPLES} 条`;
const NO_BASELINE = "还没有锁定的基线";

export function valueItems(input: ValueInput): MetricItem[] {
	const { requirements } = input;
	const clean = countedIn(input);
	const observing = requirements.filter((r) => r.state === "observing");
	const unreleased = requirements.filter((r) => r.state === "unreleased");
	const merged = unreleased.filter((r) => r.task.releasedAt !== undefined).length;
	const records = outsideHours(input);
	const outside = records.reduce((n, r) => n + r.hours, 0);
	const hours = [...settledAttention(input).values()].reduce((a, b) => a + b, 0) / HOUR + outside;
	const teams = [...new Set(requirements.map((r) => r.task.project))];
	const silent = teams.filter((p) => !records.some((r) => r.project === p)).length;
	const voah = ratio("voah", "每注意力小时已验收需求点（VOAH）", pointsOf(clean), hours, "points_per_hour", {
		target: "相对基线 100 倍",
		note: `只计上线满 14 天、期内无逃逸缺陷且记到了查看时间的需求；没见到上线的不计。注意力含花在未验收和未见上线任务上的，不含观察中需求的；其中系统外登记 ${Math.round(outside * 10) / 10} 小时，${silent} 个团队没有登记，线上时间不含会议`,
	});
	const calibrated = [...input.baselines.values()].some((b) => b.sufficient);
	const pending = input.baselines.size === 0 ? NO_BASELINE : !calibrated ? uncalibrated(Math.max(...[...input.baselines.values()].map((b) => b.tenantSamples)))
		: clean.length < input.minMeasured ? `期满且有查看记录的需求只有 ${clean.length} 个，至少要 ${input.minMeasured} 个` : undefined;
	return [
		pending === undefined ? voah : { ...voah, value: null, pending },
		tally("accepted_unreleased", "已验收、未见上线的需求点", pointsOf(unreleased), requirements.length, { note: `${unreleased.length} 个需求没有上线记录，不计入 VOAH，其中 ${merged} 个是升级前按合并记下的，合并不等于上线。可以在任务页登记上线，或在仓库配置里写明 mergeIsRelease；分母是已验收的需求数` }),
		ratio("observing_share", "仍在 14 天观察期的需求占比", observing.length, requirements.length, "ratio", { note: `共 ${pointsOf(observing)} 点，期满且无逃逸缺陷后计入 VOAH` }),
	];
}

export function cycleItem(requirements: readonly Observed[]): MetricItem {
	const live = shipped(requirements);
	const value = middle(live.map(cycleOf));
	const proxies = live.filter((r) => proposedAt(r) === undefined).length;
	const missing = requirements.length - live.length;
	return {
		id: "cycle_ms", label: "需求交付周期", value, unit: "ms", numerator: value ?? 0, denominator: live.length, target: "≤ 1 个工作日",
		note: proxies === 0 ? `中位数；分母是样本数。从需求被提出到上线，日历时间；另有 ${missing} 个没见到上线，不计入`
			: `中位数；分母是样本数。代理值：从需求被提出到上线，其中 ${proxies} 个没有上游的提出时间，以进入本系统的时间代替，日历时间；另有 ${missing} 个没见到上线，不计入`,
	};
}

/** 逃逸缺陷率按顶层任务算：整棵树里任何一处出过缺陷都算这一个 */
const escapedIn = (list: readonly Observed[]): number => list.filter((r) => r.tree.some((t) => t.escapedDefects > 0)).length;
export const escapedItem = (outcomes: readonly Observed[]): MetricItem =>
	ratio("escaped_defect_rate", "逃逸缺陷率", escapedIn(outcomes), outcomes.length, "ratio", { target: "不高于基线", note: "按已验收的顶层任务算，子任务出的缺陷算在它头上；只含有人在系统里登记过的缺陷。按团队和基线比的那张表只算需求" });

const SIZES: readonly (RequirementSize | null)[] = [null, "S", "M", "L"];

export interface Groups { voah: GroupRow[]; cycle_ms: GroupRow[]; escaped_rate: GroupRow[] }

export function groupRows(input: ValueInput): Groups {
	const attention = settledAttention(input);
	const outside = outsideHours(input);
	const sizeOf = new Map(input.requirements.flatMap((r) => r.tree.map((t) => [t.id, r.task.size] as const)));
	const out: Groups = { voah: [], cycle_ms: [], escaped_rate: [] };
	const projects = [...new Set([...input.outcomes.map((r) => r.task.project), ...input.baselines.keys()])].sort();
	for (const project of projects) for (const size of SIZES) {
		const baseline = input.baselines.get(project);
		const base = baseline?.rows.find((r) => r.size === size);
		const own = input.requirements.filter((r) => r.task.project === project && (size === null || r.task.size === size));
		if (own.length === 0 && !base?.samples && !(size === null && input.outcomes.some((r) => r.task.project === project))) continue;
		const row = (numerator: number, denominator: number, value: number | null, pick: (b: BaselineRow) => number | null, multiple?: (now: number, then: number) => number | null, missing?: string): GroupRow => {
			const then = base ? pick(base) : null;
			const pending = !multiple ? undefined : !baseline ? NO_BASELINE : !baseline.sufficient ? uncalibrated(baseline.tenantSamples)
				: baseline.samples < MIN_OWN_SAMPLES ? `本项目的基线只有 ${baseline.samples} 条样本，不足 ${MIN_OWN_SAMPLES} 条` : missing;
			return {
				project, size, value, numerator, denominator,
				baseline: baseline && base ? { version: baseline.version, value: then, samples: base.samples, tenantSamples: baseline.tenantSamples, sufficient: baseline.sufficient } : null,
				multiple: !multiple || pending !== undefined || value === null || then === null ? null : multiple(value, then),
				...(pending === undefined ? {} : { pending }),
			};
		};
		const mine = (id: string | undefined): boolean => size === null || (id !== undefined && sizeOf.get(id) === size);
		// 团队合计含该项目上不属于任何需求的零散任务；分档只含该档需求自己的
		const ms = [...attention].filter(([id]) => input.byId.get(id)?.project === project && mine(id)).reduce((n, [, v]) => n + v, 0);
		const told = outside.filter((r) => r.project === project && mine(r.taskId));
		const outsideTotal = told.reduce((n, r) => n + r.hours, 0);
		const hours = ms / HOUR + outsideTotal;
		const counted = countedIn(input).filter((r) => own.includes(r));
		const points = pointsOf(counted);
		const few = counted.length < input.minMeasured;
		const missing = few ? `期满且有查看记录的需求只有 ${counted.length} 个，至少要 ${input.minMeasured} 个`
			: size !== null && outside.some((r) => r.project === project && r.taskId === undefined) ? "按时段登记的系统外时间分不到规模档"
				: outsideGap(input, project, counted);
		out.voah.push({ ...row(points, hours, hours === 0 || !baseline?.sufficient || few ? null : points / hours, (b) => b.voah, (now, then) => (then === 0 ? null : now / then), missing), outsideHours: outsideTotal });
		const live = shipped(own);
		const cycle = middle(live.map(cycleOf));
		const proxies = live.filter((r) => proposedAt(r) === undefined).length;
		out.cycle_ms.push(row(cycle ?? 0, live.length, cycle, (b) => b.cycleMs, (now, then) => (now === 0 ? null : then / now), proxies === 0 ? undefined : `${proxies} 个需求没有上游的提出时间，周期是代理值`));
		// 基线里只有需求，并排比就也只算需求
		out.escaped_rate.push(row(escapedIn(own), own.length, own.length === 0 ? null : escapedIn(own) / own.length, (b) => b.escapedRate));
	}
	return out;
}
