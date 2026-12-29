/**
 * 地址与链接的判断。用例在 links-vectors.json：桌面端的 Go 写法（../links/links.go）读的是同一份，
 * 两边必须给出一样的答案。加用例加到那个文件里。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createNavigation, isRelay, isTunnel, pairUrl, parseOpen, parseTarget, preferred, privateHost, shown, tidy } from "../src/links.js";

const vectors = JSON.parse(readFileSync(new URL("links-vectors.json", import.meta.url), "utf8"));

test("只有自己网络里的地址算内网", () => {
	for (const host of vectors.privateHost.yes) assert.equal(privateHost(host), true, host);
	for (const host of vectors.privateHost.no) assert.equal(privateHost(host), false, host);
});

test("认得二维码链接、深链和光写的地址；带钥匙的换成加密的走法；看不懂的不认，公网明文拒绝", () => {
	assert.ok(vectors.parseTarget.length > 20);
	for (const c of vectors.parseTarget) {
		if (c.insecure) assert.throws(() => parseTarget(c.in), { code: "insecure" }, c.in);
		else assert.deepEqual(parseTarget(c.in), c.out ?? undefined, c.in);
	}
});

test("加密地址：钥匙不给人看，明文写法让位，出门也通的排前面", () => {
	for (const c of vectors.tunnel) assert.deepEqual([isTunnel(c.in), isRelay(c.in), shown(c.in)], [c.isTunnel, c.isRelay, c.shown], c.in);
	for (const c of vectors.tidy) assert.deepEqual(tidy(c.in), c.out);
	for (const c of vectors.preferred) assert.deepEqual(preferred(c.in), c.out);
	for (const c of vectors.pairUrl) assert.equal(pairUrl(c.url, { code: c.code, name: c.name }), c.out);
});

test("深链只能去站内页面", () => {
	for (const c of vectors.parseOpen) assert.equal(parseOpen(c.in), c.out ?? undefined, c.in);
});

test("窗口只留在这台服务器上，公司账号登录那一程除外", () => {
	for (const c of vectors.navigation) {
		const nav = createNavigation(c.base);
		for (const [url, ok] of c.steps) assert.equal(nav.allow(url), ok, url);
	}
});
