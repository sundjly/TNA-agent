/**
 * TNA 的标志只在这里定义一次：环是边界，勾是验过的结果，环上唯一的缺口里那个点是「等你」。
 * 各处的图标和 README 的动图都由它生成，结果提交在仓库里。改了标志之后跑一次：
 * `node scripts/tna-icons.ts`（位图靠无头 Chrome 截图，要有 playwright）。漏了测试会失败。
 * `--svg` 只重写 SVG，给没装 playwright 时先看个样子用；位图没跟上，测试照样会红。
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { pairs } from "./sync-relay.ts";

const root = resolve(import.meta.dirname, "..");

/** 底色、勾和环、点。点用的是界面里「等你」的橙色（`web/tna/app.css` 的 `--needs`，深色那一档） */
const INK = "#1b1b1f";
const PAPER = "#fff";
const NEEDS = "#dd9a70";

/** 64 格网上的尺寸。小尺寸版给 24 像素以下用：环更厚，点更大，缺口更宽 */
interface Geometry { outer: number; inner: number; shift: number; gap: number; dotAt: number; dot: number; vertex: readonly [number, number]; short: number; long: number; stroke: number }
const REGULAR: Geometry = { outer: 25, inner: 18.6, shift: 3, gap: 27, dotAt: 23.4, dot: 4.8, vertex: [30, 34], short: 7.5, long: 10.5, stroke: 5.6 };
const SMALL: Geometry = { outer: 26, inner: 18.6, shift: 2.2, gap: 31, dotAt: 23.6, dot: 6, vertex: [30, 34.5], short: 7, long: 9.5, stroke: 7 };

const CENTER = 32;
/** 缺口、点、勾的长笔都在这条轴上：从正中指向右上 */
const AXIS = -45;
const n = (value: number): string => String(Number(value.toFixed(2)));
const rad = (degrees: number): number => (degrees * Math.PI) / 180;

/** 月牙形的环：外圆在正中，内圆沿轴偏一点，所以左下厚、缺口两端薄；两端收成圆头 */
function ringPath(g: Geometry): string {
	const ix = CENTER + g.shift * Math.cos(rad(AXIS));
	const iy = CENTER + g.shift * Math.sin(rad(AXIS));
	const outerAt = (a: number): [number, number] => [CENTER + g.outer * Math.cos(rad(a)), CENTER + g.outer * Math.sin(rad(a))];
	/** 从正中沿角度 a 出发，碰到内圆的那一点，以及它离正中多远 */
	const innerAt = (a: number): [number, number, number] => {
		const ux = Math.cos(rad(a));
		const uy = Math.sin(rad(a));
		const b = (CENTER - ix) * ux + (CENTER - iy) * uy;
		const t = -b + Math.sqrt(b * b - ((CENTER - ix) ** 2 + (CENTER - iy) ** 2 - g.inner ** 2));
		return [CENTER + t * ux, CENTER + t * uy, t];
	};
	const from = AXIS + g.gap;
	const to = AXIS - g.gap;
	const [o1, o2, i1, i2] = [outerAt(from), outerAt(to), innerAt(from), innerAt(to)];
	const cap = (inner: [number, number, number]): string => n((g.outer - inner[2]) / 2);
	return `M${n(o1[0])} ${n(o1[1])}A${g.outer} ${g.outer} 0 1 1 ${n(o2[0])} ${n(o2[1])}A${cap(i2)} ${cap(i2)} 0 0 1 ${n(i2[0])} ${n(i2[1])}A${g.inner} ${g.inner} 0 1 0 ${n(i1[0])} ${n(i1[1])}A${cap(i1)} ${cap(i1)} 0 0 1 ${n(o1[0])} ${n(o1[1])}Z`;
}
const checkPath = (g: Geometry): string => `M${n(g.vertex[0] - g.short)} ${n(g.vertex[1] - g.short)}L${g.vertex[0]} ${g.vertex[1]}L${n(g.vertex[0] + g.long)} ${n(g.vertex[1] - g.long)}`;
const dotCenter = (g: Geometry): [string, string] => [n(CENTER + g.dotAt * Math.cos(rad(AXIS))), n(CENTER + g.dotAt * Math.sin(rad(AXIS)))];

/** 标志本身，画在 0 0 64 64 里，不带底 */
export function mark(fg: string, dot: string, g: Geometry = REGULAR): string {
	const [x, y] = dotCenter(g);
	return `<path d="${ringPath(g)}" fill="${fg}"/><path d="${checkPath(g)}" fill="none" stroke="${fg}" stroke-width="${g.stroke}" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${x}" cy="${y}" r="${g.dot}" fill="${dot}"/>`;
}
const svg = (body: string, view = "0 0 64 64"): string => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}">${body}</svg>`;
const TILE = `<rect width="64" height="64" rx="14" fill="${INK}"/>`;
/** 把标志绕正中缩小：整张铺满的图标会被系统裁成圆或圆角，标志要落在安全区里 */
const scaled = (body: string, k: number): string => `<g transform="translate(${n(CENTER * (1 - k))} ${n(CENTER * (1 - k))}) scale(${k})">${body}</g>`;
const BLEED = `<rect x="-64" y="-64" width="192" height="192" fill="${INK}"/>${scaled(mark(PAPER, NEEDS), 0.84)}`;
/** 只有标志、没有底的图：裁到标志的边 */
const BARE = "5 5 54 54";

/** 网页、桌面欢迎页、中转首页共用的那个图标 */
export const ICON = `${svg(TILE + mark(PAPER, NEEDS))}\n`;

/**
 * README 顶上的动图，和设计稿主视觉的入场一致：环转一圈，勾画出来，点亮起来，停住，再来一遍。
 * 作为图片嵌进去，所以不带脚本；系统要求减少动效时停在画完的样子。
 * 环是用一圈描边当遮罩扫出来的：从缺口里面起扫，圆头从第一帧就在。
 */
export function animatedLogo(): string {
	const g = REGULAR;
	const [w, h] = [880, 280];
	const [cx, cy, k] = [323, 140, 3.1];
	const at = (v: number, c: number): number => c + (v - CENTER) * k;
	const [dx, dy] = dotCenter(g).map(Number) as [number, number];
	const orbits = [180, 240, 310, 400, 500].map((r, i) => `<circle cx="${cx}" cy="${cy}" r="${r}" stroke-opacity="${n(0.1 - i * 0.016)}"/>`).join("");
	let ticks = "";
	for (let i = 0; i < 72; i++) {
		// 第 9 根正对缺口，单独画成橙色
		if (i === 9) continue;
		const a = rad(i * 5 - 90);
		const r1 = i % 6 === 0 ? 110 : 115;
		ticks += `<path d="M${n(cx + r1 * Math.cos(a))} ${n(cy + r1 * Math.sin(a))}L${n(cx + 123 * Math.cos(a))} ${n(cy + 123 * Math.sin(a))}" stroke-opacity="${i % 6 === 0 ? 0.42 : 0.2}"/>`;
	}
	const a = rad(AXIS);
	const hit = `M${n(cx + 106 * Math.cos(a))} ${n(cy + 106 * Math.sin(a))}L${n(cx + 130 * Math.cos(a))} ${n(cy + 130 * Math.sin(a))}`;
	const style = [
		"@keyframes fade{0%,93%{opacity:1}97%,100%{opacity:0}}",
		"@keyframes sweep{0%{stroke-dashoffset:140}17%,100%{stroke-dashoffset:0}}",
		"@keyframes draw{0%,14%{stroke-dashoffset:40}20%,100%{stroke-dashoffset:0}}",
		"@keyframes arrive{0%,20%{transform:scale(0)}24%{transform:scale(1.18)}27%,100%{transform:scale(1)}}",
		"@keyframes pulse{0%,26%{transform:scale(1);opacity:0}27%{transform:scale(1);opacity:.55}44%{transform:scale(3.4);opacity:0}45%{transform:scale(1);opacity:0}46%{transform:scale(1);opacity:.55}63%,100%{transform:scale(3.4);opacity:0}}",
		"@keyframes hit{0%,20%{stroke-opacity:.2}27%,93%{stroke-opacity:1}97%,100%{stroke-opacity:.2}}",
		".fade{animation:fade 9s linear infinite}",
		".sweep{stroke-dasharray:140;animation:sweep 9s cubic-bezier(.6,0,.2,1) infinite}",
		".draw{stroke-dasharray:40;animation:draw 9s ease-out infinite}",
		".arrive,.pulse{transform-box:fill-box;transform-origin:center}",
		".arrive{animation:arrive 9s ease-out infinite}",
		".pulse{opacity:0;animation:pulse 9s ease-out infinite}",
		".hit{animation:hit 9s ease-out infinite}",
		"@media (prefers-reduced-motion:reduce){.fade,.sweep,.draw,.arrive,.pulse,.hit{animation:none}}",
	].join("");
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="TNA">
<style>${style}</style>
<defs>
<clipPath id="frame"><rect width="${w}" height="${h}" rx="20"/></clipPath>
<radialGradient id="glow"><stop offset="0" stop-color="${NEEDS}" stop-opacity=".22"/><stop offset="1" stop-color="${NEEDS}" stop-opacity="0"/></radialGradient>
<mask id="turn" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64"><circle class="sweep" cx="32" cy="32" r="22" fill="none" stroke="#fff" stroke-width="18" transform="rotate(${AXIS + g.gap - 8} 32 32)"/></mask>
</defs>
<g clip-path="url(#frame)">
<rect width="${w}" height="${h}" fill="#141417"/>
<g fill="none" stroke="#fff">${orbits}</g>
<circle cx="${n(at(dx, cx))}" cy="${n(at(dy, cy))}" r="190" fill="url(#glow)"/>
<g fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round">${ticks}</g>
<path class="hit" d="${hit}" fill="none" stroke="${NEEDS}" stroke-width="2.8" stroke-linecap="round"/>
<g class="fade">
<g transform="translate(${n(cx - CENTER * k)} ${n(cy - CENTER * k)}) scale(${k})">
<path d="${ringPath(g)}" fill="#eeeef1" mask="url(#turn)"/>
<path class="draw" d="${checkPath(g)}" fill="none" stroke="#eeeef1" stroke-width="${g.stroke}" stroke-linecap="round" stroke-linejoin="round"/>
<circle class="pulse" cx="${dx}" cy="${dy}" r="${g.dot}" fill="none" stroke="${NEEDS}" stroke-width=".6"/>
<circle class="arrive" cx="${dx}" cy="${dy}" r="${g.dot}" fill="${NEEDS}"/>
</g>
</g>
<path transform="translate(497 110) scale(3)" d="M0 0H16M8 0V20M23 20V0L38 20V0M45 20L54 0L63 20M49 13H59" fill="none" stroke="#eeeef1" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
</g>
</svg>
`;
}

/** 提交在仓库里的 SVG：路径和应有的内容 */
export const svgFiles = (): { path: string; text: string }[] => [
	{ path: "web/tna/icon.svg", text: ICON },
	{ path: "apps/desktop/src/ui/icon.svg", text: ICON },
	{ path: "docs/images/logo.svg", text: animatedLogo() },
];

/** 和这里的定义对不上的 SVG；`base` 是仓库根目录 */
export const staleSvg = (base = root): string[] => svgFiles().filter(({ path, text }) => {
	try {
		return readFileSync(join(base, path), "utf8") !== text;
	} catch {
		return true;
	}
}).map(({ path }) => path);

/** 提交在仓库里的位图：路径、边长（像素）、画的内容；`opaque` 的不留透明 */
export interface Bitmap { path: string; size: number; source: string; opaque?: boolean }
/**
 * 位图是截图截出来的，没法像 SVG 那样逐字比对，所以生成时记一份清单：画的是什么（`source` 的摘要）、截出来的文件（摘要）。
 * 定义改了没重新生成，或者位图被手改过，两个摘要里总有一个对不上。
 */
export const MANIFEST = "scripts/tna-icons.manifest.json";
export const digest = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
/** 和清单对不上的位图；`base` 是仓库根目录 */
export function staleBitmaps(base = root): string[] {
	let recorded: Record<string, { source?: string; file?: string }> = {};
	try {
		recorded = JSON.parse(readFileSync(join(base, MANIFEST), "utf8")) as typeof recorded;
	} catch {
		// 清单不在或者坏了：全都算落后
	}
	return pngFiles().filter(({ path, source }) => {
		try {
			return recorded[path]?.source !== digest(source) || recorded[path]?.file !== digest(readFileSync(join(base, path)));
		} catch {
			return true;
		}
	}).map(({ path }) => path);
}
export const pngFiles = (): Bitmap[] => {
	const app = svg(TILE + mark(PAPER, NEEDS));
	const tray = svg(TILE + mark(PAPER, NEEDS, SMALL));
	const template = svg(mark("#000", "#000", SMALL), BARE);
	return [
		// 浏览器会把它裁成圆或圆角（maskable），所以整张铺满
		{ path: "web/tna/icon-192.png", size: 192, source: svg(BLEED), opaque: true },
		{ path: "web/tna/icon-512.png", size: 512, source: svg(BLEED), opaque: true },
		// macOS 的图标四周要留白
		{ path: "apps/desktop/assets/icon.png", size: 1024, source: svg(TILE + mark(PAPER, NEEDS), "-6 -6 76 76") },
		{ path: "apps/desktop/assets/tray.png", size: 32, source: tray },
		{ path: "apps/desktop/assets/tray@2x.png", size: 64, source: tray },
		// macOS 托盘只认形状，颜色由系统上
		{ path: "apps/desktop/assets/trayTemplate.png", size: 18, source: template },
		{ path: "apps/desktop/assets/trayTemplate@2x.png", size: 36, source: template },
		{ path: "apps/desktop/assets/overlay.png", size: 32, source: svg('<circle cx="16" cy="16" r="15" fill="#d92d20"/>', "0 0 32 32") },
		// iOS 自己切圆角，整张铺满、不能透明
		{ path: "apps/mobile/assets/icon.png", size: 1024, source: svg(BLEED), opaque: true },
		// 安卓只保证中间三分之二看得见
		{ path: "apps/mobile/assets/android-foreground.png", size: 1024, source: svg(mark(PAPER, NEEDS), "-17 -17 98 98") },
		{ path: "apps/mobile/assets/splash.png", size: 384, source: app },
		// 安卓通知栏只认形状
		{ path: "apps/mobile/assets/notification.png", size: 96, source: svg(mark(PAPER, PAPER, SMALL), BARE) },
	];
};

if (process.argv[1] === import.meta.filename) {
	for (const { path, text } of svgFiles()) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	if (!process.argv.includes("--svg")) {
		// 可选依赖：装了才有。名字放进变量，类型检查就不会要求它存在
		const name = "playwright";
		interface Page { setViewportSize(size: { width: number; height: number }): Promise<void>; setContent(html: string): Promise<void>; screenshot(options: { omitBackground: boolean }): Promise<Uint8Array> }
		interface Browser { newPage(): Promise<Page>; close(): Promise<void> }
		// 用 require 而不是 import：全局装的 playwright（NODE_PATH）只有 require 找得到
		const { chromium } = createRequire(import.meta.url)(name) as { chromium: { launch(): Promise<Browser> } };
		const browser = await chromium.launch();
		const page = await browser.newPage();
		const manifest: Record<string, { source: string; file: string }> = {};
		for (const { path, size, source, opaque } of pngFiles()) {
			await page.setViewportSize({ width: size, height: size });
			await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`);
			const shot = await page.screenshot({ omitBackground: !opaque });
			writeFileSync(join(root, path), shot);
			manifest[path] = { source: digest(source), file: digest(shot) };
		}
		await browser.close();
		writeFileSync(join(root, MANIFEST), `${JSON.stringify(manifest, null, "\t")}\n`);
	}
	// 中转目录带着网页那几个图标的副本
	for (const { from, to } of pairs) if (basename(from).startsWith("icon")) copyFileSync(from, to);
}
