/**
 * 后说的那句是不是明说了「先说的那样不算了」（技术方案 §5.3.2）。
 * 只认两种写死的句式，整句恰好对上才算：主题 +（从旧值）+ 一个取代动词 + 新值，或者先说的那句中间插进「不再」。
 * 多出任何一个字都不算，不去猜它是什么意思；两句都有的限定词，按封闭的几类功能词挡下。
 */

/** 先说的那句里，主题和值之间的词 */
const LINK = /(?:(?:统一|一律|都|必须|强制|要)?(?:用|使用|采用|走)|是|为|设为|定为|:|(?:^|\s)(?:is|are|uses?))\s*$/u;
/** 主题之后整段：从旧值（可有可无）、一个取代动词、新值 */
const SWITCHED = /^\s*(?:(?:从\s*(.+?)\s*)?(?:改用|换用|换成|换为|改成|改为|切换到|切到|迁移到|迁到|升级到|升到|降级到|降到|调整到|调整为|调到|改名为|延长到|缩短到|提高到|放宽到|增加到|减少到)\s*|(?:(?:is|are|has|have|has been|have been) )?(?:switched|moved|migrated|changed) (?:from (.+?) )?to )(.+)$/u;
const DROPPED = /\s*(?:不再|\bno longer\b)\s*/u;
const MUST = /(?:必须|强制|一律|统一|务必|都要|要|都)$/u;
/** 句中不许有的标点：有了就不止一句，或者带着引用、说明、疑问 */
const PUNCTUATION = /[,;!?()[\]{}<>"“”‘’「」『』《》【】…—~、。]|\.(?:\s|$)|\s[-–|/]\s|:\s*\S+\s+\S/u;
const HAN = /\p{Script=Han}/u;

/** 空白不算差别：「超时 3 秒」和「超时3秒」一样；英文词之间的留一个 */
const plain = (text: string): string => text.normalize("NFKC").toLowerCase().trim().replace(/[。.]$/u, "").trim().replace(/\s+/gu, " ").replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "");

/**
 * 封闭的功能词：两句带着同一个，说的也可能同时成立（部分服务用 npm、部分服务不再用 npm）。
 * 说「该怎么做」的不在内：默认、一般、通常、最好、尽量、优先、应该、必须、一律、只、仅，usually、normally、by default、should、must、always、only。
 */
const CLOSED: Record<string, RegExp> = {
	许可与能力: /可以|允许|准许|许可(?!证)|不妨|(?<![许认])可(?!用性|读|视|观|靠|见|执行|维护)|(?<![功性智技职效才节动热])能(?!力|源|量|耗|效)|\b(?:may|can|could|might|able to|allow(?:s|ed)?|permit(?:s|ted)?|optional(?:ly)?)\b/u,
	一部分与有时候: /有些|有的|有几|部分|少数|多数|个别|某|一些|若干|几个|半数|有时|偶尔|间或|时而|时常|经常|常常|往往|很少|极少|多半|\b(?:some|a few|few|most|mostly|several|many|certain|various|part(?:s|ly)?|sometimes|occasionally|rarely|seldom|often|frequently|hardly)\b/u,
	否定与拒绝: /不|没|(?<![级类性识区分特个告])别|勿|莫|休想|无(?!障碍)|未(?!来)|非(?!常)|反对|拒|停止|禁止|严禁|避免|防止|阻止|抵制|取消|放弃|否决|\b(?:no|not|never|none|nobody|neither|nor|without|against|cannot|\w+n't|refus(?:e|es|ed)|reject(?:s|ed)?|oppos(?:e|es|ed)|stop(?:s|ped)?|avoid(?:s|ed)?|forbid(?:s|den)?|prohibit(?:s|ed)?|ban(?:s|ned)?|cancel(?:s|led|ed)?)\b/u,
	过去与将要: /曾|本来|原本|原来|原先|当初|当时|以前|之前|先前|早先|从前|过去|一度|差点|险些|几乎|准备|将|即将|未来|下(?:周|个?月|个?季度|个?版本|次|期|半年)|明天|明年|后天|改天|拟(?=用|改|换|定|采|使)|争取|(?<!社|议)会(?!话|议|员|计|签)|\b(?:used to|previously|formerly|originally|once|was|were|had|been|almost|nearly|will|would|shall|going to|about to|soon|tomorrow|next (?:week|month|quarter|year|release|sprint))\b/u,
	疑问与条件: /是否|是不是|要不要|为什么|为何|何|怎|谁|哪|什么|难道|岂|吗|呢|假设|假如|假使|假装|如果|如若|若|倘|要是|万一|除非|只要|一旦|(?<![幂相平高对均])等(?!级|待|价|于|同|宽|高)|当(?!前|地)|的话|\b(?:whether|if|unless|why|who|how|what|which|suppos(?:e|ed|ing)|assum(?:e|ed|ing)|when|once|until|after|before|provided|in case|do|does|did)\b/u,
	转述与没定: /听说|据说|据称|据传|据悉|声称|宣称|传说|传闻|(?<![小解])说(?!明|法)|告诉|觉得|认为|以为|感觉|看来|建议|提议|推荐|希望|(?<![思理])想|打算|计划|考虑|讨论|评估|(?<![测调考面重])试|可能|也许|或许|大概|恐怕|好像|似乎|貌似|估计|待办|待定|草案|草稿|反例|示例|例如|比如|\b(?:heard|hears?|hearsay|reportedly|allegedly|sa(?:y|ys|id)|told|thinks?|thought|believ(?:e|es|ed)|suggest(?:s|ed)?|recommend(?:s|ed)?|hop(?:e|es|ing)|wants?|wish(?:es)?|plan(?:s|ned|ning)?|consider(?:s|ed|ing)?|propos(?:e|es|ed|al)|discuss(?:ed|ing)?|try|tries|trying|maybe|perhaps|probably|possibly|likely|seems?|apparently|todo|wip|draft)\b/u,
	临时与例外: /临时|暂|(?<![优首领预事])先(?!后|进)|除了|除外|以外|例外|仍|还|\b(?:temporar(?:y|ily)|for now|except|still|yet|legacy)\b/u,
};
const closed = (text: string): boolean => Object.values(CLOSED).some((re) => re.test(text));
/** 还没有值，或者没说是什么 */
const PLACEHOLDER = /^(?:tb[acd]|none|null|nil|n\/a|unknown|undecided|undetermined|unspecified|pending|todo|wip|later|something|anything|nothing|everything|whatever|others?|another|elsewhere|either|any|both|待定|未定|没定|再定|再说|别的|其他的?|其它的?|另外的?)$/u;
/** 说工具换工具不这么说：「日志用 json」和「日志改成 debug」多半是两件事 */
const SETTING = /^(?:改成|改为|改名为|升|降|调|延长|缩短|提高|放宽|增加|减少)/u;

/** 一段恰好是一个值：amount 数量（版本、端口也算），name 名字。same 相同就是同一个值；family 是它属于哪一类互斥的工具 */
export interface Value { kind: "amount" | "name"; same: string; family?: number }
type ValueOf = (s: string) => Value | undefined;
const parts = (s: string): string[] => s.split(/[-_./@]/u);

/** 先说的那句所有说得通的「主题 | 值」拆法；used = 中间说的是「用」它 */
function* splits(text: string, valueOf: ValueOf): Generator<{ topic: string; text: string; value: Value; used: boolean }> {
	for (let i = 1; i < text.length; i++) {
		// 不从一个数、一个英文词的半截切开
		if (/[\w.]/.test(text[i]!) && /[\w.]/.test(text[i - 1]!)) continue;
		const rest = text.slice(i).trim();
		const value = valueOf(rest);
		if (!value) continue;
		const head = text.slice(0, i);
		const link = LINK.exec(head);
		if (link && link.index > 0) yield { topic: head.slice(0, link.index).trim(), text: rest, value, used: /[用走]|use/u.test(link[0]) };
		// 「接口超时 3 秒」中间不必有词
		if (value.kind === "amount") yield { topic: head.trim(), text: rest, value, used: false };
	}
}

/** 句式对上了：同一个主题，换成了另一个值，或者不再那样。sure = 没有别的说法混在里面，可以当场生效 */
export function replacement(older: string, newer: string, valueOf: ValueOf): { by: "amount" | "name" | "dropped"; sure: boolean } | undefined {
	const [a, b] = [plain(older), plain(newer)];
	const calm = !PUNCTUATION.test(a) && !PUNCTUATION.test(b);
	for (const { topic, text, value, used } of splits(a, valueOf)) {
		if (!b.startsWith(topic)) continue;
		const rest = b.slice(topic.length);
		const m = SWITCHED.exec(rest);
		const to = m?.[3];
		const next = to === undefined ? undefined : PLACEHOLDER.test(to) ? { kind: value.kind, same: to } : valueOf(to);
		if (!m || to === undefined || next?.kind !== value.kind || next.same === value.same) continue;
		const from = m[1] ?? m[2];
		const swap = !used || value.kind === "amount" || !SETTING.test(rest.trim()) || (value.family !== undefined && value.family === next.family);
		const mixed = value.kind === "name" && (parts(to).includes(text) || parts(text).includes(to));
		return { by: value.kind, sure: calm && !closed(topic) && (from === undefined || from === text) && !PLACEHOLDER.test(to) && !PLACEHOLDER.test(text) && !mixed && swap };
	}
	const [before, after, ...more] = b.split(DROPPED);
	if (after === undefined || after === "" || more.length > 0 || !a.startsWith(before!)) return undefined;
	const tight = (s: string): string => s.replace(/\s+/gu, "");
	// 先说的那句除了「必须」「统一」这类词，一字不差
	const said = [a.slice(before!.length).trim(), ...a.endsWith(after) ? [a.slice(before!.length, a.length - after.length).trim().replace(MUST, "") + after] : []];
	return said.some((rest) => tight(rest) === tight(after)) ? { by: "dropped", sure: calm && !closed(before!) && !closed(after) } : undefined;
}
