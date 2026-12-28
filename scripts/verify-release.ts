/**
 * 发版之后从公网再核对一遍：`node scripts/verify-release.ts v1.2.3 --built <构建产物目录> [选项]`。
 * CI 绿灯只说明构建成了；这里像一个陌生人那样去装、去拉、去下载，对得上才算发出去了。
 *
 *   npm      注册表上有这个版本；它给的包和它声明的校验和一致，和这次构建的包是同一个文件；空目录里 npx 跑得起来
 *   镜像     不登录拉得到，--version 是这个版本，声明的平台都在
 *   Release  存在、不是草稿；构建产物目录里的每个文件都挂在上面，匿名下载回来逐字节一样
 *   更新源   Release 上每份 latest*.yml 写的版本对，它指向的安装包都在，大小和校验和对得上
 *
 * 两条从别人的缺口里学来的规矩：要核对的清单从构建产物和更新源自己推出来，不写死；
 * 抓不到算失败，不算跳过。注册表和 CDN 有传播延迟，所以每一项在期限内重试。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export interface Got { status: number; body: Buffer }
export interface Ran { code: number; out: string }
/** 一个文件的指纹：sha256 写成十六进制，sha512 写成 base64（npm 和更新源都这么写） */
export interface Digest { size: number; sha256: string; sha512: string }
export interface World {
	/** GET 一份小东西（元数据、更新源）；连不上就抛 */
	get(url: string, headers?: Record<string, string>): Promise<Got>;
	/** 匿名下载一个可能很大的文件，边下边算，不留在内存里 */
	digest(url: string): Promise<{ status: number } & Digest>;
	/** 在空目录里跑一条命令 */
	run(command: string, args: string[]): Promise<Ran>;
	sleep(ms: number): Promise<void>;
}
export interface Built extends Digest { name: string }
export interface Plan {
	tag: string;
	/** npm 包名 */
	name: string;
	/** owner/repo */
	repo: string;
	/** ghcr.io/owner/tna:v1.2.3 */
	image: string;
	/** 镜像应该有的平台，如 linux/amd64 */
	platforms: string[];
	/** 这次流水线打出来、挂到 Release 上的文件 */
	built: Built[];
	/** npm 上的包是不是这次流水线发的；手动首发过的版本不是 */
	npmBuiltHere: boolean;
	/** 读 Release 元数据用的令牌：匿名每小时只有 60 次。下载安装包永远匿名 */
	token?: string;
	deadlineMs: number;
	retryMs: number;
}
export interface Check { name: string; ok: boolean; detail: string; /** 没法核对、但也不算失败的那一种，单独写出来 */ note?: string }

/** 边读边算两种校验和 */
export async function digestOf(chunks: AsyncIterable<Uint8Array>): Promise<Digest> {
	const [a, b] = [createHash("sha256"), createHash("sha512")];
	let size = 0;
	for await (const chunk of chunks) {
		a.update(chunk);
		b.update(chunk);
		size += chunk.length;
	}
	return { size, sha256: a.digest("hex"), sha512: b.digest("base64") };
}
export const versionOf = (tag: string): string => tag.replace(/^v/, "");

class Mismatch extends Error {}
const must = (ok: boolean, message: string): void => {
	if (!ok) throw new Mismatch(message);
};

async function fetched(world: World, url: string, headers?: Record<string, string>): Promise<Buffer> {
	const got = await world.get(url, headers);
	must(got.status === 200, `GET ${url} 返回 ${got.status}`);
	return got.body;
}

/** electron-builder 写的更新源：只取版本和 files 里的每一项，别的不看 */
export function parseFeed(text: string): { version?: string; files: { url: string; sha512: string; size: number }[] } {
	const unquote = (value: string): string => value.trim().replace(/^(['"])(.*)\1$/, "$2");
	const version = /^version:\s*(.+)$/m.exec(text)?.[1];
	const files = [...text.matchAll(/^\s*-\s*url:\s*(.+)$/gm)].map((m) => {
		// 一项到下一个 `- ` 或者下一个顶格的键为止
		const rest = text.slice(m.index + m[0].length).split(/^\s*-\s|^\S/m)[0] ?? "";
		return { url: unquote(m[1]!), sha512: unquote(/^\s*sha512:\s*(.+)$/m.exec(rest)?.[1] ?? ""), size: Number(/^\s*size:\s*(\d+)\s*$/m.exec(rest)?.[1] ?? Number.NaN) };
	});
	return { ...(version === undefined ? {} : { version: unquote(version) }), files };
}

type Step = { name: string; run: () => Promise<{ detail: string; note?: string }> };

function steps(plan: Plan, world: World): Step[] {
	const version = versionOf(plan.tag);
	const tarballs = plan.built.filter((f) => f.name.endsWith(".tgz"));
	/** 下成功过的不再下：Release 和更新源两项会碰到同一个安装包，重试时也不必从头来 */
	const seen = new Map<string, Digest>();
	const download = async (url: string): Promise<Digest> => {
		const had = seen.get(url);
		if (had) return had;
		const { status, ...digest } = await world.digest(url);
		must(status === 200, `GET ${url} 返回 ${status}`);
		seen.set(url, digest);
		return digest;
	};

	const npm: Step = {
		name: `npm：${plan.name}@${version}`,
		run: async () => {
			const meta = JSON.parse((await fetched(world, `https://registry.npmjs.org/${plan.name}/${version}`)).toString("utf8")) as { version?: string; dist?: { integrity?: string; tarball?: string } };
			must(meta.version === version, `注册表给的版本是 ${meta.version}`);
			const integrity = meta.dist?.integrity ?? "";
			must(integrity.startsWith("sha512-") && typeof meta.dist?.tarball === "string", "注册表没有给 sha512 校验和或下载地址");
			must(`sha512-${(await download(meta.dist!.tarball!)).sha512}` === integrity, "注册表给的包和它声明的校验和不一致");
			// 不写版本号的 npx 拿的是 latest：正式版发出去之后 latest 就得是它。预发布版由流水线发到 next，手动发的不管
			const stable = !version.includes("-");
			if (stable || plan.npmBuiltHere) {
				const tags = JSON.parse((await fetched(world, `https://registry.npmjs.org/-/package/${plan.name}/dist-tags`)).toString("utf8")) as Record<string, string>;
				const tag = stable ? "latest" : "next";
				must(tags[tag] === version, `npm 的 ${tag} 指向 ${tags[tag] ?? "空"}，不是 ${version}`);
			}
			if (!plan.npmBuiltHere) return { detail: "版本在，包与声明的校验和一致", note: "这一版之前已经在 npm 上，不是这次流水线发的：没法和这次的构建产物比对" };
			must(tarballs.length === 1, `构建产物里应该正好有一个 .tgz，现在有 ${tarballs.length} 个`);
			must(`sha512-${tarballs[0]!.sha512}` === integrity, `npm 上的包和这次构建的 ${tarballs[0]!.name} 不是同一个文件`);
			return { detail: "版本在，和这次构建的包是同一个文件" };
		},
	};
	const npx: Step = {
		name: `npx：空目录里运行 ${plan.name}@${version}`,
		run: async () => {
			const ran = await world.run("npx", ["-y", `${plan.name}@${version}`, "--version"]);
			must(ran.code === 0, `退出码 ${ran.code}：${ran.out.trim().split("\n").at(-1) ?? ""}`);
			must(ran.out.trim().split("\n").at(-1) === version, `--version 输出的是 ${JSON.stringify(ran.out.trim())}`);
			return { detail: `--version 是 ${version}` };
		},
	};
	const image: Step = {
		name: `镜像：${plan.image}`,
		run: async () => {
			const ran = await world.run("docker", ["run", "--rm", "--pull", "always", plan.image, "--version"]);
			must(ran.code === 0, `不登录拉不到或跑不起来（退出码 ${ran.code}）：${ran.out.trim().split("\n").at(-1) ?? ""}`);
			must(ran.out.trim().split("\n").at(-1) === version, `--version 输出的是 ${JSON.stringify(ran.out.trim().split("\n").at(-1))}`);
			if (!plan.platforms.length) return { detail: `--version 是 ${version}` };
			const inspected = await world.run("docker", ["manifest", "inspect", plan.image]);
			must(inspected.code === 0, `读不到镜像清单（退出码 ${inspected.code}）`);
			const manifest = JSON.parse(inspected.out) as { manifests?: { platform?: { os?: string; architecture?: string } }[] };
			const have = new Set((manifest.manifests ?? []).map((m) => `${m.platform?.os}/${m.platform?.architecture}`));
			const missing = plan.platforms.filter((p) => !have.has(p));
			must(missing.length === 0, `缺这些平台：${missing.join("、")}`);
			return { detail: `--version 是 ${version}，平台 ${plan.platforms.join("、")} 都在` };
		},
	};
	const release: Step = {
		name: `Release：${plan.repo} ${plan.tag}`,
		run: async () => {
			const assets = await releaseAssets(plan, world);
			must(plan.built.length > 0, "构建产物目录是空的：没有东西可核对");
			for (const file of plan.built) {
				const asset = assets.get(file.name);
				must(asset !== undefined, `Release 上没有 ${file.name}`);
				const got = await download(asset!.url);
				must(got.size === file.size, `${file.name} 下载回来 ${got.size} 字节，构建出来的是 ${file.size} 字节`);
				must(got.sha256 === file.sha256, `${file.name} 下载回来的内容和构建出来的不一样`);
			}
			return { detail: `${plan.built.length} 个文件都在，匿名下载回来逐字节一样` };
		},
	};
	const feeds: Step = {
		name: "更新源：latest*.yml",
		run: async () => {
			const assets = await releaseAssets(plan, world);
			const names = [...assets.keys()].filter((name) => /^latest.*\.yml$/.test(name)).sort();
			if (!names.length) {
				must(!plan.built.some((f) => /^latest.*\.yml$/.test(f.name)), "构建出了更新源，Release 上却一份都没有");
				return { detail: "这一版没有桌面安装包", note: "Release 上没有更新源：桌面应用没打出来，或者这一版不带" };
			}
			let count = 0;
			for (const name of names) {
				const feed = parseFeed((await fetched(world, assets.get(name)!.url)).toString("utf8"));
				must(feed.version === version, `${name} 写的版本是 ${feed.version}`);
				must(feed.files.length > 0, `${name} 里一个安装包都没列`);
				for (const file of feed.files) {
					const asset = assets.get(file.url);
					must(asset !== undefined, `${name} 指向的 ${file.url} 不在 Release 上`);
					const got = await download(asset!.url);
					must(got.size === file.size, `${file.url} 有 ${got.size} 字节，${name} 写的是 ${file.size}`);
					must(got.sha512 === file.sha512, `${file.url} 的校验和与 ${name} 写的不一样`);
					count += 1;
				}
			}
			return { detail: `${names.length} 份更新源，指向的 ${count} 个安装包都在，大小和校验和对得上` };
		},
	};
	return [npm, npx, image, release, feeds];
}

async function releaseAssets(plan: Plan, world: World): Promise<Map<string, { url: string; size: number }>> {
	const headers = { accept: "application/vnd.github+json", "user-agent": "verify-release", ...(plan.token ? { authorization: `Bearer ${plan.token}` } : {}) };
	const found = JSON.parse((await fetched(world, `https://api.github.com/repos/${plan.repo}/releases/tags/${plan.tag}`, headers)).toString("utf8")) as {
		tag_name?: string; draft?: boolean; prerelease?: boolean; assets?: { name: string; size: number; state?: string; browser_download_url: string }[];
	};
	must(found.tag_name === plan.tag, `Release 的标签是 ${found.tag_name}`);
	must(found.draft === false, "Release 还是草稿，别人看不到");
	must(found.prerelease === plan.tag.includes("-"), `Release 的「预发布」标记是 ${found.prerelease}，按版本号应该是 ${plan.tag.includes("-")}`);
	const assets = found.assets ?? [];
	const unfinished = assets.filter((a) => a.state !== undefined && a.state !== "uploaded").map((a) => a.name);
	must(unfinished.length === 0, `这些文件没传完：${unfinished.join("、")}`);
	return new Map(assets.map((a) => [a.name, { url: a.browser_download_url, size: a.size }]));
}

/**
 * 逐项核对；失败了就等一会儿重试，连不上和对不上一样算失败。
 * 期限是整次核对一共肯等多久，只算等待：下载几个 G 的安装包花掉的时间不占它。
 */
export async function verifyRelease(plan: Plan, world: World): Promise<Check[]> {
	let waited = 0;
	const out: Check[] = [];
	for (const step of steps(plan, world)) {
		for (;;) {
			try {
				out.push({ name: step.name, ok: true, ...(await step.run()) });
				break;
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				if (waited + plan.retryMs > plan.deadlineMs) {
					out.push({ name: step.name, ok: false, detail });
					break;
				}
				await world.sleep(plan.retryMs);
				waited += plan.retryMs;
			}
		}
	}
	return out;
}

export function report(tag: string, checks: readonly Check[]): string {
	const failed = checks.filter((c) => !c.ok).length;
	return [
		`### 发版后核对 ${tag}：${failed ? `${failed} 项没对上` : "全部对上"}`,
		"",
		"| 核对什么 | 结果 | 说明 |",
		"|---|---|---|",
		...checks.map((c) => `| ${c.name} | ${c.ok ? (c.note ? "没法比" : "对上了") : "没对上"} | ${(c.note ?? c.detail).replaceAll("|", "\\|")} |`),
		"",
	].join("\n");
}

function realWorld(scratch: string): World {
	return {
		get: async (url, headers) => {
			const res = await fetch(url, { ...(headers ? { headers } : {}), redirect: "follow", signal: AbortSignal.timeout(120_000) });
			return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
		},
		digest: async (url) => {
			// 安装包有几百兆：给足时间，但不无限等
			const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(900_000) });
			if (res.status !== 200 || !res.body) return { status: res.status === 200 ? 502 : res.status, size: 0, sha256: "", sha512: "" };
			return { status: 200, ...(await digestOf(res.body)) };
		},
		run: (command, args) => new Promise((done) => {
			execFile(command, args, { cwd: scratch, encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, npm_config_update_notifier: "false" } }, (err, stdout, stderr) => {
				const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
				done({ code, out: code === 0 ? stdout : `${stdout}\n${stderr}\n${err?.message ?? ""}` });
			});
		}),
		sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
	};
}

async function main(): Promise<number> {
	const root = resolve(import.meta.dirname, "..");
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			built: { type: "string" }, repo: { type: "string" }, image: { type: "string" }, platforms: { type: "string", default: "" },
			"npm-built-here": { type: "boolean", default: false }, deadline: { type: "string", default: "600" },
		},
	});
	const tag = positionals[0];
	const repo = values.repo ?? process.env.GITHUB_REPOSITORY;
	const deadline = Number(values.deadline);
	if (!tag || !/^v\d+\.\d+\.\d+/.test(tag) || !values.built || !repo || !Number.isFinite(deadline) || deadline < 0) {
		console.error("用法：node scripts/verify-release.ts v1.2.3 --built <构建产物目录> [--repo owner/name] [--image ghcr.io/owner/tna:v1.2.3] [--platforms linux/amd64,linux/arm64] [--npm-built-here] [--deadline 秒]");
		return 2;
	}
	const { name } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name: string };
	const dir = resolve(values.built);
	// 和发布那一步的 `find apps -type f` 一样：子目录里的也算，挂上去时只留文件名
	const built: Built[] = [];
	for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) built.push({ name: e.name, ...(await digestOf(createReadStream(join(e.parentPath, e.name)))) });
	const scratch = mkdtempSync(join(tmpdir(), "verify-release-"));
	try {
		const token = process.env.GH_TOKEN;
		const checks = await verifyRelease({
			tag, name, repo, built, npmBuiltHere: values["npm-built-here"],
			image: values.image ?? `ghcr.io/${repo.split("/")[0]!.toLowerCase()}/tna:${tag}`,
			platforms: values.platforms.split(",").map((p) => p.trim()).filter(Boolean),
			...(token ? { token } : {}), deadlineMs: deadline * 1000, retryMs: 20_000,
		}, realWorld(scratch));
		const text = report(tag, checks);
		console.log(text);
		if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
		return checks.every((c) => c.ok) ? 0 : 1;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

// 经符号链接的路径运行时两边写法不同：按真实路径比，否则什么都不核对还退出 0
if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) process.exit(await main());
