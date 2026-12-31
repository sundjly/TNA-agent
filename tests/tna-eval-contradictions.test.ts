/** `scripts/tna-eval.ts --contradictions`：没比成的不能算成相容，没钱了就停，花到上限就停 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const PAIRS = {
	contradictions: [["包管理器用 npm", "包管理器用 pnpm"], ["分支合并后删掉", "合并过的分支留着备查"], ["日报早上发", "日报下班前发"]],
	compatible: [["图片用 WebP", "图标用 SVG"], ["写操作要记审计日志", "读操作不记审计日志"]],
};
type Answer = { status: number; related?: (content: string, existing: { id: string; content: string }[]) => unknown };

async function run(answers: (n: number) => Answer, args: string[] = [], prices: unknown = { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 0 }) {
	const dir = mkdtempSync(join(tmpdir(), "tna-eval-"));
	const asked: string[] = [];
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const c of req) raw += c;
		const user = JSON.parse(JSON.parse(raw).messages[1].content) as { new: string; existing: { id: string; content: string }[] };
		const a = answers(asked.push(user.new));
		res.writeHead(a.status, { "content-type": "application/json" });
		res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ related: a.related?.(user.new, user.existing) ?? [] }) }, finish_reason: "stop" }], usage: { prompt_tokens: 100_000, completion_tokens: 0 } }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	try {
		writeFileSync(join(dir, "pairs.json"), JSON.stringify(PAIRS));
		writeFileSync(join(dir, "model.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "fake", ...(prices ? { prices } : {}) }));
		const child = spawn(process.execPath, [join(import.meta.dirname, "../scripts/tna-eval.ts"), "--contradictions", join(dir, "pairs.json"), "--model", join(dir, "model.json"), "--at-once", "1", ...args]);
		let out = "";
		child.stdout.on("data", (d) => { out += d; });
		child.stderr.on("data", (d) => { out += d; });
		const code = await new Promise((r) => child.on("close", r));
		return { out, code, asked };
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
}
const all = (_: string, existing: { id: string; content: string }[]) => existing.filter((e) => e.content === "分支合并后删掉").map((e) => ({ id: e.id, verdict: "conflict" }));

test("规则加模型：规则报了的不再问；相容的先问；两个数各报各的", async () => {
	const { out, code, asked } = await run(() => ({ status: 200, related: (c, e) => (/备查/.test(c) ? all(c, e) : []) }));
	assert.equal(code, 0, out);
	assert.deepEqual(asked, ["图标用 SVG", "读操作不记审计日志", "合并过的分支留着备查", "日报下班前发"]);
	assert.match(out, /只有规则：认出 1\/3（33\.3%），误报 0\/2/);
	assert.match(out, /规则加模型（fake）：认出 2\/3（66\.7%），误报 0\/2（0\.0%）\n/);
	assert.match(out, /花费 \$0\.4000/);
});

test("402 立刻停，不重试；没问到的算没比成，不算相容", async () => {
	const { out, asked } = await run((n) => ({ status: n === 2 ? 402 : 200 }));
	assert.equal(asked.length, 2);
	assert.match(out, /认出 1\/1（100\.0%），误报 0\/1（0\.0%）；没比成 3 对（矛盾 2，相容 1），不在分母里/);
	assert.match(out, /提前停下：模型网关返回 402/);
});

test("花到上限就停；没写单价就不接受上限", async () => {
	const { out, asked } = await run(() => ({ status: 200 }), ["--max-usd", "0.15"]);
	assert.equal(asked.length, 2);
	assert.match(out, /提前停下：花费到了上限 \$0\.15/);
	assert.equal((await run(() => ({ status: 200 }), ["--max-usd", "1"], null)).code, 2);
});
