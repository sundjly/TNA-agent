/**
 * 页面装在桌面应用或手机应用里时，宿主会在页面里放一个 `tnaHost`：{ kind, platform, tell }。
 * 页面只往外说发生了什么，由宿主决定怎么做；浏览器里没有它，一切照旧。
 */
const host = globalThis.tnaHost;
export const hostKind = ["desktop", "phone"].includes(host?.kind) ? host.kind : undefined;

/** 触摸为主而且屏幕窄（含横过来的）。只看宽度会误伤电脑上拉窄的窗口 */
const PHONE = "(pointer: coarse) and (max-width: 640px), (pointer: coarse) and (max-height: 500px)";
/** 手机上只做决策和低风险审阅。只是界面上的限制：服务端认不出设备，不能当安全边界 */
export const onPhone = () => hostKind === "phone" || globalThis.matchMedia(PHONE).matches;
/** 转屏、接上鼠标之后重算 */
export const onPhoneChange = (listener) => globalThis.matchMedia(PHONE).addEventListener("change", listener);

export function tellHost(message) {
	try {
		host?.tell(JSON.stringify(message));
	} catch (err) {
		console.warn(err);
	}
}

/** 样式据此让出窗口按钮的位置 */
export function markHost(root) {
	if (!hostKind) return;
	root.dataset.host = hostKind;
	root.dataset.platform = String(host.platform ?? "");
}
