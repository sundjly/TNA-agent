/** 收件箱的点数和排序不能透出看不见的项目里有谁在等、多大。真服务、两个项目、两个人。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TnaDb } from "../src/tna/db.ts";
import { startTna } from "../src/tna/main.ts";
import { parseServerConfig } from "../src/tna/server-config.ts";
import { TaskStore } from "../src/tna/task/store.ts";
import { contract } from "./tna-api-fixture.test.ts";

test("机密项目里有大需求在等：没权限的人看到的点数、阻塞和分数都和没有时一样，有权限的看得到", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tna-scope-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = (name: string): string => {
		const at = join(dir, name);
		mkdirSync(at);
		writeFileSync(join(at, "a"), "a");
		execFileSync("git", ["init", "-q", "-b", "main", at]);
		execFileSync("git", ["-C", at, "add", "-A"]);
		execFileSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i"]);
		return at;
	};
	const db = new TnaDb(join(dir, "tna.sqlite"));
	const store = new TaskStore(db);
	const add = (actor: string, project: string, size: string, dependsOn: string[] = []): string => {
		const task = store.create({ tenantId: "local", actor: { kind: "human", id: actor } }, { kind: "requirement", taskType: "chore", project, title: `${project} ${size}`, intent: { goal: project, utteranceRefs: [] }, ownership: { delegator: actor, executor: "agent:codex", reviewers: ["alice", "bob"], watchers: [] }, dependsOn } as never);
		store.append({ tenantId: "local", actor: { kind: "system", id: "s" } }, task.id, [{ type: "contract.drafted", draft: { ...contract(), subtasks: [], origin: { kind: "template" }, openQuestions: [], suggestedSize: size } } as never]);
		return task.id;
	};
	add("bob", "secret", "L", [add("alice", "alpha", "S")]);
	db.close();
	const project = (id: string, members: string[]) => ({ id, name: id, owners: members, repos: [{ id, name: id, source: repo(id), checks: [] }], taskTypes: ["chore"], maxAutonomy: "L3", defaults: { budget: { timeMin: 30, costUsd: 5, interrupts: 5 }, autonomy: "L3" } });
	const T = "x".repeat(40);
	const runtime = await startTna(parseServerConfig({
		server: { port: 0 }, db: "tna.sqlite", auth: { mode: "demo", tokenEnv: "T", tenant: "local" }, agents: { workspaceRoot: "ws", list: [{ id: "codex", kind: "codex", command: process.execPath }] },
		models: { verifier: { different: [{ agent: "codex" }] } }, tenants: [{ id: "local", admins: ["root"], projects: [project("alpha", ["alice", "bob"]), project("secret", ["bob"])] }],
	}, { T }, dir), () => {});
	t.after(() => runtime.close());
	const seen = async (actor: string) => {
		const body = await (await fetch(`${runtime.url}/api/v1/inbox`, { headers: { authorization: `Bearer ${T}`, "x-actor": actor } })).json() as { items: any[]; digest: any[] };
		const [item] = [...body.items, ...body.digest].filter((i) => i.project === "alpha");
		return { points: item.points, blocking: item.blocking, score: Math.round(item.score) };
	};
	assert.deepEqual(await seen("alice"), { points: 1, blocking: 0, score: 2 });
	// 看不出是谁、多大，但有人在等这件事，免打扰时照样要打断
	const clock = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString().slice(11, 16);
	const set = await fetch(`${runtime.url}/api/v1/me/focus`, { method: "POST", headers: { authorization: `Bearer ${T}`, "x-actor": "alice", "content-type": "application/json" }, body: JSON.stringify({ quiet: { from: clock(-2), to: clock(2) }, digestAt: [], timeZone: "UTC" }) });
	assert.equal(set.status, 200);
	const quiet = await (await fetch(`${runtime.url}/api/v1/inbox`, { headers: { authorization: `Bearer ${T}`, "x-actor": "alice" } })).json() as { items: any[]; digest: any[]; quietUntil?: number };
	assert.ok(quiet.quietUntil);
	assert.deepEqual([quiet.items.length, quiet.digest.length], [1, 0]);
	assert.deepEqual(await seen("bob"), { points: 9, blocking: 1, score: 20 });
});
