/**
 * 一次分析最多做多少事。命令和改动由执行者给出：套娃、超长、重复都能让分析越做越久。
 * 用计数不用时钟：同一个输入永远得到同一个结论。超了就停下，按「分析不了」处理（风险 R3，闸给人）。
 */
export class OverBudget extends Error {
	constructor() { super("命令过于复杂，无法分析"); }
}

const MAX_STEPS = 1_500_000;
const MAX_DEEP = 60;
let left = 0;
let deep = 0;
let running = false;

/** 记账：n 大致是要扫过的字符数。不在 bounded 里时不记 */
export function spend(n: number): void {
	if (running && (left -= n) < 0) throw new OverBudget();
}

/** 往里钻一层；层数超了同样停下，不等到栈溢出 */
export function deeper<T>(run: () => T): T {
	if (deep >= MAX_DEEP) throw new OverBudget();
	deep++;
	try {
		return run();
	} finally {
		deep--;
	}
}

/** 一个文件的改动要从好几个角度看，步数跟着大小线性地给：大文件看得完，越看越久的照样停下 */
export const fileSteps = (size: number): number => 4 * MAX_STEPS + 40 * size;

/** 最外层的入口：里面再进来的共用同一份预算 */
export function bounded<T>(run: () => T, over: () => T, steps = MAX_STEPS): T {
	if (running) return run();
	running = true;
	left = steps;
	deep = 0;
	try {
		return run();
	} catch (error) {
		if (error instanceof OverBudget || error instanceof RangeError) return over();
		throw error;
	} finally {
		running = false;
	}
}

/** 长串空白收短：正则的代价不跟着空白的长度平方、立方地涨 */
export const squeeze = (text: string): string => text.replace(/[^\S\n]{3,}/g, "  ").replace(/(?:\n[^\S\n]{0,2}){3,}/g, "\n\n");
