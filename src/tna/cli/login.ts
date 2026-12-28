/**
 * 团队登录：浏览器里已登录的人点确认，把同一份会话交给这台机器上的命令行。
 * 一次性 code 只送到本机回环端口，换会话还要出示只有本进程知道的 verifier（同 RFC 8252 的做法）。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { ts } from "../../../web/tna/i18n.js";
import { ApiError, Client, type Remote, type Target } from "./client.ts";
import type { Home } from "./home.ts";

const WAIT_MS = 5 * 60_000;
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function browserLogin(url: string, open: (link: string) => void, waitMs = WAIT_MS): Promise<Remote> {
	const verifier = randomBytes(32).toString("base64url");
	const state = randomBytes(16).toString("base64url");
	let resolve!: (code: string) => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<string>((ok, no) => { resolve = ok; reject = no; });
	const server = createServer((req, res) => {
		const query = new URL(req.url ?? "/", "http://localhost").searchParams;
		const code = query.get("code");
		if (!code || !same(query.get("state") ?? "", state)) return void res.writeHead(404).end();
		res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close" }).end(ts("已登录，可以关掉这个页面，回到终端。"));
		resolve(code);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const timer = setTimeout(() => reject(new ApiError(0, "unavailable", "等了 5 分钟没有人确认，请再运行一次")), waitMs);
	try {
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		open(`${url}/#/cli/${challenge}/${(server.address() as AddressInfo).port}.${state}`);
		const code = await promise;
		const res = await fetch(`${url}/auth/cli`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" }, body: JSON.stringify({ code, verifier }) });
		const body = await res.json().catch(() => ({})) as { session?: string; error?: { message?: string } };
		if (!res.ok || !body.session) throw new ApiError(res.status, "unauthenticated", body.error?.message ?? "登录没有成功");
		return { url, kind: "session", credential: body.session };
	} finally {
		clearTimeout(timer);
		server.close();
	}
}

/**
 * 接到自己那台常开机器上的 TNA：在那台机器上 `tna device pair` 拿配对码，这里登记成一台设备，凭证只留在本机。
 * 之后这里的命令行和手开的会话都问那一台。地址必须是 https（见 checkUrl），所以不用像手机在局域网里那样再核对对面是谁。
 */
export async function pairLogin(url: string, code: string, name = `${hostname()} · tna`, platform: "cli" | "runner" = "cli"): Promise<Remote> {
	const res = await fetch(`${url}/auth/device`, {
		method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" },
		body: JSON.stringify({ code, name: name.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 60) || "tna", platform }),
	}).catch(() => { throw new ApiError(0, "unavailable", `连不上 ${url}`); });
	const body = await res.json().catch(() => ({})) as { credential?: string; error?: { message?: string } };
	if (!res.ok || !body.credential) throw new ApiError(res.status, "unauthenticated", body.error?.message ?? "配对没有成功：对面的 TNA 可能太旧，不认命令行配对");
	return { url, kind: "bearer", credential: body.credential, sessions: true };
}

/** 退出时让那台把这台电脑也移除，留着的凭证就没用了。undefined = 不是配对来的，没有可移除的；false = 没说成 */
export async function leave(away: Target, home: Home): Promise<boolean | undefined> {
	if (!away.remote?.credential.startsWith("tna_dev_")) return undefined;
	const client = new Client(away, home);
	const signal = AbortSignal.timeout(5000);
	try {
		const { devices } = await client.json("GET", "/devices", { signal }) as { devices: { id: string; current: boolean }[] };
		const own = devices.find((d) => d.current);
		if (own) await client.json("POST", `/devices/${own.id}/revoke`, { signal });
		return own !== undefined;
	} catch (err) {
		// 那边已经不认它了
		return err instanceof ApiError && err.status === 401;
	}
}
