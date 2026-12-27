/**
 * 这次没走完，是模拟器（或装在里面的测试驱动）断线了，还是应用真的有问题？只有前者值得重来一次。
 * 用法：dropped.ts <Maestro 调试目录> <logcat 文件>；是断线退出 0，其余退出 1。拿不准的一律算应用的问题。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const APP = "io.github.sundjly.tna";
const LOST = /DeviceServerDiedException|device offline|device '[^']*' not found/;
/** 驱动还在、是界面不对：没等到、没找到、断言不成立。只看报错的行：别的行里会原样写出每一步的内容 */
const WRONG = /\[ERROR\].*(?:Assertion is false|Element not found|No visible element found)|^\S*(?:AssertionFailure|ElementNotFound)/;
/** 应用闪退、卡死、被系统杀掉，或它里面的网页崩了。只认系统报这些事时的写法 */
const NAME = APP.replaceAll(".", "\\.");
const BROKE = new RegExp(`AndroidRuntime: Process: ${NAME}\\b|Process ${NAME} \\(pid \\d+\\) has died|ANR in ${NAME}\\b|DEBUG *: (?:Cmdline: |.*>>> )${NAME}\\b|Renderer process \\(\\d+\\) crash|Render process's crash|am_(?:crash|anr): .*${NAME}\\b|lowmemorykiller: Kill '${NAME}\\b| E ReactNativeJS *:`);

const line = (text: string, what: RegExp): string | undefined => text.split("\n").find((l) => what.test(l))?.slice(0, 300);

/** 不能算断线的理由；undefined = 是断线 */
export function kept(maestro: string, logcat: string): string | undefined {
	if (!LOST.test(maestro)) return "Maestro 日志里没有断线";
	const wrong = line(maestro, WRONG);
	if (wrong !== undefined) return `界面不对：${wrong}`;
	// 读不到，或模拟器重启过、只剩新的
	if (!logcat.includes(APP)) return "系统日志里没有这个应用，说不清它有没有出错";
	const broke = line(logcat, BROKE);
	return broke === undefined ? undefined : `应用出错：${broke}`;
}

if (process.argv[1] === import.meta.filename) {
	const [dir = "", logcat = ""] = process.argv.slice(2);
	const logs = existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).filter((name) => /(^|\/)maestro\.log$/.test(name)) : [];
	const why = kept(logs.map((name) => readFileSync(join(dir, name), "utf8")).join("\n"), existsSync(logcat) ? readFileSync(logcat, "utf8") : "");
	if (why !== undefined) console.log(`不重来：${why}`);
	process.exitCode = why === undefined ? 0 : 1;
}
