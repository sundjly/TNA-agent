/** .deb 里的 AppArmor 授权：补得进去、装得上、指的是应用真正装到的地方。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addProfile, debsIn, PROFILE } from "../scripts/deb-apparmor.js";

const here = fileURLToPath(new URL("..", import.meta.url));
const profile = readFileSync(join(here, "linux/tna-desktop.apparmor"), "utf8");

test("授权指的是 .deb 把应用装到的那个路径，只给建用户命名空间这一项", () => {
	const slug = /slug: "([^"]+)"/.exec(readFileSync(join(here, "mygo.config.ts"), "utf8"))[1];
	// MyGo 的 .deb 把应用装在 /opt/<slug>/<slug>
	assert.ok(profile.includes(`profile ${slug} /opt/${slug}/${slug} flags=(unconfined) {`), "路径对不上的授权等于没有");
	assert.equal(PROFILE, `etc/apparmor.d/${slug}`);
	const rules = profile.split("{")[1].split("}")[0].split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
	assert.deepEqual(rules, ["userns,", `include if exists <local/${slug}>`]);
});

// 拼样品用的是 GNU tar 的写法，只在 Linux 上跑；.deb 也只在 Linux 上打
const dpkg = process.platform === "linux" && spawnSync("dpkg-deb", ["--version"]).status === 0;
test("给打好的 .deb 补上授权：文件、conffiles、postinst 都在，原来的东西不动；再跑一遍不重复加", { skip: !dpkg && "不是 Linux，或者没有 dpkg-deb" }, () => {
	const dir = mkdtempSync(join(tmpdir(), "tna-deb-test-"));
	try {
		// 照 MyGo 打包的样子拼一个：数据包里没有「./」这一项，目录从 opt/ 起
		const root = join(dir, "root");
		mkdirSync(join(root, "opt/tna-desktop"), { recursive: true });
		writeFileSync(join(root, "opt/tna-desktop/tna-desktop"), "#!/bin/sh\n", { mode: 0o755 });
		const ctl = join(dir, "ctl");
		mkdirSync(ctl);
		writeFileSync(join(ctl, "control"), "Package: tna-desktop\nVersion: 1.0.0~rc.2\nArchitecture: amd64\nMaintainer: t <t@example.invalid>\nDescription: test\n");
		writeFileSync(join(ctl, "md5sums"), "0  opt/tna-desktop/tna-desktop\n");
		const tar = (from, ...names) => execFileSync("tar", ["--owner=0", "--group=0", "-czf", "-", "-C", from, ...names], { maxBuffer: 1 << 24 });
		const member = (name, data) => Buffer.concat([Buffer.from(`${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(data.length).padEnd(10)}\`\n`), data, Buffer.alloc(data.length % 2, "\n")]);
		mkdirSync(join(dir, "out/linux-amd64"), { recursive: true });
		const deb = join(dir, "out/linux-amd64/tna-desktop_1.0.0~rc.2_amd64.deb");
		writeFileSync(deb, Buffer.concat([Buffer.from("!<arch>\n"), member("debian-binary", Buffer.from("2.0\n")), member("control.tar.gz", tar(ctl, "control", "md5sums")), member("data.tar.gz", tar(root, "opt"))]));
		assert.doesNotMatch(execFileSync("dpkg-deb", ["-c", deb], { encoding: "utf8" }), / \.\/$/m, "这个样品得和 MyGo 打的一样没有「./」");
		assert.deepEqual(debsIn(join(dir, "out")), [deb]);
		const original = readFileSync(deb);

		assert.equal(addProfile(deb), true);
		const listing = execFileSync("dpkg-deb", ["-c", deb], { encoding: "utf8" });
		assert.match(listing, /^-rw-r--r-- root\/root .* \.\/etc\/apparmor\.d\/tna-desktop$/m);
		// 包里的目录（连「./」在内）都得是 755、归 root：dpkg 会照着改系统上已有的目录，/ 和 /etc 都在里面
		const dirs = listing.split("\n").filter((line) => line.startsWith("d"));
		assert.ok(dirs.some((line) => line.endsWith(" ./")) && dirs.some((line) => line.endsWith(" ./etc/")));
		assert.deepEqual(dirs.filter((line) => !line.startsWith("drwxr-xr-x root/root ")), []);
		assert.match(listing, /^-rwxr-xr-x root\/root .* \.\/opt\/tna-desktop\/tna-desktop$/m);
		const control = (name) => execFileSync("dpkg-deb", ["-I", deb, name], { encoding: "utf8" });
		assert.equal(control("conffiles"), "/etc/apparmor.d/tna-desktop\n");
		assert.match(control("postinst"), /apparmor_parser -r -T -W \/etc\/apparmor\.d\/tna-desktop/);
		assert.equal(control("md5sums"), "0  opt/tna-desktop/tna-desktop\n", "配置文件不进 md5sums");
		assert.match(execFileSync("dpkg-deb", ["-I", deb], { encoding: "utf8" }), /^ +\d+ bytes, +\d+ lines +\* +postinst +#!\/bin\/sh$/m, "postinst 得能执行");
		assert.match(control("control"), /^Version: 1\.0\.0~rc\.2$/m);
		const out = join(dir, "x");
		execFileSync("dpkg-deb", ["-x", deb, out]);
		assert.equal(readFileSync(join(out, PROFILE), "utf8"), profile);

		assert.equal(addProfile(deb), false);
		assert.equal(control("conffiles"), "/etc/apparmor.d/tna-desktop\n");

		// 打了 Linux 的包却没有 .deb：报错，不当成没事
		mkdirSync(join(dir, "empty/linux-arm64"), { recursive: true });
		assert.throws(() => debsIn(join(dir, "empty")), /没有 \.deb/);
		assert.deepEqual(debsIn(join(dir, "nowhere")), []);

		// 打包那台机器的 umask 再严，包里的授权也是 644；经符号链接来跑脚本照样干活
		rmSync(deb);
		writeFileSync(deb, original);
		symlinkSync(here, join(dir, "link"));
		const old = process.umask(0o077);
		try {
			const ran = spawnSync(process.execPath, [join(dir, "link/scripts/deb-apparmor.js"), join(dir, "out")], { encoding: "utf8" });
			assert.equal(ran.status, 0, ran.stderr);
			assert.match(ran.stdout, /补上了 AppArmor 授权/);
		} finally {
			process.umask(old);
		}
		const strict = execFileSync("dpkg-deb", ["-c", deb], { encoding: "utf8" });
		assert.match(strict, /^-rw-r--r-- root\/root .* \.\/etc\/apparmor\.d\/tna-desktop$/m);
		assert.deepEqual(strict.split("\n").filter((line) => line.startsWith("d") && !line.startsWith("drwxr-xr-x root/root ")), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
