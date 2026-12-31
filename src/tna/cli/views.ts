/** 运行状况、账单、令牌、手机访问：给人看的版式。只管怎么排，数怎么来在服务端；--json 与 --out 不经过这里。 */
import { ts } from "../../../web/tna/i18n.js";
import { formatMetric, formatSample, formatTime, formatUsd } from "../../../web/tna/model.js";
import { formatSpan, KIND_LABELS, SPAN_STATUS_LABELS } from "../../../web/tna/trace-model.js";
import type { GroupRow, MetricItem } from "../api/metrics.ts";
import type { RemoteStatus } from "../devices/remote.ts";
import type { AccessToken } from "../enterprise/tokens.ts";
import type { Bill } from "../enterprise/billing.ts";
import { bold, clean, cyan, dim, green, red, table, yellow } from "./render.ts";

const heading = (title: string): string => `\n${bold(ts(title))}`;
const head = (...names: string[]): string[] => names.map((n) => ts(n));
const named = (labels: object, key: string): string => (labels as Record<string, string>)[key] ?? key;
const host = (url: string): string => clean(url.replace(/^https?:\/\//, ""));

// ── 手机访问 ──

const MODES: Record<string, string> = {
	off: "手机访问关着：别的设备连不到这台电脑", network: "手机访问开着：同一网络里配对过的设备直接连", relay: "手机访问开着：只经中转", proxy: "手机访问开着：只走你给的公开地址",
};
const relayDown = ({ mode, relay }: RemoteStatus): boolean => mode !== "off" && relay !== undefined && relay.state !== "online";
/** 设置手机访问算不算没成。人要的就是中转（换中转，或只走中转）时，服务端等过它，没连上就是没成；开着别的路时，中转在后台接着连，连不上才算 */
export const remoteFailed = (name: string, status: RemoteStatus): boolean => relayDown(status) && (name === "remote relay" || status.mode === "relay" || status.relay!.state === "failed");

function remote(status: RemoteStatus): string {
	if (!status.configurable) return [ts("这个部署本来就能从外面访问"), ...status.routes.map((r) => `  ${clean(r.url)}`)].join("\n");
	const lines = [ts(MODES[status.mode] ?? status.mode)];
	if (status.error) lines.push(red(ts(`手机访问没有开起来：${status.error}`)));
	const direct = status.routes.filter((r) => r.kind !== "relay");
	for (const r of direct) lines.push(`  ${clean(r.url)}`);
	if (status.mode === "proxy" && status.port !== undefined) lines.push(dim(ts(`  反向代理转到本机的 ${status.port} 端口`)));
	if (status.listening && !direct.length) lines.push(yellow(ts("这台电脑现在没有连上任何网络。")));
	const { relay } = status;
	if (relay && status.mode === "off") lines.push(dim(ts(`记着中转 ${host(relay.url)}，打开手机访问后才会连`)));
	else if (relay?.state === "online") lines.push(green(ts(`已连上中转 ${host(relay.url)}`)));
	else if (relay) {
		lines.push(yellow(ts(relay.state === "failed" ? `没有连上中转 ${host(relay.url)}：${relay.error ?? ""}` : `正在连中转 ${host(relay.url)}`)));
		if (relay.state !== "failed") lines.push(dim(ts("它会自己接着连；用 tna remote 看连上没有")));
		else lines.push(dim(ts("它会自己接着连；地址或口令写错了就重新运行 tna remote relay <地址> --key <口令>，不用了就运行 tna remote relay")));
	}
	const step = status.mode === "off" ? "tna remote set network" : status.routes.length && !relayDown(status) ? "tna device pair" : undefined;
	if (step) lines.push(`→ ${cyan(step)}`);
	return lines.join("\n");
}

// ── 运行状况 ──

interface Kind { kind: string; count: number; failed: number; p50: number | null; p95: number | null; max: number | null }
interface Step { kind: string; name: string; status: string; startedAt: number; detail?: string; task: { id: string; title: string } }
interface Observed {
	now: number; from: number; truncated: boolean; denied: number; slots: { used: number; total: number }; queue: { waiting: number; oldestSince: number | null };
	kinds: Kind[]; running: Step[]; failures: Step[]; api?: { since: number; routes: { route: string; count: number; failed: number; p50: number | null; p95: number | null }[] };
}
const span = (ms: number | null): string => (ms === null ? "—" : formatSpan(ms));
const RECENT = 10;

function observe(data: Observed): string {
	const { slots, queue, kinds, now } = data;
	const wrong = kinds.reduce((n, k) => n + k.failed, 0);
	const step = (s: Step, when: string) => [`  ${when}`, named(KIND_LABELS, s.kind), s.status === "running" ? "" : named(SPAN_STATUS_LABELS, s.status), s.task.title, `${ts(s.name)}${s.detail ? `${ts("：")}${ts(s.detail)}` : ""}`];
	const lines = [
		dim(ts(`从 ${formatTime(data.from)} 到现在`)),
		table([
			[ts("执行槽"), `${slots.used}/${slots.total}`],
			[ts("排队"), `${queue.waiting}${queue.waiting && queue.oldestSince !== null ? ts(`，最久等了 ${formatSpan(now - queue.oldestSince)}`) : ""}`],
			[ts("出错"), String(wrong)], [ts("被拦下"), String(data.denied)],
		]),
	];
	if (data.truncated) lines.push(yellow(ts("这段时间的步骤太多，只统计了最近的一部分。缩短时间范围可以看全。")));
	if (data.running.length) lines.push(heading("正在跑"), table(data.running.map((s) => step(s, formatSpan(now - s.startedAt)))));
	lines.push(heading("最近的问题"), data.failures.length ? table(data.failures.slice(0, RECENT).map((s) => step(s, formatTime(s.startedAt)))) : `  ${ts("这段时间一切正常。")}`);
	if (kinds.length) lines.push(heading("每类步骤要多久"), table([head("步骤", "次数", "出错", "一半在这之内", "95% 在这之内", "最慢"), ...kinds.map((k) => [named(KIND_LABELS, k.kind), String(k.count), k.failed ? String(k.failed) : "—", span(k.p50), span(k.p95), span(k.max)])]));
	if (data.api?.routes.length) {
		const { since, routes } = data.api;
		lines.push(heading("接口"), dim(ts(`从 ${formatTime(since)} 服务启动算起`)), table([head("次数", "出错", "一半在这之内", "95% 在这之内", "接口"), ...routes.slice(0, RECENT).map((r) => [String(r.count), r.failed ? String(r.failed) : "—", span(r.p50), span(r.p95), r.route])]));
	}
	return lines.join("\n");
}

function integrity(r: { checked: number; total: number; events: number; broken: { brokenAt: number; task: { id: string; title: string } }[] }): string {
	return [
		r.broken.length ? red(ts(`${r.broken.length} 个任务的日志对不上`)) : green(ts(`${r.checked} 个任务、${r.events} 条事件都对得上`)),
		...(r.checked < r.total ? [dim(ts(`只查了最近 ${r.checked} 个，一共 ${r.total} 个`))] : []),
		...r.broken.map((b) => `  ${clean(b.task.title)}  ${dim(b.task.id)}  ${ts(`从第 ${b.brokenAt} 条起`)}`),
	].join("\n");
}

// ── 账单 ──

function billing({ bill, alerts }: { bill: Bill & { budget?: { limit: number; used: number } }; alerts: { ratio: number; at: number }[] }): string {
	const money = (n: number): string => (bill.currency === "USD" ? `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}` : `${n.toFixed(2)} ${clean(bill.currency)}`);
	const row = (name: string, x: { count: number; price: number; amount: number }) => [`  ${ts(name)}`, `${money(x.price)} × ${x.count}`, money(x.amount)];
	const lines = [
		`${bold(bill.month)}  ${ts("应付")} ${bold(money(bill.total))}`,
		dim(`${ts("只出账单，不接支付渠道，也不会扣款。")}${bill.open ? ` ${ts("这个月还没过完，数字还会变。")}` : ""}`),
		...(bill.seats.price === 0 && bill.points.price === 0 ? [dim(ts("还没有配置价格"))] : []),
		table([row("审阅席位", bill.seats), row("已验收需求点", bill.points), [`  ${ts("观察期冲减")}`, String(bill.credits.count), money(-Math.abs(bill.credits.amount))]]),
	];
	if (bill.budget) lines.push(ts(`已用 ${Math.round(bill.budget.used * 100)}%，预算 ${money(bill.budget.limit)}`));
	for (const a of alerts) lines.push(dim(ts(`预算在 ${formatTime(a.at)} 用到 ${Math.round(a.ratio * 100)}%`)));
	if (bill.seats.people.length) lines.push(heading("席位"), table([head("人", "审阅动作", "最近一次"), ...bill.seats.people.map((s) => [s.actor, String(s.actions), formatTime(s.lastAt)])]));
	for (const [title, when, rows] of [["需求点", "验收于", bill.points.lines], ["冲减", "发现于", bill.credits.lines]] as const) {
		if (rows.length) lines.push(heading(title), table([head("项目", "规模", "点数", when, "需求"), ...rows.map((l) => [l.project, l.size, String(l.points), formatTime(l.at), l.title])]));
	}
	if (bill.rework.tasks) lines.push("", ts(`${bill.rework.tasks} 个任务的返工和失败花了 ${formatUsd(bill.rework.modelCostUsd)} 模型费用，不计入应付。`));
	return lines.join("\n");
}

// ── 令牌 ──

const SCOPES: Record<string, string> = { read: "查看", delegate: "委派与评论", review: "回答选择题、要求修改" };
const scopes = (t: AccessToken): string => t.scopes.map((s) => ts(SCOPES[s] ?? s)).join(ts("、"));

function tokens({ tokens: all }: { tokens: AccessToken[] }): string {
	if (!all.length) return `${ts("还没有访问令牌")}\n→ ${cyan("tna token create <name> --kind personal --scopes read,delegate --days 30")}`;
	const state = (t: AccessToken) => (t.revokedAt !== undefined ? ts("已吊销") : t.expiresAt <= Date.now() ? ts("已过期") : ts(`有效到 ${formatTime(t.expiresAt)}`));
	return table([head("编号", "名称", "归谁", "能做什么", "项目", "到什么时候"), ...all.map((t) => [t.id, t.name, t.owner, scopes(t), t.projects.join(",") || ts("他看得到的全部"), state(t)])]);
}

function created({ token, secret }: { token: AccessToken; secret: string }): string {
	return [
		`${bold(clean(token.name))}  ${dim(token.id)}`, `${scopes(token)} · ${ts(`有效到 ${formatTime(token.expiresAt)}`)}`, "", clean(secret), "",
		yellow(ts("令牌只显示这一次：现在就存进密码管理器，或对应工具的环境变量 TNA_ACCESS_TOKEN")),
	].join("\n");
}

// ── 度量 ──

function metrics({ items, groups }: { items: MetricItem[]; groups: { voah?: GroupRow[] } }): string {
	const rows = groups.voah ?? [];
	return [
		// 名字放最后一列：那里不截断
		table([head("当前", "目标", "样本", "指标"), ...items.map((m) => [formatMetric(m), m.target ? ts(m.target) : "—", formatSample(m), ts(m.label)])]),
		...(rows.length ? [heading("相对各自的基线"), table(rows.map((r) => [`  ${clean(r.project)}`, r.size ?? ts("全部"), formatMetric({ unit: "points_per_hour", value: r.value }), r.multiple === null ? (r.pending ? `${ts("未校准")}${ts("：")}${ts(r.pending)}` : ts(r.baseline?.value === undefined || r.baseline.value === null ? "未校准" : "暂无数据")) : `${r.multiple.toFixed(1)}×${r.outsideHours === undefined ? "" : `${ts("，")}${ts(`系统外时间合计 ${Math.round(r.outsideHours * 10) / 10} 小时`)}`}`]))] : []),
	].join("\n");
}

/** 命令名 → 怎么排。没列出的用通用版式 */
export const VIEWS: Record<string, (value: never) => string> = {
	metrics, remote, "remote set": remote, "remote relay": remote, observe, "observe integrity": integrity, billing, "token list": tokens, "token create": created,
};
