/** 配置文本里的「同一块」：一条语句、一个开关、一个步骤。判断「这里关着」「这里是拒绝」只看同一块，不看整份文件 */

import { spend } from "./budget.ts";

export interface Block { from: number; to: number }
const MAX_BLOCK = 4_000;

const column = (line: string): number => /^[ \t]*(-[ \t]+)?/.exec(line)![0].length;
const isItem = (line: string): boolean => /^[ \t]*-[ \t]/.test(line);

/** 包着 at 的那一对花括号；没有就按缩进找同一层的连续几行，列表项只算它自己那一项 */
export function blockAround(text: string, at: number): Block {
	let depth = 0;
	for (let i = at - 1; i >= Math.max(0, at - MAX_BLOCK); i--) {
		if (text[i] === "}") depth++;
		else if (text[i] === "{" && depth-- === 0) {
			let open = 1;
			for (let j = i + 1; j < Math.min(text.length, i + MAX_BLOCK); j++) {
				if (text[j] === "{") open++;
				else if (text[j] === "}" && --open === 0) return { from: i, to: j + 1 };
			}
			return { from: i, to: Math.min(text.length, i + MAX_BLOCK) };
		}
	}
	const start = text.lastIndexOf("\n", at - 1) + 1;
	const lineAt = (from: number): string => { const end = text.indexOf("\n", from); spend((end < 0 ? text.length : end) - from + 1); return text.slice(from, end < 0 ? text.length : end); };
	const mine = column(lineAt(start));
	let from = start;
	while (from > 0 && at - from < MAX_BLOCK && !(isItem(lineAt(from)) && column(lineAt(from)) <= mine)) {
		// from 是 1 时上面只有一个空行：lastIndexOf 把负的起点当成 0，会原地打转
		const above = from < 2 ? 0 : text.lastIndexOf("\n", from - 2) + 1;
		if (column(lineAt(above)) < mine) break;
		from = above;
	}
	let to = start + lineAt(start).length;
	while (to < text.length && to - at < MAX_BLOCK) {
		const below = lineAt(to + 1);
		if (below.trim() !== "" && (column(below) < mine || isItem(below) && column(below) <= mine)) break;
		to += below.length + 1;
	}
	return { from, to: Math.min(to, text.length) };
}

/** 去掉拒绝的那几条语句，剩下的才可能是放开 */
export function withoutDenies(text: string): string {
	let out = text;
	for (let k = 0; k < 50; k++) {
		spend(out.length);
		const at = out.search(/["']?\beffect["']?\s{0,4}[:=]\s{0,4}["']?deny\b/i);
		if (at < 0) break;
		const { from, to } = blockAround(out, at);
		out = out.slice(0, from) + out.slice(Math.max(to, at + 1));
	}
	return out;
}

/** 注释、说明、名字里的词不是配置 */
export const structural = (line: string): string =>
	line.replace(/(^|\s)(#|\/\/).*$/, " ").replace(/\b(description|comment|name|sid|label|summary|displayName)["']?\s{0,4}[:=]\s{0,4}("[^"]*"|'[^']*'|[^,}]*)/gi, " ");
