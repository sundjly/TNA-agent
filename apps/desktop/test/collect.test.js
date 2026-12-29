/** 收发布文件：只收安装包和更新要用的；名字是 Release 上真正会有的；发版时缺更新清单、清单指空都算失败。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collect, published } from "../scripts/collect.js";

function tree(files) {
	const out = mkdtempSync(join(tmpdir(), "tna-collect-"));
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(out, path, ".."), { recursive: true });
		writeFileSync(join(out, path), text);
	}
	return out;
}
const url = (name) => `https://github.com/acme/tna/releases/download/v1.0.0-rc.2/${name}`;
const linux = {
	"linux-amd64/tna-desktop": "the bare executable",
	"linux-amd64/tna-desktop.png": "icon",
	"linux-amd64/install.sh": "script",
	"linux-amd64/tna-desktop_1.0.0~rc.2_amd64.deb": "deb",
	"linux-amd64/tna-desktop-1.0.0-rc.2-linux-x86_64.AppImage": "appimage",
	"linux-amd64/tna-desktop-1.0.0-rc.2-linux-amd64.tar.gz": "archive",
	"linux-amd64/server/package.json": "{}",
	SHA256SUMS: "sums",
};
const manifest = (over = {}) => JSON.stringify({ version: "1.0.0-rc.2", url: url("tna-desktop-1.0.0-rc.2-linux-amd64.tar.gz"), size: 7, signature: "x", appImage: { url: url("tna-desktop-1.0.0-rc.2-linux-x86_64.AppImage"), size: 8, signature: "y" }, ...over });

test("没配更新密钥：只收安装包；.deb 的名字换成 Release 上会有的那个", () => {
	const out = tree(linux);
	try {
		assert.deepEqual(collect(out).sort(), ["tna-desktop-1.0.0-rc.2-linux-x86_64.AppImage", "tna-desktop_1.0.0-rc.2_amd64.deb"]);
		assert.deepEqual(readdirSync(join(out, "release")).sort(), ["tna-desktop-1.0.0-rc.2-linux-x86_64.AppImage", "tna-desktop_1.0.0-rc.2_amd64.deb"]);
		// 没带公钥的发版不要求清单；带着公钥就要
		assert.deepEqual(collect(out, { release: true }).length, 2);
		assert.throws(() => collect(out, { release: true, hasKey: true }), /linux-amd64 没有更新清单/);
		assert.equal(published("a b~c+d.deb"), "a-b-c-d.deb");
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
});

test("配了更新密钥：清单和它指向的整包、增量包一起收；三个系统各收各的", () => {
	const out = tree({
		...linux,
		"linux-amd64/update-linux-amd64.json": manifest({ deltas: [{ from: "1.0.0-rc.1", url: url("tna-desktop-1.0.0-rc.1-to-1.0.0-rc.2-linux-amd64.delta"), size: 1, signature: "z" }] }),
		"linux-amd64/tna-desktop-1.0.0-rc.1-to-1.0.0-rc.2-linux-amd64.delta": "delta",
		"darwin-arm64/tna-desktop-1.0.0-rc.2-arm64.dmg": "dmg",
		"darwin-arm64/TNA.app/Contents/MacOS/TNA": "app",
		"windows-amd64/TNA.exe": "exe",
		"windows-amd64/tna-desktop-setup-1.0.0-rc.2-amd64.exe": "setup",
	});
	try {
		assert.deepEqual(collect(out, { release: false, hasKey: true }).sort(), [
			"tna-desktop-1.0.0-rc.1-to-1.0.0-rc.2-linux-amd64.delta", "tna-desktop-1.0.0-rc.2-arm64.dmg", "tna-desktop-1.0.0-rc.2-linux-amd64.tar.gz", "tna-desktop-1.0.0-rc.2-linux-x86_64.AppImage",
			"tna-desktop-setup-1.0.0-rc.2-amd64.exe", "tna-desktop_1.0.0-rc.2_amd64.deb", "update-linux-amd64.json",
		]);
		// 发版时每个平台都要有清单
		assert.throws(() => collect(out, { release: true, hasKey: true }), /darwin-arm64 没有更新清单/);
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
});

test("清单指空、平台没出安装包、目录是空的：都失败，不悄悄少发", () => {
	const missing = tree({ ...linux, "linux-amd64/update-linux-amd64.json": manifest({ url: url("tna-desktop-9.9.9-linux-amd64.tar.gz") }) });
	const bare = tree({ "windows-amd64/TNA.exe": "exe" });
	const empty = tree({ SHA256SUMS: "sums" });
	try {
		assert.throws(() => collect(missing), /指向的 tna-desktop-9.9.9-linux-amd64.tar.gz 没有打出来/);
		assert.throws(() => collect(bare), /windows-amd64 没有打出安装包/);
		assert.throws(() => collect(empty), /没有构建产物/);
	} finally {
		for (const dir of [missing, bare, empty]) rmSync(dir, { recursive: true, force: true });
	}
});
