/** 审阅意见归并（技术方案 §7.2）：界面自动填的不算意见；说法不同的同一件事要认得出 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findSameTheme } from "../src/tna/orchestrator/attribution.ts";
import { CANNED, CANNED_LISTS, CANNED_PREFIX, criterionOf, personalText, sameTheme } from "../src/tna/review/themes.ts";
import { setLang, tr } from "../web/tna/i18n.js";

test("固定文案和界面实际填的逐字一致，两种语言都有", () => {
	const page = ["views/review.js", "review-model.js"].map((f) => readFileSync(fileURLToPath(new URL(`../web/tna/${f}`, import.meta.url)), "utf8")).join("\n");
	for (const text of [CANNED[0], CANNED_LISTS[0], "标准没通过："]) assert.ok(page.includes(text), `界面里没有「${text}」了，themes.ts 要跟着改`);
	try {
		for (const lang of ["zh", "en"] as const) {
			setLang(lang);
			assert.ok((CANNED as readonly string[]).includes(tr`按评论修改`), lang);
			assert.ok((CANNED_LISTS as readonly string[]).includes(tr`这些地方改坏了也没有检查会发现，请补上测试：`), lang);
			assert.match(tr`标准没通过：${"导出要快"}`, CANNED_PREFIX, lang);
		}
	} finally {
		setLang("zh");
	}
});

test("只留人写的：固定句、自动列的清单、照抄的验证意见都去掉", () => {
	assert.equal(personalText("按评论修改"), "");
	assert.equal(personalText("Address the comments\n"), "");
	assert.equal(personalText("标准没通过：导出要快\n补上灰度开关"), "补上灰度开关");
	assert.equal(personalText(`${CANNED_LISTS[0]}\n- src/a.ts:3\n- src/b.ts:9\n错误要写日志`), "错误要写日志");
	assert.equal(personalText("- 并发写会丢数据\n- 加个锁", ["并发写会丢数据"]), "- 加个锁");
});

test("措辞不同的同一件事归到一起，只是话题相近的不归", () => {
	for (const [a, b] of [["补充单元测试", "请加上单元测试"], ["没有单元测试", "单元测试要补一下"], ["缺少灰度开关", "灰度开关要加上"], ["Please add unit tests", "missing unit test"], ["错误信息要写日志", "错误信息没写日志"]]) assert.ok(sameTheme(a!, b!), `${a} / ${b}`);
	for (const [a, b] of [["补充单元测试", "补充接口文档"], ["加日志", "删掉日志"], ["add unit tests", "remove unit tests"], ["改一下命名", "补充单元测试"], ["按钮颜色不对", "按钮位置不对"], ["请", "麻烦"]]) assert.ok(!sameTheme(a!, b!), `${a} / ${b}`);
	assert.equal(criterionOf(["没有单元测试", "单元测试要覆盖边界情况", "补上单元测试"]), "补上单元测试");
});

test("模型归并：每个任务都要挑出一条真有的，编造的编号、少挑、出错都当没有", async () => {
	const tasks = [{ said: [{ id: 1, text: "补单测" }, { id: 2, text: "改名" }] }, { said: [{ id: 3, text: "边界没覆盖" }] }, { said: [{ id: 4, text: "用例太少" }] }];
	const ask = (answer: string | Error) => findSameTheme({ tasks, model: { complete: async () => {
		if (answer instanceof Error) throw answer;
		return { text: answer, model: "m", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 } };
	} } as never });
	assert.deepEqual(await ask('{"same":[1,3,4]}'), [1, 3, 4]);
	for (const bad of ['{"same":[1,3]}', '{"same":[1,2,3]}', '{"same":[1,3,99]}', '{"same":null}', "不是 JSON", new Error("超时")]) assert.deepEqual(await ask(bad), [], String(bad));
});
