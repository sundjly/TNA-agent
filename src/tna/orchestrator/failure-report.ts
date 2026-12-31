/** 失败报告（技术方案 §3）：任务失败时交给人的，不只是一句原因。纯函数。 */
import type { FailureReport, Task, TaskEvent } from "../types.ts";
import { failureKey, failuresOf } from "./task-memory.ts";

/** 只有这几类能说出对症的下一步；其余按试过几次、钱还剩多少给建议 */
export type FailureKind = "start" | "workspace" | "dependency" | "children";

const NEXT: Record<FailureKind, string[]> = {
	start: ["先让执行端能跑起来（本机装好并登录 agent，或把那台电脑接回来），再重试", "也可以换一个 agent 重试"],
	workspace: ["重试会换一个全新的工作区从头做，先确认之前的改动不要了", "也可以重试之后自己接管"],
	dependency: ["重试还会停在这里：依赖已经取消了。取消这件，另建一件不依赖它的"],
	children: ["重试也没有子任务可做：取消这件，重新交办时再拆"],
};
const LOW_BUDGET = 0.9;

export function failureReport(task: Task, events: readonly TaskEvent[], reason: string, kind?: FailureKind): FailureReport {
	const earlier = failuresOf(events);
	const same = earlier.find((f) => f.key === failureKey(reason));
	const next = kind ? [...NEXT[kind]] : [];
	if (!kind) {
		next.push(same ? `同样的问题已经出现 ${same.times + 1} 次，原样重试多半还会失败：先补充一句说明，或换一个 agent` : "看过原因再重试；重试时写一句要它注意什么，会带给 agent");
		next.push("也可以重试之后自己接管，做完再交回来");
	}
	const budget = task.contract?.budget;
	if (budget && kind !== "dependency" && kind !== "children" && task.usage.costUsd >= budget.costUsd * LOW_BUDGET) next.unshift("预算快用完了：重试之后会先停下来，问你要不要追加");
	return { tried: earlier.map(({ text, times }) => ({ text, times })), runs: task.runs, costUsd: task.usage.costUsd, activeMs: task.usage.activeMs, next };
}
