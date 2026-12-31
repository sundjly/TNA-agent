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

/**
 * 等页面把发出去的请求都读完、画完，不猜要多少毫秒：机器慢时固定的等待会不够。要在打开页面之后、动作之前建。
 * 事件流一直开着，不算；`gated` 是测试自己扣住的请求。
 */
export function traffic(page: any): { quiet(gated?: RegExp): Promise<void>; arrived(path: RegExp): Promise<void>; response(path: RegExp): Promise<void> } {
	const flying = new Map<any, string>();
	page.on("request", (r: any) => new URL(r.url()).pathname.endsWith("/stream") || flying.set(r, r.url()));
	for (const over of ["requestfinished", "requestfailed"]) page.on(over, (r: any) => flying.delete(r));
	const busy = (gated?: RegExp) => [...flying.values()].filter((url) => !gated?.test(url));
	const frames = () => page.evaluate(async () => {
		for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r));
	});
	const quiet = async (gated?: RegExp) => {
		for (const end = Date.now() + 8000; Date.now() < end;) {
			if (!busy(gated).length) {
				await frames();
				if (!busy(gated).length) return;
			}
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error(`请求一直没读完：${busy(gated).join(" ")}`);
	};
	return {
		quiet,
		/** 扣住的那些到了页面里就算，不等画：页面里的时间停着时也能用 */
		arrived: async (path) => {
			for (const end = Date.now() + 8000; [...flying.values()].some((url) => path.test(url));) {
				if (Date.now() > end) throw new Error(`一直没到：${path}`);
				await new Promise((r) => setTimeout(r, 10));
			}
			// 响应读完到交给页面的代码还隔着几个任务
			for (let i = 0; i < 5; i++) await page.evaluate(() => new Promise((r) => {
				const { port1, port2 } = new MessageChannel();
				port1.onmessage = r;
				port2.postMessage(0);
			}));
		},
		/** 从现在起的下一个响应：读完并画过才算到。在引起它的动作之前调用，动作之后再等 */
		response: async (path) => {
			await (await page.waitForResponse((r: any) => path.test(new URL(r.url()).pathname))).finished();
			await quiet();
		},
	};
}
