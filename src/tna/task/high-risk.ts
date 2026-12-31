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

/** 话里让它算高风险的那几处原文；一处没有就不算 */
export const riskTerms = (text: string): string[] => [...new Set([...ALWAYS, ...STORED].flatMap((re) => [...text.matchAll(re)].map((m) => m[0].toLowerCase())))];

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
