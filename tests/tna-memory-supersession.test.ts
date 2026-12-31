/** 矛盾与取代关系（PRD M-8，技术方案 §5.3.2）：比对要全、每一对都留记录、只有本人写明了要换掉的才自动生效 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { contradiction } from "../src/tna/memory/contradiction.ts";
import type { MemoryInput } from "../src/tna/memory/gate.ts";
import { RULE_SLICE } from "../src/tna/memory/service.ts";
import { judgeConflicts } from "../src/tna/orchestrator/attribution.ts";
import { COMPARE_CALLS_PER_DAY, COUNTED, replacedInbox, STOCK_CALLS_PER_DAY } from "../src/tna/orchestrator/conflicts.ts";
import type { JudgeFn } from "../src/tna/orchestrator/settings.ts";
import { alice, as, type FakeRun, type Harness, harness } from "./fixtures/tna-fakes.ts";

const owner = as("olivia");
const MIN = 60_000;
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
type Over = Partial<MemoryInput> & { by?: string };
/** olivia 写下；by = 记的是谁的原话 */
const write = (h: Harness, content: string, { by = "olivia", ...over }: Over = {}) =>
	h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "doc:x@1", author: by, ...(by === "olivia" ? {} : { quote: content }) }, ...over });
const status = (h: Harness, id: string) => h.app.memory.get(owner, id).status;
const pairs = (h: Harness, who = owner) => h.app.memory.supersessions(who);
const filler = (i: number): string => `编号 A${i}X 的看板归 B${i}Y 小组照看`;

describe("字面规则", () => {
	const sample = JSON.parse(readFileSync(new URL("fixtures/tna-contradiction-dev.json", import.meta.url), "utf8")) as { contradictions: [string, string][]; compatible: [string, string][] };
	const wrong = (list: [string, string][], want: boolean) => list.filter(([a, b]) => (contradiction(a, b) !== undefined) !== want).map((p) => p.join(" ｜ "));

	it("开发样本：说得通的一对都不报；拿不准的留给模型，不凑数", () => {
		assert.ok(sample.contradictions.length >= 30 && sample.compatible.length >= 30);
		assert.deepEqual(wrong(sample.compatible, false), []);
		assert.deepEqual(wrong(sample.contradictions, true), [
			"单元测试用 jest 写 ｜ 测试框架改用 vitest", "本地开发服务端口 3000 ｜ dev server 跑在 5173 端口",
			"设计文档放在 docs/design ｜ 设计文档放到 wiki/design 目录", "上传文件最大 10MB ｜ Uploads are limited to 50 MB",
		]);
	});

	it("更难的那份：字面规则一对都不误报", () => {
		const hard = JSON.parse(readFileSync(new URL("fixtures/tna-contradiction-hard.json", import.meta.url), "utf8")) as typeof sample;
		assert.ok(hard.contradictions.length === 45 && hard.compatible.length === 30);
		assert.deepEqual(wrong(hard.compatible, false), []);
	});

	it("冻结的 30 条记忆和 96 条填充彼此相容，一对都不报", () => {
		const { memories, fillerAreas, fillerRules } = JSON.parse(readFileSync(new URL("fixtures/tna-routing-frozen.json", import.meta.url), "utf8")) as { memories: [string, string][]; fillerAreas: string[]; fillerRules: string[] };
		const all = [...memories.map((m) => m[1]), ...fillerAreas.flatMap((a) => fillerRules.map((r) => a + r))];
		assert.equal(all.length, 126);
		assert.deepEqual(wrong(all.flatMap((b, i) => all.slice(0, i).map((a): [string, string] => [a, b])), false), []);
	});

	it("仓库自己的规则清单（AGENTS.md）彼此相容，一对都不报", () => {
		const rules = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8").split("\n").flatMap((l) => /^\s*(?:- |\d+\. )(.+)/.exec(l)?.[1] ?? /^\| [A-Z]\d+ \| (.+?) \|/.exec(l)?.[1] ?? []);
		assert.ok(rules.length >= 40);
		assert.deepEqual(wrong(rules.flatMap((b, i) => rules.slice(0, i).map((a): [string, string] => [a, b])), false), []);
	});

	it("先后不影响算不算矛盾；有一边限定了范围或是例外就不报", () => {
		for (const [a, b] of sample.contradictions) assert.equal(contradiction(b, a)?.kind, contradiction(a, b)?.kind, `${b} ｜ ${a}`);
		for (const b of ["临时用 pnpm 装依赖", "前端的包管理器用 pnpm", "失败的包重新装时用 pnpm"]) assert.equal(contradiction("包管理器用 npm", b), undefined, b);
	});

	it("检验样本：不照它调规则，只守着不误报、不比现在认得少", () => {
		const holdout = JSON.parse(readFileSync(new URL("fixtures/tna-contradiction-holdout.json", import.meta.url), "utf8")) as typeof sample;
		assert.equal(holdout.contradictions.length + holdout.compatible.length, 40);
		assert.deepEqual(wrong(holdout.compatible, false), []);
		assert.ok(holdout.contradictions.length - wrong(holdout.contradictions, true).length >= 10);
	});

	it("说的对象不同，差一个字、一个字母也算：连矛盾都不报", () => {
		for (const [a, b] of [
			["读接口超时 3 秒", "写接口超时改成 10 秒"], ["A 服务的端口是 3000", "B 服务的端口改成 8080"], ["服务 A 的包管理器用 npm", "服务 B 的包管理器改用 pnpm"], ["新用户的密码至少 8 位", "老用户的密码改成至少 12 位"],
			["大文件上传超时 60 秒", "小文件上传超时改成 5 秒"], ["仓库 a 的包管理器用 npm", "仓库 b 的包管理器改用 pnpm"], ["Service A uses npm", "Service B switched to pnpm"], ["Team A timeout is 3 seconds", "Team B timeout changed to 30 seconds"],
			["读接口超时 3 秒", "写接口超时 10 秒"], ["主库超时 3 秒", "从库超时 30 秒"], ["上午的发布窗口是 2 小时", "下午的发布窗口是 1 小时"], ["dev 分支的包管理器用 npm", "main 分支的包管理器用 pnpm"],
		] as const) assert.deepEqual([contradiction(a, b), contradiction(b, a)], [undefined, undefined], `${a} ｜ ${b}`);
	});
});

describe("自动取代的句式", () => {
	const replaces = (a: string, b: string) => contradiction(a, b)?.replaces ?? false;
	const NPM = "包管理器用 npm";
	const POSITIVE: [string, string][] = [
		[NPM, "包管理器改用 pnpm"], [NPM, "包管理器从 npm 换成 pnpm"], ["包管理器统一使用 npm", "包管理器迁移到 pnpm。"], ["服务 A 的包管理器用 npm", "服务 A 的包管理器改用 pnpm"],
		["Package manager is npm", "Package manager switched to pnpm"], ["The package manager is npm", "The package manager has switched from npm to pnpm."], ["API timeout is 3 seconds", "API timeout changed to 30 seconds"],
		["接口超时 3 秒", "接口超时改成 30 秒"], ["接口超时 3 秒", "接口超时从 3 秒改为 1 分钟"], ["读接口超时 3 秒", "读接口超时改成 10 秒"], ["密码至少 8 位", "密码改成至少 12 位"], ["服务的端口是 3000", "服务的端口改成 8080"], ["node 版本用 18", "node 版本升到 22"],
		["缩进用 tab", "缩进改用 2 个空格"], ["字符串用单引号", "字符串改用双引号"], ["错误监控走 Sentry", "错误监控换成 Datadog"], ["提交说明用中文", "提交说明改用英文"],
		["提交前必须跑类型检查", "提交前不再跑类型检查"], ["错误码统一用数字表示", "错误码不再用数字表示"], ["缩进用 tab", "缩进不再用 tab"], ["We use moment for dates", "We no longer use moment for dates"],
	];

	it("整句恰好是「主题 + 换成 + 新值」，或者先说的那句插进「不再」，才标出来", () => {
		for (const [a, b] of POSITIVE) assert.equal(replaces(a, b), true, `${a} ｜ ${b}`);
	});

	it("反例样本：一句都不自动", () => {
		const { pairs: list } = JSON.parse(readFileSync(new URL("fixtures/tna-replacement-negatives.json", import.meta.url), "utf8")) as { pairs: [string, string][] };
		assert.ok(list.length >= 320, `${list.length}`);
		// 认出了矛盾的才轮得到句式来判；其余的本来就不会自动
		assert.ok(list.filter(([a, b]) => contradiction(a, b)).length >= 80);
		assert.deepEqual(list.filter(([a, b]) => replaces(a, b)).map((p) => p.join(" ｜ ")), []);
	});

	it("变形：能自动的句子，头尾加任何一个词、主题换一个限定词、当中插一个字，都不再自动", () => {
		const TAIL = ["吗", "吧", "呢", "试试", "是错的", "还没定", "再说", "了", "才行", "左右", "的话", "失败了", "then reverted", "maybe", "for uploads", "soon", "?", "？", "！", "…", "，再看看", "（草案）", "，暂缓", " - no", "/其他", " 或 yarn"];
		const HEAD = ["不要", "没有", "别", "如果", "等迁完", "下周", "听说", "bob 说", "反对", "TODO ", "待办：", "Never ", "After the freeze, ", "If ", "新", "旧", "「", "乙"];
		const INSERT = [..."没不别未吗吧新旧老乙只先曾需"];
		const wrongly: string[] = [];
		const check = (a: string, b: string): void => { if (replaces(a, b)) wrongly.push(`${a} ｜ ${b}`); };
		for (const [a, b] of POSITIVE) {
			const body = b.replace(/[。.]$/, "");
			// 英文词紧挨着英文名字写，就成了另一个名字，不是加了一个词
			for (const t of TAIL) for (const gap of /^[a-z]/.test(t) ? [" "] : ["", " "]) check(a, body + gap + t);
			for (const t of HEAD) {
				check(a, t + b);
				// 反过来：先说的带着限定，后说的没带
				check(t + a, b);
			}
			for (const c of INSERT) for (let i = 0; i <= body.length; i++) check(a, body.slice(0, i) + c + body.slice(i));
		}
		assert.deepEqual(wrongly, []);
	});

	// 两句带着同一个词：说的可能同时成立（部分服务用 npm、部分服务不再用 npm）
	const NORM = "默认 一般 通常 最好 尽量 优先 应该 必须 一律 只有 只 仅".split(" ");
	const CLOSED = "可以 也可以 允许 能 有时 偶尔 曾经 本来 原本 原来 差点 准备 将 即将 听说 据说 好像 似乎 大概 不一定 未必 有些 部分 个别 少数 某些 一些 很少 拒绝 反对 停止 避免 临时 暂时 不 别 禁止 没有 从不 计划 打算 建议 考虑 可能 也许 是否 要不要 谁说 为什么 难道 假设 万一 除非 先 暂".split(" ");
	const MORE = "不妨 准许 几个 多数 大多数 经常 往往 勿 无 非 以前 之前 过去 一度 如果 要是 倘若 觉得 认为 希望 想 试 几乎 会 下周 明年".split(" ");

	it("两句都带着同一个许可、部分、否定、过去、条件、转述的词：不自动，但都提议；说该怎么做的词不妨碍", () => {
		const forms = (q: string): [string, string][] => [
			[`包管理器${q}用 npm`, `包管理器${q}改用 pnpm`], [`${q}包管理器用 npm`, `${q}包管理器改用 pnpm`], [`包管理器${q}用 npm`, `包管理器${q}不再用 npm`], [`接口超时${q}是 3 秒`, `接口超时${q}改成 30 秒`],
		];
		assert.equal(NORM.length + CLOSED.length, 67);
		const list = [...CLOSED, ...MORE].flatMap(forms);
		assert.deepEqual(list.filter(([a, b]) => replaces(a, b)), []);
		assert.deepEqual(list.filter(([a, b]) => contradiction(a, b) === undefined), []);
		// 「必须用」是写在值前面的，去掉它才是主题，这一种句式里不算逐字相同
		assert.deepEqual(NORM.flatMap(forms).filter(([a, b]) => !replaces(a, b)), [["包管理器必须用 npm", "包管理器必须改用 pnpm"], ["包管理器一律用 npm", "包管理器一律改用 pnpm"]]);
	});

	it("英文也一样", () => {
		for (const q of ["Some", "A few", "Most", "Several", "No", "Not all", "Never let", "Previously", "Whether", "If", "Unless", "Why", "Suppose", "Maybe", "Next week"]) {
			for (const [a, b] of [["services use npm", "services no longer use npm"], ["package manager is npm", "package manager switched to pnpm"]] as const) assert.equal(replaces(`${q} ${a}`, `${q} ${b}`), false, `${q} ${b}`);
		}
		for (const q of ["may", "can", "could", "sometimes", "occasionally", "rarely", "never", "used to", "don't", "optionally", "might"]) assert.equal(replaces(`Services ${q} use npm`, `Services ${q} no longer use npm`), false, q);
		for (const q of ["By default", "Usually", "The"]) assert.equal(replaces(`${q} package manager is npm`, `${q} package manager switched to pnpm`), true, q);
	});

	it("21 句正例两边加同一个句首词：只剩说的是哪一个（新、旧、乙）的还自动；中文前面加的那些都提议", () => {
		const HEAD = ["不要", "没有", "别", "如果", "等迁完", "下周", "听说", "bob 说", "反对", "TODO ", "待办：", "Never ", "After the freeze, ", "If ", "新", "旧", "「", "乙"];
		assert.equal(POSITIVE.length * HEAD.length, 378);
		const left = new Set(HEAD.filter((t) => POSITIVE.some(([a, b]) => replaces(t + a, t + b))));
		assert.deepEqual([...left], ["新", "旧", "乙"]);
		const silent = HEAD.flatMap((t) => POSITIVE.filter(([a, b]) => contradiction(t + a, t + b) === undefined).map(([, b]) => t + b));
		assert.deepEqual(silent, []);
	});

	it("名词里碰巧有这些字的不算：能动的照样自动", () => {
		for (const topic of ["功能开关", "性能测试", "许可证检查", "会话存储", "可用性探针", "区分级别的日志", "无障碍检查", "说明文档", "测试报告", "等级评定", "未来版本库".slice(2), "思想库"]) assert.equal(replaces(`${topic}用 jest`, `${topic}改用 vitest`), true, topic);
	});

	it("同一个主题写明换成了别的值，至少要提议：值是占位的词、带着旧值、换的是设置不是工具，都不自动", () => {
		for (const to of ["tbd", "none", "待定", "未定", "something", "undecided", "别的", "sentry-or-datadog"]) assert.deepEqual(contradiction("错误监控走 Sentry", `错误监控换成 ${to}`), { kind: "choice", replaces: false }, to);
		assert.deepEqual(contradiction("日志用 json", "日志改成 debug"), { kind: "choice", replaces: false });
		assert.deepEqual(contradiction("接口超时 3 秒", "接口超时调到 10 秒"), { kind: "number", replaces: true });
		assert.deepEqual(contradiction("默认分支是 master", "默认分支改成 main"), { kind: "choice", replaces: true });
		assert.equal(contradiction("接口超时 60 秒", "接口超时改成 1 分钟"), undefined, "换个单位还是同一个值");
	});

	it("白名单每一道都不能少", () => {
		for (const [a, b] of [
			["提交前跑测试", "提交前不再跑不再测试"], ["提交前跑测试", "提交前不再跑测试不再"], ["Services use npm sometimes", "Services no longer use npm sometimes"], ["提交前跑测试或许就行", "提交前不再跑测试或许就行"], ["提交前不再跑测试", "提交前不再不再跑测试"],
			["node 版本用 18", "node 版本用 18 升到 22"], ["port is 3000", "ports changed to 8080"], ["服务 a 是 3 秒", "服务 ab 改成 30 秒"],
			["包管理器（主仓库）用 npm", "包管理器（主仓库）改用 pnpm"], ["提交前跑测试, 再推", "提交前不再跑测试, 再推"], ["接口超时 3 秒", "接口超时换成 pnpm"], ["包管理器用 npm", "包管理器换成 30 秒"],
			["错误监控走 Sentry", "错误监控换成 datadog trial"], ["错误监控走 Sentry", "错误监控换成 datadog or grafana"],
		] as const) assert.equal(replaces(a, b), false, `${a} ｜ ${b}`);
	});

	it("不许换成别的，和先说的是一回事：连矛盾都不报", () => {
		for (const [a, b] of [[NPM, "包管理器不要改用 pnpm"], ["接口超时 3 秒", "接口超时不要改成 30 秒"], ["Package manager is npm", "Never switch the package manager to pnpm"]] as const) assert.equal(contradiction(a, b), undefined, `${a} ｜ ${b}`);
	});
});

describe("范围再大也比全", () => {
	const seen: { content: string; others: string[] }[] = [];
	const watching = (hit: RegExp): JudgeFn => async (r) => {
		seen.push({ content: r.content, others: r.others.map((o) => o.content) });
		return hit.test(r.content) ? r.others.filter((o) => hit.test(o.content)).map((o) => o.id) : [];
	};

	test("一百五十条里每一条恰好比一次，最老的那条也比得到", async (h) => {
		seen.length = 0;
		write(h, "金丝雀环境先放给内部同事试", { by: "bob" });
		for (let i = 0; i < 149; i++) write(h, filler(i));
		await h.idle();
		// 每一对只比一次：n(n-1)/2
		const asked = seen.flatMap((s) => s.others.map((o) => [s.content, o].sort().join("|")));
		assert.equal(new Set(asked).size, asked.length);
		assert.equal(asked.length, (150 * 149) / 2);
		seen.length = 0;
		const late = write(h, "金丝雀环境直接对外开放").memory.id;
		await h.idle();
		assert.deepEqual(seen.map((s) => s.others.length), [60, 60, 30]);
		assert.equal(new Set(seen.flatMap((s) => s.others)).size, 150);
		assert.deepEqual(pairs(h).map((s) => [s.winner, s.step, s.why, s.status]), [[late, "model", "模型判断", "proposed"]]);
		assert.equal(h.app.memory.uncompared(owner), 0);
	}, { judge: watching(/金丝雀/) });

	test("没配模型：窗口之外的老条目也按字面比到，正文一个相同的主题词都不够三个", async (h) => {
		const old = write(h, "包管理器用 yarn", { by: "bob" }).memory.id;
		for (let i = 0; i < 130; i++) write(h, filler(i));
		const late = write(h, "装依赖走 pnpm");
		assert.equal(late.superseded, undefined);
		await h.idle();
		assert.deepEqual(pairs(h).map((s) => [s.winner, s.loser, s.step]), [[late.memory.id, old, "rule"]]);
		assert.equal(h.app.memory.uncompared(owner), 0);
	});

	let broken = true;
	const sizes: number[] = [];
	test("超时或答得不合格的那批算没比完：写明还差多少，减半退避再试，重启后接着比，比过的不重比", async (h) => {
		broken = false;
		for (let i = 0; i < 100; i++) write(h, filler(i));
		await h.idle();
		sizes.length = 0;
		broken = true;
		write(h, "金丝雀环境直接对外开放");
		await h.idle();
		// 第一批 60 条比完了，第二批没成
		assert.deepEqual(sizes, [60, 40]);
		assert.equal(h.app.memory.uncompared(owner), 40);
		assert.deepEqual(pairs(h), []);
		await h.idle();
		assert.equal(sizes.length, 2, "没到点不重试");
		await h.crash();
		await h.restart();
		h.clock.at += MIN;
		await h.until(() => sizes.length === 3);
		await h.idle();
		assert.equal(sizes[2], 30, "减半");
		assert.equal(h.app.memory.uncompared(owner), 40);
		h.clock.at += 4 * MIN;
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(sizes.length, 3, "第二次要等五分钟");
		broken = false;
		h.clock.at += MIN;
		await h.until(() => h.app.memory.uncompared(owner) === 0);
		assert.deepEqual(sizes.slice(3), [15, 25]);
	}, {
		judge: async (r) => {
			sizes.push(r.others.length);
			return broken && sizes.length > 1 ? ["mem_编的"] : [];
		},
	});

	let calls = 0;
	test("每天的次数有上限，用完第二天接着比", async (h) => {
		calls = 0;
		// 今天已经用掉的，只剩三次
		h.db.run("INSERT INTO tna_orch_compare_calls (tenant_id, day, calls) VALUES ('t1', ?, ?)", Math.floor(h.clock.at / (24 * 60 * MIN)), COMPARE_CALLS_PER_DAY - 3);
		for (let i = 0; i < 8; i++) write(h, filler(i));
		await h.until(() => calls === 3);
		await h.idle();
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(calls, 3);
		assert.ok(h.app.memory.uncompared(owner) > 0);
		h.clock.at += 24 * 60 * MIN;
		await h.until(() => h.app.memory.uncompared(owner) === 0);
		assert.equal(calls, 7, "八条里除了第一条各问一次");
	}, { judge: async () => { calls++; return []; } });

	test("花费记在条目出自的任务上", async (h) => {
		const id = await h.run("修复标题");
		const before = h.task(id).usage.costUsd;
		write(h, "甲乙丙");
		h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content: "金丝雀环境直接对外开放", source: { kind: "human_stated", ref: `task:${id}#msg`, author: "olivia" } });
		await h.idle();
		assert.ok(Math.abs(h.task(id).usage.costUsd - before - 0.5) < 1e-9);
	}, { judge: async (_r, meter) => { meter({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, activeMs: 0, costUsd: 0.5 }); return []; } });

	it("模型的回答：格式不对、编出来的编号都抛错，不当成没有矛盾", async () => {
		const ask = (text: string) => judgeConflicts({ content: "a", others: [{ id: "m1", content: "b" }], model: { id: "m", complete: async () => ({ text, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }) } as never });
		assert.deepEqual(await ask('{"related":[{"id":"1","new":"用 a","old":"用 b","verdict":"conflict"}]}'), ["m1"]);
		assert.deepEqual(await ask('```json\n{"related":[{"id":1,"verdict":"conflict"}]}\n```'), ["m1"]);
		assert.deepEqual(await ask('{"related":[{"id":"1","verdict":"compatible"}]}'), []);
		assert.deepEqual(await ask('{"related":[]}'), []);
		for (const bad of ["没有矛盾", '{"related":"1"}', '{"related":["1"]}', '{"related":[{"id":"2","verdict":"compatible"}]}', '{"related":[{"id":"1"}]}', '{"related":[{"id":"1","verdict":"也许"}]}', '{"related":[{"id":"1","verdict":"conflict"}', '{"conflicts":["1"]}', "{}"]) await assert.rejects(ask(bad), code("unavailable"), bad);
	});
});

describe("自动生效只限于本人写明了要换掉", () => {
	const NPM = "包管理器用 npm";
	const PNPM = "包管理器改用 pnpm";

	test("同一个人后说的取代先说的：记下为什么，告诉本人，一步撤回，撤回后不再提", async (h) => {
		const a = write(h, NPM).memory.id;
		h.app.memory.pin(owner, a, "bug-fix");
		const out = write(h, PNPM);
		const b = out.memory.id;
		assert.deepEqual([out.superseded, status(h, a), h.app.memory.get(owner, a).supersededBy, h.app.memory.get(owner, b).pinnedFor], [a, "stale", b, ["bug-fix"]]);
		const [s] = pairs(h);
		assert.deepEqual([s!.status, s!.auto, s!.by, s!.why, s!.undoable, s!.log.map((l) => [l.action, l.actor])], ["applied", true, "orchestrator", "同一件事用了不同的东西", true, [["proposed", "rule"], ["applied", "orchestrator"]]]);
		const [notice] = h.app.memory.notices(owner);
		assert.deepEqual([notice!.kind, notice!.supersession], ["auto_superseded", s!.id]);
		assert.throws(() => h.app.learning.undoSupersession(as("bob"), s!.id), code("forbidden"));

		h.app.learning.undoSupersession(owner, s!.id);
		assert.deepEqual([status(h, a), status(h, b), h.app.memory.get(owner, a).supersededBy, h.app.memory.get(owner, b).supersedes], ["active", "active", undefined, undefined]);
		// 置顶还给它，接过去的那条不再占着
		assert.deepEqual([h.app.memory.get(owner, a).pinnedFor, h.app.memory.get(owner, b).pinnedFor], [["bug-fix"], []]);
		assert.deepEqual(pairs(h).map((x) => [x.status, x.by]), [["undone", "olivia"]]);
		assert.deepEqual(h.app.memory.notices(owner), []);
		await h.idle();
		assert.deepEqual([pairs(h).length, status(h, a)], [1, "active"]);
		assert.throws(() => h.app.learning.undoSupersession(owner, s!.id), code("invalid_transition"));
		// 撤回之后又想明白了，还能再定
		h.app.learning.resolveSupersession(owner, s!.id, "new");
		assert.deepEqual([status(h, a), pairs(h)[0]!.auto], ["stale", false]);
	});

	const cases: [string, (h: Harness) => { old: string; fresh: string }][] = [
		["两个人说的", (h) => ({ old: write(h, NPM, { by: "bob" }).memory.id, fresh: write(h, PNPM).memory.id })],
		["后一条是别人替他转述的，不是原话", (h) => ({ old: write(h, NPM).memory.id, fresh: write(h, PNPM, { source: { kind: "human_stated", ref: "t", author: "olivia", quote: "嗯，换掉吧" } }).memory.id })],
		["后一条有有效期", (h) => ({ old: write(h, NPM).memory.id, fresh: write(h, PNPM, { expiresAt: h.clock.at + 1000 }).memory.id })],
		["只是取值不同，没说要换", (h) => ({ old: write(h, NPM).memory.id, fresh: write(h, "包管理器用 pnpm").memory.id })],
		["必须与不许相反，没说要换", (h) => ({ old: write(h, "提交前必须跑类型检查").memory.id, fresh: write(h, "提交前不用跑类型检查").memory.id })],
		["谁能看不一样", (h) => ({ old: write(h, NPM).memory.id, fresh: write(h, PNPM, { visibleTo: ["olivia"] }).memory.id })],
		["写的人没有权限，只成了提议", (h) => ({ old: write(h, NPM, { by: "alice" }).memory.id, fresh: h.app.writeMemory(alice, { namespace: "project:web", layer: "project", content: PNPM, source: { kind: "human_stated", ref: "t", author: "alice" } }).memory.id })],
		["agent 推断的", (h) => ({ old: write(h, NPM).memory.id, fresh: h.app.memory.propose({ tenantId: "t1", actor: { kind: "agent", id: "a" } }, { namespace: "project:web", layer: "project", content: PNPM, source: { kind: "agent_inferred", ref: "task:x" }, onBehalfOf: "olivia" }).entry.id })],
	];
	for (const [name, make] of cases) {
		test(`${name}：只提议，两条的状态不变`, async (h) => {
			const { old, fresh } = make(h);
			await h.idle();
			assert.equal(status(h, old), "active");
			assert.equal(h.app.memory.get(owner, fresh).supersedes, undefined);
			const list = pairs(h);
			assert.deepEqual(list.map((s) => [s.winner, s.loser, s.status, s.auto, s.decidable]), [[...(/没有权限|推断/.test(name) ? [old, fresh] : [fresh, old]), "proposed", false, true]], "没确认的压不过生效的");
		});
	}

	test("纠正产生的条目不自动取代别人，先后按最早那条算；纠正时顺带的那条照旧", async (h) => {
		// 先说改用 pnpm，后说用 npm；之后只是给前一条补了个句号
		const b = write(h, PNPM).memory.id;
		const a = write(h, NPM).memory.id;
		assert.deepEqual(pairs(h).map((s) => [s.winner, s.loser, s.status]), [[a, b, "proposed"]]);
		const fixed = h.app.correctMemory(owner, b, `${PNPM}。`);
		await h.idle();
		assert.equal(fixed.superseded, b);
		assert.deepEqual([status(h, a), status(h, fixed.memory.id)], ["active", "active"]);
		assert.deepEqual(h.app.memory.supersessions(owner, "proposed").map((s) => [s.winner, s.loser, s.auto]), [[a, fixed.memory.id, false]]);
	});

	test("被纠正过的那条，后来说的也不自动取代它", async (h) => {
		const a = h.app.correctMemory(owner, write(h, "包管理器用 yarn").memory.id, NPM).memory.id;
		write(h, PNPM);
		await h.idle();
		assert.deepEqual([status(h, a), pairs(h).map((s) => [s.loser, s.status])], ["active", [[a, "proposed"]]]);
	});

	test("人撤回过的，后台不再推翻：撤回之前改过措辞、撤回期间又写了一条，都只提议", async (h) => {
		const a = write(h, NPM).memory.id;
		const b = write(h, PNPM).memory.id;
		const fixed = h.app.correctMemory(owner, b, `${PNPM}。`).memory.id;
		// a 不在的时候写的：撤回之后才和 a 比
		const other = write(h, "包管理器从 npm 换成 yarn").memory.id;
		await h.idle();
		h.app.learning.undoSupersession(owner, pairs(h).find((s) => s.loser === a)!.id);
		await h.idle();
		assert.equal(status(h, a), "active");
		assert.deepEqual(pairs(h).filter((s) => s.loser === a || s.winner === a).map((s) => [s.winner, s.status, s.auto]).sort(), [[b, "undone", false], [fixed, "proposed", false], [other, "proposed", false]].sort());
	});

	test("自动取代之后把新的那条删掉：旧的恢复原状，告诉本人；隔着一次改措辞也一样", async (h) => {
		for (const [topic, reword] of [["包管理器", false], ["锁文件的包管理器", true]] as const) {
			const a = write(h, `${topic}用 npm`).memory.id;
			let b = write(h, `${topic}改用 pnpm`).memory.id;
			assert.equal(status(h, a), "stale");
			if (reword) b = h.app.correctMemory(owner, b, `${topic}改用 pnpm。`).memory.id;
			h.app.memory.erase(owner, b);
			assert.deepEqual([status(h, a), h.app.memory.get(owner, a).supersededBy], ["active", undefined]);
			assert.deepEqual(h.app.memory.notices(owner).filter((n) => n.memoryId === a).map((n) => n.kind), ["restored"]);
			assert.match(h.app.memory.notices(owner).find((n) => n.memoryId === a)!.message, /被删除了，\S+ 重新生效$/);
			// 这一段取代作废了，不能还写着生效
			assert.deepEqual(h.db.all<{ status: string }>("SELECT status FROM memory_supersessions WHERE loser=?", a).map((r) => r.status), ["undone"]);
		}
	});

	test("删掉的是早已又被取代的那条，或同一主题已有别的条目：不恢复", async (h) => {
		const a = write(h, NPM).memory.id;
		const b = write(h, PNPM).memory.id;
		const c = write(h, "包管理器从 pnpm 换成 yarn").memory.id;
		await h.idle();
		assert.deepEqual([status(h, b), h.app.memory.get(owner, b).supersededBy === c], ["active", false], "「改用 pnpm」不是「用 pnpm」，照旧只提议");
		h.app.learning.resolveSupersession(owner, pairs(h).find((s) => s.status === "proposed")!.id, "new");
		h.app.memory.erase(owner, b);
		assert.deepEqual([status(h, a), status(h, c), h.app.memory.get(owner, a).supersededBy], ["stale", "active", c]);
		const x = write(h, "接口超时 3 秒", { subject: "api.timeout" }).memory.id;
		const y = write(h, "接口超时改成 30 秒").memory.id;
		const z = write(h, "接口超时 9 秒", { subject: "api.timeout", by: "bob" }).memory.id;
		assert.deepEqual([status(h, x), status(h, z)], ["stale", "active"]);
		h.app.memory.erase(owner, y);
		assert.deepEqual([status(h, x), h.app.memory.get(owner, x).supersededBy], ["stale", z]);
	});

	test("先删中间那条、再删最新的：被取代的照样有着落；转过去之后还能撤回", async (h) => {
		const chain = (topic: string) => { const a = write(h, `${topic}超时 3 秒`).memory.id; return { a, b: write(h, `${topic}超时改成 30 秒`).memory.id }; };
		// 中间改过措辞：还是自动取代，恢复原状
		const one = chain("登录接口");
		h.app.memory.pin(owner, one.b, "refactor");
		const b2 = h.app.correctMemory(owner, one.b, "登录接口超时改成 30 秒。").memory.id;
		h.app.memory.erase(owner, one.b);
		assert.deepEqual([status(h, one.a), h.app.memory.get(owner, one.a).supersededBy, pairs(h).find((s) => s.loser === one.a)!.undoable], ["stale", b2, true]);
		h.app.memory.erase(owner, b2);
		assert.equal(status(h, one.a), "active");
		assert.deepEqual(h.app.memory.notices(owner).filter((n) => n.memoryId === one.a).map((n) => n.kind), ["restored"]);
		// 改过两次措辞，删的是第二次的
		const two = chain("导出接口");
		const c2 = h.app.correctMemory(owner, two.b, "导出接口超时改成 30 秒。").memory.id;
		const c3 = h.app.correctMemory(owner, c2, "导出接口超时改成 30 秒整").memory.id;
		h.app.memory.erase(owner, c2);
		assert.equal(h.app.memory.get(owner, two.b).supersededBy, c3, "旧措辞也不指着一条没了的");
		h.app.memory.erase(owner, c3);
		assert.equal(status(h, two.a), "active");
		// 中间有一步是人选的：退回待确认
		const three = chain("上传接口");
		const c = write(h, "上传接口超时 60 秒").memory.id;
		h.app.learning.resolveSupersession(owner, pairs(h).find((s) => s.winner === c && s.status === "proposed")!.id, "new");
		h.app.memory.erase(owner, three.b);
		assert.deepEqual([h.app.memory.get(owner, three.a).supersededBy, pairs(h).find((s) => s.loser === three.a)!.auto], [c, false]);
		h.app.memory.erase(owner, c);
		assert.equal(status(h, three.a), "proposed");
		h.app.confirmMemory(owner, three.a);
		assert.equal(status(h, three.a), "active");
		// 转过去之后撤回
		const four = chain("搜索接口");
		h.app.memory.pin(owner, four.a, "bug-fix");
		const d2 = h.app.correctMemory(owner, four.b, "搜索接口超时改成 30 秒。").memory.id;
		h.app.memory.erase(owner, four.b);
		h.app.learning.undoSupersession(owner, pairs(h).find((s) => s.loser === four.a)!.id);
		assert.deepEqual([status(h, four.a), status(h, d2), h.app.memory.get(owner, four.a).pinnedFor], ["active", "active", ["bug-fix"]]);
		// 接手的那条自己原来就有的置顶，撤回时不收走
		const five = chain("支付接口");
		h.app.memory.pin(owner, five.b, "bug-fix");
		h.app.learning.undoSupersession(owner, pairs(h).find((s) => s.loser === five.a)!.id);
		h.app.memory.pin(owner, five.a, "refactor");
		h.app.learning.resolveSupersession(owner, pairs(h).find((s) => s.loser === five.a)!.id, "new");
		const own = write(h, "支付接口超时 60 秒").memory.id;
		h.app.memory.pin(owner, own, "refactor");
		h.app.learning.resolveSupersession(owner, pairs(h).find((s) => s.winner === own && s.loser === five.b)!.id, "new");
		h.app.memory.erase(owner, five.b);
		h.app.learning.undoSupersession(owner, pairs(h).find((s) => s.loser === five.a)!.id);
		assert.deepEqual(h.app.memory.get(owner, own).pinnedFor.toSorted(), ["bug-fix", "refactor"]);
	});

	test("随便怎么取代、改措辞、撤回、删除：没有一条说自己被取代、取代它的却早没了", async (h) => {
		let seed = 7;
		const rand = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
		const { store } = h.app.memory;
		const sys = { tenantId: "t1", actor: { kind: "system" as const, id: "orchestrator" } };
		let moved = 0;
		for (let round = 0; round < 15; round++) {
			const topic = `第${round}号接口`;
			const ids: string[] = [];
			const reworded = new Set<string>();
			for (let step = 0; step < 16; step++) {
				const mine = pairs(h).filter((s) => ids.includes(s.loser));
				const id = ids[rand(ids.length || 1)];
				const e = id === undefined ? undefined : store.get(sys, id);
				const open = mine.find((s) => s.decidable);
				const did = rand(10);
				if (did < 4 || !e) ids.push(write(h, `${topic}超时${rand(2) ? "改成" : ""} ${rand(50) + 1} 秒`, rand(4) ? {} : { by: "bob" }).memory.id);
				else if (did < 5 && !e.supersededBy && e.status === "active") { ids.push(h.app.correctMemory(owner, id!, `${e.content}。`).memory.id); reworded.add(id!); }
				else if (did < 7 && open) h.app.learning.resolveSupersession(owner, open.id, rand(2) ? "new" : "old");
				else if (did < 8 && mine.some((s) => s.undoable)) h.app.learning.undoSupersession(owner, mine.find((s) => s.undoable)!.id);
				else {
					// 多删早已被取代的那种：断链就断在这里
					const old = ids.find((i) => store.get(sys, i)?.supersededBy !== undefined);
					if (old) moved++;
					h.app.memory.erase(owner, old ?? id!);
				}
				for (const x of ids.map((i) => store.get(sys, i))) {
					// 改措辞之前的旧版本是同一条，跟着它一起不作数
					if (!x || x.status !== "stale" || reworded.has(x.id)) continue;
					assert.ok(x.supersededBy !== undefined && store.get(sys, x.supersededBy), `第 ${round} 轮第 ${step} 步：${x.content}`);
					assert.ok(store.supersessions.of("t1", x.id, x.supersededBy)?.status === "applied", "撤得回来");
				}
			}
		}
		assert.ok(moved >= 15, `${moved}`);
	});

	test("恢复的那条有效期已经过了：照实说，不写重新生效", async (h) => {
		const a = write(h, NPM, { expiresAt: h.clock.at + 1000 }).memory.id;
		const b = write(h, PNPM).memory.id;
		assert.equal(status(h, a), "stale");
		h.clock.at += 2000;
		h.app.memory.erase(owner, b);
		const [n] = h.app.memory.notices(owner);
		assert.equal(n!.message, `取代记忆 ${a} 的那条 ${b} 被删除了，${a} 不再算被取代，但它的有效期已经过了，不会带给 agent`);
	});

	test("先后两个次序里只有一个看得出来的，也要报", async (h) => {
		const a = write(h, "不要包管理器用 npm").memory.id;
		const b = write(h, "不要包管理器改用 pnpm").memory.id;
		assert.deepEqual(pairs(h).map((s) => [s.winner, s.loser, s.status]), [[b, a, "proposed"]]);
	});

	test("纠正一条过期的，顺带换掉了同主题现行的那条：用过现行那条的任务也重跑", async (h) => {
		const old = write(h, "登录页标题用句子大小写", { subject: "ui.title" }).memory.id;
		h.app.memory.markStale(owner, old);
		const now = write(h, "登录页标题每个单词首字母大写", { subject: "ui.title" }).memory.id;
		h.executor.script = async (run: FakeRun) => { run.write("src/a.ts", run.spec.runId); return run.complete({}); };
		const id = await h.run("修复登录页标题");
		const runs = h.executor.specs.length;
		const manifest = h.task(id).manifests.at(-1)!;
		h.app.memory.attribute({ tenantId: "t1", actor: { kind: "system", id: "t" } }, manifest, [{ cite: h.app.memory.manifest(owner, manifest).items.find((i) => i.memoryId === now)!.cite }]);
		const out = h.app.correctMemory(owner, old, "登录页标题全部小写");
		assert.deepEqual([out.superseded, status(h, now), out.rerun], [old, "stale", true]);
		await h.idle();
		assert.equal(h.executor.specs.length, runs + 1);
	});

	test("人选过的那条被删掉：旧的退回待确认，不自己生效", async (h) => {
		const a = write(h, "登录接口的超时时间是 3 秒", { by: "bob" }).memory.id;
		const b = write(h, "登录接口的超时时间是 30 秒").memory.id;
		h.app.learning.resolveSupersession(owner, pairs(h)[0]!.id, "new");
		h.app.memory.erase(owner, b);
		assert.equal(status(h, a), "proposed");
		assert.deepEqual(h.app.memory.notices(as("bob")).map((n) => [n.kind, /退回待确认/.test(n.message)]), [["restored", true]]);
		h.app.confirmMemory(owner, a);
		assert.equal(status(h, a), "active");
	});

	test("自动取代进收件箱的摘要，不打断；撤回或看过就没了；别人看不到", async (h) => {
		const a = write(h, NPM).memory.id;
		write(h, PNPM);
		const box = h.app.inbox(owner);
		assert.deepEqual([box.items, box.interruptsToday], [[], 0]);
		const [item] = box.digest;
		const [s] = pairs(h);
		assert.deepEqual([item!.id, item!.category, item!.replaced], [`replaced:${s!.id}`, "notice", { id: s!.id, notice: h.app.memory.notices(owner)[0]!.id, namespace: "project:web", winner: PNPM, loser: NPM }]);
		assert.deepEqual(h.app.inbox(as("bob")).digest, []);
		// 不是人的身份收不到，哪怕同名
		assert.deepEqual(replacedInbox(h.app.core, { tenantId: "t1", actor: { kind: "agent", id: "olivia" } }), []);
		h.app.learning.undoSupersession(owner, item!.replaced!.id);
		assert.deepEqual([h.app.inbox(owner).digest, status(h, a)], [[], "active"]);
		write(h, "接口超时 3 秒");
		write(h, "接口超时改成 30 秒");
		h.app.memory.closeNotice(owner, h.app.inbox(owner).digest[0]!.replaced!.notice);
		assert.deepEqual(h.app.inbox(owner).digest, []);
	});

	test("早就说过、刚刚才被确认的那条，不能顶掉后来说的", async (h) => {
		const early = h.app.memory.propose(owner, { namespace: "project:web", layer: "project", content: NPM, source: { kind: "human_stated", ref: "t", author: "olivia" } }).entry.id;
		h.clock.at += 1000;
		const later = write(h, PNPM).memory.id;
		h.clock.at += 1000;
		h.app.confirmMemory(owner, early);
		await h.idle();
		assert.deepEqual([status(h, early), status(h, later)], ["active", "active"]);
		assert.deepEqual(pairs(h).map((s) => [s.winner, s.loser, s.status]), [[later, early, "proposed"]]);
	});

	test("自己原有的置顶撤回时不动；人定的取代撤回也还置顶", async (h) => {
		const a = write(h, "登录接口的超时时间是 3 秒", { by: "bob" }).memory.id;
		const b = write(h, "登录接口的超时时间是 30 秒").memory.id;
		for (const t of ["bug-fix", "refactor"]) h.app.memory.pin(owner, a, t);
		h.app.memory.pin(owner, b, "refactor");
		const { id } = pairs(h)[0]!;
		h.app.learning.resolveSupersession(owner, id, "new");
		assert.deepEqual(h.app.memory.get(owner, b).pinnedFor.toSorted(), ["bug-fix", "refactor"]);
		h.app.learning.undoSupersession(owner, id);
		assert.deepEqual([h.app.memory.get(owner, a).pinnedFor, h.app.memory.get(owner, b).pinnedFor], [["bug-fix", "refactor"], ["refactor"]]);
	});

	const byModel: JudgeFn = async (r) => (/标题/.test(r.content) ? r.others.filter((o) => /标题/.test(o.content)).map((o) => o.id) : []);
	test("模型认出来的一律只提议，哪怕是同一个人写明了要换；人定了才重跑用过旧那条的任务", async (h) => {
		const a = write(h, "修复标题时标题用句子大小写").memory.id;
		h.executor.script = async (run: FakeRun) => { run.write("src/a.ts", run.spec.runId); return run.complete({}); };
		const id = await h.run("修复标题");
		const runs = h.executor.specs.length;
		h.app.memory.attribute({ tenantId: "t1", actor: { kind: "system", id: "t" } }, h.task(id).manifests.at(-1)!, [{ cite: h.app.memory.manifest(owner, h.task(id).manifests.at(-1)!).items.find((i) => i.memoryId === a)!.cite }]);
		write(h, "从今以后，修复标题时每个单词首字母大写");
		await h.idle();
		assert.equal(status(h, a), "active");
		assert.deepEqual(pairs(h).map((s) => [s.step, s.status, s.auto]), [["model", "proposed", false]]);
		assert.equal(h.executor.specs.length, runs);
		h.app.learning.resolveSupersession(owner, pairs(h)[0]!.id, "new");
		await h.idle();
		assert.equal(h.executor.specs.length, runs + 1);
		assert.match(h.executor.specs.at(-1)!.prompt, /不对了，现在以「从今以后，修复标题时每个单词首字母大写」为准/);
	}, { judge: byModel });

	test("撤回时去掉还没带进运行的更正", async (h) => {
		let release = () => {};
		const gate = new Promise<void>((r) => { release = r; });
		const a = write(h, NPM).memory.id;
		h.executor.script = async (run: FakeRun) => { run.write("src/a.ts", run.spec.runId); await gate; return run.complete({}); };
		const id = await h.delegate("调整首页配色");
		h.confirm(id);
		await h.until(() => h.executor.specs.length === 1);
		write(h, PNPM);
		const noted = () => h.app.core.state("t1", id).corrections?.map((c) => c.memoryId) ?? [];
		assert.deepEqual(noted(), [a]);
		h.app.learning.undoSupersession(owner, pairs(h)[0]!.id);
		assert.deepEqual(noted(), []);
		// 换过一次再把新的删掉，也一样
		write(h, "缓存过期 5 分钟");
		const [x, y] = [write(h, "首页配色走 Radix").memory.id, write(h, "首页配色换成 Primer").memory.id];
		assert.equal(status(h, x), "stale");
		h.app.core.update("t1", id, (s) => { s.corrections = [{ memoryId: x, manifestId: h.task(id).manifests.at(-1)! }]; });
		h.app.memory.erase(owner, y);
		assert.deepEqual([status(h, x), noted()], ["active", []]);
		release();
		await h.idle();
	});
});

describe("等人定的", () => {
	const make = (h: Harness, area: string) => ({ old: write(h, `${area}的超时时间是 3 秒`, { by: "bob" }).memory.id, fresh: write(h, `${area}的超时时间是 30 秒`).memory.id });

	test("留新的、留旧的、两条都对；选了还没生效的那条就等于确认它；没有权限的人定不了", async (h) => {
		const one = make(h, "登录接口");
		const two = make(h, "导出任务");
		const three = make(h, "图片上传");
		const of = (p: { fresh: string; old: string }) => pairs(h).find((s) => [s.winner, s.loser].includes(p.fresh))!;
		assert.throws(() => h.app.learning.resolveSupersession(alice, of(one).id, "new"), code("forbidden"));
		assert.throws(() => h.app.learning.resolveSupersession(alice, of(one).id, "both"), code("forbidden"));
		h.app.learning.resolveSupersession(owner, of(one).id, "new");
		assert.deepEqual([status(h, one.old), of(one).status, of(one).by, of(one).auto], ["stale", "applied", "olivia", false]);
		assert.throws(() => h.app.learning.resolveSupersession(owner, of(one).id, "old"), code("invalid_transition"));
		h.app.learning.resolveSupersession(owner, of(two).id, "old");
		assert.deepEqual([status(h, two.fresh), of(two).winner], ["stale", two.old]);
		h.app.learning.resolveSupersession(owner, of(three).id, "both", "手机端");
		const live = h.app.memory.list(owner, { status: "active" }).map((m) => m.content);
		assert.ok(live.includes("图片上传的超时时间是 3 秒") && live.includes("图片上传的超时时间是 30 秒（只适用于：手机端）"));
		await h.idle();
		assert.deepEqual(h.app.memory.supersessions(owner, "proposed"), []);

		const kept = write(h, "缓存过期 5 分钟").memory.id;
		const idea = h.app.memory.propose(alice, { namespace: "project:web", layer: "project", content: "缓存过期 10 分钟", source: { kind: "human_stated", ref: "t", author: "alice" } }).entry.id;
		await h.idle();
		h.app.learning.resolveSupersession(owner, of({ fresh: idea, old: kept }).id, "new");
		assert.deepEqual([status(h, idea), status(h, kept)], ["active", "stale"]);
	});

	test("收件箱一个范围一条，占当日额度；额度用完进摘要；只给能定的人", async (h) => {
		make(h, "登录接口");
		make(h, "导出任务");
		const box = h.app.inbox(owner);
		assert.deepEqual(box.items.map((i) => [i.id, i.taskId, i.project, i.conflicts, i.category]), [["conflict:project:web", "", "web", 2, "decision"]]);
		assert.equal(box.interruptsToday, 1);
		assert.deepEqual([h.app.inbox(alice).items, h.app.inbox(as("bob")).items], [[], []]);
		assert.equal(h.app.inbox(alice).interruptsToday, 0);
		for (const s of pairs(h)) h.app.learning.resolveSupersession(owner, s.id, "new");
		assert.deepEqual([h.app.inbox(owner).items, h.app.inbox(owner).interruptsToday], [[], 1]);
	});

	test("额度用完：矛盾不打断，进摘要", async (h) => {
		make(h, "登录接口");
		const box = h.app.inbox(owner);
		assert.deepEqual([box.items, box.digest.map((i) => i.id)], [[], ["conflict:project:web"]]);
	}, { interruptLimit: 0 });

	test("清单带着还没结论的一对；有一条不作数了就不再提", async (h) => {
		const { old, fresh } = make(h, "登录接口");
		const id = await h.run("修复登录接口的超时时间");
		const manifest = h.task(id).manifests.at(-1)!;
		assert.deepEqual(h.app.memory.manifest(alice, manifest).conflicts, [[fresh, old]]);
		assert.equal(h.app.memory.notices(owner).length, 1);
		h.app.staleMemory(owner, old);
		assert.equal(h.app.memory.manifest(alice, manifest).conflicts, undefined);
		assert.deepEqual([pairs(h), h.app.memory.notices(owner), h.app.inbox(owner).items.filter((i) => i.conflicts)], [[], [], []]);
	});

	test("看不见其中一条的人看不到这一对；别的租户的不比", async (h) => {
		const hidden = write(h, "登录接口的超时时间是 3 秒", { by: "bob", visibleTo: ["olivia", "bob"] }).memory.id;
		const mine = h.app.writeMemory(alice, { namespace: "project:web", layer: "project", content: "登录接口的超时时间是 30 秒", source: { kind: "human_stated", ref: "t", author: "alice" } });
		await h.idle();
		assert.equal(mine.memory.id === hidden, false);
		assert.equal(pairs(h).length, 1);
		assert.deepEqual([pairs(h, alice), h.app.memory.notices(alice), h.app.memory.uncompared(alice)], [[], [], 0]);
		const id = pairs(h)[0]!.id;
		assert.throws(() => h.app.learning.resolveSupersession(alice, id, "new"), code("not_found"));
		const other = as("olivia", "t2");
		h.app.writeMemory(other, { namespace: "project:web", layer: "project", content: "登录接口的超时时间是 9 秒", source: { kind: "human_stated", ref: "t", author: "olivia" } });
		await h.idle();
		assert.deepEqual([pairs(h).length, pairs(h, other).length], [1, 0]);
		assert.throws(() => h.app.learning.resolveSupersession(other, id, "new"), code("not_found"));
		assert.throws(() => h.app.learning.undoSupersession(other, id), code("not_found"));
	});

	test("看不见的那条不告诉写的人；矛盾和自动取代的通知也不发给看不见其中一条的人", async (h) => {
		const hidden = write(h, "登录接口的超时时间是 3 秒", { visibleTo: ["olivia"] }).memory.id;
		const mine = h.app.memory.write(alice, { namespace: "project:web", layer: "project", content: "登录接口的超时时间是 30 秒", source: { kind: "human_stated", ref: "t", author: "alice" } });
		assert.equal(mine.conflicts, undefined);
		assert.doesNotMatch(JSON.stringify(mine), new RegExp(`"${hidden}"`));
		assert.deepEqual(h.app.memory.notices(alice), []);
		assert.equal(h.db.all("SELECT 1 FROM memory_notices WHERE recipient='alice'").length, 0);
		assert.deepEqual(h.app.memory.notices(owner).map((n) => n.kind), ["possible_conflict"]);
		// 反过来写：看得见两条的人照样告诉
		const seen = h.app.memory.write(owner, { namespace: "project:web", layer: "project", content: "登录接口的超时时间是 9 秒", source: { kind: "human_stated", ref: "t", author: "olivia" } });
		assert.deepEqual(new Set(seen.conflicts), new Set([hidden, mine.entry.id]), "没确认的提议也算");
	});

	test("分页：一页一页取，不漏不重；看不见的游标等于不存在", async (h) => {
		for (let i = 0; i < 5; i++) make(h, `第${"甲乙丙丁戊"[i]}组接口`);
		const got: string[] = [];
		let before: string | undefined;
		do {
			const page = h.app.memory.supersessionPage(owner, { limit: 2, ...(before === undefined ? {} : { before }) });
			assert.ok(page.items.length <= 2);
			got.push(...page.items.map((s) => s.id));
			before = page.next;
		} while (before !== undefined);
		assert.deepEqual(got, pairs(h).map((s) => s.id));
		assert.equal(got.length, 5);
		assert.equal(h.app.memory.supersessionPage(owner, { limit: 5 }).next, undefined, "正好取完就没有下一页");
		assert.throws(() => h.app.memory.supersessionPage(as("mallory"), { limit: 2, before: got[0]! }), code("not_found"));
		// 接口层看不见的，拿来当游标也等于不存在
		assert.throws(() => h.app.memory.supersessionPage(owner, { limit: 2, before: got[0]! }, (s) => s.id !== got[0]), code("not_found"));
		// 个人范围的只有本人翻得到
		for (const content of ["回复我时用中文", "回复我时改用英文"]) h.app.writeMemory(owner, { layer: "user", namespace: "user:olivia", content, source: { kind: "human_stated", ref: "doc:x@1", author: "olivia" } });
		const mine = (who: string) => h.app.memory.supersessionPage(as(who), { limit: 100 }).items.filter((s) => s.namespace === "user:olivia").length;
		assert.deepEqual([mine("olivia"), mine("bob")], [1, 0]);
	});

	test("进不去的范围不去读；摘要只取最近二十条自动取代，不把通知全过一遍", async (h) => {
		for (let i = 0; i < 25; i++) for (const c of [`第${i}号接口超时 3 秒`, `第${i}号接口超时改成 30 秒`]) { write(h, c); h.clock.at += 1; }
		const { store } = h.app.memory;
		const read = (fn: () => unknown): number => {
			const real = store.get.bind(store);
			let n = 0;
			store.get = (...a) => { n++; return real(...a); };
			try { fn(); } finally { store.get = real; }
			return n;
		};
		assert.equal(read(() => assert.deepEqual(h.app.memory.supersessionPage(as("mallory"), { limit: 5 }), { items: [] })), 0);
		const shown = h.app.inbox(owner).digest.map((i) => i.replaced!.loser);
		assert.deepEqual([shown.length, shown.at(-1)], [20, "第24号接口超时 3 秒"]);
		assert.equal(read(() => replacedInbox(h.app.core, owner)), 40);
	});

	test("一个范围只数到一百对，再多写明是至少", async (h) => {
		const by = { tenantId: "t1", actor: { kind: "system" as const, id: "orchestrator" } };
		const [one, two] = Object.values(make(h, "登录接口")).map((id) => h.app.memory.store.get(by, id)!);
		for (let i = 0; i < COUNTED; i++) {
			for (const [n, e] of [one!, two!].entries()) h.app.memory.store.save({ ...e, id: `mem_x${i}_${n}`, version: 0 }, by.actor);
			h.app.memory.store.supersessions.propose("t1", { winner: `mem_x${i}_1`, loser: `mem_x${i}_0`, why: "数值不同", step: "rule" });
		}
		const [item] = h.app.inbox(owner).items;
		assert.equal(item!.conflicts, COUNTED);
		assert.match(item!.ask, /^至少 100 对/);
	});

	test("彻底删除其中一条：记录里不留正文，也不再提", async (h) => {
		const { old } = make(h, "登录接口");
		h.app.memory.erase(owner, old);
		assert.deepEqual([pairs(h), h.app.memory.notices(owner).filter((n) => n.kind !== "erased")], [[], []]);
		assert.equal(h.db.all("SELECT * FROM memory_supersessions").length, 1);
		for (const t of ["memory_supersessions", "memory_supersession_log", "memory_compare", "memory_order"]) assert.doesNotMatch(JSON.stringify(h.db.all(`SELECT * FROM ${t}`)), /3 秒/);
	});
});

describe("升级前就在的条目", () => {
	/** 回到没有这几张表的样子，再用新版打开 */
	const upgrade = async (h: Harness, start = true) => {
		await h.idle();
		for (const t of ["memory_order", "memory_compare", "memory_supersessions", "memory_supersession_log"]) h.db.raw.exec(`DROP TABLE ${t}`);
		h.db.raw.exec("DROP INDEX memory_notices_for");
		h.db.run("DELETE FROM tna_migrations WHERE id IN ('memory-6','memory-9')");
		await h.app.stop();
		h.db.close();
		if (start) await h.restart();
		else h.open();
	};

	test("没结论的旧通知变成提议；彼此补比，查出来的只提议，哪怕是同一个人写明了要换", async (h) => {
		const old = write(h, "登录接口的超时时间是 3 秒", { by: "bob" }).memory.id;
		const fresh = write(h, "登录接口的超时时间是 30 秒").memory.id;
		const npm = write(h, "包管理器用 npm").memory.id;
		const pnpm = write(h, "包管理器改用 pnpm").memory.id;
		// 旧版不会自动取代：两条都还在用
		h.app.learning.undoSupersession(owner, pairs(h).find((s) => s.auto)!.id);
		await upgrade(h);
		assert.ok(pairs(h).some((s) => s.winner === fresh && s.loser === old && s.status === "proposed"));
		await h.idle();
		const found = pairs(h).find((s) => s.winner === pnpm)!;
		assert.deepEqual([found.loser, found.status, found.auto, found.step, status(h, npm)], [npm, "proposed", false, "rule", "active"]);
		assert.equal(h.app.memory.uncompared(owner), 0);
	});

	test("升级前已经选过两条都对的，不再问一遍；迁过来的记录都有来历", async (h) => {
		const pair = (area: string) => ({ old: write(h, `${area}的超时时间是 3 秒`, { by: "bob" }).memory.id, fresh: write(h, `${area}的超时时间是 30 秒`).memory.id });
		const [kept, open, gone] = [pair("登录接口"), pair("导出任务"), pair("图片上传")];
		const of = (p: { old: string; fresh: string }) => pairs(h).find((s) => s.winner === p.fresh && s.loser === p.old);
		h.app.learning.resolveSupersession(owner, of(kept)!.id, "both");
		h.app.learning.resolveSupersession(owner, of(gone)!.id, "new");
		// 一个人点了知道了，另一个人还没处理：没有结论
		h.app.memory.closeNotice(owner, h.app.memory.notices(owner).find((n) => n.memoryId === open.fresh)!.id);
		await upgrade(h);
		await h.idle();
		assert.deepEqual([of(kept)!.status, of(kept)!.log.map((l) => l.action), of(kept)!.log.at(-1)!.actor === "rule"], ["both", ["proposed", "both"], false]);
		assert.deepEqual([of(open)!.status, of(open)!.log.map((l) => l.action)], ["proposed", ["proposed"]]);
		assert.equal(of(gone), undefined);
		assert.deepEqual(h.app.memory.supersessions(owner, "proposed").map((s) => s.winner), [open.fresh]);
	});

	test("分片：一次事务最多比 500 条，中途停掉再起来接着比，一对不漏也不重", async (h) => {
		write(h, "包管理器用 yarn", { by: "bob" });
		for (let i = 0; i < 58; i++) write(h, filler(i));
		write(h, "包管理器用 pnpm");
		// 不起后台，自己一片一片推
		await upgrade(h, false);
		const left = () => h.app.memory.uncompared(owner);
		const before = left();
		assert.equal(before, (60 * 59) / 2);
		const seen = [before];
		h.app.memory.compareRules("t1");
		seen.push(left());
		await h.crash();
		h.open();
		assert.equal(left(), seen[1], "比到哪记到哪");
		while (h.app.memory.compareRules("t1")) seen.push(left());
		for (const [i, n] of seen.slice(1).entries()) assert.ok(seen[i]! - n > 0 && seen[i]! - n <= RULE_SLICE, `${seen}`);
		assert.equal(left(), 0);
		assert.equal(pairs(h).length, 1);
	});
	const asked: string[][] = [];
	test("模型那遍：每一对只问一次；新写的排在存量前面；存量用到 200 次就停，新的还能问；不花旧任务的预算", async (h) => {
		const id = await h.run("修复标题");
		for (let i = 0; i < 12; i++) h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content: filler(i), source: { kind: "human_stated", ref: `task:${id}#msg`, author: "olivia" } });
		await h.idle();
		const spent = h.task(id).usage.costUsd;
		const today = Math.floor(h.clock.at / (24 * 60 * MIN));
		h.db.run("DELETE FROM tna_orch_compare_calls");
		h.db.run("INSERT INTO tna_orch_compare_calls (tenant_id, day, calls) VALUES ('t1', ?, ?)", today, STOCK_CALLS_PER_DAY);
		asked.length = 0;
		await upgrade(h);
		await h.idle();
		assert.equal(asked.length, 0, "存量的份额用完了");
		const owed = h.app.memory.uncompared(owner);
		assert.equal(owed, (12 * 11) / 2);
		write(h, "金丝雀环境直接对外开放");
		await h.idle();
		assert.deepEqual(asked.map((a) => a.length), [13]);
		assert.equal(h.app.memory.uncompared(owner), owed);
		asked.length = 0;
		h.clock.at += 24 * 60 * MIN;
		await h.until(() => h.app.memory.uncompared(owner) === 0);
		const each = asked.flatMap(([content, ...others]) => others.map((o) => [content, o].sort().join("|")));
		assert.deepEqual([each.length, new Set(each).size], [owed, owed]);
		assert.equal(h.task(id).usage.costUsd, spent);
	}, { judge: async (r, meter) => { asked.push([r.content, ...r.others.map((o) => o.content)]); meter({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, activeMs: 0, costUsd: 0.5 }); return []; } });
});

describe("换掉别人的那条退回待确认", () => {
	/** alice 的一句话让 agent 记下一条，olivia 确认它，并让它换掉旧的 */
	const learned = async (h: Harness, content: string) => {
		h.executor.script = async (run) => {
			run.write("src/a.ts", "a");
			return run.complete(run.spec.prompt.includes("别的事") ? {} : { learned: [{ content }] });
		};
		const posted = await h.app.postMessage(alice, { text: "改登录文案", project: "web" });
		h.confirm(posted.taskId!, { criteria: [{ text: "看得到效果", check: "human" }] });
		await h.idle();
		return { messageId: posted.messageId, id: h.app.memory.list(owner).find((m) => m.content === content)!.id };
	};
	const pins = (h: Harness, id: string) => h.app.memory.get(owner, id).pinnedFor;

	test("旧的恢复、置顶还回去、这一对回到没定；别人提的意见还能答复；重新确认后仍由人选", async (h) => {
		const old = write(h, "登录接口的超时时间是 3 秒").memory.id;
		h.app.pinMemory(owner, old, "feature", true);
		const { messageId, id } = await learned(h, "登录接口的超时时间是 10 秒");
		await h.idle();
		h.app.learning.resolveSupersession(owner, pairs(h)[0]!.id, "new");
		assert.deepEqual([status(h, id), status(h, old), pins(h, id)], ["active", "stale", ["feature"]]);
		const { ask } = h.app.staleMemory(as("bob"), id);
		assert.ok(ask);

		const undone = await h.app.undoMessage(alice, messageId);
		assert.deepEqual(undone.reconfirm, [id]);
		assert.deepEqual([status(h, id), status(h, old), pins(h, id), pins(h, old)], ["proposed", "active", [], ["feature"]]);
		assert.equal(h.app.memory.get(owner, id).supersedes, undefined);
		assert.equal(h.app.memory.get(owner, old).supersededBy, undefined);
		assert.deepEqual(pairs(h).map((s) => [s.status, s.decidable]), [["proposed", true]], "不当成人撤回过");
		assert.ok(h.app.memory.notices(owner).some((n) => n.kind === "restored" && n.message.includes(`${id} 退回待确认了，${old} 重新生效`)));
		await h.idle();
		const next = await h.run("别的事：看登录接口的超时时间");
		const items = h.app.memory.manifest(owner, h.task(next).manifests.at(-1)!).items;
		assert.equal(items.find((i) => i.memoryId === old)?.form, "full");
		assert.notEqual(items.find((i) => i.memoryId === id)?.form, "full");

		h.app.confirmMemory(owner, id);
		await h.idle();
		assert.deepEqual([status(h, id), status(h, old)], ["active", "active"], "确认它不等于又换掉旧的");
		h.app.learning.resolveSupersession(owner, pairs(h)[0]!.id, "new");
		assert.deepEqual([status(h, id), status(h, old)], ["active", "stale"]);
		h.app.answerAsk(owner, ask, true);
		assert.equal(status(h, id), "stale");
	});

	test("同一主题换掉的也恢复；中途另有一条接手的，改由它换掉", async (h) => {
		const sys = { tenantId: "t1", actor: { kind: "system" as const, id: "orchestrator" } };
		const [a, b] = ["登录超时按旧约定", "登录超时按新约定"].map((c) => write(h, c, { subject: "login-timeout" }).memory.id) as [string, string];
		assert.equal(status(h, a), "stale");
		assert.equal(h.app.memory.suspect(sys, b), true);
		assert.deepEqual([status(h, a), status(h, b)], ["active", "proposed"]);
		assert.equal(h.app.memory.suspect(sys, b), false, "已经退回的不再动");
		h.app.confirmMemory(owner, b);
		assert.deepEqual([status(h, a), status(h, b)], ["stale", "active"]);

		const [old, won] = [write(h, "导出的文件名用中文", { subject: "export-name" }).memory.id, write(h, "导出的文件名用英文").memory.id];
		await h.idle();
		h.app.learning.resolveSupersession(owner, pairs(h).find((s) => [s.winner, s.loser].includes(won))!.id, "new");
		const heir = write(h, "导出的文件名用拼音", { subject: "export-name" }).memory.id;
		assert.equal(h.app.memory.suspect(sys, won), true);
		assert.deepEqual([status(h, old), h.app.memory.get(owner, old).supersededBy], ["stale", heir]);
	});

	test("技能不碰", async (h) => {
		const sys = { tenantId: "t1", actor: { kind: "system" as const, id: "orchestrator" } };
		const id = write(h, "先写失败用例再改").memory.id;
		const entry = h.app.memory.store.get(sys, id)!;
		h.app.memory.store.save({ ...entry, layer: "procedural", namespace: "procedural:web", subject: "skill:fix" }, sys.actor);
		const { version } = h.app.memory.store.get(sys, id)!;
		assert.equal(h.app.memory.suspect(sys, id), false);
		assert.deepEqual([status(h, id), h.app.memory.store.get(sys, id)!.version], ["active", version]);
	});
});

describe("判矛盾先看余额", () => {
	let asked = 0;
	const got: string[] = [];
	const day = (h: Harness) => Math.floor(h.clock.at / 86_400_000);
	const calls = (h: Harness) => h.db.get<{ calls: number }>("SELECT calls FROM tna_orch_compare_calls WHERE day=?", day(h))?.calls ?? 0;
	test("当天的名额用完：不占着那个任务的余额，它的验证照样放行；第二天接着比", async (h) => {
		const id = await h.run("修复标题");
		asked = 0;
		got.length = 0;
		h.db.run("INSERT OR REPLACE INTO tna_orch_compare_calls (tenant_id, day, calls) VALUES ('t1',?,299)", day(h));
		write(h, "发版前先写公告");
		write(h, "图片放到对象存储");
		const from = (content: string) => h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: `task:${id}#b`, author: "olivia" } });
		from("列表默认二十条");
		await h.idle();
		assert.deepEqual([asked, calls(h)], [1, 300]);
		h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "再改一下标题颜色" });
		await h.idle();
		assert.deepEqual([got, h.task(id).state], [["放行"], "in_review"]);
		h.clock.at += 86_400_000;
		from("按钮靠右");
		await h.idle();
		assert.equal(h.app.memory.uncompared(owner), 0);
	}, {
		judge: async () => { asked++; return []; },
		verify: async (r) => {
			const release = await Promise.race([r.admit!(), new Promise<undefined>((done) => setTimeout(done, 1500))]);
			got.push(release ? "放行" : "等不到");
			release?.();
			return { id: `vr${got.length}`, model: "o", independentModel: true, conclusion: "pass", findings: [], at: 1 };
		},
	});
	test("送审之后才入账的比对花费、别人的查看时长不作废手上那一版；内容变了照样挡", async (h) => {
		const id = await h.run("修复标题");
		const { version } = h.task(id);
		h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content: "发版前先写公告", source: { kind: "human_stated", ref: "t", author: "olivia" } });
		h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content: "图片放到对象存储", source: { kind: "human_stated", ref: `task:${id}#a`, author: "olivia" } });
		await h.idle();
		h.app.card(owner, id);
		h.clock.at += 60_000;
		h.app.recordAttention(owner, id, "review", 1000);
		const since = h.app.store.events(owner, id, version + 1).map((e) => e.body.type);
		assert.deepEqual(since, ["usage.recorded", "attention.recorded"]);
		const send = (expectedVersion: number) => h.app.requestChanges(alice, id, { expectedVersion, summary: "标题换个颜色" });
		for (const wrong of [0, version - 1, h.task(id).version + 1]) assert.throws(() => send(wrong), code("conflict"));
		send(version);
		await h.idle();
		assert.throws(() => send(version), code("conflict"), "已经发回修改过，内容变了");
	}, { judge: async (_r, meter) => { meter({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, activeMs: 0, costUsd: 0.01 }); return []; } });
	let hung = 0;
	test("验证器不理会中止、一直不回来：总时限到了就放掉余额，下一轮验证照样放行", async (h) => {
		hung = 0;
		got.length = 0;
		const id = await h.run("修复标题");
		assert.equal(h.task(id).verifier!.conclusion, "unavailable");
		h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "标题换个颜色" });
		await h.idle();
		assert.deepEqual([got, h.task(id).verifier!.conclusion], [["放行"], "pass"]);
	}, {
		modelTimeoutMs: 300,
		verify: async (r) => {
			const release = await Promise.race([r.admit!(), new Promise<undefined>((done) => setTimeout(done, 1000))]);
			if (hung++ === 0) return new Promise(() => {});
			got.push(release ? "放行" : "等不到");
			release?.();
			return { id: "vr_later", model: "o", independentModel: true, conclusion: "pass", findings: [], at: 1 };
		},
	});
	test("没拿到余额的退还名额", async (h) => {
		const id = await h.run("修复标题", {}, { budget: { timeMin: 60, costUsd: 0.8, interrupts: 2 } });
		write(h, "发版前先写公告");
		await h.idle();
		h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content: "金丝雀环境直接对外开放", source: { kind: "human_stated", ref: `task:${id}#a`, author: "olivia" } });
		await h.idle();
		const [before, used] = [asked, calls(h)];
		h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content: "按钮靠右", source: { kind: "human_stated", ref: `task:${id}#b`, author: "olivia" } });
		await h.idle();
		assert.deepEqual([asked - before, calls(h) - used], [1, 1], "先占的那个退了，改按存量问的那一次照算");
	}, { judge: async (_r, meter) => { asked++; meter({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, activeMs: 0, costUsd: 1 }); return []; } });
	test("出自的任务没钱了：不再记在它头上，也不停它、不当成比完，按存量补上", async (h) => {
		asked = 0;
		const id = await h.run("修复标题", {}, { budget: { timeMin: 60, costUsd: 0.8, interrupts: 2 } });
		for (let i = 0; i < 90; i++) write(h, filler(i));
		await h.idle();
		const [before, state, calls] = [h.task(id).usage.costUsd, h.task(id).state, asked];
		h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content: "金丝雀环境直接对外开放", source: { kind: "human_stated", ref: `task:${id}#msg`, author: "olivia" } });
		await h.idle();
		const spent = h.task(id).usage.costUsd - before;
		assert.ok(Math.abs(spent - 1) < 1e-9, `第一批花了，第二批没余额就不再记：${spent}`);
		assert.equal(asked - calls, 2, "剩下的照样比了");
		assert.equal(h.app.memory.uncompared(owner), 0);
		assert.deepEqual([h.task(id).state, h.task(id).decisionRequests.length], [state, 0]);
	}, { judge: async (_r, meter) => { asked++; meter({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, activeMs: 0, costUsd: 1 }); return []; } });
});

describe("待确认的提议和生效的规矩", () => {
	const TURNSTILE = "修复登录要用 turnstile 做验证码";
	const CAPTCHA = "修复登录要用 react-captcha 做验证码";
	const open = (h: Harness) => h.app.memory.store.supersessions.list("t1", "proposed").map((s) => [s.winner, s.loser]);
	const shown = async (h: Harness, ids: string[]) => {
		const id = await h.run("修复登录", { actor: "bob" });
		const { items } = h.app.memory.store.getManifest("t1", h.task(id).manifests.at(-1)!)!.manifest;
		return ids.map((m) => items.find((i) => i.memoryId === m)).map((i) => i?.pendingSupersededBy?.memoryId ?? i?.form);
	};
	const by = (h: Harness, content: string, who: string, over: object = {}) => h.app.writeMemory(as(who), { namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "t", author: who }, ...over }).memory.id;

	test("提议在先、规矩在后，跨层也一样：都配成一对，规矩胜", async (h) => {
		const idea = by(h, TURNSTILE, "bob");
		const rule = by(h, CAPTCHA, "olivia");
		await h.idle();
		assert.deepEqual(open(h), [[rule, idea]]);
		assert.deepEqual(await shown(h, [rule, idea]), ["full", rule]);
		const org = by(h, "修复登录要用 hcaptcha 做验证码", "root", { namespace: "org", layer: "org" });
		await h.idle();
		assert.deepEqual(new Set(open(h).filter((p) => p[0] === org).map((p) => p[1])), new Set([idea, rule]));
		assert.deepEqual(await shown(h, [org, rule, idea]), ["full", org, org]);
		assert.equal(h.app.memory.uncompared(owner), 0);
	});

	test("同一主题、字面看不出矛盾：一条生效一条待确认也算一对；选提议就换掉旧的，能撤回", async (h) => {
		const rule = by(h, "登录先查黑名单", "olivia", { subject: "login" });
		const idea = by(h, "图片都放对象存储", "bob", { subject: "login" });
		await h.idle();
		const [pair] = h.app.memory.supersessions(owner);
		assert.deepEqual([pair!.winner, pair!.loser, pair!.why], [rule, idea, "同一主题，说法不同"]);
		assert.deepEqual(await shown(h, [rule, idea]), ["full", rule]);
		h.app.learning.resolveSupersession(owner, pair!.id, "new");
		assert.deepEqual([status(h, idea), status(h, rule), h.app.memory.supersession(owner, pair!.id).status], ["active", "stale", "applied"]);
		// 新写的生效，同主题还挂着的提议照样配上
		const late = by(h, "登录要记审计日志", "bob", { subject: "login" });
		const next = by(h, "登录失败要提示原因", "olivia", { subject: "login" });
		await h.idle();
		assert.deepEqual(await shown(h, [next, late]), ["full", next]);
	});

	test("看不见的矛盾不占名额：打断照记，和没有那几条时一样", async (h) => {
		const idea = by(h, "登录接口的超时时间是 30 秒", "bob");
		by(h, "登录接口的超时时间是 9 秒", "bob", { namespace: "user:bob", layer: "user" });
		by(h, "登录接口的超时时间是 5 秒", "olivia", { visibleTo: ["olivia"] });
		await h.idle();
		assert.equal(open(h).filter((p) => p.includes(idea)).length, 2);
		assert.deepEqual([...h.app.memory.openConflicts(as("bob"), 1).keys()], ["user:bob"]);
		h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content: "登录接口的超时时间是 7 秒", source: { kind: "human_stated", ref: "t", author: "olivia" }, visibleTo: ["olivia"] });
		await h.idle();
		assert.deepEqual([...h.app.memory.openConflicts(as("bob"), 1).keys()], ["user:bob"]);
	});

	test("两条都没确认的不配对；后一条先被确认，再和更早的提议比", async (h) => {
		const [first, second] = [by(h, TURNSTILE, "bob", { namespace: "procedural:web", layer: "procedural" }), by(h, CAPTCHA, "bob")];
		await h.idle();
		assert.deepEqual(open(h), []);
		h.app.confirmMemory(owner, second);
		await h.idle();
		assert.deepEqual(open(h), [[second, first]], "写在前面、别的范围里的提议也比得到");
		assert.equal(h.app.memory.uncompared(owner), 0);
	});

	test("升级前就挂着的提议补上序号，照样比", async (h) => {
		const rule = by(h, CAPTCHA, "olivia");
		const idea = by(h, TURNSTILE, "bob");
		await h.idle();
		h.db.run("DELETE FROM memory_supersessions");
		h.db.run("DELETE FROM memory_compare");
		h.db.run("DELETE FROM memory_order WHERE memory_id=?", idea);
		h.db.raw.exec("ALTER TABLE memory_compare DROP COLUMN proposals");
		h.db.run("DELETE FROM tna_migrations WHERE id='memory-9'");
		await h.app.stop();
		h.db.close();
		await h.restart();
		await h.idle();
		assert.deepEqual(open(h), [[rule, idea]]);
	});
});
