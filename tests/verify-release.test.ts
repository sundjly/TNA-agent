/**
 * 发版后核对：对着一个假的公网（注册表、镜像、Release）逐项试 —— 全对时通过，
 * 任何一处对不上或抓不到都算失败而不是跳过；另守住 release.yml 里这条线不被拆掉。
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { type Built, type Check, DESKTOP_APP, type Digest, digestOf, digestSignedBy, type Got, parseFeed, type Plan, type Ran, report, signedBy, verifyRelease, versionOf, type World } from "../scripts/verify-release.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const TAG = "v1.2.3";
const sha512 = (bytes: Buffer): string => createHash("sha512").update(bytes).digest("base64");
const digest = (bytes: Buffer): Digest => ({ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), sha512: sha512(bytes) });

const tgz = Buffer.from("the package tarball");
const app = Buffer.from("a desktop installer, pretend it is large");
// 更新包的签名和 MyGo 一样，两种：旧式的只签文件 SHA-256 的那 32 个字节；应用验的那个（signature2）连「这是什么包」一起签
const keys = generateKeyPairSync("ed25519");
const updateKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");
const signed = (file: Buffer, key = keys.privateKey): string => sign(null, createHash("sha256").update(file).digest(), key).toString("base64");
const signed2 = (file: Buffer, what: { kind?: string; target?: string; version?: string; from?: string; app?: string } = {}, key = keys.privateKey): string => {
	const { app: id = DESKTOP_APP, kind = "archive", target = "linux-amd64", version = "1.2.3", from = "" } = what;
	return sign(null, Buffer.from(`mygo-update-file-2\napp ${id}\nkind ${kind}\ntarget ${target}\nversion ${version}\nfrom ${from}\nsha256 ${createHash("sha256").update(file).digest("hex")}\n`), key).toString("base64");
};
/** 一把用完就扔的钥匙真签过的一份（`go tool mygo build` 出的 update-linux-amd64.json）：守住这里的验法和 MyGo 的签法是同一个 */
const REAL = {
	key: "jox+zMN9A0VC4bBsR/sF5sAla4hpIk/GWSOCDjs1XkM=",
	file: { app: "io.github.sundjly.tna", kind: "archive", target: "linux-amd64", version: "1.0.0-rc.2", from: "", sha256: "7c3352a223b9705df10d396c7a57d02eccbb295b878b85fbfee73cbe768695d3" },
	signature: "YC4et4KUicRuTeCGH2osTFLOqdcBgZEgfWTUMYvbowBoI4DZ1WvhSYCJMuLI6QrRWhMUZuyNiXvarLOGqJA6Ag==",
	signature2: "hc3KoB+cw8u8+pXZUjB8HTDmsbLhBbg7OtLy7Yxu0tpy0XYeGdjsG6rlcK5qM3m75mnJG4urld3+I40JtpcPBA==",
};
const INSTALLER = "tna-desktop-1.2.3-linux-x86_64.AppImage";
const ARCHIVE = "tna-desktop-1.2.3-linux-amd64.tar.gz";
const archive = Buffer.from("the app as installed, pretend it is an archive");
const feedOf = (over: object = {}): Record<string, unknown> => ({
	version: "1.2.3", date: "2026-12-27T00:00:00Z", url: `https://dl.example/${ARCHIVE}`, size: archive.length, signature: signed(archive), signature2: signed2(archive),
	appImage: { url: `https://dl.example/${INSTALLER}`, size: app.length, signature: signed(app), signature2: signed2(app, { kind: "appimage" }) }, ...over,
});
const feedText = (over: object = {}): string => JSON.stringify(feedOf(over));
const feed = Buffer.from(feedText());
const FEED = "update-linux-amd64.json";
const files: { name: string; bytes: Buffer }[] = [{ name: "tna-cli-1.2.3.tgz", bytes: tgz }, { name: INSTALLER, bytes: app }, { name: ARCHIVE, bytes: archive }, { name: FEED, bytes: feed }];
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
	tag: TAG, name: "tna-cli", repo: "acme/tna", image: "ghcr.io/acme/tna:v1.2.3", platforms: ["linux/amd64", "linux/arm64"], built, npmBuiltHere: true, updateKey, deadlineMs: 60_000, retryMs: 20_000, ...over,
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
		assert.deepEqual((await failures(release({ assets: [asset("tna-cli-1.2.3.tgz", tgz.length)] })))[0], `Release｜Release 上没有 ${INSTALLER}`);
		assert.deepEqual((await failures(release({ assets: built.map((b) => ({ ...asset(b.name, b.size), state: b.name.endsWith(".tgz") ? "starter" : "uploaded" })) })))[0], "Release｜这些文件没传完：tna-cli-1.2.3.tgz");
		assert.deepEqual((await failures((f) => f.pages.set("https://dl.example/tna-cli-1.2.3.tgz", Buffer.from("truncated"))))[0], "Release｜tna-cli-1.2.3.tgz 下载回来 9 字节，构建出来的是 19 字节");
		const flipped = Buffer.from(tgz);
		flipped[0] = flipped[0]! ^ 1;
		assert.deepEqual((await failures((f) => f.pages.set("https://dl.example/tna-cli-1.2.3.tgz", flipped)))[0], "Release｜tna-cli-1.2.3.tgz 下载回来的内容和构建出来的不一样");
		// 产物目录是空的：没有东西可比，两处都要报，不能当成「零个文件全对上」
		assert.deepEqual(await failures(() => {}, { built: [] }), ["npm｜构建产物里应该正好有一个 .tgz，现在有 0 个", "Release｜构建产物目录是空的：没有东西可核对"]);
	});

	test("更新源：版本不对、指向的更新包不在、大小不对、签名验不过；没有桌面包或没配密钥时写明而不是装作核对过", async () => {
		const withFeed = (text: string) => (f: Fake) => f.pages.set(`https://dl.example/${FEED}`, Buffer.from(text));
		const feedOnly = async (text: string, over: Partial<Plan> = {}) => (await failures(withFeed(text), over)).filter((line) => line.startsWith("更新源"));
		assert.deepEqual(await feedOnly(feedText({ version: "1.2.2" })), [`更新源｜${FEED} 写的版本是 1.2.2`]);
		assert.deepEqual(await feedOnly(feedText({ url: "https://dl.example/tna-desktop-9.9.9-linux-amd64.tar.gz" })), [`更新源｜${FEED} 指向的 tna-desktop-9.9.9-linux-amd64.tar.gz 不在 Release 上`]);
		assert.deepEqual(await feedOnly(feedText({ size: archive.length * 2 })), [`更新源｜${ARCHIVE} 有 ${archive.length} 字节，${FEED} 写的是 ${archive.length * 2}`]);
		// 应用验的是 signature2：签的是别的内容、用别人的钥匙签的、干脆没有，都不行
		const bad = (name: string, kind = "archive") => [`更新源｜${name} 的签名用应用里带的公钥验不过（按 linux-amd64 的 ${kind} 验）`];
		assert.deepEqual(await feedOnly(feedText({ signature2: signed2(app) })), bad(ARCHIVE));
		assert.deepEqual(await feedOnly(feedText({ signature2: signed2(archive, {}, generateKeyPairSync("ed25519").privateKey) })), bad(ARCHIVE));
		assert.deepEqual(await feedOnly(feedText({ signature2: undefined })), [`更新源｜${FEED} 里 ${ARCHIVE} 没有 signature2：装着的应用不认这样的更新`]);
		// 内容对、钥匙也对，但签的是「别的东西」：旧版的、别的平台的、别的应用的、冒充整包的 AppImage
		for (const what of [{ version: "1.2.2" }, { target: "linux-arm64" }, { app: "com.example.other" }, { kind: "appimage" }, { from: "1.2.2" }]) {
			assert.deepEqual(await feedOnly(feedText({ signature2: signed2(archive, what) })), bad(ARCHIVE), JSON.stringify(what));
		}
		// 旧式签名只有 MyGo 打下一版的增量包时看，也得对
		assert.deepEqual(await feedOnly(feedText({ signature: signed(app) })), [`更新源｜${ARCHIVE} 的旧式签名验不过：下一版打不出增量包`]);
		// AppImage 和增量包也都要验，各按各的种类
		const image = { url: `https://dl.example/${INSTALLER}`, size: app.length, signature: signed(app) };
		assert.deepEqual(await feedOnly(feedText({ appImage: { ...image, signature2: signed2(app) } })), bad(INSTALLER, "appimage"));
		assert.deepEqual(await feedOnly(feedText({ deltas: [{ from: "1.2.2", ...image, signature2: signed2(app, { kind: "delta", from: "1.2.1" }) }] })), bad(INSTALLER, "delta"));
		assert.deepEqual(await feedOnly(feedText({ deltas: [{ from: "1.2.2", ...image }] })), [`更新源｜${FEED} 里 ${INSTALLER} 没有 signature2：装着的应用不认这样的更新`]);
		assert.deepEqual(await feedOnly(feedText({ deltas: [{ from: "1.2.2", ...image, signature2: signed2(app, { kind: "delta", from: "1.2.2" }) }] })), []);
		assert.deepEqual(await feedOnly("{\"version\":\"1.2.3\"}"), [`更新源｜${FEED} 里一个更新包都没列`]);
		// 清单在，仓库里却没有公钥：没法验，不能当成验过
		assert.deepEqual(await feedOnly(feedText(), { updateKey: undefined }), ["更新源｜Release 上有更新源，仓库里却没有验签用的公钥 apps/desktop/mygo-update.pub"]);

		const api = "https://api.github.com/repos/acme/tna/releases/tags/v1.2.3";
		const only = (kept: Built[]) => (f: Fake) => f.pages.set(api, Buffer.from(JSON.stringify({ tag_name: TAG, draft: false, prerelease: false, assets: kept.map((b) => asset(b.name, b.size)) })));
		const cliOnly = [built[0]!];
		const checks = await verifyRelease(plan({ built: cliOnly }), fake(only(cliOnly)).world);
		assert.deepEqual(failedOf(checks), []);
		assert.match(checks.at(-1)!.note!, /没有更新源/);
		// 构建出了更新源却没挂上去：这是漏传，不是「这一版不带」
		assert.deepEqual((await failures(only(cliOnly))).filter((line) => line.startsWith("更新源")), ["更新源｜构建出了更新源，Release 上却一份都没有"]);
		// 有安装包、没有更新源：没配密钥就写明；应用里带着公钥就是漏了，装出去的应用收不到这一版
		const noFeed = built.filter((b) => b.name !== FEED);
		const unsigned = await verifyRelease(plan({ built: noFeed, updateKey: undefined }), fake(only(noFeed)).world);
		assert.deepEqual(failedOf(unsigned), []);
		assert.match(unsigned.at(-1)!.note!, /没配更新密钥/);
		assert.deepEqual(await failures(only(noFeed), { built: noFeed }), ["更新源｜应用里带着更新公钥，Release 上却没有更新源：装出去的应用收不到这一版"]);
	});

	test("抓不到算失败，不算跳过", async () => {
		const down = (url: string) => (f: Fake) => f.pages.set(url, new Error("fetch failed"));
		assert.deepEqual(await failures(down("https://registry.npmjs.org/tna-cli/1.2.3")), ["npm｜fetch failed"]);
		assert.deepEqual(await failures(down("https://api.github.com/repos/acme/tna/releases/tags/v1.2.3")), ["Release｜fetch failed", "更新源｜fetch failed"]);
		assert.deepEqual(await failures(down(`https://dl.example/${INSTALLER}`)), ["Release｜fetch failed", "更新源｜fetch failed"]);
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
		const installer = `https://dl.example/${INSTALLER}`;
		assert.equal(state.calls.filter((url) => url === installer).length, 1, "Release 和更新源两项都要这个文件，应该共用一次下载");
		async function* pieces() {
			yield app.subarray(0, 7);
			yield app.subarray(7);
		}
		assert.deepEqual(await digestOf(pieces()), digest(app));
	});

	test("更新源的写法：整包、AppImage、增量包都算；不是 JSON 就当一个都没列", () => {
		assert.deepEqual(parseFeed(JSON.stringify({ version: "1.2.3", notes: "x", url: "https://x/a.tar.gz", size: 10, signature: "AAA=", signature2: "ZZZ=", appImage: { url: "https://x/a.AppImage", size: 20, signature: "BBB=", signature2: "YYY=" }, deltas: [{ from: "1.2.2", url: "https://x/a.delta", size: 3, signature: "CCC=" }], previous: [{ version: "1.2.2", url: "https://x/old.tar.gz", size: 9, signature: "DDD=" }] })), {
			version: "1.2.3", files: [
				{ kind: "archive", from: "", url: "https://x/a.tar.gz", size: 10, signature: "AAA=", signature2: "ZZZ=" },
				{ kind: "appimage", from: "", url: "https://x/a.AppImage", size: 20, signature: "BBB=", signature2: "YYY=" },
				{ kind: "delta", from: "1.2.2", url: "https://x/a.delta", size: 3, signature: "CCC=", signature2: "" },
			],
		});
		assert.deepEqual(parseFeed("nothing here"), { files: [] });
		assert.deepEqual(parseFeed("null"), { files: [] });
		assert.equal(versionOf("v1.0.0-rc.1"), "1.0.0-rc.1");
	});

	test("验签和 MyGo 是一个算法：它签出来的，这里验得过", () => {
		// 真用 `go tool mygo build` 签过的一份：公钥、文件是什么、清单里的 signature2 和 signature
		assert.equal(signedBy(REAL.key, REAL.file, REAL.signature2), true);
		assert.equal(signedBy(REAL.key, { ...REAL.file, sha256: REAL.file.sha256.replace(/^./, (c) => (c === "0" ? "1" : "0")) }, REAL.signature2), false);
		assert.equal(signedBy(REAL.key, { ...REAL.file, target: "linux-arm64" }, REAL.signature2), false);
		assert.equal(signedBy(REAL.key, REAL.file, REAL.signature), false);
		assert.equal(signedBy("not a key", REAL.file, REAL.signature2), false);
		assert.equal(digestSignedBy(REAL.key, REAL.file.sha256, REAL.signature), true);
		assert.equal(digestSignedBy(REAL.key, REAL.file.sha256, REAL.signature2), false);
		// 签名里写的应用标识就是打包配置里的那个
		assert.ok(readFileSync(join(REPO, "apps/desktop/mygo.config.ts"), "utf8").includes(`identifier: "${DESKTOP_APP}"`));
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
