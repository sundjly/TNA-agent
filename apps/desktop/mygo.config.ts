/**
 * 打包配置：`go tool mygo build` 读它。版本号跟着 package.json（scripts/prepare.js 把它和仓库根对齐）。
 * 签名与更新密钥只在发布流水线里有（.github/workflows/apps.yml）；本机不带它们也能出包，只是没签名、不能自动更新。
 */
import { readFileSync } from "node:fs";

const { version, description } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const env = process.env;
const set = (value: string | undefined) => (value ? value : undefined);
/** 更新包的验签公钥：`go tool mygo keygen` 生成，公钥写进这个文件，私钥放进仓库密钥 MYGO_UPDATER_PRIVATE_KEY */
const publicKey = (() => {
	try {
		return readFileSync(new URL("./mygo-update.pub", import.meta.url), "utf8").trim();
	} catch {
		return "";
	}
})();

export default {
	name: "TNA",
	slug: "tna-desktop",
	identifier: "io.github.sundjly.tna",
	version,
	copyright: "Apache-2.0",
	publisher: "TNA contributors",
	license: "Apache-2.0",
	icon: "assets/icon.png",
	out: "out",
	urlSchemes: ["tna"],
	// 没有公钥就不出更新清单；应用改成提示去下载
	// 不出增量包：每版多十几个文件挂在 Release 上，省下的下载量不值
	...(publicKey ? { updates: { publicKey, github: "sundjly/perimeter-agent", deltas: 0 } } : {}),
	macos: {
		// 没有证书时是临时签名：能用，只是首次打开要多点一步
		signingIdentity: set(env.TNA_MAC_IDENTITY),
		notarize: env.TNA_MAC_IDENTITY && env.NOTARY_KEYCHAIN ? { keychainProfile: "notary", keychain: env.NOTARY_KEYCHAIN } : undefined,
		infoPlist: {
			LSApplicationCategoryType: "public.app-category.developer-tools",
			NSLocalNetworkUsageDescription: "TNA connects to the TNA servers you add on your own network.",
		},
	},
	windows: { certificate: set(env.WINDOWS_CERTIFICATE_FILE) },
	linux: {
		maintainer: "TNA contributors <sundjly@users.noreply.github.com>",
		comment: description,
		categories: ["Development"],
		formats: ["deb", "appimage"],
	},
};
