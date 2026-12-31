/** 上下文清单：这次运行带了什么、为什么带、影响了哪一步，逐条可纠正。 */
import { h } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { EXCLUSION_LABELS, formatTime, layerLabel, SOURCE_LABELS } from "../model.js";
import { button, empty, field, input, lazyBlock, refLink, section, select, pickWas, tag, wasChoice, wasOf } from "../ui.js";

const done = new Map();
/** 刚做完的那一下，还能反悔或补一句：清单编号 → { memoryId, kind, ask } */
const last = new Map();
/** 与服务端门控认的标签一致 */
const SKILL = "技能";
const mem = (id) => encodeURIComponent(id);

/** 用没用到：展开过是记下来的事实，「用到了」是 agent 自己说的，其余只能说没看到迹象 */
function evidence(i, citedBy) {
	if (i.form === "native") return tr`agent 自己从仓库读`;
	const said = i.usage?.cited ? tr`agent 说用到了${i.usage.influencedSteps.length ? tr`，影响：${i.usage.influencedSteps.join(tr`、`)}` : ""}`
		: citedBy.length ? tr`子任务的 agent 说用到了：${citedBy.join(tr`、`)}` : "";
	if (i.opened) return said ? tr`展开读过；${said}` : tr`展开读过`;
	return said || (i.form === "index" ? tr`只列了标题，没展开` : tr`装了全文，没看到用过的迹象`);
}

function afterChange(ctx, rerun, message) {
	done.set(ctx.route.id, rerun ? "rerun" : "next");
	ctx.say(rerun ? tr`已纠正，任务正带着修正后的上下文重跑。` : message);
}

/** 提示条：撤销、补一句「原来就是错的」、剔除之后「以后也别用」 */
function followUp(ctx, manifest, memories) {
	const did = last.get(manifest.id);
	if (!did) return undefined;
	const key = `follow:${manifest.id}`;
	const act = (name, fn, next) => ({ key: `${key}:${name}`, busyKey: key, on: () => ctx.act(key, async () => {
		const out = await fn();
		if (next) last.set(manifest.id, next(out));
		else last.delete(manifest.id);
		await ctx.reload();
	}) });
	const text = (memories.find((m) => m.id === did.memoryId)?.content ?? did.memoryId).slice(0, 40);
	const put = (name, label, fn, next) => {
		const { on, ...rest } = act(name, fn, next);
		return button(ctx, label, on, rest);
	};
	const path = `/memories/${mem(did.memoryId)}`;
	const undo = async () => {
		if (did.ask) await ctx.api.write(`/memories/asks/${mem(did.ask)}`, { accept: false });
		else await ctx.api.write(`${path}/restore`);
		ctx.say(tr`已撤销，这条照常使用。`);
	};
	const stale = async () => {
		const out = await ctx.api.write(`${path}/stale`, { manifestId: manifest.id });
		ctx.say(out.ask ? ASKED(out) : tr`已标为过期。`);
		return out;
	};
	const wrong = async () => {
		const out = await ctx.api.write(`${path}/recall`);
		ctx.say(out.recall ? tr`已开始追查用过它的任务，见收件箱。` : tr`没有别的任务用过它。`);
	};
	return h("div", { className: "notice", role: "status" },
		did.kind === "remove" ? tr`已从这个任务剔除「${text}」。` : did.ask ? did.org ? tr`「${text}」是组织规则，已告诉管理员。他确认之前，你的任务也照旧用它。` : tr`「${text}」在你的任务里不再使用，等负责人答复后对所有人生效。` : tr`「${text}」已标为过期，之后的任务不再使用。`,
		h("div", { className: "row" },
			did.kind === "remove" ? put("stale", tr`以后也别用`, stale, (out) => ({ memoryId: did.memoryId, kind: "stale", ask: out.ask, org: isOrg(out) }))
				: [put("undo", tr`撤销`, undo), !did.ask && put("wrong", tr`它原来就是错的`, wrong)]));
}
const isOrg = ({ memory }) => memory?.layer === "org";
/** 组织规则没有「先在自己的任务里生效」 */
const ASKED = (out) => (isOrg(out) ? tr`已告诉管理员。组织规则在他确认之前照旧，你的任务也一样。` : tr`在你的任务里已经生效，等负责人答复后对所有人生效。`);

/** 有更新说法、还没人定：写明现在按哪条做，能定的人一次点击 */
function pendingRow(ctx, manifest, i, memories, run) {
	const by = i.pendingSupersededBy;
	const lead = manifest.items.find((x) => x.memoryId === by.memoryId);
	const choose = (keep, label) => by.keep?.includes(keep) && button(ctx, label, () => run(async () => {
		const out = await ctx.api.write(`/memories/supersessions/${mem(by.supersession)}/resolve`, { keep });
		afterChange(ctx, out.rerun, tr`已定下，下次运行生效。`);
	}), { busyKey: `item:${manifest.id}:${i.memoryId}`, key: `pending:${i.memoryId}:${keep}` });
	const own = !by.supersession && memories.some((m) => m.id === by.memoryId && m.status === "proposed" && m.proposedBy === ctx.me.actor);
	return h("div", { className: "panel" },
		h("p", null, tr`没定之前，冲突的那一点按 ${by.cite} 做，其余照旧：${lead?.content.slice(0, 80) ?? ""}`),
		h("div", { className: "row" },
			by.newer ? [choose("new", tr`就用新的`), choose("old", tr`换回旧的`)] : [choose("old", tr`就用 ${by.cite}`), choose("new", tr`改用这条`)],
			choose("both", tr`两条都对`),
			own && button(ctx, tr`换回旧的`, () => run(async () => {
				const out = await ctx.api.write(`/memories/${mem(by.memoryId)}/reject`);
				afterChange(ctx, out.rerun, tr`已换回，下次运行生效。`);
			}), { busyKey: `item:${manifest.id}:${i.memoryId}`, key: `pending:${i.memoryId}:own` }),
			!by.keep?.length && !own && h("span", { className: "hint" }, tr`由能管理这类记忆的人来选。`)));
}

function item(ctx, manifest, i, memory, memories, { removed, taskType, citedBy, asked }) {
	const key = `item:${manifest.id}:${i.memoryId}`;
	const busyKey = key;
	const gone = removed.includes(i.memoryId);
	const isStale = memory?.status === "stale";
	const outdated = i.supersededBy ?? memory?.supersededBy;
	const panel = ctx.draft(`${key}:panel`, "");
	const toggle = (name) => {
		ctx.setDraft(`${key}:panel`, panel === name ? "" : name);
		ctx.render();
	};
	const run = (fn) => ctx.act(busyKey, async () => {
		await fn();
		ctx.setDraft(`${key}:panel`, "");
		await ctx.reload();
	});
	// 置顶按任务类型生效：为别的类型置顶的，这里不算
	const pinned = memory ? memory.pinnedFor.includes(taskType) || (i.layer !== "org" && asked.some((a) => a.memoryId === i.memoryId && a.kind === "pin" && a.taskType === taskType)) : i.pinned;
	// 技能的状态和正文只在技能页动；负责人在这里改它，会存成待发布的新版本
	const skill = memory?.tags.includes(SKILL);
	// 自己说过它过期、负责人还没答复的，换成收回
	const said = asked.find((a) => a.memoryId === i.memoryId && a.kind === "stale");
	const url = `/manifests/${mem(manifest.id)}`;
	const stale = (replacementId) => run(async () => {
		const out = await ctx.api.write(`/memories/${mem(i.memoryId)}/stale`, { manifestId: manifest.id, ...(replacementId ? { replacementId } : {}) });
		last.set(manifest.id, { memoryId: i.memoryId, kind: "stale", ask: out.ask, org: isOrg(out) });
		afterChange(ctx, out.rerun, out.ask ? ASKED(out) : tr`已标为过期。`);
	});
	return h("li", { className: gone ? "memory-item removed" : "memory-item" },
		h("div", { className: "memory-head" },
			h("span", { className: "cite" }, i.cite),
			tag(layerLabel(i.layer)),
			pinned && tag(tr`置顶`),
			i.pinned && i.form === "index" && tag(tr`置顶了，全文没放下`, "strong"),
			i.pendingSupersededBy && tag(i.pendingSupersededBy.newer ? tr`有更新说法` : tr`有不同说法`, "strong"),
			i.unconfirmed && tag(tr`待确认`, "strong"),
			said && tag(tr`你说它过期了，等答复`, "strong"),
			gone && tag(tr`已剔除`, "strong"),
			isStale && tag(tr`已过期`, "strong"),
			outdated && tag(tr`有新版本`, "strong"),
			i.addedMidRun && tag(tr`运行中追加`),
			i.form === "index" && tag(tr`目录`),
			i.outdated && tag(tr`来源已改`, "strong"),
			h("span", { className: i.opened || i.usage?.cited || citedBy.length ? "used" : "hint" }, evidence(i, citedBy))),
		h("p", { className: "memory-content" }, i.content),
		i.form === "summary_with_pointer" && h("p", { className: "hint" }, tr`这里装的是摘要。`),
		i.form === "index" && h("p", { className: "hint" }, tr`上下文里只有这一行，全文要 agent 自己展开。`),
		i.outdated && h("p", { className: "hint" }, tr`导入它的文件里已经找不到这句话，请确认它是否还作数。`),
		i.pendingSupersededBy && pendingRow(ctx, manifest, i, memories, run),
		h("dl", { className: "facts" },
			h("dt", null, tr`来源`), h("dd", null, `${SOURCE_LABELS[i.source.kind] ?? i.source.kind} · `, refLink(ctx, i.source.ref), i.source.author && ` · ${i.source.author}`, i.source.quote && h("blockquote", null, i.source.quote)),
			h("dt", null, tr`为什么带上`), h("dd", null, ts(i.reason)),
			h("dt", null, tr`确认时间`), h("dd", null, i.confirmedAt ? formatTime(i.confirmedAt) : tr`未经人确认`)),
		!gone && h("div", { className: "row" },
			(i.layer !== "org" || ctx.me.admin) && button(ctx, tr`剔除`, () => run(async () => {
				const { rerun } = await ctx.api.write(`${url}/remove`, { memoryId: i.memoryId });
				last.set(manifest.id, { memoryId: i.memoryId, kind: "remove" });
				afterChange(ctx, rerun, tr`已剔除，本任务不再使用这一条。`);
			}), { busyKey, key: `${key}:remove` }),
			button(ctx, pinned ? tr`取消置顶` : tr`置顶`, () => run(async () => {
				const out = await ctx.api.write(`${url}/pin`, { memoryId: i.memoryId, on: !pinned });
				ctx.say(out.ask ? ASKED(out) : pinned ? tr`已取消置顶` : tr`已置顶，同类任务都会带上。`);
			}), { busyKey, key: `${key}:pin` }),
			// 清单里的长记忆只是摘要，拿它当底稿保存会把全文盖掉
			memory && (!skill || memory.canDecide) && button(ctx, tr`纠正`, () => toggle("correct"), { ariaExpanded: String(panel === "correct"), key: `${key}:correct` }),
			said ? button(ctx, tr`收回`, () => run(async () => {
				await ctx.api.write(`/memories/asks/${mem(said.id)}`, { accept: false });
				last.delete(manifest.id);
				ctx.say(tr`已收回，你的任务恢复原样。`);
			}), { busyKey, key: `${key}:back` }) : !skill && button(ctx, tr`标过期`, () => stale(), { busyKey, key: `${key}:stale` }),
			!skill && button(ctx, tr`换成另一条`, () => toggle("stale"), { kind: "quiet", ariaExpanded: String(panel === "stale"), key: `${key}:replace` })),
		!gone && !memory && h("p", { className: "hint" }, tr`读不到这一条的全文，不能在这里纠正。`),
		memory && panel === "correct" && h("div", { className: "panel" },
			field(tr`正确的内容`, input(ctx, `${key}:content`, { tagName: "textarea", rows: 3, maxLength: 8192, initial: memory.content })),
			wasChoice(ctx, key),
			button(ctx, tr`保存纠正`, () => {
				const content = ctx.draft(`${key}:content`, memory.content).trim();
				if (!content || content === memory.content) return ctx.say(tr`内容没有变化`, "bad");
				if (!wasOf(ctx, key)) return ctx.say(pickWas(), "bad");
				return run(async () => {
					const out = await ctx.api.write(`/memories/${mem(i.memoryId)}/correct`, { content, manifestId: manifest.id, was: wasOf(ctx, key) });
					ctx.clearDraft(`${key}:content`);
					afterChange(ctx, out.rerun, isOrg(out) && out.memory.status === "proposed" ? ASKED(out) : skill ? tr`已存成技能的新版本，在技能页检查后再发布。` : out.memory.status === "proposed" ? tr`在你的任务里已经生效，等负责人确认后对所有人生效。` : tr`已纠正，下次运行生效。`);
				});
			}, { kind: "primary", busyKey })),
		panel === "stale" && h("div", { className: "panel" },
			field(tr`换成哪一条`, select(ctx, `${key}:replacement`, [["", tr`请选一条`], ...memories.filter((m) => m.id !== i.memoryId && m.status === "active").map((m) => [m.id, m.content.slice(0, 60)])])),
			button(ctx, tr`标过期并换成它`, () => {
				const replacementId = ctx.draft(`${key}:replacement`, "");
				return replacementId ? stale(replacementId) : ctx.say(tr`先选换成哪一条`, "bad");
			}, { kind: "primary", busyKey })));
}

function whySection(ctx, manifest, memories) {
	const searchKey = `why:${manifest.id}`;
	const q = ctx.draft(searchKey, "").trim().toLowerCase();
	const inside = new Set(manifest.items.map((i) => i.memoryId));
	const words = q.split(/\s+/);
	const score = (m) => (m.id.toLowerCase() === q ? words.length + 1 : words.filter((w) => m.content.toLowerCase().includes(w)).length);
	const matches = q ? memories.filter((m) => !inside.has(m.id) && score(m) > 0).sort((a, b) => score(b) - score(a)).slice(0, 8) : [];
	const picked = ctx.draft(`${searchKey}:picked`, "");
	const res = picked && ctx.lazy(`${searchKey}:${picked}`, () => ctx.api.get(`/manifests/${mem(manifest.id)}/why/${mem(picked)}`));
	return section(tr`为什么没带上某一条`,
		input(ctx, searchKey, { placeholder: tr`搜记忆内容`, ariaLabel: tr`搜索没带上的记忆`, onInput: ctx.render }),
		q && matches.length === 0 && h("p", { className: "hint" }, tr`没有匹配的记忆。`),
		h("ul", { className: "plain" }, matches.map((m) => h("li", null,
			button(ctx, m.content, () => {
				ctx.setDraft(`${searchKey}:picked`, m.id);
				ctx.render();
			}, { kind: "link", key: `${searchKey}:${m.id}` }),
			picked === m.id && lazyBlock(res, (v) => h("p", { className: "answer" },
				v.included ? tr`这一条其实带上了：` : tr`没带上（${EXCLUSION_LABELS[v.cause] ?? v.cause ?? tr`原因`}）：`, ts(v.detail)))))));
}

export const contextView = {
	async load(ctx, route) {
		const [{ manifest, removed, citedBy }, { memories }] = await Promise.all([ctx.api.get(`/manifests/${mem(route.id)}`), ctx.api.get("/memories")]);
		const { mine: asked } = await ctx.api.get("/memories/asks");
		const { task } = await ctx.api.get(`/tasks/${mem(manifest.taskId)}?background=1`);
		return { manifest, removed, citedBy, memories, task, asked };
	},
	render(ctx, { manifest, removed, citedBy, memories, task, asked }) {
		const latest = task.manifests.at(-1);
		const byId = new Map(memories.map((m) => [m.id, m]));
		const counts = Object.entries(manifest.excludedCounts).filter(([, n]) => n > 0);
		const changed = done.get(manifest.id);
		const total = counts.reduce((sum, [, n]) => sum + n, 0);
		return h("div", { className: "context" },
			h("div", { className: "page-head" },
				ctx.route.task && button(ctx, tr`← 回任务`, () => ctx.go({ view: "task", id: ctx.route.task }), { kind: "link" }),
				h("h1", null, tr`上下文清单`),
				h("span", { className: "hint" }, tr`${task.title} · 带了 ${manifest.items.filter((i) => i.form !== "native").length} 条 · ${manifest.tokensUsed}/${manifest.tokenBudget} 令牌`)),
			latest && latest !== manifest.id && h("div", { className: "notice warn" }, tr`这是之前一次运行的清单。`,
				button(ctx, tr`看最新的`, () => ctx.go({ view: "context", id: latest, task: ctx.route.task }))),
			changed === "rerun" && h("div", { className: "notice", role: "status" }, tr`任务正在重跑，新一次运行会生成新的清单。`),
			followUp(ctx, manifest, memories),
			(manifest.conflicts ?? []).filter((pair) => !manifest.items.some((i) => i.pendingSupersededBy && pair.includes(i.memoryId))).map(([a, b]) => {
				const text = (id) => manifest.items.find((i) => i.memoryId === id)?.content.slice(0, 60) ?? id;
				return h("div", { className: "notice warn" }, tr`这次同时带上了两条可能矛盾的记忆：「${text(a)}」与「${text(b)}」。`, " ",
					button(ctx, tr`去选一条`, () => ctx.go({ view: "memory" }), { kind: "link", key: `conflict:${a}:${b}` }));
			}),
			manifest.items.length === 0 ? empty(tr`这次运行没有装载任何记忆。`)
				: h("ul", { className: "memory-list" }, manifest.items.map((i) => item(ctx, manifest, i, byId.get(i.memoryId), memories, { removed, taskType: task.taskType, citedBy: citedBy[i.memoryId] ?? [], asked }))),
			section(tr`没带上 ${total} 条`,
				h("p", null, counts.length ? counts.map(([c, n]) => tag(`${EXCLUSION_LABELS[c] ?? c} ${n}`)) : tr`没有被排除的记忆。`),
				manifest.excludedSample.length > 0 && h("ul", { className: "plain" }, manifest.excludedSample.map((e) => h("li", null,
					tag(EXCLUSION_LABELS[e.cause] ?? e.cause), " ", byId.get(e.memoryId)?.content ?? e.memoryId, h("span", { className: "hint" }, ` ${ts(e.detail)}`))))),
			whySection(ctx, manifest, memories));
	},
};
