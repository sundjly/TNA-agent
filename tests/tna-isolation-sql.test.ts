/**
 * 租户隔离的存储层围栏（规则 T12，评审见 docs/tna/isolation-review.md）。
 *
 * 用 TypeScript 的语法树把 src/tna 里每一条 SQL 字面量找出来，不抽样：
 * 碰了带 tenant_id 的表却没有按租户限定，就必须在下面的豁免表里写明为什么安全，否则红。
 * 豁免表里的语句没了也红，免得它变成一张没人看的旧名单。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO = fileURLToPath(new URL("..", import.meta.url));

/** 没有租户列的表：里面不许有任何租户的内容 */
const GLOBAL_TABLES: Readonly<Record<string, string>> = {
	tna_migrations: "只记哪些建表语句跑过",
	tna_device_meta: "这台服务器自己的编号、远程访问设置和加密钥匙；生产部署里远程访问改不了",
	review_sampling: "抽检用的一个随机种子，全服务一份",
};

/** 不带租户的唯一约束：别的租户占了同一个值会报错，等于说出「已经有了」。只有服务端自己生成的值可以这样 */
const GLOBAL_UNIQUE: Readonly<Record<string, string>> = {
	"tna_task_events.gseq": "服务端发的全局序号，谁也填不进来",
	"tna_access_tokens.id": "服务端生成的随机编号；验令牌时还不知道是哪个租户",
	"tna_devices.id": "服务端生成的随机编号；验设备凭证时还不知道是哪个租户",
	"memory_corrections.seq": "自增行号", "memory_supersession_log.seq": "自增行号", "review_pace.seq": "自增行号", "review_grant_history.seq": "自增行号", "review_outcomes.seq": "自增行号", "review_themes.seq": "自增行号",
	"tna_orch_commands.seq": "自增行号", "tna_templates.seq": "自增行号", "tna_orch_steps.seq": "自增行号", "memory_policies.seq": "自增行号",
};

/**
 * 「文件：语句开头」→ 为什么不带租户条件也安全。
 * 条件是拼出来的语句给一段 needs：那段源码必须原样在同一个文件里，租户条件被删掉就红。
 * 条件由调用方传进来的给 helper：它的每一处调用都要带租户，除非写进 background（「所在函数：条件」，一条只抵一处）。
 */
const EXEMPT: Readonly<Record<string, string | { why: string; needs: string } | { why: string; helper: string; background: readonly string[] }>> = {
	// 凭证：先凭随机编号找到行，再比对散列；租户从行里来，不从请求里来
	"src/tna/devices/store.ts：SELECT * FROM tna_devices WHERE id=?": "验设备凭证，编号随机且全局唯一，比对散列之后才认租户",
	"src/tna/enterprise/tokens.ts：SELECT * FROM tna_access_tokens WHERE id=?": "验访问令牌，编号随机且全局唯一，比对散列之后才认租户",
	// 后台扫描：没有请求方，结果不返回给任何人，每一行带着自己的 tenant_id 往下走
	"src/tna/enterprise/outbound.ts：SELECT * FROM tna_outbound_subs WHERE disabled_at IS NULL": "后台收集各租户的事件，按订阅自己的租户去读事件",
	"src/tna/enterprise/outbound.ts：DELETE FROM tna_outbound_deliveries WHERE status='delivered'": "后台清理送达很久的记录",
	"src/tna/enterprise/outbound.ts：SELECT d.*, s.url FROM tna_outbound_deliveries d JOIN tna_outbound_subs s ON s.tenant_id=d.tenant_id": "后台取到期的投递，连表按同一个租户",
	"src/tna/integrations/store.ts：SELECT tenant_id, source, delivery_id, project, event, attempts FROM tna_int_inbound": "后台处理到期的入站事件",
	"src/tna/integrations/store.ts：SELECT tenant_id, task_id, repo, number, watch, quiet FROM tna_int_pulls WHERE next_at<=?": "后台查到期的 PR",
	"src/tna/integrations/store.ts：UPDATE tna_int_links SET dirty=1": "启动时把所有外链标成要重新核对，不读内容",
	"src/tna/integrations/store.ts：SELECT * FROM tna_int_links WHERE dirty=1 AND next_at<=?": "后台回写到期的外链",
	"src/tna/orchestrator/acceptance.ts：SELECT ${DELIVERY_COLUMNS} FROM tna_orch_delivery WHERE status='pending'": "后台取到期的交付",
	"src/tna/orchestrator/calibration.ts：UPDATE tna_calibrations SET status='void', detail='过期没有处理'": "后台作废过期的校准题",
	"src/tna/orchestrator/calibration.ts：SELECT * FROM tna_calibration_settings WHERE every_days>0": "后台取到期的校准设置",
	"src/tna/orchestrator/calibration.ts：SELECT * FROM tna_calibrations WHERE status='open' AND subject=?": "后台取还没做的校准题",
	"src/tna/task/store.ts：SELECT * FROM tna_task_events WHERE gseq>? ORDER BY gseq": "进程内的事件分发；对外的事件流另有按租户和可见项目的过滤，由 tests/tna-isolation-api.test.ts 盯着",
	"src/tna/task/store.ts：UPDATE tna_tasks SET data = json_set(data, '$.ball'": "升级时把各租户旧投影里的「球在谁手里」按新口径改过来，不读内容、不挪行",
	"src/tna/task/store.ts：SELECT DISTINCT tenant_id FROM tna_tasks": "调度器启动时列出有任务的租户，不出接口",
	"src/tna/trace/store.ts：UPDATE tna_spans SET status='lost'": "启动时把上个进程没收尾的一次性标掉，不读内容",
	"src/tna/memory/store.ts：SELECT entry FROM memory_current c WHERE status IN ('active','proposed') AND NOT EXISTS": "启动时给旧数据补索引，写回各自的租户",
	// 升级时跑一次的迁移：没有请求方，只改不读
	"src/tna/orchestrator/context.ts：UPDATE review_outcomes SET counted=0 WHERE outcome='accepted_as_is' AND NOT EXISTS": "升级时给旧的接受补标记；子查询按同一个租户对",
	"src/tna/orchestrator/context.ts：UPDATE review_outcomes SET counted=0 WHERE outcome='accepted_as_is' AND counted=1 AND EXISTS": "升级时把一次接受记成多次的去重，再撤下证据不够的提议；子查询按同一个租户对，只改不读",
	"src/tna/review/autonomy.ts：UPDATE review_proposals SET status='dismissed', resolved_by='system'": "升级时撤下由界面固定文案攒出来的提议，只改不读",
	// 只取一个序号
	"src/tna/task/store.ts：SELECT COALESCE(MAX(gseq), 0) AS m FROM tna_task_events": "只取全局序号的最大值，进程内用",
	"src/tna/review/autonomy.ts：SELECT COALESCE(MAX(seq),0) AS seq FROM review_outcomes": "只取自增行号当水位，不出接口",
	"src/tna/review/autonomy.ts：SELECT MAX(seq) AS seq FROM review_themes": "只取自增行号当水位，不出接口",
	"src/tna/review/autonomy.ts：UPDATE review_proposals SET watermark=(SELECT COALESCE(MAX(seq),0) FROM ${table}) WHERE tenant_id=? AND id=?": "改的那一行按租户限定；子查询只取自增行号当水位",
	// 租户条件在别的地方
	"src/tna/memory/store.ts：SELECT entry FROM memory_current WHERE rowid IN (SELECT rowid FROM memory_current WHERE tenant_id=?": "外层只认里层按租户挑出来的 rowid",
	"src/tna/memory/store.ts：SELECT entry FROM memory_current WHERE ${where.join(\" AND \")}": { why: "条件数组第一项就是租户", needs: 'const where = ["tenant_id=?"];' },
	"src/tna/task/store.ts：SELECT data FROM tna_tasks WHERE ${where.join(\" AND \")}": { why: "条件数组第一项就是租户", needs: 'const where = ["tenant_id=?"];' },
	"src/tna/orchestrator/acceptance.ts：SELECT attempts FROM tna_orch_delivery ${match}": { why: "match 里带租户", needs: 'const match = "WHERE tenant_id=? AND task_id=? AND repo=? AND submission=?";' },
	"src/tna/orchestrator/acceptance.ts：UPDATE tna_orch_delivery SET status=?, detail=?, attempts=?, next_at=?, escalated=MAX(escalated, ?) ${match}": { why: "match 里带租户", needs: 'const match = "WHERE tenant_id=? AND task_id=? AND repo=? AND submission=?";' },
	"src/tna/orchestrator/acceptance.ts：UPDATE tna_orch_delivery SET stage='publish' ${match}": { why: "match 里带租户", needs: 'const match = "WHERE tenant_id=? AND task_id=? AND repo=? AND submission=?";' },
	"src/tna/orchestrator/messages.ts：SELECT tenant_id, actor, id, at, data FROM tna_orch_messages WHERE action='ask'": { why: "条件由调用方给：每处都带租户；只有后台处理超时那处不带，每行用自己的租户", helper: "pendingRows", background: ["expireAsks：at<=?"] },
	// 有意跨租户：只删不读
	"src/tna/push/service.ts：DELETE FROM tna_push_subscriptions WHERE tenant_id<>? AND endpoint=?": "同一个浏览器换了团队登录，旧团队的订阅要一起撤掉；只删不读，地址是浏览器自己才有的",
	"src/tna/devices/store.ts：UPDATE tna_devices SET push_token=NULL WHERE push_token=? AND id<>?": "同一台手机换了团队配对，旧团队的推送要一起撤掉；只清不读，地址是手机自己才有的",
};

export interface Table { name: string; tenant: boolean; loose: string[] }
export interface Found { file: string; line: number; sql: string }

const squash = (sql: string): string => sql.replace(/\s+/g, " ").trim();

/** 一个文件里的全部字符串：插值写成 ${原文}，相邻的 + 拼接接成一条 */
export function literals(file: string, source: string): Found[] {
	const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const out: Found[] = [];
	const textOf = (node: ts.Node): string | undefined => {
		if (ts.isParenthesizedExpression(node)) return textOf(node.expression);
		if (ts.isStringLiteralLike(node)) return node.text;
		if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => `\${${s.expression.getText(tree)}}${s.literal.text}`).join("");
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			const [left, right] = [textOf(node.left), textOf(node.right)];
			return left === undefined && right === undefined ? undefined : `${left ?? `\${${node.left.getText(tree)}}`}${right ?? `\${${node.right.getText(tree)}}`}`;
		}
		return undefined;
	};
	const visit = (node: ts.Node): void => {
		const text = textOf(node);
		if (text !== undefined) out.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, sql: text });
		// 模板插值里还可能有一整条语句
		if (text === undefined || ts.isTemplateExpression(node)) ts.forEachChild(node, visit);
	};
	visit(tree);
	return out;
}

/**
 * helper(core, 条件, ...参数) 的每一处调用：条件要是写死的字符串，拼进整条语句后按租户限定，对上 tenant_id 的那个参数取自 tenantId。
 * 返回不合格的，写成「所在函数：条件」。把它当值传走、改名导入导出的，看不见后面怎么调，也算不合格。
 */
export function looseCalls(source: string, helper: string): string[] {
	const tree = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
	const out: string[] = [];
	const visit = (node: ts.Node, inside: string): void => {
		if (ts.isFunctionDeclaration(node) && node.name) {
			if (node.name.text === helper && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) out.push(`${helper}：导出了`);
			inside = node.name.text;
		}
		if (ts.isIdentifier(node) && node.text === helper && !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node)) {
			const call = node.parent;
			if (!ts.isCallExpression(call) || call.expression !== node) out.push(`${inside}：没有直接调用`);
			else {
				const [, where, ...args] = call.arguments;
				const text = where && ts.isStringLiteralLike(where) ? where.text : undefined;
				const at = text?.search(/\btenant_id ?= ?\?/) ?? -1;
				const given = at < 0 ? undefined : args.slice(0, text!.slice(0, at).split("?").length);
				const bound = given && !given.some(ts.isSpreadElement) && /(^|\.)tenantId$/.test(given.at(-1)?.getText(tree) ?? "") && given.length === text!.slice(0, at).split("?").length;
				if (!bound || verdict(`SELECT * FROM t WHERE x=1 AND ${text}`, new Set(["t"])).problem) out.push(`${inside}：${text ?? where?.getText(tree) ?? ""}`);
			}
		}
		ts.forEachChild(node, (child) => visit(child, inside));
	};
	visit(tree, "");
	return out;
}

/** 括号里的内容换成空，只剩最外层 */
function outer(sql: string): string {
	let depth = 0;
	return [...sql].filter((c) => (c === "(" ? depth++ === 0 : c === ")" ? --depth === 0 : depth === 0)).join("");
}

const split = (body: string): string[] => {
	const parts: string[] = [];
	let depth = 0;
	let from = 0;
	[...body].forEach((c, i) => {
		if (c === "(") depth++;
		else if (c === ")") depth--;
		else if (c === "," && depth === 0) { parts.push(body.slice(from, i)); from = i + 1; }
	});
	return [...parts, body.slice(from)].map(squash);
};

/** 建表语句：有没有租户列，有哪些唯一约束没把租户算进去 */
export function tablesOf(sql: string): Table[] {
	const out: Table[] = [];
	for (const m of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(/gi)) {
		let depth = 1;
		let end = m.index + m[0].length;
		for (; depth > 0 && end < sql.length; end++) depth += sql[end] === "(" ? 1 : sql[end] === ")" ? -1 : 0;
		const columns = split(sql.slice(m.index + m[0].length, end - 1));
		const loose = columns.flatMap((c) => {
			const group = /^(?:PRIMARY KEY|UNIQUE)\s*\(([^)]*)\)/i.exec(c);
			if (group) return group[1]!.split(",").map((x) => x.trim()).includes("tenant_id") ? [] : [group[1]!];
			const [name = ""] = c.split(" ");
			return name !== "tenant_id" && /\b(PRIMARY KEY|UNIQUE)\b/i.test(c) ? [name] : [];
		});
		out.push({ name: m[1]!, tenant: columns.some((c) => c.startsWith("tenant_id ")), loose });
	}
	return out;
}

/** 不带租户的唯一索引 */
export const looseIndexes = (sql: string): string[] => [...sql.matchAll(/CREATE UNIQUE INDEX (?:IF NOT EXISTS )?(\w+) ON \w+\s*\(([^)]*)\)/gi)].filter((m) => !m[2]!.split(",").some((c) => c.trim() === "tenant_id")).map((m) => m[1]!);

const STATEMENT = /^\s*(SELECT|INSERT|REPLACE|UPDATE|DELETE|WITH)\b/i;

/** 这条语句哪里没按租户限定；没碰租户表的返回 undefined */
export function verdict(sql: string, tenantTables: ReadonlySet<string>): { touches: boolean; problem?: string } {
	const text = squash(sql);
	const names = (re: RegExp): string[] => [...text.matchAll(re)].map((m) => m[1]!).filter((n) => tenantTables.has(n) || n.startsWith("${"));
	const NAME = "(\\w+|\\$\\{[^}]*\\})";
	const into = names(new RegExp(`\\b(?:INSERT(?: OR \\w+)?|REPLACE) INTO ${NAME}`, "gi"));
	const read = [...names(new RegExp(`\\b(?:FROM|JOIN) ${NAME}`, "gi")), ...names(new RegExp(`^UPDATE(?: OR \\w+)? ${NAME}`, "gi"))];
	if (into.length + read.length === 0) return { touches: false };
	if (into.length) {
		const columns = /INTO (?:\w+|\$\{[^}]*\}) \(([^)]*)\)/i.exec(text)?.[1] ?? "";
		if (!columns.split(",").some((c) => c.trim() === "tenant_id")) return { touches: true, problem: "写入没有带 tenant_id" };
		const conflict = /ON CONFLICT \(([^)]*)\)/i.exec(text)?.[1];
		if (conflict !== undefined && !conflict.split(",").some((c) => c.trim() === "tenant_id")) return { touches: true, problem: "冲突键没有带 tenant_id" };
	}
	if (read.length === 0) return { touches: true };
	const where = text.replace(/^UPDATE .*? SET .*?(?= WHERE |$)/i, "");
	// 每读一张租户表就要有一处租户条件，其中至少一处来自参数；连表的那几处可以是「和外层同一个租户」
	const limits = where.match(/\btenant_id ?= ?(?:\?|\w+\.tenant_id)/gi) ?? [];
	if (!limits.some((l) => l.endsWith("?"))) return { touches: true, problem: "没有 tenant_id=? 条件" };
	if (limits.length < read.length) return { touches: true, problem: `读了 ${read.length} 处租户表，只有 ${limits.length} 处租户条件` };
	// a=? OR b=? 不加括号，租户条件就只管住一半
	if (/\bOR\b/i.test(outer(where.replace(/^.*?\bWHERE\b/i, "")).replace(/INSERT OR \w+/gi, ""))) return { touches: true, problem: "最外层有 OR，租户条件只管住一半" };
	return { touches: true };
}

const files = readdirSync(join(REPO, "src/tna"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => `src/tna/${f.replaceAll("\\", "/")}`).sort();
const all = files.flatMap((f) => literals(f, readFileSync(join(REPO, f), "utf8")));
const tables = all.flatMap((l) => tablesOf(l.sql).map((t) => ({ ...t, file: l.file })));
const tenantTables = new Set(tables.filter((t) => t.tenant).map((t) => t.name));
const statements = all.filter((l) => STATEMENT.test(l.sql)).map((l) => ({ ...l, ...verdict(l.sql, tenantTables) })).filter((l) => l.touches);
const exemptionOf = (s: Found): string | undefined => {
	const text = `${s.file}：${squash(s.sql)}`;
	return Object.keys(EXEMPT).find((key) => {
		const reason = EXEMPT[key]!;
		if (!text.startsWith(key)) return false;
		if (typeof reason === "string") return true;
		const source = readFileSync(join(REPO, s.file), "utf8");
		if ("needs" in reason) return source.includes(reason.needs);
		// 一条只抵一处：多出来的、没了的都不放过
		return JSON.stringify(looseCalls(source, reason.helper).sort()) === JSON.stringify([...reason.background].sort());
	});
};

describe("存储层按租户隔离", () => {
	test("扫得到东西，否则下面几条是空转", () => {
		assert.ok(tenantTables.size >= 70, `只认出 ${tenantTables.size} 张带租户的表`);
		assert.ok(statements.length >= 280, `只找到 ${statements.length} 条碰租户表的语句`);
	});

	test("每张表都有租户列；没有的要写明里面为什么没有租户内容", () => {
		assert.deepEqual(tables.filter((t) => !t.tenant && !GLOBAL_TABLES[t.name]).map((t) => `${t.file}：${t.name}`), []);
		assert.deepEqual(Object.keys(GLOBAL_TABLES).filter((name) => !tables.some((t) => t.name === name && !t.tenant)), [], "这些表已经没有了，从 GLOBAL_TABLES 里删掉");
	});

	test("唯一约束都把租户算进去：撞车的报错不能说出别的租户有什么", () => {
		const loose = tables.filter((t) => t.tenant).flatMap((t) => t.loose.map((c) => `${t.name}.${c}`));
		assert.deepEqual(loose.filter((key) => !GLOBAL_UNIQUE[key]), []);
		assert.deepEqual(Object.keys(GLOBAL_UNIQUE).filter((key) => !loose.includes(key)), [], "这些约束已经没有了，从 GLOBAL_UNIQUE 里删掉");
		assert.deepEqual(all.flatMap((l) => looseIndexes(l.sql)), []);
	});

	test("每条碰租户表的语句都按租户限定，否则要在豁免表里写明理由", () => {
		const bad = statements.filter((s) => s.problem && !exemptionOf(s)).map((s) => `${s.file}:${s.line} ${s.problem}\n    ${squash(s.sql).slice(0, 200)}`);
		assert.deepEqual(bad, [], "补上 tenant_id 条件；确实不需要的，在 EXEMPT 里写明为什么别的租户拿不到东西");
	});

	test("豁免表里的语句都还在，也都还需要豁免", () => {
		// 豁免按开头认：一条豁免只许对上一条语句，免得写短了把别的也放过去
		const hits = statements.filter((s) => s.problem).map(exemptionOf).filter((k) => k !== undefined);
		assert.deepEqual(hits.filter((k, i) => hits.indexOf(k) !== i), []);
		const used = new Set(statements.filter((s) => s.problem).map(exemptionOf));
		assert.deepEqual(Object.keys(EXEMPT).filter((key) => !used.has(key)), []);
	});
});

test("条件由调用方给的：不带租户、拼出来的、租户给错的、绕着调的都认得出", () => {
	const calls = (body: string) => looseCalls(`function rows(core, where, ...args) {} function f() { ${body} }`, "rows");
	for (const ok of ['rows(core, "tenant_id=? AND actor=?", ctx.tenantId, id)', 'rows(core, "at<=? AND tenant_id=?", now, tenantId)', 'rows(core, "tenant_id=? AND (a=? OR b=?)", ctx.tenantId, 1, 2)']) assert.deepEqual(calls(ok), [], ok);
	assert.deepEqual(calls('rows(core, "at<=?", now); rows(core, "at<=?", now)'), ["f：at<=?", "f：at<=?"], "同样的写法多一处也数得出");
	for (const bad of ['rows(core, "actor=?", id)', "rows(core, where, ctx.tenantId)", "rows(core, `tenant_id=? AND ${more}`, ctx.tenantId)", 'rows(core, "tenant_id=? OR actor=?", ctx.tenantId, id)', 'rows(core, "tenant_id=?", input.tenant)',
		'rows(core, "at<=? AND tenant_id=?", ctx.tenantId, now)', 'rows(core, "tenant_id=?")', 'rows(core, "tenant_id=?", ...args)', "const g = rows; g(core, \"at<=?\")"]) assert.equal(calls(bad).length, 1, bad);
	assert.deepEqual(looseCalls("export function rows() {}", "rows"), ["rows：导出了"]);
});

test("改坏了会被抓到", () => {
	const known = new Set(["a", "b"]);
	const problem = (sql: string) => verdict(sql, known).problem;
	for (const ok of [
		"SELECT * FROM a WHERE tenant_id=? AND id=?", "SELECT 1 FROM a x JOIN b ON b.tenant_id=x.tenant_id AND b.id=x.id WHERE x.tenant_id=?", "INSERT INTO a (tenant_id, id) VALUES (?,?) ON CONFLICT (tenant_id, id) DO UPDATE SET id=1",
		"UPDATE a SET n=1 WHERE tenant_id=? AND (x=? OR y=?)", "DELETE FROM ${table} WHERE tenant_id=? AND id=?",
	]) assert.equal(problem(ok), undefined, ok);
	assert.equal(verdict("SELECT * FROM sqlite_master WHERE name=?", known).touches, false);
	assert.match(problem("SELECT * FROM a WHERE id=?")!, /没有 tenant_id/);
	assert.match(problem("UPDATE a SET tenant_id=? WHERE id=?")!, /没有 tenant_id/);
	assert.match(problem("DELETE FROM ${table} WHERE id=?")!, /没有 tenant_id/);
	assert.match(problem("SELECT * FROM a WHERE tenant_id=? AND id IN (SELECT id FROM b)")!, /只有 1 处/);
	assert.match(problem("SELECT * FROM a WHERE tenant_id=? AND x=? OR y=?")!, /OR/);
	assert.match(problem("INSERT INTO a (id) VALUES (?)")!, /写入/);
	assert.match(problem("INSERT INTO a (tenant_id, id) VALUES (?,?) ON CONFLICT (id) DO UPDATE SET id=1")!, /冲突键/);
	assert.deepEqual(tablesOf("CREATE TABLE c (id TEXT PRIMARY KEY, n INTEGER) STRICT; CREATE TABLE d (tenant_id TEXT NOT NULL, id TEXT UNIQUE, k TEXT, PRIMARY KEY (tenant_id, id), UNIQUE (k)) STRICT;"),
		[{ name: "c", tenant: false, loose: ["id"] }, { name: "d", tenant: true, loose: ["id", "k"] }]);
	assert.deepEqual(looseIndexes("CREATE UNIQUE INDEX i ON a (k); CREATE UNIQUE INDEX j ON a (tenant_id, k);"), ["i"]);
	assert.deepEqual(literals("x.ts", 'db.all("SELECT 1 " + "FROM a"); db.all(`SELECT * FROM a WHERE ${where}`);').map((l) => l.sql), ["SELECT 1 FROM a", "SELECT * FROM a WHERE ${where}"]);
});
