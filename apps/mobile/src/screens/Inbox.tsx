import { useIsFocused } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { AppState, RefreshControl, SectionList, View } from "react-native";
import { categoryLabel, formatDuration, formatTime, needsComputer } from "../../../../web/tna/model.js";
import { tr, ts } from "../../../../web/tna/i18n.js";
import type { Snapshot } from "../core/connection.ts";
import type { InboxItem } from "../core/types.ts";
import { openItem, useGo } from "../nav";
import { store, useApp } from "../store";
import { Button, Dot, Icon, Risk, Row, T } from "../ui/kit";
import { useTheme } from "../ui/theme";

/** 每分钟重画一次，「已等多久」才不会停住 */
export function useMinute(): void {
	const [, tick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => tick((n) => n + 1), 60_000);
		return () => clearInterval(timer);
	}, []);
}

/** 这一屏在眼前时告诉服务端：人看到这些提问了。后台刷新和角标不算 */
export function useViewing(): void {
	const focused = useIsFocused();
	const { servers } = useApp();
	const asked = servers.flatMap((s) => (s.inbox?.items ?? []).flatMap((i) => (i.decision ? [`${i.id}:${i.decision.clearedBy ?? ""}:${s.status}`] : []))).join();
	useEffect(() => {
		if (!focused || !asked) return;
		const tell = () => { if (AppState.currentState === "active") for (const c of store.connections()) void c.viewing(); };
		tell();
		const sub = AppState.addEventListener("change", tell);
		return () => sub.remove();
	}, [focused, asked]);
}

export function ItemRow({ snapshot, item, last }: { snapshot: Snapshot; item: InboxItem; last: boolean }) {
	const theme = useTheme();
	const titleFirst = item.category === "review" || item.id.startsWith("contract:");
	const [lead, sub] = titleFirst ? [item.title, ts(item.ask)] : [ts(item.ask), item.title];
	const project = snapshot.projects.find((p) => p.id === item.project)?.name ?? item.project;
	return (
		<Row last={last} label={[categoryLabel(item.category), lead, sub].join(", ")} onPress={() => openItem(snapshot.server.id, item)}>
			<View style={{ flex: 1, gap: 3 }}>
				<View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
					{item.category !== "notice" && <Dot color={theme.needs} />}
					<T size="meta" tone={item.category === "notice" ? "muted" : "needs"} weight="strong">{categoryLabel(item.category)}</T>
					{item.risk && <Risk level={item.risk} />}
				</View>
				<T weight="strong" numberOfLines={3}>{lead}</T>
				<T size="aux" tone="muted" numberOfLines={2}>{sub}</T>
				<T size="meta" tone="muted">{[project, tr`已等 ${formatDuration(Date.now() - item.since)}`, (item.points ?? 0) > 0 && tr`关系到 ${item.points} 个需求点`, item.blocking > 0 && tr`阻塞 ${item.blocking} 个任务`, item.category === "review" && item.risk && needsComputer(item.risk) && tr`要到电脑上接受`].filter(Boolean).join(" · ")}</T>
			</View>
			<Icon name="next" size={14} color={theme.muted} />
		</Row>
	);
}

/** 连不上时说清楚看到的是什么时候的内容 */
export function StatusLine({ snapshot }: { snapshot: Snapshot }) {
	const go = useGo();
	const { status, at, inbox, server } = snapshot;
	if (status === "live") return inbox?.quietUntil ? <T size="meta" tone="muted">{tr`免打扰到 ${formatTime(inbox.quietUntil)}`}</T> : null;
	if (status === "connecting") return <T size="meta" tone="muted">{tr`正在连接…`}</T>;
	if (status === "removed") return <View><T size="aux" tone="bad">{tr`${server.name} 不认这台手机了：可能在电脑上移除了它，或者太久没用。重新配对就好。`}</T><Button kind="link" title={tr`重新配对`} onPress={() => go.navigate("Pair")} style={{ alignSelf: "flex-start" }} /></View>;
	return <T size="meta" tone="bad">{at ? tr`连不上，下面是 ${formatTime(at)} 的内容。会自动重试。` : tr`连不上。请确认电脑开着。人在外面时，要先在电脑上打开「在外面也要用」。`}</T>;
}

export function InboxScreen() {
	useMinute();
	useViewing();
	const theme = useTheme();
	const { servers } = useApp();
	const [pulling, setPulling] = useState(false);
	const several = servers.length > 1;
	const sections = servers.flatMap((snapshot) => [
		{ key: snapshot.server.id, title: several ? snapshot.server.name : "", snapshot, data: snapshot.inbox?.items ?? [], first: true },
		...(snapshot.inbox?.digest.length ? [{ key: `${snapshot.server.id}:digest`, title: tr`有 ${snapshot.inbox.digest.length} 件在等你`, snapshot, data: snapshot.inbox.digest, first: false }] : []),
	]);
	const refresh = async () => {
		setPulling(true);
		await Promise.all(store.connections().map((c) => c.refresh()));
		setPulling(false);
	};
	return (
		<SectionList
			testID="inbox" sections={sections} keyExtractor={(item) => item.id} stickySectionHeadersEnabled={false}
			style={{ backgroundColor: theme.bg }} contentContainerStyle={{ paddingBottom: 24, flexGrow: 1 }} contentInsetAdjustmentBehavior="automatic"
			refreshControl={<RefreshControl refreshing={pulling} onRefresh={() => void refresh()} tintColor={theme.muted} />}
			renderSectionHeader={({ section }) => (
				<View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 6, gap: 2 }}>
					{section.title ? <T size="aux" weight="strong" tone="muted">{section.title}</T> : null}
					{section.first ? <StatusLine snapshot={section.snapshot} /> : null}
				</View>
			)}
			renderItem={({ item, index, section }) => <View style={{ backgroundColor: theme.surface }}><ItemRow snapshot={section.snapshot} item={item} last={index === section.data.length - 1} /></View>}
			renderSectionFooter={({ section }) => (section.first && section.data.length === 0 && section.snapshot.inbox ? <View style={{ padding: 32, alignItems: "center" }}><T tone="muted" style={{ textAlign: "center" }}>{tr`没有要你处理的事。`}</T></View> : null)}
		/>
	);
}
