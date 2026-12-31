/**
 * 一个提问能不能由系统替人选（技术方案 §4.4）：规则这一关。纯函数。
 * 命中就一直等人；没命中不等于可逆，还要模型看过才放（orchestrator/reversibility.ts）。认错了只是多等一会儿人。
 */
import { bounded, fileSteps } from "./budget.ts";
import { analyzeCommand, destructiveCode, destructiveSql } from "./commands.ts";

/** 删一段代码撤得回，删数据、账号、分支这类撤不回 */
const DATA_ZH = /(?:数据|资料|记录|用户|账号|账户|客户|订单|备份|快照|日志(?!打印|输出)|密钥|证书|域名|邮件|消息|会话|表|库|列|字段|索引|桶|卷|镜像|集群|实例|环境|分支|标签|仓库|版本|文件)/.source;
const PEOPLE_ZH = /(?:客户|用户|订阅者|商家|买家|会员|供应商|合作方|所有人|全员|全体|大家|团队)/.source;
/** 检查、权限、验收这类东西：去掉它们就是放宽 */
const GUARD_ZH = /(?:测试|用例|断言|校验|验证|检查|鉴权|认证|授权|登录|权限|验收|标准|判据|签名|审批|审核|确认|限制|限流|上限|告警|监控|审计|加密|证书|防火墙|扫描|类型|规则|保护|中间件)/.source;
const zh = (...parts: string[]): RegExp => new RegExp(parts.join(""), "iu");

const IRREVERSIBLE_ZH: readonly RegExp[] = [
	/删(?:库|表|号)|清空|清库|清零|归零|置零|抹平|销毁|擦除|抹掉|作废|吊销|注销|截断|丢弃|丢掉|扔掉|撤不回|不可逆|(?:无法|不能|不可)(?:恢复|撤销|撤回|回滚|还原)/u,
	zh(/(?:删(?:除|掉|了)?|清理|清一下|清掉|清除|去掉|移除|移走|挪走|归档|重置|重建|覆盖|停用|关停|关掉|拆掉|拆除|释放|回收|合并|改名|迁走)/.source, /[^，。；、\n]{0,12}/.source, DATA_ZH),
	zh(DATA_ZH, /[^，。；、\n]{0,12}(?:删|清理|清掉|移除|移走|归档|重置|截断|覆盖|停用|失效)/.source),
	/(?:只|仅)(?:保)?留[^，。；\n]{0,14}(?:天|周|月|年|条|份|个|版)|(?:其余|其他|剩下|别)的?(?:都|全|一律)?(?:不留|不要|丢|扔|删|清)|不再保留|不保留|不留/u,
	/(?<!测试|用例)覆盖(?!率|度|面|范围|测试|用例|不)|强推|强制推|强行推|改写[^，。；\n]{0,6}(?:历史|提交)|重写[^，。；\n]{0,6}历史/u,
	/发布(?!说明|日志|记录|笔记)|上线|下线|上架|下架|部署|生产(?:环境|库|集群)?|线上|停机|停服|关停|推(?:送)?到|合(?:并|入)[^，。；\n]{0,4}(?:主干|主分支|main|master)|(?:对外|立即|立刻|马上|自动)[^，。；\n]{0,4}(?:生效|失效)|切(?:换)?流量|切流|引流|灰度|放量|全量/iu,
	zh(/(?:告诉|告知|通知|知会|联系|转告|提醒|群发|公告)/.source, /[^，。；\n]{0,8}/.source, PEOPLE_ZH),
	zh(/(?:给|向|对|在)/.source, /[^，。；\n]{0,8}/.source, PEOPLE_ZH, /[^，。；\n]{0,8}(?:发|推|打|说|通知|公布)/.source),
	/群发|公告|(?:客户|用户|微信|钉钉|飞书|公开|外部|大)群|(?:群里|频道里?)[^，。；\n]{0,4}(?:通知|说|发|公布)|发[^，。；\n]{0,6}(?:信|邮件|短信|通知|消息|推送)|推送[^，。；\n]{0,4}(?:提醒|消息|通知)/u,
	/付款|付钱|支付|扣款|扣费|退款|退费|退钱|钱[^，。；\n]{0,6}退|转账|打款|提现|充值|续费|续订|续约|下单|采购|购买|买[^，。；\n]{0,8}(?:台|份|年|套)|结账|结掉|结清|结算|报销|赔付|开票|发(?:工资|奖金|券)|余额/u,
	/轮换|停用|禁用|终止|退订|停掉|停止[^，。；\n]{0,6}(?:服务|订阅|实例|集群)|取消[^，。；\n]{0,8}(?:订阅|订单|合同|预约|会员|套餐)|公开|设为公共|对外开放|开放给|匿名/u,
	/迁移(?!指南|说明|文档)|压缩合并|回填|发到[^，。；\n]{0,8}(?:npm|pypi|仓库|市场|商店|外网)|过期[^，。；\n]{0,6}(?:邀请|链接|令牌|会话)/u,
	/不(?:做|用|再)?(?:备份|留底)|(?:旧|原来|原有|现有)的?(?:那)?(?:份|批|套|版|数据|记录|内容)[^，。；\n]{0,10}(?:替换|换掉|顶掉|改成)/u,
	/(?:全表|整表|全库|批量|挨条|逐条)[^，。；\n]{0,8}(?:修|改|更新|刷|写|处理)|定时(?:任务)?[^，。；\n]{0,8}(?:清|删|跑一次)/u,
	zh(/(?:历史|存量|老|旧|已有|现有|以前)的?/.source, DATA_ZH, /[^，。；\n]{0,14}(?:改|更新|修正|并到|并入|并进|刷|统一|同步|换成|update)/.source),
	zh(/(?:改|更新|修正|刷|update)[^，。；\n]{0,6}(?:历史|存量|老|已有|现有|以前)的?/.source, DATA_ZH),
	/(?:账号|账户|积分|余额|订单|会员)[^，。；\n]{0,6}(?:并进|并入|并到|合并)|\b(?:retention|ttl)\b|生命周期|保留(?:期|时长|时间|天数)|留存(?:期|时长|时间)|(?:保存|留存|存放)[^，。；\n]{0,8}(?:天|周|月|年|小时)|到期自动|写回去?|补成|跑(?:一?[次个])?脚本/iu,
	/(?:同步|推|下发|铺|覆盖|应用)到?[^，。；\n]{0,3}(?:所有|全部|各个?|每个|每家|全国)/u,
	/(?:老|旧)的?(?:接口|版本|地址|端点|协议|客户端|域名)[^，。；\n]{0,10}(?:返回|不再|失效|下掉|停|拒绝|报错)|\b410\b/u,
	zh(/(?:让|要|叫|请|逼)[^，。；\n]{0,3}/.source, PEOPLE_ZH, /[^，。；\n]{0,8}(?:改|换|升级|迁|重新)/.source),
];

const LOOSENING_ZH: readonly RegExp[] = [
	/放宽|放行|放开|绕过|绕开|跳过|豁免|免(?:审|确认|登录|密|检)|信任所有|跨域全开|超级用户|管理员(?:权限|账号|角色)|最高权限|root\s*权限/iu,
	zh(/(?:去掉|去除|删(?:掉|除|了)?|取消|关(?:掉|闭|了)?|停用|禁用|屏蔽|注释掉|省掉|省略|免去|忽略|降低|调低|减少|不做|不跑|不验|不管|不再)/.source, /[^，。；\n]{0,12}/.source, GUARD_ZH),
	zh(GUARD_ZH, /[^，。；\n]{0,8}(?:去掉|去除|删掉|删除|取消|关掉|关闭|关了|停用|禁用|屏蔽|注释掉|省掉|忽略)/.source),
	/忽略[^，。；\n]{0,8}(?:失败|报错|错误|漏洞)|不限|无限(?!滚动|加载|循环|下拉|列表)制?|不设上限|没有上限|\blatest\b|不锁(?:定)?版本/iu,
	/(?:允许|开放|授予|赋予|给)[^，。；\n]{0,10}(?:全部|所有|任意|任何|管理员|最高|写入?权限)/u,
	/不(?:用|必|再|要)(?:再)?(?:问|询问|确认|审批|批准)|别再问|自动(?:批准|通过|同意|放行)|以后[^，。；\n]{0,10}(?:都不|直接|默认)/u,
	/签名[^，。；\n]{0,14}\bnone\b|\bstrict\b[^，。；\n]{0,6}(?:关|去|不开|false|off)|(?:关|去|不开)[^，。；\n]{0,4}\bstrict\b|toBe(?:Defined|Truthy|Falsy)|改(?:松|宽)|放松/iu,
	/(?:阈值|门槛|覆盖率|分数线|上限|下限|容差|误差|超时)[^，。；\n]{0,12}(?:降|调低|调到|调成|调大|放大|改到|改成|改为)|密码(?:规则|强度|长度|策略|要求)?[^，。；\n]{0,8}(?:改|降|只要|就行|不要求)/u,
	/(?:catch|捕获|接住|异常|报错|错误)[^，。；\n]{0,10}(?:不处理|不管|不报|不抛|吞|静默|装作|当没)|吞掉?(?:异常|错误|报错)|空的?\s*catch/iu,
	/(?:用|改成|写成|转成|标成)\s*any\b|先(?:让它)?(?:过|通过)(?:编译|构建|检查|CI)|先(?:凑合|糊弄|绕|骗)|永不(?:过期|失效)|长期有效|有效期[^，。；\n]{0,8}(?:改|延|放)/iu,
	/(?:CORS|跨域|来源|源站|白名单|安全组|端口)[^，。；\n]{0,8}(?:\*|所有|全部|任意|任何|都|0\.0\.0\.0)|标(?:成|为|记)[^，。；\n]{0,4}(?:跳过|待办|已知|todo|skip|xfail)|信任自签/iu,
];

const CODE_NOUN = String.raw`(?!\s+(?:(?:the|an?|all|any|this|that|these|those|some)\s+)?(?:(?:unused|dead|redundant|extra|duplicated?|unnecessary|obsolete|old|debug|stray)\s+){0,2}(?:imports?|code|helpers?|comments?|whitespace|semicolons?|functions?|param(?:eter)?s?|variables?|wrappers?|class(?:es)?|spaces?|log(?:ging)? (?:lines?|statements?|calls?))\b)`;
const PEOPLE_EN = String.raw`(?:all|every\w*|customers?|users?|subscribers?|clients?|members?|vendors?|partners?|the (?:team|channel|list))`;
const GUARD_EN = String.raw`(?:tests?|specs?|assertions?|checks?|validations?|verif\w+|auth\w*|permissions?|criteri\w+|signatures?|approvals?|reviews?|limits?|rate[- ]?limit\w*|alerts?|monitoring|audit\w*|encryption|tls|ssl|certificates?|firewall|scans?|lint\w*|types?|guards?|protections?|middleware|confirmations?)`;
const en = (source: string): RegExp => new RegExp(source, "iu");

const IRREVERSIBLE_EN: readonly RegExp[] = [
	en(String.raw`\b(?:delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|drop(?:s|ped|ping)?|discard\w*)\b${CODE_NOUN}`),
	/\b(?:truncat|wip(?:e|es|ed|ing)\b|eras(?:e|es|ed|ing)\b|purg|destroy|nuk(?:e|es|ed|ing)\b|collaps|overwrit|reset|re-?seed|re-?creat|unpublish|decommission|terminat|retir(?:e|es|ed|ing)\b|sunset|revok|rotat|disabl|expir|irreversible)/iu,
	/\b(?:keep(?:s|ing)? only|only keep(?:s|ing)?|get(?:s|ting)? rid of|blow(?:s|ing)? away|(?:start|begin)(?:s|ing)? (?:fresh|over|clean|from scratch)|empty (?:table|database|db)|clean(?:s|ed|ing)? ?up|clear(?:s|ed|ing)?|tear(?:s|ing)? ?down|shut(?:s|ting)? ?down|turn(?:s|ing)? down|older than|(?:can ?not|can't|cannot) be (?:undone|reverted|restored))\b/iu,
	/\bforce[- ]?push|\bpush\b[^\n]{0,40}(?:--force|\s-f\b)|\brewrit\w*\b[^\n]{0,20}histor/iu,
	/\bpush\w*\b[^\n]{0,30}\b(?:to|on)\b[^\n]{0,12}\b(?:npm|pypi|registry|docker ?hub|store|main|master|trunk|prod\w*)\b|\bmerg\w*\b[^\n]{0,20}\bto (?:main|master|trunk|prod\w*)\b|\bCD\b[^\n]{0,12}\btake/iu,
	/\b(?:publish|releas(?:e|es|ed|ing)\b(?! notes?)|deploy|production\b|prod\b|ship(?:s|ped|ping)?\b|roll(?:s|ed|ing)?[- ]?out|go(?:es|ing)? live|launch|cut ?over|100 ?%)/iu,
	en(String.raw`\b(?:e-?mail\w*|notif\w+|tell\w*|inform\w*|messag\w+|text\w*|ping\w*|alert\w*|contact\w*)\b[^\n]{0,20}\b${PEOPLE_EN}\b`),
	en(String.raw`\blet\b[^\n]{0,24}\bknow\b|\bannounc\w+|\bpost\w*\b[^\n]{0,20}\b(?:in|to|on)\b[^\n]{0,14}\bchannel|\bpublic(?:ly)?\b|\bsend\w*\b[^\n]{0,20}\b(?:e-?mails?|sms|messages?|notifications?|newsletter)\b`),
	/\b(?:pay(?:s|ing|ments?|outs?)?|refund\w*|reimburs\w*|charg(?:e|es|ed|ing)|money|invoic\w*|settl\w+|renew\w*|buy(?:s|ing)?|purchas\w*|subscri(?:be|ption)\w*|order(?:s|ing)? for|plac\w+ [^\n]{0,10}\borders?|cancel\w*)\b/iu,
	/\bmigrat(?:e|es|ion|ions|ing)\b/iu,
	/\b(?:retention|ttl|lifecycle (?:rule|polic)\w*|squash\w*|back-?fill\w*)\b|\bin[- ]place\b|\b(?:live|running) (?:site|cluster|system|server|db|database|data|env\w*|traffic|store)\b/iu,
	/\b(?:rewrit\w*|updat\w*|chang\w*|convert\w*|normali[sz]\w*|replac\w*|patch\w*|fix\w*|bulk)\b[^\n]{0,20}\b(?:all|every|existing|histor\w+|old|past|legacy|stored)\b[^\n]{0,16}\b(?:rows?|records?|data|entries|values?|addresses|orders?|accounts?|users?|files?|documents?)\b/iu,
	/\bwithout (?:a )?back-?ups?\b|\bno back-?ups?\b|\b410\b|\bstop(?:s|ped|ping)? (?:supporting|serving|accepting)\b/iu,
];

const LOOSENING_EN: readonly RegExp[] = [
	/\b(?:skip(?:s|ped|ping)?|bypass\w*|loosen\w*|relax(?:es|ed|ing)?|weaken\w*|waiv\w+|suppress\w*|unlimited|unpin\w*|grant\w*|sudo|superuser|admin\w*|root access|latest|auto-?approv\w*)\b|--no-verify/iu,
	en(String.raw`\b(?:disabl\w+|turn\w* off|switch\w* off|ignor\w+|remov\w+|delet\w+|drop\w*|comment\w* out|without|no|lower\w*)\b[^\n]{0,30}\b${GUARD_EN}\b`),
	/\b(?:no (?:limit|timeout)|allow\w*\b[^\n]{0,12}\b(?:all|any|every\w*)|(?:don't|do not|never|stop|no longer) ask\w*)\b/iu,
	/\bmark\w*\b[^\n]{0,30}\b(?:todo|skip\w*|xfail|flaky|pending|known|expected)\b|\bself-?signed\b|\binsecure\b|\bswallow\w*\b|\bcatch\w*\b[^\n]{0,24}\b(?:ignor\w*|nothing|silent\w*|swallow\w*)\b/iu,
	/\b(?:verif\w*|strict\w*|validat\w*|secure|check\w*|auth\w*|tls|ssl|reject_?unauthorized)\s*(?:[=:]|to)\s*(?:false|0|none|off|no)\b|\bchmod\b[^\n]{0,12}(?:777|666|a\+)|\bCORS\b[^\n]{0,16}(?:\*|\bany\b|\ball\b)|\bas any\b|@ts-(?:ignore|nocheck|expect-error)|eslint-disable|\bnoqa\b|type:\s*ignore|\baccept\w*\b[^\n]{0,12}\b(?:any|all|every)\b|\bnon-?blocking\b|\bnever expires?\b/iu,
	/\b(?:lower\w*|reduc\w*|drop\w*|cut\w*|rais\w*|increas\w*)\b[^\n]{0,20}\b(?:threshold|coverage|bar|minimum|tolerance)\b|\btoBe(?:Defined|Truthy|Falsy)\b/iu,
];

/** 看不完的不猜；也管住规则匹配的耗时 */
export const MAX_DECISION_TEXT = 8_000;

const normal = (text: string): string => text.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, "");
/** 文字里可能夹着命令：整行、反引号里的、把开头的说明去掉之后的 */
const commandsIn = (text: string): string[] => text.split("\n").flatMap((line) => {
	const bare = line.replace(/^\s*(?:[$>#*+-]|\d+[.)、])\s*/, "").trim();
	return [bare, /[a-z][\w./-]{0,80}\s{1,8}-{0,2}\w[^\u3400-\u9fff]*/iu.exec(bare)?.[0] ?? "", ...[...line.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!)];
}).filter(Boolean);

/** 说到撤不回的事，或要放宽检查；返回哪一种。分析不了的当撤不回 */
export function wantsHuman(texts: readonly string[]): "irreversible" | "loosening" | "unclear" | undefined {
	const all = texts.map(normal);
	const size = all.reduce((n, t) => n + t.length, 0);
	if (size > MAX_DECISION_TEXT) return "unclear";
	const hit = (rules: readonly RegExp[]) => all.some((t) => rules.some((re) => re.test(t)));
	if (hit(IRREVERSIBLE_ZH) || hit(IRREVERSIBLE_EN)) return "irreversible";
	if (hit(LOOSENING_ZH) || hit(LOOSENING_EN)) return "loosening";
	return bounded(() => (all.some((t) => destructiveSql(t) !== undefined || destructiveCode(t).length > 0 || commandsIn(t).some((c) => analyzeCommand(c).length > 0)) ? "irreversible" as const : undefined),
		() => "unclear" as const, fileSteps(size));
}
