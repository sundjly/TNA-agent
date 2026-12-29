/**
 * 给 Go 测试用的真服务端：一台 TNA 加一个中转，都在回环上。
 * 起好后往标准输出写一行 JSON（服务地址、令牌、直连和经中转的两个隧道地址），标准输入一关就收摊。
 * 用它的是 ../bridge/bridge_test.go。
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEMO, harness } from "../../../tests/tna-api-fixture.test.ts";
import { createRelay } from "../../../src/tna/relay/server.ts";

const h = await harness({ auth: DEMO, allowedOrigins: [] });
// 比流量窗口大的一个文件，读它要靠确认帧才走得完；不可压缩
const big = randomBytes(3 << 20).toString("base64");
writeFileSync(join(h.webRoot, "big.js"), big);
const admin = { authorization: `Bearer ${DEMO.token}`, "x-actor": "root", "content-type": "application/json" };
const main = async (path: string, body: unknown) => (await fetch(`${h.base}/api/v1${path}`, { method: "POST", headers: admin, body: JSON.stringify(body) })).json() as Promise<any>;
const { port } = await main("/remote", { mode: "network" });
const relay = createRelay({ webRoot: "." });
const listen = () => new Promise<void>((done) => relay.listen(0, "127.0.0.1", done));
await listen();
// Windows 允许 127.0.0.1 和 0.0.0.0 同时占一个端口，碰巧撞上就换一个
while ((relay.address() as { port: number }).port === port) {
	await new Promise((done) => relay.close(done));
	await listen();
}
const { addresses } = await main("/remote/relay", { url: `http://127.0.0.1:${(relay.address() as { port: number }).port}` });
const viaRelay = addresses.find((a: string) => a.startsWith("relay:"));
const direct = `e2e:http://127.0.0.1:${port}#${viaRelay.split("#")[1]}`;
console.log(JSON.stringify({ base: h.base, token: DEMO.token, direct, viaRelay, big: big.length }));
process.stdin.resume();
process.stdin.on("close", async () => {
	relay.closeAllConnections();
	relay.close();
	await h.close().catch(() => {});
	process.exit(0);
});
