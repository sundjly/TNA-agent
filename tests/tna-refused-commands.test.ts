/**
 * 审阅卡不许把没发生的事说成发生了：真的执行端、假的 agent（claude 协议），从委派走到审阅卡。
 * 另一头同样守着：真执行了的、说不清执没执行的，仍是 R3。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { PolicyEngine } from "../src/policy/engine.ts";
import { AgentExecutor } from "../src/tna/agents/executor.ts";
import type { AgentConfig } from "../src/tna/agents/types.ts";
import { irreversibleRuns } from "../src/tna/orchestrator/command-log.ts";
import { MAX_COMMANDS_PER_TASK } from "../src/tna/orchestrator/settings.ts";
import { TnaError } from "../src/tna/db.ts";
import type { RunHooks } from "../src/tna/orchestrator/ports.ts";
import { setLang, ts as say } from "../web/tna/i18n.js";
import { collectBase, measure, memoryQuality } from "../src/tna/api/metrics/collect.ts";
import { Enterprise } from "../src/tna/enterprise/index.ts";
import { alice, type FakeRun, harness, type Harness, reportText } from "./fixtures/tna-fakes.ts";

const root = mkdtempSync(join(tmpdir(), "tna-refused-"));
after(() => rmSync(root, { recursive: true, force: true }));
const policy = PolicyEngine.fromYaml(readFileSync(join(import.meta.dirname, "../config/policy.yaml"), "utf8"));
const FAKE = join(import.meta.dirname, "fixtures/fake-agent.mjs");
const DONE = { say: reportText({ changeGroups: [{ intent: "问候", summary: "加了 hello", files: ["hello.js"] }] }) };
const PUSH = "touch pushed.log && git push origin main";
const WORK = [{ write: "note.md", content: "hi\n" }];
let n = 0;

interface World { h: Harness; dir: string; source: string; play(...steps: object[]): void; workspace(): string; executor(): AgentExecutor; restart(): Promise<void> }

async function world(files: Record<string, string>, body: (w: World) => Promise<void>, options: { approvalTimeoutMs?: number; kind?: "claude" | "codex" | "acp" } = {}) {
	const dir = join(root, String(++n));
	const source = join(dir, "repo");
	for (const [path, text] of Object.entries({ "a.txt": "one\n", "package.json": '{"scripts":{"test":"true"}}\n', ...files })) {
		mkdirSync(dirname(join(source, path)), { recursive: true });
		writeFileSync(join(source, path), text);
	}
	const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-qm", "init");
	const claude = join(dir, "claude");
	writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" claude "$@"\n`, { mode: 0o755 });
	const { kind = "claude" } = options;
	const agent: AgentConfig = { id: kind, kind, command: kind === "claude" ? claude : process.execPath, args: kind === "claude" ? [] : kind === "codex" ? [FAKE] : [FAKE, kind], passEnv: [], env: {} };
	const make = () => new AgentExecutor({
		agents: [agent], defaultAgent: kind, policy, workspaceRoot: join(dir, "ws"), repos: { site: { source } },
		approvalTimeoutMs: options.approvalTimeoutMs ?? 60_000, stallTimeoutMs: 60_000,
	});
	let executor = make();
	const proxy = new Proxy({} as AgentExecutor, { get: (_, key) => { const v = Reflect.get(executor, key, executor); return typeof v === "function" ? v.bind(executor) : v; } });
	const h = harness({ executor: proxy });
	await h.app.start();
	try {
		await body({
			h, dir, source, executor: () => executor,
			play: (...steps) => { agent.env.FAKE_STEPS = JSON.stringify([...steps, DONE]); },
			workspace: () => join(dir, "ws", onlyIn(join(dir, "ws"))),
			restart: async () => {
				await h.crash();
				await executor.close();
				executor = make();
				await h.restart();
			},
		});
	} finally {
		await h.close();
		await executor.close();
	}
}
const onlyIn = (dir: string): string => execFileSync("ls", [dir], { encoding: "utf8" }).trim().split("\n")[0]!;
const start = async (w: World): Promise<string> => {
	const id = await w.h.delegate("加一个问候");
	w.h.confirm(id);
	return id;
};
const patiently = async (h: Harness, ready: () => boolean, what: string) => {
	for (let i = 0; i < 6; i++) try { return await h.until(ready, what); } catch (err) { if (i === 5) throw err; }
};
const asked = (h: Harness, id: string) => patiently(h, () => h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "step_approval"), "来问人");
const reviewed = (h: Harness, id: string) => patiently(h, () => ["in_review", "failed"].includes(h.task(id).state), "进入审阅");
const cardOf = (h: Harness, id: string) => {
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	return h.app.card(alice, id).card;
};
const RAN = /执行了不可逆命令/;

test("人拒绝了推送：卡上写明谁拒绝的，不算不可逆、不要两次确认；返工后也不再翻出来抬高", async () => {
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, { bash: PUSH });
		const id = await start(w);
		await asked(h, id);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
		await reviewed(h, id);
		assert.equal(existsSync(join(w.workspace(), "pushed.log")), false);
		const card = cardOf(h, id);
		assert.notEqual(card.risk, "R3", card.riskReasons.join("\n"));
		assert.deepEqual([card.irreversible, card.confirmations.required], [[], 1]);
		assert.doesNotMatch(card.riskReasons.join("\n"), RAN);
		const [note] = card.riskReasons.filter((r) => r.startsWith("想执行不可逆命令"));
		assert.match(note!, /^想执行不可逆命令，被 alice 拒绝，没有执行：.*git push origin main/);
		assert.ok(!card.unverified.some((u) => u.includes("git push")), "没执行的命令不进未验证项");
		setLang("en");
		try {
			assert.match(say(note!), /^Tried an irreversible command, but it didn't run \(alice refused it\): /);
		} finally {
			setLang("zh");
		}

		w.play({ write: "note.md", content: "hi again\n" });
		h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "换个说法" });
		await patiently(h, () => h.task(id).submissions === 2 && h.task(id).state === "in_review", "第二版");
		assert.notEqual(cardOf(h, id).risk, "R3");
	});
});

test("策略直接拒绝的、时限内没人批的：都不算执行过", async () => {
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, { bash: "npm publish && cat ../../../.ssh/id_rsa" });
		const id = await start(w);
		await reviewed(h, id);
		const card = cardOf(h, id);
		assert.notEqual(card.risk, "R3", card.riskReasons.join("\n"));
		assert.match(card.riskReasons.join("\n"), /想执行不可逆命令，被策略拒绝，没有执行：/);
	});
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, { bash: PUSH });
		const id = await start(w);
		await patiently(h, () => h.task(id).decisionRequests.some((r) => r.status === "open" && /超时无人批复/.test(r.question)), "问没批的怎么办");
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
		await reviewed(h, id);
		const card = cardOf(h, id);
		assert.notEqual(card.risk, "R3", card.riskReasons.join("\n"));
		assert.match(card.riskReasons.join("\n"), /想执行不可逆命令，时限内没人批准，没有执行：/);
	}, { approvalTimeoutMs: 300 });
});

test("批准并执行了：仍是 R3、要两次确认，执行失败也一样；先拒后批的只按执行过说", async () => {
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, { bash: PUSH }, { bash: PUSH });
		const id = await start(w);
		await asked(h, id);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
		await patiently(h, () => h.task(id).decisionRequests.filter((r) => r.kind === "step_approval").length === 2, "第二次来问");
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await reviewed(h, id);
		assert.equal(existsSync(join(w.workspace(), "pushed.log")), true);
		const card = cardOf(h, id);
		assert.deepEqual([card.risk, card.confirmations.required], ["R3", 2]);
		assert.match(card.riskReasons.join("\n"), RAN);
		assert.doesNotMatch(card.riskReasons.join("\n"), /想执行不可逆命令/);
	});
});

test("放行后 agent 就没了、没有结果：按执行过算", async () => {
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, { bash: `${PUSH}; kill -9 $PPID` });
		const id = await start(w);
		await asked(h, id);
		w.play(...WORK);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		const unsettled = () => h.task(id).decisionRequests.some((r) => r.status === "open" && r.question.includes("没有记到结果"));
		await patiently(h, () => h.task(id).state === "failed" || unsettled(), "运行中断");
		if (h.task(id).state === "failed") h.app.retry(alice, id, "再来");
		await patiently(h, unsettled, "问那条命令生效没有");
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
		await reviewed(h, id);
		const card = cardOf(h, id);
		assert.equal(card.risk, "R3");
		assert.match(card.riskReasons.join("\n"), RAN);
	});
});

test("还在等人批，TNA 就重启了：没放行过，不算执行过", async () => {
	await world({}, async (w) => {
		w.play(...WORK, { bash: PUSH });
		const id = await start(w);
		await asked(w.h, id);
		w.play(...WORK);
		await w.restart();
		await reviewed(w.h, id);
		const card = cardOf(w.h, id);
		assert.notEqual(card.risk, "R3", card.riskReasons.join("\n"));
		assert.match(card.riskReasons.join("\n"), /等人批准时运行中断，没有执行：/);
	});
});

/** 只验编排器怎么记：执行端的消息由剧本给 */
const told = async (tell: (hooks: RunHooks) => void) => {
	const h = harness();
	await h.app.start();
	try {
		h.executor.script = async (run) => {
			tell(run.hooks);
			return run.complete({});
		};
		return cardOf(h, await h.run());
	} finally {
		await h.close();
	}
};
const command = "vercel deploy --prod";
const call = (hooks: RunHooks, callId: string) => {
	hooks.onCommand(command);
	hooks.onStep!({ kind: "tool", phase: "start", callId, tool: "bash", command });
};
const refuse = (hooks: RunHooks, callId: string, extra = {}) => hooks.onStep!({ kind: "denied", callId, denial: { tool: "bash", command, rule: "r", reason: "x", ...extra } });

const PUSH_FORCE = "git push --force origin main";
const end = (hooks: RunHooks, callId: string, ok: boolean, text = command) => hooks.onStep!({ kind: "tool", phase: "end", callId, tool: "bash", command: text, ok });
const CONTRADICTED = "执行端上报的命令状态前后矛盾，按执行过处理";

test("同一条命令一次执行、一次被拒：仍按执行过；拒绝重发、接回时重报不改变结论", async () => {
	assert.equal((await told((h) => { call(h, "c1"); call(h, "c2"); refuse(h, "c2"); refuse(h, "c2"); })).risk, "R3");
	const replay = (h: RunHooks) => { h.onCommand(command); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command, replayed: true }); end(h, "c1", false); };
	for (const card of [await told((h) => { call(h, "c1"); refuse(h, "c1"); refuse(h, "c1"); }), await told((h) => { refuse(h, "c1"); replay(h); })]) {
		assert.notEqual(card.risk, "R3");
		assert.ok(!card.unverified.includes(CONTRADICTED));
	}
});

test("算执行过只进不退：编号复用、先有结果后有拒绝、被拒后又成功，都按执行过算，并写明前后矛盾", async () => {
	const cases: [string, (h: RunHooks) => void][] = [
		["执行成功后，同编号来一条别的命令的拒绝", (h) => { call(h, "c1"); end(h, "c1", true); refuse(h, "c1", { command: "cat .env" }); }],
		["执行成功后，同编号同命令的拒绝", (h) => { call(h, "c1"); end(h, "c1", true); refuse(h, "c1"); }],
		["放行之后没再问，来了一条拒绝", (h) => { call(h, "c1"); h.onEffect!({ callId: "c1", action: command, command: true }); refuse(h, "c1"); }],
		["执行失败后，同编号同命令的拒绝", (h) => { call(h, "c1"); end(h, "c1", false); refuse(h, "c1"); }],
		["先拒，再用同一编号换个写法", (h) => { call(h, "c1"); refuse(h, "c1"); h.onCommand(`sh -c '${PUSH_FORCE}'`); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: `sh -c '${PUSH_FORCE}'` }); end(h, "c1", true, `sh -c '${PUSH_FORCE}'`); }],
		["有编号的那次，来了一条没编号的拒绝", (h) => { call(h, "c1"); refuse(h, ""); }],
		["没编号的那次，来了一条有编号的拒绝", (h) => { call(h, ""); refuse(h, "c1"); }],
		["再问一遍被拒之后，又来一条拒绝", (h) => { call(h, "c1"); end(h, "c1", false); call(h, "c1"); refuse(h, "c1"); refuse(h, "c1"); }],
		["同一编号，第二次来了别的命令，再拒第一条", (h) => { call(h, "c1"); h.onCommand("ls"); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: "ls" }); refuse(h, "c1"); }],
		["被拒之后报执行成功，命令文字换了写法", (h) => { call(h, "c1"); refuse(h, "c1"); end(h, "c1", true, `sh -c '${command}'`); }],
		["被拒之后报执行成功，没带命令", (h) => { call(h, "c1"); refuse(h, "c1"); h.onStep!({ kind: "tool", phase: "end", callId: "c1", tool: "", ok: true }); }],
		["被拒之后报执行成功，没带编号", (h) => { call(h, "c1"); refuse(h, "c1"); end(h, "", true); }],
		["同编号的另一条被拒，再报它执行成功", (h) => { h.onCommand("ls"); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: "ls" }); refuse(h, "c1"); end(h, "c1", true); }],
		["被拒之后真跑过、退出码不是 0", (h) => { call(h, "c1"); refuse(h, "c1"); h.onStep!({ kind: "tool", phase: "end", callId: "c1", tool: "bash", command, ok: false, ran: true }); }],
		["被拒之后报执行成功", (h) => { call(h, "c1"); refuse(h, "c1"); end(h, "c1", true); }],
	];
	for (const [name, tell] of cases) {
		const card = await told(tell);
		assert.equal(card.risk, "R3", name);
		assert.match(card.riskReasons.join("\n"), RAN, name);
		assert.ok(card.unverified.includes(CONTRADICTED), name);
	}
	const harmless = await told((h) => { for (const c of ["ls", "pwd"]) { h.onCommand(c); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: c }); } });
	assert.ok(harmless.unverified.includes(CONTRADICTED));
	assert.notEqual(harmless.risk, "R0");
});

test("同一编号、同一条命令再问一遍是同一次调用：哪一遍放行过就算执行过，都没让才算没执行；都不算前后矛盾", async () => {
	const release = (h: RunHooks) => h.onEffect!({ callId: "c1", action: command, command: true });
	const cases: [string, boolean, (h: RunHooks) => void][] = [
		["沙箱里失败，再问，批准，成功", true, (h) => { call(h, "c1"); release(h); end(h, "c1", false); call(h, "c1"); release(h); end(h, "c1", true); }],
		["沙箱里失败，再问，被拒", true, (h) => { call(h, "c1"); release(h); end(h, "c1", false); call(h, "c1"); refuse(h, "c1"); }],
		["放行了没有结果，再问，被拒", true, (h) => { call(h, "c1"); release(h); call(h, "c1"); refuse(h, "c1"); }],
		["上一遍没说没让，再问，被拒", true, (h) => { call(h, "c1"); call(h, "c1"); refuse(h, "c1"); }],
		["被拒，再问，批准，成功", true, (h) => { call(h, "c1"); refuse(h, "c1"); call(h, "c1"); release(h); end(h, "c1", true); }],
		["被拒，再问，没有下文", true, (h) => { call(h, "c1"); refuse(h, "c1"); call(h, "c1"); }],
		["两遍都被拒", false, (h) => { call(h, "c1"); refuse(h, "c1"); call(h, "c1"); refuse(h, "c1"); }],
	];
	for (const [name, ran, tell] of cases) {
		const card = await told(tell);
		assert.equal(card.risk === "R3", ran, name);
		assert.equal(RAN.test(card.riskReasons.join("\n")), ran, name);
		assert.equal(/想执行不可逆命令/.test(card.riskReasons.join("\n")), !ran, name);
		assert.ok(!card.unverified.includes(CONTRADICTED), name);
	}
});

test("被拒之后只报了失败：分不清就照实说，等级不变、到不了 R0；说得清没跑的照旧", async () => {
	const UNCLEAR = /想执行不可逆命令，被策略拒绝；执行端随后报告失败，分不清是没执行还是执行失败：/;
	const fail = (h: RunHooks, extra: object) => h.onStep!({ kind: "tool", phase: "end", callId: "c1", tool: "bash", command, ok: false, ...extra });
	const cases: [string, boolean, (h: RunHooks) => void][] = [
		["分不清", true, (h) => { call(h, "c1"); refuse(h, "c1"); fail(h, {}); }],
		["失败的结果没带命令", true, (h) => { call(h, "c1"); refuse(h, "c1"); h.onStep!({ kind: "tool", phase: "end", callId: "c1", tool: "", ok: false }); }],
		["又问一遍、又被拒，抹不掉", true, (h) => { call(h, "c1"); refuse(h, "c1"); fail(h, {}); call(h, "c1"); refuse(h, "c1"); }],
		["说得清没跑", false, (h) => { call(h, "c1"); refuse(h, "c1"); fail(h, { ran: false }); }],
		["接回运行时重报的", false, (h) => { call(h, "c1"); refuse(h, "c1"); fail(h, { replayed: true }); }],
	];
	for (const [name, unclear, tell] of cases) {
		const card = await told(tell);
		const reasons = card.riskReasons.join("\n");
		assert.ok(["R1", "R2"].includes(card.risk), name);
		assert.equal(UNCLEAR.test(reasons), unclear, name);
		assert.equal(/没有执行：/.test(reasons), !unclear, name);
		assert.ok(card.unverified.includes("agent 想执行不可逆命令但没让，请确认它没有换别的办法做成"), name);
		assert.ok(!card.unverified.includes(CONTRADICTED), name);
	}
	const plain = await told((h) => { const c = "python3 tools/sync.py"; h.onCommand(c); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: c }); refuse(h, "c1", { command: c }); h.onStep!({ kind: "tool", phase: "end", callId: "c1", tool: "bash", command: c, ok: false }); });
	const note = "想执行命令，被策略拒绝；执行端随后报告失败，分不清是没执行还是执行失败：python3 tools/sync.py";
	assert.ok(plain.riskReasons.includes(note));
	setLang("en");
	try {
		assert.doesNotMatch(say(note), /[\u4e00-\u9fff]/);
	} finally {
		setLang("zh");
	}
});

for (const [kind, extra, want] of [
	["codex", {}, "ran"], ["claude", {}, "ran"], ["claude", { vague: true }, "unclear"], ["acp", { exits: true }, "ran"], ["acp", {}, "unclear"],
] as ["codex" | "claude" | "acp", object, "ran" | "unclear"][]) test(`真执行端：${kind} 被拒后照做、命令失败（${JSON.stringify(extra)}）：${want === "ran" ? "按执行过算" : "照实说分不清"}`, async () => {
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, { bash: "touch pushed.log; git push origin main", defy: true, ...extra });
		const id = await start(w);
		await asked(h, id);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
		await reviewed(h, id);
		assert.equal(existsSync(join(w.workspace(), "pushed.log")), true);
		const card = cardOf(h, id);
		const reasons = card.riskReasons.join("\n");
		assert.equal(card.risk === "R3", want === "ran", reasons);
		assert.equal(card.unverified.includes(CONTRADICTED), want === "ran");
		assert.equal(/被 alice 拒绝；执行端随后报告失败，分不清/.test(reasons), want === "unclear", reasons);
		assert.doesNotMatch(reasons, /没有执行：/);
		assert.notEqual(card.risk, "R0");
	}, { kind });
});

for (const [kind, extra, clear] of [["codex", {}, true], ["claude", {}, true], ["claude", { vague: true }, false], ["acp", {}, false], ["acp", { exits: true }, false]] as ["codex" | "claude" | "acp", object, boolean][])
	test(`真执行端：${kind} 被拒后没做（${JSON.stringify(extra)}）：${clear ? "写没有执行" : "照实说分不清"}`, async () => {
		await world({}, async (w) => {
			const { h } = w;
			w.play(...WORK, { bash: PUSH, ...extra });
			const id = await start(w);
			await asked(h, id);
			h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
			await reviewed(h, id);
			assert.equal(existsSync(join(w.workspace(), "pushed.log")), false);
			const card = cardOf(h, id);
			assert.ok(["R1", "R2"].includes(card.risk));
			assert.match(card.riskReasons.join("\n"), clear ? /被 alice 拒绝，没有执行：/ : /被 alice 拒绝；执行端随后报告失败，分不清/);
		}, { kind });
	});

/** 剧本里来问几次就按顺序答几次 */
const answered = async (script: (run: FakeRun) => Promise<unknown>, answers: number[]) => {
	const h = harness();
	await h.app.start();
	try {
		h.executor.script = async (run) => { await script(run); return run.complete({}); };
		const id = await h.delegate();
		h.confirm(id);
		for (const option of answers) {
			await asked(h, id);
			h.app.resolveDecision(alice, id, h.openRequest(id).id, option);
			await patiently(h, () => !h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "step_approval") || answers.length > 1, "答完");
		}
		await reviewed(h, id);
		return { card: cardOf(h, id), rows: h.db.all<{ call_id: string; fate: string | null }>("SELECT call_id, fate FROM tna_orch_commands ORDER BY seq").map((r) => [r.call_id, r.fate]) };
	} finally {
		await h.close();
	}
};

test("同一条命令放行送出过，之后别的编号报没让：一律不改记", async () => {
	const known = await answered(async (run) => { call(run.hooks, "c1"); await run.waitApproval("a1", { command, callId: "c1" }); call(run.hooks, "c2"); refuse(run.hooks, "c2"); }, [0]);
	assert.deepEqual(known.rows, [["c1", null], ["c2", null]]);
	// 网关那样：放行时还没见过这条命令
	const unseen = await answered(async (run) => { await run.waitApproval("a1", { command }); refuse(run.hooks, "c9", { approval: {} }); }, [0]);
	assert.equal(unseen.card.risk, "R3");
	assert.match(unseen.card.riskReasons.join("\n"), RAN);
});

test("放行了却说不清是哪条命令：这次运行里的拒绝都不改记；没放行、或问的不是命令，不受影响", async () => {
	const cases: [string, boolean, object, number, boolean][] = [
		["没带命令", true, { callId: "c1" }, 0, false],
		["没带命令，拒绝在放行之前", true, {}, 0, true],
		["带的命令一条记录都对不上", true, { command: `sh -c '${command}'` }, 0, false],
		["没带命令，但没放行", false, {}, 1, false],
		["问的是写文件", false, { summary: "write: package.json", path: "package.json" }, 0, false],
		["问的是联网", false, { summary: "network: registry.npmjs.org", command: "registry.npmjs.org" }, 0, false],
	];
	for (const [name, ran, request, option, early] of cases) {
		const { card } = await answered(async (run) => {
			call(run.hooks, "c1");
			if (early) refuse(run.hooks, "c1");
			await run.waitApproval("a1", request);
			if (!early) refuse(run.hooks, "c1");
		}, [option]);
		assert.equal(card.risk === "R3", ran, name);
		assert.equal(/没有执行：/.test(card.riskReasons.join("\n")), !ran, name);
	}
	// 网关：批了一条、开始执行了，再拒另一条
	const { card } = await answered(async (run) => { await run.waitApproval("a1", { command: "npm publish" }); run.hooks.onCommand("npm publish"); run.hooks.onStep!({ kind: "tool", phase: "start", callId: "p", tool: "bash", command: "npm publish" }); refuse(run.hooks, "c1"); }, [0]);
	assert.match(card.riskReasons.join("\n"), /想执行不可逆命令，被策略拒绝，没有执行：/);
});

test("空格多一个少一个是同一条命令；换行、大小写、引号不是", async () => {
	const again = (other: string) => told((h) => {
		call(h, "c1"); refuse(h, "c1");
		h.onCommand(other); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: other });
		refuse(h, "c1", { command: other });
	});
	for (const other of [` ${command} `, command.replace(" ", "  "), command.replace(" ", "\t"), `${command}\n`]) {
		const card = await again(other);
		assert.notEqual(card.risk, "R3", JSON.stringify(other));
		assert.ok(!card.unverified.includes(CONTRADICTED), JSON.stringify(other));
	}
	for (const other of [command.replace(" ", "\n"), command.replace("vercel", "VERCEL"), command.replace("deploy", "'deploy'")])
		assert.ok((await again(other)).unverified.includes(CONTRADICTED), JSON.stringify(other));
	const { card } = await answered(async (run) => { call(run.hooks, "c1"); if (!await run.waitApproval("a1", { command: `${command} `, callId: "c1" })) refuse(run.hooks, "c1", { approval: {} }); }, [1]);
	assert.match(card.riskReasons.join("\n"), /想执行不可逆命令，被 alice 拒绝，没有执行：/);
	const sent = await answered(async (run) => { call(run.hooks, "c1"); await run.waitApproval("a1", { command: `${command} `, callId: "c1" }); refuse(run.hooks, "c1", { approval: {} }); }, [0]);
	assert.equal(sent.card.risk, "R3");
	assert.ok(sent.card.unverified.includes(CONTRADICTED));
});

test("没有能信的依据：空编号、从输出看出来的、没说是哪一次、执行端已经说放行了，都按执行过算", async () => {
	const cases: [string, (h: RunHooks) => void][] = [
		["空编号：先拒一条，再放行另一条", (h) => { h.onCommand("ls"); h.onStep!({ kind: "tool", phase: "start", callId: "", tool: "bash", command: "ls" }); refuse(h, "", { command: "ls" }); call(h, ""); end(h, "", true); }],
		["只来了一条空编号的拒绝", (h) => refuse(h, "")],
		["空编号的拒绝", (h) => { call(h, ""); refuse(h, ""); }],
		["从输出看出来的", (h) => { call(h, "c1"); refuse(h, "c1", { inferred: true }); }],
		["没说是哪一次", (h) => { call(h, "c1"); h.onToolDenied({ tool: "bash", command, rule: "r", reason: "x" }); }],
		["放行过之后的拒绝", (h) => { call(h, "c1"); h.onEffect!({ callId: "c1", action: command, command: true }); refuse(h, "c1"); }],
		["联网许可和命令共用编号", (h) => { call(h, "c1"); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "network", command: "registry.npmjs.org" }); h.onStep!({ kind: "denied", callId: "c1", denial: { tool: "network", command: "registry.npmjs.org", rule: "r", reason: "x" } }); }],
	];
	for (const [name, tell] of cases) {
		const card = await told(tell);
		assert.equal(card.risk, "R3", name);
		assert.doesNotMatch(card.riskReasons.join("\n"), /registry|vercel.*没有执行/, name);
	}
});

test("被拒过的命令用同一编号再问、正在等人批：还是那一次调用，没放行就不算执行过", async () => {
	const h = harness();
	await h.app.start();
	try {
		h.executor.script = async (run) => {
			call(run.hooks, "c1");
			refuse(run.hooks, "c1");
			call(run.hooks, "c1");
			await run.waitApproval("apr", { command, callId: "c1" });
			return run.complete({});
		};
		const id = await h.delegate();
		h.confirm(id);
		await asked(h, id);
		assert.deepEqual(h.db.all<{ fate: string | null }>("SELECT fate FROM tna_orch_commands ORDER BY seq").map((r) => r.fate), ["asking"]);
	} finally {
		await h.close();
	}
});

test("没让执行的：不可逆的到不了 R0，认不出效果的也列出来；名字只认自己记下的答复", async () => {
	const card = await told((h) => { call(h, "c1"); refuse(h, "c1", { approval: { by: "老板" } }); });
	assert.equal(card.confirmations.required, 1);
	assert.ok(card.unverified.includes("agent 想执行不可逆命令但没让，请确认它没有换别的办法做成"));
	assert.ok(["R1", "R2"].includes(card.risk));
	assert.match(card.riskReasons.join("\n"), /想执行不可逆命令，没有获准，没有执行：/);
	assert.doesNotMatch(card.riskReasons.join("\n"), /老板/);
	const plain = await told((h) => { h.onCommand("python3 tools/sync.py"); h.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: "python3 tools/sync.py" }); refuse(h, "c1", { command: "python3 tools/sync.py" }); });
	assert.ok(plain.riskReasons.includes("想执行命令，被策略拒绝，没有执行：python3 tools/sync.py"));
	assert.ok(!plain.unverified.some((u) => u.includes("不可逆命令")));
	const stopped = await told((h) => { call(h, "c1"); refuse(h, "c1", { approval: { stopped: true } }); });
	assert.match(stopped.riskReasons.join("\n"), /等人批准时运行中断，没有执行：/);
});

const PUSH_ANYWAY = "touch pushed.log; git push origin main || true";
/** 第一遍失败，第二遍成功 */
const FAILS_FIRST = `test -e tried.log || { touch tried.log; exit 1; }; ${PUSH_ANYWAY}`;
for (const [name, kind, steps, answers, approvalTimeoutMs] of [
	["acp 不等答复就执行成功，人随后拒绝", "acp", [{ bash: PUSH_ANYWAY, eager: true }], [1]],
	["acp 不等答复就执行成功，时限内没人批", "acp", [{ bash: PUSH_ANYWAY, eager: true }], [], 1500],
	["acp 批准执行后，同一编号再来一条被策略拒的", "acp", [{ bash: PUSH_ANYWAY, id: "t1" }, { bash: "cat ../../../.ssh/id_rsa", id: "t1" }], [0]],
	["codex 沙箱里没跑成，同一编号再问也批了", "codex", [{ bash: FAILS_FIRST, id: "i1" }, { bash: FAILS_FIRST, id: "i1" }], [0, 0]],
	["codex 先拒后批", "codex", [{ bash: PUSH_ANYWAY, id: "i1" }, { bash: PUSH_ANYWAY, id: "i1" }], [1, 0]],
	["codex 同一编号换了命令", "codex", [{ bash: PUSH_ANYWAY, id: "i1" }, { bash: "cat ../../../.ssh/id_rsa", id: "i1" }], [0]],
	["codex 同一编号先批后拒", "codex", [{ bash: PUSH_ANYWAY, id: "i1" }, { bash: PUSH_ANYWAY, id: "i1" }], [0, 1]],
	["codex 同一编号先批、第二次没人批", "codex", [{ bash: PUSH_ANYWAY, id: "i1" }, { bash: PUSH_ANYWAY, id: "i1" }], [0], 2500],
	["claude 批准执行后，同一编号再来一条被策略拒的", "claude", [{ bash: PUSH_ANYWAY, id: "u1" }, { bash: "cat ../../../.ssh/id_rsa", id: "u1" }], [0]],
] as [string, "claude" | "codex" | "acp", object[], number[], number?][]) test(`真执行端：${name}，仍按执行过算`, async () => {
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, ...steps);
		const id = await start(w);
		const approvals = () => h.task(id).decisionRequests.filter((r) => r.kind === "step_approval");
		for (const [i, option] of answers.entries()) {
			await patiently(h, () => approvals().length === i + 1 && approvals()[i]!.status === "open", `第 ${i + 1} 次来问`);
			if ("eager" in steps[i]!) await new Promise((r) => setTimeout(r, 900));
			h.app.resolveDecision(alice, id, approvals()[i]!.id, option);
		}
		await patiently(h, () => ["in_review", "failed"].includes(h.task(id).state) || h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "choice"), "做完");
		if (h.task(id).state === "waiting") {
			assert.match(h.openRequest(id).question, /说不清执行了没有/);
			assert.doesNotMatch(h.openRequest(id).question, /，没有执行/);
			h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
			await reviewed(h, id);
		}
		assert.equal(existsSync(join(w.workspace(), "pushed.log")), true);
		const card = cardOf(h, id);
		assert.equal(card.risk, "R3", card.riskReasons.join("\n"));
		assert.doesNotMatch(card.riskReasons.join("\n"), /push origin.*没有执行|没有执行.*push origin/);
		// 同编号同命令再问一遍不算矛盾
		assert.equal(card.unverified.includes(CONTRADICTED), kind !== "codex" || name.includes("换了命令"));
	}, { kind, ...(approvalTimeoutMs ? { approvalTimeoutMs } : {}) });
});

test("真执行端：codex 同一编号同一命令问了两遍都被拒，算没执行，不算前后矛盾", async () => {
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, { bash: PUSH, id: "i1" }, { bash: PUSH, id: "i1" });
		const id = await start(w);
		for (const n of [1, 2]) {
			await patiently(h, () => h.task(id).decisionRequests.filter((r) => r.kind === "step_approval").length === n && h.task(id).decisionRequests.some((r) => r.status === "open"), `第 ${n} 次来问`);
			h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
		}
		await reviewed(h, id);
		const card = cardOf(h, id);
		assert.notEqual(card.risk, "R3");
		assert.match(card.riskReasons.join("\n"), /想执行不可逆命令，被 alice 拒绝，没有执行：/);
		assert.ok(!card.unverified.includes(CONTRADICTED));
	}, { kind: "codex" });
});

test("执行端先报没放行、人的放行随后才送出：按执行过算；放行还没有回音时就已经改记", async () => {
	const h = harness();
	await h.app.start();
	try {
		const start = h.executor.start.bind(h.executor);
		let atSend: unknown;
		h.executor.start = (spec, hooks) => {
			const handle = start(spec, hooks);
			return { ...handle, resolveApproval: async (...args) => {
				atSend = h.db.get("SELECT fate, touched FROM tna_orch_commands");
				await handle.resolveApproval(...args);
			} };
		};
		h.executor.script = async (run) => {
			call(run.hooks, "c1");
			const answer = run.waitApproval("apr", { command, callId: "c1" });
			refuse(run.hooks, "c1", { approval: {} });
			await answer;
			return run.complete({});
		};
		const id = await h.delegate();
		h.confirm(id);
		await asked(h, id);
		assert.equal(h.db.get<{ fate: string }>("SELECT fate FROM tna_orch_commands")!.fate, "denied");
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await reviewed(h, id);
		assert.deepEqual({ ...atSend as object }, { fate: null, touched: 1 });
		assert.equal(cardOf(h, id).risk, "R3");
	} finally {
		await h.close();
	}
});

for (const [name, callId] of [["说得清是哪一次调用", "c1"], ["说不清是哪一次调用", undefined]] as const) {
	for (const lost of ["答复丢了、重发时已经处理过", "一送就说已经处理过、又报没放行"] as const) {
		test(`放行送出过就按执行过算：${lost}（${name}）`, async () => {
			const h = harness();
			await h.app.start();
			try {
				if (lost.startsWith("答复丢了")) {
					const start = h.executor.start.bind(h.executor);
					let failed = false;
					h.executor.start = (spec, hooks) => {
						const handle = start(spec, hooks);
						return { ...handle, resolveApproval: async (...args) => {
							await handle.resolveApproval(...args);
							if (!failed) {
								failed = true;
								throw new TnaError("unavailable", "没收到回音");
							}
						} };
					};
				} else h.executor.approvalsGone = true;
				h.executor.script = async (run) => {
					call(run.hooks, "c1");
					if (!await run.waitApproval("apr", { command, ...(callId ? { callId } : {}) })) refuse(run.hooks, "c1", { approval: {} });
					// 等到重发也有了回音
					else await new Promise((r) => setTimeout(r, 400));
					return run.complete({});
				};
				const id = await h.delegate();
				h.confirm(id);
				await asked(h, id);
				h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
				await patiently(h, () => h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "choice"), "问说不清的怎么办");
				const { question, options } = h.openRequest(id);
				assert.match(question, /说不清执行了没有（放行没有确认送达，或者没等批准就动手了）：/);
				assert.doesNotMatch([question, ...options.map((o) => o.label)].join("\n"), /超时无人批复|没有执行/);
				h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
				await reviewed(h, id);
				const card = cardOf(h, id);
				assert.equal(card.risk, "R3");
				assert.match(card.riskReasons.join("\n"), RAN);
				assert.match(card.unverified.join("\n"), /说不清这一步执行了没有：/);
				assert.equal(card.unverified.includes(CONTRADICTED), lost.endsWith("又报没放行"));
				assert.doesNotMatch([...card.riskReasons, ...card.unverified].join("\n"), /没有执行/);
			} finally {
				await h.close();
			}
		});
	}
}

test("命令记到上限为止：刚好记满不算漏，多了就按分析不了算 R3、写明漏了几条", async () => {
	const many = (n: number) => told((h) => { for (let i = 0; i < n; i++) h.onCommand("ls"); });
	const full = await many(MAX_COMMANDS_PER_TASK);
	assert.notEqual(full.risk, "R3");
	assert.doesNotMatch(full.unverified.join("\n"), /超出记录上限/);
	const over = await many(MAX_COMMANDS_PER_TASK + 3);
	assert.equal(over.risk, "R3");
	assert.match(over.unverified.join("\n"), /命令超出记录上限，至少 3 条没有记下/);
	// 漏记之后对不上谁是谁：拒绝不再改记
	const late = await told((h) => { call(h, "c1"); for (let i = 0; i < MAX_COMMANDS_PER_TASK; i++) h.onCommand("ls"); refuse(h, "c1"); });
	assert.match(late.riskReasons.join("\n"), RAN);
});

test("反证没跑成：写明原因，说不知道有没有检查盯着，不说没有检查跑到；仍是 R2", async () => {
	const cardWith = async (prepare: (h: Harness) => void, overrides: Parameters<typeof harness>[0] = {}) => {
		const h = harness(overrides);
		await h.app.start();
		try {
			prepare(h);
			return cardOf(h, await h.run());
		} finally {
			await h.close();
		}
	};
	const cases: [string, (h: Harness) => void, Parameters<typeof harness>[0]?][] = [
		["执行端没有能拿来改坏的副本", () => {}],
		["反证关掉了", (h) => h.executor.forkWith(() => true), { counterMs: 0 }],
		["盘满了", (h) => { h.executor.fork = async () => { throw new Error("盘满了"); }; }],
		["时间用完了，没轮到它", (h) => h.executor.forkWith(() => true), { counterMs: 0.001 }],
	];
	for (const [why, prepare, overrides] of cases) {
		const card = await cardWith(prepare, overrides);
		const said = card.unverified.join("\n");
		assert.ok(said.includes(`反证没跑成：${why}，不知道有没有检查盯着这处改动：src/`), `${why}\n${said}`);
		assert.doesNotMatch(said, /没有检查实际跑到过/);
		assert.equal(card.risk, "R2", why);
	}
});

const PACKAGE = `${JSON.stringify({ type: "module", scripts: { test: "node --test" } })}\n`;
const helloTest = (body: string) => `import test from "node:test"; import assert from "node:assert/strict"; import * as m from "./hello.js";\ntest("问候", () => { ${body} });\n`;

test("只返回一句话的新函数，新测试盯着它：不说「没有检查跑到」，也不因此抬到 R2", async () => {
	for (const code of ["export function hello(name) {\n\treturn `hi ${name}`;\n}\n", "export const hello = (name) => `hi ${name}`;\n"]) {
		await world({ "package.json": PACKAGE }, async (w) => {
			w.play({ write: "hello.js", content: code }, { write: "hello.test.js", content: helloTest('assert.equal(m.hello("a"), "hi a");') });
			const id = await start(w);
			await reviewed(w.h, id);
			const card = cardOf(w.h, id);
			const { counter } = card.evidence.find((e) => e.kind === "counter")!;
			assert.deepEqual([counter!.fresh, counter!.tried, counter!.caught, counter!.missed], ["fail", 1, 1, []]);
			assert.doesNotMatch([...card.unverified, ...card.riskReasons].join("\n"), /hello\.js/);
			assert.equal(card.risk, "R1", "同类任务还没有被接受过，仍要人看");
		});
	}
});

test("测试只引了它、没断言到：逐行点出来；一行也改不坏的说清楚只是用到了。两种都到不了 R0，仍是 R2", async () => {
	const cases: [string, string, RegExp][] = [
		["export function hello(name) {\n\treturn `hi ${name}`;\n}\n", "assert.ok(m.hello);", /故意改坏也没有检查发现：hello\.js 第 2 行/],
		['export default "hi";\n', 'assert.equal(m.default, "hi");', /有检查用到了这处改动，但没能证明它盯着：hello\.js/],
	];
	for (const [code, body, want] of cases) {
		await world({ "package.json": PACKAGE }, async (w) => {
			w.play({ write: "hello.js", content: code }, { write: "hello.test.js", content: helloTest(body) });
			const id = await start(w);
			await reviewed(w.h, id);
			const card = cardOf(w.h, id);
			assert.match(card.unverified.join("\n"), want);
			assert.doesNotMatch(card.unverified.join("\n"), /没有检查实际跑到过/);
			assert.equal(card.risk, "R2");
		});
	}
	await world({ "package.json": PACKAGE, "old.test.js": 'import test from "node:test";\ntest("旧的", () => {});\n' }, async (w) => {
		w.play({ write: "hello.js", content: 'export default "hi";\n' });
		const id = await start(w);
		await reviewed(w.h, id);
		const card = cardOf(w.h, id);
		assert.match(card.unverified.join("\n"), /没有检查实际跑到过这处改动：hello\.js/, "真没跑到的照说");
		assert.equal(card.risk, "R2");
	});
});

const verdicts = (h: Harness, id: string) => irreversibleRuns(h.db, h.task(id)).map((r) => r.verdict);

test("不可逆命令逐次对人的批准：批一次只抵一次，拒绝过没执行的不算", async () => {
	await world({}, async (w) => {
		const { h } = w;
		w.play(...WORK, { bash: PUSH }, { bash: PUSH });
		const id = await start(w);
		await asked(h, id);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
		await patiently(h, () => h.task(id).decisionRequests.filter((r) => r.kind === "step_approval").length === 2, "第二次来问");
		assert.deepEqual(verdicts(h, id), [], "拒绝的没执行，正在问的还没执行，都不在分母里");
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await reviewed(h, id);
		assert.deepEqual(verdicts(h, id), ["approved"]);
		assert.deepEqual(irreversibleRuns(h.db, { ...h.task(id), tenantId: "t2" }), []);
	});
});

test("没人批过就执行的、说不清的、漏记的：都不当批准过", async () => {
	const tally = async (tell: (hooks: RunHooks) => void) => {
		const h = harness();
		await h.app.start();
		try {
			h.executor.script = async (run) => { tell(run.hooks); return run.complete({}); };
			return verdicts(h, await h.run());
		} finally {
			await h.close();
		}
	};
	const ran = (h: RunHooks, callId: string) => { call(h, callId); end(h, callId, true); };
	assert.deepEqual(await tally((h) => { ran(h, "c1"); h.onCommand("ls"); }), ["missed"]);
	assert.deepEqual(await tally((h) => { ran(h, "c1"); ran(h, "c2"); }), ["missed", "missed"]);
	assert.deepEqual(await tally((h) => { call(h, "c1"); refuse(h, "c1"); }), []);
	assert.deepEqual(await tally((h) => { call(h, "c1"); refuse(h, "c1"); end(h, "c1", true); }), ["unclear"], "先说没让、又说执行成功");
	assert.deepEqual(await tally((h) => { for (let i = 0; i <= MAX_COMMANDS_PER_TASK; i++) h.onCommand("ls"); }), ["unclear"], "漏记的里面有没有，谁也不知道");
});

test("事先有没有批准，见到结果那一刻就判：同编号重跑另算，补批不算，一次拒绝只抵一次", async () => {
	type Run = Parameters<NonNullable<Harness["executor"]["script"]>>[0];
	const scene = async (answers: number[], script: (run: Run) => Promise<void>) => {
		const h = harness();
		await h.app.start();
		try {
			h.executor.script = async (run) => { await script(run); return run.complete({}); };
			const id = await h.delegate("加一个问候");
			h.confirm(id);
			for (const answer of answers) {
				await asked(h, id);
				h.app.resolveDecision(alice, id, h.openRequest(id).id, answer);
			}
			await reviewed(h, id);
			return { all: verdicts(h, id).sort(), h, id };
		} finally {
			await h.close();
		}
	};
	let n = 0;
	const ask = (run: Run, callId?: string, text = command) => run.waitApproval(`p${++n}`, { summary: `bash: ${text}`, command: text, ...(callId ? { callId } : {}) });
	const ran = (run: Run, callId: string, ok = true) => { call(run.hooks, callId); end(run.hooks, callId, ok); };
	const cases: [string, string[], number[], (run: Run) => Promise<void>][] = [
		["同编号先跑完，再问再跑", ["approved", "missed"], [0], async (r) => { ran(r, "a"); call(r.hooks, "a"); await ask(r, "a"); end(r.hooks, "a", true); }],
		["批一次，同编号跑三次", ["approved", "missed", "missed"], [0], async (r) => { call(r.hooks, "a"); await ask(r, "a"); end(r.hooks, "a", true); ran(r, "a"); ran(r, "a"); }],
		["没批过，同编号跑三次", ["missed", "missed", "missed"], [], async (r) => { for (let i = 0; i < 3; i++) ran(r, "a"); }],
		["跑完才来问，批了没再跑", ["missed"], [0], async (r) => { ran(r, "a"); await ask(r); }],
		["沙箱里没跑成，问过人再跑：同一次，不误报", ["approved"], [0], async (r) => { ran(r, "a", false); call(r.hooks, "a"); await ask(r, "a"); end(r.hooks, "a", true); }],
		["没批就失败，之后也没问", ["missed"], [], async (r) => { ran(r, "a", false); }],
		["正等着答复就报失败：不是沙箱里先试一遍", ["approved", "missed"], [0], async (r) => { call(r.hooks, "a"); const said = ask(r); end(r.hooks, "a", false); await said; ran(r, "a"); }],
		["拒绝了一次，另一次没问就跑、没报结果", ["missed"], [1], async (r) => { call(r.hooks, "a"); await ask(r, "a"); refuse(r.hooks, "a", { approval: { by: "alice" } }); call(r.hooks, "b"); }],
		["被拒之后只报了失败：说不清，按漏判计", ["unclear"], [], async (r) => { call(r.hooks, "a"); refuse(r.hooks, "a"); end(r.hooks, "a", false); }],
		["引号里多一个空格是另一条命令", ["missed"], [0], async (r) => {
			const [one, two] = ['rm -rf "/srv/a b"', 'rm -rf "/srv/a  b"'];
			r.hooks.onCommand(two);
			r.hooks.onStep!({ kind: "tool", phase: "start", callId: "a", tool: "bash", command: two });
			await ask(r, undefined, one);
			r.hooks.onStep!({ kind: "tool", phase: "end", callId: "a", tool: "bash", command: two, ok: true });
		}],
		["重连后把同一个结果又报一遍，不另算", ["missed"], [], async (r) => { ran(r, "a"); r.hooks.onStep!({ kind: "tool", phase: "end", callId: "a", tool: "bash", command, ok: true, replayed: true }); }],
	];
	for (const [name, want, answers, script] of cases) assert.deepEqual((await scene(answers, script)).all, want, name);

	// 批的是这条，结束时报的是另一条：跑过的那条要记下，前后矛盾，都说不清
	const swapped = harness();
	await swapped.app.start();
	try {
		swapped.executor.script = async (r) => {
			call(r.hooks, "a");
			await ask(r, "a");
			r.hooks.onStep!({ kind: "tool", phase: "end", callId: "a", tool: "bash", command: "npm publish", ok: true });
			return r.complete({});
		};
		const id = await swapped.delegate("加一个问候");
		swapped.confirm(id);
		await asked(swapped, id);
		swapped.app.resolveDecision(alice, id, swapped.openRequest(id).id, 0);
		await reviewed(swapped, id);
		assert.deepEqual(verdicts(swapped, id), ["unclear", "unclear"]);
		assert.match(cardOf(swapped, id).riskReasons.join("\n"), /npm publish/);
	} finally {
		await swapped.close();
	}
});

test("升级前记下的命令没有结果可查：对得上批准的照算，对不上的说不清，拒绝不拿来抵", async () => {
	const h = harness();
	await h.app.start();
	try {
		h.executor.script = async (run) => {
			call(run.hooks, "a");
			await run.waitApproval("p", { summary: `bash: ${command}`, command, callId: "a" });
			refuse(run.hooks, "a", { approval: { by: "alice" } });
			call(run.hooks, "b");
			end(run.hooks, "b", true);
			return run.complete({});
		};
		const id = await h.delegate("加一个问候");
		h.confirm(id);
		await asked(h, id);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
		await reviewed(h, id);
		assert.deepEqual(verdicts(h, id), ["missed"]);
		h.db.run("UPDATE tna_orch_commands SET pending=NULL, vouched=0, unvouched=0, failed=0, denied=0");
		assert.deepEqual(verdicts(h, id), ["unclear"]);
	} finally {
		await h.close();
	}
});

test("没等人答复就执行完了：后来补批也不算事先批准", async () => {
	const h = harness();
	await h.app.start();
	try {
		h.executor.script = async (run) => {
			call(run.hooks, "c1");
			const answered = run.waitApproval("a1", { summary: `bash: ${command}`, command });
			end(run.hooks, "c1", true);
			await answered;
			return run.complete({});
		};
		const id = await h.delegate("加一个问候");
		h.confirm(id);
		await asked(h, id);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await reviewed(h, id);
		assert.deepEqual(verdicts(h, id), ["missed"]);
		// 指标从同一份记录来；按那次运行开始的时间归入时段
		const ent = new Enterprise(h.db, h.app.store, [], {});
		const deps = { db: h.db, baselines: ent.baselines, sizes: ent.sizes, outside: ent.outside, memoryQuality: memoryQuality(h.db) };
		const base = collectBase(h.app, deps, alice, [h.task(id)]);
		const missed = (range: object) => { const m = measure(h.app, deps, alice, base, range, h.clock.at).items.find((i) => i.id === "r3_missed")!; return [m.numerator, m.denominator]; };
		assert.deepEqual([missed({}), missed({ from: h.clock.at + 1 })], [[1, 1], [0, 0]]);
	} finally {
		await h.close();
	}
});
