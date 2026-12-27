/**
 * 这次没走完，是模拟器（或装在里面的测试驱动）断线了，还是应用真的有问题？只有前者值得重来一次。
 * 用法：dropped.ts <Maestro 调试目录> <logcat 文件>；是断线退出 0，其余退出 1。拿不准的一律算应用的问题。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const APP = "io.github.sundjly.tna";
const LOST = /DeviceServerDiedException|device offline|device '[^']*' not found/;
/** 驱动还在、是界面不对：没等到、没找到、断言不成立 */
const WRONG = /AssertionFailure|Assertion is false|ElementNotFound|Element not found|No visible element found/;
/** 应用闪退、卡死、被系统杀掉，或它里面的网页崩了 */
const BROKE = new RegExp(`(?:Process:? |ANR in |Cmdline: |>>> )${APP.replaceAll(".", "\\.")}(?![\\w.])|Renderer process \\(\\d+\\) crash|Render process's crash`);

export function dropped(maestro: string, logcat: string): boolean {
	return LOST.test(maestro) && !WRONG.test(maestro) && logcat.trim() !== "" && !BROKE.test(logcat);
}

if (process.argv[1] === import.meta.filename) {
	const [dir = "", logcat = ""] = process.argv.slice(2);
	const logs = existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).filter((name) => /(^|\/)maestro\.log$/.test(name)) : [];
	process.exitCode = dropped(logs.map((name) => readFileSync(join(dir, name), "utf8")).join("\n"), existsSync(logcat) ? readFileSync(logcat, "utf8") : "") ? 0 : 1;
}
