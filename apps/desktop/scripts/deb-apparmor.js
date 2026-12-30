#!/usr/bin/env node
/**
 * 给打好的 .deb 加上一份 AppArmor 授权。
 *
 * 窗口用的是系统的网页引擎（WebKitGTK），它靠 bwrap 给页面进程建沙箱，bwrap 要建用户命名空间。
 * Ubuntu 24.04 起没有 AppArmor 授权的程序不让建：应用会在开第一个窗口时中止。
 * MyGo 打的 .deb 里放不了 /etc 下的文件，所以打完再补：
 *   /etc/apparmor.d/tna-desktop   授权本身（linux/tna-desktop.apparmor）
 *   DEBIAN/conffiles             它是配置文件，升级时不覆盖人改过的
 *   DEBIAN/postinst              装完当场装载，不用等重启
 *
 * 用法：node scripts/deb-apparmor.js [out 目录]。没有 Linux 的构建产物时什么都不做（macOS、Windows 上）；有却找不到 .deb 算失败。
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
export const PROFILE = "etc/apparmor.d/tna-desktop";
const POSTINST = `#!/bin/sh
set -e
# Load the AppArmor profile now, so the app works without a reboot.
if [ "$1" = configure ] && [ -d /sys/kernel/security/apparmor ] && command -v apparmor_parser >/dev/null 2>&1; then
	apparmor_parser -r -T -W /${PROFILE} >/dev/null 2>&1 || true
fi
`;

/** 给一个 .deb 补上授权；已经有了就不动。返回是不是改了。 */
export function addProfile(deb, profile = join(here, "linux/tna-desktop.apparmor")) {
	const dir = mkdtempSync(join(tmpdir(), "tna-deb-"));
	try {
		execFileSync("dpkg-deb", ["-R", deb, dir], { stdio: ["ignore", "ignore", "inherit"] });
		if (existsSync(join(dir, PROFILE))) return false;
		// 临时目录是 0700 的，它会成为包里的「./」：dpkg 装包时照着它改 / 的权限，整台机器就坏了
		chmodSync(dir, 0o755);
		const text = readFileSync(profile);
		mkdirSync(join(dir, PROFILE, ".."), { recursive: true, mode: 0o755 });
		writeFileSync(join(dir, PROFILE), text);
		// 权限写死，不跟着打包那台机器的 umask 走
		chmodSync(join(dir, PROFILE), 0o644);
		chmodSync(join(dir, "etc"), 0o755);
		chmodSync(join(dir, "etc/apparmor.d"), 0o755);
		// 配置文件只进 conffiles，不进 md5sums：人改过它不算包坏了
		appendFileSync(join(dir, "DEBIAN/conffiles"), `/${PROFILE}\n`);
		chmodSync(join(dir, "DEBIAN/conffiles"), 0o644);
		const postinst = join(dir, "DEBIAN/postinst");
		// MyGo 以后要是自己也写 postinst：两份怎么合得人来看，不在这里瞎接
		if (existsSync(postinst)) throw new Error("包里已经有 postinst 了：要把装载 AppArmor 授权那几行合进去");
		writeFileSync(postinst, POSTINST);
		chmodSync(postinst, 0o755);
		// 压缩方式和 MyGo 打的一样（gzip），老一点的 dpkg 也拆得开
		execFileSync("dpkg-deb", ["--root-owner-group", "-Zgzip", "-b", dir, deb], { stdio: ["ignore", "ignore", "inherit"] });
		return true;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** out 目录下各平台打出来的 .deb。打了 Linux 的包却一个 .deb 都没有，是出错了，不是没事可做 */
export function debsIn(out) {
	if (!existsSync(out)) return [];
	const linux = readdirSync(out, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.startsWith("linux-"));
	const debs = linux.flatMap((entry) => readdirSync(join(out, entry.name)).filter((name) => name.endsWith(".deb")).map((name) => join(out, entry.name, name)));
	if (linux.length && !debs.length) throw new Error(`${out} 里有 Linux 的构建产物，却没有 .deb`);
	return debs;
}

// 路径里有符号链接时两边写法不一样，都化成真实路径再比
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
	const debs = debsIn(resolve(process.argv[2] ?? join(here, "out")));
	for (const deb of debs) {
		try {
			console.log(`${addProfile(deb) ? "补上了" : "已经有"} AppArmor 授权：${deb}`);
		} catch (err) {
			// 没有 dpkg-deb（不在 Debian 系上打包）：这样的 .deb 在 Ubuntu 24.04 上打不开窗口，不能悄悄发出去
			console.error(`没能给 ${deb} 补上 AppArmor 授权：${err.message}`);
			process.exit(1);
		}
	}
}
