/**
 * 发版后核对：对着一个假的公网（注册表、镜像、Release）逐项试 —— 全对时通过，
 * 任何一处对不上或抓不到都算失败而不是跳过；另守住 release.yml 里这条线不被拆掉。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { type Built, type Check, type Digest, digestOf, type Got, parseFeed, type Plan, type Ran, report, verifyRelease, versionOf, type World } from "../scripts/verify-release.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const TAG = "v1.2.3";
const sha512 = (bytes: Buffer): string => createHash("sha512").update(bytes).digest("base64");
const digest = (bytes: Buffer): Digest => ({ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), sha512: sha512(bytes) });

const tgz = Buffer.from("the package tarball");
const app = Buffer.from("a desktop installer, pretend it is large");
const feedText = (version: string, file: Buffer) => `version: ${version}\nfiles:\n  - url: TNA-1.2.3.AppImage\n    sha512: ${sha512(file)}\n    size: ${file.length}\n    blockMapSize: 12\npath: TNA-1.2.3.AppImage\nsha512: ${sha512(file)}\nreleaseDate: '2026-12-27T00:00:00.000Z'\n`;
const feed = Buffer.from(feedText("1.2.3", app));
const files: { name: string; bytes: Buffer }[] = [{ name: "tna-cli-1.2.3.tgz", bytes: tgz }, { name: "TNA-1.2.3.AppImage", bytes: app }, { name: "latest-linux.yml", bytes: feed }];
const built: Built[] = files.map((f) => ({ name: f.name, ...digest(f.bytes) }));

interface Fake {
	/** 地址 → 内容；没有的返回 404，值是 Error 的抛出去 */
	pages: Map<string, Buffer | Error>;
	commands: Map<string, Ran>;
	calls: string[];
	slept: number;
}
const TAGS = "https://registry.npmjs.org/-/package/tna-cli/dist-tags";
const asset = (name: string, size: number) => ({ name, size, state: "uploaded", browser_download_url: `https://dl.example/${name}` });

function fake(change: (f: Fake) => void = () => {}): { world: World; state: Fake } {
	const json = (value: unknown) => Buffer.from(JSON.stringify(value));
	const state: Fake = {
		pages: new Map<string, Buffer | Error>([
			["https://registry.npmjs.org/tna-cli/1.2.3", json({ version: "1.2.3", dist: { integrity: `sha512-${sha512(tgz)}`, tarball: "https://registry.npmjs.org/tna-cli/-/tna-cli-1.2.3.tgz" } })],
			["https://registry.npmjs.org/tna-cli/-/tna-cli-1.2.3.tgz", tgz],
			[TAGS, json({ latest: "1.2.3", next: "1.2.0-beta.1" })],
			["https://api.github.com/repos/acme/tna/releases/tags/v1.2.3", json({ tag_name: TAG, draft: false, prerelease: false, assets: built.map((f) => asset(f.name, f.size)) })],
			...files.map((f): [string, Buffer] => [`https://dl.example/${f.name}`, f.bytes]),
		]),
		commands: new Map([
			["npx -y tna-cli@1.2.3 --version", { code: 0, out: "1.2.3\n" }],
			["docker run --rm --pull always ghcr.io/acme/tna:v1.2.3 --version", { code: 0, out: "Status: Downloaded newer image\n1.2.3\n" }],
			["docker manifest inspect ghcr.io/acme/tna:v1.2.3", { code: 0, out: JSON.stringify({ manifests: [{ platform: { os: "linux", architecture: "amd64" } }, { platform: { os: "linux", architecture: "arm64" } }, { platform: { os: "unknown", architecture: "unknown" } }] }) }],
		]),
		calls: [],
		slept: 0,
	};
	change(state);
	const world: World = {
		get: async (url): Promise<Got> => {
			state.calls.push(url);
			const page = state.pages.get(url);
			if (page instanceof Error) throw page;
			return page ? { status: 200, body: page } : { status: 404, body: Buffer.from("not found") };
		},
		digest: async (url) => {
			state.calls.push(url);
			const page = state.pages.get(url);
			if (page instanceof Error) throw page;
			return page ? { status: 200, ...digest(page) } : { status: 404, size: 0, sha256: "", sha512: "" };
		},
		run: async (command, args) => state.commands.get([command, ...args].join(" ")) ?? { code: 127, out: "command not found" },
		sleep: async () => {
			state.slept += 1;
		},
	};
	return { world, state };
}
const plan = (over: Partial<Plan> = {}): Plan => ({
	tag: TAG, name: "tna-cli", repo: "acme/tna", image: "ghcr.io/acme/tna:v1.2.3", platforms: ["linux/amd64", "linux/arm64"], built, npmBuiltHere: true, deadlineMs: 60_000, retryMs: 20_000, ...over,
});
const failedOf = (checks: Check[]): string[] => checks.filter((c) => !c.ok).map((c) => `${c.name.split("：")[0]}｜${c.detail}`);
async function failures(change: (f: Fake) => void, over: Partial<Plan> = {}): Promise<string[]> {
	return failedOf(await verifyRelease(plan(over), fake(change).world));
}

describe("核对", () => {
	test("全都对得上：五项通过，没有一项是「没法比」", async () => {
		const checks = await verifyRelease(plan(), fake().world);
		assert.deepEqual(checks.map((c) => [c.name.split("：")[0], c.ok, c.note]), [["npm", true, undefined], ["npx", true, undefined], ["镜像", true, undefined], ["Release", true, undefined], ["更新源", true, undefined]]);
		assert.match(report(TAG, checks), /全部对上/);
	});

	test("npm：版本不在、包被换过、和这次构建的不是同一个文件，都算没发成", async () => {
		assert.deepEqual(await failures((f) => f.pages.delete("https://registry.npmjs.org/tna-cli/1.2.3")), ["npm｜GET https://registry.npmjs.org/tna-cli/1.2.3 返回 404"]);
		assert.deepEqual(await failures((f) => f.pages.set("https://registry.npmjs.org/tna-cli/-/tna-cli-1.2.3.tgz", Buffer.from("swapped"))), ["npm｜注册表给的包和它声明的校验和不一致"]);
		const other = Buffer.from("built by someone else");
		const swap = (f: Fake) => {
			f.pages.set("https://registry.npmjs.org/tna-cli/1.2.3", Buffer.from(JSON.stringify({ version: "1.2.3", dist: { integrity: `sha512-${sha512(other)}`, tarball: "https://registry.npmjs.org/tna-cli/-/tna-cli-1.2.3.tgz" } })));
			f.pages.set("https://registry.npmjs.org/tna-cli/-/tna-cli-1.2.3.tgz", other);
		};
		assert.deepEqual(await failures(swap), ["npm｜npm 上的包和这次构建的 tna-cli-1.2.3.tgz 不是同一个文件"]);
		// 手动首发过的版本：比不了，但要写出来，不能悄悄算通过
		const checks = await verifyRelease(plan({ npmBuiltHere: false }), fake(swap).world);
		assert.deepEqual(failedOf(checks), []);
		assert.match(checks[0]!.note!, /不是这次流水线发的/);
		assert.match(report(TAG, checks), /没法比/);
	});

	test("npx 与镜像：跑不起来、版本不对、少一个平台", async () => {
		assert.deepEqual(await failures((f) => f.commands.set("npx -y tna-cli@1.2.3 --version", { code: 0, out: "1.2.2\n" })), ['npx｜--version 输出的是 "1.2.2"']);
		assert.deepEqual(await failures((f) => f.commands.delete("npx -y tna-cli@1.2.3 --version")), ["npx｜退出码 127：command not found"]);
		assert.deepEqual(await failures((f) => f.commands.set("docker run --rm --pull always ghcr.io/acme/tna:v1.2.3 --version", { code: 125, out: "denied: not authorized" })), ["镜像｜不登录拉不到或跑不起来（退出码 125）：denied: not authorized"]);
		assert.deepEqual(await failures((f) => f.commands.set("docker manifest inspect ghcr.io/acme/tna:v1.2.3", { code: 0, out: JSON.stringify({ manifests: [{ platform: { os: "linux", architecture: "amd64" } }] }) })), ["镜像｜缺这些平台：linux/arm64"]);
	});

	test("Release：草稿、标记不对、少文件、内容不一样、没传完", async () => {
		const api = "https://api.github.com/repos/acme/tna/releases/tags/v1.2.3";
		const release = (over: object) => (f: Fake) => f.pages.set(api, Buffer.from(JSON.stringify({ tag_name: TAG, draft: false, prerelease: false, assets: built.map((b) => asset(b.name, b.size)), ...over })));
		assert.deepEqual(await failures(release({ draft: true })), ["Release｜Release 还是草稿，别人看不到", "更新源｜Release 还是草稿，别人看不到"]);
		assert.deepEqual((await failures(release({ prerelease: true })))[0], "Release｜Release 的「预发布」标记是 true，按版本号应该是 false");
		assert.deepEqual((await failures(release({ assets: [asset("tna-cli-1.2.3.tgz", tgz.length)] })))[0], "Release｜Release 上没有 TNA-1.2.3.AppImage");
		assert.deepEqual((await failures(release({ assets: built.map((b) => ({ ...asset(b.name, b.size), state: b.name.endsWith(".tgz") ? "starter" : "uploaded" })) })))[0], "Release｜这些文件没传完：tna-cli-1.2.3.tgz");
		assert.deepEqual((await failures((f) => f.pages.set("https://dl.example/tna-cli-1.2.3.tgz", Buffer.from("truncated"))))[0], "Release｜tna-cli-1.2.3.tgz 下载回来 9 字节，构建出来的是 19 字节");
		const flipped = Buffer.from(tgz);
		flipped[0] = flipped[0]! ^ 1;
		assert.deepEqual((await failures((f) => f.pages.set("https://dl.example/tna-cli-1.2.3.tgz", flipped)))[0], "Release｜tna-cli-1.2.3.tgz 下载回来的内容和构建出来的不一样");
		// 产物目录是空的：没有东西可比，两处都要报，不能当成「零个文件全对上」
		assert.deepEqual(await failures(() => {}, { built: [] }), ["npm｜构建产物里应该正好有一个 .tgz，现在有 0 个", "Release｜构建产物目录是空的：没有东西可核对"]);
	});

	test("更新源：版本不对、指向的安装包不在、校验和不对；没有桌面包时写明而不是装作核对过", async () => {
		const withFeed = (text: string) => (f: Fake) => f.pages.set("https://dl.example/latest-linux.yml", Buffer.from(text));
		const feedOnly = async (text: string) => (await failures(withFeed(text))).filter((line) => line.startsWith("更新源"));
		assert.deepEqual(await feedOnly(feedText("1.2.2", app)), ["更新源｜latest-linux.yml 写的版本是 1.2.2"]);
		assert.deepEqual(await feedOnly(feedText("1.2.3", app).replaceAll("TNA-1.2.3.AppImage", "TNA-9.9.9.AppImage")), ["更新源｜latest-linux.yml 指向的 TNA-9.9.9.AppImage 不在 Release 上"]);
		assert.deepEqual(await feedOnly(feedText("1.2.3", Buffer.concat([app, app]))), [`更新源｜TNA-1.2.3.AppImage 有 ${app.length} 字节，latest-linux.yml 写的是 ${app.length * 2}`]);
		assert.deepEqual(await feedOnly(feedText("1.2.3", Buffer.from(app.toString().toUpperCase()))), ["更新源｜TNA-1.2.3.AppImage 的校验和与 latest-linux.yml 写的不一样"]);
		assert.deepEqual(await feedOnly("version: 1.2.3\nfiles: []\n"), ["更新源｜latest-linux.yml 里一个安装包都没列"]);

		const cliOnly = [built[0]!];
		const noApps = (f: Fake) => f.pages.set("https://api.github.com/repos/acme/tna/releases/tags/v1.2.3", Buffer.from(JSON.stringify({ tag_name: TAG, draft: false, prerelease: false, assets: cliOnly.map((b) => asset(b.name, b.size)) })));
		const checks = await verifyRelease(plan({ built: cliOnly }), fake(noApps).world);
		assert.deepEqual(failedOf(checks), []);
		assert.match(checks.at(-1)!.note!, /没有更新源/);
		// 构建出了更新源却没挂上去：这是漏传，不是「这一版不带」
		assert.deepEqual((await failures(noApps)).filter((line) => line.startsWith("更新源")), ["更新源｜构建出了更新源，Release 上却一份都没有"]);
	});

	test("抓不到算失败，不算跳过", async () => {
		const down = (url: string) => (f: Fake) => f.pages.set(url, new Error("fetch failed"));
		assert.deepEqual(await failures(down("https://registry.npmjs.org/tna-cli/1.2.3")), ["npm｜fetch failed"]);
		assert.deepEqual(await failures(down("https://api.github.com/repos/acme/tna/releases/tags/v1.2.3")), ["Release｜fetch failed", "更新源｜fetch failed"]);
		assert.deepEqual(await failures(down("https://dl.example/TNA-1.2.3.AppImage")), ["Release｜fetch failed", "更新源｜fetch failed"]);
		assert.match(report(TAG, await verifyRelease(plan(), fake(down("https://registry.npmjs.org/tna-cli/1.2.3")).world)), /1 项没对上/);
	});

	test("传播延迟：期限内等一等再试，过了期限才判失败", async () => {
		const page = "https://registry.npmjs.org/tna-cli/1.2.3";
		const late = fake();
		const ready = late.state.pages.get(page)!;
		late.state.pages.delete(page);
		const sleep = late.world.sleep;
		late.world.sleep = async (ms) => {
			await sleep(ms);
			if (late.state.slept === 2) late.state.pages.set(page, ready);
		};
		assert.deepEqual(failedOf(await verifyRelease(plan(), late.world)), []);
		assert.equal(late.state.slept, 2);

		const never = fake((f) => f.pages.delete(page));
		const checks = await verifyRelease(plan({ deadlineMs: 60_000, retryMs: 20_000 }), never.world);
		assert.deepEqual(failedOf(checks), ["npm｜GET https://registry.npmjs.org/tna-cli/1.2.3 返回 404"]);
		// 期限是整次核对一共肯等多久（只算等待）：一项把它耗光了（等了三次 20 秒），后面的各试一次，不再等
		assert.equal(never.state.slept, 3);
	});

	test("不写版本号的 npx 拿到的也得是这一版：正式版要在 latest 上，流水线发的预发布版要在 next 上", async () => {
		assert.deepEqual(await failures((f) => f.pages.set(TAGS, Buffer.from(JSON.stringify({ latest: "1.2.2" })))), ["npm｜npm 的 latest 指向 1.2.2，不是 1.2.3"]);
		assert.deepEqual(await failures((f) => f.pages.delete(TAGS)), [`npm｜GET ${TAGS} 返回 404`]);
		// 预发布版：自己发的要在 next 上；手动发的（放在哪个标签由人定）不查
		const pre = (tags: Record<string, string>) => (f: Fake) => {
			f.pages.set("https://registry.npmjs.org/tna-cli/1.2.3-rc.1", Buffer.from(JSON.stringify({ version: "1.2.3-rc.1", dist: { integrity: `sha512-${sha512(tgz)}`, tarball: "https://registry.npmjs.org/tna-cli/-/tna-cli-1.2.3.tgz" } })));
			f.pages.set(TAGS, Buffer.from(JSON.stringify(tags)));
		};
		const npmOf = async (change: (f: Fake) => void, over: Partial<Plan>) => (await verifyRelease(plan({ tag: "v1.2.3-rc.1", ...over }), fake(change).world))[0]!;
		assert.equal((await npmOf(pre({ latest: "1.2.2", next: "1.2.3-rc.1" }), {})).ok, true);
		assert.equal((await npmOf(pre({ latest: "1.2.2" }), {})).detail, "npm 的 next 指向 空，不是 1.2.3-rc.1");
		assert.equal((await npmOf(pre({ latest: "1.2.3-rc.1" }), { npmBuiltHere: false })).ok, true);
	});

	test("同一个安装包只下载一次；边读边算的校验和和一次算完的一样", async () => {
		const { world, state } = fake();
		await verifyRelease(plan(), world);
		const installer = "https://dl.example/TNA-1.2.3.AppImage";
		assert.equal(state.calls.filter((url) => url === installer).length, 1, "Release 和更新源两项都要这个文件，应该共用一次下载");
		async function* pieces() {
			yield app.subarray(0, 7);
			yield app.subarray(7);
		}
		assert.deepEqual(await digestOf(pieces()), digest(app));
	});

	test("更新源的写法：带引号、多个文件、后面还有别的键", () => {
		assert.deepEqual(parseFeed("version: '1.2.3'\nfiles:\n  - url: a.exe\n    sha512: AAA=\n    size: 10\n  - url: \"b.zip\"\n    sha512: BBB=\n    size: 20\n    isAdminRightsRequired: true\npath: a.exe\nsha512: AAA=\nsize: 999\n"), {
			version: "1.2.3", files: [{ url: "a.exe", sha512: "AAA=", size: 10 }, { url: "b.zip", sha512: "BBB=", size: 20 }],
		});
		assert.deepEqual(parseFeed("nothing here"), { files: [] });
		assert.equal(versionOf("v1.0.0-rc.1"), "1.0.0-rc.1");
	});
});

describe("release.yml 接线", () => {
	interface Step { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }
	interface Job { needs?: string[]; if?: string; steps?: Step[]; outputs?: Record<string, string>; "continue-on-error"?: boolean }
	const text = readFileSync(join(REPO, ".github/workflows/release.yml"), "utf8");
	const workflow = parse(text) as { env: Record<string, string>; jobs: Record<string, Job> };
	const verify = workflow.jobs.verify!;

	test("核对排在发布之后，对不上会让这次发版显示失败", () => {
		assert.ok(verify, "verify 任务不见了");
		assert.deepEqual(verify.needs, ["npm", "image", "github"]);
		assert.match(verify.if ?? "", /needs\.github\.result == 'success'/);
		assert.notEqual(verify["continue-on-error"], true);
		const run = verify.steps!.find((s) => s.run?.includes("scripts/verify-release.ts"));
		assert.ok(run, "要跑 scripts/verify-release.ts");
		assert.ok(!/\|\|\s*true/.test(run.run!), "不许吞掉失败");
	});

	test("要核对的清单和发布挂上去的是同一批产物，不另写名单", () => {
		const downloads = (job: Job) => job.steps!.filter((s) => s.uses?.startsWith("actions/download-artifact@")).map((s) => s.with?.name ?? s.with?.pattern);
		assert.deepEqual(downloads(verify), downloads(workflow.jobs.github!));
		assert.match(verify.steps!.find((s) => s.run?.includes("scripts/verify-release.ts"))!.run!, /--built built\b/);
	});

	test("镜像平台只写一处；npm 是不是这次发的由发布那一步说了算", () => {
		assert.equal(text.match(/linux\/amd64/g)?.length, 1, "平台写了两处，会改一处忘一处");
		assert.equal(workflow.jobs.image!.steps!.find((s) => s.uses?.startsWith("docker/build-push-action@"))!.with!.platforms, "${{ env.IMAGE_PLATFORMS }}");
		assert.match(verify.steps!.at(-1)!.run!, /--platforms "\$IMAGE_PLATFORMS"/);
		assert.equal(workflow.jobs.npm!.outputs!.published, "${{ steps.publish.outputs.published }}");
		assert.match(workflow.jobs.npm!.steps!.find((s) => s.run?.includes("npm publish"))!.run!, /npm publish[^\n]*\n\s*echo "published=true" >> "\$GITHUB_OUTPUT"/);
		assert.match(verify.steps!.at(-1)!.env!.NPM_BUILT_HERE!, /needs\.npm\.outputs\.published == 'true' && '--npm-built-here'/);
	});
});
