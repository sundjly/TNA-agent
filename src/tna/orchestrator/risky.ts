/** 目标算不算高风险：词表之外，话里直接写了命令的，用风险规则认命令的那一套再看一遍（技术方案 §4.1）。任务层不能引用审阅层，所以放在这里组合。 */
import { analyzeCommand } from "../review/commands.ts";
import { isHighRiskGoal, plainText, riskTerms } from "../task/high-risk.ts";

/** 分析不了的不算：一段普通的话本来就不是命令 */
const commands = (text: string): string[] => text.split("\n").filter((line) => analyzeCommand(line).some((hit) => hit.effect !== undefined));

export const isRisky = (text: string): boolean => isHighRiskGoal(text) || commands(text).length > 0;

/** 这句话说到的高风险的事，原来的任务里没有 */
export function newRisk(said: string, known: string): boolean {
	const have = plainText(known);
	return [...riskTerms(said), ...commands(said)].some((term) => !have.includes(plainText(term)));
}
