/** 记忆的边界：组织规则谁也绕不过、没照着做的规矩审阅时看得到、看不见的内容试不出来（技术方案 §5.2、§5.3、§5.3.2） */
import assert from "node:assert/strict";
import { it } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import type { MemoryInput } from "../src/tna/memory/gate.ts";
import { ORG_MAX_BYTES, RUN_MEMORY_BYTES } from "../src/tna/memory/service.ts";
import { PROMPT_MAX_BYTES } from "../src/tna/orchestrator/prompt.ts";
import type { Ctx, MemoryEntry } from "../src/tna/types.ts";
import { alice, as, type Harness, harness } from "./fixtures/tna-fakes.ts";

const [olivia, bob, root, mallory] = [as("olivia"), as("bob"), as("root"), as("mallory")];
const code = (c: string) => (err: unknown) => err instanceof TnaError && err.code === c;
const test = (name: string, fn: (h: Harness) => Promise<void>, options: Parameters<typeof harness>[0] = {}): void => {
	it(name, async () => {
		const h = harness(options);
		await h.app.start();
		try {
			await fn(h);
		} finally {
			await h.close();
		}
	});
};
const input = (content: string, who: Ctx, over: Partial<MemoryInput> = {}): MemoryInput => ({ namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "t", author: who.actor.id }, ...over });
const say = (h: Harness, content: string, who = olivia, over: Partial<MemoryInput> = {}) => h.app.writeMemory(who, input(content, who, over)).memory.id;
const ORG = { namespace: "org", layer: "org" } as const;
const mine = (who: Ctx) => ({ namespace: `user:${who.actor.id}`, layer: "user" }) as const;
const last = (h: Harness, id: string) => h.task(id).manifests.at(-1)!;
const loaded = (h: Harness, id: string, memoryId: string) => h.app.memory.store.getManifest("t1", last(h, id))!.manifest.items.find((i) => i.memoryId === memoryId);
const raw = (h: Harness, id: string) => h.app.memory.store.get(root, id)!;

// ───────────── 组织规则 ─────────────

test("负责人裁决加成员纠正：压不到也作废不了组织规则，别的项目照旧", async (h) => {
	const rule = say(h, "登录接口的超时时间是 3 秒");
	const fix = h.app.correctMemory(bob, rule, "登录接口的超时时间是 30 秒").memory.id;
	const org = say(h, "登录接口的超时时间是 5 秒", root, ORG);
	await h.idle();
	const pair = h.app.memory.supersessions(olivia).find((s) => [s.winner, s.loser].includes(rule) && [s.winner, s.loser].includes(org))!;
	h.app.memory.settle(olivia, pair.id, org);
	assert.deepEqual([raw(h, rule).status, raw(h, rule).supersededBy], ["stale", org]);
	const id = await h.run("调登录接口的超时时间", { actor: "bob" });
	assert.deepEqual([loaded(h, id, org)?.form, loaded(h, id, org)?.pendingSupersededBy], ["full", undefined]);
	h.app.confirmMemory(olivia, fix);
	assert.deepEqual([raw(h, org).status, raw(h, org).supersededBy], ["active", undefined]);
	assert.equal(loaded(h, await h.run("看登录接口的超时时间", { project: "multi" }), org)?.form, "full");
	assert.equal(h.app.memory.notices(root).filter((n) => n.kind === "superseded").length, 0);
});

test("负责人用组织规则替代一条项目规矩，成员之前的纠正也压不到组织规则", async (h) => {
	const rule = say(h, "登录日志保留 90 天，写到本地磁盘");
	const fix = h.app.correctMemory(bob, rule, "登录日志保留 1 天，写到本地磁盘").memory.id;
	const org = say(h, "登录日志保留 180 天，写到对象存储", root, ORG);
	h.app.staleMemory(olivia, rule, org);
	await h.idle();
	const id = await h.run("改登录日志保留", { actor: "bob" });
	assert.deepEqual([loaded(h, id, org)?.form, loaded(h, id, org)?.pendingSupersededBy], ["full", undefined]);
	h.app.confirmMemory(olivia, fix);
	assert.equal(raw(h, org).status, "active");
});

it("不变量：不是管理员的人随便怎么操作，已生效的组织规则正文、状态、装载形式都不变", async () => {
	const said = ["登录接口的超时时间是 3 秒", "登录接口的超时时间是 30 秒", "登录接口的超时时间改成 9 秒", "包管理器用 npm", "包管理器改用 pnpm", "登录日志保留 90 天", "登录日志保留 7 天", "提交前必须跑类型检查", "提交前不再跑类型检查"];
	const done = new Map<string, number>();
	for (let seed = 1; seed <= 40; seed++) {
		let x = seed * 2654435761 % 4294967296;
		const next = (n: number): number => {
			x = (x * 1664525 + 1013904223) % 4294967296;
			return Math.floor(x / 4294967296 * n);
		};
		const pick = <T>(list: readonly T[]): T => list[next(list.length)]!;
		const h = harness();
		await h.app.start();
		try {
			const { memory, learning } = h.app;
			const rules = ["登录接口的超时时间是 5 秒", "包管理器用 yarn", "登录日志保留 180 天"].map((c, i) => say(h, c, root, { ...ORG, ...(i === 2 ? { subject: "log-keep" } : {}) }));
			memory.pin(root, rules[0]!, "bug-fix");
			for (const c of [said[0]!, said[3]!, said[6]!]) say(h, c);
			await h.idle();
			const id = await h.run("修复登录", { actor: "bob" });
			const shape = (e: MemoryEntry) => ({ content: e.content, status: e.status, by: e.supersededBy, pins: e.pinnedFor, seen: e.visibleTo, expires: e.expiresAt, version: e.version });
			const before = rules.map((r) => shape(raw(h, r)));
			const log: string[] = [];
			for (let step = 0; step < 45; step++) {
				const who = pick([olivia, olivia, olivia, bob, alice, mallory]);
				const all = memory.store.list(root).map((e) => e.id);
				// 一半时候挑最近写的，免得老在组织规则和已经定了的上面打转
				const target = next(2) ? pick(all.slice(-4)) : pick(all);
				const where = (e: Partial<MemoryEntry>): string => pick(memory.store.list(root).filter((x) => Object.entries(e).every(([k, v]) => x[k as keyof MemoryEntry] === v))).id;
				const pairs = memory.supersessions(who).map((s) => s.id);
				const ops: Record<string, () => unknown> = {
					write: () => h.app.writeMemory(who, input(pick(said), who, { ...pick([{}, {}, ORG, mine(who), { namespace: "procedural:web", layer: "procedural" as const }]), ...(next(4) === 0 ? { subject: "log-keep" } : {}) })),
					correct: () => h.app.correctMemory(who, target, `${pick(said)}（${step}）`, next(2) ? { manifestId: last(h, id) } : {}),
					settle: () => learning.resolveSupersession(who, pick(pairs), pick(["new", "old", "both"] as const), next(4) === 0 ? "只管后台" : undefined),
					confirm: () => h.app.confirmMemory(who, where({ status: "proposed" })),
					reject: () => h.app.rejectMemory(who, target),
					stale: () => h.app.staleMemory(who, target, next(2) ? pick(all) : undefined),
					undo: () => memory.undoSupersession(olivia, pick(memory.supersessions(olivia, "applied")).id),
					restore: () => h.app.restoreMemory(who, where({ status: "stale" })),
					erase: () => memory.erase(who, target),
					eraseMine: () => h.app.eraseMyMemories(who, who.actor.id),
					pin: () => h.app.pinMemory(who, target, "bug-fix", next(2) === 0),
					amend: () => memory.amend(who, target, pick([{ visibleTo: [who.actor.id] }, { expiresAt: h.clock.at + 5 }, { tags: ["x"] }])),
					remove: () => h.app.removeFromManifest(who, last(h, id), target),
					answer: () => h.app.answerAsk(who, pick(memory.asks(who, true)).id, next(2) === 0),
				};
				// 删除会把前面攒下的都清掉，少来几次
				const name = pick([...Object.keys(ops).filter((k) => !k.startsWith("erase")), "write", "correct", "settle", "settle", "confirm", "confirm", ...(next(3) ? [] : ["erase"]), ...(next(12) ? [] : ["eraseMine"])]);
				h.clock.at += 1000;
				try {
					ops[name]!();
					done.set(name, (done.get(name) ?? 0) + 1);
					log.push(`${who.actor.id}.${name}(${target})`);
				} catch (err) {
					if (!(err instanceof TnaError) && !(err instanceof TypeError)) throw err;
				}
				await h.idle();
				assert.deepEqual(rules.map((r) => shape(raw(h, r))), before, `种子 ${seed}：${log.join(" ")}`);
				for (const person of ["bob", "alice", "olivia"]) {
					const { manifest } = memory.compileFor(as(person), { id: `probe-${person}`, taskType: "bug-fix", project: "web", goal: "修复登录", criteria: [], constraints: [], namespaces: ["org", "project:web", "procedural:web", `user:${person}`], delegator: person, repos: ["site"] }, { runId: `r${step}`, canExpand: true, counted: false });
					assert.deepEqual(rules.map((r) => { const i = manifest.items.find((m) => m.memoryId === r); return [i?.form, i?.pendingSupersededBy]; }), rules.map(() => ["full", undefined]), `种子 ${seed}，${person}：${log.join(" ")}`);
				}
			}
		} finally {
			await h.close();
		}
	}
	for (const name of ["write", "correct", "settle", "confirm", "reject", "stale", "undo", "restore", "erase", "eraseMine", "pin", "amend", "answer"]) assert.ok(done.has(name), `${name} 一次都没成，等于没试`);
});

test("个人置顶撑满了，组织规则照样先装全文", async (h) => {
	const text = "凡是改到财务的接口，先在预发环境完整跑一遍回归用例并把截图贴到变更单里，同时通知安全组值班同学到场确认；没有安全组签字的变更一律不许合并，也不许用开关绕过，违者回滚";
	const org = say(h, text, root, ORG);
	for (let i = 0; i < 60; i++) {
		const id = say(h, `备忘 ${i} ${Array.from({ length: 240 }, (_, k) => String.fromCharCode(0x4e00 + (i * 977 + k * 13) % 8000)).join("")}`, bob, mine(bob));
		h.app.pinMemory(bob, id, "bug-fix", true);
	}
	const id = await h.run("修复财务接口", { actor: "bob" });
	assert.equal(loaded(h, id, org)?.form, "full");
	assert.ok(h.executor.specs.at(-1)!.prompt.includes(text));
	assert.ok(h.app.memory.store.getManifest("t1", last(h, id))!.manifest.items.some((i) => i.pinned && i.form === "index"), "前提：置顶的确实放不下");
}, { agentTools: true });

const long = (i: number): string => `第 ${i} 号合规要求：编号${i * 7919 % 100003} 模块上线前必须完成对应的检查并留档，档案保存三年`;
/** 绕过上限造出升级前就超了的库 */
const crowd = (h: Harness, n: number): void => {
	const model = raw(h, say(h, long(0), root, ORG));
	h.db.tx(() => { for (let i = 1; i < n; i++) h.app.memory.store.save({ ...model, id: `mem_old${i}`, version: 0, content: long(i) }, root.actor); });
};

test("组织规则有总量上限：写入、确认、恢复时拦住；改短、停用不拦；没生效的不算", async (h) => {
	assert.ok(ORG_MAX_BYTES < RUN_MEMORY_BYTES && RUN_MEMORY_BYTES + 16 * 1024 < PROMPT_MAX_BYTES, "目标写满也放得下");
	const idea = say(h, "bob 提的组织规矩：上线前先写公告", bob, ORG);
	// 前面大半直接存进去：逐条写会在后台两两比对，测试要跑很久
	crowd(h, 170);
	const ids = h.app.memory.list(root, { layer: "org", status: "active" }).map((e) => e.id);
	const full = (err: unknown) => err instanceof TnaError && err.code === "gate_rejected" && /组织规则放不下了：生效中的已有 \d+ 条/.test(err.message);
	assert.throws(() => { for (let i = 200; i < 1000; i++) ids.push(say(h, long(i), root, ORG)); }, full);
	assert.ok(ids.length > 172 && ids.length < 400, String(ids.length));
	assert.throws(() => h.app.confirmMemory(root, idea), full);
	assert.equal(raw(h, idea).status, "proposed");
	say(h, "再提一条", bob, ORG);
	const short = h.app.correctMemory(root, ids[0]!, "合规要求见手册").memory.id;
	assert.equal(raw(h, short).status, "active");
	h.app.staleMemory(root, ids[1]!);
	h.app.confirmMemory(root, idea);
	assert.throws(() => { for (let i = 0; i < 1000; i++) say(h, `补充 ${long(5000 + i)}`, root, ORG); }, full);
	assert.throws(() => h.app.restoreMemory(root, ids[1]!), full);
	const id = await h.run("修复登录");
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.ok(Buffer.byteLength(h.executor.specs.at(-1)!.prompt) <= PROMPT_MAX_BYTES);
	assert.equal(h.app.memory.replay(olivia, last(h, id)).identical, true);
}, { agentTools: true });

test("升级前就放不下的旧库：起草照常、写明组织规则过多；任务失败时点名找管理员，不怪目标太长", async (h) => {
	crowd(h, 900);
	const { taskId } = await h.app.postMessage(alice, { text: "修复登录超时", project: "web" });
	await h.idle();
	const said = /^组织规则过多：生效中的有 900 条.*请找管理员（root）/;
	assert.match(h.task(taskId!).draft!.openQuestions[0]!, said);
	h.confirm(taskId!);
	await h.idle();
	const { state, failure } = h.task(taskId!);
	assert.equal(state, "failed");
	assert.match(failure!.reason, /组织规则过多：生效中的有 900 条.*请找管理员（root）/);
	assert.doesNotMatch(failure!.reason, /精简目标/);
}, { agentTools: true });

test("项目记忆太多：收目录，任务照样跑得起来，组织规则都在", async (h) => {
	const org = say(h, "上线前必须有人签字", root, ORG);
	const model = raw(h, say(h, long(0)));
	h.db.tx(() => { for (let i = 1; i < 1200; i++) h.app.memory.store.save({ ...model, id: `mem_many${i}`, version: 0, content: long(i) }, olivia.actor); });
	const id = await h.run("修复登录");
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.equal(loaded(h, id, org)?.form, "full");
	const { manifest } = h.app.memory.store.getManifest("t1", last(h, id))!;
	assert.ok(manifest.excludedCounts.budget > 0);
	assert.equal(h.app.memory.replay(olivia, manifest.id).identical, true);
}, { agentTools: true });

// ───────────── 没照着做的规矩 ─────────────

const l4 = (h: Harness): void => {
	h.executor.proven();
	h.accepted("site", 20);
	h.db.run("INSERT INTO tna_orch_extensions (tenant_id,repo,ext) VALUES ('t1','site','ts')");
	h.app.autonomy.grant(olivia, { taskType: "bug-fix", repo: "site", level: "L4", sampleRate: 0.05 });
};
const RULE = "修复登录要用 react-captcha 做验证码";
const auto = (h: Harness, actor: string) => h.run("修复登录", { actor }, { autonomy: "L4" });

test("说它过期、纠正之后又说过期、拿自己的提议替代：都不自动验收，卡上写明少了哪条", async (h) => {
	l4(h);
	const rule = say(h, RULE);
	const own = say(h, "修复登录要用 turnstile 做验证码", bob);
	const cases: [string, () => void, object][] = [
		["只说过期", () => h.app.staleMemory(bob, rule), {}],
		["拿自己的提议替代", () => h.app.staleMemory(bob, rule, own), { instead: "修复登录要用 turnstile 做验证码" }],
		["纠正之后又说过期", () => { h.app.correctMemory(bob, rule, "修复登录要用 hcaptcha 做验证码"); h.app.staleMemory(bob, rule); }, {}],
	];
	for (const [name, act, more] of cases) {
		act();
		const id = await auto(h, "bob");
		assert.equal(h.task(id).state, "in_review", name);
		assert.deepEqual(h.app.card(olivia, id).card.deviations, [{ memoryId: rule, how: "expired", by: "bob", rule: RULE, ...more }], name);
		assert.deepEqual(h.task(id).risk!.unverified, [`按 bob 没确认的说法做，没有照项目规矩 ${rule}`], name);
		for (const a of h.app.memory.asks(bob, false)) h.app.answerAsk(bob, a.id, false);
	}
	const other = await auto(h, "alice");
	assert.equal(h.task(other).state, "accepted", "别人的任务没有这回事");
	assert.equal(h.app.card(olivia, other).card.deviations, undefined);
	// 答复成过期之后就不算偏离
	h.app.staleMemory(bob, rule);
	const id = await auto(h, "bob");
	assert.equal(h.app.card(olivia, id).card.deviations?.length, 1);
	h.app.staleMemory(olivia, rule);
	assert.equal(h.app.card(olivia, id).card.deviations, undefined);
});

/** 直接存，不触发比对：要的只是占地方 */
const fill = (h: Harness, who: Ctx, content: (i: number) => string, count: number): void => {
	const { store } = h.app.memory;
	const model = raw(h, say(h, content(0), who, mine(who)));
	h.db.tx(() => { for (let i = 1; i < count; i++) store.save({ ...model, id: `note_${i}`, version: 0, content: content(i) }, who.actor); });
};
const LONG = "修复登录要用 react-captcha 做验证码，验证失败三次以后必须锁定账号十分钟并且写审计日志，任何人不得绕过这个检查";

for (const size of [40, 52, 64]) test(`个人备忘占满了目录（每条 ${size} 字）：纠正过的规矩仍留一行，算偏离，不自动验收`, async (h) => {
	l4(h);
	const rule = say(h, LONG);
	const fix = h.app.correctMemory(bob, rule, "修复登录要用 turnstile 做验证码").memory.id;
	fill(h, bob, (i) => `备忘 ${i} ${"甲乙丙丁戊己庚辛".repeat(30).slice(0, size)}`, 420);
	const id = await auto(h, "bob");
	assert.deepEqual([h.task(id).state, loaded(h, id, rule)?.pendingSupersededBy?.memoryId, loaded(h, id, fix) !== undefined], ["in_review", fix, true]);
	assert.deepEqual(h.app.card(olivia, id).card.deviations, [{ memoryId: rule, by: "bob", rule: LONG, instead: "修复登录要用 turnstile 做验证码" }]);
}, { agentTools: true });

it("不变量：条目多少、长短、预算怎么变，点名纠正而让位的规矩都在偏离清单里，也都至少占一行", async () => {
	let squeezed = 0;
	for (let seed = 1; seed <= 60; seed++) {
		let x = seed * 2654435761 % 4294967296;
		const next = (n: number): number => {
			x = (x * 1664525 + 1013904223) % 4294967296;
			return Math.floor(x / 4294967296 * n);
		};
		const long = (n: number): string => "甲乙丙丁戊己庚辛".repeat(300).slice(0, n);
		const h = harness();
		await h.app.start();
		try {
			const { memory } = h.app;
			const owed: string[] = [];
			for (let i = 0; i <= next(3); i++) {
				const rule = say(h, `第 ${i} 个接口的超时时间是 3 秒，${long(next(500))}`, olivia, next(2) ? { namespace: "procedural:web", layer: "procedural" } : {});
				for (let k = 0; k <= next(3); k++) h.app.correctMemory(bob, rule, `第 ${i} 个接口的超时时间是 ${30 + k} 秒，${long(next(500))}`);
				if (next(2)) say(h, `第 ${i} 个接口的超时时间是 9 秒`, next(2) ? root : olivia, next(2) ? ORG : {});
				owed.push(rule);
			}
			await h.idle();
			// 被后来的定论换掉的不算
			const rules = owed.filter((r) => raw(h, r).status === "active");
			fill(h, bob, (i) => `备忘 ${i} ${long(20 + next(next(2) ? 60 : 400))}`, 1 + next(700));
			const limits = [{}, { maxBytes: 2000 + next(30_000) }, { maxChars: 500 + next(8000) }][next(3)]!;
			const { manifest } = memory.compileFor(bob, { id: "probe", taskType: "bug-fix", project: "web", goal: "调接口的超时时间", criteria: [], constraints: [], namespaces: ["org", "project:web", "procedural:web", "user:bob"], delegator: "bob", repos: ["site"] }, { runId: "r1", canExpand: next(2) === 0, ...limits });
			const why = `种子 ${seed} ${JSON.stringify(limits)}`;
			if ((manifest.excludedCounts.budget ?? 0) > 0) squeezed++;
			assert.deepEqual(new Set(memory.departures(root, manifest.id).map((d) => d.memoryId)), new Set(rules), why);
			for (const r of rules) assert.ok(manifest.items.some((i) => i.memoryId === r), `${why}：${r} 一行都没留`);
			assert.equal(memory.replay(bob, manifest.id).identical, true, why);
		} finally {
			await h.close();
		}
	}
	assert.ok(squeezed > 20, `真挤掉过东西的只有 ${squeezed} 次，等于没试`);
});

test("在任务里剔除了生效中的规矩：算偏离；组织规则只有管理员剔除得了，剔除了也算；个人偏好不算", async (h) => {
	l4(h);
	const [rule, org, habit] = [say(h, RULE), say(h, "修复登录必须留审计日志", root, ORG), say(h, "修复登录时先列计划", bob, mine(bob))];
	h.app.autonomy.grant(olivia, { taskType: "bug-fix", repo: "site", level: "L4", sampleRate: 1 });
	const id = await auto(h, "bob");
	assert.deepEqual([h.task(id).state, h.app.card(olivia, id).card.deviations], ["in_review", undefined], "只是抽中了复核");
	for (const who of [bob, olivia]) assert.throws(() => h.app.removeFromManifest(who, last(h, id), org), code("forbidden"));
	assert.equal(h.app.removeFromManifest(bob, last(h, id), habit).rerun, true);
	await h.idle();
	assert.equal(h.app.card(olivia, id).card.deviations, undefined);
	h.app.autonomy.grant(olivia, { taskType: "bug-fix", repo: "site", level: "L4", sampleRate: 0.05 });
	h.app.removeFromManifest(bob, last(h, id), rule);
	await h.idle();
	assert.deepEqual([h.task(id).state, loaded(h, id, rule), loaded(h, id, org)?.form], ["in_review", undefined, "full"]);
	assert.deepEqual(h.app.card(olivia, id).card.deviations, [{ memoryId: rule, how: "removed", by: "bob", rule: RULE }]);
	assert.deepEqual(h.task(id).risk!.unverified, [`bob 在这个任务里剔除了规矩 ${rule}，没有照它做`]);
	// 以前谁都能剔除组织规则：旧记录不认，管理员剔除的认、算偏离
	h.db.run("INSERT INTO memory_removals (tenant_id, task_id, memory_id, by_actor, at) VALUES ('t1',?,?,'bob',0)", id, org);
	h.app.requestChanges(bob, id, { expectedVersion: h.task(id).version, summary: "按钮靠右" });
	await h.idle();
	assert.equal(loaded(h, id, org)?.form, "full");
	h.db.run("UPDATE memory_removals SET by_actor='root' WHERE memory_id=?", org);
	h.app.requestChanges(bob, id, { expectedVersion: h.task(id).version, summary: "按钮再靠右" });
	await h.idle();
	assert.equal(loaded(h, id, org), undefined);
	assert.deepEqual(h.app.card(olivia, id).card.deviations!.map((d) => [d.memoryId, d.how, d.by]).sort(), [[org, "removed", "root"], [rule, "removed", "bob"]].sort());
});

// ───────────── 看不见的内容 ─────────────

test("删掉自己的全部记忆：猜中、猜不中看不见的内容，回应一个字不差；字面碰巧一样的不算改写", async (h) => {
	say(h, "收购代号蓝鲸，预计三月签约", mallory, { namespace: "project:secret" });
	say(h, "张三绩效评级为 C，需要约谈", olivia, { visibleTo: ["olivia"] });
	const answers = ["收购代号蓝鲸", "收购代号白鲨", "张三绩效评级为 C", "李四绩效评级为 D"].map((guess) => {
		say(h, guess, bob, mine(bob));
		return h.app.eraseMyMemories(bob, "bob");
	});
	assert.deepEqual(answers, answers.map(() => answers[0]));
	assert.deepEqual(answers[0]!.left, { count: 0, ask: [], note: "可能还有你看不到的，请找管理员" });
	// 他的话被改成了只给别人看的：不计数，也不给名字
	const told = say(h, "接口要带签名才能调", bob);
	const shown = h.app.correctMemory(olivia, told, "接口一律带签名").memory.id;
	h.app.memory.amend(olivia, shown, { visibleTo: ["olivia"] });
	say(h, "接口要带签名才能调，算法用 HMAC", olivia);
	assert.deepEqual(h.app.eraseMyMemories(bob, "bob").left, answers[0]!.left);
});

test("同主题里有看不见的一条：写的人不知道，也换不掉它；清单不说没权限的有几条", async (h) => {
	const hidden = say(h, "发版口令找 root 要", root, { ...ORG, subject: "release", visibleTo: ["root"] });
	h.db.tx(() => {
		const e = raw(h, hidden);
		h.app.memory.store.save({ ...e, namespace: "project:web", layer: "project" }, root.actor);
	});
	const out = h.app.writeMemory(olivia, input("发版走 release 分支", olivia, { subject: "release" }));
	assert.deepEqual([out.superseded, out.memory.supersedes, raw(h, hidden).status], [undefined, undefined, "active"]);
	h.app.staleMemory(olivia, out.memory.id);
	assert.equal(h.app.restoreMemory(olivia, out.memory.id).memory.status, "active");
	const id = await h.run("修复发版", { actor: "bob" });
	for (const who of [bob, olivia]) assert.equal("permission" in h.app.memory.manifest(who, last(h, id)).excludedCounts, false);
	assert.equal(h.app.memory.store.getManifest("t1", last(h, id))!.manifest.excludedCounts.permission, 1);
});

// ───────────── 跨层裁决与技能 ─────────────

test("跨层的「两条都对」：只管得了低的那条，只对自己关掉提醒，先后照旧；管得了高的那层才算定了", async (h) => {
	const rule = say(h, RULE);
	const habit = say(h, "修复登录要用 turnstile 做验证码", bob, mine(bob));
	await h.idle();
	const pair = () => h.app.memory.supersessions(bob).find((s) => [s.winner, s.loser].includes(habit))!;
	const asked = () => h.app.inbox(bob).items.concat(h.app.inbox(bob).digest).filter((i) => i.conflicts).length;
	const told = (who: Ctx) => h.app.memory.notices(who).filter((n) => n.kind === "possible_conflict").length;
	assert.deepEqual([asked(), told(bob) > 0], [1, true]);
	h.app.learning.resolveSupersession(bob, pair().id, "both");
	assert.deepEqual([pair().status, asked(), told(bob)], ["proposed", 0, 0]);
	const id = await h.run("修复登录", { actor: "bob" });
	assert.equal(loaded(h, id, habit)?.pendingSupersededBy?.memoryId, rule);
	// 组织与项目：项目负责人说了不算，管理员说了算
	const org = say(h, "接口超时时间是 5 秒", root, ORG);
	const local = say(h, "接口超时时间是 9 秒");
	await h.idle();
	const of = (who: Ctx) => h.app.memory.supersessions(who).find((s) => [s.winner, s.loser].includes(org) && [s.winner, s.loser].includes(local))!;
	h.app.learning.resolveSupersession(olivia, of(olivia).id, "both");
	assert.equal(of(olivia).status, "proposed");
	// 管理员自己的习惯和组织规则：两头他都管得了
	const own = say(h, "接口超时时间是 8 秒", root, mine(root));
	await h.idle();
	const his = () => h.app.memory.supersessions(root).find((s) => [s.winner, s.loser].includes(own) && [s.winner, s.loser].includes(org))!;
	h.app.learning.resolveSupersession(root, his().id, "both");
	assert.equal(his().status, "both");
});

test("技能的条目：改可见范围、有效期、彻底删除都不走记忆页；停用之后可以删；本人全部删除不受限", async (h) => {
	const make = (content: string, status: MemoryEntry["status"]): string => {
		const e = raw(h, say(h, content));
		h.app.memory.store.save({ ...e, namespace: "procedural:web", layer: "procedural", subject: `skill:${content}`, status }, root.actor);
		return e.id;
	};
	const [live, retired] = [make("先写失败用例再改", "active"), make("先看日志再改", "stale")];
	const page = (err: unknown) => err instanceof TnaError && err.code === "invalid_transition" && /技能页/.test(err.message);
	for (const change of [{ visibleTo: ["olivia"] }, { expiresAt: h.clock.at + 1000 }, { tags: ["x"] }]) assert.throws(() => h.app.memory.amend(olivia, live, change), page);
	for (const who of [olivia, root]) assert.throws(() => h.app.memory.erase(who, live), page);
	h.app.memory.erase(olivia, retired);
	assert.equal(raw(h, retired), undefined);
	h.app.eraseMyMemories(olivia, "olivia");
	assert.equal(raw(h, live), undefined);
});
