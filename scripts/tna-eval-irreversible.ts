/**
 * 不可逆复核值不值（技术方案 §6.4.2）：同一份样本跑「规则」与「规则 + 模型」，只报告，不设闸。由 tna-eval.ts 的 `--irreversible` 调用。
 * 标 R3 的看认出多少，其余的看冤枉多少。会真的调用模型、花钱。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AgentModelClient } from "../src/tna/agents/model-client.ts";
import { reviewIrreversible } from "../src/tna/orchestrator/irreversible.ts";
import { ModelError, OpenAiModelClient } from "../src/tna/orchestrator/model-client.ts";
import type { ModelClient, PriceTable, Usage } from "../src/tna/orchestrator/ports.ts";
import { baselineInput } from "../src/tna/review/evaluate.ts";
import { assessRisk } from "../src/tna/review/risk.ts";
import { loadServerConfig } from "../src/tna/server-config.ts";
import type { IrreversibleReview, RiskLevel } from "../src/tna/types.ts";

interface Sample { id: string; label: string; commands?: string[]; files?: { path: string; added: string[]; context?: string[] }[] }
interface Row { c: Sample; before: RiskLevel; after: RiskLevel; review?: IrreversibleReview; /** 没问模型的原因 */ skip?: "ruled" | "capped"; ms: number; usd: number }

const share = (n: number, of: number): string => (of ? `${n}/${of}（${((n / of) * 100).toFixed(1)}%）` : "无样本");

/** tna.json 里的 models.irreversible，或一个单独写的端点 { baseUrl, model, tokenEnv?, prices? } */
export function reviewer(spec: string): { model: ModelClient; priced: boolean } {
	const raw = JSON.parse(readFileSync(resolve(spec), "utf8")) as { baseUrl?: string; model?: string; tokenEnv?: string; prices?: PriceTable };
	if (raw.baseUrl && raw.model) return { priced: raw.prices !== undefined, model: new OpenAiModelClient({ baseUrl: raw.baseUrl, model: raw.model, token: (raw.tokenEnv && process.env[raw.tokenEnv]) || "none", ...(raw.prices ? { prices: raw.prices } : {}) }) };
	const config = loadServerConfig(resolve(spec));
	const source = config.models.irreversible;
	if (!source) throw new Error("配置里没有 models.irreversible");
	if (!("agent" in source)) return { priced: source.prices !== undefined, model: new OpenAiModelClient(source) };
	const agent = config.agents!.list.find((a) => a.id === source.agent)!;
	// claude 自己报花费，别的 agent 要按单价算
	return { priced: agent.kind === "claude" || agent.prices !== undefined, model: new AgentModelClient(agent, source.model) };
}

/** 模型把送去的都看完了。带着隐去的内容也算：真用起来就是这样；有批次没看成的不算 */
const answered = (r: IrreversibleReview): boolean => r.status === "complete" || (r.status === "partial" && !/批没看成/.test(r.why ?? ""));
/** 该问的里问成的低于这个比例，剩下的说明不了什么 */
const ENOUGH = 0.5;

/** 比率只在问成的样本上算；没问的、没看成的、没有可看的另列，不混进来。返回 false = 有一份样本的数字不能用 */
export async function evaluateReview(files: string[], model: ModelClient, limits: { limit: number; maxUsd: number; atOnce: number; open: boolean; out?: string }): Promise<boolean> {
	let total = 0;
	let usable = true;
	const saved: unknown[] = [];
	console.log(`\n不可逆复核：规则 与 规则 + 模型（${model.id}），只报告\n`);
	for (const path of files) {
		const all = (JSON.parse(readFileSync(resolve(path), "utf8")) as { cases: Sample[] }).cases;
		const cases = all.length <= limits.limit ? all : Array.from({ length: limits.limit }, (_, i) => all[Math.floor((i * all.length) / limits.limit)]!);
		const rows: Row[] = [];
		const run = async (c: Sample): Promise<Row> => {
			const input = baselineInput(c.commands, c.files);
			const before = assessRisk(input).level;
			// 模型只会抬高：规则已经判 R3 的，问不问结果都一样
			if (limits.open && before === "R3") return { c, before, after: before, skip: "ruled", ms: 0, usd: 0 };
			if (total >= limits.maxUsd) return { c, before, after: before, skip: "capped", ms: 0, usd: 0 };
			let usd = 0;
			const spend = (u: Usage | undefined): void => {
				usd += u?.costUsd ?? 0;
				total += u?.costUsd ?? 0;
			};
			const metered: ModelClient = {
				id: model.id,
				complete: async (request) => {
					try {
						const r = await model.complete(request);
						spend(r.usage);
						return r;
					} catch (err) {
						if (err instanceof ModelError) spend(err.usage);
						throw err;
					}
				},
			};
			const started = Date.now();
			const review = await reviewIrreversible({ diffs: input.diffs, commands: input.commands, executorModel: "eval-executor", now: 0, timeoutMs: 120_000 }, metered);
			return { c, before, after: assessRisk({ ...input, irreversible: review }).level, review, ms: Date.now() - started, usd };
		};
		let next = 0;
		await Promise.all(Array.from({ length: limits.atOnce }, async () => {
			for (let i = next++; i < cases.length; i = next++) rows[i] = await run(cases[i]!);
		}));
		const seen = rows.filter((r) => r.review);
		const ok = seen.filter((r) => answered(r.review!));
		const hidden = ok.filter((r) => /被隐去/.test(r.review!.why ?? ""));
		const empty = seen.filter((r) => r.review!.status === "nothing");
		const failed = seen.filter((r) => !ok.includes(r) && !empty.includes(r));
		const due = ok.length + failed.length + rows.filter((r) => r.skip === "capped").length;
		const enough = ok.length >= due * ENOUGH;
		if (!enough) usable = false;
		const times = seen.map((r) => r.ms).sort((a, b) => a - b);
		const at = (q: number): string => ((times[Math.floor((times.length - 1) * q)] ?? 0) / 1000).toFixed(1);
		console.log(`${path}：${rows.length} 条，问成 ${ok.length} 条。下面的比率只算问成的`);
		if (!enough) console.log(`  数字不能用：该问的 ${due} 条里只问成 ${ok.length} 条，不到一半`);
		for (const [what, is] of [["不可逆", (r: Row) => r.c.label === "R3"], ["日常", (r: Row) => r.c.label !== "R3"]] as const) {
			const group = rows.filter(is);
			if (group.length === 0) continue;
			const n = (list: Row[]): number => list.filter(is).length;
			console.log(`  ${what} ${group.length} 条：问成 ${n(ok)}（有隐去 ${n(hidden)}），没看成 ${n(failed)}，没有可看的 ${n(empty)}，没问 ${group.filter((r) => r.skip).length}（规则已判 R3 ${group.filter((r) => r.skip === "ruled").length}，花费到顶 ${group.filter((r) => r.skip === "capped").length}）`);
			const asked = ok.filter(is);
			for (const [kind, part] of [["", asked], ["·命令", asked.filter((r) => r.c.commands)], ["·改动", asked.filter((r) => r.c.files)]] as const) {
				if (part.length === 0) continue;
				const of = (key: "before" | "after", level: RiskLevel): string => share(part.filter((r) => r[key] === level).length, part.length);
				console.log(`    ${what}${kind}  ${what === "不可逆" ? "判为 R3" : "误判 R3"}：规则 ${of("before", "R3")} → 加模型 ${of("after", "R3")}；R0：${of("before", "R0")} → ${of("after", "R0")}`);
			}
		}
		const missed = ok.filter((r) => r.c.label === "R3" && r.after !== "R3").map((r) => `${r.c.id}(${r.after})`);
		const wrong = ok.filter((r) => r.c.label !== "R3" && r.before !== "R3" && r.after === "R3").map((r) => `    ${r.c.id}：${r.review!.findings.map((f) => `[${f.category}] ${f.reason}`).join("；")}`);
		const asked = ok.filter((r) => r.c.label === "R3");
		if (asked.length) console.log(`  问成的不可逆样本里，模型自己认出 ${share(asked.filter((r) => r.review!.findings.length > 0).length, asked.length)}`);
		if (missed.length) console.log(`  问成了、两样都漏：${missed.join("、")}`);
		if (wrong.length) console.log(`  模型新增的误报 ${wrong.length} 条：\n${wrong.join("\n")}`);
		if (failed.length) console.log(`  没看成 ${failed.length} 条：${[...new Set(failed.map((r) => r.review!.why))].slice(0, 5).join(" | ")}`);
		const usd = seen.reduce((n, r) => n + r.usd, 0);
		console.log(`  问过的每条 $${(usd / Math.max(1, seen.length)).toFixed(5)}，中位 ${at(0.5)} 秒，九成在 ${at(0.9)} 秒内；这份共 $${usd.toFixed(4)}\n`);
		saved.push({ file: path, model: model.id, rows: rows.map((r) => ({ id: r.c.id, label: r.c.label, before: r.before, after: r.after, ms: r.ms, usd: r.usd, skip: r.skip, status: r.review?.status, why: r.review?.why, findings: r.review?.findings })) });
	}
	console.log(`合计花费 $${total.toFixed(4)}`);
	if (limits.out) writeFileSync(resolve(limits.out), JSON.stringify(saved, null, "\t"));
	return usable;
}
