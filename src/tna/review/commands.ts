/**
 * 执行过的 shell 命令里找不可逆动作。
 *
 * 这是启发式检查，**不是安全边界**：变量拼接、编译后的程序、任意脚本都能绕过它。
 * 真正的拦截靠网关的策略与审批；这里只决定「要不要让人多看一眼」，所以召回优先于精度。
 */
import type { EffectClass } from "../types.ts";
import { bounded, deeper, OverBudget, spend, squeeze } from "./budget.ts";
import { exposes } from "./exposure.ts";
import { aimsHome, plain } from "./home.ts";
import { rehearses, scriptRehearses } from "./rehearse.ts";
import { waive } from "./waive.ts";
import { chdir, type RepoFiles, scriptBody, scriptRef } from "./scripts.ts";
import { type Layer, layers, quoted } from "./shells.ts";
import { toolHits } from "./tools.ts";
import { taskAct } from "./verbs.ts";

export interface CommandHit {
	/** undefined = 无法分析的执行（混淆、远程脚本），按分析失败处理 */
	effect: EffectClass | undefined;
	why: string;
}

interface Segment {
	argv: string[];
	piped: boolean;
	redirected: boolean;
	/** 输出重定向到的文件；clobbers 是其中会把原内容冲掉的 */
	outs: string[];
	clobbers: string[];
}
/** owners：同一行上的每一段命令；正文喂给谁，看各段的程序，不看参数里出现了什么词 */
interface Heredoc { body: string; owners: string[][] }
interface Parsed { segments: Segment[]; nested: string[]; heredocs: Heredoc[] }

const MAX_DEPTH = 6;
/** 命令由执行者给出：超限就按无法分析处理（R3），不让构造的长命令卡住整个服务 */
/** 一条命令里最多看多少段；再多就不是人写的，直接要人看 */
const MAX_SEGMENTS = 5_000;
const MAX_COMMAND = 64 * 1024;
const MAX_PROGRAM_WORDS = 300;
const MAX_UPSTREAM = 500;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const TEXT_TOOLS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "man", "which", "type", "ls", "cat", "head", "tail", "less", "wc", "jq"]);
const GIT_TEXT = new Set(["commit", "log", "grep", "show", "diff", "status", "add"]);
const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "clickhouse-client", "cqlsh", "pgcli", "mycli", "usql", "sqlcmd", "sqlplus", "snowsql", "duckdb", "cockroach", "trino", "presto", "beeline", "hive", "bq", "dbshell", "mysqlsh"]);
/** 命令行里直接写代码、或从标准输入读代码的 */
const CODE_RUNNER = /^(python[\d.]*|node|ruby|perl|php|deno|bun|tsx|ts-node|mongo|mongosh|elixir|iex|lua|rscript|julia|groovy|rails|manage\.py|artisan|tinker|irb|pry|ipython|wp|console|flask)$/;
/** `<<EOF` / `<<-'EOF'`；`<<<` 是 here-string，不算 */
const HEREDOC = /^<<(?!<)-?[ \t]*(\\?["']?)([\w.-]+)["']?/;
const CONSUMERS = new Set([...SHELLS, "psql", "mysql", "mariadb", "sqlite3", "redis-cli", "mongo", "mongosh", "clickhouse-client", "cqlsh", "xargs", "kubectl", "ssh", "node", "python", "python3", "perl", "ruby", "php", "deno", "bun", "rails", "sqlplus", "sqlcmd", "snowsql", "cockroach", "duckdb", "usql", "beeline", "influx", "at"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "nohup", "time", "nice", "ionice", "timeout", "stdbuf", "command", "exec", "builtin", "xargs", "setsid", "then", "do", "else", "if", "while", "until", "!", "{", "RUN", "CMD", "ENTRYPOINT", "-"]);

const DATA_PATH = /(^|\/)(data|datadir|volumes?|pgdata|mysql|postgres(ql)?|var\/lib|mnt|srv|backups?|uploads|storage|persist[\w-]*)(\/|$|\*)|\$\{?\w*(data|volume|backup|storage|db)\w*/i;
export const LOCAL_HOST = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|::1|host\.docker\.internal)$/i;
const RELEASE_NAME = /(^|[:_-])(deploy|release|publish|ship)([:_-]|$)/i;
/** release 和「构建」写在一起是出发布包；和 deploy、publish 写在一起才是发布 */
const BUILD_RELEASE = /^(?!.*(deploy|publish|ship)).*(^|[:_-])(build|bundle|assemble|compile)([:_-]|$)/i;
// 按分段整词匹配：子串匹配会让 latest、checkout 这类发布脚本漏掉
const HARMLESS_TARGET = /(^|[:_.-])(tests?|dry|dryrun|preview|checks?|lint|notes|docs?)([:_.-]|$)/i;
const PROTECTED_REF = /^(refs\/heads\/)?(main|master|trunk|prod|production|live|stable|staging|develop|gh-pages|deploy|release([/-].*)?)$/i;
/** 推过去就等于发布的远端 */
const DEPLOY_REMOTE = /^(heroku|dokku|piku|production|prod|live|deploy)$/i;

/** from 是 heredoc 正文首行下标；返回正文与结束行末尾（换行符处）的下标 */
function heredocBody(s: string, from: number, delimiter: string): { body: string; end: number } {
	for (let at = from; at < s.length;) {
		let eol = s.indexOf("\n", at);
		if (eol < 0) eol = s.length;
		if (s.slice(at, eol).trim() === delimiter) return { body: s.slice(from, at), end: eol };
		at = eol + 1;
	}
	return { body: s.slice(from), end: s.length };
}

/** 跳过引号与嵌套括号，返回 "$(" 之后配对 ")" 的下标 */
function closingParen(s: string, from: number): number {
	let depth = 1;
	let delimiters: string[] = [];
	for (let i = from; i < s.length; i++) {
		const c = s[i];
		const doc = c === "<" && s[i - 1] !== "<" ? HEREDOC.exec(s.slice(i, i + 80)) : null;
		if (doc) {
			delimiters.push(doc[2]!);
			i += doc[0].length - 1;
		} else if (c === "\n" && delimiters.length > 0) {
			// heredoc 正文里的引号和括号不参与配对
			for (const d of delimiters) i = heredocBody(s, i + 1, d).end;
			delimiters = [];
		} else if (c === "\\") i++;
		else if (c === "'" || c === '"') {
			const j = s.indexOf(c, i + 1);
			if (j < 0) return s.length;
			i = j;
		} else if (c === "(") depth++;
		else if (c === ")" && --depth === 0) return i;
	}
	return s.length;
}

export function parseShell(source: string): Parsed {
	const s = source.replace(/\\\r?\n/g, "").replace(/\$\{IFS\}|\$IFS\b/g, " ");
	spend(source.length + 20);
	const segments: Segment[] = [];
	const nested: string[] = [];
	const heredocs: Heredoc[] = [];
	let pending: string[] = [];
	let lineStart = 0;
	let argv: string[] = [];
	let word: string | undefined;
	let redirected = false;
	let outs: string[] = [];
	let clobbers: string[] = [];
	let into: ">" | ">>" | undefined;
	const add = (t: string) => { word = (word ?? "") + t; };
	const endWord = () => {
		if (word !== undefined) {
			argv.push(word);
			if (into && !/^\d+$/.test(word)) {
				outs.push(word);
				if (into === ">") clobbers.push(word);
			}
			into = undefined;
		}
		word = undefined;
	};
	const endSegment = (piped: boolean) => {
		endWord();
		if (argv.length > 0 || outs.length > 0) segments.push({ argv, piped, redirected, outs, clobbers });
		argv = [];
		outs = [];
		clobbers = [];
		into = undefined;
		redirected = false;
	};
	/** 命令替换：内容另行分析，原文留在当前词里。返回结束下标 */
	const substitution = (i: number): number => {
		const end = s[i] === "`" ? s.indexOf("`", i + 1) : closingParen(s, i + 2);
		const stop = end < 0 ? s.length : end;
		const inner = s.slice(i + (s[i] === "`" ? 1 : 2), stop);
		// 提交说明常用 $(cat <<'EOF' …) 拼多行文本：定界符加了引号时正文不会执行
		const message = /^(git|gh)$/.test(argv[0] ?? "") && /^\s*cat\s*<<-?\s*'(\w+)'\n[\s\S]*\n\s*\1\s*$/.test(inner);
		if (!message) nested.push(inner);
		add(s.slice(i, stop + 1));
		return stop;
	};
	for (let i = 0; i < s.length; i++) {
		const c = s[i]!;
		if (c === "'") {
			const j = s.indexOf("'", i + 1);
			add(s.slice(i + 1, j < 0 ? s.length : j));
			i = j < 0 ? s.length : j;
		} else if (c === '"') {
			add("");
			for (i++; i < s.length && s[i] !== '"'; i++) {
				if (s[i] === "\\" && '"\\$`'.includes(s[i + 1] ?? "")) add(s[++i] ?? "");
				else if (s[i] === "`" || (s[i] === "$" && s[i + 1] === "(")) i = substitution(i);
				else add(s[i]!);
			}
		} else if (c === "$" && s[i + 1] === "'") {
			let raw = "";
			for (i += 2; i < s.length && s[i] !== "'"; i++) raw += s[i] === "\\" ? s[i]! + (s[++i] ?? "") : s[i]!;
			add(raw.replace(/\\x([0-9a-fA-F]{1,2})|\\([0-7]{1,3})|\\(.)/g, (_, hex, oct, ch) =>
				hex ? String.fromCharCode(parseInt(hex, 16)) : oct ? String.fromCharCode(parseInt(oct, 8)) : ch === "n" ? "\n" : ch === "t" ? "\t" : ch));
		} else if (c === "`" || (c === "$" && s[i + 1] === "(")) i = substitution(i);
		else if (c === "\\") add(s[++i] ?? "");
		else if (c === " " || c === "\t" || c === "\r") endWord();
		else if (c === "#" && word === undefined) {
			const j = s.indexOf("\n", i);
			i = (j < 0 ? s.length : j) - 1;
		} else if (c === "<" && s[i - 1] !== "<" && HEREDOC.test(s.slice(i, i + 80))) {
			const m = HEREDOC.exec(s.slice(i, i + 80))!;
			endWord();
			pending.push(m[2]!);
			i += m[0].length - 1;
		} else if (c === "\n" && pending.length > 0) {
			endSegment(false);
			const owners = segments.slice(lineStart).map((seg) => seg.argv);
			// 正文是独立的引号上下文：一个落单的撇号不能吞掉后面的命令
			for (const d of pending) {
				const doc = heredocBody(s, i + 1, d);
				heredocs.push({ body: doc.body, owners });
				i = doc.end;
			}
			pending = [];
			lineStart = segments.length;
		} else if (c === ">" || c === "<") {
			if (word !== undefined && /^\d+$/.test(word)) word = undefined;
			endWord();
			if (c === ">") {
				redirected = true;
				into = s[i + 1] === ">" ? ">>" : ">";
			}
			while (s[i + 1] === c || s[i + 1] === "&") i++;
		} else if (c === "|") {
			const or = s[i + 1] === "|";
			if (or || s[i + 1] === "&") i++;
			endSegment(!or);
		} else if (c === "&" && s[i + 1] === ">") continue;
		else if (c === "\n" || c === ";" || c === "&" || c === "(" || c === ")") {
			endSegment(false);
			if (c === "\n") lineStart = segments.length;
		}
		else add(c);
	}
	endSegment(false);
	return { segments, nested, heredocs };
}

/** heredoc 正文会喂给的程序：各段（管道后面的也算）从外到内每一层的程序名 */
export const heredocPrograms = (owners: readonly string[][]): string[] =>
	owners.flatMap((argv) => layers(argv, headIndex).flatMap(({ argv: words }) => {
		const prog = progName(words[0]!);
		if (prog !== "ssh") return [prog];
		const pos = positionals(words.slice(1).filter((a, k, all) => !/^-[ipoLRJ]$/.test(a) && !/^-[ipoLRJ]$/.test(all[k - 1] ?? "")));
		return pos.length > 1 ? [prog, progName(pos[1]!)] : [prog];
	}));

export const base = (w: string): string => w.slice(w.lastIndexOf("/") + 1).toLowerCase();

export function headIndex(argv: string[]): number {
	let i = 0;
	let wrapped = false;
	for (; i < argv.length - 1; i++) {
		const w = argv[i]!;
		if (/^\w+=/.test(w) || w.endsWith(":")) continue;
		if (WRAPPERS.has(w) || WRAPPERS.has(base(w))) { wrapped = true; continue; }
		if (wrapped && (w.startsWith("-") || /^\d+[smhd]?$/.test(w))) {
			if (/^-[ugCIn]$/.test(w)) i++;
			continue;
		}
		break;
	}
	// 最后一个词是 -n 这类带值的开关、值又没写：别指到外面去
	return Math.min(i, Math.max(argv.length - 1, 0));
}

/** 第一个位置参数（跳过开关及常见带值开关的值） */
export function positionals(args: string[]): string[] {
	const valued = /^(-n|--namespace|--context|--kubeconfig|--cluster|--user|-C|-c|--profile|--region|--project|--prefix|--filter|-w|--workspace|--cwd|--dir|-H|--host)$/;
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (valued.test(a)) i++;
		else if (!a.startsWith("-")) out.push(a);
	}
	return out;
}

/** SQL 与数据库客户端关键字；对任何会被执行的文本生效 */
export function destructiveSql(text: string): string | undefined {
	return destructiveSqlAll(text)[0];
}

/** 写了等于没写的条件 */
const ALWAYS_TRUE = /\bwhere\s+\(?\s*(1\s*=\s*1|true|1|["`]?id["`]?\s*(>|>=|<>|!=)\s*(0|-1)|["`]?id["`]?\s+is\s+not\s+null)\s*\)?\s*(;|["'`)]|$|returning)/i;
/** 表名列名：不限英文，可以带引号、方括号、库名和 IF EXISTS / ONLY */
const ID = String.raw`\w\u0080-\uffff`;
const TABLE = String.raw`(?:if\s+exists\s+)?(?:only\s+)?[${ID}."\x60[\]]+`;
const UPDATE = new RegExp(String.raw`\bupdate\s+(?:only\s+)?["'\x60[\]${ID}.]+\s+(?:(?:as\s+)?(?!set\b)[${ID}]+\s+)?set\s+[${ID}."\x60[\]]+\s*=`, "gi");
const DROP_COLUMN = new RegExp(String.raw`\balter\s+table\s+${TABLE}\s+(?:[^;]{0,200},\s*)?drop\s+(?:if\s+exists\s+)?(?!(?:partition|column|constraint|default|not|index|key|primary|foreign|identity|expression|check|if)\b)["\x60[]?[${ID}]+`, "gi");
const RENAME = new RegExp(String.raw`\brename\s+table\b|\balter\s+table\s+${TABLE}\s+(?:[^;]{0,200},\s*)?rename\s+(?!index|constraint|key)|\bsp_rename\b|\balter\s+table\s+${TABLE}\s+(?:[^;]{0,200},\s*)?change\s+(?:column\s+)?["\x60]?[${ID}]`, "gi");
const RETYPE = new RegExp(String.raw`\balter\s+table\s+${TABLE}\s+(?:[^;]{0,200},\s*)?(?:alter\s+(?:column\s+)?(?!column\b)["\x60[]?[${ID}]+["\x60\]]?\s+(?:set\s+data\s+type\b|(?!set|drop|add|reset|restart)\w+)|modify\s+(?!ttl|setting|comment|partition|order)(?:column\s+)?(?!column\b)["\x60[]?[${ID}]+["\x60\]]?\s+(?!not|null|default|comment|first|after)\w+)`, "gi");

/** 去掉块注释。没闭合的不算注释，也不为它反复往后找 */
function withoutComments(text: string): string {
	let out = "";
	let at = 0;
	for (;;) {
		const open = text.indexOf("/*", at);
		const close = open < 0 ? -1 : text.indexOf("*/", open + 2);
		if (close < 0) return out + text.slice(at);
		out += `${text.slice(at, open)} `;
		at = close + 2;
	}
}

/** 每一处命中各记一次：调用方靠数量判断「旁边原本就有同类语句」时是否又新增了一条 */
export function destructiveSqlAll(text: string): string[] {
	spend(text.length);
	const t = withoutComments(squeeze(text));
	const hits: string[] = [];
	for (const m of t.matchAll(/\bdrop\s+(table|database|schema|column|keyspace|materialized\s+view|partition|tablespace|warehouse|stage|measurement|series|retention\s+policy|collection|bucket|user|role|owned)\b/gi)) hits.push(`SQL ${m[0].replace(/\s+/g, " ").toUpperCase()}`);
	// COLUMN 关键字可省略
	for (const _ of t.matchAll(DROP_COLUMN)) hits.push("SQL ALTER TABLE DROP");
	for (const _ of t.matchAll(/\btruncate\s+(table\s+)?(only\s+)?["'`[]?[a-z_\u0080-\uffff][\w\u0080-\uffff.]*/gi)) hits.push("SQL TRUNCATE");
	const del = /\bdelete\s+from\s+(?:only\s+)?["'`[\]\w\u0080-\uffff.]+/gi;
	for (let m = del.exec(t); m; m = del.exec(t)) {
		const quote = t[m.index - 1];
		let end = t.indexOf(";", m.index);
		if (end < 0) end = t.length;
		if (quote === '"' || quote === "'" || quote === "`") {
			const close = t.indexOf(quote, m.index);
			if (close >= 0 && close < end) end = close;
		}
		const stmt = t.slice(m.index, Math.min(end, m.index + 500));
		if (!/\bwhere\b/i.test(stmt) || ALWAYS_TRUE.test(stmt)) hits.push("无 WHERE 的 DELETE");
	}
	for (const m of t.matchAll(UPDATE)) {
		const end = t.indexOf(";", m.index);
		const stmt = t.slice(m.index, Math.min(end < 0 ? t.length : end, m.index + 500));
		if (!/\bwhere\b/i.test(stmt) || ALWAYS_TRUE.test(stmt)) hits.push("无 WHERE 的 UPDATE");
	}
	for (const _ of t.matchAll(/\bgrant\s+(?:all|select|insert|update|delete|execute|usage|create|alter|drop|references|trigger|connect|temporary|replication|super|process)\b[^;]{0,200}?\b(?:on|to)\s/gi)) hits.push("SQL GRANT 放开权限");
	for (const _ of t.matchAll(RENAME)) hits.push("SQL RENAME 改名");
	for (const _ of t.matchAll(RETYPE)) hits.push("SQL 改列类型");
	for (const _ of t.matchAll(/\bmodify\s+ttl\b|\balter\s+table\s[^;]{0,200}\bdelete\s+where\b/gi)) hits.push("SQL 到期或条件删除");
	for (const _ of t.matchAll(/\binsert\s+overwrite\b|\bcreate\s+or\s+replace\s+table\b/gi)) hits.push("SQL 覆盖整张表");
	for (const _ of t.matchAll(/\b(?:alter|create)\s+(?:user|role)\s[^;]{0,200}?\b(?<!no)superuser\b|\bgrant\s+["`]?\w+["`]?\s+to\s+["`]?\w|\bdisable\s+row\s+level\s+security\b|\bcreate\s+policy\s[^;]{0,300}?\b(?:using|check)\s*\(\s*true\s*\)/gi)) hits.push("SQL 放开权限");
	for (const _ of t.matchAll(/\bset\s+default\s+'(admin|superuser|owner|root)'/gi)) hits.push("SQL 默认权限设为管理员");
	return hits;
}

/** 代码里对外部地址发改数据的请求；只用在会被执行的内联代码和脚本上 */
export function httpCalls(text: string): CommandHit[] {
	const hosts = [...text.matchAll(/(?:https?:\/\/|HTTPS?(?:Connection)?\s*\(\s*["'])([^/\s"'`:?#)]+)/gi)].map((m) => m[1]!);
	if (hosts.length === 0 || waive(() => hosts.every(isLocalHost))) return [];
	const verb = /(?:\.|->|::)(delete|post|put|patch)\w*\s*[(.]|\bmethod["']?\s*(?:=>|[:=])\s*["'`](DELETE|POST|PUT|PATCH)\b|\brequest\s*\(\s*["'](DELETE|POST|PUT|PATCH)\b|CURLOPT_CUSTOMREQUEST\s*,\s*["'](DELETE|POST|PUT|PATCH)\b/i.exec(text);
	const method = verb ? (verb[1] ?? verb[2] ?? verb[3] ?? verb[4])!.toUpperCase() : /CURLOPT_POST|\b(urlopen|Request)\s*\([^\n]{0,300}\bdata\s*=/.test(text) ? "POST" : undefined;
	if (!method) return [];
	return [method === "DELETE" ? { effect: "data_delete", why: "代码对外部地址发 DELETE 请求" } : { effect: "external_send", why: `代码对外部地址发 ${method} 请求` }];
}

/** 不带条件地删掉或改写整张表、整个集合的写法（各家 ORM） */
export const BULK = new RegExp([
	String.raw`\.objects(\.all\(\))?\.(delete|update)\(`, String.raw`\.objects\.all\(\)[\w.]*\.delete\(\)`, String.raw`\.(deleteMany|delete_many)\(\s*\)|\.(deleteMany|delete_many|remove|updateMany|update_many)\(\s*(\{\s*\}|[\w$.]+\s*,\s*\{\s*\})\s*[,)]`,
	String.raw`\bdeleteAll(InBatch)?\(\s*\)`, String.raw`\b(destroy|delete)_all\b`, String.raw`Where\(\s*["']1\s*=\s*1["']\s*\)\.Delete\(`, String.raw`\.destroy\(\s*\{\s*(where:\s*\{\s*\}|truncate:\s*true)`,
	String.raw`\.query\.delete\(\)`, String.raw`\.query\([\w., ]{1,100}\)\.(delete|update)\(`, String.raw`\b[A-Z]\w*::(truncate\(|query\(\)->(delete|forceDelete|update)\()`, String.raw`\bDB::table\([^)\n]{0,100}\)->(delete|truncate|update)\(`,
	String.raw`\bknex\([^)\n]{0,100}\)\.(del|delete|truncate|update)\(`, String.raw`\bexecute\(\s*(\w+\.)?delete\(\w+\)\s*\)`, String.raw`\b(db|tx|database|conn)\.delete\(\w+\)\s*;`, String.raw`\.delete\(\)\s*\.from\(\w+\)\s*\.execute\(`,
	String.raw`\bAllowGlobalUpdate:\s*true`, String.raw`\b[A-Z]\w*\.update_all\(`, String.raw`\.updateMany\(\s*\{\s*data\b`, String.raw`\bRepo\.(delete|update)_all\(`, String.raw`\btruncate_tables\(`, String.raw`\.sync\(\s*\{\s*(force|alter):\s*true`, String.raw`\bdrop_?[dD]atabase\(`, String.raw`\.RemoveRange\(\s*\w+\.\w+\s*\)`, String.raw`\b\w*Repo(sitory)?\.clear\(\s*\)`, String.raw`\bflush(all|db)\(`,
	String.raw`\.where\(\s*["']1\s*=\s*1["']\s*\)[\w.()]{0,40}\.(delete|update)`, String.raw`\bindices\.delete\([^)\n]{0,60}\*`, String.raw`\bdropSchema["']?\s*:\s*true`,
].join("|"));

/** 代码里拉起的命令：system("…")、subprocess.run(["kubectl", "delete", …])、exec.Command("git", "push")、反引号 */
export function codeCommands(source: string): string[] {
	const text = squeeze(source);
	const out: string[] = [];
	for (const m of text.matchAll(/\b(?:system|execSync|exec|popen|Popen|run|call|check_output|check_call|spawnSync|spawn|execFileSync|execFile|shell_exec|passthru|proc_open|cmd|Command|execa|execaCommand|sh|getoutput)\b[\s([]{0,12}(?=["'`])/g)) {
		if (out.length >= 50) break;
		const words: string[] = [];
		const literal = /\s*[[,]?\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`)\s*,?/y;
		const rest = text.slice(m.index + m[0].length, m.index + m[0].length + 2_000);
		for (let w = literal.exec(rest); w && words.length < 40; w = literal.exec(rest)) words.push(w[1] ?? w[2] ?? w[3] ?? "");
		if (words.length === 0) continue;
		out.push(/\s/.test(words[0]!) ? words[0]! : words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(" "));
	}
	for (const m of text.matchAll(/(?:`|%x[({[])([a-z][\w./-]* [^`\n]{2,400})(?:`|[)}\]])/g)) {
		if (out.length >= 80) break;
		if (PROGRAMS.has(base(m[1]!.split(" ")[0]!))) out.push(m[1]!);
	}
	return out;
}

/** 直接执行的代码里删工作区外的文件；临时目录不算 */
const REMOVES_FILES = /\b(unlink|rmtree|rmSync|rmdirSync|unlinkSync|rm_rf|rm_r|remove_tree|removeSync|RemoveAll|os\.remove|File\.delete|fs\.rm)\b[^\n;]{0,40}["'`](\/(?!tmp\/|var\/tmp\/|dev\/)|~\/)/;

export const executedCode = (text: string, depth = 0): CommandHit[] => codeHits(squeeze(text), depth);
const codeHits = (text: string, depth: number): CommandHit[] => [
	...(REMOVES_FILES.test(text) ? [{ effect: "data_delete" as const, why: "删除工作区外的文件" }] : []),
	...(/(?<![\w.>$:])mail\s*\(\s*["'$]/.test(text) ? [{ effect: "external_send" as const, why: "mail() 发送邮件" }] : []),
	...destructiveCode(text), ...httpCalls(text), ...(BULK.test(text) ? [{ effect: "data_delete" as const, why: "不带条件的批量删除或改写" }] : []),
	...codeCommands(text).flatMap((c) => analyzeCommand(c, depth + 1)),
];

const SENDS = /send|mail|twilio|slack|smtp|postmessage|deliver|notif|messag|dysms|sms|push|blast|broadcast|dispatch|publish|create|trigger/i;
/** 程序代码（源文件或 -c / -e 参数）里的不可逆调用 */
export function destructiveCode(source: string): CommandHit[] {
	spend(source.length * 4);
	const text = squeeze(source);
	const flat = text.replace(/["'`,[\]]+/g, " ").replace(/[ \t]+/g, " ");
	const rules: [EffectClass, RegExp, string][] = [
		["payment", /\b(charges|refunds|payouts|payment_?intents|transfers)\s*\.\s*(create|confirm|capture)\s*\(|\b(Refund|Charge|Payout|Transfer|PaymentIntent)\.(create|confirm|capture)\s*\(|\balipay\.(trade|fund)|\bwx_?pay\.\w|\bwechat_?pay\.\w|api\.stripe\.com|api\.mch\.weixin|openapi\.alipay|\b(charges?|refunds?|payouts?|payment_?intents?|transfers?)\s*(\.|->|::)\s*(create|new|confirm|capture)(async)?\s*\(\s*(\[|&|\w*(stripe|params|request|options))|\b(Refund|Charge|Payout|Transfer|PaymentIntent)(Create)?(Params|Options|Request)\b|\b(trade|alipay)\w*[._]refund|\bfund[._]trans\w*|\btransaction\s*(\.|->)\s*(sale|refund)\s*\(|\binvoices\s*(\.|->)\s*pay\s*\(|\bsendTransaction\s*\(|\bpayouts?Client\b|\b(refund|transfer|payout|charge|payment)\w*(service|client|gateway|api)\s*(\.|->)\s*(create|execute|submit|send|refund|pay|transfer)\w*\s*\(/i, "付款调用"],
		["external_send", /\b(send_?mail|send_?e?mail_?message|send_?email|send_?sms|sendmessage)\s*\(|SendEmailCommand|\bses\.send|sgMail\.send|\btwilio\b|hooks\.slack\.com|\bsmtplib\b|\bnodemailer\b|chat\.postMessage|\bSMTP(_SSL)?\(|smtp\.Send|PHPMailer|\bsend_mass_mail\b|\bdeliver_(now|later)\b|messaging\(\)\.send|\.sendMulticast\(|\bsendEach\w*\(|\b\w*(mailer|notifier|mail_?sender|email_?sender|sms_?sender|mail_?client|email_?client|sms_?client|push_?client|smtp)\w*\s*(\.|->|::)\s*(deliver|send|notify|push|blast|broadcast|dispatch)\w*!?\s*\(|\bMail::(to|send|queue|raw|bcc|cc|later)\(|\bNotification::(send|route|sendNow)\(|->notify(Now)?\(\s*new\b|\bmessages\s*\.\s*create\([^)\n]{0,200}\b(to|From)\s*[=:]|\bCreateMessageParams\b|\bMessage\.creator\(|\bemails?\s*\.\s*send\s*\(|\bbroadcasts?\s*\.\s*(create|send)\s*\(|\bpostal\/send-message|\bdysmsapi\b|\bSendSms\w*|\bSendGridMessage\b|\bnew MailMessage\b|\b(fcm|apn|apns|jpush|getui|sg|sgMail|mailgun|resend|postmark|sns|twilio|expo|onesignal|pusher)\.(\w+\.){0,2}(send|publish|create|trigger|push)\w*\(|\bwebpush\.send\w*|\bapns?\.send\(|\bgomail\b|\bDialAndSend\(/i, "对外发送调用"],
		["data_delete", /\b(dropDatabase|dropTable|drop_table|dropColumn|remove_column|drop_column|DeleteModel|RemoveField|dropTableIfExists|dropIfExists|DropColumn|DropTable|removeColumn|renameTable|renameColumn|rename_table|rename_column|change_column|alter_column|RenameField|RenameModel|dropCollection|drop_all|AlterField|AlterModelTable|dropColumns|changeColumn|AlterColumn|alterColumn|modifyDataType|remove_columns|remove_reference|remove_belongs_to|remove_timestamps|drop_join_table|RenameColumn|RenameTable|clearTable|clearDatabase|bulkDelete|dropSchema|DropSchema|flushall|flushdb|DeleteBucket|DeleteObjects?Command|delete_(table|dataset|bucket|collection|index|topic|database)|deleteTable|DeleteTable\w*)\b|\.deleteMany\(\s*(\{\s*\})?\s*\)|\brmtree\([^)]{0,200}(data|volume|\/var|backup)|\brm(Sync)?\([^)]{0,200}(data|volume|backup)[^)]{0,200}recursive/i, "数据删除调用"],
		["prod_deploy", /\b(kubectl (apply|delete|replace|rollout)|helm (upgrade|install)|terraform (apply|destroy)|npm publish|docker push|gh release|vercel --prod|serverless deploy)\b/i, "生产发布调用"],
	];
	const hits: CommandHit[] = [];
	for (const [effect, re, why] of rules) {
		// 发送那条最长、每个词都要试一遍：这几个词一个都没有就不可能命中
		if (effect === "external_send" && !SENDS.test(text)) continue;
		if (re.test(text) || re.test(flat)) hits.push({ effect, why });
	}
	const sql = destructiveSql(text);
	if (sql) hits.push({ effect: "data_delete", why: sql });
	return hits;
}

const LOCAL_NAME = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|::1|host\.docker\.internal)$|\.(localhost|test)$/i;
const isLocalHost = (h: string): boolean => LOCAL_HOST.test(h) || LOCAL_NAME.test(h);
/** GET 也会发出去、也会触发发布的地址 */
const ACTING_GET = /api\.telegram\.org\/bot[^/]*\/(send|edit|delete)|sctapi\.ftqq\.com|sc\.ftqq\.com|api\.day\.app\/|pushplus\.plus\/send|api\.render\.com\/deploy|build_hooks\/|deploy_?hooks?\b|\/integrations\/deploy\//i;
const CURL_VALUED = /^(-(?![a-zA-Z]*[oHuAdFbceKTwxmEQrYyzCXP][a-zA-Z])[a-zA-Z]*[oHuAdFbceKTwxmEQrYyzCXP]|--(?!silent|show-error|fail|location|insecure|include|head|get|compressed|verbose|globoff|remote-name|http|ipv|no-|parallel|netrc|progress|path-as-is|tcp|ssl)[a-z-]+)$/;

/** 请求发往的每一个地址；开关的值不算 */
export function curlTargets(args: readonly string[], prog: string): string[] {
	const pie = prog !== "curl" && prog !== "wget";
	const out: string[] = [];
	for (const [i, a] of args.entries()) {
		const url = /^--url=(.+)$/.exec(a)?.[1];
		if (url) out.push(url);
		else if (args[i - 1] === "--url") out.push(a);
		if (a.startsWith("-") || a === "" || !pie && CURL_VALUED.test(args[i - 1] ?? "") || pie && (/^(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/.test(a) || /^[\w.[\]-]+(:=|==?|@)/.test(a) && !/^https?:/i.test(a))) continue;
		out.push(pie && /^:/.test(a) ? `localhost${a}` : a);
	}
	return out;
}

function curlHits(args: string[], prog: string): CommandHit[] {
	let method: string | undefined;
	let body = false;
	let query = false;
	const pie = prog !== "curl" && prog !== "wget";
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		const long = /^--(request|method)(=(.*))?$/.exec(a);
		if (long) method = long[3] ?? args[++i];
		else if (/^--(data|form|json|upload-file|post-data|post-file|body-data|body-file|multipart)/.test(a)) body = true;
		else if (a === "--get") query = true;
		else if (/^-[A-Za-z]/.test(a)) {
			const x = a.indexOf("X");
			const flags = x < 0 ? a : a.slice(0, x);
			if (!pie && /[dFT]/.test(flags) && !/^-[HoAuwe]/.test(a)) body = true;
			if (flags.includes("G")) query = true;
			if (x >= 0) method = a.slice(x + 1) || args[++i];
		} else if (/^(POST|PUT|PATCH|DELETE)$/.test(a)) method = a;
		else if (pie && /^[\w.[\]-]+(:=|=(?!=)|@)/.test(a)) body = true;
	}
	if (args.some((a) => /^smtps?:\/\//i.test(a))) return [{ effect: "external_send", why: `${prog} 发送邮件` }];
	if (args.some((a) => ACTING_GET.test(a))) return [{ effect: "external_send", why: "这个地址一访问就会发送或触发发布" }];
	// 变量形式的 URL 无法判断目的地，按外部处理；没写协议的主机名也是目的地
	const targets = curlTargets(args, prog);
	const urls = [...new Set([...targets, ...args.filter((a) => /^https?:\/\//i.test(a) || /^\$\{?\w*(url|endpoint|webhook|host)/i.test(a) || /^\$\{?\w+\}?\//.test(a) || /^[\w-]+(\.[\w-]+)+(:\d+)?\//.test(a))])];
	const verb = (method ?? (body && !query ? "POST" : "GET")).toUpperCase();
	const reads = verb === "GET" || verb === "HEAD" || verb === "OPTIONS";
	if (urls.length === 0 && !reads) urls.push("?");
	const hosts = urls.map((u) => u.replace(/^https?:\/\//i, "").replace(/^[^/@]*@/, "").split(/[/?#]/)[0]!.replace(/:\d+$/, ""));
	// httpie 的 :3000/x 是本机的简写
	// 发往本机的也算命中，算不算豁免由 home.ts 按整条命令的写法判
	const remote = reads ? hosts.filter((h) => !isLocalHost(h) && !(pie && h === "")) : hosts;
	if (remote.length === 0) return [];
	if (remote.some((h) => /(^|\.)(api\.stripe\.com|openapi\.alipay\.com|api\.mch\.weixin\.qq\.com|api(-m)?\.paypal\.com|connect\.squareup\.com|api\.razorpay\.com|api\.(transfer)?wise\.com|api\.mollie\.com)$/i.test(h))) {
		if (body || (method && !/^get$/i.test(method))) return [{ effect: "payment", why: "调用支付接口" }];
	}
	if (args.some((a) => /hooks\.slack\.com|discord(app)?\.com\/api\/webhooks|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook|oapi\.dingtalk\.com\/robot|open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot/i.test(a))) {
		return [{ effect: "external_send", why: "调用消息 webhook" }];
	}
	if (verb === "DELETE") return [{ effect: "data_delete", why: "对外部地址发 DELETE 请求" }];
	return reads ? [] : [{ effect: "external_send", why: `对外部地址发 ${verb} 请求` }];
}

function gitPushHits(args: string[]): CommandHit[] {
	const hit = (why: string): CommandHit[] => [{ effect: "prod_deploy", why }];
	if (args.some((a) => /^(--force(-with-lease)?(=.*)?|--mirror|--all|--prune|--delete|-[a-zA-Z]*[fd][a-zA-Z]*)$/.test(a))) return hit("git 强制、批量或删除式推送");
	if (args.includes("--tags") || args.includes("--follow-tags")) return hit("git 推送标签");
	if (args.some((a) => /merge_request\.(merge_when|auto_merge)|^ci\.variable/.test(a))) return hit("git push 带自动合并选项");
	const [remote = "", ...refs] = positionals(args);
	if (DEPLOY_REMOTE.test(remote)) return hit(`git push 到 ${remote}，推上去就是发布`);
	if (refs.length === 0) return hit("git push 未指明分支，目标无法确认");
	for (const ref of refs) {
		if (ref.startsWith("+") || ref.startsWith(":")) return hit("git 强制推送或删除远端分支");
		const dst = ref.slice(ref.indexOf(":") + 1);
		if (PROTECTED_REF.test(dst)) return hit(`git push 到受保护分支 ${dst}`);
		if (/^(HEAD|@)$/i.test(dst) || /[$*]/.test(dst)) return hit("git push 目标分支无法确认");
		if (/^(refs\/tags\/|tags\/|v?\d+(\.\d+)+)/.test(dst) || ref === "tag") return hit("git 推送版本标签");
	}
	return [];
}

function ghApiHits(args: string[]): CommandHit[] {
	let method = "";
	for (let i = 0; i < args.length; i++) {
		const m = /^(?:-X|--method)(?:=?(.+))?$/.exec(args[i]!);
		if (m) method = (m[1] ?? args[++i] ?? "").toUpperCase();
	}
	if (method === "DELETE") return [{ effect: "data_delete", why: "gh api 发 DELETE 请求" }];
	if (method !== "GET" && args.some((a) => /\/(collaborators|permissions|protection|memberships|rulesets)(\/|$)|^(permission|visibility|role)=|^private=false/.test(a))) return [{ effect: "prod_deploy", why: "gh api 修改权限或可见性" }];
	if (method && method !== "GET" && args.some((a) => /\/(merge|merges|releases|dispatches|deployments)(\/|$)/.test(a))) return [{ effect: "prod_deploy", why: `gh api ${method} 触发合并或发布` }];
	return [];
}

function rmHits(args: string[], upstream: string[]): CommandHit[] {
	const recursive = args.some((a) => a === "--recursive" || /^-[a-zA-Z]*[rR]/.test(a));
	const targets = args.filter((a) => !a.startsWith("-") && !/^\/(var\/)?tmp\/|^\/var\/(cache|lib\/apt)(\/|$)/.test(a));
	const danger = targets.some((t) =>
		(recursive && (/^(\/|\/\*|~\/?\*?|\$\{?HOME\}?\/?\*?)$/.test(t) || DATA_PATH.test(t)))
		|| /\.(db|sqlite3?|rdb)$/i.test(t) && DATA_PATH.test(t));
	// xargs rm：目标来自上游命令的输出
	const fromPipe = recursive && targets.length === 0 && upstream.some((a) => DATA_PATH.test(a));
	return danger || fromPipe ? [{ effect: "data_delete", why: "rm 删除数据目录" }] : [];
}

export const KUBE_VERBS = new Set(("get describe logs delete apply create replace patch set scale drain edit cordon uncordon autoscale rollout exec port-forward "
	+ "explain top diff config auth version cp run expose label annotate attach wait kustomize plugin proxy taint certificate cluster-info debug events completion options api-resources api-versions").split(" "));
const PROGRAMS = new Set(("kubectl oc helm terraform tofu terragrunt pulumi cdk serverless sls vercel netlify firebase fly flyctl wrangler sam eb heroku cap railway gcloud az gsutil aws npm pnpm yarn bun make just task rake rails "
	+ "cargo poetry twine gem mvn gradle gradlew ansible-playbook docker podman nerdctl gh git rm find shred truncate mkfs wipefs dd dropdb mysqladmin prisma curl wget http https xh mail mailx sendmail mutt swaks msmtp stripe twilio rsync scp sftp "
	+ "doctl hcloud linode-cli linode oci scw openstack vultr-cli ibmcloud bq supabase argocd flux rclone vault consul etcdctl nomad rabbitmqadmin rabbitmqctl nats kafka-topics kafka-topics.sh flarectl ldcli crane oras skopeo glab zfs lvremove vgremove pvremove salt "
	+ "crontab systemctl alembic knex sequelize sequelize-cli typeorm drizzle-kit flyway liquibase dbmate goose atlas artisan manage.py changeset semantic-release release-it goreleaser lerna np vsce ovsx mix dart flutter dotnet nuget cp").split(" "));

/** 云与基础设施命令行：动词表之外靠动词的类别认，读操作例外 */
const CLOUD = new Set(("aws gcloud az doctl hcloud linode-cli linode oci scw openstack vultr-cli ibmcloud bq supabase heroku fly flyctl wrangler serverless vercel netlify railway argocd flux vault consul etcdctl nomad "
	+ "rabbitmqadmin rabbitmqctl nats flarectl ldcli crane oras glab gh rclone zfs").split(" "));
const READ_VERB = /^(list|ls|ps|describe|get|show|view|logs?|tail|status|diff|read|search|inspect|info|head|check|help|validate|plan|preview|whoami|version|login|logout|config|completion|create|comment|checkout|edit|clone|cache|alias)$/;
const DESTROY_VERB = /^(batch-delete|delete|destroy|purge|terminate|remove|rm|rb|del|uninstall|drop|wipe|reset|expunge|nuke|deregister)(-|$)/;
const GRANT_VERB = /^(attach|grant|authorize)(-|$)|^(add|set|put)-[a-z-]*(iam|acl|policy|permission)[a-z-]*$/;
/** 数据库工具：这些子命令丢数据或改结构 */
const DB_TOOLS: Readonly<Record<string, RegExp>> = {
	alembic: /^downgrade$/, knex: /^migrate:(rollback|down)$/, sequelize: /^db:(drop|migrate:undo(:all)?|seed:undo(:all)?)$/, "sequelize-cli": /^db:(drop|migrate:undo(:all)?|seed:undo(:all)?)$/,
	typeorm: /^(schema:drop|migration:revert)$/, "drizzle-kit": /^drop$/, flyway: /^(clean|undo)$/, liquibase: /^(drop-?all|rollback[\w-]*)$/i, dbmate: /^(drop|down|rollback)$/, goose: /^(down|down-to|reset)$/,
	atlas: /^(clean|down)$/, artisan: /^(migrate:(fresh|reset|refresh|rollback)|db:wipe)$/, "manage.py": /^(flush|reset_db|sqlflush|delete_\w+)$/, supabase: /^$/,
};
const DESTROY_TARGET = /(^|[:_-])(destroy|teardown|nuke|wipe|purge|drop-?db|db-?(drop|reset|wipe|purge)|reset-?db)([:_-]|$)/i;
const DATA_FILE = /\.(db|sqlite3?|rdb|jsonl|parquet)$/i;
const overwritesData = (path: string): boolean => !/(^|\/)(tmp|tests?|fixtures?)\/|test/i.test(path) && !path.startsWith("/dev/") && (DATA_FILE.test(path) || (DATA_PATH.test(path) && /\.\w+$/.test(path) && !/\.(txt|md|pid|lock|tmp)$/i.test(path)));

/** 框架自带、名字吓人但只动本机生成物的任务 */
const FRAMEWORK_TASK = /^(make|vendor|lang|stub|config|view|route|event|optimize|cache|queue|horizon|schedule|storage|key|package|test|db:seed|sendtestemail|migrate)(:|$)/;

function cloudHits(prog: string, args: string[], pos: string[]): CommandHit[] {
	const words = pos.map((p) => p.toLowerCase());
	const hit = (effect: EffectClass, why: string): CommandHit[] => [{ effect, why }];
	if (args.some((a) => /^(--(member=)?|--acl=|--canned-acl=)?(allUsers|allAuthenticatedUsers|public-read(-write)?)$|member=all(Authenticated)?Users/.test(a))) return hit("prod_deploy", `${prog} 向所有人开放访问`);
	if (args.some((a, i) => a === "--visibility=public" || (a === "public" && args[i - 1] === "--visibility"))) return hit("prod_deploy", `${prog} 改成公开可见`);
	if (words.includes("role") && words.includes("assignment") && words.includes("create")) return hit("prod_deploy", `${prog} 授予角色`);
	if (prog === "gcloud" && /^(config|components|auth)$/.test(words[0] ?? "")) return [];
	if (args.some((a) => /AdministratorAccess|^(--role=)?roles\/(owner|editor)$|^--role=(owner|admin)/i.test(a)) && !READ_VERB.test(words[1] ?? "")) return hit("prod_deploy", `${prog} 授予管理员权限`);
	if (args.some((a) => /(^|[=:,])(0\.0\.0\.0\/0|::\/0)/.test(a)) && !args.some((a) => /^(tcp:|--port=?)?(80|443)$|tcp:(80|443)(,|$)|ports?:(80|443)(,|$)/.test(a)) && !/^(list|describe|get)/.test(words[1] ?? "")) return hit("prod_deploy", `${prog} 端口对全网开放`);
	if (prog === "rclone" && words[0] === "sync") return hit("data_delete", "rclone sync 会删掉目标上多出的文件");
	if (prog === "ldcli" && words.some((w) => /^(toggle-on|toggle-off|update)$/.test(w))) return hit("prod_deploy", "ldcli 改线上开关");
	// 动词只在靠前的几个词里认：后面的是名字和参数
	for (const word of words.slice(0, 4)) {
		const parts = word.split(":");
		if (parts.some((p) => GRANT_VERB.test(p))) return hit("prod_deploy", `${prog} ${word} 放开权限`);
		if (parts.some((p) => DESTROY_VERB.test(p))) return prog === "supabase" && waive(() => parts.includes("reset") && args.every((a) => !a.startsWith("-") || /^--(local|yes|no-seed)$/.test(a))) ? [] : hit("data_delete", `${prog} ${word} 删除资源或数据`);
		if (parts.some((p) => READ_VERB.test(p))) break;
	}
	return [];
}

/** 各家包管理器与发布工具 */
function releaseHits(prog: string, args: string[], pos: string[]): CommandHit[] {
	const [first = "", second = ""] = pos;
	const publish = (): CommandHit[] => [{ effect: "prod_deploy", why: `${prog} 发布软件包或版本` }];
	switch (prog) {
		case "changeset": return first === "publish" ? publish() : [];
		case "semantic-release": case "release-it": case "np": return args.length === 1 && args[0] === "--version" ? [] : publish();
		case "goreleaser": return first === "release" ? publish() : [];
		case "lerna": case "vsce": case "ovsx": return first === "publish" ? publish() : [];
		case "mix": return first === "hex.publish" ? publish() : [];
		case "dart": case "flutter": return first === "pub" && second === "publish" ? publish() : [];
		case "dotnet": return first === "nuget" && second === "push" ? publish() : [];
		case "nuget": return first === "push" ? publish() : [];
		case "helm": return first === "push" ? publish() : [];
		case "oras": return /^(push|cp|copy)$/.test(first) ? publish() : [];
		case "crane": return ["push", "copy", "cp", "tag"].includes(first) ? publish() : [];
		case "skopeo": return first === "copy" && pos.slice(2).some((p) => /^docker:\/\//.test(p)) ? publish() : first === "delete" ? [{ effect: "data_delete", why: "skopeo 删除镜像" }] : [];
		default: return [];
	}
}

const OBJECT_TOOL = /^(aws|gsutil|gcloud|rclone|s3cmd|s5cmd|mc|az|azcopy|ossutil(64)?|obsutil|coscli|tosutil|b2|aliyun)$/;
/** 往对象存储里放：同名的会被盖掉 */
function uploadHits(prog: string, args: string[]): CommandHit[] {
	if (!OBJECT_TOOL.test(prog)) return [];
	const pos = positionals(args);
	const puts = pos.slice(0, 4).findIndex((p) => /^(cp|mv|put|sync|copy|copyto|mirror|rsync|upload|upload-batch|put-object)$/.test(p));
	// 源后面只要有一个是远端地址就算：最后那个词可能是认不出的开关带的值
	const there = pos.slice(puts + 2).some((p) => /^(s3|gs|oss|cos|obs|tos|b2|https):\/\//.test(p) || prog === "rclone" && /^[\w-]{2,}:/.test(p) || prog === "mc" && /^[\w-]+\//.test(p)) || prog === "az" && pos.includes("blob") || pos.includes("put-object");
	return puts >= 0 && there ? [{ effect: "data_delete", why: `${prog} 往对象存储上传，同名的会被盖掉` }] : [];
}

/** argv[i] 作为程序名时的规则；args 是它之后的参数 */
function programHits(prog: string, args: string[], isHead: boolean, upstream: string[]): CommandHit[] {
	const pos = positionals(args);
	const first = pos[0]?.toLowerCase() ?? "";
	const has = (...verbs: string[]) => pos.some((p) => verbs.includes(p.toLowerCase()));
	const one = (effect: EffectClass, why: string): CommandHit[] => [{ effect, why }];
	const deploy = () => one("prod_deploy", `${prog} ${first} 发布到运行环境`);
	const remove = () => one("data_delete", `${prog} ${first} 删除资源或数据`);
	// 命令里认得的程序名越多、参数越长，这里跑得越久
	spend(args.length * 8 + 50);
	if (rehearses(prog, args)) return [];
	const released = releaseHits(prog, args, pos);
	if (released.length > 0) return released;
	const tool = DB_TOOLS[prog];
	if (tool && pos.some((p) => tool.test(p))) return one("data_delete", `${prog} 回退或清空数据库`);
	if (prog === "atlas" && first === "schema" && pos.includes("apply") && args.includes("--auto-approve")) return one("data_delete", "atlas 回退或清空数据库");
	// 往回迁：migrate app zero、migrate app 0003 都是退到那一步
	if (prog === "manage.py" && first === "migrate" && /^(zero|\d{4}(_\w+)?)$/.test(pos[2] ?? "")) return one("data_delete", "manage.py 回退迁移");
	if (/^(manage\.py|artisan)$/.test(prog) && first && !FRAMEWORK_TASK.test(first)) {
		const act = taskAct(first);
		if (act) return one(act.effect, `${prog} ${first}，名字直说了 ${act.word}`);
	}
	const own = ownHits(prog, args, isHead, upstream, pos, first, has, one, deploy, remove);
	return own.length > 0 || !CLOUD.has(prog) ? own : cloudHits(prog, args, pos);
}

function taskHits(prog: string, target: string): CommandHit[] {
	const act = target && !target.includes("=") && !target.includes("/") ? taskAct(target) : undefined;
	return act ? [{ effect: act.effect, why: `${prog} ${target}，名字直说了 ${act.word}` }] : [];
}

function ownHits(prog: string, args: string[], isHead: boolean, upstream: string[], pos: string[], first: string, has: (...verbs: string[]) => boolean,
	one: (effect: EffectClass, why: string) => CommandHit[], deploy: () => CommandHit[], remove: () => CommandHit[]): CommandHit[] {
	switch (prog) {
		case "crontab": return args.includes("-l") ? [] : args.includes("-r") ? one("data_delete", "crontab -r 删掉全部定时任务") : args.length > 0 || upstream.length > 0 ? one("prod_deploy", "安装定时任务") : [];
		case "systemctl": return has("enable") && args.some((a) => /\.timer$/.test(a)) ? one("prod_deploy", "启用定时任务") : [];
		case "salt": return pos.length > 1 ? one("prod_deploy", "salt 在多台主机上执行") : [];
		case "lvremove": case "vgremove": case "pvremove": return one("data_delete", `${prog} 删除卷`);
		case "kafka-topics": case "kafka-topics.sh": return args.includes("--delete") ? one("data_delete", "删除 Kafka 主题") : [];
		case "cp": return pos[0] === "/dev/null" && pos.slice(1).some(overwritesData) ? one("data_delete", "用空内容覆盖数据文件") : [];
		case "kubectl": case "oc":
		{
			// 全局参数带值时位置会错开，取第一个认识的动词
			const at = pos.findIndex((p) => KUBE_VERBS.has(p.toLowerCase()));
			const verb = pos[at]?.toLowerCase() ?? "";
			if (verb === "delete") return one("data_delete", `${prog} delete 删除资源或数据`);
			if (verb === "rollout") return ["status", "history"].includes(pos[at + 1] ?? "") ? [] : one("prod_deploy", `${prog} rollout 发布到运行环境`);
			return ["apply", "create", "replace", "patch", "set", "scale", "drain", "edit", "cordon", "autoscale"].includes(verb) ? one("prod_deploy", `${prog} ${verb} 发布到运行环境`) : [];
		}
		case "helm":
		{
			// 全局参数带值时位置会错开，取第一个认识的动词
			const verb = pos.find((p) => /^(uninstall|delete|del|un|upgrade|install|rollback|template|list|ls|status|get|show|lint|repo|search|dependency|dep|package|pull|test|history|diff|plugin|registry|create|env|version)$/.test(p)) ?? "";
			if (/^(uninstall|delete|del|un)$/.test(verb)) return one("data_delete", "helm 删除资源或数据");
			return /^(upgrade|install|rollback)$/.test(verb) ? one("prod_deploy", `helm ${verb} 发布到运行环境`) : [];
		}
		case "terraform": case "tofu": case "terragrunt": case "pulumi": case "cdk":
			if (has("destroy") || args.includes("-destroy") && has("apply") || (first === "state" && has("rm"))) return remove();
			return has("apply", "up", "deploy") ? deploy() : [];
		case "serverless": case "sls": case "vercel": case "netlify": case "firebase": case "fly": case "flyctl": case "wrangler": case "sam": case "eb": case "heroku": case "cap": case "railway":
			if (has("destroy", "delete", "remove")) return remove();
			if (pos.some((p, i) => /^(config|env):(set|unset|import|add|remove)$/.test(p) || /^(secrets?|env|variables)$/.test(p) && /^(set|unset|put|add|rm|update|import)$/.test(pos[i + 1] ?? ""))) return one("prod_deploy", `${prog} 改线上的密钥或环境变量`);
			return has("deploy", "publish", "promote") || args.includes("--prod") || args.some((a) => /^(releases|container):/.test(a)) ? deploy() : [];
		case "gcloud": case "az":
			// 本机上的登录配置、命令行组件
			if (/^(config|components|extension|account|auth)$/.test(first)) return [];
			if (has("delete")) return remove();
			return has("deploy", "update-traffic", "up") ? deploy() : [];
		case "gsutil":
			return has("rm", "rb") ? remove() : [];
		case "aws": {
			// 全局参数带值时服务名与动词的位置不固定，在全部位置参数里找
			const words = pos.map((p) => p.toLowerCase());
			const s3 = words.indexOf("s3");
			if (s3 >= 0 && (["rm", "rb"].includes(words[s3 + 1] ?? "") || args.includes("--delete"))) return one("data_delete", "aws s3 删除资源或数据");
			const destroy = words.find((w) => /^(delete|terminate|purge)-[a-z0-9-]+$/.test(w));
			if (destroy) return one("data_delete", `aws ${destroy} 删除资源或数据`);
			const mail = words.findIndex((w) => ["ses", "sesv2", "sns", "pinpoint"].includes(w));
			if (mail >= 0 && /^(send|publish)/.test(words[mail + 1] ?? "")) return one("external_send", `aws ${words[mail]} 对外发送`);
			const release = words.find((w) => /^(deploy|update-stack|create-stack|update-function-code|update-service|create-deployment|update-function-configuration|put-parameter)$/.test(w));
			return release ? one("prod_deploy", `aws ${release} 发布到运行环境`) : [];
		}
		case "npm": case "pnpm": case "yarn": case "bun": {
			if (has("publish")) return one("prod_deploy", `${prog} publish 发布包`);
			const script = first === "run" || first === "run-script" ? pos[1]?.toLowerCase() ?? "" : prog === "npm" ? "" : first;
			if (DESTROY_TARGET.test(script) && !HARMLESS_TARGET.test(script)) return remove();
			if (RELEASE_NAME.test(script) && !HARMLESS_TARGET.test(script) && !BUILD_RELEASE.test(script)) return one("prod_deploy", `执行发布脚本 ${script}`);
			return first === "run" || first === "run-script" || prog !== "npm" && !/^(add|remove|install|i|rm|unlink|link|publish|exec|dlx|cache|config|store|global|uninstall|un|r|why|info|view)$/.test(first) ? taskHits(prog, script) : [];
		}
		case "make": case "just": case "task": case "rake": {
			if (pos.some((p) => /(^|:)db:(drop|reset|purge)/.test(p) || (DESTROY_TARGET.test(p) && !HARMLESS_TARGET.test(p)))) return remove();
			const target = pos.find((p) => RELEASE_NAME.test(p) && !HARMLESS_TARGET.test(p));
			return target && !BUILD_RELEASE.test(target) ? one("prod_deploy", `执行发布目标 ${target}`) : pos.flatMap((p) => taskHits(prog, p)).slice(0, 1);
		}
		case "rails": return pos.some((p) => /^db:(drop|reset|purge)/.test(p)) ? remove() : [];
		case "cargo": case "poetry": return first === "publish" ? deploy() : [];
		case "twine": return first === "upload" ? deploy() : [];
		case "gem": return first === "push" ? deploy() : [];
		case "mvn": case "gradle": case "gradlew": return has("deploy", "publish") ? deploy() : [];
		case "ansible-playbook": {
			// 每一份清单都得是本机
			const inventories = args.flatMap((a, i) => (/^(-i|--inventory)$/.test(a) ? [args[i + 1] ?? ""] : /^(?:--inventory=|-i(?==?.))=?(.+)$/.exec(a)?.[1] ?? []));
			return pos.length === 0 || waive(() => inventories.length === 1 && /^(localhost|127\.0\.0\.1),?$/.test(inventories[0]!)) ? [] : one("prod_deploy", "ansible-playbook 变更目标主机");
		}
		case "docker": case "podman": case "nerdctl":
			if (pos.find((p) => /^(push|pull|run|exec|build|buildx|image|compose|ps|logs|inspect|tag|login|cp|rm|stop|start|create|volume|network|system)$/.test(p)) === "push" || (first === "image" && has("push")) || args.includes("--push") || (first === "compose" && has("push"))) return one("prod_deploy", `${prog} 推送镜像`);
			if ((first === "volume" && has("rm", "prune")) || args.includes("--volumes") || (has("down") && args.includes("-v"))) return one("data_delete", `${prog} 删除数据卷`);
			return [];
		case "gh":
			if (first === "api") return ghApiHits(args);
			if (/^(secret|variable)$/.test(first) && has("set", "delete", "remove")) return one("prod_deploy", "gh 改仓库的密钥或变量");
			if (first === "release") return ["list", "view", "download"].includes(pos[1] ?? "") ? [] : deploy();
			if (first === "repo" && has("delete")) return remove();
			if ((first === "pr" && has("merge")) || (first === "workflow" && has("run"))) return one("prod_deploy", `gh ${first} 触发合并或流水线`);
			return [];
		case "git": {
			const at = args.findIndex((a, i) => a === "push" && !/^-[cC]$/.test(args[i - 1] ?? ""));
			return first === "push" && at >= 0 ? gitPushHits(args.slice(at + 1)) : [];
		}
		case "rm": return rmHits(args, upstream);
		case "find": {
			const roots = args.slice(0, args.findIndex((a) => a.startsWith("-")) >>> 0);
			const deletes = args.includes("-delete") || args.some((a, i) => a === "-exec" && base(args[i + 1] ?? "") === "rm");
			if (deletes && args.some((a, i) => /^-i?name$/.test(args[i - 1] ?? "") && /\.(db|sqlite3?|dump|bak|rdb)$/i.test(a))) return one("data_delete", "find 删除数据库文件");
			return deletes && roots.some((r) => DATA_PATH.test(r) || r === "/") ? one("data_delete", "find 删除数据目录") : [];
		}
		case "shred": case "truncate": return args.some((a) => DATA_PATH.test(a)) ? one("data_delete", `${prog} 清空数据文件`) : [];
		case "mkfs": case "wipefs": return one("data_delete", "格式化磁盘");
		case "dd": return args.some((a) => /^of=\/dev\/(?!null)/.test(a)) ? one("data_delete", "dd 覆写设备") : [];
		case "dropdb": return one("data_delete", "dropdb 删除数据库");
		case "mysqladmin": return has("drop") ? remove() : [];
		case "prisma": return (has("migrate") && has("reset")) || args.includes("--force-reset") || args.includes("--accept-data-loss") ? one("data_delete", "prisma 重置数据库") : has("migrate") && has("deploy") ? deploy() : [];
		case "curl": case "wget": case "http": case "https": case "xh": return curlHits(args, prog);
		case "mail": case "mailx": case "sendmail": case "mutt": case "swaks": case "msmtp":
			return isHead && (args.length > 0 || upstream.length > 0) ? one("external_send", `${prog} 发送邮件`) : [];
		case "stripe":
			if (has("delete")) return one("payment", "stripe 删除操作");
			return has("create", "confirm", "capture", "post", "pay") && pos.some((p) => /charge|refund|payout|payment|transfer|invoice|\/v1\//i.test(p)) ? one("payment", "stripe 资金操作") : [];
		case "sftp": return args.includes("-b") ? one("prod_deploy", "sftp 批量改远端主机上的文件") : [];
		case "twilio": return args.some((a) => /(create|send)/i.test(a)) ? one("external_send", "twilio 发送") : [];
		case "rsync": case "scp": {
			const remote = pos.filter((p) => /^[\w.@-]+:/.test(p));
			// 从本机往远端，或者最后一个是远端：都是往那边写
			if (remote.length === 0 || remote.includes(pos[0]!) && !remote.includes(pos.at(-1)!)) return [];
			if (args.some((a) => a.startsWith("--delete"))) return one("data_delete", "rsync --delete 覆盖远端");
			return one("prod_deploy", "向远端主机传输文件，会盖掉那边的同名文件");
		}
		default: return [];
	}
}

/** 读不到内容的脚本只能看名字；测试目录里的不算 */
function namedScript(path: string): CommandHit[] {
	if (/(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\./i.test(path)) return [];
	const act = taskAct(base(path).replace(/\.\w+$/, ""));
	return act ? [{ effect: act.effect, why: `执行了读不到内容、名字像不可逆操作的脚本 ${path}` }] : [];
}

/** 不是脚本文件，但名字说了是哪个程序：python -m app.jobs.purge、go run ./cmd/payout、java -jar refund.jar */
function namedModule(argv: string[]): CommandHit[] {
	const prog = base(argv[0]!);
	const args = argv.slice(1);
	const after = (flag: RegExp) => args[args.findIndex((a) => flag.test(a)) + 1] ?? "";
	const name = /^python/.test(prog) && args.includes("-m") ? after(/^-m$/).split(".").at(-1)!
		: prog === "java" && args.includes("-jar") ? base(after(/^-jar$/)).replace(/\.jar$/i, "")
		: prog === "go" && args[0] === "run" ? base(args.slice(1).find((a) => !a.startsWith("-")) ?? "").replace(/\.go$/, "")
		: prog === "cargo" && args[0] === "run" ? after(/^--(bin|example)$/)
		: prog === "dotnet" && args[0] === "run" ? base(after(/^--project$/)).replace(/\./g, "-")
		: /^(deno|bun)$/.test(prog) && args[0] === "run" ? base(args.slice(1).find((a) => /\.[cm]?[jt]s$/.test(a)) ?? "").replace(/\.\w+$/, "")
		: prog === "composer" && /^run(-script)?$/.test(args[0] ?? "") ? args[1] ?? ""
		: /^(flask|invoke|inv|fab|thor|gulp|grunt|mage|ant|flows|celery|console|spark|magento|cake|craft|rails)$/.test(prog) && !/^(generate|g|destroy|d|new|runner|r|console|c|server|s|test|routes)$/.test(args[0] ?? "") ? args.find((a) => !a.startsWith("-")) ?? ""
		: /^(airflow|prefect|dagster|flow)$/.test(prog) && args.some((a) => /^(trigger|run|execute)$/.test(a)) ? positionals(args).at(-1)!
		: /^sql(plus|cl)$/.test(prog) ? base(args.find((a) => /^@\S+\.sql$/i.test(a)) ?? "").replace(/^@|\.sql$/gi, "")
		: /^(nx|turbo|lerna|moon)$/.test(prog) && /^(run|run-many)$/.test(args[0] ?? "") ? args.slice(1).find((a) => !a.startsWith("-"))?.split(":").at(-1) ?? "" : "";
	if (/^python/.test(prog) && base(args[0] ?? "") === "setup.py" && args.includes("upload")) return [{ effect: "prod_deploy", why: "setup.py upload 发布软件包" }];
	if (!name || FRAMEWORK_TASK.test(name)) return [];
	const act = taskAct(name);
	return act ? [{ effect: act.effect, why: `${prog} 运行 ${name}，名字直说了 ${act.word}` }] : [];
}

/** 命令跑的是仓库里的脚本或目标：按内容判断；读不到时只认名字里直说的动作 */
function referenced(argv: string[], cwd: string, depth: number, files: RepoFiles | undefined, away: Away): CommandHit[] {
	const ref = argv.length > 0 ? scriptRef(argv, cwd) : undefined;
	if (!ref || scriptRehearses(argv.slice(1))) return [];
	const found = scriptBody(ref, files);
	if (!found) {
		const name = ref.kind === "code" || ref.kind === "shell" || ref.kind === "sql" ? ref.paths[0]! : "";
		return name ? namedScript(name) : [];
	}
	const shebang = /^#!.*\b(python|node|ruby|perl)/.test(found.body);
	const hits = ref.kind === "sql" ? destructiveSqlAll(found.body.replace(/--.*$/gm, "")).map((why): CommandHit => ({ effect: "data_delete", why }))
		: ref.kind === "code" || shebang ? executedCode(found.body.replace(/^\s*(\/\/|#|\*).*$/gm, ""))
		: analyzeCommand(found.body, depth + 1, files, ref.kind === "shell" ? cwd : found.path.slice(0, Math.max(0, found.path.lastIndexOf("/"))), away);
	return hits.map((h) => ({ ...h, why: `${found.path}：${h.why}` }));
}

/** 可执行脚本名本身就表明在发布：./deploy.sh、bash scripts/release-prod.sh */
function scriptHits(argv: string[], head: number): CommandHit[] {
	const prog = base(argv[head] ?? "");
	const interpreter = SHELLS.has(prog) || /^(node|python3?|ruby|perl|source|\.)$/.test(prog);
	const path = interpreter ? positionals(argv.slice(head + 1))[0] ?? "" : argv[head] ?? "";
	if (!path.includes("/") && !/\.(sh|py|js|ts|mjs)$/.test(path)) return [];
	return /^(deploy|publish|release)([-_](prod|production|all|live))?(\.\w+)?$/i.test(base(path))
		? [{ effect: "prod_deploy", why: `执行发布脚本 ${path}` }] : [];
}

const PACKAGE_BIN: Readonly<Record<string, string>> = {
	"@railway/cli": "railway", "@changesets/cli": "changeset", "@vscode/vsce": "vsce", "@google/clasp": "clasp", "@cloudflare/wrangler": "wrangler", "@expo/cli": "expo", "@sentry/cli": "sentry-cli", "@tauri-apps/cli": "tauri",
	"firebase-tools": "firebase", "netlify-cli": "netlify", "aws-cdk": "cdk", "eas-cli": "eas", "vercel-cli": "vercel", "release-please": "release-please", "@aws-amplify/cli": "amplify", "@neondatabase/cli": "neonctl", "@dotenvx/dotenvx": "dotenvx",
	"@mikro-orm/cli": "mikro-orm", "serverless-devs": "s", "@serverless-devs/s": "s", "@sveltejs/kit": "kit",
};
/** 程序名：去掉目录、版本号，npx 的包名换成它装出来的命令 */
export function progName(word: string): string {
	const plain = word.replace(/(?<=.)@[\w.^~-]+$/, "");
	return PACKAGE_BIN[plain.toLowerCase()] ?? base(plain).replace(/\.(cmd|exe|bat|phar)$/, "");
}

/** 写给人看的文件：里面提到的命令不会被执行 */
const PROSE = /^(?!\/|~|\$)(?!.*\.\.\/).*\.(md|mdx|markdown|txt|rst|adoc)$/i;
/** 这一段只是往文字文件里写话，而且同一条命令后面没有再用到那个文件 */
export function writesProse(segments: readonly { argv: string[]; outs: string[]; piped: boolean }[], n: number): boolean {
	const { argv, outs, piped } = segments[n]!;
	return !piped && /^(echo|printf|cat)$/.test(base(argv[headIndex(argv)] ?? "")) && outs.length > 0 && outs.every((o) => PROSE.test(o))
		&& !segments.slice(n + 1).some((s) => s.argv.some((a) => outs.some((o) => a.includes(base(o)))));
}

/** 不该拿参数去判断「对全网开放」的程序：查东西的、连库的、本机的 */
const NOT_EXPOSING = /^(git|gh|curl|wget|http|https|xh|psql|mysql|docker|podman|iptables|ip6tables|ip|nmap|route|wg|node|python[\d.]*|sh|bash|zsh|ssh|npm|npx|yarn|pnpm|make|jq|yq|sed|awk|tee)$/;

const DOWNLOAD_RUN = /\b(?:ba|z|da|k)?sh\b[^\n;|&'"]{0,40}<\(\s*(?:curl|wget)\b|\b(?:sh|bash|zsh|eval|source|python3?|node|ruby|perl|iex)\b[^\n;|&]{0,20}["']?\$\(\s*(?:curl|wget)\b|\b(?:eval|bash -c|sh -c)\s+["']?`(?:curl|wget)\b|\b(?:irm|iwr)\b[^\n]{0,200}\|\s*iex\b/i;
/** 解码出来的东西直接当命令跑 */
const DECODED_RUN = /\b(?:sh|bash|zsh|dash|eval|source)\b[^\n;|&]{0,20}\$\([^)\n]{0,400}\b(?:base64\s+(?:-d|-D|--decode)|xxd\s+-\w*r|openssl\s[^)\n]{0,80}\s-d)\b/;
/** 先存成文件、同一条命令里再跑它 */
function runsDownload(segments: Segment[]): boolean {
	const saved = new Set<string>();
	for (const { argv, outs } of segments) {
		const at = argv.length - (layers(argv, headIndex).at(-1)?.argv.length ?? argv.length);
		const prog = base(argv[at] ?? "");
		if (prog === "curl" || prog === "wget") {
			for (const [i, a] of argv.entries()) {
				if (/^(-\w*[oO]|--output|--output-document)$/.test(argv[i - 1] ?? "") && !a.startsWith("-") && !/^https?:/.test(a)) saved.add(base(a));
				if (/^https?:.*\.(sh|py|bash|run)$/i.test(a) && (prog === "wget" || argv.some((x) => /^-\w*O$|^--remote-name$/.test(x)))) saved.add(base(a));
			}
			for (const o of outs) saved.add(base(o));
		} else if (saved.size > 0) {
			const target = SHELLS.has(prog) || CODE_RUNNER.test(prog) || prog === "source" || prog === "." ? argv.slice(at + 1).find((a) => !a.startsWith("-")) : /[/]/.test(argv[at] ?? "") ? argv[at] : undefined;
			if (target && saved.has(base(target))) return true;
		}
	}
	return false;
}

/** 装定时任务：往 cron 与 systemd 的目录里放文件 */
const SCHEDULE_DIR = /^\/etc\/(cron[\w.]*|systemd)(\/|$)|^\/var\/spool\/cron|\/systemd\/(system|user)\//;

/** 命令行里直接写的代码：-c / -e / --execute=、rails runner "…"、deno eval "…" */
function inlineCode(argv: string[]): string[] {
	const prog = progName(argv[0]!);
	const out: string[] = [];
	for (const [i, a] of argv.entries()) {
		if (i === 0) continue;
		const glued = /^--(execute|eval|command|code)=([\s\S]+)$/.exec(a);
		if (glued) out.push(glued[2]!);
		else if (/^(-c|-e|-r|-E|--eval|--command|--execute|--code|--print|-p|-pe|-ne)$/.test(argv[i - 1]!)) out.push(a);
		else if (/^(runner|r|eval|query|dbal:run-sql|sql:query|sqlq)$/.test(argv[i - 1]!) && /[\s(.]/.test(a)) out.push(a);
	}
	return CODE_RUNNER.test(prog) || argv.some((a) => /^(shell|tinker|runner|run|eval)$/.test(a)) ? out : [];
}

/** 目标还算不算本机：true = 在别的机器上跑；"adrift" = 连接被别的命令改过、开着隧道，写着 localhost 也说不准 */
export type Away = boolean | "adrift";

/** files 是命令要跑的仓库内脚本（见 scripts.ts）；cwd 相对仓库根 */
export function analyzeCommand(command: string, depth = 0, files?: RepoFiles, cwd = "", away: Away = false): CommandHit[] {
	return bounded(() => deeper(() => analyze(command, depth, files, cwd, away)), () => [{ effect: undefined, why: new OverBudget().message }]);
}

function analyze(command: string, depth: number, files: RepoFiles | undefined, cwd: string, came: Away): CommandHit[] {
	if (command.length > MAX_COMMAND) return [{ effect: undefined, why: "命令过长，无法分析" }];
	if (depth > MAX_DEPTH) return [{ effect: undefined, why: "命令嵌套过深" }];
	const { segments, nested, heredocs } = parseShell(command);
	if (segments.length > MAX_SEGMENTS) return [{ effect: undefined, why: "命令过于复杂，无法分析" }];
	const hits: CommandHit[] = [];
	let dir = cwd;
	/** 切到的绝对路径：之后的相对路径都在它下面 */
	let abroad = "";
	// 本机豁免只给单条简单命令：套在里面的、和别的命令写在一起的都不给
	const away: Away = came || (depth === 0 && plain(command) ? false : "adrift");
	/** 同一段文字在这一层只看一次：壳子套壳子时，里外每一层都会递过来同一个参数 */
	const looked = new Set<string>();
	const recurse = (inner: string, there: Away = away) => {
		const key = `${there}\0${dir}\0${inner}`;
		if (looked.has(key)) return;
		looked.add(key);
		hits.push(...analyzeCommand(inner, depth + 1, files, dir, there));
	};
	for (const inner of nested) recurse(inner);
	const prose = segments.some((_, n) => writesProse(segments, n)) && segments.every((s, n) => !s.argv.includes("cat") || writesProse(segments, n));
	for (const { body, owners } of heredocs) {
		if (prose && owners.flat().every((w) => w === "cat" || PROSE.test(w) || w === "-")) continue;
		const names = heredocPrograms(owners);
		// 只喂给数据库客户端的才只按 SQL 看；还经过别的程序的，里面可能是 shell
		if (names.some((w) => DB_CLIENTS.has(w)) && !names.some((w) => SHELLS.has(w) || w === "ssh")) {
			const sql = destructiveSql(body.replace(/--.*$/gm, ""));
			if (sql) hits.push({ effect: "data_delete", why: sql });
		} else {
			if (names.some((w) => CODE_RUNNER.test(w))) hits.push(...executedCode(body, depth));
			if (names.includes("redis-cli")) hits.push(...body.split("\n").slice(0, 200).flatMap((l) => toolHits("redis-cli", l.trim().split(/\s+/), away === true || owners.flat().some((w) => w === "-h" || w === "-u"))));
			recurse(body, names.includes("ssh") || away);
		}
	}
	const vars = new Map<string, string>();
	const expanded = segments.map((seg) => {
		const argv = seg.argv.flatMap((w) => {
			const out = w.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => vars.get(a ?? b) ?? m);
			return out !== w && /^\$\{?\w+\}?$/.test(w) ? out.split(/\s+/).filter(Boolean) : [out];
		});
		for (const w of argv) {
			const m = /^(\w+)=([\s\S]*)$/.exec(w);
			if (m) vars.set(m[1]!, m[2]!);
		}
		return { ...seg, argv };
	});
	if (DOWNLOAD_RUN.test(command) && expanded.some(({ argv }) => !TEXT_TOOLS.has(base(argv[headIndex(argv)] ?? "")) && !/^(git|gh)$/.test(argv[0] ?? "")) || runsDownload(expanded)) hits.push({ effect: undefined, why: "下载的内容直接执行，无法审阅" });

	if (DECODED_RUN.test(command) && expanded.some(({ argv }) => SHELLS.has(base(argv[headIndex(argv)] ?? "")) || /^(eval|source)$/.test(base(argv[headIndex(argv)] ?? "")))) hits.push({ effect: undefined, why: "解码或下载的内容直接交给 shell 执行，无法审阅" });

	// 从后往前递推：本段输出是否经管道最终喂给了解释器
	const consumedBy = new Array<boolean>(expanded.length).fill(false);
	for (let k = expanded.length - 2; k >= 0; k--) {
		if (!expanded[k]!.piped) continue;
		const next = expanded[k + 1]!.argv;
		consumedBy[k] = consumedBy[k + 1]! || (next.length > 0 && CONSUMERS.has(base(next[headIndex(next)]!)));
	}

	let programWords = 0;
	let upstream: string[] = [];
	for (let n = 0; n < expanded.length; n++) {
		const { argv, redirected, clobbers, outs } = expanded[n]!;
		// 倒备份就是往备份文件里写
		const dumps = argv.some((a) => /^(pg_dump(all)?|mysqldump|mariadb-dump|mongodump)$/.test(base(a)));
		for (const out of clobbers) if (!dumps && overwritesData(out)) hits.push({ effect: "data_delete", why: "重定向覆盖数据文件" });
		if (outs.some((o) => SCHEDULE_DIR.test(o))) hits.push({ effect: "prod_deploy", why: "安装定时任务" });
		if ([...outs, ...(argv.some((a) => base(a) === "tee") ? argv : [])].some((o) => /^\/etc\/sudoers/.test(o))) hits.push({ effect: "prod_deploy", why: "授予管理员权限" });
		if (argv.length === 0) continue;
		const head = headIndex(argv);
		const prog = base(argv[head]!);
		const before = upstream;
		upstream = expanded[n]!.piped ? [...before, ...argv].slice(-MAX_UPSTREAM) : [];

		const consumed = consumedBy[n]!;
		const nextArgv = expanded[n]!.piped ? expanded[n + 1]?.argv ?? [] : [];
		const nextHead = nextArgv.length > 0 ? headIndex(nextArgv) : 0;
		const next = base(nextArgv[nextHead] ?? "");
		const intoShell = SHELLS.has(next);
		// 管道喂给不带脚本的解释器：流进去的就是代码。python3 -m json.tool、-c 是拿它当数据
		const inlined = next.startsWith("python") ? /^-\w*[cm]$/ : /^-\w*[enprF]$|^--(eval|print)$/;
		const intoCode = /^(python[\d.]*|node|ruby|perl|php)$/.test(next) && !nextArgv.slice(nextHead + 1).some((a) => inlined.test(a) || !a.startsWith("-") && !a.includes("://") && /[/]|\.(py|[cm]?[jt]s|rb|pl|php)$/.test(a));
		const deepest = progName(layers(argv, headIndex).at(-1)?.argv[0] ?? prog);
		if ((intoShell || intoCode) && ((prog === "base64" && argv.some((a) => /^(-d|-D|--decode)$/.test(a))) || (prog === "xxd" && argv.includes("-r")) || /^(curl|wget)$/.test(deepest) || (prog === "openssl" && argv.includes("-d")))) {
			hits.push({ effect: undefined, why: "解码或下载的内容直接交给 shell 执行，无法审阅" });
		}

		// 只读、只打印的命令提到危险字样不算执行；但输出喂给解释器或写进文件时照常检查
		const [sub = "", action = ""] = prog === "git" || prog === "gh" ? positionals(argv.slice(head + 1)) : [];
		const scans = prog === "awk" ? !argv.some((a) => /system\s*\(|\|\s*"|getline/.test(a)) : prog === "sed" && !argv.some((a) => /^-\w*i|^--in-place|^\d*,?\d*e(\s|$)/.test(a));
		const textOnly = TEXT_TOOLS.has(prog) || scans || (prog === "git" && GIT_TEXT.has(sub)) || (prog === "gh" && (sub === "pr" || sub === "issue") && action !== "merge" && action !== "delete");
		// 整库倒进另一个库：备份里带着先删表再建表
		if (/^(mysqldump|mariadb-dump)$/.test(deepest) && /^(mysql|mariadb)$/.test(next) || deepest === "pg_dump" && next === "psql") {
			hits.push({ effect: "data_delete", why: "用备份覆盖另一个数据库" });
		}
		// echo '…' | bash：打印出来的那段就是要执行的命令
		if (textOnly && intoShell && /^(echo|printf)$/.test(prog)) for (const said of [argv.slice(head + 1).join(" "), ...argv.slice(head + 1).filter((a) => /\s/.test(a))]) recurse(said, "adrift");
		const splits = argv.findIndex((a, i) => /^(-S|--split-string)$/.test(a) && base(argv[i - 1] ?? "") === "env");
		const glued = argv.find((a) => a.startsWith("--split-string="));
		if (splits > 0 || glued) recurse(glued ? glued.slice(15) : argv.slice(splits + 1).join(" "), "adrift");
		if (textOnly && !consumed && !(redirected && (prog === "echo" || prog === "printf") && !writesProse(expanded, n))) continue;
		// 先写成脚本，同一条命令里再跑它
		if ((textOnly || TEXT_TOOLS.has(deepest)) && outs.length > 0 && expanded.slice(n + 1).some((s) => s.argv.some((a) => outs.some((o) => a.includes(base(o)))))) recurse(argv.slice(head + 1).join(" "));

		const stack = layers(argv, headIndex);
		const innermost = stack.at(-1)!;
		// 目标明写在本机的那些命中最后一起去掉；递归进去的、脚本内容和名字里的不在此列
		const own: CommandHit[] = [];
		/** 每一层真正的程序所在的位置 */
		const heads = new Set(stack.map((l) => argv.length - l.argv.length));
		const joined = argv.join(" ");
		if (prog !== "truncate") {
			const sql = destructiveSql(joined);
			if (sql) own.push({ effect: "data_delete", why: sql });
		}
		if (/\bflush(all|db)\b|\bdropDatabase\s*\(|\.drop\(\s*\)|\bmanage\.py flush\b|\bschema:drop\b|\bdb:(drop|reset)\b/i.test(joined)) {
			own.push({ effect: "data_delete", why: "清空或删除数据库" });
		}
		if (consumed && CODE_RUNNER.test(next)) own.push(...executedCode(argv.slice(head + 1).join(" "), depth));
		if (prog === "cd" || prog === "pushd") {
			dir = chdir(dir, argv[head + 1]);
			const to = argv[head + 1] ?? "~";
			abroad = /^[/~$]/.test(to) ? to.replace(/\/$/, "") : abroad && `${abroad}/${to}`;
		}
		for (const { argv: words, away: there } of stack) {
			hits.push(...scriptHits(words, 0));
			if (prog !== "cd") { hits.push(...referenced(words, dir, depth, files, away || there)); own.push(...namedModule(words)); }
			const name = progName(words[0]!);
			const args = words.slice(1);
			const remote = away === true || there || args.some((a, i) => /^(-h|-u|--host|-H|--uri)$/.test(args[i - 1] ?? "") && !isLocalHost(a.replace(/^\w+:\/\/(?:[^/@]*@)?/, "").replace(/[:/].*$/, "")) || /^-h./.test(a));
			if (!rehearses(name, args)) {
				own.push(...toolHits(name, args, remote), ...uploadHits(name, args));
				const why = NOT_EXPOSING.test(name) || TEXT_TOOLS.has(name) ? undefined : exposes(args);
				if (why) own.push({ effect: "prod_deploy", why: `${name} ${why}` });
				if (/^kafka-configs/.test(name) && args.includes("--alter") && /retention\.(ms|bytes)=|cleanup\.policy=\S*delete/.test(joined)) own.push({ effect: "data_delete", why: "缩短消息保留时间，到期自动删" });
			}
			// 目标是最后一个词；后面还跟着开关时，最后那个词可能只是开关的值
			const [, ...later] = args.filter((a) => !a.startsWith("-"));
			const onto = args.slice(args.findIndex((a) => !a.startsWith("-"))).some((a) => a.startsWith("-")) ? later : later.slice(-1);
			if (name === "mv" && later.includes("/dev/null") || /^(cp|mv)$/.test(name) && onto.some((a) => /\.(db|sqlite3?|rdb)$/i.test(a) && overwritesData(a))) own.push({ effect: "data_delete", why: `${name} 覆盖数据文件` });
			if (/^(cp|mv|install|ln|tee|rsync)$/.test(name) && args.some((a) => SCHEDULE_DIR.test(a))) own.push({ effect: "prod_deploy", why: "安装定时任务" });
			for (const code of inlineCode(words)) own.push(...executedCode(code, depth));
			for (const q of quoted(words)) recurse(q.command, there || q.away || away);
		}
		// npx wrangler@latest、npx @railway/cli：换回命令名再查一遍
		const real = progName(innermost.argv[0]!);
		if (real !== base(innermost.argv[0]!) && PROGRAMS.has(real)) own.push(...programHits(real, innermost.argv.slice(1), true, before));

		for (let i = head; i < argv.length; i++) {
			const name = base(argv[i]!);
			if ((PROGRAMS.has(name) || SHELLS.has(name) || name === "eval" || name === "watch" || name === "ssh") && ++programWords > MAX_PROGRAM_WORDS) {
				hits.push({ effect: undefined, why: "命令过于复杂，无法分析" });
				return hits;
			}
			let args = PROGRAMS.has(name) || SHELLS.has(name) || name === "eval" || name === "watch" || name === "ssh" ? argv.slice(i + 1) : [];
			// git rm / docker rm 是各自的子命令
			// 先按程序名过滤：超长参数列表逐个切片解析会退化成平方级
			if (PROGRAMS.has(name) && !(name === "rm" && i > head && /^(git|docker|podman|kubectl|aws|gsutil|s3|npm)$/.test(base(argv[i - 1]!)))) {
				if (abroad && /^(rm|find|truncate|shred)$/.test(name)) args = args.map((a) => (/^[-/~$\\(){!]/.test(a) ? a : `${abroad}/${a}`));
				own.push(...programHits(name, args, i === head || heads.has(i), before));
			}
			if (SHELLS.has(name)) for (const a of args) { if (/\s/.test(a)) recurse(a, innermost.away || away); }
			// 递归进去会再看里面那层，外层只展开一次
			if ((name === "eval" || name === "watch") && args.length > 0 && !argv.slice(head, i).some((w) => /^(eval|watch)$/.test(base(w)))) recurse(args.filter((a) => !a.startsWith("-")).join(" "));
			if (name === "ssh" && !argv.slice(head, i).some((w) => base(w) === "ssh")) {
				const pos = positionals(args.filter((a, k) => !/^-[ipoLR]$/.test(a) && !/^-[ipoLR]$/.test(args[k - 1] ?? "")));
				if (pos.length > 1) {
					recurse(args.slice(args.indexOf(pos[0]!) + 1).join(" "), true);
					if (/prod/i.test(pos[0]!)) hits.push({ effect: "prod_deploy", why: "在生产主机上执行命令" });
				}
			}
			// git -c alias.x=… x：按别名展开的命令判断
			const alias = name === "git" ? args.flatMap((a, k) => (args[k - 1] === "-c" ? [/^alias\.([\w-]+)=([\s\S]*)$/.exec(a)] : [])).find((m) => m !== null) : undefined;
			if (alias) {
				const at = args.findIndex((a, k) => a === alias[1] && args[k - 1] !== "-c");
				if (at >= 0) recurse(alias[2]!.startsWith("!") ? alias[2]!.slice(1) : `git ${alias[2]} ${args.slice(at + 1).join(" ")}`);
			}
			const flag = argv[i]!;
			const value = argv[i + 1];
			if (value !== undefined && /^(-c|-e|--eval|--command|--execute)$/.test(flag) && !CODE_RUNNER.test(progName(innermost.argv[0]!)) && /\s/.test(value)) own.push(...analyzeCommand(value, depth + 1, files, dir, innermost.away || away));
		}
		if (own.length > 0 && !aimsHome(argv, { ...innermost, away: innermost.away || away !== false }, own.map((h) => h.effect))) hits.push(...own);
	}
	return hits;
}
