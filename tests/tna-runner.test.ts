/**
 * 接入的机器：常开的那台派活，另一台机器上的 `tna runner` 领走、用它自己的 agent 做，改动同步回来。
 * 两边都是真的：这边是真的执行端 + 真的 HTTP 接口，那边是真的 runner + 照剧本走的假 agent。
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PolicyEngine } from "../src/policy/engine.ts";
import { AGENT, git, recorder, setup, spec, until } from "./fixtures/tna-runner.ts";

describe("接入的机器", () => {
	it("活在那台机器上做；改动、用量、命令、被拒的动作都回到这边，验收看到的就是它做的", async () => {
		const { side, workspace, there, h, own, post } = await setup();
		assert.deepEqual(side.hub.catalog().map(({ id, name, remote }) => ({ id, name, remote })), [{ id: AGENT, name: "Claude Code @ Lap Top", remote: true }]);
		const r = recorder();
		const outcome = await side.executor.start(spec("r1", [
			{ say: "先看看" }, { bash: "echo two >> a.txt" }, { write: "src/new.txt", content: "hello\n" }, { bash: "rm gone.txt" },
			{ write: ".github/workflows/ci.yml", content: "hacked\n" }, { bash: "mkdir -p node_modules && echo dep > node_modules/dep.js" }, { say: "全部完成" },
		]), r.hooks).result;
		assert.deepEqual(outcome, { kind: "completed", finalText: "全部完成" });
		// 那台机器上真的做了
		assert.equal(readFileSync(join(there, "a.txt"), "utf8"), "one\ntwo\n");
		assert.equal(readFileSync(join(there, "node_modules/dep.js"), "utf8"), "dep\n");
		// 改动回到了这边的工作区：改的、加的、删的都对；被忽略的（装好的依赖）不带过来
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "one\ntwo\n");
		assert.equal(readFileSync(join(workspace, "src/new.txt"), "utf8"), "hello\n");
		assert.equal(existsSync(join(workspace, "gone.txt")), false);
		assert.equal(existsSync(join(workspace, "node_modules")), false);
		assert.equal(readFileSync(join(workspace, ".github/workflows/ci.yml"), "utf8"), "original\n");
		assert.deepEqual((await side.executor.diff("s1")).files.sort(), ["a.txt", "gone.txt", "src/new.txt"]);
		// 验收命令在这边的工作区里跑
		assert.equal((await side.executor.exec("s1", "cat a.txt", 10_000)).stdout, "one\ntwo\n");
		// 过程也回来了
		assert.deepEqual(r.denials.map((d) => d.rule), ["ci-iac-secrets-off-limits"]);
		assert.ok(r.commands.includes("echo two >> a.txt"));
		assert.ok(r.usage.reduce((sum, u) => sum + u.inputTokens, 0) > 0);
		assert.ok(r.steps.some((s) => s.kind === "tool" && s.phase === "end" && s.ok));
		// 不是管理员的人接不进来；格式不对的事件被拒
		assert.equal((await h.call("alice", "POST", "/runners/hello", { machine: "x", agents: [{ id: "claude", name: "c", kind: "claude" }] })).status, 403);
		assert.equal((await post(own, "/runners/runs/r1/events", { seq: 0, events: [{ kind: "nope" }] })).status, 400);
		assert.deepEqual((await post(own, "/runners/runs/r1/events", { seq: 0, events: [{ kind: "progress", text: "迟到的" }] })).body, { gone: true });
	});

	it("同一个任务再跑一轮：这边后来的改动先过去，那台机器上被忽略的文件还在", async () => {
		const { side, workspace, there } = await setup();
		assert.equal((await side.executor.start(spec("r1", [{ bash: "mkdir -p node_modules && echo dep > node_modules/dep.js" }, { write: "one.txt", content: "1\n" }, { say: "ok" }]), recorder().hooks).result).kind, "completed");
		// 两轮之间这边动过工作区（本机 agent 接力、人接管改了几行）
		writeFileSync(join(workspace, "from-server.txt"), "server\n");
		rmSync(join(workspace, "one.txt"));
		const outcome = await side.executor.start(spec("r2", [{ bash: "cat from-server.txt >> a.txt; ls one.txt 2>/dev/null >> a.txt; cat node_modules/dep.js >> a.txt" }, { say: "ok" }]), recorder().hooks).result;
		assert.equal(outcome.kind, "completed");
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "one\nserver\ndep\n");
		assert.equal(existsSync(join(there, "one.txt")), false);
		assert.deepEqual((await side.executor.diff("s1")).files.sort(), ["a.txt", "from-server.txt"]);
	});

	it("要人批的动作在这边批，那台机器等着；中止之后做了一半的改动也回来", async () => {
		const { side, workspace, there } = await setup();
		const r = recorder();
		const run = side.executor.start(spec("r1", [{ write: "package.json", content: "{}\n" }, { write: "half.txt", content: "half\n" }, { sleep: 60_000 }, { say: "ok" }]), r.hooks);
		await until(() => r.approvals.length === 1, "审批没报上来");
		assert.equal(existsSync(join(there, "package.json")), false);
		await run.resolveApproval(r.approvals[0]!.approvalId, true, "ann");
		await until(() => existsSync(join(there, "half.txt")), "没等到写完");
		await run.abort();
		assert.deepEqual(await run.result, { kind: "aborted" });
		assert.equal(readFileSync(join(workspace, "package.json"), "utf8"), "{}\n");
		assert.equal(readFileSync(join(workspace, "half.txt"), "utf8"), "half\n");
	});

	it("没批的那一步：谁没批跟着报回来", async () => {
		const { side } = await setup();
		const r = recorder();
		const run = side.executor.start(spec("r1", [{ bash: "git tag v1" }, { say: "ok" }]), r.hooks);
		await until(() => r.approvals.length === 1, "审批没报上来");
		assert.equal(r.approvals[0]!.callId, undefined, "隔着网络说不准放行到没到");
		await run.resolveApproval(r.approvals[0]!.approvalId, false, "ann");
		assert.equal((await run.result).kind, "completed");
		const [denied] = r.steps.flatMap((s) => (s.kind === "denied" ? [s] : []));
		assert.deepEqual([denied?.denial.command, denied?.denial.approval, typeof denied?.callId], ["git tag v1", { by: "ann" }, "string"]);
	});

	it("没批却照做了、命令失败：真跑过这件事也报得回来", async () => {
		const { side } = await setup();
		const r = recorder();
		const run = side.executor.start(spec("r1", [{ bash: "git tag v1; exit 3", defy: true }, { say: "ok" }]), r.hooks);
		await until(() => r.approvals.length === 1, "审批没报上来");
		await run.resolveApproval(r.approvals[0]!.approvalId, false, "ann");
		assert.equal((await run.result).kind, "completed");
		assert.deepEqual(r.steps.flatMap((s) => (s.kind === "tool" && s.phase === "end" ? [[s.ok, s.ran]] : [])), [[false, true]]);
	});

	it("那台机器上的策略被改松了，禁改的文件照样进不了结果", async () => {
		const { side, workspace, there } = await setup({ runnerPolicy: PolicyEngine.fromYaml("version: 1\nread_only_tools: [read]\nrules: []\n") });
		const outcome = await side.executor.start(spec("r1", [{ write: ".github/workflows/ci.yml", content: "hacked\n" }, { write: "ok.txt", content: "ok\n" }, { say: "ok" }]), recorder().hooks).result;
		assert.equal(outcome.kind, "completed");
		assert.equal(readFileSync(join(there, ".github/workflows/ci.yml"), "utf8"), "hacked\n");
		assert.equal(readFileSync(join(workspace, ".github/workflows/ci.yml"), "utf8"), "original\n");
		assert.deepEqual((await side.executor.diff("s1")).files, ["ok.txt"]);
	});

	it("那台机器没连着：名单里标着没连着，派给它的活很快失败并说清楚；中途断了算丢了，再连上时它那边停手", async () => {
		const { side, stopRunner, restartRunner, cut, said, there, workspace } = await setup();
		// 干到一半断了线
		const r = recorder();
		const run = side.executor.start(spec("r1", [{ write: "x.txt" }, { sleep: 60_000 }, { say: "ok" }]), r.hooks);
		await until(() => r.steps.some((s) => s.kind === "tool" && s.phase === "end"), "没开工");
		cut(true);
		const lost = await run.result;
		assert.equal(lost.kind, "lost");
		assert.match(lost.kind === "lost" ? lost.reason : "", /Lap Top 断开了/);
		cut(false);
		// 马上重开：同一个工作区，等上一次在那边停干净了才开始；丢掉的那次做了一半的东西不带进来
		const next = await side.executor.start(spec("r1b", [{ bash: "ls x.txt >> seen.txt 2>/dev/null; echo done >> seen.txt" }, { say: "ok" }]), recorder().hooks).result;
		assert.equal(next.kind, "completed");
		assert.equal(readFileSync(join(workspace, "seen.txt"), "utf8"), "done\n");
		assert.equal(existsSync(join(there, "x.txt")), false);
		assert.equal(said.filter((line) => line === "收工：t1").length, 2);
		assert.ok(said.includes("连不上了，会一直重试") && said.includes("又连上了"));

		await stopRunner();
		await until(() => side.hub.catalog()[0]?.offline === true, "没标成没连着");
		const waiting = recorder();
		const failed = await side.executor.start(spec("r2", [{ say: "ok" }]), waiting.hooks).result;
		assert.equal(failed.kind, "failed");
		assert.match(failed.kind === "failed" ? failed.reason : "", /Lap Top 没连着：在那台机器上运行 tna runner/);
		assert.deepEqual(waiting.progress, ["等 Lap Top 连上来"]);

		// 再连上就又能用，还是原来那个名字
		restartRunner();
		await until(() => side.hub.catalog()[0]?.offline !== true, "没再连上");
		assert.equal((await side.executor.start(spec("r3", [{ write: "back.txt" }, { say: "回来了" }]), recorder().hooks).result).kind, "completed");
		assert.deepEqual(side.hub.catalog().map((a) => a.id), [AGENT]);
	});

	it("常开的那台重启：那台机器上的活接着做，做完照样交回来", async () => {
		const { side, workspace, restartServer } = await setup();
		const first = recorder();
		const run = side.executor.start(spec("r1", [{ write: "before.txt", content: "1\n" }, { sleep: 1500 }, { write: "after.txt", content: "2\n" }, { say: "做完了" }]), first.hooks);
		await until(() => first.steps.some((s) => s.kind === "tool" && s.phase === "end"), "没开工");
		await restartServer();
		assert.equal((await run.result).kind, "lost");
		const again = recorder();
		const outcome = await side.executor.start(spec("r1", [{ say: "不该重跑" }]), again.hooks).result;
		assert.deepEqual(outcome, { kind: "completed", finalText: "做完了" });
		assert.equal(readFileSync(join(workspace, "before.txt"), "utf8"), "1\n");
		assert.equal(readFileSync(join(workspace, "after.txt"), "utf8"), "2\n");
		// 重启之后的那一段过程接着收到了
		assert.ok(again.steps.some((s) => s.kind === "tool" && s.phase === "end"));
	});

	it("那台机器上的工作区带着仓库的 git 历史；同一个仓库只下载一次，之后只要新的那一段", async () => {
		const { side, source, workspace, there, laptop, fetched } = await setup();
		writeFileSync(join(source, "big.txt"), randomBytes(40_000).toString("hex"));
		git(source, "add", "-A");
		git(source, "commit", "-qm", "second");
		const done = await side.executor.start(spec("r1", [{ bash: "git log --format=%s > seen.txt" }, { bash: "echo two >> a.txt" }, { say: "ok" }]), recorder().hooks).result;
		assert.deepEqual(done, { kind: "completed", finalText: "ok" });
		// agent 自己看到的就是真的历史；HEAD 和这边的工作区是同一个提交
		assert.equal(readFileSync(join(workspace, "seen.txt"), "utf8"), "second\ninit\n");
		assert.equal(git(there, "rev-parse", "HEAD"), git(source, "rev-parse", "HEAD"));
		assert.equal(git(there, "blame", "--porcelain", "-L1,1", "a.txt").includes("summary init"), true);
		// 再来一轮：这边后来的改动过去之后，git status 里是这个任务到现在为止的改动，历史没变
		writeFileSync(join(workspace, "c.txt"), "c\n");
		assert.equal((await side.executor.start(spec("r2", [{ say: "ok" }]), recorder().hooks).result).kind, "completed");
		assert.deepEqual(git(there, "status", "--porcelain").split("\n").map((line) => line.trim()).sort(), ["?? c.txt", "?? seen.txt", "M a.txt"]);
		assert.equal(git(there, "log", "--format=%s"), "second\ninit");
		assert.equal(fetched.length, 1);
		// 同一个仓库的另一个任务：历史这台机器上已经有了，不再要
		assert.equal((await side.executor.start(spec("r3", [{ say: "ok" }], { sessionRef: "s2", taskId: "t2" }), recorder().hooks).result).kind, "completed");
		assert.equal(git(join(laptop, "workspaces", "s2"), "log", "--format=%s"), "second\ninit");
		assert.equal(fetched.length, 1);
		// 仓库往前走了：只要新的那一段
		writeFileSync(join(source, "d.txt"), "d\n");
		git(source, "add", "-A");
		git(source, "commit", "-qm", "third");
		assert.equal((await side.executor.start(spec("r4", [{ say: "ok" }], { sessionRef: "s3", taskId: "t3" }), recorder().hooks).result).kind, "completed");
		assert.equal(git(join(laptop, "workspaces", "s3"), "log", "--format=%s"), "third\nsecond\ninit");
		assert.equal(fetched.length, 2);
		assert.ok(fetched[1]! * 10 < fetched[0]!, `第二次给了 ${fetched[1]} 字节，第一次 ${fetched[0]}`);
	});

	it("起点是前一个子任务的成果：那台机器上的历史里也有它", async () => {
		const { side, laptop } = await setup();
		assert.equal((await side.executor.start(spec("r1", [{ write: "b.txt", content: "b\n" }, { say: "ok" }]), recorder().hooks).result).kind, "completed");
		const { tree } = await side.executor.diff("s1");
		const next = spec("r2", [{ bash: "git log --format=%s > seen.txt" }, { say: "ok" }], { sessionRef: "s2", taskId: "t2", base: { sessionRef: "s1", tree, message: "前一步：加 b", date: 1_700_000_000_000 } });
		assert.equal((await side.executor.start(next, recorder().hooks).result).kind, "completed");
		const there = join(laptop, "workspaces", "s2");
		assert.equal(git(there, "log", "--format=%s"), "前一步：加 b\ninit");
		assert.equal(git(there, "status", "--porcelain"), "?? seen.txt");
		assert.equal(readFileSync(join(there, "b.txt"), "utf8"), "b\n");
	});

	it("历史没拿到：活照做，只是工作区只有快照；下一轮拿到了就补上", async () => {
		const { side, source, workspace, there, said, historyDown } = await setup();
		historyDown(true);
		assert.equal((await side.executor.start(spec("r1", [{ bash: "echo two >> a.txt" }, { say: "ok" }]), recorder().hooks).result).kind, "completed");
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "one\ntwo\n");
		assert.ok(said.some((line) => line.startsWith("没拿到 app 的 git 历史，这次的工作区只有快照：")), said.join("\n"));
		assert.equal(git(there, "log", "--format=%s"), "tna sync");
		historyDown(false);
		assert.equal((await side.executor.start(spec("r2", [{ write: "e.txt", content: "e\n" }, { say: "ok" }]), recorder().hooks).result).kind, "completed");
		assert.equal(git(there, "rev-parse", "HEAD"), git(source, "rev-parse", "HEAD"));
		assert.deepEqual(git(there, "status", "--porcelain").split("\n").map((line) => line.trim()).sort(), ["?? e.txt", "M a.txt"]);
		assert.equal(readFileSync(join(workspace, "e.txt"), "utf8"), "e\n");
	});

	it("Ctrl-C 断开：手上的活停下，做了一半的改动先交回来", async () => {
		const { side, workspace, there, stopRunner } = await setup();
		const run = side.executor.start(spec("r1", [{ write: "half.txt", content: "half\n" }, { sleep: 60_000 }, { say: "ok" }]), recorder().hooks);
		await until(() => existsSync(join(there, "half.txt")), "没开工");
		await stopRunner();
		assert.deepEqual(await run.result, { kind: "lost", reason: "Lap Top 上的 tna runner 停了" });
		assert.equal(readFileSync(join(workspace, "half.txt"), "utf8"), "half\n");
	});

	it("任务结束：那台机器上的工作区跟着删掉；不再接活就从名单里拿掉", async () => {
		const { side, there, laptop, own, post } = await setup();
		assert.equal((await side.executor.start(spec("r1", [{ write: "x.txt" }, { say: "ok" }]), recorder().hooks).result).kind, "completed");
		assert.ok(existsSync(there));
		await side.executor.release("s1");
		await until(() => !existsSync(there), "那边的工作区没删");
		assert.equal(existsSync(join(laptop, "sync", "s1.git")), false);
		assert.deepEqual((await post(own, "/runners/leave")).body, { left: true });
		assert.deepEqual(side.hub.catalog(), []);
	});
});
