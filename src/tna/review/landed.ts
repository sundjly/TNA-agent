/** 从外面拿来、落了地的文件，和后面会去跑它、加载它的命令。两条分开看都平常，连起来就是「下载再跑」 */
import { base, headIndex, parseShell } from "./commands.ts";
import { layers } from "./shells.ts";

const ANYWHERE = "*";
const tidy = (path: string): string => path.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
const lastPart = (url: string): string => url.replace(/[?#].*$/, "").replace(/\/+$/, "").split("/").at(-1)!;
/** 只看、只搬，不会把文件跑起来 */
const READERS = /^(cat|head|tail|less|more|wc|grep|rg|ls|stat|file|diff|jq|echo|printf|rm|mkdir|touch|du|sha\d+sum|md5sum|shasum|git|chmod|cp|mv|curl|wget)$/;

/** 这条命令把外面的东西放到了哪里；说不准是哪个文件的记成 * */
export function lands(command: string): string[] {
	const { segments } = parseShell(command);
	const found: string[] = [];
	let fetched = false;
	for (const { argv, outs, piped } of segments) {
		const words = argv.slice(headIndex(argv));
		const prog = base(words[0] ?? "");
		const args = words.slice(1);
		const pos = args.filter((a) => !a.startsWith("-"));
		const fetches = /^(curl|wget)$/.test(prog);
		const named = args.flatMap((a, i) => (/^(-[a-zA-Z]*[oOdD]|--(output|output-document|dir|dest))$/.test(args[i - 1] ?? "") ? [a] : /^--(output|output-document|dir|dest)=/.test(a) ? [a.slice(a.indexOf("=") + 1)] : []));
		if (fetches || fetched) found.push(...outs);
		if (fetches) found.push(...named, ...(args.some((a) => /^-[a-zA-Z]*O$|^--remote-name/.test(a)) || prog === "wget" ? pos.filter((a) => a.includes("/")).map(lastPart) : []));
		else if (prog === "git" && args.includes("clone")) { const after = pos.slice(pos.indexOf("clone") + 1).filter((a) => !/^\d+$/.test(a)); found.push(after.length > 1 ? after.at(-1)! : lastPart(after[0] ?? "").replace(/\.git$/, "") || ANYWHERE); }
		else if (prog === "gh" && /^(download|clone)$/.test(pos[1] ?? "") || /^pip3?$/.test(prog) && pos[0] === "download") found.push(...(named.length > 0 ? named : [ANYWHERE]));
		else if (fetched && /^(tar|unzip|bsdtar|cpio)$/.test(prog)) found.push(ANYWHERE);
		fetched = piped && (fetches || fetched);
	}
	return [...new Set(found.map(tidy).filter((p) => p && p !== "-" && p !== "dev/null" && p !== "/dev/null"))];
}

/** 这条命令会不会跑到、加载到那几个路径 */
export function loads(command: string, paths: readonly string[]): boolean {
	if (paths.length === 0) return false;
	return parseShell(command).segments.some(({ argv }) => layers(argv, headIndex).some(({ argv: words }) => {
		const prog = base(words[0]!);
		if (READERS.test(prog)) return false;
		if (paths.includes(ANYWHERE)) return !/^(cd|pwd|true|false|export)$/.test(prog);
		const args = words.slice(1);
		const dir = tidy(args[args.findIndex((a) => /^(-C|--prefix|--dir|--cwd|--directory)$/.test(a)) + 1] ?? "");
		const inDir = (file: string): string => (/^(-C|--prefix|--dir|--cwd|--directory)$/.test(args.find((a) => /^(-C|--prefix|--dir|--cwd|--directory)$/.test(a)) ?? "") && dir ? `${dir}/${file}` : file);
		const uses = [...words.map((w) => tidy(w.replace(/^-{1,2}[\w-]+=/, ""))), ...(prog === "make" ? ["Makefile", "makefile", "GNUmakefile"].map(inDir) : []), ...(/^(npm|pnpm|yarn|bun)$/.test(prog) ? [inDir("package.json")] : []), `node_modules/.bin/${prog}`];
		return uses.some((u) => paths.some((p) => u === p || u.startsWith(`${p}/`)));
	}));
}
