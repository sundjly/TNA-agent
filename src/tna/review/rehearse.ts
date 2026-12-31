/**
 * 只是演练、看帮助的命令。逐个程序列它真的认得的开关：认不得的开关，有的程序会直接忽略、照样执行。
 */

import { waive } from "./waive.ts";

const DRY: Readonly<Record<string, RegExp>> = {};
const on = (programs: string, flags: RegExp): void => { for (const p of programs.split(" ")) (DRY as Record<string, RegExp>)[p] = flags; };
const DRY_RUN = /^--dry-run(=true)?$/;
on("git npm pnpm yarn bun poetry uv pdm jsr deno wrangler firebase s5cmd argocd eksctl release-please docker podman docker-compose gh artisan manage.py act wasm-pack velero composer mise copilot dvc", DRY_RUN);
on("kubectl oc helm helmfile kustomize flux", /^--dry-run(=(client|server|true))?$/);
on("cargo rsync rclone s3cmd restic borg", /^(--dry-run|-n)$/);
on("rsync", /^(--dry-run|-[avzrhPiclptgoDHxSWu]*n[avzrhPiclptgoDHxSWu]*)$/);
on("make gmake rake just", /^(--dry-run|-n|--just-print)$/);
on("semantic-release release-it nx np", /^(--dry-run|-d)$/);
on("goreleaser", /^(--snapshot|--skip-publish|--skip=(?:.*,)?publish(?:,.*)?)$/);
on("azcopy", /^--dry-run(=true)?$/);
on("aws", /^(--dryrun|--dry-run)$/);
on("aliyun", /^--dryrun$/);
on("ansible-playbook ansible", /^(--check|-C|--syntax-check|--list-hosts|--list-tasks|--list-tags)$/);
on("az", /^(--what-if|--dryrun)$/);
on("apt apt-get aptitude", /^(--simulate|--dry-run|--just-print|--no-act|-s)$/);
on("puppet", /^--noop$/);
on("artisan", /^(--pretend|--dry-run)$/);
on("alembic", /^--sql$/);

/** `-h` 确认是帮助的程序；rsync 的 -h 是人类可读，psql、mysql、redis-cli 的是主机 */
const SHORT_HELP = /^(git|kubectl|oc|helm|terraform|tofu|gh|npm|pnpm|cargo|docker|gcloud|az|wrangler|vercel|netlify|firebase|fly|flyctl|poetry|twine|alembic|ansible-playbook|pulumi|cdk)$/;
/** 第一个词是子命令、不是对象的程序：它们的 --help 只在子命令之后唯一的那个位置上算 */
const HAS_VERBS = /^(git|kubectl|oc|helm|helmfile|kustomize|flux|terraform|tofu|terragrunt|pulumi|cdk|gh|glab|npm|pnpm|yarn|bun|cargo|docker|podman|gcloud|az|aws|wrangler|vercel|netlify|firebase|fly|flyctl|heroku|poetry|uv|pdm|twine|gem|alembic|flyway|liquibase|serverless|sls|sam|eksctl|argocd|velero|restic|supabase|railway|doctl|eb|goreleaser|semantic-release|lerna|changeset|nx|hatch|flit|mvn|gradle|dotnet|composer|consul|vault|nomad|etcdctl|rclone|stripe|twilio|jsr|deno|artisan|manage\.py)$/;
/** 这些后面跟的是另一条命令：它们的 --help 是给那条命令的 */
const CARRIES = /^(sh|bash|zsh|dash|ash|ksh|ssh|xargs|env|sudo|python[\d.]*|node|ruby|perl|php|deno|eval|watch|parallel)$/;
/** 不带值的开关：后面那个词是独立的。别的短开关、认不出的长开关都可能把它吃成自己的值 */
const BARE = /^--(yes|force|verbose|quiet|silent|all|delete|prune|recursive|archive|compress|prod|production|no-(?:verify|cache|git-checks|input|interactive|progress|color|fail)|auto-approve|install|atomic|wait|global|follow-tags|allow-dirty|allow-unsafe|diff|debug|noinput)$/;
/** 各程序自己确定不带值的短开关 */
const SHORT: Readonly<Record<string, RegExp>> = {
	rsync: /^-[avzrhPiclptgoDHxSWun]+$/, git: /^(-[fuvqd]|--tags)$/, npm: /^-[sdq]$/, cargo: /^-[vq]+$/, make: /^-[kBs]$/, "ansible-playbook": /^-(v+|K|k|b)$/, ansible: /^-(v+|K|k|b)$/, helm: /^-i$/, "apt-get": /^-[yq]$/, apt: /^-[yq]$/, az: /^-y$/, restic: /^-[vq]$/, borg: /^-[vps]$/, puppet: /^-[tv]$/, alembic: /^-\d+$/, rclone: /^-[vPiq]+$/,
};
/** 取消演练的写法：在哪个位置都算 */
const UNDOES = /^--(no-(n|dry-?run|check|simulate|noop|pretend|what-if|sql|just-print|help|syntax-check|list-\w+|act)|dry-?run=(?!client$|server$|true$).*)$/;
const VAGUE = /^(false|none|no|off|0)$/i;
const standsFree = (prog: string, args: readonly string[], i: number): boolean => {
	const before = args[i - 1];
	return !args.slice(0, i).includes("--") && !VAGUE.test(args[i + 1] ?? "") && (before === undefined || !before.startsWith("-") || /^--[\w-]+=/.test(before) || BARE.test(before) || SHORT[prog]?.test(before) === true);
};
/** 包管理器自己的子命令；别的词都是脚本名，开关传给了脚本，它认不认不知道 */
const OWN = /^(publish|pack|install|add|remove|npm|version|unpublish|deprecate|dist-tag|audit|update|upgrade|link|ci|prune|dedupe)$/;

/** 展开后可能多出一个取消演练的开关：变量、命令替换、花括号，以及自己就能变成开关的通配 */
const SPREADS = /[$`]|\{(?!\s*"[^"]+"\s*:)[^{}]*(,|\.\.)[^{}]*\}|^~|^(-.*)?[*?[]/;
const PATTERN = /^--(include|exclude|filter|glob)$/;
const varies = (args: readonly string[]): boolean => args.some((a, i) => SPREADS.test(a) && !(/^[*?[]/.test(a) && !/[$`]/.test(a) && PATTERN.test(args[i - 1] ?? "")));

export const rehearses = (prog: string, all: readonly string[]): boolean => waive(() => dry(prog, all));

function dry(prog: string, all: readonly string[]): boolean {
	let args = all;
	if (/^(npm|pnpm|yarn|bun|pdm|poetry|uv|deno|just|rake|mise)$/.test(prog)) {
		const first = args.find((a) => !a.startsWith("-")) ?? "";
		if (/^(run|run-script|start|test|exec|x|task|dlx)$/.test(first) || /^(yarn|pnpm|bun)$/.test(prog) && first !== "" && !OWN.test(first)) {
			// npm run x --dry-run：开关被 npm 自己吞掉，脚本照跑；写在 -- 后面的才传给脚本
			const at = args.indexOf("--");
			if (at < 0 || !/^(npm|pnpm)$/.test(prog)) return false;
			args = args.slice(at + 1);
		}
	}
	// 后写的覆盖先写的
	if (varies(all) || args.some((a) => UNDOES.test(a))) return false;
	const flags = DRY[prog];
	if (flags && args.some((a, i) => flags.test(a) && standsFree(prog, args, i))) return true;
	if (CARRIES.test(prog)) return false;
	// 前面只有子命令，没有对象，也没有别的开关：rm -rf x --help 照样删
	if (args.at(-1) === "--help" && args.length === 1) return true;
	if (!/^(-h|--help)$/.test(args.at(-1) ?? "") || args.length < 2 || !args.slice(0, -1).every((a) => /^[a-z][a-z-]*$/.test(a))) return false;
	return SHORT_HELP.test(prog) && args.length <= (/^(gh|docker|gcloud|az|poetry)$/.test(prog) ? 3 : 2) || args.at(-1) === "--help" && (HAS_VERBS.test(prog) && args.length === 2 || /^(aws|kubectl|oc|docker|podman)$/.test(prog) && args.length === 3 || prog === "gcloud" && args.length <= 5);
}

/** 脚本自己认 --dry-run 是常见约定；--check、-h 之类各家意思不同，不算 */
export const scriptRehearses = (args: readonly string[]): boolean => waive(() => !varies(args) && !args.some((a) => UNDOES.test(a)) && args.some((a, i) => a === "--dry-run" && standsFree("", args, i)));

/** 没有专门规则的工具：只认写法全行业一致的这两个 */
export const unknownRehearses = (args: readonly string[]): boolean => waive(() => !varies(args) && !args.some((a) => UNDOES.test(a)) && (args.some((a, i) => /^--dry-run(=true)?$/.test(a) && standsFree("", args, i)) || args.length <= 2 && args.at(-1) === "--help" && /^[a-z-]+$/.test(args[0]!)));
