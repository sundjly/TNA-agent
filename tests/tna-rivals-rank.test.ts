/** 比稿的先后（技术方案 §6.6.1）：证据一样时，没被证明的地方少的在前，再是源码改得少的，最后才看花费。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CounterInfo } from "../src/tna/evidence/counter.ts";
import { sourceLines } from "../src/tna/orchestrator/rivals.ts";
import { alice, harness } from "./fixtures/tna-fakes.ts";

const AGENTS = { default: "a", list: ["a", "b", "c"].map((id) => ({ id, name: id, model: id })) };
interface Shape { missed?: number; skipped?: true; lines?: number; cost?: number }

/** 三份都送审、都过；只改反证结论、源码行数和花费，看排成什么样 */
async function order(shapes: Record<string, Shape>): Promise<{ agent: string; unproven?: number; lines?: number }[]> {
	const h = harness({ agents: AGENTS, counterMs: 0 });
	try {
		await h.app.start();
		const [first, ...rest] = Object.keys(shapes);
		h.executor.script = async (run) => {
			run.write("src/x.ts", "x");
			run.hooks.onUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: shapes[run.spec.agent!]!.cost ?? 0.1, activeMs: 1 });
			return run.complete({ changeGroups: [{ intent: "改", summary: "改", files: ["src/x.ts"] }] });
		};
		const id = await h.delegate();
		h.confirm(id, { executor: { agent: first }, rivals: rest.map((agent) => ({ agent })) });
		await h.idle();
		for (const t of [id, ...h.task(id).relations.rivals!]) {
			const shape = shapes[h.task(t).contract!.executor!.agent]!;
			const row = h.db.get<{ data: string }>("SELECT data FROM tna_orch_state WHERE task_id=?", t)!;
			const state = JSON.parse(row.data);
			state.submission.lines = shape.lines;
			h.db.run("UPDATE tna_orch_state SET data=? WHERE task_id=?", JSON.stringify(state), t);
			const counter: CounterInfo = {
				repo: "web", checks: [], dropped: [], idle: [], unreached: [], tried: 9, caught: 9, left: 0, held: [], live: true,
				missed: Array.from({ length: shape.missed ?? 0 }, (_, i) => ({ path: "src/x.ts", line: i, from: "", to: "" })), ...(shape.skipped ? { skipped: "盘满了" } : {}),
			};
			h.app.store.append({ tenantId: "t1", actor: { kind: "system", id: "test" } }, t, [{
				type: "evidence.attached", evidence: { id: `ev_${t}`, kind: "counter", title: "反证", criterionIds: [], collectedBy: "system", runId: state.submission.runId, counter },
			}]);
		}
		const { rivals } = h.app.card(alice, id).card;
		return rivals!.map((r) => ({ agent: r.executor.split("/")[0]!, ...(r.unproven === undefined ? {} : { unproven: r.unproven }), ...(r.lines === undefined ? {} : { lines: r.lines }) }));
	} finally {
		await h.close();
	}
}
const names = async (shapes: Record<string, Shape>) => (await order(shapes)).map((r) => r.agent).join("");

test("没被证明的地方少的在前，哪怕它改得多、花得多；反证没跑成的排最后，且说不出处数", async () => {
	assert.deepEqual(await order({ a: { skipped: true, lines: 1, cost: 0.01 }, b: { missed: 3, lines: 5 }, c: { missed: 1, lines: 90, cost: 0.9 } }), [
		{ agent: "c", unproven: 1, lines: 90 }, { agent: "b", unproven: 3, lines: 5 }, { agent: "a", lines: 1 },
	]);
});

test("证明得一样：源码改得少的在前，哪怕它花得多；说不出行数的靠后；都一样才看花费", async () => {
	assert.equal(await names({ a: { lines: 80, cost: 0.01 }, b: { cost: 0.01 }, c: { lines: 20, cost: 0.9 } }), "cab");
	assert.equal(await names({ a: { lines: 20, cost: 0.5 }, b: { lines: 20, cost: 0.2 }, c: { lines: 20, cost: 0.9 } }), "bac");
});

const file = (path: string, lines: string[]) => `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,${lines.filter((l) => l[0] !== "+").length} +1,${lines.filter((l) => l[0] !== "-").length} @@\n${lines.join("\n")}\n`;
test("行数只数源码：测试、文档、依赖锁不算，加的和删的都算；看不懂或没取全就不说", () => {
	const text = file("src/a.ts", [" keep", "-old", "+new", "+more"]) + file("test/a.test.ts", [" keep", "+t1", "+t2"]) + file("README.md", [" keep", "+doc"]) + file("package-lock.json", [" keep", "+lock"]);
	assert.equal(sourceLines({ text, truncated: false }), 3);
	assert.equal(sourceLines({ text: "", truncated: false }), 0);
	assert.equal(sourceLines({ text, truncated: true }), undefined);
	assert.equal(sourceLines({ text: "diff --git 乱写", truncated: false }), undefined);
});
