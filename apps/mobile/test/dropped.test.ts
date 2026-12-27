/** 安卓检查只在模拟器断线时重来：应用真出错、断言不成立、说不清的，都照样失败。整个 run.sh 用假的 adb 与 maestro 走一遍。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { kept } from "../e2e/dropped.ts";

// 前两段照抄自两次真实的失败
const OFFLINE = "[ERROR] maestro.orchestra.Orchestra.executeCommands: [Command execution] CommandFailed: Command failed (host:transport:emulator-5554): device offline";
const DIED = "maestro.android.DeviceServerDiedException: Device server died during 'viewHierarchy' on emulator-5554 (293ms since last byte): StatusRuntimeException: UNAVAILABLE: End of stream or IOException";
const FALSE = "[ERROR] maestro.orchestra.Orchestra.executeCommands: [Command execution] CommandFailed: Assertion is false: id: tab-new is visible";
const QUIET = "12-27 08:44:09.475   560  1747 I ActivityManager: Force stopping io.github.sundjly.tna appid=10209 user=0: from pid 4565\n12-27 08:44:13.019   560   592 I ActivityManager: Start proc 4749:io.github.sundjly.tna/u0a209 for next-top-activity\n12-27 08:44:20.000   560   592 I ActivityManager: Process com.google.android.apps.messaging (pid 99) has died: cch";
const CRASH = "12-27 08:44:30.100  4749  4749 E AndroidRuntime: FATAL EXCEPTION: main\n12-27 08:44:30.100  4749  4749 E AndroidRuntime: Process: io.github.sundjly.tna, PID: 4749";

const lost = (maestro: string, logcat: string): boolean => kept(maestro, logcat) === undefined;
test("是断线才算断线", () => {
	assert.equal(lost(OFFLINE, QUIET), true);
	assert.equal(lost(DIED, QUIET), true);
	// 每一步做什么会原样写进日志，不是报错
	assert.equal(lost(`[ INFO] runCommands: Assert that "Element not found" is visible\n${DIED}`, QUIET), true);
	// 可有可无的一步没找到按钮，只是提醒：真的弄断过一次，就是被这一行误当成界面不对
	assert.equal(lost(`[ INFO] maestro.orchestra.Orchestra.executeCommands: [Command execution] CommandWarned: Element not found: Text matching regex: Open\n${DIED}`, QUIET), true);
	assert.equal(lost(FALSE, QUIET), false, "断言不成立");
	assert.equal(lost(`maestro.MaestroException$AssertionFailure: Assertion is false: "x" is visible\n${DIED}`, QUIET), false);
	assert.equal(lost(`${FALSE}\n${DIED}`, QUIET), false, "断言先不成立，之后才断线");
	for (const line of [
		CRASH,
		"I ActivityManager: Process io.github.sundjly.tna (pid 4749) has died: fg TOP",
		"E ActivityManager: ANR in io.github.sundjly.tna (io.github.sundjly.tna/.MainActivity)",
		"I am_crash: [1234,4749,0,io.github.sundjly.tna,8,java.lang.Error,x]",
		"I lowmemorykiller: Kill 'io.github.sundjly.tna' (4749), uid 10209, oom_score_adj 0",
		"12-27 08:44:30.100  4749  4771 E ReactNativeJS: TypeError: undefined is not a function",
		"F DEBUG   : Cmdline: io.github.sundjly.tna",
		"E chromium: [ERROR:aw_browser_terminator.cc(166)] Renderer process (5012) crash detected (code -1).",
	]) assert.equal(lost(DIED, `${QUIET}\n${line}`), false, line);
	assert.equal(lost(DIED, ""), false, "系统日志读不到，说不清");
	assert.equal(lost(DIED, "12-27 08:50:00.000   560   560 I SystemServer: Entered the Android system server!"), false, "模拟器重启过，之前的没了");
	assert.equal(lost("", QUIET), false, "没有断线的迹象");
});

/** 每一遍 maestro 该怎样结束：ok，或失败时日志里写什么 */
function run(rounds: string[], logcat = QUIET) {
	const dir = mkdtempSync(join(tmpdir(), "tna-e2e-"));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	writeFileSync(join(dir, "app.apk"), "");
	writeFileSync(join(dir, "logcat"), logcat);
	rounds.forEach((r, i) => writeFileSync(join(dir, `round-${i + 1}`), r));
	// 测试台也是假的：只记下叫了它什么
	writeFileSync(join(bin, "node"), `#!/bin/sh
case "$1" in
*/stand.ts) echo "stand $2" >> "${dir}/calls"; case "$2" in ports) echo 1 2;; link) echo "tna://pair?$3";; esac;;
*) exec "${process.execPath}" "$@";;
esac
`, { mode: 0o755 });
	writeFileSync(join(bin, "adb"), `#!/bin/sh
case "$*" in "install -r"*|uninstall*|"reverse --remove-all") echo "adb $1" >> "${dir}/calls";; "logcat -b all -d") cat "${dir}/logcat";; esac
`, { mode: 0o755 });
	writeFileSync(join(bin, "maestro"), `#!/bin/sh
[ "$1" = test ] || exit 0
n=$(($(cat "${dir}/n" 2>/dev/null || echo 0) + 1)); echo $n > "${dir}/n"
echo "maestro $3" >> "${dir}/calls"
r=$(cat "${dir}/round-$n"); [ "$r" = ok ] && exit 0
mkdir -p "$5/.maestro/tests/x"; echo "$r" > "$5/.maestro/tests/x/maestro.log"; exit 1
`, { mode: 0o755 });
	const done = spawnSync("bash", [resolve(import.meta.dirname, "../e2e/run.sh"), "android", join(dir, "app.apk"), join(dir, "shots")], { encoding: "utf8", env: { ...process.env, E2E_AGAIN: "", PATH: `${bin}:${process.env.PATH}` }, timeout: 25_000 });
	const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
	const kept = existsSync(join(dir, "shots/dropped/logcat.txt"));
	rmSync(dir, { recursive: true, force: true });
	return { code: done.status, out: done.stdout + done.stderr, kept, count: (what: string) => calls.filter((c) => c.startsWith(what)).length, links: new Set(calls.filter((c) => c.startsWith("maestro"))).size };
}

test("一次就过：不重来", () => {
	const r = run(["ok", "ok"]);
	assert.equal(r.code, 0, r.out);
	assert.deepEqual([r.count("stand up"), r.count("stand down"), r.count("maestro")], [1, 1, 2]);
});

test("断线：换新的测试台、重装应用，从头再走；说出来，第一遍的日志留着", () => {
	const r = run([DIED, "ok", "ok"]);
	assert.equal(r.code, 0, r.out);
	assert.deepEqual([r.count("stand up"), r.count("stand down"), r.count("adb install"), r.count("maestro")], [2, 2, 2, 3]);
	assert.equal(r.links, 2, "配对链接是新的");
	assert.match(r.out, /::warning::模拟器断线/);
	assert.equal(r.kept, true);
	// 第二段才断线也从头来，不是只补第二段
	assert.deepEqual([run(["ok", OFFLINE, "ok", "ok"]).code, run(["ok", OFFLINE, "ok", "ok"]).count("maestro")], [0, 4]);
});

test("断两次、应用闪退、断言不成立：都失败，后两种一次也不重来", () => {
	const twice = run([OFFLINE, OFFLINE, "ok"]);
	assert.deepEqual([twice.code, twice.count("maestro"), twice.count("stand down")], [1, 2, 2]);
	for (const r of [run([DIED, "ok", "ok"], CRASH), run([FALSE, "ok", "ok"]), run([DIED, "ok", "ok"], "")]) assert.deepEqual([r.code, r.count("maestro"), r.count("stand down")], [1, 1, 1], r.out);
});
