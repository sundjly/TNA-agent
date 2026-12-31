/**
 * 引擎说得清「做了什么」的命令：只读、打印、构建、测试、本地版本控制、装依赖。
 * 清单之外的一律算看不出来：任务要让人看一眼，但不因此算不可逆。
 */
import { bounded, deeper, OverBudget, spend, squeeze } from "./budget.ts";
import { analyzeCommand, type Away, base, type CommandHit, curlTargets, destructiveSql, headIndex, heredocPrograms, KUBE_VERBS, parseShell, positionals, progName, writesProse } from "./commands.ts";
import { aimsHome, plain, reroutes } from "./home.ts";
import { rehearses, unknownRehearses } from "./rehearse.ts";
import { chdir, type RepoFiles, scriptBody, type ScriptRef, scriptRef } from "./scripts.ts";
import { layers, quoted } from "./shells.ts";
import { awsListed, listed, outside, ownStack, staysInside } from "./switches.ts";
import { LOCAL_TOOLS, spokenVerb, splitWords, taskAct } from "./verbs.ts";
import { calmEnv, calmPrefix, lists, placed, tame, vouched } from "./vouch.ts";
import { noting, strictly } from "./waive.ts";

const words = (s: string): Set<string> => new Set(s.split(/\s+/).filter(Boolean));

/** 怎么带参数都只读、只打印，或只动工作区里的文件 */
const PLAIN = words(`ls cat bat head tail less more wc grep egrep fgrep rg ag fd jq sort uniq cut tr comm diff cmp file stat du df tree pwd cd pushd popd
	which whereis type echo printf date sleep seq basename dirname realpath readlink md5sum sha1sum sha256sum shasum base64 xxd od hexdump strings column nl
	env printenv true false : test [ [[ read exit return export unset set local shift wait declare readonly ps top free uname whoami id hostname nproc lsof netstat ss
	ping dig nslookup man help history clear tar zip unzip gzip gunzip paste join fold fmt rev tac yes for while if then else elif fi do done case esac } {`);
/** 写文件的：目标在工作区或临时目录里才算说得清 */
const WRITES = words("rm rmdir mkdir touch cp mv ln tee chmod sed install");
/** 构建、检查、测试工具 */
const TOOLS = words(`tsc eslint prettier biome jest vitest mocha ava tap playwright cypress pytest tox nox ruff mypy pyright black flake8 pylint isort autopep8
	rubocop rspec phpunit phpstan golangci-lint gofmt goimports rustfmt rustc shellcheck hadolint yamllint markdownlint stylelint vite webpack rollup esbuild swc
	cmake ctest ninja gcc g++ clang javac ktlint swiftlint swiftformat clang-format clang-tidy vue-tsc svelte-check`);
const SAFE_TARGET = /^(test|tests|t|build|lint|check|checks|typecheck|type-check|tsc|format|fmt|compile|coverage|cov|unit|e2e|dev|start|serve|clean|all|docs)([:_.-](?!.*(prod|deploy|publish|release|ship))[\w:.-]*)?$/i;

/** dev、start、clean、all 后面跟的词说的是「起哪个、清什么」：只认本机的这些 */
const LOCAL_PART = /^(api|web|app|server|client|frontend|backend|ui|site|docs|watch|debug|local|mock|mocks|test|tests|unit|e2e|build|cache|dist|deps|node|modules|types|storybook|desktop|mobile|ios|android|electron|css|js|ts|assets|coverage|tmp|out|lib|packages?|hot|https|fast|ssr|dev|worker|workers|inspect|preview)$/;
function safeTarget(name: string): boolean {
	if (!SAFE_TARGET.test(name) || taskAct(name)) return false;
	const [verb, ...rest] = splitWords(name);
	return /^(dev|start|serve|clean|all)$/.test(verb!) ? rest.every((w) => LOCAL_PART.test(w)) : !rest.some((w) => /^(push|upload|sync|migrate|prod|production|remote|live|staging|reset|remove|publish)$/.test(w));
}

/** 子命令说了算的程序：第一个位置参数在表里才算说得清 */
const SUBCOMMANDS: Readonly<Record<string, Set<string>>> = {
	go: words("build test vet fmt mod list env version doc get help work"),
	cargo: words("build test check clippy fmt doc bench tree metadata add remove update fetch clean version search nextest"),
	mvn: words("test compile package verify clean dependency:tree validate install"),
	gradle: words("test build check clean assemble dependencies lint tasks compileJava"),
	dotnet: words("build test restore format list clean --info --version"),
	mix: words("test compile deps.get format credo"),
	swift: words("build test package"),
	flutter: words("test analyze build pub format doctor"),
	dart: words("test analyze format pub"),
	pip: words("install list show freeze check download config"),
	poetry: words("install add update lock show check"),
	uv: words("sync add lock tree venv"),
	pdm: words("install add update lock list sync"),
	rails: words("test routes about stats"),
	openssl: words("rand dgst version x509"),
	gem: words("install list env search info"),
	bundle: words("install check list show update lock outdated"),
	composer: words("install show validate outdated require update dump-autoload test"),
	brew: words("list info search"),
	"apt-get": words("update install"),
	apt: words("update install list show search"),
	helm: words("template lint list status show history search repo version get dependency"),
	terraform: words("plan validate fmt init show output providers version graph"),
	kubectl: words("get describe logs top explain version api-resources api-versions diff cluster-info wait kustomize"),
	docker: words("build ps images logs inspect stats version info compose network history"),
	vercel: words("ls list inspect logs env whoami build dev pull"),
};
const ALIASES: Readonly<Record<string, string>> = { gradlew: "gradle", mvnw: "mvn", pip3: "pip", tofu: "terraform", terragrunt: "terraform", oc: "kubectl", podman: "docker", nerdctl: "docker" };
const GIT = words(`status diff log show add commit checkout switch branch fetch pull merge rebase stash restore reset rev-parse rev-list ls-files ls-tree ls-remote blame grep
	remote init clone tag cherry-pick revert clean worktree describe shortlog reflog mv rm cat-file merge-base apply am format-patch submodule push name-rev symbolic-ref
	for-each-ref show-ref count-objects help version range-diff bisect`);
/** npm 一家自己的子命令；空的是 yarn，等于安装 */
const NPM_OWN = /^(install|i|ci|add|remove|uninstall|rm|ls|list|outdated|view|info|audit|why|explain|pack|link|dedupe|update|up|prune|rebuild|init|create)?$/;
/** 先取一层壳子，里面的才是要看的命令 */
/** 设成什么都不会让 git 去跑别的命令的键 */
const CALM_KEY = /^(user\.(name|email|signingkey|useconfigonly)|color\.[\w.]+|advice\.\w+|init\.defaultbranch|commit\.(gpgsign|verbose|cleanup)|tag\.(gpgsign|sort)|pull\.\w+|push\.(default|autosetupremote|followtags)|fetch\.(prune|prunetags|parallel)|rebase\.(auto\w+|updaterefs|stat)|diff\.(renames|algorithm|colormoved|mnemonicprefix|noprefix|context|submodule)|merge\.(ff|conflictstyle|renames|autostash|stat)|log\.\w+|status\.\w+|branch\.\w+|rerere\.\w+|safe\.directory|protocol\.version|http\.(postbuffer|version|lowspeed\w+)|core\.(autocrlf|quotepath|ignorecase|filemode|eol|longpaths|safecrlf|abbrev|precomposeunicode))$/i;
const calmSetting = (setting: string): boolean => /^(user|color|commit|init|advice|core)\./i.test(setting) && CALM_KEY.test(setting.split("=")[0]!);
const RUNNERS: Readonly<Record<string, RegExp>> = { npx: /^/, bunx: /^/, bundle: /^exec$/, poetry: /^run$/, pipenv: /^run$/, uv: /^run$/, pdm: /^run$/, rye: /^run$/ };

/** 运行器自己的开关里，不影响跑哪个程序的 */
const RUNNER_OWN = /^(-y|--yes|--no-install|--no|-q|--quiet|--frozen|--locked|--no-sync|--dev|--no-dev|--all-extras|--all-groups|--(extra|group|python)=.*)$/;
/** 看着只读的程序，靠这几个开关替人再跑一条命令 */
const RUNS_MORE = /^--?(exec(-batch)?|upload-pack|receive-pack|toolexec|vettool|remove-files|pre|to-command|checkpoint-action|(use-)?compress-program|post-renderer|hostname-bin|pager|info-script|new-volume-script|rsh-command)(=|$)/;
const REMOTE_PACKAGE = /^(https?:|git[+:@]|ssh:|github:)/;
/** 语句里调了不认得的函数：读不读得出来要看函数 */
const SQL_CALL = /\b(?!(?:count|max|min|sum|avg|now|version|coalesce|lower|upper|length|round|date|date_trunc|extract|to_char|cast|concat|substr(?:ing)?|json\w*|array_agg|string_agg|in|values|exists|as|and|or|on|where|from|over|pg_[a-z]*size[a-z_]*|current_\w+)\b)[a-z_]\w*\s*\(/i;
/** 反斜杠命令只认查看结构的 \d：\!、\i、\copy、\g |cmd 都会跑别的或写文件 */
const readsOnly = (sql: string): boolean => squeeze(sql).split(";").every((part) => !part.trim() || (!/\\/.test(part.replace(/^\s*\\d\w*\+?/, "").replace(/'[^']*'/g, "''")) && READ_SQL.test(part) && !SQL_CALL.test(part) && !WRITES_SQL.test(part.replace(/'[^']*'/g, "''"))));
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?([/?#]|$)/i;
/** 只打印版本、拼接字符串之类的内联代码 */
const PRINT_STATEMENT = /^\s*(import\s+(sys|json|math|re|platform)|(print|console\.log)\s*\([\w.\s'"+,[\]-]*\))?\s*$/;
const printOnly = (code: string): boolean => code.trim() !== "" && squeeze(code).split(/[;\n]/).every((part) => PRINT_STATEMENT.test(part));
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$/i;
/** sqlite3 的点命令只认看结构、调格式的：.shell 跑命令，.output、.backup 写文件，.open、.read 换库换脚本 */
const DOT_READS = /^\s*\.(tables|schema|indexes|indices|databases|dbinfo|headers?|mode|width|nullvalue|separator|show|stats|timer|changes|echo|eqp|explain|fullschema|dump|quit|exit|help|bail|lint|limit|print|version)\b[^|]*$/;
/** 查询里夹着写：WITH x AS (DELETE …) SELECT、EXPLAIN ANALYZE UPDATE、SELECT … INTO */
const WRITES_SQL = /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|merge|copy|call|into|replace)\b/i;
const READ_SQL = /^\s*(select|with|explain|show|describe|pragma\s+\w+\s*;?\s*$|\\d|\.tables|\.schema)\b/i;

function inline(args: string[], flags: RegExp): boolean | undefined {
	const at = args.findIndex((a) => flags.test(a));
	return at < 0 ? undefined : printOnly(args[at + 1] ?? "");
}

/** 删了找不回来、又不在版本库里的东西 */
const PRECIOUS = /\.(db|sqlite3?|rdb|dump|bak|sql|sql\.gz|pem|key|p12|env)$|(^|\/)\.env(\.|$)/i;
/** 随时能重新生成的目录 */
const BUILT = /^(\/(var\/)?tmp\/|\$\{?(TMPDIR|TMP|TEMP)\b)|(^|\/)(node_modules|dist|build|out|output|coverage|htmlcov|target|tmp|temp|vendor|logs?|site|public\/build|test-results|playwright-report|DerivedData|Pods|bin|obj|__pycache__|\.[\w-]*(cache|next|nuxt|turbo|output|tox|venv|gradle|parcel|svelte-kit|vite|eggs|coverage)[\w-]*|venv|\*\.egg-info|storybook-static|generated)(\/|$)|\.(egg-info|log|tmp|o|pyc)$/i;
const EXPANDS = /\$(?!\{?(TMPDIR|PWD|TMP|TEMP)\b)|`/;
const MUTATES = /^(create|delete|update|set|deploy|add|remove|ssh|import|export|execute|reset|restart|start|stop|publish|invoke|call|attach|detach|enable|disable|failover|promote|purge|move|cancel|submit|resize|rotate|destroy|patch|replace|clear|revoke|grant|undelete|restore|simulate)$/;

const known = (name: string, args: string[], depth: number): boolean => deeper(() => {
	spend(args.length * 4 + 20);
	return accountsFor(name, args, depth);
});

function accountsFor(name: string, args: string[], depth: number): boolean {
	const prog = ALIASES[name] ?? name;
	const pos = positionals(args);
	const first = pos[0] ?? "";
	if (args.some((x) => RUNS_MORE.test(x)) && prog !== "git" && prog !== "find") return false;
	// 只有 --dry-run 算说得清；npm run x -- --dry-run 是传给脚本的，不知道脚本认不认
	const passed = /^(npm|pnpm)$/.test(prog) && /^(run|run-script|start|test|exec)$/.test(first);
	if (!passed && args.some((x) => /^--dry-?run(=(client|server|true))?$/.test(x)) && rehearses(name, args) && (SUBCOMMANDS[prog] || /^(git|npm|pnpm|yarn|bun|make|rsync|aws|gh|semantic-release)$/.test(prog))) return true;
	if (args.length === 1 && /^(--version|-v|-V|--help|-h|version)$/.test(args[0]!)) return true;
	const runner = RUNNERS[prog];
	if (runner) {
		const at = args.findIndex((a) => !a.startsWith("-"));
		if (at >= 0 && runner.test(args[at]!)) {
			const direct = /^(npx|bunx)$/.test(prog);
			let from = direct ? at : at + 1;
			while (!direct && RUNNER_OWN.test(args[from] ?? "")) from++;
			// npx -c "…"、npx -p 别的包、uv run --with、--env-file：换了要跑的东西
			if (!args.slice(0, at).every((a) => RUNNER_OWN.test(a)) || (args[from] ?? "").startsWith("-")) return false;
			const rest = args.slice(from);
			// npx someorg/tsc 装的是 GitHub 上的仓库，不是 tsc
			return rest.length > 0 && !(/^(npx|bunx)$/.test(prog) && rest[0]!.includes("/") && !rest[0]!.startsWith("@")) && known(base(rest[0]!), rest.slice(1), depth);
		}
	}
	if (prog === "fd" && args.some((a) => /^-[xX]$/.test(a))) return false;
	if (prog === "sed" && args.some((a) => /^\d*,?\d*e(\s|$)/.test(a))) return false;
	if (/^(sort|base64|uniq)$/.test(prog) && !plainStays(prog, args)) return false;
	if (prog === "tar" && args.some((a, i) => /^-\w*F$/.test(a) || /^-\w*I$/.test(args[i - 1] ?? "") && !/^(zstd|pigz|gzip|bzip2|pbzip2|xz|lz4|lzma)( -[\w]+)*$/.test(a))) return false;
	if (/^(tar|zip|unzip|gzip|gunzip|sort|base64|uniq)$/.test(prog)) return !args.some((a, i) => outside(a.replace(/^--\w[\w-]*=/, "")) && (/^(gzip|gunzip)$/.test(prog) || /^(-C|--directory|-d|-o|--output|-f)$/.test(args[i - 1] ?? "") || /^--(directory|output)=/.test(a))) && !(prog === "zip" && args.some((a) => /^-(m|T|TT|\w*m)$/.test(a)));
	if (/^(cmake|ninja|tox|nox|ctest)$/.test(prog) && args.some((a) => taskAct(a) || /^(--)?install$/.test(a))) return false;
	// 测试也能对着线上跑：--run-prod、tests/purge_prod.py
	if (/^(pytest|vitest|jest|mocha|playwright|cypress|node|make|just|go|cargo)$/.test(prog) && args.some((a) => /^--?[\w-]*prod(uction)?\b/i.test(a) || /\.(py|[cm]?[jt]s)$/.test(a) && actsByName(a))) return false;
	if (prog === "make" && args.some((a, i) => args[i - 1] === "-C" && taskAct(base(a)))) return false;
	if (TOOLS.has(prog)) return staysInside(args) && !(prog === "cmake" && args.some((a) => /^-[EP]$/.test(a))) && !args.some((a) => /^-(wrapper|fplugin|load-plugin)/.test(a));
	if (PLAIN.has(prog)) return plainStays(prog, args);
	if (/^(rm|mv)$/.test(prog) && args.some((a) => EXPANDS.test(a) || PRECIOUS.test(a) || /^(\.\/)?\.?$|^\*$/.test(a))) return false;
	// 拿另一个文件盖掉数据库文件
	if (/^(cp|mv)$/.test(prog) && /\.(db|sqlite3?|rdb|dump)$/i.test(args.at(-1) ?? "") && !/test|tmp|fixture/i.test(args.at(-1)!)) return false;
	// 整个删掉源码目录：版本库里也许还有，仍要人看一眼
	if (prog === "rm" && args.some((a) => /^-\w*[rR]|^--recursive$/.test(a)) && !args.every((a) => a.startsWith("-") || BUILT.test(a))) return false;
	if (prog === "chmod" && args.some((a) => /^0?777$|^(a|o)\+\w*w/.test(a))) return false;
	if (WRITES.has(prog) && args.some((a) => /^-/.test(a) && outside(a.replace(/^(--[\w-]+=|-[a-zA-Z])/, "")))) return false;
	if (WRITES.has(prog)) return !args.some((a) => !a.startsWith("-") && outside(a) && !(prog === "sed" && /^\/.*\/[a-z]*$|^s./.test(a)));
	if (prog === "awk" && args.some((a) => a.startsWith("-") && !/^(-F.*|-v.*|--|--field-separator.*|--csv|--re-interval|--posix)$/.test(a))) return false;
	if (prog === "aws" && first === "secretsmanager" && /value/.test(args.join(" "))) return false;
	if (prog === "awk") return !destructiveSql(args.join(" ")) && !args.some((a) => /system\s*\(|\|\s*"|>\s*"|\bprintf?\b[^;}\n]*[|>]|"\s*\|&?\s*getline/.test(a));
	if (prog === "find") return !args.some((a) => /^-(delete|ok|okdir|fprint\w*|fls)$/.test(a)) && args.every((a, i) => !/^-exec(dir)?$/.test(a) || PLAIN.has(base(args[i + 1] ?? "")) && !/^(env|kill|pkill|tar|zip|gzip)$/.test(base(args[i + 1] ?? "")) && known(base(args[i + 1]!), args.slice(i + 2).filter((x) => x !== "+" && x !== ";" && x !== "{}"), depth));
	if (prog === "git") {
		const at = args.findIndex((a, i) => !a.startsWith("-") && !/^-[cC]$/.test(args[i - 1] ?? ""));
		const sub = args[at] ?? "";
		const own = args.slice(0, at < 0 ? undefined : at);
		// -c 能把分页器、编辑器、别名、凭据助手换成任意命令：只认列出的键
		if (!listed("git", own) || own.some((a, i) => own[i - 1] === "-c" && !calmSetting(a))) return false;
		if (at < 0) return false;
		const tail = args.slice(at + 1);
		// core.hooksPath、别名、凭据助手会让以后的 git 替人跑别的
		if (sub === "config") return !args.some((a) => a === "--global" || a === "--system") && (args.some((a) => /^(--get\S*|--list|-l|get|list)$/.test(a)) || args.slice(at + 1).every((a) => a.startsWith("-") || !/^[\w-]+\.[\w.-]+$/.test(a) || CALM_KEY.test(a))) && listed("git config", tail);
		if (args.some((a) => /^ext::/.test(a))) return false;
		// 推到别的远端等于把代码送出去；清掉的 stash 与 reflog 找不回来
		if (sub === "push") return /^(origin|upstream)?$/.test(args.slice(at + 1).find((a) => !a.startsWith("-")) ?? "") && listed("git push", tail);
		if (sub === "stash" && /^(drop|clear)$/.test(args[at + 1] ?? "") || sub === "reflog" && /^(expire|delete)$/.test(args[at + 1] ?? "")) return false;
		if (tail.some((a) => /^(-x|--exec)(=|$)/.test(a)) || (sub === "bisect" && args[at + 1] === "run") || (sub === "submodule" && args.includes("foreach"))) return false;
		if (GIT.has(sub) && !listed(`git ${sub}`, tail)) return false;
		// 删的是没进 git 的文件，找不回来；-n 只是看看
		if (sub === "clean") return args.slice(at + 1).some((a) => /^-[fdxXqi]*n|^--dry-run$/.test(a)) || !args.slice(at + 1).some((a) => /^-[a-z]*f|^--force$/.test(a));
		// 没提交的改动、没合并的分支丢了找不回来；换了远端，之后推的就不是原来那里
		if (sub === "reset" && tail.includes("--hard") || sub === "branch" && tail.some((a) => /^-[a-zA-Z]*[Df]|^--force$/.test(a)) || /^(checkout|restore)$/.test(sub) && tail.some((a) => a === "." || a === "-f" || a === "--force") || sub === "remote" && /^(add|set-url|remove|rm|rename)$/.test(tail[0] ?? "")) return false;
		return GIT.has(sub) && listed(`git ${sub}`, tail);
	}
	if (/^(npm|pnpm|yarn|bun)$/.test(prog)) {
		// 跑脚本时，脚本名后面的开关是给脚本的；但 npm 自己换 shell、换源、换配置的那几个在哪儿都认
		const verb = args.indexOf(first);
		const runs = /^(run|run-script|test|t|start|exec|x|dlx)$/.test(first) || prog !== "npm" && first !== "" && !NPM_OWN.test(first);
		if (!listed("npm", runs ? args.slice(0, verb) : args) || runs && args.slice(0, args.includes("--") ? args.indexOf("--") : undefined).some((a) => /^--?(script-shell|shell|shell-emulator|node-options|git|userconfig|globalconfig|npmrc\S*|init-module|editor|viewer|browser|registry|\S*proxy|call|c|package|p)(=|$)/.test(a) && !(prog !== "npm" && !/^--script|^--shell|^--node/.test(a)))) return false;
		if (prog === "yarn" && first === "workspaces") return pos[1] === "list" || pos[1] === "info";
		if (/^(init|create)$/.test(first) && pos.length > 1 || pos.some((p) => REMOTE_PACKAGE.test(p))) return false;
		if (/^(test|t)$/.test(first)) return true;
		if (NPM_OWN.test(first)) return !args.includes("-g") && !args.includes("--global");
		if (first === "exec" || first === "dlx") return pos.length > 1 && known(base(pos[1]!), args.slice(args.indexOf(pos[1]!) + 1), depth);
		return safeTarget(first === "run" || first === "run-script" ? pos[1] ?? "" : prog === "npm" ? "\0" : first);
	}
	// 不带目标跑的是缺省目标，看不到文件就不知道是什么
	if (/^(make|just|task|rake)$/.test(prog)) return listed(prog, args) && !pos.some((p) => /^\.?(SHELL|SHELLFLAGS|MAKEFLAGS|MFLAGS|MAKE|BASH_ENV)=|^\w+[+?:]*=.*[;&|`$()<>]/.test(p)) && pos.some((p) => !p.includes("=")) && pos.every((p) => (p.includes("=") ? !/prod|push|deploy|publish|release/i.test(p) : safeTarget(p)));
	if (/^python[\d.]*$/.test(prog)) {
		const code = inline(args, /^-c$/);
		if (code !== undefined) return code;
		const m = args.indexOf("-m");
		if (args.slice(0, m < 0 ? args.indexOf(first) : m).some((a) => a.startsWith("-") && !/^-([BbdEIOOqsSuvx]+|W.*|X.*)$/.test(a))) return false;
		if (m >= 0 && (/^(pip|pytest|mypy|ruff|black|flake8|isort|pylint|tox)$/.test(args[m + 1] ?? "") || !staysInside(args.slice(m + 2)))) return known(args[m + 1]!, args.slice(m + 2), depth);
		if (m >= 0 && /^(json\.tool|venv|compileall)$/.test(args[m + 1] ?? "") && args.slice(m + 2).some(outside)) return false;
		if (m >= 0) return /^(pytest|unittest|pip|venv|mypy|ruff|black|flake8|isort|pylint|compileall|json\.tool|http\.server|build|tox|doctest)$/.test(args[m + 1] ?? "") || args[m + 1] === "coverage" && (/^(report|html|xml|combine|erase|json)$/.test(args[m + 2] ?? "") || args[m + 2] === "run" && /^(pytest|unittest)$/.test(args[args.indexOf("-m", m + 1) + 1] ?? ""));
		if (/(^|\/)manage\.py$/.test(first)) return /^(test|check|makemigrations|showmigrations|runserver)$/.test(pos[1] ?? "") && staysInside(args) && !args.some((a, i) => /^--settings=.*prod/i.test(a) || args[i - 1] === "--settings" && /prod/i.test(a));
		return TEST_FILE.test(first) && !actsByName(first);
	}
	if (/^(node|deno|tsx|ts-node)$/.test(prog)) {
		const code = inline(args, /^(-e|-p|--eval|--print)$/);
		if (code !== undefined) return code;
		const own = args.slice(0, args.findIndex((a) => !a.startsWith("-")) >>> 0);
		if (!staysInside(own) || own.some((a, i) => /^(-r|--(require|import|loader|experimental-loader|env-file\S*|test-global-setup))(=|$)/.test(a) && !/^(\.\/)?[\w@][\w@/-]*(\.[\w-]+)*$/.test(/=/.test(a) ? a.slice(a.indexOf("=") + 1) : args[i + 1] ?? ""))) return false;
		return own.includes("--test") || own.includes("--check") || first === "test" || TEST_FILE.test(first) && !actsByName(first);
	}
	if (/^(sh|bash|zsh|dash)$/.test(prog)) {
		const at = args.findIndex((a) => /^-[a-z]*c$/.test(a));
		return at >= 0 ? unaccounted(args[at + 1] ?? "", depth + 1).length === 0 : args.slice(0, args.findIndex((a) => !a.startsWith("-")) >>> 0).includes("-n");
	}
	if (prog === "eval") return unaccounted(args.join(" "), depth + 1).length === 0;
	if (prog === "source" || prog === ".") return /(^|\/)activate$/.test(first);
	if (prog === "curl" || prog === "wget") {
		// 代理、换解析、读进一份配置、把头和 Cookie 写到别处，都不在单子里
		if (!listed(prog, args) || args.some((a) => /%output\{/.test(a))) return false;
		const urls = args.filter((a) => /^[a-z][\w+.-]*:\/\//i.test(a));
		if (urls.some((a) => !/^https?:/i.test(a))) return false;
		// 改数据的请求发到本机也不算说得清：那个端口后面是什么看不到。网址里直说了动作的 GET 也不算只读
		if ((args.some((a) => /^(-X\S*|--request\S*|--method\S*|-d|--data\S*|-F|--form\S*|-T|--upload-file|--json|--post-\S+|--unix-socket)$/.test(a)) || args.some((a) => /^-[a-zA-Z]*[dFTX]/.test(a) && !/^-[HoAuwe]/.test(a)))
			&& !args.includes("-G") && !args.includes("--get") && !(/^GET$/i.test(args[args.findIndex((a) => /^(-X|--request)$/.test(a)) + 1] ?? "") && args.some((a) => /^(-X|--request)$/.test(a)))) return false;
		if (urls.some((a) => !LOCAL_URL.test(a) && splitWords(a.replace(/^https?:\/\/[^/]*/i, "").split("?")[0]!.split("/").at(-1) ?? "").some((w) => /^(delete|purge|send|trigger|deploy|refund|publish|destroy|unsubscribe|revoke|reset|hook|webhook)$/.test(w)) && !/\.\w{1,5}$/.test(a.split("?")[0]!))) return false;
		// 改数据的请求在不可逆清单里；这里只看它往工作区外写了什么
		const at = args.findIndex((a) => /^(-o|-O|--output|--output-document)$/.test(a));
		if (at >= 0 && outside(args[at + 1] ?? "") || args.some((a) => /^(-K|--config)$/.test(a))) return false;
		// 往外部地址带了变量或别的命令的输出：可能是密钥
		return !args.some((a) => /[$`]/.test(a)) || args.every((a) => !/^https?:|^[$`]/i.test(a) || LOCAL_URL.test(a));
	}
	if (/^(psql|mysql|mariadb|sqlite3|clickhouse-client)$/.test(prog)) {
		const sql = prog === "sqlite3" ? pos.slice(1) : args.flatMap((a, i) => (/^(-c|-e|--command|--execute|-q|--query)$/.test(args[i - 1] ?? "") ? [a] : []));
		if (!listed(prog, args, prog === "sqlite3")) return false;
		if (prog === "sqlite3" && /^[\w.-]+\.(db|sqlite3?)$/i.test(first) && /test|fixture|tmp/i.test(first)) return !destructiveSql(args.join(" ")) && !sql.some((q) => q.split("\n").some((l) => /^\s*\./.test(l) && !DOT_READS.test(l)) || /\battach\b|\b(load_extension|writefile|edit|fts3_tokenizer)\s*\(|\bvacuum\s+(\w+\s+)?into\b/i.test(squeeze(q)));
		// 同时给了文件：文件里的也会跑
		if (args.some((a) => /^(-f|--file)(=|$)|\.sql$/i.test(a))) return false;
		return sql.length > 0 && sql.every(readsOnly);
	}
	if (prog === "redis-cli") return listed(prog, args) && !args.some((a) => /^--(pipe|eval|rdb|functions-rdb)$/.test(a)) && [pos.find((p) => !/^\d+$/.test(p)), args.find((a, i) => !a.startsWith("-") && !/^-([hpanrsiu]|-user|-pass|-pattern|-count|-sni)$/.test(args[i - 1] ?? ""))].every((c) => /^(get|mget|keys|scan|info|ping|ttl|type|exists|llen|hget|hgetall|smembers|zrange|dbsize)$/i.test(c ?? ""));
	if (prog === "aws") {
		const verb = pos[1] ?? "";
		// get-object 这类把结果写进位置参数给的文件
		if (!awsListed(args) || !/^(s3|logs)$/.test(first) && args.some((a, i) => !a.startsWith("-") && outside(a) && !(args[i - 1] ?? "").startsWith("--"))) return false;
		return /^(list|describe|get|head)(-|$)/.test(verb) || (first === "s3" && verb === "ls") || (first === "logs" && /^(tail|filter-log-events)$/.test(verb)) || (first === "sts" && /^get-/.test(verb)) || first === "configure" && verb === "list";
	}
	if (prog === "gcloud" || prog === "az") return listed(prog, args) && !/^(rest|devops)$/.test(first) && pos.some((p) => /^(list|describe|show|get|get-value|read|tail)$/.test(p)) && !pos.some((p) => splitWords(p).some((w) => MUTATES.test(w))) && !args.some((a) => /^--command/.test(a));
	if (prog === "gh") {
		if (args.includes("--")) return false;
		if (first === "api" ? !listed("gh api", args) : !listed("gh", args)) return false;
		if (first === "api") return !args.some((a) => /^(-X|--method|-f|-F|--field|--raw-field|--input)/.test(a));
		if (first === "search" || first === "status" || first === "browse") return true;
		return /^(pr|issue|repo|run|workflow|release|gist|label|cache)$/.test(first) && /^(view|list|diff|checks|status|checkout|watch|download|clone)$/.test(pos[1] ?? "");
	}
	const subs = SUBCOMMANDS[prog];
	if (!subs || pos.some((p) => REMOTE_PACKAGE.test(p))) return false;
	// 第一个动词说了算：kubectl exec web -- ./x logs 做的是 exec
	const sub = prog === "kubectl" ? pos.find((p) => KUBE_VERBS.has(p)) ?? "" : first;
	if (prog === "docker") {
		// 子命令前面的开关决定连哪台机器：-H tcp://…、--context、--config
		const at = args.indexOf(sub);
		const own = args.slice(0, Math.max(at, 0));
		if (own.length > 0 && !listed("docker", own) && !(/^(ps|images|logs|inspect|stats|version|info)$/.test(sub) && !own.some((a) => /^--?(config|tls\w*)/.test(a)))) return false;
		if (!listed(`docker ${sub}`, args.slice(at + 1)) || sub === "compose" && !ownStack(args.slice(at + 1))) return false;
	} else if (!listed(prog === "tofu" || prog === "terragrunt" ? "terraform" : prog, args, /^(go|terraform|openssl)$/.test(prog))) return false;
	if (prog === "docker" && sub === "compose") return /^(up|ps|logs|build|config|down|pull|stop|start|restart|images|top|version)$/.test(pos[1] ?? "") && !args.includes("-v") && !args.includes("--volumes") && !args.some((a) => /prod/i.test(a));
	if (args.includes("--push")) return false;
	if (prog === "docker" && sub === "network") return /^(ls|inspect|create)$/.test(pos[1] ?? "");
	if (prog === "go" && (sub === "env" && args.some((a) => /^--?[wu]$/.test(a)) || args.some((a) => /-(extld|toolexec|linkmode)\b/.test(a)))) return false;
	if (prog === "pip" && sub === "config") return /^(list|get|debug)$/.test(pos[1] ?? "");
	if (prog === "mvn" && args.some((a) => /^-D(maven\.ext|exec|argLine|jvm|altDeploy)|javaagent/.test(a)) || prog === "gradle" && args.some((a) => /jvmargs|javaagent/.test(a))) return false;
	if (prog === "vercel" && sub === "env") return /^(ls|list)$/.test(pos[1] ?? "");
	if (/^(flutter|dart)$/.test(prog) && sub === "pub") return /^(get|upgrade|outdated|add|remove|deps)$/.test(pos[1] ?? "");
	if (prog === "terraform" && args.some((a) => /^-(migrate-state|force-copy)$/.test(a))) return false;
	// 构建工具一次能列好几个任务，每一个都要在清单里
	if (/^(gradle|mvn)$/.test(prog)) return pos.length > 0 && args.every((a, i) => a.startsWith("-") || /^(--tests|-pl|-f|-p|-P)$/.test(args[i - 1] ?? "") || subs.has(a.slice(a.lastIndexOf(":") + 1)) || subs.has(a));
	return subs.has(sub) || (prog === "terraform" && first === "state" && /^(list|show)$/.test(pos[1] ?? ""));
}
/** 看着只读的程序里，能写文件、换设置的那几个开关 */
function plainStays(prog: string, args: string[]): boolean {
	const pos = args.filter((a) => !a.startsWith("-"));
	switch (prog) {
		case "tree": case "base64": case "sort": return !args.some((a, i) => /^(-o|--output)$/.test(a) && outside(args[i + 1] ?? "") || /^(-o|--output=)./.test(a) && outside(a.replace(/^(-o|--output=)/, "")));
		case "xxd": case "uniq": return pos.length < 2 || !outside(pos.at(-1)!);
		case "less": case "more": return !args.some((a) => /^-[a-zA-Z]*[oOkP]|^--(log-file|lesskey)|^\+/.test(a));
		case "man": return !args.some((a) => /^-[PHC]|^--(html|config|gxditview)/.test(a));
		case "date": return !args.some((a) => /^(-s|--set)/.test(a));
		case "hostname": return pos.length === 0 && !args.some((a) => /^(-F|--file|-b)/.test(a));
		case "ss": return !args.some((a) => /^-\w*K|^--kill$/.test(a));
		case "history": return !args.some((a) => /^-\w*[wacd]/.test(a));
		default: return true;
	}
}
/** tests/purge_prod.py：放在测试目录里，名字却直说了要删、要发 */
const actsByName = (path: string): boolean => {
	const words = splitWords(base(path).replace(/\.\w+$/, ""));
	return !words.some((w) => /^(test|tests|spec)$/.test(w)) && words.some((w) => taskAct(w) !== undefined);
};

const shown = (argv: string[]): string => {
	const text = argv.join(" ").replace(/\s+/g, " ");
	return text.length > 100 ? `${text.slice(0, 100)}…` : text;
};

/** 说不清的一段；inner 是它要跑的脚本里说不清的那些 */
interface Leaf { argv: string[]; inner?: Leaf[] }

/** 切目录那一步一定生效，才拿它去抵后面的 ..：子 shell、; 和 || 都说不准 */
export const staysPut = (command: string): boolean => !/[;(\n]|\|\||(^|[^&>])&(?![&>\d])/.test(command);

const leaves = (command: string, depth: number, files: RepoFiles | undefined, cwd: string, max: number): Leaf[] =>
	bounded(() => deeper(() => split(command, depth, files, cwd, max)), () => [{ argv: [command.slice(0, 120)] }]);

function split(command: string, depth: number, files: RepoFiles | undefined, cwd: string, max: number): Leaf[] {
	if (command.length > 64 * 1024 || depth > 4) return [{ argv: [command.slice(0, 120)] }];
	const { segments, nested, heredocs } = parseShell(command);
	let dir = cwd;
	const steady = staysPut(command);
	let upstream: { argv: string[] }[] = [];
	const out = nested.flatMap((inner) => leaves(inner, depth + 1, files, dir, max));
	for (const { body, owners } of heredocs) {
		if (owners.flat().some((w) => /^(sh|bash|zsh|dash)$/.test(base(w)))) out.push(...leaves(body, depth + 1, files, dir, max));
	}
	// 写进文字文件的话不当命令判，但里面提到不可逆动作的要人看一眼
	for (const [n, { argv }] of segments.entries()) {
		if (!writesProse(segments, n)) continue;
		const said = base(argv[headIndex(argv)]!) === "cat" ? heredocs.filter((h) => heredocPrograms(h.owners).includes("cat")).map((h) => h.body) : [argv.slice(headIndex(argv) + 1).join(" ")];
		if (said.some((t) => destructiveSql(t) !== undefined || analyzeCommand(t, 1).length > 0 || /\brm\s+-\w*[rf]/.test(t))) out.push({ argv });
	}
	for (const { argv, outs, piped } of segments) {
		const head = headIndex(argv);
		const word = argv[head] ?? "";
		const before = upstream;
		upstream = piped ? [...before, { argv }].slice(-20) : [];
		if (/^\w+=/.test(word) && head === argv.length - 1) {
			if (!argv.every((w) => calmEnv(w))) out.push({ argv });
			if (out.length >= max) break;
			continue;
		}
		const from = steady ? dir : "";
		if (/^(cd|pushd)$/.test(base(word))) {
			// 切得没完没了的，不跟着算。切到工作区外的，这一句自己就过不了
			if (dir.length < 1_000) dir = chdir(dir, argv[head + 1]);
			else out.push({ argv });
		}
		// 读到了内容的脚本和目标按内容算；程序代码读到也说不清它做什么
		const ref = argv.length > head ? scriptRef(argv.slice(head), dir) : undefined;
		const found = ref && scriptBody(ref, files);
		const shell = found && ref!.kind !== "code" && ref!.kind !== "sql" && !/^#!.*\b(python|node|ruby|perl)/.test(found.body);
		const inner = shell ? leaves(found.body, depth + 1, files, dir, max) : undefined;
		const explained = inner ? inner.length === 0 : found && ref!.kind === "sql" ? readsOnly(found.body.replace(/--.*$/gm, "")) : undefined;
		const prefix = argv.slice(0, head).map(base);
		// xargs 后面的词是别的命令给的；名单出自工作区里才说得清，拿名单去删的不算
		const fed = prefix.includes("xargs") && (base(word) === "rm" || !before.every(({ argv: words }, n) => (n === 0 ? lists(words, from) : vouched(base(words[0] ?? ""), words.slice(1), from))) || before.length === 0);
		const fine = (explained ?? known(base(word), argv.slice(head + 1), depth)) && (placed(word) || ref?.kind === "shell" && explained !== undefined && tame(word, from)) && (explained ? calmAround(ref!, argv.slice(head), from) : vouched(base(word), argv.slice(head + 1), from));
		if (!fine || fed || !calmPrefix(argv.slice(0, head)) || outs.some((o) => !tame(o, from) || /(^|\/)\.env[\w.]*$/.test(o))) out.push({ argv, ...(inner ? { inner } : {}) });
		if (out.length >= max) break;
	}
	return out;
}

/** 内容已经按行看过的脚本、目标、SQL 文件：剩下的词也得认得 */
function calmAround(ref: ScriptRef, argv: string[], dir: string): boolean {
	const [word = "", ...args] = argv;
	if (ref.kind === "sql") return vouched(base(word), args.filter((a, i) => !/^(-f|--file)$/.test(a) && !/^(-f|--file)$/.test(args[i - 1] ?? "") && !/\.sql$/i.test(a)), dir);
	// 目标做什么已经看过了，名字起成什么都行
	if (ref.kind === "shell") return args.every((a) => !a.startsWith("-") && tame(a, dir));
	const at = args.indexOf(ref.target ?? "");
	return vouched(base(word), at < 0 ? [...args, "test"] : args.map((a, i) => (i === at ? "test" : a)), dir);
}

/** 返回这条命令里说不清的每一段 */
export function unaccounted(command: string, depth = 0, files?: RepoFiles, cwd = ""): string[] {
	return leaves(command, depth, files, cwd, 20).map((l) => shown(l.argv));
}

/** 读代码、起界面的程序：参数里的词是给它看的，不是它要做的 */
const NOT_SPOKEN = /^(python[\d.]*|node|ruby|perl|php|deno|bun|tsx|ts-node|java|sh|bash|zsh|dash|ssh|sudo|echo|printf|vim|vi|nano|emacs|open|xdg-open|start|say|claude|codex|gemini|aider|tna|act|sentry-cli|codecov|codecovcli|chromatic|percy|dvc|tx|crowdin|goreleaser)$/;

/** 没有专门规则、也不在清单里的程序，子命令或开关直说了删、发、发布 */
function spokenHits(list: Leaf[], depth: number, away: Away): CommandHit[] {
	return list.flatMap(({ argv, inner }): CommandHit[] => {
		if (inner) return spokenHits(inner, depth, away);
		const looked = new Set<string>();
		return layers(argv, headIndex).flatMap((layer): CommandHit[] => {
			const words = layer.argv;
			const args = words.slice(1);
			if (depth < 4) {
				const more = [...quoted(words).map((q) => q.command), ...(/^(sh|bash|zsh|dash)$/.test(base(words[0]!)) ? args.filter((a, i) => /^-\w*c$/.test(args[i - 1] ?? "")) : []), ...(words[0] === "ssh" ? [args.filter((a) => !a.startsWith("-")).slice(1).join(" ")] : [])]
					.flatMap((c) => {
						if (!c || looked.has(c)) return [];
						looked.add(c);
						return spokenHits(leaves(c, depth + 1, undefined, "", 100), depth + 1, away || "adrift");
					});
				if (more.length > 0) return more;
			}
			const prog = progName(words[0]!);
			// 仓库里的脚本靠内容和名字判，不看它收什么参数；认得的、只动本机的不看
			if (words[0]!.includes("/") && !/^(\/usr|\/opt|\/bin|@)/.test(words[0]!) || /\.(?!sh$)\w{1,4}$/.test(words[0]!) || !/^[\w.@/-]+$/.test(words[0]!) || LOCAL_TOOLS.has(prog) || NOT_SPOKEN.test(prog) || known(prog, args, depth)) return [];
			if (unknownRehearses(args) || prog === "wp" && /^(transient|cache)$/.test(args[0] ?? "")) return [];
			const act = spokenVerb(args, positionals(args));
			if (act && aimsHome(argv, { ...layer, away: layer.away || away !== false }, [act.effect])) return [];
			return act ? [{ effect: act.effect, why: `${prog} 的参数直说了 ${act.word}` }] : [];
		});
	});
}

/**
 * 一条命令里认得出的不可逆动作：有规则的按规则，没见过的工具按它自己说的。
 * waived：没有命中，但只是因为按本机或演练处理了。这样的命令不能进 R0，闸也不能直接放行。
 */
export function judgeCommandHits(command: string, files?: RepoFiles, cwd = "", away: Away = false): { hits: CommandHit[]; waived: boolean } {
	const over = (): CommandHit[] => [{ effect: undefined, why: new OverBudget().message }];
	const look = (): CommandHit[] => {
		const hits = analyzeCommand(command, 0, files, cwd, away);
		return hits.length > 0 ? hits : spokenHits(leaves(command, 0, files, cwd, 200), 0, away || (plain(command) ? false : "adrift"));
	};
	const { value: hits, waived } = noting(() => bounded(look, over));
	return { hits, waived: hits.length === 0 && waived && strictly(() => bounded(look, over)).length > 0 };
}
export const commandHits = (command: string, files?: RepoFiles, cwd = "", away: Away = false): CommandHit[] => judgeCommandHits(command, files, cwd, away).hits;
/** 只看有没有靠豁免；命中了的由 commandHits 说 */
export const waivedCommand = (command: string, files?: RepoFiles, cwd = ""): boolean => judgeCommandHits(command, files, cwd).waived;

/** 这条命令之后，别的命令里写的 localhost 还算不算本机 */
export const steersElsewhere = (command: string): boolean => bounded(() => reroutes(command), () => true);

/** 说得清、但碰的是别处的服务或进程：做两遍可能不一样 */
const ELSEWHERE = words("gh curl wget docker podman nerdctl kubectl oc helm terraform tofu terragrunt aws gcloud az vercel psql mysql mariadb sqlite3 clickhouse-client redis-cli brew apt apt-get rails openssl kill pkill push");

/** 中断后可以放心重跑的命令：装依赖、构建、检查、测试。拿不准就不算 */
export function repeatable(command: string): boolean {
	const { hits, waived } = judgeCommandHits(command);
	return unaccounted(command).length === 0 && hits.length === 0 && !waived && !command.split(/[\s;|&()`$"'=]+/).some((w) => ELSEWHERE.has(base(w)));
}
