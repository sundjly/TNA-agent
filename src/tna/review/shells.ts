/**
 * 壳子里面真正运行的那条命令：运行器、容器、远端主机、注入密钥的包装。
 * 只用来认不可逆的动作。「说得清」的清单（accounted.ts）不看这里：包了一层的命令不因此变得说得清。
 */

/** away：里面那条命令在别的机器上跑，那边的 localhost 不是本机 */
export interface Layer { argv: string[]; away: boolean }

/** 第一个不是开关的下标；valued 是带值的开关 */
function skip(argv: string[], from: number, valued?: RegExp): number {
	let i = from;
	while (i < argv.length && argv[i]!.startsWith("-") && argv[i] !== "--") i += valued?.test(argv[i]!) && !argv[i]!.includes("=") ? 2 : 1;
	return argv[i] === "--" ? i + 1 : i;
}
const EXECS: Readonly<Record<string, RegExp>> = {
	bundle: /^exec$/, poetry: /^run$/, uv: /^run$/, pipenv: /^run$/, pdm: /^run$/, rye: /^run$/, hatch: /^run$/, pixi: /^run$/, pnpm: /^(exec|dlx)$/, yarn: /^(exec|dlx)$/, npm: /^(exec|x)$/, bun: /^x$/, conda: /^run$/, mise: /^(exec|x)$/,
	asdf: /^exec$/, rbenv: /^exec$/, pyenv: /^exec$/, direnv: /^exec$/, volta: /^run$/, dotenvx: /^run$/, doppler: /^run$/, op: /^run$/, infisical: /^run$/, chamber: /^exec$/, "aws-vault": /^exec$/, saml2aws: /^exec$/, railway: /^run$/, "docker-compose": /^(exec|run)$/,
	heroku: /^run(:detached)?$/, multipass: /^exec$/, lxc: /^exec$/, "sops": /^exec-env$/, teller: /^run$/, "with-contenv": /^/,
};
/** 命令前还隔着一个名字：环境、服务、容器 */
const NAMED = /^(asdf|direnv|chamber|aws-vault|saml2aws|multipass|lxc|sops|docker-compose)$/;
const VALUED = /^(-p|--package|--with|--python|--group|--extra|-n|--name|-e|--env|--env-file|-u|--user|-w|--workdir|-f|--file|-v|--volume|--network|--entrypoint|-a|--app|-s|--size|-c|--config|--project|--context|-r|--remote|-l|--container|--namespace|--index-url|--mount|-m|--memory|--platform|--profile|--account|-C|--project-name|--kubeconfig)$/;
const DIRECT = /^(npx|bunx|pnpx|dotenv|xvfb-run|caffeinate|unbuffer|cross-env|env-cmd|chronic|strace|gosu|su-exec|flock|chroot|taskset|setarch|proot|parallel)$/;

const program = (w: string): string => w.slice(w.lastIndexOf("/") + 1).toLowerCase();

function peel(argv: string[]): Layer | undefined {
	const prog = program(argv[0]!);
	const next = (at: number, away = false): Layer | undefined => (at > 0 && at < argv.length ? { argv: argv.slice(at), away } : undefined);
	const dashes = argv.indexOf("--");
	if (DIRECT.test(prog)) {
		const at = skip(argv, 1, prog === "cross-env" ? undefined : VALUED);
		return next(/^(gosu|su-exec|flock|chroot|taskset|setarch)$/.test(prog) ? at + 1 : at);
	}
	if (/^(kubectl|oc|k9s)$/.test(prog)) {
		if (!argv.includes("exec") && !argv.includes("run") && !argv.includes("rsh")) return undefined;
		if (dashes > 0) return next(dashes + 1, true);
		// 老写法：kubectl exec pod cmd
		const verb = argv.findIndex((a) => a === "exec" || a === "rsh");
		return verb > 0 ? next(skip(argv, verb + 1, VALUED) + 1, true) : undefined;
	}
	if (/^(docker|podman|nerdctl|docker-compose)$/.test(prog)) {
		const at = argv.findIndex((a, i) => i > 0 && (a === "exec" || a === "run") && !/^(-f|--file|-p)$/.test(argv[i - 1]!));
		return at > 0 ? next(skip(argv, at + 1, VALUED) + 1) : undefined;
	}
	const sub = EXECS[prog];
	if (sub) {
		const at = skip(argv, 1, VALUED);
		if (at < argv.length && sub.test(argv[at]!)) {
			const away = prog === "heroku";
			if (dashes > at) return next(dashes + 1, away);
			const inner = skip(argv, at + 1, VALUED);
			return next(NAMED.test(prog) ? inner + 1 : inner, away);
		}
		return undefined;
	}
	return undefined;
}

/** 从外到内每一层的程序和参数；第一层就是它自己。strip 剥掉 sudo、环境变量这些前缀 */
export function layers(argv: string[], strip: (argv: string[]) => number): Layer[] {
	const out: Layer[] = [];
	let layer: Layer | undefined = { argv, away: false };
	while (layer && layer.argv.length > 0 && out.length < 6) {
		const from: string[] = layer.argv.slice(strip(layer.argv));
		if (from.length === 0) break;
		out.push({ argv: from, away: layer.away });
		const inner: Layer | undefined = peel(from);
		layer = inner && { argv: inner.argv, away: inner.away || layer.away };
	}
	return out;
}

/** 整条命令写在一个参数里的：heroku run "rake x"、fly ssh console -C "…"、gcloud compute ssh --command="…" */
export function quoted(argv: string[]): { command: string; away: boolean }[] {
	const prog = program(argv[0]!);
	const out: { command: string; away: boolean }[] = [];
	const remote = /^(fly|flyctl|gcloud|aws|az|vagrant|tsh|lxc|railway|heroku|eb|scalingo)$/.test(prog);
	const shell = remote || /^(nix|nix-shell|su|runuser|parallel|flock|script|expect|concurrently|npx|bunx|watch|entr|hyperfine|poetry|uv|doppler|infisical|sops|with-env|dotenv|wsl|cmd|pwsh|powershell)$/.test(prog);
	if (!shell) return out;
	for (const [i, a] of argv.entries()) {
		if (i === 0) continue;
		const text = /^--?(command|cmd|run|exec|script|scripts|parameters)=([\s\S]+)$/.exec(a)?.[2] ?? a;
		if (/\S\s+\S/.test(text)) out.push({ command: text.replace(/^commands=\[?["']?|["']?\]?$/g, ""), away: remote && prog !== "vagrant" });
	}
	return out.slice(0, 20);
}
