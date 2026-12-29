/**
 * TNA 的标志只有一处定义（scripts/tna-icons.ts），各处的图标都是它生成的副本。
 * 副本手改或者忘了重新生成，同一个产品就会在不同地方长得不一样；这份测试盯着它们对得上。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { animatedLogo, type Bitmap, digest, ICON, MANIFEST, pngFiles, staleBitmaps, staleSvg, svgFiles } from "../scripts/tna-icons.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const bytes = (path: string): Buffer => readFileSync(join(REPO, path));

/** PNG 文件头里写的宽、高和有没有透明通道 */
function pngHeader(path: string): { width: number; height: number; alpha: boolean } {
	const data = bytes(path);
	assert.equal(data.subarray(1, 4).toString("latin1"), "PNG", `${path} 不是 PNG`);
	const colorType = data.readUInt8(25);
	return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), alpha: colorType === 4 || colorType === 6 };
}

describe("TNA 标志", () => {
	test("提交的 SVG 和定义一致", () => {
		assert.deepEqual(staleSvg(), [], "跑一次 node scripts/tna-icons.ts --svg");
	});

	test("对不上的认得出来：文件不在、内容被改过都算", () => {
		const dir = mkdtempSync(join(tmpdir(), "tna-icons-"));
		try {
			const all = svgFiles().map(({ path }) => path);
			assert.deepEqual(staleSvg(dir), all, "一个文件都没有：全都算落后");
			for (const { path, text } of svgFiles()) {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), text);
			}
			assert.deepEqual(staleSvg(dir), [], "内容一致：没有落后的");
			writeFileSync(join(dir, all[0]!), `${svgFiles()[0]!.text} `);
			assert.deepEqual(staleSvg(dir), [all[0]], "多一个字符也算");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("网页、桌面欢迎页、中转首页用的是同一个图标", () => {
		for (const path of ["web/tna/icon.svg", "apps/desktop/src/ui/icon.svg", "relay/public/tna/icon.svg"]) assert.equal(bytes(path).toString("utf8"), ICON, path);
	});

	test("标志有三个零件：环、勾、点，点用的是界面里「等你」的橙色", () => {
		assert.equal(ICON.match(/<path /g)?.length, 2, "环和勾各一条路径");
		const dot = /<circle [^>]*fill="(#[0-9a-f]+)"/.exec(ICON)?.[1];
		assert.ok(dot, "要有一个点");
		assert.ok(readFileSync(join(REPO, "web/tna/app.css"), "utf8").split("\n").some((line) => line.includes("--needs:") && line.includes(dot)), `点的颜色 ${dot} 要出自 web/tna/app.css 的 --needs`);
	});

	test("位图都在，尺寸对，该不透明的不透明", () => {
		for (const { path, size, opaque } of pngFiles()) {
			const { width, height, alpha } = pngHeader(path);
			assert.deepEqual([width, height], [size, size], `${path} 的尺寸不对：跑一次 node scripts/tna-icons.ts`);
			assert.equal(alpha, !opaque, `${path} ${opaque ? "不能透明" : "要留透明"}`);
		}
	});

	test("位图跟着定义走：定义改了没重新生成、位图被手改过，都对不上清单", () => {
		assert.deepEqual(staleBitmaps(), [], "跑一次 node scripts/tna-icons.ts");
		const dir = mkdtempSync(join(tmpdir(), "tna-icons-"));
		try {
			const all = pngFiles().map(({ path }) => path);
			const [first, second] = pngFiles() as [Bitmap, Bitmap];
			assert.deepEqual(staleBitmaps(dir), all, "清单和位图都不在：全都算落后");
			for (const path of [...all, MANIFEST]) {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), bytes(path));
			}
			assert.deepEqual(staleBitmaps(dir), [], "原样拷过来：没有落后的");
			rmSync(join(dir, first.path));
			assert.deepEqual(staleBitmaps(dir), [first.path], "清单在、位图不在");
			writeFileSync(join(dir, first.path), bytes(second.path));
			assert.deepEqual(staleBitmaps(dir), [first.path], "位图被换过");
			const recorded = JSON.parse(bytes(MANIFEST).toString("utf8")) as Record<string, { source: string; file: string }>;
			writeFileSync(join(dir, first.path), bytes(first.path));
			writeFileSync(join(dir, MANIFEST), JSON.stringify({ ...recorded, [second.path]: { ...recorded[second.path], source: digest(`${second.source} `) } }));
			assert.deepEqual(staleBitmaps(dir), [second.path], "画的内容和生成时不一样了");
			writeFileSync(join(dir, MANIFEST), "{");
			assert.deepEqual(staleBitmaps(dir), all, "清单坏了：全都算落后");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("中转目录带着的位图和网页的一样", () => {
		for (const name of ["icon-192.png", "icon-512.png"]) assert.ok(bytes(`web/tna/${name}`).equals(bytes(`relay/public/tna/${name}`)), `${name}：跑一次 node scripts/sync-relay.ts`);
	});

	test("README 的动图：两份都放在最上面，不带脚本，尊重「减少动效」", () => {
		const logo = svgFiles().find(({ path }) => path === "docs/images/logo.svg");
		assert.ok(logo, "动图要在生成清单里");
		for (const readme of ["README.md", "README.zh-CN.md"]) assert.match(bytes(readme).toString("utf8").split("\n")[0]!, /^!\[[^\]]+\]\(docs\/images\/logo\.svg\)$/, `${readme} 的第一行是标志`);
		const text = animatedLogo();
		assert.doesNotMatch(text, /<script|\son\w+=|href=/i, "作为图片嵌入，不带脚本、事件和外链");
		assert.match(text, /infinite/, "循环播放");
		const still = /@media \(prefers-reduced-motion:reduce\)\{([^{}]+)\{animation:none\}\}/.exec(text);
		assert.ok(still, "系统要求减少动效时停下来");
		const animated = [...text.matchAll(/([^{}]+)\{[^{}]*animation:[\w-]+ /g)].flatMap((m) => m[1]!.split(","));
		assert.ok(animated.length > 0, "要有会动的零件");
		assert.deepEqual(animated.filter((name) => !still[1]!.split(",").includes(name)), [], "每个会动的零件都要在「减少动效」里停下");
	});
});
