export interface Placed { text: string; x: number; y: number; width: number; height: number }

/**
 * 一次读出「可见、文字、位置」。页面随时会整块重绘，分几次读时元素可能已经换掉，位置就是空的。
 * 等到隔两帧还是同一个元素、位置没动才算数；一直看不见就失败。
 */
export async function placed(locator: any, { center = false } = {}): Promise<Placed> {
	const end = Date.now() + 8000;
	while (Date.now() < end) {
		const at: Placed | undefined = await locator.evaluate(async (el: HTMLElement, center: boolean) => {
			if (center) el.scrollIntoView({ block: "center" });
			const read = () => {
				const { x, y, width, height } = el.getBoundingClientRect();
				return { x, y, width, height };
			};
			const before = JSON.stringify(read());
			for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r));
			const now = read();
			const visible = el.isConnected && now.width > 0 && now.height > 0 && getComputedStyle(el).visibility === "visible";
			return visible && JSON.stringify(now) === before ? { text: el.innerText ?? "", ...now } : undefined;
		}, center);
		if (at) return at;
	}
	throw new Error(`一直没有稳定地显示出来：${locator}`);
}
