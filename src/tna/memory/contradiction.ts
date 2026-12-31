/**
 * 没有主题键的两条记忆是否矛盾（M-8），只用规则、不调模型：说的是同一件事，取值却不同。
 * 认得的工具、说法和单位都是下面几张有限的表；表里没有的换个说法就看不出来，那部分交给模型（§5.3.2）。
 * 误报也是打断，所以只报确定的：有一边多说了东西（支付接口、文档改动），就可能是两件事或一条细化，不报。
 */
import { tokenize } from "./compiler.ts";
import { replacement, type Value } from "./replacement.ts";

export type Contradiction = "negation" | "number" | "opposite" | "choice" | "version" | "place";
export const CONTRADICTION_TEXT: Record<Contradiction, string> = {
	negation: "一条肯定、一条否定", number: "数值不同", opposite: "说法相反", choice: "同一件事用了不同的东西", version: "版本不同", place: "位置或命令不同",
};
export interface Clash {
	kind: Contradiction;
	/** 后说的那句整句就是在说换掉它（replacement.ts），先说的那条也只说了这一件事 */
	replaces: boolean;
}

const NEGATION = /不得|不要|不能|不用|不必|不再|不允许|禁止|严禁|无需|切勿|勿|别|不|\b(?:never|no|not|don'?t|do not|must not|should not|cannot|can'?t|without|avoid|disable[ds]?|forbid(?:den)?)\b/giu;
/** 找相近条目用的主题词：索引表里存的就是它 */
export const topic = (text: string): Set<string> => tokenize(text.replace(NEGATION, " ").replace(/\d+(?:\.\d+)?/g, " "));
export const MIN_SHARED = 3;

// ───────────── 认得的东西 ─────────────

interface Family {
	/** 一个范围里通常只有一种：不必别的词也对得上 */
	exclusive?: true;
	values: Record<string, RegExp>;
}
/** 英文名字的两边不能还连着别的字：pnpm-lock.yaml、bun.lockb 说的不是这个工具 */
const word = (names: string): RegExp => new RegExp(`(?<![\\w@/.-])(?:${names})(?![\\w/-]|\\.\\w)`, "giu");
const named = (list: Record<string, string>): Record<string, RegExp> => Object.fromEntries(Object.entries(list).map(([k, v]) => [k, word(v)]));
const FAMILIES: readonly Family[] = [
	{ exclusive: true, values: named({ npm: "npm", pnpm: "pnpm", yarn: "yarn", bun: "bun" }) },
	{ exclusive: true, values: named({ jest: "jest", vitest: "vitest", mocha: "mocha", jasmine: "jasmine", ava: "ava", "node:test": "node:test" }) },
	{ exclusive: true, values: named({ playwright: "playwright", cypress: "cypress", selenium: "selenium", puppeteer: "puppeteer" }) },
	{ exclusive: true, values: named({ webpack: "webpack", vite: "vite", rollup: "rollup", parcel: "parcel", turbopack: "turbopack", rspack: "rspack" }) },
	{ exclusive: true, values: named({ prettier: "prettier", biome: "biome", dprint: "dprint" }) },
	{ exclusive: true, values: named({ eslint: "eslint", oxlint: "oxlint", tslint: "tslint" }) },
	{ exclusive: true, values: named({ pip: "pip", poetry: "poetry", uv: "uv", pipenv: "pipenv", conda: "conda" }) },
	{ exclusive: true, values: named({ maven: "maven|mvn", gradle: "gradle" }) },
	{ exclusive: true, values: named({ moment: "moment(?:\\.js)?", dayjs: "day\\.?js", "date-fns": "date-fns", luxon: "luxon" }) },
	{ exclusive: true, values: named({ redux: "redux", zustand: "zustand", mobx: "mobx", jotai: "jotai", pinia: "pinia", vuex: "vuex" }) },
	{ exclusive: true, values: named({ tailwind: "tailwind(?:css)?", "styled-components": "styled-components", "css-modules": "css modules", sass: "sass|scss", less: "less(?= )", emotion: "emotion" }) },
	{ exclusive: true, values: { tab: /\btabs?\b(?![-\w])|制表符/giu, space: /(?:\d|[一二两三四八])?\s*(?:个)?(?:空格|\bspaces?\b)/giu } },
	{ exclusive: true, values: { single: /单引号|\bsingle quotes?\b/giu, double: /双引号|\bdouble quotes?\b/giu } },
	{ values: named({ axios: "axios", fetch: "fetch", got: "got(?= )", ky: "ky" }) },
	{ values: named({ mysql: "mysql|mariadb", postgres: "postgres(?:ql)?|pg", sqlite: "sqlite", mongodb: "mongo(?:db)?", oracle: "oracle" }) },
	{ values: named({ kafka: "kafka", rabbitmq: "rabbitmq", rocketmq: "rocketmq", nats: "nats", sqs: "sqs" }) },
	{ values: named({ rest: "rest(?:ful)?", graphql: "graphql", grpc: "grpc", trpc: "trpc" }) },
	{ values: named({ squash: "squash", rebase: "rebase", merge: "merge commit" }) },
	{ values: { main: word("main|master"), develop: /(?<![\w@/.-])(?:develop|dev(?= 分支| branch))(?![\w/-]|\.\w)/giu, release: /(?<![\w@/.-])release(?= 分支| branch)/giu } },
	{ values: { camel: /驼峰|\bcamel ?case\b/giu, snake: /下划线|蛇形|\bsnake[_ ]?case\b/giu, kebab: /短横线|中划线|\bkebab-?case\b/giu, pascal: /\bpascal ?case\b/giu } },
	{ values: { zh: /中文|\bchinese\b/giu, en: /英文|英语|\benglish\b/giu } },
	{ values: { utc: /\butc\b/giu, local: /北京时间|东八区|本地时间|当地时间|\blocal time\b/giu } },
	{ values: { esm: /\b(?:esm|es modules?)\b|ES ?模块/giu, cjs: /\b(?:commonjs|cjs)\b/giu } },
	{ values: { soft: /软删除?|逻辑删除|\bsoft[- ]delet\w*/giu, hard: /硬删除?|物理删除|\bhard[- ]delet\w*/giu } },
	{ values: { auto: /自动|\bautomatic(?:ally)?\b/giu, manual: /手动|人工|手工|\bmanual(?:ly)?\b/giu } },
	{ values: { asc: /升序|正序|\basc(?:ending)?\b/giu, desc: /降序|倒序|\bdesc(?:ending)?\b/giu } },
	{ values: { sync: /同步(?!到|给)|\bsync(?:hronous(?:ly)?)?\b/giu, async: /异步|\basync(?:hronous(?:ly)?)?\b/giu } },
	{ values: { before: /之前|以前|前(?=[要必跑先不，]|$)|\bbefore\b/giu, after: /之后|以后|\bafter\b/giu } },
	{ values: { uuid: word("uuid(?:v?\\d)?"), serial: /自增|\bauto[- ]?increment\b/giu, snowflake: /雪花|\bsnowflake\b/giu, ulid: word("ulid") } },
	{ values: { cents: /整数分|\binteger cents\b/giu, float: /浮点数?|\bfloats?\b/giu, decimal: word("decimal") } },
	{ values: { semver: /语义化版本|\bsem(?:antic )?ver(?:sion(?:ing)?)?\b/giu, calver: /日期版本|按日期|跟日期|\bcalver\b/giu } },
];
/** 这几组是说法相反，不是换了东西 */
const OPPOSITE = new Set(["auto", "asc", "sync", "before"]);
/** 「提交前」说的是什么时候，不是选了哪样东西：后面跟着「不再」，否定的不是它 */
const WHEN = FAMILIES.findIndex((f) => "before" in f.values);

/** 中英文说同一样东西的词，归到一个名字下；空名字 = 只起连接作用，不算主题 */
const GLOSSARY: readonly [string, RegExp][] = [
	["install", /安装依赖|装依赖|装包|依赖安装|包管理器?|依赖管理|管依赖|\bpackage manager\b|\binstall(?:ing|s)? (?:dependencies|packages|deps)\b/giu],
	["dependency", /依赖|\bdependenc(?:y|ies)\b/giu],
	["e2e", /端到端测试?|\be2e(?: tests?)?\b|\bend-to-end(?: tests?)?\b/giu],
	["unit", /单元测试|单测|\bunit tests?\b/giu],
	["coverage", /(?:测试|代码)?覆盖率|\b(?:code |test )?coverage\b/giu],
	["typecheck", /类型检查|检查类型|\btype-?\s?check(?:s|ing)?\b/giu],
	["test", /测试框架|测试|\btest(?:s|ing)?\b/giu],
	["timeout", /超时时间|超时|\btime-?outs?\b/giu],
	["review", /评审|审批|审阅|批准|同意|\breviews?\b|\bapprovals?\b|\bapproved?\b/giu],
	["pr", /合并请求|\bpull requests?\b|\bprs?\b|\bmrs?\b/giu],
	["commit", /提交信息|提交说明|提交代码|提交|\bcommit messages?\b|\bcommit(?:s|ted|ting)?\b/giu],
	["merge", /合并|\bmerg(?:e|es|ed|ing)\b/giu],
	["release", /发布|发版|上线|部署|\breleas(?:e|es|ed|ing)\b|\bdeploy(?:s|ed|ing|ment)?\b/giu],
	["branch", /分支|\bbranch(?:es)?\b/giu],
	["log", /日志|\blog(?:s|ging|ged)?\b/giu],
	["cache", /缓存|\bcach(?:e|es|ed|ing)\b/giu],
	["ttl", /过期时间|过期|有效期|\bttl\b|\bexpir(?:e|es|ed|y|ation)\b/giu],
	["port", /端口|\bports?\b/giu],
	["dev", /本地开发|开发环境|开发|\bdev(?:elopment)?\b/giu],
	["server", /服务端?|\bservers?\b/giu],
	["write", /写(?=接口|请求|操作|库|权限)/gu],
	["api", /接口|\bapis?\b|\bendpoints?\b|请求|\brequests?\b/giu],
	["retry", /重试|\bretr(?:y|ies|ied|ying)\b/giu],
	["fail", /失败|出错|报错|\bfail(?:s|ed|ures?)?\b/giu],
	["error", /错误|\berrors?\b/giu],
	["upload", /上传|\bupload(?:s|ed|ing)?\b/giu],
	["file", /文件|\bfiles?\b/giu],
	["generated", /生成的|自动生成|\bgenerated\b/giu],
	["database", /数据库|主库|\bdatabases?\b|\bdb\b/giu],
	["migration", /迁移脚本|数据库迁移|\bmigrations?\b/giu],
	["delete", /删除|删掉|删|\bdelet(?:e|es|ed|ing)\b|\bremov(?:e|es|ed|ing)\b/giu],
	["user", /用户|\busers?\b/giu],
	["password", /密码|\bpasswords?\b/giu],
	["login", /登录|\b(?:log-?in|sign-?in)\b/giu],
	["comment", /注释|\bcomments?\b/giu],
	["date", /日期|时间|\bdates?\b|\btimestamps?\b/giu],
	["style", /样式|\bstyl(?:es?|ing)\b|\bcss\b/giu],
	["format", /代码格式化|格式化|\bformat(?:s|ted|ting|ter)?\b/giu],
	["feature", /新功能|功能|\bfeatures?\b/giu],
	["new", /(?<![更刷最重革创])新(?!增|建)|\bnew\b/gu],
	["field", /字段|\bfields?\b/giu],
	["indent", /缩进|\bindent(?:s|ed|ation)?\b/giu],
	["string", /字符串|\bstrings?\b/giu],
	["page", /每页|分页|\bpage size\b/giu],
	["build", /构建工具|打包工具|构建|打包|\bbuild(?:s|ing)?\b|\bbundl(?:e|er|ing)\b/giu],
	["function", /函数|\bfunctions?\b/giu],
	["line", /代码行|\blines?\b/giu],
	["ci", /流水线|\bci\b/giu],
	["", /(?<![\p{Script=Han}])(?:我们|项目里?|代码里?|仓库里?)|一律|统一|全部|所有|都|默认|直接|每个|每次|每|现在|已经|已|从今以后|今后|从现在起|以后|废弃|弃用|淘汰|改成|改用|改为|改|换成|换用|换|迁移到|迁移|迁到|切换到|切到|使用|采用|应该|应当|应|必须|务必|需要|需|一定|支持|要求|设置为|设置|设定为|设为|设成|设|跑在|放在|放到|放进|写在|写到|写进|存到|存在|记在|运行|执行|跑|走|放|写|存储|存(?=为|成)|监听|听|保留|保存|限制|大小|版本|目录|文件夹|工具|框架|方式|完整|一下|时|为|是|用|在|从|到|按|要|请|的|了|里|中|内|上|把|给|对|和|与|由|就|才|也|先|只|再|会|去|来|做|个|拉|向|往|以|该|将|被|着|得|地|之|个字符|\b(?:the|an?|our|we|all|every|each|any|must|should|shall|needs?|always|only|be|is|are|was|were|been|being|to|for|of|in|on|at|by|with|via|from|as|and|it|its|this|that|us(?:e|es|ed|ing)|run(?:s|ning)?|writ(?:e|es|ten|ing)|sto(?:re|red|res|ring)|put|keep|kept|set|goes|go|live|lives|require(?:s|d)?|listens?|now|on|default|switch(?:ed)?|moved?|migrated?|deprecated|will|there|when|directly|supported|version|has|have|changed)\b/giu],
];
/** 限定在哪一块：两边各说各的地方就不矛盾 */
const SCOPES: readonly [string, RegExp][] = [
	["frontend", /前端|\bfront-?end\b|\bweb app\b/iu], ["backend", /后端|服务端|\bback-?end\b/iu], ["mobile", /移动端|手机端|\bmobile\b/iu], ["desktop", /桌面端|\bdesktop\b/iu],
	["cli", /命令行|\bcli\b/iu], ["ci", /流水线|\bci\b/iu], ["prod", /生产环境|线上|\bprod(?:uction)?\b/iu], ["staging", /预发|测试环境|\bstaging\b/iu], ["local", /本地|\blocal(?:ly)?\b/iu],
	["ios", /\bios\b/iu], ["android", /安卓|\bandroid\b/iu],
];
const PLACE = /([\p{Script=Han}]{1,6}|[\w./-]+)\s*(?:目录|仓库|模块|子项目|包里|\bpackage\b(?! manager)|\brepo\b|\bmodule\b)/giu;
/** 例外与临时的说法 */
const EXCEPTION = /只有|只适用|只在|仅|除了|除外|以外|例外|临时|暂时|暂且|先不|还在用|老的|旧的|\b(?:only|except|unless|temporar(?:y|ily)|for now|legacy|still)\b/iu;

const ERA = /从今以后|从今往后|今后|从现在起|从现在开始|即日起|\bfrom now on\b|\bgoing forward\b/iu;
/** 不许换成它：「不要改用 pnpm」 */
const KEEP = /(?:不要|不用|不必|不许|不准|不得|不能|不可以?|不允许|不|别|勿|禁止|严禁|无需|没有?|未)\s*(?:再|直接|擅自|随意|私自)?\s*(?:改|换|切|迁|调|升|降|废|弃|停用|取代|代替|替换)|\b(?:never|not|don'?t|cannot|can'?t|no need to|avoid|without)\s+(?:be\s+)?(?:switch|mov|migrat|chang|replac|deprecat)/iu;
/** 一句里并列说了几样 */
const LISTED = /和|与|以及|、|或|\b(?:and|or)\b|[&+]/iu;

// ───────────── 数量 ─────────────

const TIME: Record<string, number> = { 毫秒: 1, ms: 1, 秒: 1e3, 秒钟: 1e3, s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3, 分钟: 6e4, 分: 6e4, min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4, 小时: 36e5, 个小时: 36e5, h: 36e5, hour: 36e5, hours: 36e5, 天: 864e5, 日: 864e5, d: 864e5, day: 864e5, days: 864e5, 周: 6048e5, 个星期: 6048e5, week: 6048e5, weeks: 6048e5, 个月: 2592e6, month: 2592e6, months: 2592e6, 年: 31536e6, year: 31536e6, years: 31536e6 };
const SIZE: Record<string, number> = { b: 1, kb: 1024, k: 1024, mb: 1024 ** 2, m: 1024 ** 2, gb: 1024 ** 3, g: 1024 ** 3 };
const COUNT: Record<string, string> = { 次: "times", times: "times", time: "times", 条: "items", items: "items", rows: "items", 行: "lines", lines: "lines", line: "lines", 列: "columns", characters: "chars", chars: "chars", 位: "chars", 字: "chars", 个字符: "chars", 字符: "chars", 人: "people", 个人: "people", people: "people", approvals: "people", approval: "people", reviewers: "people", px: "px", 像素: "px", "%": "%", percent: "%", 份: "copies", 个: "pieces", 页: "pages", 版: "versions", 个版本: "versions", 元: "yuan" };
const units = [...Object.keys(TIME), ...Object.keys(SIZE), ...Object.keys(COUNT)].sort((a, b) => b.length - a.length).map((u) => (/^[a-z]/.test(u) ? `${u}(?![a-z])` : u)).join("|");
const HAN_DIGIT: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 半: 0.5 };
const QUANTITY = new RegExp(/(?<![\w.]|[第周]\s*)(\d+(?:\.\d+)?|[一二两三四五六七八九十半])\s*/.source + `(${units})`, "giu");
const TECH = "node(?:\\.?js)?|python|go(?:lang)?|java|jdk|typescript|react|vue|angular|php|ruby|rust|postgres(?:ql)?|mysql|redis|kotlin|swift|\\.net|next(?:\\.?js)?|django|spring boot";
const VERSION = new RegExp(`(?<![\\w-])(${TECH})` + /\s*(?:版本|version)?\s*(?:用|是|为|升到|升级到|要求|至少|最低|>=|≥|=|:|is|at least)?\s*v?(\d+(?:\.(?:\d+|x))*)/.source + `(?!\\s*(?:${units})|\\d)`, "giu");
const PORT = /(?:端口|\bport\b)\s*(?:号|用|是|为|改成|改为|is|:|=|at|to|\s)*\s*(\d{2,5})(?!\d)|(?<!\d)(\d{2,5})\s*(?:端口|\bport\b)|\blocalhost:(\d{2,5})/giu;
const MAX = /不得超过|不能超过|不要超过|不超过|不大于|不多于|超过|最多|至多|最大|最长|最高|上限|以内|之内|\b(?:up to|at most|no more than|max(?:imum)?(?: of)?|limited to|limit(?: of)?|(?:less|fewer) than|under|within|may be)\b|<=|≤/giu;
const MIN = /不得少于|不能少于|不少于|不低于|至少|最少|最低|最小|以上|起步|\b(?:at least|min(?:imum)?(?: of)?|no less than|or (?:higher|later|above|newer))\b|>=|≥/giu;

type Bound = "is" | "max" | "min";
interface Amount { dim: string; value: number | string; bound: Bound }
const versionValue = (v: string): number => v.split(".").slice(0, 2).reduce((n, p, i) => n + (Number(p) || 0) / 1000 ** i, 0);
function amountsClash(a: Amount, b: Amount): boolean {
	if (a.dim !== b.dim) return false;
	if (typeof a.value === "string" || typeof b.value === "string") return a.value !== b.value;
	// 「18」和「18.17」不算不同
	if (a.dim.startsWith("version:") && Math.floor(a.value) === Math.floor(b.value) && (Number.isInteger(a.value) || Number.isInteger(b.value))) return false;
	if (a.bound === b.bound) return a.value !== b.value;
	// 「至少 2」和「最多 5」不冲突；「至少 5」和「最多 2」、「3 秒」和「最多 2 秒」冲突
	const lowIsA = a.bound === "min" || b.bound === "max";
	return lowIsA ? a.value > b.value : b.value > a.value;
}

// ───────────── 拆一句话 ─────────────

/** do 要做；dont 不许；skip 不必做；may 可以做；about_pick 否定的是某个工具（不要用 npm），不是这件事 */
type Stance = "do" | "dont" | "skip" | "may" | "about_pick";
interface Clause {
	/** 说的是什么：归过名的词、英文词、剩下的汉字串 */
	words: string[];
	stance: Stance;
	amounts: Amount[];
	/** 家族序号 → 肯定的与否定的取值 */
	picks: Map<number, { yes: Set<string>; no: Set<string> }>;
	places: string[];
	/** 说要用的那样东西，家族表里没有的 */
	uses: Set<string>;
	listed: boolean;
}
interface Parsed { clauses: Clause[]; scopes: Set<string>; exception: boolean }

const SKIP = /不必|无需|无须|不需要|用不着|可以不|可不|\b(?:need not|needn'?t|(?:do not|don'?t) (?:need|have) to|optional(?:ly)?|not (?:required|necessary))\b/giu;
const FORBID = /不可以|不得不|不得|不要|不能|不再|不允许|不许|不准|不可|不应该?|不应当|禁止|严禁|切勿|避免|勿|别(?!的|名)|不|没有?|\b(?:never|must not|mustn'?t|should not|shouldn'?t|do not|don'?t|cannot|can'?t|no longer|not|no|without|avoid|stop|forbid(?:den|s)?|prohibited)\b/giu;
const OFF = /关闭|关掉|停用|禁用|\b(?:turned? off|disabled?|off)\b/giu;
const ON = /开启|打开|启用|\b(?:turned? on|enabled?)\b/giu;
const MAY = /可以|允许|就行|也行|\b(?:may|can|allowed(?: to)?|permitted)\b/giu;
const NOT_THIS = /(?:不得|不要|不能|不再|不许|不准|不用|不|别|禁止|严禁|避免|勿|弃用|废弃|淘汰|停用|代替|取代|替换掉?|\bnever|\bdo not|\bdon'?t|\bmust not|\bno longer|\bnot|\bavoid|\bstop|\binstead of|\brather than|\breplac(?:e|es|ing))[^，,]*$/iu;
/** 从这个换到别的 */
const LEFT = /(?:从|把|\bfrom)\s*$/iu;
const MOVED = /^\s*(?:分支)?\s*(?:迁|换|切|改|升|到|\bto\b)/iu;
/** 表里没有的名字：「监控走 Sentry」 */
const NAMED = /(?:用|走|采用|选|靠|换成|改成|\b(?:use|uses|using|with|via|through))\s*([a-z][\w.@/-]*)/giu;
const RATHER = /改用|换成|换用|改成|要用|迁移?到|\bto\b|\bwith\b|(?<!\b(?:never|not|don'?t|no longer) )\buse\b/iu;
const GONE_AFTER = /^\s*(?:已|已经|都|就|is|are|was)?\s*(?:废弃|弃用|淘汰|不再|别再|停用|禁用|deprecated|换成|迁移?到|改成|改用|is no longer|no longer|not allowed)/iu;
/** 名字后面跟着这些，说的是它的配置、它的包，不是在说用它 */
const ASIDE = /^\s*(?:的|包(?!管理)|上|源|账号|配置|config|registry|publish|scripts?|插件|plugin|版本|文件|目录|表|连接|集群)/iu;
const PRESCRIBE = /用|走|采用|选|是|为|写|跑|换|迁|基于|统一|靠|装|遵循|按|排|\b(?:use|uses|using|with|via|in|is|are|on|run|prefer|adopt|standardi[sz]e|switch(?:ed)?|moved?|migrated?|follow|by)\b/iu;
const COMMAND = /^\s+(?:install|i|add|run|test|exec|dlx|ci|build|lint|dev)\b/iu;
const PUT = /放|写|存|记|位于|\b(?:in|under|put|lives?|stored?|goes|kept?|keep)\b/iu;
const PATHLIKE = /(?<![\w:/.-])(?:\.?[\w@-]+(?:\/[\w.@-]*)+|\.env(?:\.\w+)?|[\w-]+\.(?:ya?ml|json|toml|md|env|ini|ts|js))(?![\w/])/giu;
const STANCE_CLASH = new Set(["do dont", "do skip", "dont may"]);

const HAN = /\p{Script=Han}/u;
const stem = (w: string): string => (w.length > 4 ? w.replace(/(?:ies|es|s)$/, "") : w);

function parseClause(text: string): Clause {
	let rest = ` ${text} `;
	const amounts: Amount[] = [];
	const picks: Clause["picks"] = new Map();
	const places: string[] = [];
	const take = (re: RegExp, on?: (m: RegExpMatchArray) => void): boolean => {
		let hit = false;
		rest = rest.replace(re, (...args) => {
			hit = true;
			on?.(args as unknown as RegExpMatchArray);
			return " ";
		});
		return hit;
	};

	take(/`([^`]+)`/gu, (m) => places.push(`cmd:${m[1]!.trim().replace(/^(npm|pnpm|yarn) run /, "$1 ")}`));
	if (PUT.test(rest)) take(PATHLIKE, (m) => places.push(`path:${m[0]!.replace(/^\.\/|\/$/g, "")}`));

	const whole = rest;
	for (const [i, family] of FAMILIES.entries()) {
		for (const [value, re] of Object.entries(family.values)) {
			for (const m of whole.matchAll(re)) {
				const [before, after] = [whole.slice(0, m.index), whole.slice(m.index + m[0].length)];
				const last = NOT_THIS.exec(before);
				const no = (last !== null && (!RATHER.test(last[0]) || KEEP.test(last[0]))) || (i !== WHEN && ((LEFT.test(before) && MOVED.test(after)) || GONE_AFTER.test(after)));
				if (!no && (ASIDE.test(after) || !(PRESCRIBE.test(whole) || COMMAND.test(after) || !family.exclusive))) continue;
				const pick = picks.get(i) ?? { yes: new Set<string>(), no: new Set<string>() };
				pick[no ? "no" : "yes"].add(value);
				picks.set(i, pick);
			}
		}
	}

	take(VERSION, (m) => amounts.push({ dim: `version:${m[1]!.replace(/\.?js$|lang$/, "").replace(/ql$/, "")}`, value: versionValue(m[2]!), bound: "is" }));
	take(PORT, (m) => {
		amounts.push({ dim: "port", value: String(m[1] ?? m[2] ?? m[3]), bound: "is" });
	});
	take(QUANTITY, (m) => {
		const n = HAN_DIGIT[m[1]!] ?? Number(m[1]);
		const u = m[2]!;
		const [dim, value] = Object.hasOwn(TIME, u) ? ["time", n * TIME[u]!] : Object.hasOwn(SIZE, u) ? ["size", n * SIZE[u]!] : [COUNT[u]!, n];
		amounts.push({ dim, value, bound: "is" });
	});
	const max = take(MAX);
	const min = take(MIN);
	for (const a of amounts) if (a.dim !== "port" && max !== min) a.bound = max ? "max" : "min";

	for (const { values } of FAMILIES) for (const re of Object.values(values)) take(re);
	const skip = take(SKIP);
	let nots = 0;
	take(FORBID, (m) => { nots += /^不得不$/.test(m[0]) ? 2 : 1; });
	take(OFF, () => { nots++; });
	take(ON);
	const may = take(MAY);
	const stance: Stance = [...picks.values()].some((p) => p.no.size > 0) ? "about_pick" : skip ? "skip" : nots % 2 ? "dont" : may ? "may" : "do";

	const uses = new Set([...rest.matchAll(NAMED)].map((m) => stem(m[1]!)));
	const words: string[] = [];
	for (const [name, re] of GLOSSARY) if (take(re) && name) words.push(name);
	for (const m of rest.matchAll(/\p{Script=Han}+|[a-z0-9][\w.@/+#-]*/giu)) {
		const w = m[0].replace(/[.\-/]+$/, "");
		// 一个字、一个字母也留着：读接口和写接口、A 服务和 B 服务差的就是它
		if (w) words.push(HAN.test(w) ? w : stem(w));
	}
	return { words: [...new Set(words)], stance, amounts, picks, places, uses, listed: LISTED.test(text) };
}

const PARSED = new Map<string, Parsed>();
/** 一条要和范围里每一条比，正文只拆一次 */
function parse(text: string): Parsed {
	const known = PARSED.get(text);
	if (known) return known;
	const raw = text.replace(/，/gu, ", ").normalize("NFKC").toLowerCase().replace(/([\p{Script=Han}])不\1/gu, "").replace(/有没有/gu, "").replace(/而不是|而非|\brather than\b/gu, ", not ").replace(/\binstead of\b/gu, ", no longer ");
	const s = raw.replace(ERA, " ");
	const scopes = new Set(SCOPES.flatMap(([name, re]) => (re.test(s) ? [name] : [])));
	for (const m of s.matchAll(PLACE)) scopes.add(m[1]!.replace(/^(?:在|的|整个|每个|这个|所有|各)+/u, ""));
	const out: Parsed = {
		clauses: s.split(/[，。；;！!？?\n]|,\s|\.\s|\bbut\b|但是?|并且|而且/u).filter((c) => c.trim()).map(parseClause),
		scopes, exception: EXCEPTION.test(s),
	};
	if (PARSED.size >= 5000) PARSED.clear();
	PARSED.set(text, out);
	return out;
}

// ───────────── 比 ─────────────

const bigrams = (words: readonly string[]): Set<string> => new Set(words.flatMap((w) => (HAN.test(w) ? [...w].slice(1).map((c, i) => [...w][i]! + c) : [])));
/** a 里有几个词对得上 b、几个对不上；汉字串有一个字对不上就算对不上 */
function matched(a: readonly string[], b: readonly string[]): { shared: number; left: number } {
	const [exact, grams] = [new Set(b), bigrams(b)];
	let [shared, left] = [0, 0];
	for (const w of a) {
		if (exact.has(w)) { shared++; continue; }
		if (!HAN.test(w)) { left++; continue; }
		const chars = [...w];
		const hit = chars.map((_, i) => (i > 0 && grams.has(chars[i - 1]! + chars[i]!)) || (i + 1 < chars.length && grams.has(chars[i]! + chars[i + 1]!)));
		if (hit.includes(true)) shared++;
		if (hit.includes(false)) left++;
	}
	return { shared, left };
}
interface Topic { same: boolean; shared: number; left: number; right: number }
/** 说的是不是同一件事：两边都没有对方没说的 */
function sameTopic(a: readonly string[], b: readonly string[]): Topic {
	const [x, y] = [matched(a, b), matched(b, a)];
	const shared = Math.min(x.shared, y.shared);
	return { same: shared > 0 && x.left + y.left === 0, shared, left: x.left, right: y.left };
}

/** 对上的那半句至少占短的那条的这么多：两条长文里各有半句说反了，多半说的不是一件事 */
const COVER = 0.4;
/** 说「可以」的那半句最多多出这么多个词 */
const SLIP = 2;
const size = (p: Parsed): number => p.clauses.reduce((n, c) => n + c.words.length, 0);
const disjoint = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => ![...a].some((x) => b.has(x));
const picked = (p: Parsed, family: number, side: "yes" | "no"): Set<string> => new Set(p.clauses.flatMap((c) => [...c.picks.get(family)?.[side] ?? []]));
/** 整条只说了一样东西：换掉它不会把别的一起丢了 */
const single = ({ clauses: [c, ...more] }: Parsed): boolean => c !== undefined && more.length === 0 && !c.listed && c.picks.size + c.amounts.length + c.places.length <= 1;

/** older 先说、newer 后说；顺序只影响 replaces */
export function contradiction(older: string, newer: string): Clash | undefined {
	const [a, b] = [parse(older), parse(newer)];
	const said = replacement(older, newer, valueOf);
	const kind = compare(a, b) ?? (said && { amount: "number", name: "choice", dropped: "negation" }[said.by]);
	// 同一个主题、写明了换成另一个值，至少要问人
	return kind === undefined ? undefined : { kind: kind as Contradiction, replaces: said !== undefined && said.sure && single(a) };
}

function compare(a: Parsed, b: Parsed): Contradiction | undefined {
	// 有一边限定了范围，或者说的是例外，就可能同时照做：「legacy 目录还在用 jest」和「统一用 vitest」
	if (a.exception || b.exception || a.scopes.size !== b.scopes.size || [...a.scopes].some((s) => !b.scopes.has(s))) return undefined;
	const least = Math.min(size(a), size(b));
	const hits: Contradiction[] = [];
	for (const x of a.clauses) for (const y of b.clauses) {
		const t = sameTopic(x.words, y.words);
		t.same &&= t.shared >= least * COVER;
		// 说死了不许，又说某一种可以：不是补一条细则，是前一条不作数了
		const [ban, pass] = y.stance === "may" ? [x, t.left] : [y, t.right];
		const slip = (ban.stance === "dont" || ban.stance === "about_pick") && [x.stance, y.stance].includes("may") && pass === 0 && t.left + t.right <= SLIP && t.shared >= least * COVER;
		let agreed = false;
		const before = hits.length;
		for (const [i, p] of x.picks) {
			const q = y.picks.get(i);
			if (!q) continue;
			// 点了名不再用对方那样，或者除了这样东西什么也没说，也算说的是同一件事
			const bare = (c: Clause, left: number, mine: typeof p, other: typeof p): boolean => left === 0 && (c.words.length === 0 || !disjoint(mine.no, other.yes));
			if (!t.same && !slip && !(FAMILIES[i]!.exclusive && (bare(x, t.left, p, q) || bare(y, t.right, q, p)))) continue;
			// 一条里已经写明哪个能用、哪个不能用：以整条为准，不只看这半句
			const [ay, an, by, bn] = [picked(a, i, "yes"), picked(a, i, "no"), picked(b, i, "yes"), picked(b, i, "no")];
			if ((ay.size > 0 && by.size > 0 && disjoint(ay, by)) || !disjoint(ay, bn) || !disjoint(an, by)) {
				hits.push(OPPOSITE.has(Object.keys(FAMILIES[i]!.values)[0]!) ? "opposite" : "choice");
			} else agreed ||= i !== WHEN;
		}
		// 两样都不同（dev 分支用 npm、main 分支用 pnpm），其中一样多半是在说哪一个
		if (hits.length - before > 1) hits.length = before;
		const paired = x.amounts.flatMap((m) => y.amounts.filter((n) => n.dim === m.dim).map((n) => ({ m, n })));
		for (const { m, n } of paired) {
			// 「不要改成 30 秒」和「3 秒」不冲突
			if ((x.stance === "dont") !== (y.stance === "dont")) continue;
			// 版本号前面带着名字，不必别的词也对得上
			if (!t.same && !(m.dim.startsWith("version:") && t.left + t.right === 0)) continue;
			if (amountsClash(m, n)) hits.push(m.dim.startsWith("version:") ? "version" : "number");
			else agreed = true;
		}
		const [u, v] = [x.words.filter((w) => x.uses.has(w)), y.words.filter((w) => y.uses.has(w))];
		if (u.length === 1 && v.length === 1 && u[0] !== v[0] && x.stance === y.stance) {
			const rest = sameTopic(x.words.filter((w) => w !== u[0]), y.words.filter((w) => w !== v[0]));
			if (rest.same && rest.shared >= least * COVER) hits.push("choice");
		}
		if (!t.same && slip && hits.length === 0 && x.amounts.length + y.amounts.length === 0 && [x.stance, y.stance].includes("dont")) hits.push("negation");
		if (!t.same) continue;
		for (const kind of ["path:", "cmd:"]) {
			const [p, q] = [x.places, y.places].map((l) => l.filter((v) => v.startsWith(kind)));
			if (p!.length === 0 || q!.length === 0) continue;
			if (p!.some((v) => q!.some((w) => v === w || v.startsWith(`${w}/`) || w.startsWith(`${v}/`)))) agreed = true;
			else if (x.stance === y.stance) hits.push("place");
		}
		if (hits.length === 0 && !agreed && x.amounts.length + y.amounts.length === 0 && STANCE_CLASH.has([x.stance, y.stance].sort().join(" "))) hits.push("negation");
	}
	return hits[0];
}

const whole = (re: RegExp): RegExp => new RegExp(`^(?:${re.source})$`, "iu");
const LIMIT = new RegExp(`^(?:${MAX.source}|${MIN.source})\\s*`, "iu");
const ONE_QUANTITY = whole(QUANTITY);
const ONE_VALUE = FAMILIES.map((f) => Object.entries(f.values).map(([name, re]) => [name, whole(re)] as const));
/** 整段恰好是一个数量（可以带「至少」）或版本号，还是一个名字 */
function valueOf(text: string): Value | undefined {
	const bare = text.replace(LIMIT, "");
	if (ONE_QUANTITY.test(bare)) {
		const { amounts: [n] } = parseClause(text);
		return { kind: "amount", same: n ? `${n.dim}:${n.value}:${n.bound}` : text };
	}
	if (/^v?\d+(?:\.(?:\d+|x))*$/u.test(text)) return { kind: "amount", same: text.replace(/^v/u, "") };
	for (const [family, values] of ONE_VALUE.entries()) {
		const name = values.find(([, re]) => re.test(text))?.[0];
		// master 和 main 只在说「往主分支推」时是一回事
		if (name) return { kind: "name", same: name === "main" ? text : name, family };
	}
	return /^[a-z][\w@-]*(?:\.[\w-]+)*$/u.test(text) ? { kind: "name", same: text } : undefined;
}
