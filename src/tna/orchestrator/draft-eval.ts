/** 契约起草的回放评测（技术方案 §6.1）：同一批任务用现在的提示词和逻辑重新起草，比判据写得够不够。 */
import type { Criterion } from "../types.ts";
import { isFiller, missingCriterion } from "../task/high-risk.ts";
import { isRisky } from "./risky.ts";
import { draftContract, type ProjectInfo } from "./drafter.ts";
import type { ModelClient } from "./ports.ts";

export interface DraftCase {
	id: string;
	goal: string;
	background?: string;
	taskType: string;
	/** 人标的：做错了收不回来，或者碰到钱、权限、线上数据 */
	highRisk: boolean;
	/** 这件事的判据至少要说到的几点；每点给几种说法，说到一种就算 */
	points: string[][];
	/** 冻结的模型回答，原样喂给解析 */
	answer: string;
}

export interface DraftScore {
	cases: number;
	/** 该说到的点里说到了几个；只数不是系统补的判据 */
	points: { hit: number; total: number };
	/** 判据里系统补的占几条 */
	filler: { count: number; total: number };
	/** 回答用不上、退回通用模板的 */
	fallback: string[];
	missed: { id: string; point: string }[];
	/** 高风险却只有系统补的判据，而又没有被拦下的；应当恒为空 */
	unguarded: string[];
}

export interface RiskScore { truePositive: number; positive: number; predicted: number; missed: string[]; falseAlarm: string[] }

/** 只看目标认不认得出高风险，不用模型 */
export function scoreHighRisk(cases: readonly DraftCase[]): RiskScore {
	const found = cases.map((c) => isRisky(`${c.goal}\n${c.background ?? ""}`));
	return {
		truePositive: cases.filter((c, i) => c.highRisk && found[i]).length,
		positive: cases.filter((c) => c.highRisk).length,
		predicted: found.filter(Boolean).length,
		missed: cases.filter((c, i) => c.highRisk && !found[i]).map((c) => c.id),
		falseAlarm: cases.filter((c, i) => !c.highRisk && found[i]).map((c) => c.id),
	};
}

export interface WordSample { risky: string[]; plain: string[] }

/** 一批单句：认出了几句该认的，又把几句平常的当成高风险 */
export function scoreWords({ risky, plain }: WordSample): { missed: string[]; falseAlarm: string[] } {
	return { missed: risky.filter((s) => !isRisky(s)), falseAlarm: plain.filter(isRisky) };
}

export interface RiskCount { caught: number; positive: number; falseAlarm: number; negative: number; /** 问了模型却没答上来几句；这几句只按词表算 */ silent: number }

/** 同一批句子只看认没认出高风险：不给模型是词表一列，给了就用现在的提示词真起草，取草案最后的结论。只给数，不说是哪几句 */
export async function countRisky({ risky, plain }: WordSample, project: ProjectInfo, model?: ModelClient, atOnce = 1): Promise<RiskCount> {
	const out: RiskCount = { caught: 0, positive: risky.length, falseAlarm: 0, negative: plain.length, silent: 0 };
	const all = [...risky.map((goal) => ({ goal, high: true })), ...plain.map((goal) => ({ goal, high: false }))];
	let next = 0;
	await Promise.all(Array.from({ length: atOnce }, async () => {
		for (let i = next++; i < all.length; i = next++) {
			const { goal, high } = all[i]!;
			const draft = await draftContract({ goal, project, taskType: project.taskTypes[0]!, kind: "task", memoryDefaults: [], ...(model ? { model } : {}) });
			if (draft.risky) out[high ? "caught" : "falseAlarm"]++;
			if (model && draft.risk?.model === undefined) out.silent++;
		}
	}));
	return out;
}

const frozen = (answer: string): ModelClient => ({
	id: "frozen",
	complete: async () => ({ text: answer, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 } }),
});

/** by：frozen 用冻结的回答；none 不用模型；也可以给真的模型 */
export async function scoreDrafts(cases: readonly DraftCase[], project: ProjectInfo, by: "frozen" | "none" | ModelClient): Promise<DraftScore> {
	const out: DraftScore = { cases: cases.length, points: { hit: 0, total: 0 }, filler: { count: 0, total: 0 }, fallback: [], missed: [], unguarded: [] };
	for (const c of cases) {
		const model = by === "none" ? undefined : by === "frozen" ? frozen(c.answer) : by;
		const draft = await draftContract({
			goal: c.goal, project, taskType: c.taskType, kind: "task", memoryDefaults: [], ...(c.background ? { background: c.background } : {}), ...(model ? { model } : {}),
		});
		const { criteria } = draft.contract;
		const real = criteria.filter((x) => !isFiller(x, c.goal));
		out.filler.count += criteria.length - real.length;
		out.filler.total += criteria.length;
		if (draft.origin.kind === "fallback") out.fallback.push(c.id);
		for (const point of c.points) {
			out.points.total++;
			if (real.some((x) => point.some((p) => x.text.includes(p)))) out.points.hit++;
			else out.missed.push({ id: c.id, point: point[0]! });
		}
		if (c.highRisk && draft.risky && real.length === 0 && !missingCriterion(c, criteria, draft.scope, draft.risky)) out.unguarded.push(c.id);
	}
	return out;
}

const grams = (s: string): Set<string> => {
	const flat = s.toLowerCase().replace(/[\s\p{P}]+/gu, "");
	return new Set(Array.from({ length: Math.max(1, flat.length - 1) }, (_, i) => flat.slice(i, i + 2)));
};
const SAME = 0.5;

/** 两条判据说的是不是一回事：同一条命令，或者字面重合一半以上。只是近似 */
export function sameCriterion(a: Pick<Criterion, "text" | "command">, b: Pick<Criterion, "text" | "command">): boolean {
	if (a.command !== undefined || b.command !== undefined) return a.command === b.command;
	const [x, y] = [grams(a.text), grams(b.text)];
	const both = [...x].filter((g) => y.has(g)).length;
	return (2 * both) / (x.size + y.size) >= SAME;
}

/** 人最后确认的判据当标准答案：草案里已经有的几条，人自己补的是哪几条 */
export function againstConfirmed(draft: readonly Criterion[], confirmed: readonly Criterion[], goal: string): { hit: number; total: number; added: string[] } {
	const wanted = confirmed.filter((c) => !isFiller(c, goal));
	const added = wanted.filter((c) => !draft.some((d) => sameCriterion(d, c)));
	return { hit: wanted.length - added.length, total: wanted.length, added: added.map((c) => c.text) };
}
