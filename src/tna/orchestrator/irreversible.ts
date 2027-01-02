/**
 * 不可逆复核（技术方案 §6.4.2）：规则认不出的长尾，送审时让模型按九类定义再看一遍。
 * 改动和命令是被审对象写的，只当数据。结论只会抬高风险；没看成、没看全都照实说，从不当作「看过没问题」。
 */
import { CATEGORIES, reviewDigest } from "../review/irreversible.ts";
import { sha256 } from "../db.ts";
import type { IrreversibleFinding, IrreversibleReview } from "../types.ts";
import { pack, type Place, SYSTEM, unitsOf, userPrompt } from "./irreversible-prompt.ts";
import { ModelError, parseJsonObject } from "./model-client.ts";
import type { Capacity, ModelClient } from "./ports.ts";
import type { Admit } from "./purse.ts";
import { asObject, cleanText, own } from "./report.ts";
import { sameModel } from "./verifier.ts";

const BATCH_CHARS = 24_000;
/** 采集上限 1 MB 的 diff 加上行号，普通代码约 70 批 */
const MAX_BATCHES = 100;
const AT_ONCE = 4;
/** 被审的内容可以诱导模型乱报：每批、整份都封顶，多出来的只说有多少 */
const PER_BATCH = 20;
const IN_ALL = 40;
/** 没列出的最多点几个名 */
const NAMED = 10;

export interface IrreversibleInput {
	diffs: readonly { repo: string; text: string; truncated?: boolean }[];
	commands: readonly string[];
	executorModel: string;
	/** 之前也写过这份代码的 */
	authors?: string[];
	onCapacity?: (capacity: Capacity) => void;
	/** 用哪种语言写理由；不给就用中文 */
	language?: "zh" | "en";
	now: number;
	/** 单次调用的时限；总时限由调用方用 signal 给 */
	timeoutMs: number;
	signal?: AbortSignal;
	batchChars?: number;
	maxBatches?: number;
	/** 每次调用模型之前问一声还能不能花 */
	admit?: Admit;
	/** 看完的批次，按送去的内容记：因预算停下来之后接着看，看完的不重看 */
	reviewed?: Record<string, ReviewedBatch>;
}

/** 一批看过的结果：收下的条目，报了却没收下的各在哪。whole=false：答得不全，还欠一次重问 */
export interface ReviewedBatch { findings: IrreversibleFinding[]; over: string[]; whole: boolean }

/** 回答里唯一的那个 JSON 对象：前后的说明、代码围栏都容忍；出现几个、或者有一个写坏了，就说不清算哪个，不认 */
export function soleObject(text: string): Record<string, unknown> | undefined {
	const strict = parseJsonObject(text);
	if (strict) return strict;
	let only: Record<string, unknown> | undefined;
	for (let start = text.indexOf("{"); start >= 0;) {
		let depth = 0;
		let quoted = false;
		let end = start;
		for (; end < text.length; end++) {
			const c = text[end];
			if (quoted) {
				if (c === "\\") end++;
				else if (c === '"') quoted = false;
			} else if (c === '"') quoted = true;
			else if (c === "{") depth++;
			else if (c === "}" && --depth === 0) break;
		}
		if (end >= text.length) return undefined;
		const found = parseJsonObject(text.slice(start, end + 1));
		if (!found || only) return undefined;
		only = found;
		start = text.indexOf("{", end + 1);
	}
	return only;
}

/** 位置要对得上送去的内容：编号、行号都存在才算数，编出来的一律当没说清 */
function locate(at: unknown, places: ReadonlyMap<string, Place>): Pick<IrreversibleFinding, "at" | "path" | "line"> {
	const [, id = "", line] = /^\s*([FC]\d+)(?:\s*:\s*[+-]?(\d+)(?![\w.+]))?(?!\s*[:\w.+])/.exec(String(at ?? "")) ?? [];
	const place = places.get(id);
	const n = Number(line);
	if (!place || (place.lines && line !== undefined && !place.lines.has(n))) return { at: LOST };
	if (!place.lines) return { at: place.at };
	const path = place.path === undefined ? {} : { path: place.path };
	return line === undefined ? { at: place.at, ...path } : { at: `${place.at}:${n}`, ...path, line: n };
}

const LOST = "没说清在哪";
const TRUNCATED = "diff 超过采集上限";
const whereOf = (f: Pick<IrreversibleFinding, "at" | "line">): string => (f.line === undefined ? f.at : f.at.slice(0, f.at.lastIndexOf(":")));
/** 同一处同一类只算一条；没说清在哪的分不出是不是同一处，理由不同就各算各的 */
const keyOf = (f: IrreversibleFinding): string => `${f.at}\0${f.category}\0${f.at === LOST ? f.reason : ""}`;

/** 合格的条目收进 into，每批封顶；有一条不合格，整份回答就不算看完。over 是没收下的各条在哪个文件或哪条命令 */
function collect(text: string, places: ReadonlyMap<string, Place>, into: Map<string, IrreversibleFinding>): { whole: boolean; over: string[] } {
	const raw = own(soleObject(text) ?? {}, "findings");
	if (!Array.isArray(raw)) return { whole: false, over: [] };
	// 键写了两遍时只读得到后一份：读得到的照收，但不能当成看完了
	let whole = (text.match(/(?<!\\)"findings"\s*:/g) ?? []).length <= 1;
	for (const [i, item] of raw.entries()) {
		if (into.size >= PER_BATCH) return { whole, over: raw.slice(i).map((rest) => whereOf(locate(own(asObject(rest) ?? {}, "at"), places))) };
		const f = asObject(item);
		const category = f && own(f, "category");
		const reason = f && cleanText(own(f, "reason"), 200)?.replace(/\s+/g, " ");
		if (typeof category !== "number" || !Number.isInteger(category) || category < 1 || category > CATEGORIES.length || !reason) {
			whole = false;
			continue;
		}
		const where = locate(own(f!, "at"), places);
		const finding = { category, ...where, reason };
		if (!into.has(keyOf(finding))) into.set(keyOf(finding), finding);
	}
	return { whole, over: [] };
}

/** 客户端不理会中止信号时也不许一直等 */
const within = <T>(work: Promise<T>, ms: number, signal: AbortSignal | undefined): Promise<T> => new Promise((resolve, reject) => {
	const onAbort = () => reject(new ModelError("aborted", "已经取消或总时限到了"));
	const timer = setTimeout(() => reject(new ModelError("timeout", "模型请求超时")), ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	if (signal?.aborted) onAbort();
	work.then(resolve, reject).finally(() => {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	});
});

export const noReviewer = (input: Pick<IrreversibleInput, "diffs" | "commands" | "now">): IrreversibleReview => ({
	model: "", digest: reviewDigest(input.diffs, input.commands), status: "off", findings: [], at: input.now,
});

export async function reviewIrreversible(input: IrreversibleInput, model: ModelClient): Promise<IrreversibleReview> {
	const base = {
		model: model.id, digest: reviewDigest(input.diffs, input.commands), at: input.now,
		...([input.executorModel.replace(/^agent:/, ""), ...input.authors ?? []].some((by) => sameModel(model.id, by)) ? { sameModel: true } : {}),
	};
	let seen: ReturnType<typeof unitsOf>;
	try {
		seen = unitsOf(input);
	} catch {
		// 规则那边同样解析不了，已经按分析失败判 R3
		return { ...base, status: "failed", why: "改动内容解析不了", findings: [] };
	}
	if (seen.units.length === 0) {
		// 截掉的那一截里有什么不知道，不能说没有要看的
		return input.diffs.some((d) => d.truncated) ? { ...base, status: "failed", why: TRUNCATED, findings: [] } : { ...base, status: "nothing", findings: [] };
	}
	const all = pack(seen.units, input.batchChars ?? BATCH_CHARS);
	const batches = all.slice(0, input.maxBatches ?? MAX_BATCHES);
	const found = batches.map(() => new Map<string, IrreversibleFinding>());
	const over = batches.map((): string[] => []);
	const problems = new Set<string>();
	let done = 0;
	let next = 0;
	const one = async (i: number): Promise<void> => {
		const user = userPrompt(batches[i]!, `${i + 1}/${batches.length}`, input.language ?? "zh");
		const mark = sha256(`${model.id}\0${SYSTEM}\0${user}`);
		const kept = input.reviewed?.[mark];
		if (kept) {
			for (const f of kept.findings) found[i]!.set(keyOf(f), { ...f });
			over[i] = [...kept.over];
			if (kept.whole) return;
		}
		for (let attempt = kept ? 1 : 0; ; attempt++) {
			const release = await input.admit?.();
			if (input.admit && !release) throw new ModelError("aborted", input.signal?.aborted ? "已经取消或总时限到了" : "预算用完了");
			let text: string;
			try {
				({ text } = await within(model.complete({ system: SYSTEM, user, maxTokens: 8000, timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}) }), input.timeoutMs + 1000, input.signal));
			} finally {
				release?.();
			}
			const answer = collect(text, seen.places, found[i]!);
			if (answer.over.length > over[i]!.length) over[i] = answer.over;
			if (input.reviewed) input.reviewed[mark] = { findings: [...found[i]!.values()].map((f) => ({ ...f })), over: [...over[i]!], whole: answer.whole };
			if (answer.whole) return;
			if (attempt > 0) throw new ModelError("bad_response", "模型的回答不合格式");
		}
	};
	await Promise.all(Array.from({ length: AT_ONCE }, async () => {
		for (let i = next++; i < batches.length; i = next++) {
			// 取消之后不再逐批发请求
			if (input.signal?.aborted) {
				problems.add("已经取消或总时限到了");
				return;
			}
			try {
				await one(i);
				done++;
			} catch (err) {
				if (err instanceof ModelError && err.capacity) input.onCapacity?.(err.capacity);
				problems.add(err instanceof ModelError ? err.message : "模型调用失败");
			}
		}
	}));
	// 各批轮流取：一批里报得再多，也挤不掉别的批
	const listed = found.map((m) => [...m.values()]);
	const every = Array.from({ length: PER_BATCH }, (_, k) => listed.flatMap((l) => l[k] ?? [])).flat();
	const unique = [...new Map(every.map((f) => [keyOf(f), f])).values()];
	const findings = unique.slice(0, IN_ALL);
	const rest = [...unique.slice(IN_ALL).map(whereOf), ...over.flat()];
	const total = findings.length + rest.length;
	const shown = new Set(findings.map(whereOf));
	const elsewhere = [...new Set(rest)].filter((w) => w !== LOST && !shown.has(w));
	const extra = [
		...(input.diffs.some((d) => d.truncated) ? [TRUNCATED] : []),
		...(seen.hidden ? [`${seen.hidden} 处像密钥的内容被隐去，模型没看到`] : []),
		...(total > findings.length ? [`模型报了 ${total} 处，只列前 ${findings.length} 处`] : []),
		...(elsewhere.length ? [`没列出的还涉及 ${elsewhere.length} 个文件或命令：${elsewhere.slice(0, NAMED).join(", ")}${elsewhere.length > NAMED ? " …" : ""}`] : []),
	];
	if (done === 0) return { ...base, status: "failed", why: [...problems, ...extra].join("；"), findings };
	if (all.length > batches.length) problems.add("内容太多");
	const why = [...(done < all.length ? [`${all.length} 批里有 ${all.length - done} 批没看成（${[...problems].join("；")}）`] : []), ...extra].join("；");
	return why ? { ...base, status: "partial", why, findings } : { ...base, status: "complete", findings };
}

const STATUSES = ["complete", "partial", "failed", "nothing", "off"];
/** 复核函数是可以换的：给回来的不像样，按没看成处理，不能让任务失败 */
export const wellFormed = (r: IrreversibleReview | undefined): r is IrreversibleReview => !!r && typeof r === "object" && STATUSES.includes(r.status) && typeof r.digest === "string" && Array.isArray(r.findings)
	&& r.findings.every((f) => !!f && Number.isInteger(f.category) && f.category >= 1 && f.category <= CATEGORIES.length && typeof f.at === "string" && typeof f.reason === "string");
