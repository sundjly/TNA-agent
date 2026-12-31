/** 高风险任务要有一条能判断做没做对的验收标准，才能开工（技术方案 §4.1）。纯函数。 */
import { IRREVERSIBLE_EFFECTS, type Criterion, type Scope } from "../types.ts";

const HIGH_RISK = /删除|删掉|清空|销毁|生产环境|上生产|线上|上线|发布|部署|迁移|支付|扣款|退款|结算|权限|鉴权|密钥|凭据|密码|群发|发邮件|发短信|\b(drop|delete|truncate|wipe|prod|production|deploy\w*|release|publish|migrat\w*|payments?|billing|refunds?|auth\w*|secrets?|credentials?|passwords?|tokens?|send (e-?mail|sms))\b/i;

/** 搬走、换掉、清掉的是存着的东西：没做对，旧的那份可能已经没了。误报只是多要一条判据，漏报就没人把关 */
const MOVES_ZH = /(?:搬|挪|转移|切换|切到|替换|换掉|换成|覆盖|重建|重置|合并|回填|导入|归档|停用|关掉|关闭|停掉|清理|清掉|清除|洗)/.source;
const STORE_ZH = /(?:数据|存储|存量|桶|(?<![列图报代])表(?![单格头情示达现面])|(?<!组件|工具|类|依赖|图标)库(?!存)|磁盘|硬盘|云盘|集群|服务器|机房|备份|快照|索引|队列|日志|历史记录|用户记录|账号|账户|域名)/.source;
const GAP_ZH = /[^，。；！？\n]{0,20}/.source;
const MOVES_EN = /(?:mov(?:e|ing)|relocat(?:e|ing)|replac(?:e|ing)|swap(?:ping)?|overwrit(?:e|ing)|rebuild(?:ing)?|reset(?:ting)?|clear(?:ing)?|empty(?:ing)?|purg(?:e|ing)|eras(?:e|ing)|archiv(?:e|ing)|merg(?:e|ing)|backfill(?:ing)?|import(?:ing)?|switch(?:ing)?|cut(?:ting)? over|decommission(?:ing)?|shut(?:ting)? down|retir(?:e|ing))/.source;
const STORE_EN = /(?:data|databases?|db|tables?|buckets?|storage|disks?|volumes?|clusters?|servers?|backups?|snapshots?|index(?:es)?|queues?|logs?|records?|accounts?|domains?)/.source;
const STORED = [
	new RegExp([MOVES_ZH, GAP_ZH, STORE_ZH, "|", STORE_ZH, GAP_ZH, MOVES_ZH].join("")),
	new RegExp(`\\b${MOVES_EN}\\b[^,.;!?\\n]{0,40}\\b${STORE_EN}\\b`, "i"),
];

export const isHighRiskGoal = (text: string): boolean => HIGH_RISK.test(text) || STORED.some((re) => re.test(text));

const GOAL = "结果符合目标：";
/** 系统替每份草案都补的那一条：只是把目标又说了一遍 */
export const goalCriterion = (goal: string): string => `${GOAL}${goal}`;

const squeeze = (s: string): string => s.replace(/\s+/g, " ").trim();
/** 系统补的，不是人或模型针对这件事写的。没带标记的旧草案靠措辞认：和目标一字不差才算 */
export const isFiller = (c: Criterion, goal: string): boolean =>
	c.filler === true || (c.check === "human" && c.text.startsWith(GOAL) && squeeze(goal).startsWith(squeeze(c.text.slice(GOAL.length)).replace(/…$/, "")));

/** 不能确认的理由；可以确认返回 undefined */
export function missingCriterion(intent: { goal: string; background?: string }, criteria: readonly Criterion[], scope?: Scope): string | undefined {
	const risky = isHighRiskGoal(`${intent.goal}\n${intent.background ?? ""}`) || scope?.effects.some((e) => IRREVERSIBLE_EFFECTS.has(e));
	if (!risky || criteria.some((c) => !isFiller(c, intent.goal))) return undefined;
	return `这件事风险高，还缺一条能判断做没做对的验收标准：现在只有系统补的（${criteria.map((c) => c.text).join("；")}）。补一条再确认，写明看到什么结果才算对。网页在「验收标准」里加，命令行用 tna confirm <任务> --add "……"`;
}
