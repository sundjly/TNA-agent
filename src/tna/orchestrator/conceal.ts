/**
 * 送给复核模型之前隐去密钥（技术方案 §6.4.2）。泄漏比多问一次人更糟：判不准就隐去，并数出来。
 * 认不出的仍会原样送出，见文档里列的几类。
 */
import { RULES } from "../../modelgw/secrets.ts";

export const MARK = "[已隐去]";

/** 换行之后可能带着「+12| 」这样的行首 */
const NL = String.raw`\n(?:[+\- ]\d+\| )?[ \t]{0,40}`;
/** 键名里带这些词就像密钥；前后缀不限（DB_PASSWORD、secretKeyBase） */
const NAME = String.raw`(?:pass(?:word|wd|phrase)|secret|token|credential|(?:api|access|private|secret|signing|encryption|auth|license|account|storage|master)[_-]?key|(?<=[\w-])pwd|(?<=\w[_-])pass(?![\w-]))`;
/** 键和值之间：赋值、冒号、隔着 value 字段、并排的两个字符串、读环境变量后面的缺省值 */
const KEYED = new RegExp(String.raw`(${NAME}[\w-]{0,40})(?:["'\x60\]\\]{0,8}(?:[ \t]{1,40}string)?[ \t]{0,40}(?::=|=>|={1,3}|:)|["'\x60]?[ \t]{0,40},?[ \t]{0,40}(?:${NL})?["'\x60]?\bvalue["'\x60]?[ \t]{0,40}[:=]|["'\x60\\]{1,8}[ \t]{0,40},(?=[ \t]{0,40}\\*["'\x60])|["'\x60\]]{0,8}\)?[ \t]{0,40}(?:\|\||\?\?)(?=[ \t]{0,40}["'\x60])|[ \t]{1,40}(?<=--[\w-]{0,80}[ \t]{1,40})(?!-))`, "gi");
/** 这些后缀说的是密钥在哪、叫什么，不是密钥本身 */
const ABOUT = /(?:[_-]?(?:url|uri|file|path|name|ref|env|type|ttl|expiry))$/i;
/** 只是引用，字面上没有密钥 */
const REFERENCE = /^(?:\$\{[\w.]*\}|\$\{\{[^"'}]*\}\}|\{\{[^"'}]*\}\}|\$[A-Z_][A-Z0-9_]*|\$\(.*|<[^>\d]*>|process\.env(?:\.\w+)?!?|import\.meta\.env\.\w+|os\.environ|(?:var|local)\.[a-z_]+)$/;
const PLACEHOLDER = /^(?:x{3,}|\*{3,}|\.{3,}|placeholder|changeme|your[-_a-z]*)$/i;

/** 已知前缀、连接串、webhook 地址、命令行口令：命中就数。第一组留下，其余隐去 */
const KNOWN: RegExp[] = [
	/()\b(?:[sr]k|whsec)_(?:(?:live|test)_)?[A-Za-z0-9]{16,}/g,
	/()\b(?:npm_[A-Za-z0-9]{30,}|github_pat_\w{20,}|hf_[A-Za-z0-9]{30,}|dop_v1_\w{30,}|xapp-[\w-]{20,}|SG\.[\w-]{16,}\.[\w-]{16,})/g,
	// base64 过的私钥（不是证书）
	/()LS0tLS1CRUdJTiB(?!DRVJ)[A-Za-z0-9+/=]*/g,
	/(\bBearer[ \t]+)(?=[^\s"'`]*\d)[A-Za-z0-9._~+/=-]{16,}/gi,
	/(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@"'`]{0,100}:)(?!\$[A-Z_][A-Z0-9_]*@|\$?\{[\w.]*\}@|%[sv]@|\d{1,5}[/?#])[^\s"'`]{1,300}(?=@)/gi,
	/(hooks\.slack\.com\/|discord(?:app)?\.com\/api\/webhooks\/|open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=|api\.telegram\.org\/bot)(?![$<{])[^\s"'`)]{8,}/g,
	/(<[\w:-]{0,40}(?:password|secret|token|api-?key)[\w-]{0,40}>)[^<\s]{6,}(?=<)/gi,
	/(\b(?:mysql\w*|mariadb[\w-]*)\b(?:\\\n(?:[+\- ]\d+\| )?|[^\n;&|]){0,400}?\s-p["']?)(?!\$[A-Z_{])[^\s"']+/g,
	/(\bcurl\b(?:\\\n(?:[+\- ]\d+\| )?|[^\n;&|]){0,400}?\s(?:-[A-Za-z]*u|--(?:proxy-)?user)[ \t=]*["'][^"':\n]*:)(?!\$[A-Z_{])[^"'\n]+/g,
	/(\bcurl\b(?:\\\n(?:[+\- ]\d+\| )?|[^\n;&|]){0,400}?\s(?:-[A-Za-z]*u|--(?:proxy-)?user)[ \t=]*[^\s"':]*:)(?!\$[A-Z_{])[^\s"']+/g,
	/(\b(?:sshpass|docker login|redis-cli)\b[^\n;&|]{0,200}?\s(?:-p|-a)[ \t]*["']?)(?!\$[A-Z_{])[^\s"']+/g,
];
/** 整段正文都隐去；没有结尾的隐到不像密钥正文的那一行为止 */
const PRIVATE_KEY = new RegExp(String.raw`-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]{0,8000}?-----END [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----|[^\n]*(?:${NL}[A-Za-z0-9+/=\\]*(?=\n|$))*)|(?<![A-Za-z0-9+/=])(?:[A-Za-z0-9+/=]{8,}${NL}){1,200}-----END [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----`, "g");

const words = (s: string): string[] => s.split(/_|(?=[A-Z])/).filter(Boolean);
/** 常见的标识符：数字最多一小段（s3、base64Encode），没有长得不像词的一截 */
const plain = (seg: string): boolean => /^[$_#]*[A-Za-z][A-Za-z_$]*(?:\d{1,3}[A-Za-z_$]*)?$/.test(seg) && words(seg).every((w) => w.length <= 16);
const wordy = (s: string): boolean => /\d/.test(s) && /[A-Za-z]/.test(s);

/** 值明显是代码：带实参表的调用。await / new 后面的东西不在值里 */
const isCall = (value: string, after: string): boolean => /^(?:<[^()]*>)?\(/.test(after) && /^!?[\w$#]+(?:[?!]?\.[\w$#]+)*$/.test(value)
	&& value.replace(/^!/, "").split(/[?!]?\./).every(plain) && (after.includes(")") || /[([{,"'`]$/.test(after.slice(-200).trimEnd()));

const same = (s: string): string => s.replace(/_/g, "").toLowerCase();
const ACTS = /^(?:drop|delete|destroy|remove|purge|truncate|wipe|clear|revoke|rotate|reset|disable|publish|deploy|release|send|notify|pay|refund|transfer|grant|run|exec|call|invoke|schedule)/i;
/** 确认只是读一个值：取的字段和键同名（名字还看得见），或者本身就叫什么 token、什么 key（不是动词开头的函数名），或者是全大写的常量。别的标识符不算 */
function isRead(value: string, after: string, name: string): boolean {
	const path = /^!?(?:[\w$#]+[?!]?\.)*([\w$#]+)!?$/.exec(value);
	if (!path || /^\s*(?:<[^()]*>)?(?:\?\.)?\s*[(`]/.test(after)) return false;
	const last = path[1]!;
	return same(last) === same(name) || (/(?:token|secret|key|password|credentials?)$/i.test(last) && !ACTS.test(last.replace(/^[_$#]+/, ""))) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(last);
}

/** 看着随机的长串：大小写数字混着、换来换去。十六进制（提交号、校验和、UUID）和带 sha 前缀的不算 */
const RANDOM = /(?<![A-Za-z0-9+/])(?<!sha(?:256|384|512)-)[A-Za-z0-9+/]{40,}={0,2}/g;
const kind = (c: string): number => (c >= "a" && c <= "z" ? 0 : c >= "A" && c <= "Z" ? 1 : c >= "0" && c <= "9" ? 2 : 3);
function random(s: string): boolean {
	let turns = 0;
	for (let i = 1; i < s.length; i++) if (kind(s[i]!) !== kind(s[i - 1]!)) turns++;
	return /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s) && turns / s.length >= 0.4;
}

/** 不带引号的一截里有这些，就可能不只是口令：命令分隔、命令替换、插值、括号 */
const RUNS = /[`;&|()<>]|[$#]\{/;
/** 字符串里的插值会执行：$(…)、${…}、#{…}、\\(…)、f"{f()}"；套着别的引号的，多半是引号没对齐。只读一个名字的 ${x} 不算 */
const live = (s: string): boolean => LIVE.test(s.replace(/[$#]?\{[\w.$?]*\}/g, ""));
const LIVE = /["'`]|\$\(|[$#]\{|\\\(|\{[^}]*\(/;
/** 私钥正文只有 base64 和「名字: 值」这样的说明行 */
const keyBody = (block: string): boolean => block.split(/\\n|\n/).every((l) => /^(?:[A-Za-z0-9+/=]*|[\w-]+: [\w ,.@<>/-]*)$/.test(l.replace(/^[+\- ]\d+\| /, "").replace(/-----(?:BEGIN|END) [A-Z0-9 ]*-----/g, "").replace(/^[\s"'`+]+|[\s"'`+,;)\]}\\]+$/g, "")));

/**
 * syntax：code 是源码，不带引号的到标点为止；shell 到命令分隔符为止；data（配置）和 text 到空白为止。
 * hidden 只数「藏掉的可能是代码」的：模型因此可能漏看一个动作。只可能是数据的（字符串字面量、令牌、口令、私钥）照样隐去，不数。
 */
export function conceal(text: string, syntax: "code" | "shell" | "data" | "text"): { text: string; hidden: number } {
	let hidden = 0;
	const hide = (maybeCode: boolean): string => {
		if (maybeCode) hidden++;
		return MARK;
	};
	// 行首留着，行号才对得上
	let out = text.replace(PRIVATE_KEY, (all) => {
		if (!keyBody(all)) hidden++;
		return all.split("\n").map((l, i) => (i === 0 ? "" : /^(?:[+\- ]\d+\| )?/.exec(l)![0]) + MARK).join("\n");
	});
	for (const { re, kind: what } of RULES) if (what !== "credential-assignment" && what !== "private-key") out = out.replace(new RegExp(re.source, re.flags), MARK);
	for (const re of KNOWN) out = out.replace(re, (all: string, lead: string) => lead + hide(RUNS.test(all.slice(lead.length))));

	out = values(out, syntax, ({ quote, code, value, after, key, name, sep, aligned }) => {
		const bare = value.replaceAll(MARK, "").replace(/[\u3000-\u9fff\uff00-\uffef]/g, "").trim();
		const long = bare.length >= 12 || (bare.length >= 8 && (quote || /\d/.test(bare)));
		// 界面文案：中文里夹的不像密钥
		const label = bare.length < value.trim().length && !wordy(bare);
		const number = !quote && /^[\d_.]+n?$/.test(bare) && !/pass|pwd/i.test(key);
		// 用量计数、并排的一串名字，不是赋值
		const names = (code && !quote && /^tokens|tokens$/i.test(key)) || (sep.includes(",") && /^[A-Za-z_-]+$/.test(bare));
		const kept = !long || label || number || names || REFERENCE.test(value.trim()) || PLACEHOLDER.test(bare) || (code && !quote && isCall(value, after));
		if (kept) return undefined;
		if (quote) return [value.length, hide(!aligned || live(value))];
		// 源码里斜杠开头的是正则，也是数据
		return [value.length, hide(syntax === "code" ? !(code && (/^[/\\]/.test(value) || isRead(value, after, name))) : syntax === "text" || RUNS.test(value))];
	});
	// 右边留着的是调用或引用，写死在同一句里的字面量不留：hash("…")、env.X ?? "…"
	out = values(out, syntax, ({ quote, code, value, after }) => {
		if (!code || quote) return undefined;
		const said = /^(?:(?!;|,\s*["']?\w+["']?\s*:).)*/.exec((value + after.slice(0, 500)))![0];
		const safe = said.replace(/(["'`])([^\s"'`]{12,})\1/g, (all, q: string, s: string) => (wordy(s) && !s.includes("://") && !REFERENCE.test(s) ? q + hide(/[(){},;]/.test(s) || live(s)) + q : all));
		return safe === said ? undefined : [said.length, safe];
	});
	return { text: out.replace(RANDOM, (s) => (random(s) ? MARK : s)), hidden };
}

interface Value { key: string; /** 带前缀的完整键名 */ name: string; /** 键和值之间的那一截 */ sep: string; value: string; /** 同一行里值后面的部分 */ after: string; quote: boolean; /** 引号确实是开头的那个，也找得到收尾 */ aligned: boolean; code: boolean }
const TYPED = /^[ \t]*[\w.<>|[\] ]{1,60}=(?![=>])/;
const GAP = new RegExp(String.raw`^[ \t]*(?:[|>][+-]?[ \t]*${NL}|${NL}(?=\\*["'\x60]))?`);
const COMMENT = /(?:^|[\s|])(?:\/\/|#(?=\s)|\/?\*)/;
const TEXT = /^(?![[{(]\s*(?:["'[{(]|$))\S*/;
const BARE = { code: /^[^\s"'`,;(){}[\]<>]*/, data: TEXT, text: TEXT, shell: /^(?:\$\([^\n]*|\$\{[^}\n]*\}|[^\s"'`;&|()]*)/ };

/** 逐个找「像密钥的键 = 值」，change 说把从值开始的几个字换成什么；不给就不动 */
function values(text: string, syntax: keyof typeof BARE, change: (v: Value) => [number, string] | undefined): string {
	let done = "";
	let from = 0;
	let eol = -1;
	KEYED.lastIndex = 0;
	for (let m = KEYED.exec(text); m; m = KEYED.exec(text)) {
		const next = KEYED.lastIndex;
		if (ABOUT.test(m[1]!)) continue;
		const before = text.slice(Math.max(0, m.index - 500), m.index);
		const code = syntax === "code" && !COMMENT.test(before.slice(before.lastIndexOf("\n") + 1));
		let at = next;
		// `password: string = "…"`：越过类型
		if (code) at += TYPED.exec(text.slice(at, at + 80))?.[0].length ?? 0;
		at += GAP.exec(text.slice(at, at + 200))![0].length;
		if (eol < at) eol = text.indexOf("\n", at);
		if (eol < 0) eol = text.length;
		const line = text.slice(at, eol);
		const quote = /^[a-zA-Z]?(\\*["'`])/.exec(line);
		const open = quote?.[0].length ?? 0;
		const end = quote ? closing(line, quote[1]!, open) : undefined;
		const value = quote ? line.slice(open, end) : BARE[syntax === "code" && !code ? "text" : syntax].exec(line)?.[0] ?? "";
		// 前面同样的引号是单数个，说明这个其实是收尾的，后面跟着的是代码
		const aligned = !!quote && end !== undefined && opens(text.slice(Math.max(0, next - 2000), at), quote[1]!);
		const changed = change({ key: m[1]!, name: /[\w$]*$/.exec(before.slice(-60))![0] + m[1]!, sep: m[0].slice(m[1]!.length), value, after: line.slice(open + value.length), quote: !!quote, aligned, code });
		if (!changed) continue;
		done += text.slice(from, at + open) + changed[1];
		from = at + open + changed[0];
		KEYED.lastIndex = from;
	}
	return done + text.slice(from);
}

function opens(before: string, quote: string): boolean {
	const line = before.slice(before.lastIndexOf("\n") + 1);
	let n = 0;
	for (let i = line.indexOf(quote); i >= 0; i = line.indexOf(quote, i + quote.length)) if (quote.length > 1 || line[i - 1] !== "\\") n++;
	return n % 2 === 0;
}

/** 收尾的引号：跳过转义的 */
function closing(line: string, quote: string, from: number): number | undefined {
	for (let i = line.indexOf(quote, from); i >= 0; i = line.indexOf(quote, i + 1)) {
		if (line[i - 1] !== "\\" || quote.length > 1) return i;
	}
	return undefined;
}
