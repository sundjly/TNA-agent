import assert from "node:assert/strict";
import { test } from "node:test";
import { renderBrief } from "../src/tna/task/service.ts";
import { as, harness, type Harness } from "./fixtures/tna-fakes.ts";

const alice = as("alice");
const cost = (costUsd: number) => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd, activeMs: 1 });
const it = (name: string, run: (h: Harness) => Promise<void>) => test(name, async () => {
	const h = harness();
	await h.app.start();
	try {
		await run(h);
		assert.deepEqual(h.app.store.rebuild("t1").mismatched, []);
	} finally {
		await h.close();
	}
});

it("失败时附报告：试过什么、跑几次、花多少、下一步；同样的问题再来一次就说出来", async (h) => {
	h.executor.script = async (run) => {
		run.hooks.onUsage(cost(0.5));
		return { kind: "failed", reason: "编译器崩溃" };
	};
	const id = await h.delegate("改登录文案");
	h.confirm(id);
	await h.idle();
	const first = h.task(id).failure!;
	assert.match(first.reason, /编译器崩溃/);
	assert.deepEqual(first.report!.tried, []);
	assert.equal(first.report!.runs, 1);
	assert.ok(first.report!.costUsd >= 0.5);
	assert.match(first.report!.next.join("\n"), /看过原因再重试/);

	h.app.retry(alice, id, "再试一次");
	await h.idle();
	const { report } = h.task(id).failure!;
	assert.equal(report!.tried.length, 1);
	assert.match(report!.tried[0]!.text, /编译器崩溃/);
	assert.equal(report!.runs, 2);
	assert.match(report!.next.join("\n"), /同样的问题已经出现 2 次/);
	const brief = renderBrief(h.app.tasks.brief(alice, id));
	assert.match(brief, /## 失败报告\n- 原因：.*编译器崩溃[^]*- 建议：同样的问题已经出现 2 次[^]*- 跑了 2 次，花了 \$[^]*- 之前没通过：.*编译器崩溃/);
	h.app.retry(alice, id, "再来");
	assert.equal(h.task(id).failure, undefined);
	await h.idle();
});

it("依赖取消了：说清重试没用；预算快用完了先提预算", async (h) => {
	const base = await h.delegate("先做这个");
	const id = await h.delegate("改登录文案");
	h.app.store.append(alice, id, [{ type: "relation.added", relation: "dependsOn", taskId: base }]);
	h.confirm(id);
	h.app.cancel(alice, base, "不做了");
	await h.until(() => h.task(id).state === "failed");
	assert.deepEqual(h.task(id).failure!.report!.next, ["重试还会停在这里：依赖已经取消了。取消这件，另建一件不依赖它的"]);

	h.executor.script = async (run) => {
		run.hooks.onUsage(cost(h.task(run.spec.taskId).contract!.budget.costUsd * 0.95));
		return { kind: "failed", reason: "编译器崩溃" };
	};
	const dear = await h.delegate("改首页文案");
	h.confirm(dear);
	await h.idle();
	assert.equal(h.task(dear).state, "failed");
	assert.match(h.task(dear).failure!.report!.next[0]!, /^预算快用完了/);
});
