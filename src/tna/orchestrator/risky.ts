/** 目标算不算高风险（技术方案 §6.1）：词表之外，话里直接写了命令的，用风险规则认命令的那一套再看一遍；配了模型的再问一句，只能抬高。任务层不能引用审阅层，所以放在这里组合。 */
import { analyzeCommand } from "../review/commands.ts";
import { isHighRiskGoal, plainText, riskTerms, withoutNames } from "../task/high-risk.ts";
import { parseJsonObject } from "./model-client.ts";
import type { ModelClient } from "./ports.ts";
import { neutralizeUserText } from "./prompt.ts";
import { asObject, cleanText, own } from "./report.ts";
import { RISK_ONLY } from "./risk-prompt.ts";

export interface RiskAnswer { yes: boolean; reason?: string }

/** 没有明说是或否的都当没答 */
export function parseRisk(raw: Record<string, unknown> | undefined): RiskAnswer | undefined {
	const said = raw && asObject(own(raw, "irreversible"));
	const yes = said && own(said, "yes");
	if (typeof yes !== "boolean") return undefined;
	const reason = cleanText(own(said!, "reason"), 300);
	return { yes, ...(yes && reason ? { reason } : {}) };
}

/** 不起草、只问这一句。没答上来返回 undefined；调用出错照抛 */
export async function askRisk(model: ModelClient, about: { title: string; goal: string; background?: string }, timeoutMs?: number): Promise<RiskAnswer | undefined> {
	const user = JSON.stringify({ title: neutralizeUserText(about.title), goal: neutralizeUserText(about.goal), background: neutralizeUserText(about.background ?? "") });
	const { text } = await model.complete({ system: RISK_ONLY, user, maxTokens: 2_000, ...(timeoutMs ? { timeoutMs } : {}) });
	return parseRisk(parseJsonObject(text));
}

/** 「At checkout, …」「Batch the requests」「Make the publish button …」：英语句子的头一个词恰好也是命令名，后面却不是那个命令的写法 */
const PROSE = /^\s*(?:at\s+(?!-|now\b|noon\b|midnight\b|teatime\b|today\b|tomorrow\b|\d)|batch\s+(?![<-])|mail\s+(?!-|[^\n]*[@<])|make\s+(?:the|an?|this|that|these|it|our|sure|all|every|each)\b)/i;

/** 分析不了的不算：一段普通的话本来就不是命令 */
const commands = (text: string): string[] => text.split("\n").filter((line) => !PROSE.test(line) && analyzeCommand(line).some((hit) => hit.effect !== undefined));

export const isRisky = (text: string): boolean => isHighRiskGoal(text) || commands(text).length > 0;

/** 这句话说到的高风险的事，原来的任务里没有 */
export function newRisk(said: string, known: string): boolean {
	// 原来只提过「发布说明」的，后来说要发布，仍是新的事
	const have = plainText(withoutNames(known));
	return [...riskTerms(said), ...commands(said)].some((term) => !have.includes(plainText(term)));
}
