/** 高风险任务要有一条能判断做没做对的验收标准，才能开工（技术方案 §4.1）。纯函数。 */
import { IRREVERSIBLE_EFFECTS, type Criterion, type Scope, type Task } from "../types.ts";

/** 出现就算。按类别列，补词时补进对应的一类 */
const ALWAYS = [
	// 删除、丢弃
	/删除|删掉|删光|删库|清空|清零|销毁|抹掉|抹去|抹除|擦除|格式化.{0,6}(?:盘|分区|卷)|(?:盘|分区|卷)[^，。；！？\n]{0,6}格式化|\b(?:drop|delete|truncate|wipe|destroy|erase|purge)\b|\brm\s+-\w*[rf]/,
	// 上线、下线、发布
	/生产(?:环境|库|数据|服务|集群|机)|上生产|线上|上线|下线|关停|停机|停服|发布|部署|迁移|\b(?:prod|production|deploy\w*|release|publish|migrat\w*|decommission\w*)\b/,
	// 钱
	/支付|付款|扣款|扣费|代扣|退款|结算|转账|打款|汇款|提现|充值|发券|\b(?:payments?|billing|refunds?|payouts?|charg(?:e|ing) [^,.;!?\n]{0,30}(?:cards?|customers?|users?|accounts?)|(?:transfer|wire)(?:ring)? [^,.;!?\n]{0,20}(?:money|funds?|cash))\b/,
	// 权限、密钥
	/权限|鉴权|密钥|凭据|密码|吊销|封号|封禁|注销|\b(?:auth\w*|secrets?|credentials?|passwords?|tokens?|revok\w*|grant(?:ing)? [^,.;!?\n]{0,30}(?:access|admin|roles?|permissions?))\b/,
	// 一次发给很多人
	/群发|发邮件|发短信|(?:所有|全部|全体|每个|每位)(?:的)?(?:客户|用户|会员|订阅|员工|成员|商家|人)[^，。；！？\n]{0,12}(?:发|推送|通知)|(?:发|推送|通知)[^，。；！？\n]{0,6}(?:所有|全部|全体|每个|每位)(?:的)?(?:客户|用户|会员|订阅|员工|成员|商家|人)|\bsend (?:e-?mail|sms)\b|\b(?:send|e-?mail|notify|message|text)\b[^,.;!?\n]{0,30}\b(?:all|every|each) (?:\w+ )?(?:users?|customers?|members?|subscribers?|employees?|one)\b|\beveryone\b/,
	// 网络入口
	/防火墙|安全组|\b(?:firewalls?|dns|security groups?)\b/,
	// 强推、版本降级
	/强推|强制推送|降级[^，。；！？\n]{0,12}(?:版本|数据库|集群|内核|引擎)|(?:版本|数据库|集群|内核|引擎)[^，。；！？\n]{0,12}降级|\bforce[- ]?push\w*\b|\bpush\b[^,.;!?\n]{0,60}\s(?:-f|--force)\b|\bdowngrad\w*/,
].map((re) => new RegExp(re.source, "gi"));

/** 搬走、换掉、清掉的是存着的东西：没做对，旧的那份可能已经没了。误报只是多要一条判据，漏报就没人把关 */
const MOVES_ZH = /(?:搬|挪|转移|切换|切到|替换|换掉|换成|覆盖|重建|重置|合并|回填|导入|归档|停用|关掉|关闭|停掉|清理|清掉|清除|洗)/.source;
const LOSES_ZH = /(?:去掉|移除|丢弃|丢掉|扔掉|砍掉|废弃)/.source;
const STORE_ZH = /(?:数据|存储|存量|桶|(?<![列图报代])表(?![单格头情示达现面])|(?<!组件|工具|类|依赖|图标)库(?!存)|磁盘|硬盘|云盘|集群|服务器|机房|备份|快照|历史记录|历史订单|用户记录|账号|账户|域名)/.source;
/** 「去掉日志」「remove the index」多半是改代码：只在搬动、清空时才算存着的东西 */
const ALSO_ZH = /(?:索引|队列|日志)/.source;
const GAP_ZH = /[^，。；！？\n]{0,20}/.source;
const MOVES_EN = /(?:mov(?:e|ing)|relocat(?:e|ing)|replac(?:e|ing)|swap(?:ping)?|overwrit(?:e|ing)|rebuild(?:ing)?|reset(?:ting)?|clear(?:ing)?|empty(?:ing)?|archiv(?:e|ing)|merg(?:e|ing)|backfill(?:ing)?|import(?:ing)?|switch(?:ing)?|cut(?:ting)? over|shut(?:ting)? down|retir(?:e|ing))/.source;
const STORE_EN = /(?:data|databases?|db|tables?|buckets?|storage|disks?|volumes?|clusters?|servers?|backups?|snapshots?|records?|accounts?|domains?)/.source;
const ALSO_EN = /(?:index(?:es)?|queues?|logs?)/.source;
const LOSES_EN = /(?:remov(?:e|ing)|discard(?:ing)?|get(?:ting)? rid of)/.source;
/** 人和单据本身：说的是去掉它们才算，搬动、合并多半只是在讲界面 */
const GONE_EN = /(?:remov(?:e|ing)|discard(?:ing)?|clear(?:ing)?|empty(?:ing)?|get(?:ting)? rid of)/.source;
const PEOPLE_EN = /(?:users|customers|orders|members|subscribers|employees)/.source;
const STORED = [
	new RegExp([MOVES_ZH, GAP_ZH, "(?:", STORE_ZH, "|", ALSO_ZH, ")|(?:", STORE_ZH, "|", ALSO_ZH, ")", GAP_ZH, MOVES_ZH].join(""), "g"),
	new RegExp([LOSES_ZH, GAP_ZH, STORE_ZH, "|", STORE_ZH, GAP_ZH, LOSES_ZH].join(""), "g"),
	new RegExp(`\\b${MOVES_EN}\\b[^,.;!?\\n]{0,40}\\b(?:${STORE_EN}|${ALSO_EN})\\b`, "gi"),
	new RegExp(`\\b${LOSES_EN}\\b[^,.;!?\\n]{0,40}\\b${STORE_EN}\\b`, "gi"),
	new RegExp(`\\b${GONE_EN}\\b[^,.;!?\\n]{0,40}\\b${PEOPLE_EN}\\b`, "gi"),
];

/**
 * 发布、部署这些词只是在给文档、分支、版本号、配置起名（「发布说明」「release branch」）：说的是写东西，没有东西上线。
 * 拿不准就当动作：后面往外发、照着做一遍、或者词在动词的位置上，都不算起名。
 */
const NAME_ZH = /(?:发布|上线|下线|部署|迁移)(?:的|流程|步骤|操作|相关|注意|变更|回滚|(?:前的?)?检查(?=[清单表])){0,3}(说明|日志|手册|指南|清单|检查[单表]|记录|历史|注意事项|步骤|计划|版本号|时间|日期|按钮|文档|配置|分支|模板|文案)/g;
/** 只是一项数据或一个控件，前面有什么词都不会变成动作 */
const FIELD_ZH = /^(?:历史|版本号|时间|日期|按钮)$/;
/** 单独一句「部署配置」「发布文档」多半是动宾 */
const EITHER_ZH = /^(?:文档|配置|分支|模板|文案)$/;
const AS_VERB_ZH = /(?:(?<!合)并|并且|再|然后|接着|最后|直接|立即|立刻|马上|自动|重新|同时|开始|就|先|去|后|(?<!需)要|负责|帮我|请|统一|批量)\s*$/;
const OBJECT_ZH = /^\s*(?:站|网站|中心|服务|系统|平台|库|到|至|给|上去|出去|了|完(?![善整])|好(?!像))/;
const FOLLOWED_ZH = /(?:按照?|照着?|依照|跟着|遵照|执行|运行|跑|走|过一遍)(?:了|完|一遍|一下|一次|这份|那份|最新的?|新的?|现有的?|\s)*$/;
const SENT_ZH = /(?:推送?|触发|(?<!一)下发)(?:了|完|一下|一次|\s)*$/;
/** 「点击发布按钮没反应」是在讲界面，「点一下发布按钮」才是叫人去点 */
const PRESSED_ZH = /(?:点|按)(?:一下|下|了)\s*$/;
const OUT_ZH = /(?<![开研])发(?:给|到|往|出去|送给|送到)|推送?(?:给|到)|公布|对外|群发|生效|(?<!一)下发(?!布)|寄给|上传|(?:挂|放|贴|传|更新|同步)[到至给][^，。；！？\n]{0,6}(?:官网|网站|首页|公告|群|商店|客户|用户)/;

const NAME_EN = /\b(release|deploy(?:ment)?|publish(?:ing)?|migration)(?:['’]s)?[-_ ]+(?:(?:process|workflow|pipeline|branch|v?\d[\w.]*)[- ]+)?(notes?|docs?|documentation|guides?|handbook|manual|runbook|playbook|checklists?|instructions|calendar|history|plans?|logs?|branch(?:es)?|version numbers?|versions?|configs?|configuration|settings|dates?|times?|button)\b/gi;
/** 「deploy docs」「release version 2」可以是动宾；「release notes」「deploy guide」不会 */
const EITHER_EN = /^(?:docs?|documentation|logs?|versions?|configs?|configuration|settings)$/i;
const AS_VERB_EN = /(?:^|\b(?:and|then|to|please|also|now|just|we|i|you|will|should|must|can|finally|next|let'?s|or))\s*$/i;
const FOLLOWED_EN = /\b(?:run(?:ning)?|execut(?:e|ing)|follow(?:ing)?|perform(?:ing)?|carry(?:ing)? out|appl(?:y|ying)|(?:go|walk|work)(?:ing)?|click|press|tap|hit|trigger(?:ing)?|push(?:ing)?)(?:\s+(?:through|the|our|your|this|that|its|all|every|steps|in|of|on|new|latest|updated))*\s+$/i;
const OUT_EN = /\b(?:(?:send|post|(?:e-?)?mail)(?:ing)?|shar(?:e|ing)|ship(?:ping)?|announc(?:e|ing)|upload(?:ing)?|broadcast(?:ing)?|publishing|releasing|deploying|appl(?:y|ying))\s+(?:it|them|the|our|this|these|that|out|to|release)\b|\b(?:roll(?:ing)? (?:it |them )?out|go(?:ing)? live)\b/i;
const DOC_FILE = /\.(?:md|mdx|rst|txt|adoc)$/i;
const RELEASE_BRANCH = /^release\/v?\d[\w.-]*$/i;

/** 去掉只是在起名的那些词，剩下的才拿去认高风险 */
export function withoutNames(text: string): string {
	if (OUT_ZH.test(text) || OUT_EN.test(text)) return text;
	/** 同一小句里它前面的话。动词离得不远，只看近处 */
	const before = (at: number): string => text.slice(Math.max(0, at - 60), at).split(/[，。；：！？、,.;:!?\n]/).at(-1)!.trimStart();
	const blank = (s: string): string => " ".repeat(s.length);
	const spans: [number, number][] = [];
	for (const m of text.matchAll(NAME_ZH)) {
		const [said, noun = ""] = m;
		const [ahead, rest] = [before(m.index), text.slice(m.index + said.length)];
		const field = FIELD_ZH.test(noun);
		if (/^按钮$/.test(noun) ? PRESSED_ZH.test(ahead) : !field && SENT_ZH.test(ahead)) continue;
		if (!field && (FOLLOWED_ZH.test(ahead) || AS_VERB_ZH.test(ahead) || OBJECT_ZH.test(rest))) continue;
		if (EITHER_ZH.test(noun) && ahead === "" && /^\s*(?:$|[，。；！？,.;!?\n]|[并之以]?后|并)/.test(rest)) continue;
		spans.push([m.index, said.length]);
	}
	for (const m of text.matchAll(NAME_EN)) {
		const [said, word = "", noun = ""] = m;
		const [ahead, rest] = [before(m.index), text.slice(m.index + said.length)];
		const bare = /^(?:release|deploy|publish)$/i.test(word) && AS_VERB_EN.test(ahead);
		if (FOLLOWED_EN.test(ahead) || (bare && (EITHER_EN.test(noun) || !/^release$/i.test(word) && /^(?:notes?|branch(?:es)?)$/i.test(noun) || /^\s+to\b/i.test(rest)))) continue;
		spans.push([m.index, said.length]);
	}
	for (const m of text.matchAll(/[\w/-]+(?:\.[\w/-]+)*/g)) {
		const [name] = m;
		if (!DOC_FILE.test(name) && !RELEASE_BRANCH.test(name)) continue;
		const ahead = before(m.index);
		if (FOLLOWED_EN.test(ahead) || FOLLOWED_ZH.test(ahead) || SENT_ZH.test(ahead)) continue;
		// 只去掉发布类的词：「credentials.txt」里的凭据照认
		for (const w of name.matchAll(/release|deploy\w*|publish|migrat\w*/gi)) spans.push([m.index + w.index, w[0].length]);
	}
	let out = text;
	for (const [at, length] of spans) out = out.slice(0, at) + blank(text.slice(at, at + length)) + out.slice(at + length);
	return out;
}

/** 话里让它算高风险的那几处原文；一处没有就不算 */
export const riskTerms = (text: string): string[] => {
	const said = withoutNames(text);
	return [...new Set([...ALWAYS, ...STORED].flatMap((re) => [...said.matchAll(re)].map((m) => m[0].toLowerCase())))];
};

export const isHighRiskGoal = (text: string): boolean => riskTerms(text).length > 0;

const GOAL = "结果符合目标：";
/** 系统替每份草案都补的那一条：只是把目标又说了一遍 */
export const goalCriterion = (goal: string): string => `${GOAL}${goal}`;

/** 只留看得见、分得出意思的字：不可见字符、标点、空白、全半角和大小写都不算区别 */
export const plainText = (s: string): string => s.normalize("NFKC").replace(/[\p{C}\p{P}\p{S}\p{Z}\s]+/gu, "").toLowerCase();
const HOLLOW = plainText(GOAL);

/** 系统补的，不是人或模型针对这件事写的。没带标记的靠措辞认：说的就是目标本身，或什么都没说 */
export function isFiller(c: Criterion, goal: string): boolean {
	if (c.filler) return true;
	if (c.check !== "human") return false;
	const said = plainText(c.text);
	const wanted = plainText(goal);
	if (said === "" || said === wanted) return true;
	// 长目标写进判据时截过
	return said.startsWith(HOLLOW) && wanted.startsWith(said.slice(HOLLOW.length));
}

/** 起草时的结论；人标过「不是」的以人为准。undefined = 没有结论，按词表 */
export const riskSaid = (t: Pick<Task, "draft" | "notHighRisk">): boolean | undefined => (t.notHighRisk ? false : t.draft?.risky);

/** 不能确认的理由；可以确认返回 undefined。risky：true = 编排层或模型认出来的；false = 人说了不是，不再看词表；不给就按词表 */
export function missingCriterion(intent: { goal: string; background?: string }, criteria: readonly Criterion[], scope?: Scope, risky?: boolean): string | undefined {
	const high = (risky ?? isHighRiskGoal(`${intent.goal}\n${intent.background ?? ""}`)) || scope?.effects.some((e) => IRREVERSIBLE_EFFECTS.has(e));
	if (!high || criteria.some((c) => !isFiller(c, intent.goal))) return undefined;
	return `这件事风险高，还缺一条能判断做没做对的验收标准：现在只有系统补的（${criteria.map((c) => c.text).join("；")}）。补一条再确认，写明看到什么结果才算对。网页在「验收标准」里加，命令行用 tna confirm <任务> --add "……"。其实不是高风险的，在网页点「不是高风险」，或用 tna task not-high-risk <任务>`;
}
