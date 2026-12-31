/**
 * 「对全网开放」的判断：改动内容（content.ts）和命令参数（commands.ts）用同一套。
 */

import { structural } from "./blocks.ts";

// ── 端口 ──

const SENSITIVE_PORTS = [20, 21, 22, 23, 135, 139, 445, 1433, 1521, 2375, 2376, 2379, 2380, 3306, 3389, 5432, 5601, 5672, 5900, 5984, 6379, 6443, 7001, 8086, 9042, 9092, 9200, 9300, 10250, 11211, 15672, 27017, 27018];
export const WORLD = /0\.0\.0\.0\/0|::\/0|\banyIpv[46]\(|\ballowFromAnyIpv4\(|\bsource[-_]address[-_]prefix\w*\s*=\s*\[?\s*["']?(\*|Internet|0\.0\.0\.0(?!\/[1-9]))|\bsourceAddressPrefix["']?\s*:\s*["']?(\*|Internet)|type["']?\s*:\s*["']?LoadBalancer/i;

/** 入方向对全网开放了敏感端口或全部端口。出方向开放是常态，不算 */
export function openPorts(lines: string[]): boolean {
	let egress = false;
	const near = 12;
	const plain = lines.map(structural);
	for (const [i, line] of plain.entries()) {
		if (/\begress\b|_egress_rule\b|SecurityGroupEgress|\bEGRESS\b|addEgressRule/i.test(line)) egress = true;
		else if (/\bingress\b|SecurityGroupIngress|addIngressRule|^\s*(resource|allow)\b/i.test(line)) egress = false;
		if (egress || !WORLD.test(line)) continue;
		let from = i;
		while (from > 0 && i - from < near && !/\begress\b/i.test(plain[from - 1]!)) from--;
		const area = plain.slice(from, i + near).join("\n").split(/\begress\b/i)[0]!;
		const nums = (re: RegExp) => [...area.matchAll(re)].flatMap((m) => [...m[1]!.matchAll(/(\d{1,5})(?:\s*[-/]\s*(\d{1,5}))?/g)].map((n) => [Number(n[1]), Number(n[2] ?? n[1])] as const));
		const ranges = [...nums(/(?<![a-z])(?:[\w.-]*[_.-])?(?:target|multi|dest|destination)?ports?(?:[-_]ranges?\w*|Ranges?)?["']?\s*[:=]\s*(\[[^\]]{0,200}\]|["']?\d[\d/-]*)/gi), ...nums(/Port\.(?:tcp|udp|tcpRange)\(([\d,\s]+)\)/g), ...nums(/\btcp:(\d[\d-]*)/g)];
		const low = nums(/\bfrom_?port["']?\s*[:=]\s*["']?(\d+)/gi)[0]?.[0];
		const high = nums(/\bto_?port["']?\s*[:=]\s*["']?(\d+)/gi)[0]?.[0];
		if (low !== undefined && high !== undefined) ranges.push([low, high]);
		if (ranges.some(([a, b]) => SENSITIVE_PORTS.some((p) => a <= p && p <= b))) return true;
		if (/type["']?\s*:\s*["']?LoadBalancer/.test(line)) continue;
		if (/\bprotocol["']?\s*[:=]\s*["']?(-1|all)\b|\bIpProtocol["']?\s*:\s*["']?-1|allTraffic\(|allTcp\(/i.test(area) || low === 0 && high === 0) return true;
	}
	return false;
}

const PUBLIC_WORD = /^(--)?(acl=|acl-|canned-acl=)?(public-read(-write)?|public)$|^allUsers$|^allAuthenticatedUsers$|^--?(acl-public|public-access|make-public)$/i;
const PUBLIC_JSON = /["']?Principal["']?\s*[:=]\s*(\{\s*["']?\w+["']?\s*[:=]\s*)?\[?\s*["']\*["']|["']?Action["']?\s*[:=]\s*\[?\s*["']\*(:\*)?["']|\bAdministratorAccess\b/;
const LOOKS = /^(list|describe|get|show|ls|cat|info|stat)|^(Describe|List|Get|Query)[A-Z]/;

/** 命令参数里有没有对所有人开放：位置参数、key=value、JSON 都看。返回一句说明 */
export function exposes(args: readonly string[]): string | undefined {
	const words = args.filter((a) => !a.startsWith("-")).slice(0, 4);
	if (words.some((w) => LOOKS.test(w))) return undefined;
	if (args.some((a) => PUBLIC_WORD.test(a)) && args.some((a) => /acl|polic|access|permission|anonymous|visib|public-read|allUsers/i.test(a))) return "对所有人公开";
	// --Port 3306 这种写法并成一行，JSON 和 key=value 按逗号括号拆成行，再按配置文件的办法看
	const text = args.map((a, i) => (a.startsWith("--") && !a.includes("=") && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--") ? `${a.slice(2)}=` : a.replace(/^--/, "") + "\n")).join("").slice(0, 20_000);
	if (PUBLIC_JSON.test(text)) return "授予所有人或通配权限";
	return WORLD.test(text) && openPorts(text.replace(/(protocol|ports|address):/g, "\n$1=").replace(/[{},]/g, "\n").split("\n")) ? "敏感端口对全网开放" : undefined;
}
