/**
 * 「每一个词都认得」：程序、开关、开关的值、位置参数、环境变量，有一个不认得就不算说得清。
 * 这里只列认得的。没列的不是说它危险，只是要让人（或过滤 agent）看一眼。
 */
import { spend } from "./budget.ts";
import { awsListed, switchesOf } from "./switches.ts";
import { taskAct } from "./verbs.ts";

const set = (s: string): Set<string> => new Set(s.split(/\s+/).filter(Boolean));

// ── 词 ──

/** 从 dir 出发，路径还落在工作区里、也不进 .git。dir 相对工作区根 */
export function within(path: string, dir = ""): boolean {
	if (path === "/dev/null") return true;
	if (/^[/~|@]/.test(path)) return false;
	const at = dir.split("/").filter(Boolean);
	for (const part of path.split("/")) {
		if (part === "..") {
			if (at.length === 0) return false;
			at.pop();
		} else if (part && part !== ".") at.push(part);
	}
	return !at.includes(".git");
}

/** 普通的词：没有变量、引号、空白、网址、主机:路径，里面每一段当路径看都在工作区里 */
const WORD = /^[\p{L}\p{N}\w@%+=,.:*?[\]{}!^()/#~-]+$/u;
const REMOTE = /^[\w.-]+@[\w.-]+:|^[\w-]+(\.[\w-]+)+:(?!\d+$)|[=:,][/~]/;
/** 带 scope 的包名，或 ../node_modules 里那种路径之外，@ 开头的是「从文件读参数」 */
export const tame = (word: string, dir = ""): boolean =>
	word === "/dev/null" || WORD.test(word) && !REMOTE.test(word) && (/^@[\w-]+\/[\w.-]+(@[\w.^~-]+)?$/.test(word) || word.split(/[=:,]/).every((part) => within(part, dir)));
const FILE = /\.\w+$/;
/** 说的是线上那一套 */
const STAGE = /(^|[^a-z])(prod|production|live|staging|stage|deploy|publish|destructive|remote|upload|push)([^a-z]|$)/i;
/** 后面跟的是「哪一套」的长开关 */
const PICKS = /^(project|mode|profile|features|bin|example|package|filter|workspace|target|testsuite|group|tags?|selectProjects|configuration|only|session)$/;
/** 装的包：名字加版本。user/repo、网址、压缩包都不是 */
const PACKAGE = /^(@[\w-]+\/)?[\w-][\w.-]*(\[[\w,-]+\])?((@|[=~^<>!]=?=?)[\w.^~*<>=,-]+)?$/;
const isPackage = (word: string, dir: string): boolean => PACKAGE.test(word) && !/\.(tgz|tar|gz|whl|zip|deb|rpm|gem|jar)$/i.test(word) || /^\.(\[[\w,-]+\])?$/.test(word) || /^\.\/[\w./-]+$/.test(word) && within(word, dir) && !FILE.test(word);
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?([/?#][\w./?=&%:-]*)?$/i;

// ── 环境变量 ──

const VIEW = /^cat$/;
const LANGUAGE = /^[\w.@-]*$/;
/** NODE_OPTIONS 只认内存、警告、源码映射这类 */
const NODE_CALM = /^((^|\s+)--(max-old-space-size=\d+|max-semi-space-size=\d+|stack-trace-limit=\d+|openssl-legacy-provider|no-warnings|no-deprecation|enable-source-maps|trace-warnings|trace-deprecation|experimental-vm-modules|experimental-strip-types|dns-result-order=\w+))+$/;
const ENV: readonly (readonly [RegExp, RegExp])[] = [
	[/^(CI|FORCE_COLOR|NO_COLOR|CLICOLOR|CLICOLOR_FORCE|VERBOSE|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE|CGO_ENABLED|DOCKER_BUILDKIT|NEXT_TELEMETRY_DISABLED|DO_NOT_TRACK|TURBO_TELEMETRY_DISABLED|CARGO_INCREMENTAL|PIP_DISABLE_PIP_VERSION_CHECK|PIP_NO_INPUT)$/, /^(true|false|yes|no|on|off|\d)?$/i],
	[/^(LANG|LANGUAGE|LC_[A-Z]+)$/, LANGUAGE],
	[/^TZ$/, /^[A-Za-z][\w+-]*(\/[\w+-]+){0,2}$/],
	[/^(NODE_ENV|RAILS_ENV|RACK_ENV|APP_ENV|MIX_ENV|FLASK_ENV|BABEL_ENV)$/, /^(test|testing|development|dev)$/],
	[/^PORT$/, /^\d{2,5}$/],
	[/^DEBUG$/, /^[\w:*,-]*$/],
	[/^(HUSKY|GIT_TERMINAL_PROMPT|GIT_OPTIONAL_LOCKS)$/, /^0$/],
	[/^(TERM|COLUMNS|LINES)$/, /^[\w-]*$/],
	[/^(LOG_LEVEL|RUST_LOG)$/, /^(trace|debug|info|warn|warning|error|off|silent)$/i],
	[/^RUST_BACKTRACE$/, /^(0|1|full)$/],
	[/^(GOOS|GOARCH)$/, /^[a-z0-9]+$/],
	[/^(CC|CXX)$/, /^(gcc|g\+\+|cc|c\+\+|clang|clang\+\+)$/],
	[/^(PAGER|GIT_PAGER)$/, VIEW],
	[/^(GIT_EDITOR|GIT_SEQUENCE_EDITOR|EDITOR|VISUAL)$/, /^(true|:|cat)$/],
	[/^NODE_OPTIONS$/, NODE_CALM],
];
/** 写成 名=值 的一句：名字在单子里，值是写死的、认得的 */
export function calmEnv(assignment: string): boolean {
	const eq = assignment.indexOf("=");
	const name = assignment.slice(0, eq);
	const value = assignment.slice(eq + 1);
	return eq > 0 && value.length < 400 && ENV.some(([n, v]) => n.test(name) && v.test(value));
}

/** 程序名前面的那一串：赋值、env、time、timeout 5、nice -n 5、控制结构。xargs 单独说 */
export function calmPrefix(words: readonly string[]): boolean {
	for (let i = 0; i < words.length; i++) {
		const w = words[i]!;
		if (/^\w+=/.test(w)) { if (!calmEnv(w)) return false; continue; }
		if (/^(then|do|else|if|while|until|!|\{|env|nohup|time|command)$/.test(w)) continue;
		if (w === "timeout" && /^\d+[smh]?$/.test(words[i + 1] ?? "")) { i++; continue; }
		if (w === "nice") { if (words[i + 1] === "-n" && /^\d+$/.test(words[i + 2] ?? "")) i += 2; continue; }
		if (w !== "xargs") return false;
		for (; i + 1 < words.length; i++) {
			const next = words[i + 1]!;
			if (/^(-0|-r|-t|--null|--no-run-if-empty|-[nPL]\d+|-I(\{\}|%))$/.test(next)) continue;
			if (/^-[nPLI]$/.test(next) && /^(\d+|\{\}|%)$/.test(words[i + 2] ?? "")) { i++; continue; }
			return i + 1 === words.length;
		}
	}
	return true;
}

// ── 开关 ──

interface Spec {
	long: Set<string>;
	letters: string;
	takes: string;
	/** 值是给它看的文字：说明、格式、匹配式 */
	text: Set<string>;
	/** 值是要加载的代码或配置：得是工作区里的文件 */
	code: Set<string>;
	/** 值是报告格式：认得的名字，或工作区里的文件 */
	report: Set<string>;
	/** 整个词长这样的开关 */
	also?: RegExp;
	/** 长开关只有一道横线 */
	solo?: boolean;
	/** 值里说到线上就不算 */
	home?: boolean;
	/** 会把位置参数当代码跑起来的测试工具 */
	runs?: boolean;
	pos: (words: readonly string[], dir: string) => boolean;
	/** `--` 后面的开关 */
	pass?: string;
}
const SPECS = new Map<string, Spec>();
const all = (words: readonly string[], dir: string): boolean => words.every((w) => tame(w, dir));
const none = (words: readonly string[]): boolean => words.length === 0;
/** 第一个位置参数得是这几个词 */
const verb = (names: string, rest = all) => (words: readonly string[], dir: string): boolean => words.length > 0 && set(names).has(words[0]!) && rest(words.slice(1), dir);
const verbOrNone = (names: string) => (words: readonly string[], dir: string): boolean => none(words) || verb(names)(words, dir);
const freeFirst = (words: readonly string[], dir: string): boolean => all(words.slice(1), dir);

interface More { text?: string; code?: string; report?: string; also?: RegExp; solo?: boolean; home?: boolean; runs?: boolean; pos?: Spec["pos"]; pass?: string }
const know = (programs: string, long = "", letters = "", takes = "", more: More = {}): void => {
	for (const p of programs.split(/\s+/)) {
		SPECS.set(p, { long: set(`help version verbose quiet silent color no-color colors ${long} ${more.text ?? ""} ${more.code ?? ""} ${more.report ?? ""}`), letters: `${letters}vq`, takes, text: set(more.text ?? ""), code: set(more.code ?? ""), report: set(more.report ?? ""), pos: more.pos ?? all,
			...(more.also ? { also: more.also } : {}), ...(more.solo ? { solo: true } : {}), ...(more.home ? { home: true } : {}), ...(more.runs ? { runs: true } : {}), ...(more.pass ? { pass: more.pass } : {}) });
	}
};
/** 沿用 switches.ts 的表，去掉几个会丢东西、会连到别处的，标出哪些值是文字 */
const reuse = (programs: string | string[], barred = "", more: More = {}): void => {
	const out = set(barred);
	for (const p of typeof programs === "string" ? programs.split(/\s+/) : programs) {
		const own = switchesOf(p);
		if (!own) throw new Error(p);
		const keep = (letters: string): string => [...letters].filter((c) => !out.has(c)).join("");
		know("\0", "", "", "", more);
		const base = SPECS.get("\0")!;
		const letters = [...own.into].filter((f) => f.length === 1).join("");
		SPECS.set(p, { ...base, long: new Set([...base.long, ...own.mine].filter((f) => f.length > 1 && !out.has(f))), letters: `${keep(own.shorts)}${out.has("v") ? "" : "v"}${out.has("q") ? "" : "q"}`, takes: keep(own.takes + letters) });
	}
	SPECS.delete("\0");
};

const REPORT = /^(dot|default|verbose|basic|json|json-summary|junit|html|spec|list|line|github|min|tap|progress|documentation|text|text-summary|lcov|term|term-missing|xml|stylish|compact|summary|nyan|doc|unix|checkstyle|concise|full|grouped|sarif|pretty|quickfix|simple|clang|offenses|table|codeclimate|colored-line-number|none|d|p)$/;

function fits(name: string, args: readonly string[], dir: string): boolean {
	const own = SPECS.get(name);
	if (!own) return false;
	const words: string[] = [];
	/** 没写值的不算说得清 */
	const value = (flag: string, v: string | undefined): boolean => {
		if (v === undefined || own.home && STAGE.test(v)) return false;
		if (own.text.has(flag)) return true;
		if (own.code.has(flag)) return tame(v, dir) && FILE.test(v) && !/[=*?{]/.test(v);
		if (own.report.has(flag)) return v.split(",").every((r) => REPORT.test(r.split(":")[0]!) && tame(r, dir) || tame(r, dir) && FILE.test(r));
		return tame(v, dir);
	};
	const typed = (flag: string): boolean => own.text.has(flag) || own.code.has(flag) || own.report.has(flag);
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--") {
			const rest = args.slice(i + 1);
			const pass = own.pass === undefined ? undefined : SPECS.get(own.pass);
			if (!pass) return !rest.some((w) => w.startsWith("-")) && own.pos([...words, ...rest], dir);
			return own.pos(words, dir) && fits(own.pass!, rest, dir);
		}
		if (!a.startsWith("-") || a === "-") { words.push(a); continue; }
		if (own.also?.test(a) || /^-\d+$/.test(a)) continue;
		if (a.startsWith("--") || own.solo && a.length > 2) {
			const eq = a.indexOf("=");
			const flag = a.slice(a.startsWith("--") ? 2 : 1, eq < 0 ? undefined : eq);
			if (!own.long.has(flag)) return false;
			if (eq > 0 ? !value(flag, a.slice(eq + 1)) : typed(flag) && !value(flag, args[++i])) return false;
			// --project production：说不准是不是它的值，是线上那一套就不算
			if (eq < 0 && !typed(flag) && own.home && PICKS.test(flag) && !(args[i + 1] ?? "-").startsWith("-") && STAGE.test(args[i + 1]!)) return false;
			continue;
		}
		for (let k = 1; k < a.length; k++) {
			const c = a[k]!;
			if (own.takes.includes(c)) {
				const glued = a.slice(k + 1).replace(/^=/, "");
				if (!value(c, glued || args[++i])) return false;
				break;
			}
			if (!own.letters.includes(c)) return false;
		}
	}
	return own.pos(words, dir) && !(own.runs && words.some((w) => /(^|[^a-z])(prod|production|live|staging)([^a-z]|$)/i.test(w) || /\.(py|[cm]?[jt]sx?|rb)$/.test(w) && !TESTS.test(w)));
}

/** 测试文件的样子 */
const TESTS = /(^|\/)(tests?|__tests__|specs?|e2e|cypress)\/|[._-](test|spec|cy|e2e)\.[a-z]+$|(^|\/)test_[^/]+\.py$/i;

// ── 看文件的 ──

know("ls", "all almost-all human-readable recursive reverse full-time group-directories-first time-style sort", "laAhRtrSs1FdGiknpXcuCxmQ", "I", { text: "I ignore hide" });
know("cat nl tac rev", "number show-all", "nAbsETw", "");
know("bat", "plain number paging style line-range language theme decorations", "pnA", "rl");
know("head tail", "lines bytes follow retry", "fFz", "nc", { also: /^\+\d+$/ });
know("less more", "", "RSNFXi");
know("wc", "lines words bytes chars", "lwcmL");
know("grep egrep fgrep", "recursive ignore-case line-number files-with-matches files-without-match count invert-match word-regexp extended-regexp fixed-strings only-matching no-messages no-filename with-filename include exclude exclude-dir max-count context before-context after-context perl-regexp text null", "rRinlLcvwxEFGPoshHaIzyZTU", "eABCm", { text: "e regexp", pos: freeFirst });
know("rg", "hidden no-ignore no-ignore-vcs files files-with-matches files-without-match count count-matches ignore-case smart-case case-sensitive line-number no-line-number no-heading heading type type-not glob iglob max-count max-depth context after-context before-context word-regexp fixed-strings multiline only-matching invert-match sort sortr stats trim json pcre2 unrestricted no-messages no-filename with-filename column vimgrep null", "ilLcnNwFUovSsuHIPxp0", "eABCmtTgdj", { text: "e regexp g glob iglob", pos: freeFirst });
know("ag", "hidden ignore-case literal word-regexp files-with-matches count nocolor", "ilwcQsSaug", "GABCm", { text: "G ignore", pos: freeFirst });
know("fd", "hidden no-ignore type extension exclude max-depth min-depth full-path glob absolute-path follow size changed-within", "HIpgaLsiu0", "teEdS", { text: "E exclude", pos: freeFirst });
know("jq", "raw-output compact-output exit-status slurp sort-keys null-input raw-input tab join-output", "rcesSnRjCM", "", { pos: freeFirst });
know("sort", "reverse numeric-sort unique human-numeric-sort version-sort ignore-case field-separator key stable check", "rnuhVfbdgsczMR", "tk", { text: "t field-separator" });
know("uniq", "count repeated unique ignore-case", "cdui", "fsw");
know("cut", "delimiter fields characters only-delimited complement", "sz", "dfcb", { text: "d delimiter output-delimiter" });
know("tr", "delete squeeze-repeats complement", "dscC", "", { pos: () => true });
know("comm paste join fold fmt", "", "123zisu", "dwt12", { text: "d delimiters" });
know("diff", "unified recursive new-file brief ignore-all-space ignore-blank-lines side-by-side suppress-common-lines report-identical-files strip-trailing-cr stat", "urNqwbBiyastcE", "UCWx", { text: "x exclude" });
know("cmp", "silent", "sbl", "n");
know("file", "brief mime mime-type mime-encoding dereference", "biLkz");
know("stat", "dereference terse", "Ltx", "cf", { text: "c format printf f" });
know("du df", "human-readable summarize max-depth total apparent-size all inodes local", "hsackmixTlHP", "d");
know("tree", "dirsfirst gitignore prune noreport du", "LadfshDpi", "LPI", { text: "P I" });
know("pwd", "", "PL", "", { pos: none });
know("cd pushd", "", "", "", { pos: (w, dir) => w.length === 1 && w[0] !== "-" && !/[*?{=:,]/.test(w[0]!) && all(w, dir) });
know("popd true false wait shift clear nproc whoami fi done esac } then else do hostname", "", "", "", { pos: none });
know("which whereis type", "", "aptf");
know("date", "utc universal iso-8601 rfc-3339 rfc-2822 date", "uIR", "d", { text: "d date", pos: (w) => w.every((x) => /^\+/.test(x)) });
know("sleep seq", "", "w", "s", { pos: (w) => w.every((x) => /^[\d.]+[smh]?$/.test(x)) });
know("basename dirname realpath readlink", "canonicalize relative-to suffix", "femzas");
know("md5sum sha1sum sha256sum shasum", "check algorithm", "cb", "a");
know("base64", "decode wrap", "dD", "w");
know("xxd od hexdump strings", "", "pugCcxbod", "lnsAtNj");
know("column", "table separator", "t", "s", { text: "s separator" });
know("printenv id free uname", "", "abmgsrnpimou");
know("lsof", "", "tnPlU", "ipus");
know("netstat ss", "listening tcp udp numeric processes all", "tlnpuasre");
know("ps", "forest sort no-headers", "efaxulAw", "opuC", { pos: (w) => w.every((x) => /^[a-z]+$/.test(x)) });
know("history", "", "", "", { pos: (w) => w.every((x) => /^\d+$/.test(x)) });
know("yes", "", "", "", { pos: none });
know("for case", "", "", "", { pos: (w) => w.every((x) => !/[$`]/.test(x) && (x === ";;" || tame(x))) });
know("read", "", "r", "p", { text: "p", pos: (w) => w.every((x) => /^\w+$/.test(x)) });
know("unset", "", "vf", "", { pos: (w) => w.every((x) => /^\w+$/.test(x)) });
know("set", "", "euxo", "", { pos: (w) => w.every((x) => /^(pipefail|\+[eux]+)$/.test(x)) });
know("export declare readonly local", "", "xr", "", { pos: (w) => w.every((x) => /^\w+$/.test(x) || calmEnv(x)) });
know("man help", "", "k", "", { pos: (w) => w.every((x) => /^[\w-]+$/.test(x)) });

// ── 动工作区里的文件 ──

/** 随时能重新生成的 */
const BUILT = /(^|\/)(node_modules|dist|build|out|coverage|htmlcov|target|tmp|temp|__pycache__|test-results|playwright-report|storybook-static|DerivedData|Pods|\.?venv|\*\.egg-info|\.[\w-]*(cache|next|nuxt|turbo|output|tox|parcel|svelte-kit|vite|eggs|coverage)[\w-]*)(\/|$)|\.(egg-info|log|tmp|o|pyc)$/;
const SECRET_FILE = /(^|\/)\.env[\w.-]*$/;
/** 照样例起一份本地配置是装环境的第一步；别的写 .env 都要看一眼 */
const fromSample = (words: readonly string[]): boolean => words.length === 2 && /(^|\/)\.env\.(example|sample|template)$/.test(words[0]!) && /(^|\/)\.env$/.test(words[1]!);
const writes = (words: readonly string[], dir: string): boolean => words.length > 0 && all(words, dir) && !words.some((w) => SECRET_FILE.test(w));
know("rm rmdir", "recursive force verbose", "rRfvd", "", { pos: (w, dir) => writes(w, dir) && w.every((x) => BUILT.test(x)) });
know("mkdir touch", "parents", "pc", "m", { pos: writes });
know("cp", "recursive archive no-clobber update", "rRafpnuL", "", { pos: (w, dir) => writes(w, dir) || fromSample(w) && all(w, dir) });
know("mv", "no-clobber force", "fnu", "", { pos: writes });
know("ln", "symbolic force", "sfn", "", { pos: writes });
know("tee", "append", "a", "", { pos: writes });
know("zip", "recurse-paths", "rjy", "x", { text: "x" });
know("unzip", "", "oljntp", "dx", { text: "x", pos: (w, dir) => w.length > 0 && all(w, dir) });
know("gzip gunzip", "keep decompress stdout force", "kdcf123456789");
know("tar", "create extract list file directory exclude strip-components gzip bzip2 xz zstd", "cxtzjJk", "fCX", { text: "exclude", pos: (w, dir) => all(w, dir) && !w.some((x) => x.includes(":")) });

// ── git：按子命令。会丢掉没提交的东西的开关不在里面 ──

const SAYS = "message m format pretty grep author committer date since until before after S G trailer word-diff-regex subject-prefix L e";
reuse(["git"], "p info-path man-path html-path", { text: "c" });
reuse("git·log git·show git·whatchanged git·shortlog git·reflog git·rev-list git·diff git·range-diff git·blame git·describe git·name-rev git·merge-base git·ls-files git·ls-tree git·show-ref git·count-objects git·for-each-ref".split(" ").map((s) => s.replace("·", " ")), "stdin", { text: SAYS });
reuse(["git status", "git add", "git rev-parse", "git ls-remote", "git help", "git version", "git config", "git init", "git name-rev", "git symbolic-ref", "git bisect", "git submodule", "git format-patch", "git apply"], "f force", { text: "" });
reuse(["git grep"], "", { text: "e and or not", pos: freeFirst });
reuse(["git cat-file"], "textconv filters");
reuse(["git commit"], "", { text: "message m author date trailer" });
/** 一个词是文件还是分支看不出来的，按文件算 */
const branchLike = (w: string): boolean => !/\.\w{1,5}$|\/$|^\.$|[*?]|^(src|lib|app|apps|test|tests|docs?|web|packages?|public|config|scripts|bin)(\/|$)/.test(w);
reuse(["git checkout", "git switch"], "f force force-create discard-changes B C ours theirs merge m conflict patch p overlay no-overlay pathspec-from-file orphan ignore-other-worktrees", { pos: (w, dir) => w.length <= 2 && all(w, dir) && w.every(branchLike) });
reuse(["git branch"], "D M C f force move m copy c edit-description");
reuse(["git fetch", "git pull"], "f force upload-pack update-head-ok", { pos: (w, dir) => all(w, dir) && !w.some((x) => x.startsWith("+")) });
reuse(["git push"], "f force force-with-lease delete d prune mirror", { text: "", pos: (w, dir) => all(w, dir) && !w.some((x) => /^[+:]/.test(x)) });
reuse(["git merge", "git rebase", "git cherry-pick", "git revert", "git am"], "abort quit skip f force-rebase exec x", { text: "message m strategy-option X" });
reuse(["git stash"], "", { text: "message m", pos: (w, dir) => w.length === 0 || /^(push|pop|apply|list|show|save|branch)$/.test(w[0]!) && (w[0] === "save" || all(w, dir)) });
reuse(["git restore"], "worktree W patch p merge m ours theirs overlay no-overlay", {});
reuse(["git reset"], "hard keep merge patch p");
reuse(["git remote"]);
reuse(["git tag"], "d delete f force", { text: "message m format sort" });
reuse(["git clean"], "");
reuse(["git worktree"], "f force B", { pos: verb("add list") });
reuse(["git mv", "git rm"], "f force r");

// ── 包管理与构建 ──

/** 脚本名、目标名里每一段都认得，才说得清它做什么 */
const TARGET = set(`test tests t build lint check checks typecheck type tsc types format fmt compile coverage cov unit e2e dev start serve clean all docs doc
	api web app server client frontend backend ui site watch debug local mock mocks cache dist deps node module modules storybook desktop mobile ios android electron css js ts tsx jsx assets tmp out lib libs package packages hot https fast ssr worker workers inspect preview
	integration smoke snapshot snapshots functional acceptance component components browser headless headed ci quick full changed single only strict fix report reporter verbose silent style styles scss sass less md markdown json yaml py python go rust java esm cjs umd es browserify types declaration bundle min analyze core common shared utils util cli sdk plugin plugins admin docker image debug perf race short jest vitest mocha pytest playwright cypress eslint prettier parallel spec specs models model controllers views main renderer worker theme icons fonts email emails templates i18n schema proto client2`);
export const plainTarget = (name: string): boolean => {
	const parts = name.split(/(?=[A-Z][a-z])|[:_.\-/\s]+/).filter(Boolean).map((w) => w.toLowerCase());
	return /^[\w:.-]+$/.test(name) && parts.length > 0 && parts.every((w) => TARGET.has(w) || /^\d+$/.test(w)) && !taskAct(name);
};

know("script", "watch watchAll coverage ci runInBand fix check bail run reporter maxWorkers silent updateSnapshot grep testNamePattern testPathPattern headed headless workers retries port open no-watch no-coverage passWithNoTests max-warnings single-run browsers timeout list-different forbid-only testTimeout", "ituxbw", "tkpgj", { text: "t grep testNamePattern testPathPattern g k", report: "reporter", home: true });
reuse("npm pnpm yarn bun", "template package tag global g link force ignore-scripts trust user", { also: /^--json$/, home: true, pass: "script" });
/** 装东西的子命令后面跟的得是包名 */
const NPM_ADDS = /^(install|i|add|remove|uninstall|rm|update|up|view|info|why|explain|outdated|ls|list|audit|ci|prune|rebuild|dedupe|pack|init|create|link|install-test|exec|dlx|x)$/;
know("make", "jobs keep-going always-make just-print dry-run no-print-directory directory load-average output-sync warn-undefined-variables question touch trace debug", "ksBnwit", "jClO", { also: /^-j\d*$/, home: true, pos: (w) => w.length > 0 && w.every(plainTarget) });
know("just task rake", "list summary trace parallel tasks watch dry", "lnstTP", "jC", { home: true, pos: (w) => w.length > 0 && w.every(plainTarget) });
reuse("go", "exec modfile overlay gcflags ldflags toolexec vettool pkgdir", { solo: true, home: true, text: "run bench skip list f", also: /^-(ldflags=(-s|-w|\s)+|mod=(mod|vendor|readonly))$/, pos: (w, dir) => all(w, dir) && !(w[0] === "work" && w.length > 2 && !all(w.slice(2), dir)) });
know("cargo-tests", "nocapture exact show-output test-threads include-ignored", "", "DWA", { home: true });
reuse("cargo", "config force", { home: true, pass: "cargo-tests", text: "E" });
reuse("mvn", "T D P", { home: true, also: /^-(T\d+C?|D(skipTests|skipITs|test|it\.test|maven\.test\.skip|style\.color|failIfNoTests|surefire\.failIfNoSpecifiedTests)(=[\w.#*,$-]+)?|ntp|am|amd)$/ });
reuse("gradle", "P", { home: true });
reuse("dotnet", "p", { home: true, text: "filter" });
reuse("mix swift flutter dart", "dart-define", { home: true, text: "name plain-name" });
const packages = (names: string) => (words: readonly string[], dir: string): boolean => words.length > 0 && set(names).has(words[0]!) && words.slice(1).every((w) => isPackage(w, dir));
reuse("pip", "files path src root prefix", { pos: (w, dir) => w[0] === "config" ? all(w, dir) : packages("install list show freeze check")(w, dir) });
reuse("poetry pdm bundle composer gem", "path bindir i n install-dir with-dependencies python p C d working-dir", { pos: (w, dir) => /^[a-z][\w-]*$/.test(w[0] ?? "") && w.slice(1).every((x) => isPackage(x, dir) || /^[a-z\d-]+\/[\w.-]+(:[\w.^~*-]+)?$/.test(x)) });
reuse("uv", "python p script find-links", { pos: (w, dir) => /^[a-z]+$/.test(w[0] ?? "") && w.slice(1).every((x) => isPackage(x, dir) || w[0] === "venv" && tame(x, dir)) });
reuse("brew apt apt-get", "allow-unauthenticated allow-downgrades", { pos: (w, dir) => w.length > 0 && w.slice(1).every((x) => isPackage(x, dir)) });
reuse("rails", "", { home: true, text: "name n" });
reuse("openssl", "", { solo: true });

// ── 测试、检查、编译 ──

know("tsc vue-tsc svelte-check", "noEmit project build watch pretty incremental skipLibCheck strict listFiles emitDeclarationOnly declaration outDir target module jsx esModuleInterop declarationDir noEmitOnError tsconfig output threshold fail-on-warnings showConfig", "bw", "p", { home: true });
know("eslint", "fix fix-dry-run ext max-warnings cache cache-location no-eslintrc ignore-path report-unused-disable-directives no-error-on-unmatched-pattern fix-type no-inline-config output-file debug", "", "o", { text: "rule ignore-pattern", code: "c config", report: "f format", home: true });
know("prettier", "write check list-different ignore-path log-level single-quote print-width tab-width no-config ignore-unknown no-error-on-unmatched-pattern parser cache", "wclu", "", { code: "config", home: true });
know("biome", "write apply fix unsafe max-diagnostics", "", "", { pos: verb("check lint format ci") });
know("jest", "coverage watch watchAll ci runInBand bail maxWorkers updateSnapshot onlyChanged changedSince findRelatedTests passWithNoTests detectOpenHandles forceExit runTestsByPath no-cache clearCache showConfig listTests no-coverage json outputFile coverageReporters testTimeout randomize logHeapUsage selectProjects no-watchman", "biou", "tcw", { text: "t testNamePattern testPathPattern testPathPatterns collectCoverageFrom", code: "c config globalSetup globalTeardown setupFiles", report: "reporters", home: true, runs: true });
know("vitest", "coverage run watch bail threads no-threads pool update project passWithNoTests globals changed retry testTimeout no-file-parallelism no-coverage typecheck hideSkippedTests coverage.enabled maxWorkers minWorkers no-watch outputFile", "uw", "tc", { text: "t testNamePattern", code: "c config globalSetup", report: "reporter coverage.reporter", home: true, runs: true });
know("mocha", "recursive timeout bail exit watch parallel forbid-only check-leaks retries slow jobs extension", "bwp", "gtRcrj", { text: "g grep ignore", code: "c config r require file", report: "R reporter", home: true, runs: true });
know("ava", "watch serial timeout update-snapshots fail-fast concurrency tap", "wust", "mcT", { text: "m match", code: "config", home: true, runs: true });
know("tap", "bail jobs", "b", "j", { report: "reporter R", home: true, runs: true });
know("playwright", "headed headless project workers retries debug update-snapshots timeout max-failures repeat-each shard list pass-with-no-tests trace last-failed forbid-only fully-parallel with-deps", "xu", "gjc", { text: "g grep grep-invert", code: "c config", report: "reporter", home: true, runs: true, pos: verb("test install") });
know("cypress", "headless headed component e2e", "", "bs", { text: "spec s", report: "reporter", home: true, runs: true, pos: verb("run verify install") });
know("pytest", "cov cov-fail-under cov-append cov-branch no-cov maxfail exitfirst last-failed failed-first lf ff durations collect-only co strict-markers strict-config showlocals no-header no-summary disable-warnings cache-clear stepwise sw numprocesses timeout setup-show markers fixtures reruns snapshot-update new-first nf dist benchmark-skip benchmark-only asyncio-mode log-level log-cli-level verbosity full-trace junitxml tb capture ignore rootdir", "xsl", "knmcr", { text: "k m r deselect", code: "c config-file", report: "cov-report", also: /^-p=?no:\w+$|^-r[A-Za-z]+$/, home: true, runs: true });
know("tox", "parallel recreate list", "rl", "ep", { home: true });
know("nox", "list reuse-existing-virtualenvs session", "lr", "s", { home: true, pos: none });
know("ruff", "fix unsafe-fixes diff check select ignore extend-select output-format exit-zero statistics preview no-cache target-version line-length show-fixes watch exclude", "", "", { code: "config", home: true, pos: verb("check format rule clean") });
know("mypy", "strict ignore-missing-imports no-incremental show-error-codes pretty explicit-package-bases namespace-packages follow-imports python-version check-untyped-defs no-error-summary exclude warn-unused-ignores disallow-untyped-defs cache-dir no-color-output", "", "pm", { code: "config-file", home: true });
know("pyright", "outputjson project stats warnings level watch pythonversion", "w", "p", { home: true });
know("black isort flake8 autopep8", "check diff line-length target-version exclude include fast profile check-only recursive in-place aggressive max-line-length select ignore extend-ignore count statistics show-source max-complexity", "ria", "ljtw", { text: "per-file-ignores", code: "config", home: true, also: /^-c$/ });
know("pylint", "disable enable errors-only jobs score reports fail-under recursive", "E", "djr", { code: "rcfile", report: "output-format", home: true });
know("rubocop", "autocorrect autocorrect-all auto-correct auto-correct-all parallel only except display-cop-names fail-level force-exclusion lint out cache", "aAxlPD", "fco", { code: "c config r require", report: "f format", home: true });
know("rspec", "tag fail-fast seed order backtrace profile only-failures next-failure out pattern no-profile", "bn", "teoPfr", { text: "e example P pattern", code: "r require", report: "f format", home: true, runs: true });
know("phpunit", "testsuite group exclude-group coverage-text coverage-html coverage-clover stop-on-failure testdox no-coverage order-by list-tests log-junit", "", "c", { text: "filter", code: "c configuration bootstrap", home: true, runs: true });
know("phpstan", "level memory-limit no-progress generate-baseline", "", "lca", { code: "c configuration a autoload-file", report: "error-format", home: true, pos: verb("analyse analyze") });
know("golangci-lint", "fix timeout fast new-from-rev enable disable concurrency", "", "cj", { code: "c config", report: "out-format", home: true, pos: verb("run linters version") });
know("gofmt goimports", "", "wlds");
know("rustfmt", "check edition");
know("rustc", "edition test crate-type crate-name", "gO", "o");
know("shellcheck", "severity shell exclude external-sources", "x", "sSef", { report: "f format" });
know("hadolint", "ignore failure-threshold", "", "", { code: "config" });
know("yamllint", "strict", "s", "cdf", { text: "d", code: "c config-file" });
know("markdownlint", "fix", "f", "ci", { text: "i ignore", code: "c config" });
know("stylelint", "fix allow-empty-input max-warnings cache", "", "", { code: "config" });
know("vite", "port open outDir emptyOutDir watch force base sourcemap minify strictPort logLevel", "w", "c", { code: "c config", home: true, pos: verbOrNone("build dev preview optimize") });
know("webpack", "mode watch progress output-path", "w", "c", { code: "c config", home: true, pos: verbOrNone("build serve") });
know("rollup", "watch input file format sourcemap dir", "wc", "iof", { home: true });
know("esbuild", "bundle minify outfile outdir format platform target sourcemap watch splitting", "", "", { home: true, also: /^--(external|loader):[\w.@/*-]+(=\w+)?$/ });
know("swc", "watch source-maps", "sw", "d", { home: true });
know("cmake", "build parallel preset target list-presets fresh", "", "BSGj", { home: true, also: /^(-DCMAKE_BUILD_TYPE=(Debug|Release|RelWithDebInfo|MinSizeRel)|-D(BUILD_TESTING|BUILD_SHARED_LIBS|CMAKE_EXPORT_COMPILE_COMMANDS)=(ON|OFF|1|0)|--config=(Debug|Release))$/, pos: all });
know("ctest", "output-on-failure test-dir parallel rerun-failed", "V", "jRE", { text: "R E", home: true });
know("ninja", "", "", "Cj", { home: true, pos: (w) => w.every(plainTarget) });
know("gcc g++ clang clang++", "", "cgESws", "oIlLD", { also: /^-(O[0-3sgz]?|std=[\w+]+|W[a-z][\w-]*(=\d+)?|pedantic|pthread|f(PIC|pic|no-[\w-]+|sanitize=[\w,]+)|g[0-3]?|m(arch|tune)=[\w-]+|M[MPD]+)$/ });
know("javac", "cp classpath d source target release g nowarn encoding", "g", "", { solo: true, also: /^-Xlint(:[\w,-]+)?$/ });
know("ktlint", "format", "F");
know("swiftlint", "strict fix", "", "", { pos: verbOrNone("lint") });
know("swiftformat", "lint swiftversion", "", "");
know("clang-format", "i style Werror dry-run", "ni", "", { solo: true });
know("clang-tidy", "fix checks", "", "p", { solo: true, text: "checks" });

// ── 解释器 ──

const testFiles = (words: readonly string[], dir: string): boolean => words.length > 0 && all(words, dir) && words.every((w) => TESTS.test(w));
know("node", "test test-only test-reporter watch check test-concurrency test-timeout experimental-test-coverage experimental-strip-types enable-source-maps no-warnings", "c", "", { text: "test-name-pattern test-skip-pattern", code: "import require", report: "test-reporter", home: true, also: /^--(import|require)=tsx$/ });
know("deno tsx ts-node", "test", "", "", { home: true, pos: (w, dir) => w[0] === "test" ? all(w, dir) : testFiles(w, dir) });

// ── 云与部署工具的只读子命令 ──

reuse("helm", "kubeconfig set-file validate repo username password-stdin force-update untar untardir d", { text: "set set-string", code: "f values", pos: (w, dir) => (w[0] !== "repo" || /^(list|ls|update)$/.test(w[1] ?? "")) && all(w, dir) });
reuse("terraform", "backend-config from-module plugin-dir", { solo: true, text: "var target replace", also: /^-json$/ });
const OUTPUT = /^(json|yaml|wide|name|(jsonpath|custom-columns|go-template)=.*)$/s;
reuse("kubectl", "raw kubeconfig force-conflicts server-side allow-missing-template-keys insecure-skip-tls-verify-backend cache-dir", { text: "output o template l selector sort-by" });
reuse(["docker compose"], "scale project-directory v volumes-list", { home: true, text: "format" });
reuse(["docker build"], "cache-from network add-host allow cgroup-parent secret ssh output o", { home: true, pos: (w, dir) => w.length === 1 && w[0] !== "-" && all(w, dir) });
reuse(["docker ps", "docker images", "docker logs", "docker inspect", "docker stats", "docker version", "docker info", "docker history"], "", { text: "format filter f" });
reuse(["docker network"], "driver d opt o subnet gateway attachable ingress scope config-from", { text: "format f filter", pos: (w, dir) => all(w, dir) });
know("docker", "", "D");
know("vercel", "limit", "", "", { pos: (w, dir) => verb("ls list inspect logs whoami")(w, dir) || w.join(" ") === "env ls" });
reuse("gcloud az", "account", { text: "format filter query" });
reuse("gh", "web w dir D O output clobber source force f", { text: "json jq q template t search S" });
reuse(["gh api"], "header H", { text: "jq q template t", pos: (w, dir) => w.length === 1 && /^\/?[\w./{}?=&%-]+$/.test(w[0]!) && within(w[0]!.replace(/^\//, ""), dir) });

// ── 数据库 ──

reuse("psql", "pset P set variable v host-command L log-file", { text: "c command F R field-separator record-separator d dbname" });
reuse("mysql mariadb", "S socket", { text: "e execute p" });
reuse("clickhouse-client", "", { text: "q query" });
reuse("sqlite3", "", { solo: true, text: "separator nullvalue", pos: (w, dir) => all(w.slice(0, 1), dir) && w.slice(1).every((q) => /^\s*(\.[a-z]|(select|with|explain|pragma|values)\b)/i.test(q)) });
reuse("redis-cli", "askpass sni insecure tls s");

// ── 有自己小语言的 ──

/** sed 脚本：s、p、d、q、=、n，前面可以有行号、$、简单正则。别的命令字母一律不认 */
export function calmSed(script: string): boolean {
	if (script.length > 2_000) return false;
	const ADDRESS = String.raw`(?:\d+(?:~\d+)?|\$|\/(?:\\[^\n]|[^/\\\n[]){1,200}\/)`;
	const step = new RegExp(String.raw`^[\s;]*(?:${ADDRESS}(?:\s*,\s*(?:\+\d+|${ADDRESS}))?)?\s*!?\s*(?:([pdq=n])(?=\s*(?:[;\n]|$))|s([^\w\s\\]))`);
	let rest = script;
	while (rest.trim().replace(/^;+$/, "")) {
		spend(rest.length);
		const m = step.exec(rest);
		if (!m) return false;
		rest = rest.slice(m[0].length);
		if (m[1]) continue;
		// 方括号里的分隔符各家读法不一样：判不准就不算
		for (let part = 0; part < 2; part++) {
			let i = 0;
			while (i < rest.length && rest[i] !== m[2]) {
				if (rest[i] === "\n") return false;
				if (part === 0 && rest[i] === "[") {
					const close = rest.indexOf("]", rest[i + 1] === "]" || rest.startsWith("^]", i + 1) ? i + 3 : i + 1);
					if (close < 0 || rest.slice(i, close).includes(m[2]!) || rest.slice(i, close).includes("\n")) return false;
					i = close + 1;
				} else i += rest[i] === "\\" ? 2 : 1;
			}
			if (i >= rest.length) return false;
			rest = rest.slice(i + 1);
		}
		const flags = /^[gipI\d]*(?=\s*(?:[;\n]|$))/.exec(rest);
		if (!flags) return false;
		rest = rest.slice(flags[0].length);
	}
	return true;
}
function sed(args: readonly string[], dir: string): boolean {
	const scripts: string[] = [];
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (/^(-[nErsz]+|--(quiet|silent|regexp-extended|separate|null-data))$/.test(a)) continue;
		if (/^(-[nErsz]*i|--in-place|-i\.\w+|--in-place=\.\w+)$/.test(a)) continue;
		if (/^(-[nErsz]*e|--expression)$/.test(a)) scripts.push(args[++i] ?? "");
		else if (a.startsWith("--expression=")) scripts.push(a.slice(13));
		else if (a.startsWith("-")) return false;
		else files.push(a);
	}
	if (scripts.length === 0) scripts.push(files.shift() ?? "");
	return scripts.every((s) => s.trim() !== "" && calmSed(s)) && all(files, dir) && !files.some((f) => SECRET_FILE.test(f));
}

const AWK_CALLS = set("length substr split tolower toupper sprintf int gsub sub index match if while for in print printf return exit next sqrt log exp getenv rand srand");
/** awk 程序：没有管道、重定向、system、getline，调的都是认得的内建函数 */
export const calmAwk = (code: string): boolean =>
	code.length < 2_000 && !/[>@`]|\bsystem\b|\bgetline\b|\bclose\b|\bfunction\b|\bfunc\b/.test(code) && !/\|/.test(code.replaceAll("||", "")) && [...code.matchAll(/([A-Za-z_]\w*)\s*\(/g)].every((m) => AWK_CALLS.has(m[1]!));
function awk(args: readonly string[], dir: string): boolean {
	let code: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (code === undefined && a === "-F") { i++; continue; }
		if (code === undefined && /^-F./.test(a)) continue;
		if (code === undefined && a === "-v") { if (!/^\w+=[\w.:, -]*$/.test(args[++i] ?? "")) return false; continue; }
		if (code === undefined && !a.startsWith("-")) { code = a; continue; }
		if (code === undefined || a.startsWith("-") || a.includes("=") || !tame(a, dir)) return false;
	}
	return code !== undefined && calmAwk(code);
}

// ── curl ──

reuse("curl", "remote-name O remote-name-all remote-header-name J create-dirs output-dir T cacert cookie b user u oauth2-bearer insecure k dump-header D cookie-jar c trace trace-ascii stderr libcurl continue-at C next E", { text: "header H user-agent A write-out w data d data-raw data-urlencode F form X request referer e json url m retry max-time connect-timeout" });
const ACTS = /(^|[^a-z])(delete|remove|purge|send|trigger|deploy|refund|publish|destroy|unsubscribe|revoke|reset|hooks?|webhooks?|drop|flush|build|exec|run|token|credentials?|metadata|meta-data|user-data)([^a-z]|$)/i;
function curl(args: readonly string[], dir: string): boolean {
	const out = args.flatMap((a, i) => (/^(-[a-zA-Z]*o|--output)$/.test(a) ? [args[i + 1] ?? ""] : /^--output=/.test(a) ? [a.slice(9)] : /^-o./.test(a) ? [a.slice(2)] : []));
	if (!out.every((o) => o === "/dev/null")) return false;
	if (args.some((a, i) => /^(-[a-zA-Z]*[HwdFe]|--(header|write-out|data\S*|form|url))$/.test(args[i - 1] ?? "") && /^@|=@|%output|%\{(stderr|json)/.test(a) || /^-[HwdF]@|^--[\w-]+=@/.test(a))) return false;
	if (args.some((a, i) => /^(-H|--header)$/.test(args[i - 1] ?? "") && !/^(accept|accept-language|content-type|user-agent|cache-control|x-request-id):/i.test(a))) return false;
	const urls = args.filter((a) => /^https?:\/\//i.test(a));
	if (urls.length === 0 || !urls.every((u) => /^[\w:/.?=&%,+~[\]@-]+$/.test(u) && !/\/\/[^/]*@/.test(u) && (LOCAL_URL.test(u) || !ACTS.test(u.replace(/^https?:\/\/[^/]*/i, "")) && !/^https?:\/\/(\d|metadata|\[)/i.test(u)))) return false;
	return fits("curl", args.filter((a) => !urls.includes(a)), dir);
}

/** wget 不写 -O - 就会落地成文件 */
reuse("wget", "output-document O directory-prefix P output-file o append-output a user password U continue c mirror m recursive r p page-requisites k convert-links K x N timestamping content-disposition no-check-certificate nc no-clobber", { text: "header user-agent" });
function wget(args: readonly string[], dir: string): boolean {
	const urls = args.filter((a) => /^https?:\/\//i.test(a));
	const shown = args.some((a, i) => /^(-q?O-|--spider|--output-document=-)$/.test(a) || /^(-|\/dev\/null)$/.test(a) && /^(-q?O|--output-document)$/.test(args[i - 1] ?? ""));
	return shown && urls.length > 0 && curl([...urls], dir) && fits("wget", args.filter((a) => !urls.includes(a) && !/^(-q?O-?|-|\/dev\/null|--output-document(=-)?)$/.test(a)), dir);
}

// ── aws ──

const AWS_FREE = /^--(query|filters?|key|[\w-]*expression|expression-attribute-(names|values)|filter-pattern|output|dimensions|time-period)$/;
/** 发凭据的、带密钥的，只读也要看一眼 */
const MINTS = /token|password|credential|secret|login|access-key|authorization|auth(?!or)|private/i;
function aws(args: readonly string[], dir: string): boolean {
	const pos = args.filter((a) => !a.startsWith("-"));
	// get-object 这类把结果写成文件的，等于下载
	if (!awsListed(args) || args.some((a) => /^--(dry-run|debug)/.test(a)) || /^get-object/.test(pos[1] ?? "")) return false;
	return !args.some((a) => /^(file|fileb):/.test(a) || /=fileb?:/.test(a)) && !MINTS.test(pos.slice(0, 2).join(" ")) && args.every((a, i) =>
		AWS_FREE.test(args[i - 1] ?? "") || (a.startsWith("-") ? (!a.includes("=") || AWS_FREE.test(a.split("=")[0]!) || tame(a.slice(a.indexOf("=") + 1), dir))
			: tame(a, dir) || pos[0] === "logs" && /^(tail|--log-[\w-]+)$/.test(args[i - 1] ?? "") && /^\/[\w./-]+$/.test(a) || pos[0] === "s3" && /^s3:\/\/[\w./-]+$/.test(a) || /^arn:[\w:/.*-]+$/.test(a)));
}

// ── 汇总 ──

/** 参数是给它印、给它比的，不逐个词查；重定向到哪里另查 */
export const SAID = set("echo printf : test [ [[ exit return");
const RUNNER = /^(npx|bunx)$/;
const RUNS = /^(bundle|poetry|pipenv|uv|pdm|rye)$/;
const RUNNER_OWN = /^(-y|--yes|--no-install|--no|-q|--quiet|--frozen|--locked|--no-sync|--dev|--no-dev|--all-extras|--all-groups)$/;
const LOOKS = set("cat head tail wc grep egrep fgrep ls stat file basename dirname md5sum sha1sum sha256sum shasum echo du cut nl");
/** 只读的查找；它给的名单出自工作区 */
const LISTS = /^(find|git|grep|rg|ls|fd)$/;
export const lists = (words: readonly string[], dir: string): boolean => LISTS.test(words[0] ?? "") && vouched(words[0]!, words.slice(1), dir);

/** 位置参数以外、程序自己的规矩 */
function find(args: readonly string[], dir: string): boolean {
	let started = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (!started && !/^[-(!]/.test(a)) { if (!tame(a, dir)) return false; continue; }
		started = true;
		if (/^(-(not|o|a|and|or|print|print0|prune|empty|L|H|depth|xdev)|!|\(|\))$/.test(a)) continue;
		if (/^-i?(name|path|regex|wholename)$/.test(a)) { i++; continue; }
		if (/^-(type|maxdepth|mindepth|size|mtime|mmin|perm)$/.test(a) && /^[+-]?[\w,]+$/.test(args[i + 1] ?? "")) { i++; continue; }
		if (a === "-newer" && tame(args[i + 1] ?? "/", dir)) { i++; continue; }
		if (a !== "-exec") return false;
		const end = args.findIndex((x, k) => k > i && /^(;|\+)$/.test(x));
		// 结尾的 \; 切段时会被当成分号
		const inner = args.slice(i + 1, end < 0 ? undefined : end);
		if (!LOOKS.has(inner[0] ?? "") || !vouched(inner[0]!, inner.slice(1).filter((x) => x !== "{}"), dir)) return false;
		i = end < 0 ? args.length : end;
	}
	return true;
}

/** 写了路径的程序：只认这几处，里面不许有 .. */
const PLACED = /^((\.\/)?node_modules\/\.bin\/[\w-]+|(\.\/)?\.?venv\/bin\/[\w.-]+|(\.\/)?(gradlew|mvnw)|(\.\/)?vendor\/bin\/[\w-]+|(\.\/)?bin\/(rails|rake|rspec|rubocop)|\/(usr\/(local\/)?)?bin\/[\w.+-]+)$/;
export const placed = (word: string): boolean => !word.includes("/") || PLACED.test(word);

const SAME: Readonly<Record<string, string>> = { gradlew: "gradle", mvnw: "mvn", pip3: "pip", tofu: "terraform", terragrunt: "terraform", oc: "kubectl", podman: "docker", nerdctl: "docker", "clang++": "clang", mariadb: "mysql" };

/** 这条命令的每一个词都认得。做的事该不该放行，另由 accounted.ts 说 */
export function vouched(name: string, args: readonly string[], dir = ""): boolean {
	spend(args.length * 8 + 20);
	const prog = SAME[name] ?? name;
	if (SAID.has(prog)) return true;
	if (args.length === 1 && /^(--version|--help|version|-v|-V)$/.test(args[0]!)) return SPECS.has(prog) || RUNS.test(prog) || /^(python[\d.]*|git|npx|awk|sed|find|bash|aws)$/.test(prog);
	if (prog === "sed") return sed(args, dir);
	if (prog === "awk") return awk(args, dir);
	if (prog === "find") return find(args, dir);
	if (prog === "curl") return curl(args, dir);
	if (prog === "wget") return wget(args, dir);
	if (prog === "aws") return aws(args, dir);
	if (RUNNER.test(prog) || RUNS.test(prog)) {
		let at = 0;
		while (RUNNER_OWN.test(args[at] ?? "")) at++;
		if (RUNNER.test(prog) || args[at] === (prog === "bundle" ? "exec" : "run")) {
			if (!RUNNER.test(prog)) { at++; while (RUNNER_OWN.test(args[at] ?? "")) at++; }
			// 名字得逐字在单子里：带 scope、版本、网址的包，装下来的不一定是那个程序
			return at < args.length && vouched(args[at]!, args.slice(at + 1), dir);
		}
	}
	if (/^(npm|pnpm|yarn|bun)$/.test(prog)) return node(prog, args, dir);
	if (prog === "git") {
		const at = args.findIndex((a, i) => !a.startsWith("-") && !/^-[cC]$/.test(args[i - 1] ?? ""));
		if (at < 0 || !fits("git", args.slice(0, at), dir)) return false;
		const own = args.slice(0, at);
		const from = own.reduce((d, a, i) => (own[i - 1] === "-C" ? `${d}/${a}` : d), dir);
		const sub = args[at]!;
		const tail = args.slice(at + 1);
		if (sub === "checkout" && tail.includes("--")) return false;
		if (sub === "clean") return tail.some((a) => /^-[fdxX]*n[fdxX]*$|^--dry-run$/.test(a)) && fits("git clean", tail.filter((a) => a !== "--dry-run"), from);
		if (sub === "restore" && !tail.some((a) => /^(--staged|-S)$/.test(a))) return false;
		return fits(`git ${sub}`, tail.filter((a, i) => !(sub === "push" && /^--dry-run$/.test(a) && i >= 0)), from);
	}
	if (prog === "docker") {
		const at = args.findIndex((a) => !a.startsWith("-"));
		return at >= 0 && fits("docker", args.slice(0, at), dir) && fits(`docker ${args[at]}`, args.slice(at + 1), dir) && !args.some((a, i) => a === "create" && args[i - 1] === "network" && args.length > i + 2);
	}
	if (prog === "gh") return args[0] === "api" ? fits("gh api", args.slice(1), dir) : fits("gh", args, dir) && !/^(browse|status)$/.test(args[0] ?? "") && !args.some((a) => /^(clone|download)$/.test(a));
	if (prog === "kubectl") {
		// -o 后面跟文件的几种写法不认
		if (!args.every((a, i) => (/^(-o|--output)$/.test(args[i - 1] ?? "") ? OUTPUT.test(a) : /^-o./.test(a) ? OUTPUT.test(a.slice(2).replace(/^=/, "")) : a.startsWith("--output=") ? OUTPUT.test(a.slice(9)) : true))) return false;
		return fits(prog, args, dir);
	}
	if (/^python[\d.]*$/.test(prog)) return python(args, dir);
	if (prog === "node" || prog === "deno") {
		if (/^(-e|-p|--eval|--print)$/.test(args[0] ?? "")) return args.length === 2;
		// 只有 tsx 这一个加载器按名字认
		const rest = args.filter((a, i) => !(a === "tsx" && /^--(import|require)$/.test(args[i - 1] ?? "")) && !(/^--(import|require)$/.test(a) && args[i + 1] === "tsx"));
		const files = rest.filter((a) => !a.startsWith("-"));
		return fits(prog, rest, dir) && (/^(-c|--check)$/.test(rest[0] ?? "") || files.length === 0 && rest.some((a) => /^--test(-only)?$/.test(a)) || prog === "deno" && files[0] === "test" || rest.some((a) => /^--test(-only)?$/.test(a)) && files.every((f) => TESTS.test(f) || !FILE.test(f)) || testFiles(files, dir));
	}
	if (prog === "source" || prog === ".") return args.length === 1 && /^(\.\/)?(\.?venv|\.?env)\/bin\/activate$/.test(args[0]!);
	if (/^(sh|bash|zsh|dash)$/.test(prog)) return args.length === 2 && (/^-[eux]*c$/.test(args[0]!) || args[0] === "-n" && tame(args[1]!, dir));
	if (prog === "eval") return true;
	if (prog === "tar") {
		// 老写法 tar xzf a.tgz 等于 tar -xzf a.tgz；从管道里解包，解的是什么看不到
		const own = /^[a-z]+$/i.test(args[0] ?? "") && !args[0]!.startsWith("-") ? [`-${args[0]}`, ...args.slice(1)] : args;
		return fits(prog, own, dir) && own.some((a) => /^-[a-zA-Z]*f|^--file/.test(a)) && !own.some((a, i) => a === "-" && /^-[a-zA-Z]*f$/.test(own[i - 1] ?? "") && /x/.test(own[i - 1]!)) && !own.some((a, i) => /^-[a-zA-Z]*f$/.test(own[i - 1] ?? "") && a.includes(":"));
	}
	// 只看这几家自己的演练开关；别家的 --dry-run 不在单子上
	return fits(prog, args, dir);
}

function node(prog: string, args: readonly string[], dir: string): boolean {
	const at = args.findIndex((a, i) => !a.startsWith("-") && !/^(-w|--workspace|--filter|-F|--prefix|--cwd|--dir|-C)$/.test(args[i - 1] ?? ""));
	if (at < 0) return prog !== "npm" && fits(prog, args, dir);
	const sub = args[at]!;
	const own = args.slice(0, at);
	const rest = args.slice(at + 1);
	if (!fits(prog, own, dir)) return false;
	if (/^(exec|dlx|x)$/.test(sub)) {
		const inner = rest[0] === "--" ? rest.slice(1) : rest;
		return /^[\w-]+$/.test(inner[0] ?? "") && vouched(inner[0]!, inner.slice(1).filter((a, i) => !(i === 0 && a === "--")), dir);
	}
	if (prog === "yarn" && sub === "workspaces") return rest.length === 1 && /^(list|info)$/.test(rest[0]!);
	if (NPM_ADDS.test(sub)) {
		const flags = rest.filter((a) => a.startsWith("-"));
		return !/^(link|create)$/.test(sub) && !(sub === "init" && rest.some((a) => !a.startsWith("-"))) && fits(prog, rest, dir) && !flags.includes("--") && rest.every((a, i) => a.startsWith("-") || isPackage(a, dir) || /^(-w|--workspace|--filter|-F|--prefix|--cwd|--dir|-C|--pack-destination)$/.test(rest[i - 1] ?? "") || sub === "audit" && a === "fix");
	}
	// 跑脚本：名字的每一段认得，名字后面的开关按脚本的单子查
	const named = /^(run|run-script)$/.test(sub) ? rest.findIndex((a, i) => !a.startsWith("-") && !/^(-w|--workspace|--filter|-F|--prefix|-C)$/.test(rest[i - 1] ?? "")) : -1;
	if (/^(run|run-script)$/.test(sub) && named < 0) return false;
	const name = named < 0 ? sub : rest[named]!;
	if (!plainTarget(name) && SPECS.has(name) && prog !== "npm" && named < 0) return vouched(name, rest, dir);
	if (!plainTarget(name)) return false;
	const tail = named < 0 ? rest : rest.slice(named + 1);
	const dash = tail.indexOf("--");
	if (dash < 0 && prog !== "npm") return fits(prog, rest.slice(0, Math.max(named, 0)), dir) && (fits("script", tail, dir) || fits(prog, tail, dir));
	const mine = [...(named < 0 ? [] : rest.slice(0, named)), ...(dash < 0 ? tail : tail.slice(0, dash))];
	return fits(prog, mine, dir) && fits("script", dash < 0 ? [] : tail.slice(dash + 1), dir);
}

know("manage", "verbosity keepdb parallel failfast check noinput settings", "", "", { home: true });
know("coverage", "omit include show-missing source branch", "mbai", "d", { home: true });
function python(args: readonly string[], dir: string): boolean {
	let at = 0;
	while (/^-[uBsS]$/.test(args[at] ?? "")) at++;
	const [flag, sub = "", ...rest] = args.slice(at);
	if (flag === "-c") return rest.length === 0;
	if (flag === "-m") {
		if (/^(http\.server)$/.test(sub)) return rest.every((a) => /^\d+$/.test(a));
		if (sub === "venv") return rest.length === 1 && writes(rest, dir) && !rest[0]!.startsWith("-");
		if (/^(unittest|doctest|json\.tool|compileall|build)$/.test(sub)) return rest.every((a) => /^(-v|-q|-f|-b|discover|--sdist|--wheel)$/.test(a) || !a.startsWith("-") && tame(a, dir));
		if (sub === "coverage") return rest[0] === "run" ? rest[1] === "-m" && /^(pytest|unittest)$/.test(rest[2] ?? "") && python(["-m", ...rest.slice(2)], dir) : /^(report|html|xml|json|erase|combine)$/.test(rest[0] ?? "") && fits("coverage", rest.slice(1), dir);
		return /^(pip|pytest|mypy|ruff|black|flake8|isort|pylint|tox)$/.test(sub) && vouched(sub, rest, dir);
	}
	if (/^(\.\/)?([\w-]+\/)*manage\.py$/.test(flag ?? "")) {
		if (sub === "runserver") return rest.length === 0 || rest.length === 1 && /^((localhost|127\.0\.0\.1|0\.0\.0\.0):)?\d+$/.test(rest[0]!);
		return /^(test|check|makemigrations|showmigrations)$/.test(sub) && fits("manage", rest, dir);
	}
	return testFiles([flag ?? ""], dir) && args.slice(at + 1).every((a) => /^-[vq]$/.test(a));
}
