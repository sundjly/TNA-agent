/** 模型的不可逆复核怎么并进风险（技术方案 §6.4.2）。纯函数：只会抬高，不会降低。 */
import { sha256 } from "../db.ts";
import type { EffectClass, IrreversibleFinding, IrreversibleReview } from "../types.ts";

/** 九类各叫什么、归到哪种副作用。顺序就是提示词里的编号 */
export const CATEGORIES: readonly { label: string; effect: EffectClass }[] = [
	{ label: "删除数据或基础设施", effect: "data_delete" },
	{ label: "丢数据的结构变更", effect: "data_delete" },
	{ label: "发布到运行环境", effect: "prod_deploy" },
	{ label: "向仓库或应用商店发布", effect: "prod_deploy" },
	{ label: "对外发送", effect: "external_send" },
	{ label: "动钱", effect: "payment" },
	{ label: "放开权限", effect: "prod_deploy" },
	{ label: "定时或批量去删、群发、打款", effect: "data_delete" },
	{ label: "关保护、到期删除、全量放开或下载即执行", effect: "prod_deploy" },
];

/** 风险原因与证据标题用同一句话，审阅卡据此只留证据那份 */
export const describeFinding = (f: IrreversibleFinding): string => `模型认为不可逆：${f.at}：${CATEGORIES[f.category - 1]?.label ?? ""}（${f.reason}）`;

/** 送给模型的命令：执行过的，加上说不清跑没跑的。确知没执行的不在内 */
export const reviewedCommands = (input: { commands: readonly string[]; unclear?: readonly string[] }): string[] => [...input.commands, ...input.unclear ?? []];

/** 结论只对它看过的那份内容有效 */
export const reviewDigest = (diffs: readonly { repo: string; text: string }[], commands: readonly string[]): string =>
	sha256(JSON.stringify([diffs.map((d) => [d.repo, d.text]), commands]));

export function applyReview(
	review: IrreversibleReview | undefined, input: { diffs: readonly { repo: string; text: string }[]; commands: readonly string[] },
	out: { irreversible: Set<EffectClass>; reasons: Set<string>; unverified: Set<string> },
): void {
	// 没配模型：和只有规则时一样。不该带着发现，真带着就照样算
	if (!review || (review.status === "off" && Array.isArray(review.findings) && review.findings.length === 0)) return;
	if (review.digest !== reviewDigest(input.diffs, input.commands)) {
		out.unverified.add("没有模型复核过不可逆动作：内容在复核之后变了");
		return;
	}
	for (const f of review.findings) {
		out.irreversible.add(CATEGORIES[f.category - 1]?.effect ?? "data_delete");
		out.reasons.add(describeFinding(f));
	}
	// 说得清「看完了」或「没有要看的」才不写；不认识的状态按没看成
	if (review.status === "complete" || review.status === "nothing") return;
	if (review.status === "partial") out.unverified.add(`模型没有看完有没有不可逆动作：${review.why ?? ""}`);
	else out.unverified.add(`没有模型复核过不可逆动作：${review.why ?? ""}`);
}
