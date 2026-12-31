/**
 * agent 报告块解析（技术方案 §6.2）。整段都是不可信输入：限长、只取认识的字段、
 * 不认识的一律丢掉，任何情况下不抛异常。
 */

export interface AgentReport {
	status: "done" | "decision" | "blocked";
	/** 练习剧本做不了这件事；只有练习里的编排器认它 */
	practiceOnly?: true;
	summary: string;
	plan?: string[];
	changeGroups?: { intent: string; summary: string; files: string[] }[];
	tradeoffs?: string[];
	rejectedOptions?: string[];
	uncertainties?: string[];
	cited?: { cite: string; step?: string }[];
	learned?: { content: string; subject?: string }[];
	/** status=decision 时必有；status=blocked 时是「怎么解开」的可选方案 */
	decision?: { question: string; options: ReportOption[]; recommended: number };
	/** status=blocked 时：在等外部的事，不用打扰人 */
	wait?: { at: number } | { task: string } | { pr: { repo: string; number: number; event: "merged" | "checks" } };
}

/** file 是工作区内的相对路径，此时还没读过，只校验了写法 */
export interface ReportOption { label: string; consequence: string; preview?: { markdown: string } | { file: string } }

/** stuck：agent 停下来要人定，只是给不出像样的选项。重写几次仍这样，照样要转给人，不能当成做完了 */
export type ReportResult = { ok: true; report: AgentReport } | { ok: false; reason: string; stuck?: string };

export const REPORT_MAX_CHARS = 64 * 1024;
const MAX_OPTIONS = 6;

// 控制字符、零宽与双向控制符：它们能让审阅界面上看到的与实际内容不一致
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** 去掉隐藏字符并按字符数截断（不切开代理对） */
export function cleanText(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	let text = value.replace(HIDDEN, "").trim();
	if (text.length > max) {
		text = text.slice(0, max);
		const last = text.charCodeAt(text.length - 1);
		if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
	}
	return text || undefined;
}

type Obj = Record<string, unknown>;
export const asObject = (v: unknown): Obj | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? v as Obj : undefined);
/** 只读自有属性：原型链上的同名键不算数 */
export const own = (o: Obj, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);

export function cleanList<T>(value: unknown, maxItems: number, map: (item: unknown) => T | undefined): T[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: T[] = [];
	for (const item of value.slice(0, maxItems)) {
		const mapped = map(item);
		if (mapped !== undefined) out.push(mapped);
	}
	return out.length ? out : undefined;
}

const PREVIEW_FILE = /\.(png|jpe?g|webp|html?|md)$/i;

/** 预览是锦上添花：写错了就当没有，不为它退回整份报告 */
function parsePreview(value: unknown): ReportOption["preview"] {
	const p = asObject(value);
	if (!p) return undefined;
	const markdown = cleanText(own(p, "markdown"), 8000);
	if (markdown) return { markdown };
	const file = cleanText(own(p, "file"), 300)?.replace(/^\.\//, "");
	if (!file || !PREVIEW_FILE.test(file) || /^[/\\~]|\\|:/.test(file) || file.split("/").some((s) => s === "" || s === "." || s === ".." || s === ".git")) return undefined;
	return { file };
}

const textList = (v: unknown) => cleanList(v, 20, (s) => cleanText(s, 500));

/** 取最后一个 ```tna-report 围栏，且它之后只允许空白 */
function trailingFence(text: string): { ok: true; body: string } | { ok: false; reason: string } {
	const lines = text.split(/\r?\n/);
	let open = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (/^```tna-report[ \t]*$/.test(lines[i]!)) { open = i; break; }
	}
	if (open < 0) return { ok: false, reason: "缺少 tna-report 报告块" };
	const close = lines.findIndex((line, i) => i > open && /^```[ \t]*$/.test(line));
	if (close < 0) return { ok: false, reason: "报告块没有结束围栏" };
	if (lines.slice(close + 1).some((line) => line.trim())) return { ok: false, reason: "报告块必须是消息的最后内容" };
	return { ok: true, body: lines.slice(open + 1, close).join("\n") };
}

const NOUN = /(?:的|方案|选项|办法|做法|意见|想法|建议|情况|方式|要求|内容)*/.source;
const JOINER = /(?: ?(?:或者|或|or|and)? ?(?=.))?/.source;
/** 占位的说法。整句由它们拼成才算，「其他模块也一起改」这种说得清的不算 */
const PLACEHOLDER = new RegExp(`^(?:(?:${[
	/其他|其它|别的|另外|自定义/,
	/(?:请|你|您|或|并)*(?:自行|另行|具体|详细|直接|手动|在备注里|在备注中)*(?:说明|补充|填写|描述|指定|输入|注明|告知|告诉我)(?:一下|你|您)*/,
].map((r) => r.source).join("|")})${NOUN}|${[
	/(?:待|有待)(?:定|确认|讨论|商议|商量|补充|决定)|暂定|再说|再议|再定|(?:以后|之后|回头|到时候?)(?:再说|再定|再议|决定)/,
	/(?:看|视|根据)(?:具体|实际)?情况(?:而定|再定|决定|再说|定)?|(?:由|听|看)?(?:你|您)(?:来|们)*(?:决定|定|选|看着办|说了算|的)/,
	/都(?:可以|行|好)|随便|随意|均可|皆可|不确定|不知道|不清楚|不好说|没想好|(?:以上)?(?:都|皆|均)不(?:是|选|合适)|以上皆非/,
	/others?(?: (?:options?|approach(?:es)?|choices?|ideas?|solutions?))?|something else|anything else|none of (?:the above|these|them)|custom(?: (?:option|approach|answer))?/,
	/(?:please |or |and |let me know |tell me )*(?:specify|explain|describe|clarify|elaborate|advise|fill in)(?: (?:below|here|it|your own|in (?:the )?(?:note|notes|comment|comments)))?/,
	/t ?b ?[da]|n a|to be (?:determined|decided|discussed|confirmed|defined)|(?:it )?depends(?: on (?:the )?(?:situation|context|case|circumstances))?|case by case/,
	/(?:it s )?(?:up to you|your call)|you (?:decide|choose|pick)|let me know|(?:i m |i am )?(?:not sure|unsure)|unknown|i don t know|undecided|decide later|later/,
	/whatever(?: you (?:want|prefer|like))?|either(?: (?:one|is fine|works))?|any(?: of them)?/,
].map((r) => r.source).join("|")})${JOINER}`, "u");
/** 没说后果的后果 */
const NO_CONSEQUENCE = /^(?:无|没有|没|暂无|同上|略|n a|none|nothing|same(?: as above)?)$/u;

/** 只剩字母数字，中文之间不留空格，英文词之间留一个 */
const plain = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "").trim();

/** 整句都是占位的说法：选了它等于什么都没定 */
export function isPlaceholder(text: string): boolean {
	let rest = plain(text);
	for (const whole = rest; rest; ) {
		const hit = PLACEHOLDER.exec(rest)?.[0];
		// 英文词要整个对上，「otherwise」不是「other」
		if (!hit || (/[a-z0-9]$/.test(hit) && /^[a-z0-9]/.test(rest.slice(hit.length)))) return false;
		rest = rest.slice(hit.length).trim();
		if (rest === whole) return false;
	}
	return plain(text) !== "";
}

function parseDecision(value: unknown): NonNullable<AgentReport["decision"]> | string | { empty: string } {
	const d = asObject(value);
	if (!d) return "决策必须是对象";
	const question = cleanText(own(d, "question"), 500);
	if (!question) return "决策缺少问题";
	const raw = own(d, "options");
	if (!Array.isArray(raw) || raw.length < 2) return "决策至少要两个选项";
	if (raw.length > MAX_OPTIONS) return `决策选项最多 ${MAX_OPTIONS} 个`;
	const options: ReportOption[] = [];
	for (const item of raw) {
		const o = asObject(item);
		const label = o && cleanText(own(o, "label"), 200);
		const consequence = o && cleanText(own(o, "consequence"), 500);
		if (!label || !consequence) return "每个选项都要有 label 与 consequence";
		if (isPlaceholder(label)) return { empty: `选项「${label.slice(0, 60)}」是占位，人选了它你也不知道该做什么。每个选项都要写成选中就能照着做的具体方案；想不出第三个就只给两个` };
		if (isPlaceholder(consequence) || NO_CONSEQUENCE.test(plain(consequence))) return { empty: `选项「${label.slice(0, 60)}」没有写清后果：选了它会怎样、要付出什么` };
		const preview = parsePreview(own(o!, "preview"));
		options.push({ label, consequence, ...(preview ? { preview } : {}) });
	}
	const recommended = own(d, "recommended");
	if (typeof recommended !== "number" || !Number.isInteger(recommended) || recommended < 0 || recommended >= options.length) {
		return "recommended 必须是合法的选项下标";
	}
	return { question, options, recommended };
}

function parseWait(value: unknown): AgentReport["wait"] {
	const w = asObject(value);
	if (!w) return undefined;
	const time = cleanText(own(w, "time"), 40);
	if (time) {
		// 不带时区的时间说不清是哪一刻
		const at = /T.*(Z|[+-]\d\d:?\d\d)$/.test(time) ? Date.parse(time) : NaN;
		return Number.isFinite(at) ? { at } : undefined;
	}
	const task = cleanText(own(w, "task"), 64);
	if (task) return { task };
	const pr = asObject(own(w, "pr"));
	const repo = pr && cleanText(own(pr, "repo"), 100);
	const number = pr && own(pr, "number");
	const event = pr && own(pr, "event");
	return repo && typeof number === "number" && Number.isInteger(number) && number > 0 && (event === "merged" || event === "checks") ? { pr: { repo, number, event } } : undefined;
}

export function parseReport(finalText: string): ReportResult {
	try {
		const fence = trailingFence(String(finalText));
		if (!fence.ok) return fence;
		if (fence.body.length > REPORT_MAX_CHARS) return { ok: false, reason: "报告块过大" };
		let json: unknown;
		try {
			json = JSON.parse(fence.body);
		} catch {
			return { ok: false, reason: "报告块不是合法 JSON" };
		}
		const o = asObject(json);
		if (!o) return { ok: false, reason: "报告块必须是 JSON 对象" };
		const status = own(o, "status");
		if (status !== "done" && status !== "decision" && status !== "blocked") return { ok: false, reason: "status 必须是 done、decision 或 blocked" };
		const summary = cleanText(own(o, "summary"), 2000);
		if (!summary) return { ok: false, reason: "缺少 summary" };
		const report: AgentReport = { status, summary };

		const lists = {
			plan: textList(own(o, "plan")),
			tradeoffs: textList(own(o, "tradeoffs")),
			rejectedOptions: textList(own(o, "rejectedOptions")),
			uncertainties: textList(own(o, "uncertainties")),
		};
		for (const [key, value] of Object.entries(lists)) if (value) report[key as keyof typeof lists] = value;

		const changeGroups = cleanList(own(o, "changeGroups"), 20, (item) => {
			const g = asObject(item);
			const intent = g && cleanText(own(g, "intent"), 200);
			if (!g || !intent) return undefined;
			return {
				intent,
				summary: cleanText(own(g, "summary"), 1000) ?? "",
				files: cleanList(own(g, "files"), 100, (f) => cleanText(f, 300)) ?? [],
			};
		});
		if (changeGroups) report.changeGroups = changeGroups;

		const cited = cleanList(own(o, "cited"), 50, (item) => {
			const c = asObject(item);
			const cite = c && cleanText(own(c, "cite"), 16);
			if (!c || !cite || !/^M\d{1,4}$/.test(cite)) return undefined;
			const step = cleanText(own(c, "step"), 300);
			return step ? { cite, step } : { cite };
		});
		if (cited) report.cited = cited;

		const learned = cleanList(own(o, "learned"), 10, (item) => {
			const l = asObject(item);
			const content = l && cleanText(own(l, "content"), 1000);
			if (!l || !content) return undefined;
			const subject = cleanText(own(l, "subject"), 100);
			return subject ? { content, subject } : { content };
		});
		if (learned) report.learned = learned;

		if (status === "blocked" && own(o, "practiceOnly") === true) report.practiceOnly = true;

		const wait = status === "blocked" ? parseWait(own(o, "wait")) : undefined;
		if (wait) report.wait = wait;

		// 格式错误的决策不能送到人面前：只要带了 decision 字段就按严格规则校验
		const rawDecision = own(o, "decision");
		if (status === "decision" || (rawDecision !== undefined && rawDecision !== null)) {
			const decision = parseDecision(rawDecision);
			if (typeof decision === "string") return { ok: false, reason: decision, ...(status === "blocked" ? { stuck: summary } : {}) };
			if ("empty" in decision) return { ok: false, reason: decision.empty, ...(status === "done" ? {} : { stuck: summary }) };
			if (status !== "done") report.decision = decision;
		}
		return { ok: true, report };
	} catch {
		return { ok: false, reason: "报告块解析失败" };
	}
}
