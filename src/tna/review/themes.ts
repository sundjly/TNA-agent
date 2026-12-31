/** 审阅意见归并（技术方案 §7.2）：哪些字是人写的，两条说的是不是同一件事。纯函数。 */

/** 界面替人填的整句，两种语言。界面文案改了这里要跟着改，`tests/tna-review-themes.test.ts` 会查 */
export const CANNED = ["按评论修改", "Address the comments"] as const;
/** 界面替人列的清单：标题下面以 - 开头的行都不是人写的 */
export const CANNED_LISTS = ["这些地方改坏了也没有检查会发现，请补上测试：", "Breaking these goes unnoticed by every check. Please add tests:"] as const;
export const CANNED_PREFIX = /^(?:标准没通过：|Criterion failed: )/;

/** 去掉界面自动填的，只留人写的。auto：界面可能照抄进来的原文（验证意见） */
export function personalText(text: string, auto: readonly string[] = []): string {
	const skip = new Set([...CANNED, ...auto.map((a) => a.trim())]);
	let listing = false;
	return text.split(/\r?\n/).filter((raw) => {
		const line = raw.trim();
		if ((CANNED_LISTS as readonly string[]).includes(line)) return !(listing = true);
		if (listing && line.startsWith("- ")) return false;
		listing = false;
		const said = line.replace(/^- /, "");
		return line !== "" && !skip.has(said) && !CANNED_PREFIX.test(said);
	}).join("\n").trim();
}

/** 客套、语气和「加、补、要、缺」这类哪条意见里都有的词；留下的才是要改什么 */
const FILLER = /请|麻烦|帮忙|帮我|一下|我们|这里|这个|这次|这种|还是|应该|应当|必须|需要|记得|别忘了|最好|希望|补充|补上|补齐|加上|加入|增加|添加|带上|没有|缺少|缺了|少了|漏了|一个|一些|所有|都|也|再|还|要|得|加|补|带|有|没|缺|的|了|吧|呢|啊|和|与|把|给|在|上|\b(?:please|kindly|can|could|you|we|should|must|need(?:s|ed)?|to|be|is|are|was|has|have|add(?:s|ed|ing)?|include[sd]?|missing|without|lacks?|there|no|not|a|an|the|this|that|it|its|some|any|all|for|of|in|on|with|and|also|again|here)\b/g;
/** 要的是去掉还是加上：方向相反的不算一件事 */
const REMOVES = /去掉|删|移除|取消|不要|别(?!忘)|不该|不用|\b(?:remove|delete|drop|get rid of|don't|do not|stop)\b/;

type Token = { text: string; weight: number };

/** 汉字逐个算，外文按词算；一个词抵两个汉字 */
function tokens(text: string): Token[] {
	const kept = text.normalize("NFKC").toLowerCase().replace(FILLER, " ").match(/\p{Script=Han}|[\p{L}]+/gu) ?? [];
	return kept.map((t) => (/\p{Script=Han}/u.test(t) ? { text: t, weight: 1 } : { text: t.length > 3 ? t.replace(/s$/, "") : t, weight: 2 }));
}
const weigh = (list: readonly Token[]): number => list.reduce((n, t) => n + t.weight, 0);

/** 最重的一段连续重合 */
function overlap(a: readonly Token[], b: readonly Token[]): number {
	let best = 0;
	let row = new Array<number>(b.length + 1).fill(0);
	for (const x of a) {
		const next = new Array<number>(b.length + 1).fill(0);
		b.forEach((y, j) => { if (x.text === y.text) best = Math.max(best, next[j + 1] = row[j]! + x.weight); });
		row = next;
	}
	return best;
}

/**
 * 两条意见是不是同一件事：去掉哪条都有的词之后一样，或者短的那条几乎整段出现在长的那条里。
 * 只认得出字面重合的；「补单测」和「没覆盖到边界」这种要靠模型。
 */
export function sameTheme(a: string, b: string): boolean {
	if (REMOVES.test(a.toLowerCase()) !== REMOVES.test(b.toLowerCase())) return false;
	const [x, y] = [tokens(a.slice(0, 1000)), tokens(b.slice(0, 1000))];
	if (x.length === 0 || y.length === 0) return false;
	if (x.map((t) => t.text).join(" ") === y.map((t) => t.text).join(" ")) return true;
	const common = overlap(x, y);
	return common >= 4 && common >= 0.8 * Math.min(weigh(x), weigh(y)) && 2 * common >= 0.5 * (weigh(x) + weigh(y));
}

/** 用哪句当默认验收标准：抱怨「没有 X」的读起来不像标准，优先用提要求的，短的在前 */
export function criterionOf(wordings: readonly string[]): string {
	const asks = wordings.filter((w) => !/^(?:没|缺|少|漏|忘|missing|no |lacks)/i.test(w.trim()));
	return [...(asks.length ? asks : wordings)].sort((a, b) => a.length - b.length)[0]!;
}
