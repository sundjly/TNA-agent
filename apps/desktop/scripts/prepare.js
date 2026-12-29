/**
 * 把应用要带的东西放进 resources/：
 *   server/                    编译好的 TNA 服务端和它的两个依赖
 *   <系统>-<架构>/runtime/node  跑它的 Node（macOS 与 Linux；Windows 上服务端在 WSL 里跑，用那边的）
 * 应用装好就能用，不要求人先装 Node。
 *
 * 用法：node scripts/prepare.js [--runtime=darwin-arm64,darwin-amd64 | --runtime=all | --runtime=none]
 * 不写 --runtime 就只下这台电脑用的那一份。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dirname, "..");
const root = resolve(here, "../..");
const out = join(here, "resources/server");

/** 自带的 Node：版本和各平台压缩包的 SHA-256 钉死在这里，出处是 https://nodejs.org/dist/v<版本>/SHASUMS256.txt。升级时两样一起改 */
const NODE = "22.24.0";
const RUNTIMES = {
	"darwin-arm64": { name: "darwin-arm64", sha256: "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b" },
	"darwin-amd64": { name: "darwin-x64", sha256: "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741" },
	"linux-amd64": { name: "linux-x64", sha256: "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463" },
	"linux-arm64": { name: "linux-arm64", sha256: "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85" },
};

rmSync(out, { recursive: true, force: true });
execFileSync(process.execPath, [join(root, "scripts/build-package.ts"), out], { cwd: root, stdio: "inherit" });
for (const name of ["yaml", "ws"]) cpSync(join(root, "node_modules", name), join(out, "node_modules", name), { recursive: true });

// 应用的版本就是服务端的版本，只在根目录的 package.json 里改一处
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const file = join(here, "package.json");
const pkg = readFileSync(file, "utf8");
if (JSON.parse(pkg).version !== version) writeFileSync(file, pkg.replace(/"version": "[^"]*"/, `"version": "${version}"`));

async function runtime(target) {
	const known = RUNTIMES[target];
	if (!known) throw new Error(`没有 ${target} 的 Node；认得的是 ${Object.keys(RUNTIMES).join("、")}`);
	const dir = join(here, "resources", target, "runtime");
	const stamp = join(dir, ".version");
	if (existsSync(join(dir, "node")) && existsSync(stamp) && readFileSync(stamp, "utf8") === `${NODE} ${known.sha256}`) return;
	const base = `node-v${NODE}-${known.name}`;
	const cache = join(here, "build/cache");
	const archive = join(cache, `${base}.tar.gz`);
	mkdirSync(cache, { recursive: true });
	const sum = () => createHash("sha256").update(readFileSync(archive)).digest("hex");
	if (!existsSync(archive) || sum() !== known.sha256) {
		const url = `https://nodejs.org/dist/v${NODE}/${base}.tar.gz`;
		console.log(`下载 ${url}`);
		const res = await fetch(url);
		if (!res.ok) throw new Error(`${url} → ${res.status}`);
		writeFileSync(`${archive}.part`, Buffer.from(await res.arrayBuffer()));
		renameSync(`${archive}.part`, archive);
	}
	// 核不上就不用：宁可构建失败，也不把来路不明的程序装进应用
	if (sum() !== known.sha256) {
		rmSync(archive, { force: true });
		throw new Error(`${base}.tar.gz 的 SHA-256 对不上`);
	}
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	// 只要程序本身和它的许可证
	execFileSync("tar", ["-xzf", archive, "-C", dir, "--strip-components=1", `${base}/LICENSE`], { stdio: "inherit" });
	execFileSync("tar", ["-xzf", archive, "-C", dir, "--strip-components=2", `${base}/bin/node`], { stdio: "inherit" });
	chmodSync(join(dir, "node"), 0o755);
	writeFileSync(stamp, `${NODE} ${known.sha256}`);
	console.log(`resources/${target}/runtime/node：Node ${NODE}`);
}

const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
const asked = process.argv.find((a) => a.startsWith("--runtime="))?.slice("--runtime=".length);
const targets = asked === undefined ? (process.platform === "win32" ? [] : [`${process.platform}-${arch}`]) : asked === "none" ? [] : asked === "all" ? Object.keys(RUNTIMES) : asked.split(",").filter(Boolean);
for (const target of targets) await runtime(target);
