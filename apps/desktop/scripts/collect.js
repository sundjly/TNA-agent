/**
 * 把要挂到 Release 上的文件从 out/<系统>-<架构>/ 收到 out/release/：
 *   安装包        .dmg、-setup-*.exe、.deb、.AppImage
 *   自动更新用的   update-<系统>-<架构>.json，和它指向的整包、增量包（配了更新密钥才有）
 * 别的（裸的可执行文件、图标、安装脚本）不发。
 *
 * 用法：node scripts/collect.js [--release] [out 目录]
 * --release：仓库里有更新公钥（mygo-update.pub）却没打出更新清单就失败 —— 那样发出去，装着旧版的人永远收不到这一版。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const INSTALLER = /\.dmg$|-setup-[^/]*\.exe$|\.deb$|\.AppImage$/;
const PLATFORM = /^(darwin|windows|linux)-[a-z0-9]+$/;

/** Release 上的文件名只留字母、数字和 . _ -：GitHub 会把别的字符悄悄换掉，名字就和构建出来的对不上了。预发布版 .deb 里的 ~ 就是这样 */
export const published = (name) => name.replace(/[^A-Za-z0-9._-]/g, "-");

/** 清单里写的每个文件名：整包、AppImage、增量包 */
function listed(manifest) {
	const feed = JSON.parse(readFileSync(manifest, "utf8"));
	return [feed, feed.appImage, ...(feed.deltas ?? [])].filter((f) => typeof f?.url === "string").map((f) => decodeURIComponent(f.url.split(/[?#]/)[0].split("/").at(-1)));
}

/** 返回收了哪些文件（发布时的名字）。release 为真时按发版的要求查 */
export function collect(out, { release = false, hasKey = false } = {}) {
	const dest = join(out, "release");
	rmSync(dest, { recursive: true, force: true });
	mkdirSync(dest, { recursive: true });
	const names = [];
	const platforms = readdirSync(out, { withFileTypes: true }).filter((e) => e.isDirectory() && PLATFORM.test(e.name)).map((e) => e.name).sort();
	if (!platforms.length) throw new Error(`${out} 里没有构建产物：先跑 go tool mygo build`);
	for (const platform of platforms) {
		const dir = join(out, platform);
		const files = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
		const installers = files.filter((name) => INSTALLER.test(name));
		if (!installers.length) throw new Error(`${platform} 没有打出安装包`);
		const manifest = `update-${platform}.json`;
		const updates = files.includes(manifest) ? [manifest, ...listed(join(dir, manifest))] : [];
		if (release && hasKey && !updates.length) throw new Error(`${platform} 没有更新清单：应用里带着更新公钥，发版时要给 MYGO_UPDATER_PRIVATE_KEY`);
		for (const name of new Set([...installers, ...updates])) {
			// 清单指向的文件不在：发出去就是一个下不到的更新
			if (!files.includes(name)) throw new Error(`${manifest} 指向的 ${name} 没有打出来`);
			// 清单里写死了地址，改名会让应用下不到
			if (updates.includes(name) && published(name) !== name) throw new Error(`${name} 这个名字挂到 Release 上会被改掉，更新清单就指空了`);
			if (names.includes(published(name))) throw new Error(`两个平台都有 ${published(name)}`);
			copyFileSync(join(dir, name), join(dest, published(name)));
			names.push(published(name));
		}
	}
	return names;
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
	const args = process.argv.slice(2);
	const release = args.includes("--release");
	const here = resolve(import.meta.dirname, "..");
	const out = resolve(args.find((a) => !a.startsWith("--")) ?? join(here, "out"));
	for (const name of collect(out, { release, hasKey: existsSync(join(here, "mygo-update.pub")) })) console.log(`out/release/${name}`);
}
