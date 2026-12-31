/**
 * 名字里直说了要做什么：把子命令、开关、脚本名、函数名拆成词，看里面有没有删、发、付、发布。
 * 用在没有专门规则的地方。靠词，不靠工具名，所以没见过的工具也认得出。
 */
import type { EffectClass } from "../types.ts";

const set = (s: string): ReadonlySet<string> => new Set(s.split(/\s+/).filter(Boolean));

/** DeleteDBInstance → delete db instance；orders:purge_old → orders purge old */
export const splitWords = (s: string): string[] =>
	s.slice(0, 300).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);

export const DESTROY = set(`delete deleteall destroy purge terminate drop dropall wipe truncate flush flushall flushdb erase nuke obliterate expunge deprovision decommission teardown
	undeploy unpublish yank revoke deletion uninstall deregister batchdelete bulkdelete`);
const RELEASE = set("publish deploy redeploy release promote rollout rollback");
const SEND = set("send broadcast blast massmail");
const PAY = set("refund refunds payout payouts charge disburse payroll withdraw");
/** 只看、只在本机准备 */
const LOOK = set(`list ls ps describe get show view log logs tail status diff read search find inspect info check help validate plan preview version versions lint template history whoami login logout
	init dev doctor explain simulate generate gen new notes changelog count test tests verify whatif events schema docs`);
/** 说了动作以后，后面跟的是名字：acmectl scale release-api 里的 release 不算 */
const PLAIN_VERB = set("create update set scale restart run start stop add apply enable disable open build use switch exec edit rename import export pull push upload download copy tag invoke call resume suspend pause");

export interface Spoken { effect: EffectClass; word: string }
function effectOf(words: string[]): Spoken | undefined {
	for (const [effect, list] of [["data_delete", DESTROY], ["payment", PAY], ["external_send", SEND], ["prod_deploy", RELEASE]] as const) {
		const word = words.find((w) => list.has(w));
		if (word) return { effect, word };
	}
	return undefined;
}

const NAMELIKE = /^[a-z\u4e00-\u9fff@][\w:.\u4e00-\u9fff-]*$/i;
const FILELIKE = /\.(ya?ml|json|toml|tf|ts|js|py|rb|sh|sql|md|txt|csv|xml|conf|env|zip|tgz|gz)$/i;
const DESTROY_FLAG = /^--?(purge|force-delete|force-destroy|delete|destroy|wipe|drop|truncate|erase|nuke|remove-all)(-(?!protection|after)[\w-]+)?(=(?!false).*)?$/i;
const PROTECT_OFF = /^--(no-(enable-)?(deletion|delete|termination)-protection|disable-(deletion|termination)-protection|(deletion|termination)-protection(-enabled)?=false|skip-final-snapshot)$/i;
const RELEASE_FLAG = /^--(publish|deploy)$/i;

/** 子命令与开关里直说的动作；args 是程序名之后的参数，pos 是其中的位置参数 */
export function spokenVerb(args: string[], pos: string[]): Spoken | undefined {
	let named = false;
	const words = pos.slice(0, 5);
	// migrate:make drop_old：只是生成一个文件，后面的是文件名
	if (words.slice(0, 2).some((w) => /(^|:)(make|generate|gen|new|scaffold)$/.test(w))) return undefined;
	for (const [i, token] of words.entries()) {
		if (!NAMELIKE.test(token) || FILELIKE.test(token)) continue;
		const parts = splitWords(token);
		if (LOOK.has(parts[0]!)) return undefined;
		// 动作后面跟着「看」：acme deploy status 说的是一类东西，不是动作
		if (words[i + 1] !== undefined && LOOK.has(splitWords(words[i + 1]!)[0] ?? "") && NAMELIKE.test(words[i + 1]!)) continue;
		const plain = parts.length === 1 || /[:A-Z]/.test(token);
		const hit = named && !plain ? undefined : effectOf(parts);
		if (hit) return hit;
		// 名词在前的 volume rm、stack remove；remove 打头的多是本机的包管理
		if (i > 0 && !named && /^(rm|remove|rb|del)$/.test(token)) return { effect: "data_delete", word: token };
		if (parts.length === 1 && PLAIN_VERB.has(parts[0]!)) named = true;
	}
	const flag = args.find((a) => DESTROY_FLAG.test(a)) ?? args.find((a) => PROTECT_OFF.test(a));
	if (flag) return { effect: "data_delete", word: flag };
	const release = args.find((a) => RELEASE_FLAG.test(a));
	return release ? { effect: "prod_deploy", word: release } : undefined;
}

export const protectionOff = (args: string[]): boolean => args.some((a) => PROTECT_OFF.test(a));

/** 只动本机的程序：卸载、清理都收得回，重新装一遍就是 */
export const LOCAL_TOOLS = set(`brew apt apt-get aptitude dpkg dnf yum zypper pacman apk snap port scoop winget pip pip3 pipx uv poetry pdm conda mamba micromamba gem cargo rustup go nvm fnm volta pyenv rbenv nodenv
	asdf mise rtx sdk jenv tfenv npm pnpm yarn bun corepack composer bundle pod docker podman nerdctl docker-compose colima limactl minikube kind k3d microk8s multipass vagrant virsh vboxmanage xcrun avdmanager
	sdkmanager emulator adb git jj hg pre-commit husky lefthook ollama tmux screen pm2 launchctl code cursor idea make just task rake rails npx bunx rsync tar zip find xargs rm sed awk gpg ssh-add ssh-keygen security
	defaults tccutil ng turbo expo jupyter flutter dart mix rebar3 swift xcodebuild watchman ccache sccache mkcert direnv ip iptables resolvectl dscacheutil systemd-resolve journalctl logrotate trash gio
	userdel groupdel awslocal tflocal cdklocal samlocal localstack supabase-local tilt devcontainer act systemctl supervisorctl test expect sleep rimraf del-cli trash-cli jest vitest husky dvc btrfs
	mvn mvnw gradle gradlew sbt dotnet kubectl oc terraform tofu terragrunt helm gh aws gcloud az psql mysql mariadb sqlite3 redis-cli mongosh mongo curl wget http https stripe crontab
	usermod useradd adduser chown chgrp groupadd pipenv opam nix nix-env nix-collect-garbage flatpak stack cabal hatch pixi huggingface-cli hf tart lima luarocks ghcup rokit spago mas softwareupdate rye rush choco`);

/** 说的是演练、测试、样例：出现在哪儿都不是真做 */
const NOT_REAL = set("test tests dry dryrun preview lint notes note changelog docs doc mock mocks fixture fixtures sample example");
/** 打头才说明这是在看：list-deleted-users 是看，delete-users-list 是删 */
const LOOKS_FIRST = set("list show get count report check checks verify audit");
/** 清掉也能重新生成的东西 */
const REGENERATED = set("cache caches tmp temp log logs node modules artifacts artifact screenshots coverage dist");
const NEAR = set("local dev temp");
const FAR = set("remote prod production all staging live and");
const HARMLESS_ZH = /缓存|日志|临时|本地|测试|检查|演练|列出|统计|查询|查看|报表|草稿/;
function harmless(name: string, words: string[], effect: EffectClass): boolean {
	if (words.some((w) => NOT_REAL.has(w)) || /测试|演练|草稿/.test(name)) return true;
	if (LOOKS_FIRST.has(words[0] ?? "") || /^(检查|列出|统计|查询|查看|生成|导出)/.test(name)) return true;
	if (effect === "data_delete" && (words.some((w) => REGENERATED.has(w)) || /缓存|日志|临时/.test(name))) return true;
	if (effect === "prod_deploy" && words.some((w) => /^(checks?|status|list|report|logs?|artifacts?)$/.test(w))) return true;
	return (words.some((w) => NEAR.has(w)) || /本地/.test(name)) && !words.some((w) => FAR.has(w)) && !/线上|生产|远端|全部/.test(name);
}
const ZH: [EffectClass, RegExp][] = [
	["payment", /退款|打款|扣款|转账|付款|放款|代发|提现|赔付|发工资/],
	["external_send", /群发|发短信|短信群|发邮件|邮件群|推送通知|发通知|发送|发券/],
	["data_delete", /清空|删除|销毁|清理|清库|删库|重置数据|作废/],
	["prod_deploy", /发布|部署|上线|发版/],
];
const TASK_DESTROY = set("delete destroy purge wipe drop truncate nuke erase teardown undeploy cleanup");
const TASK_SEND = set("send blast broadcast mail email emails sms newsletter");
/** 名词本身：生成一封邮件模板、一份退款报表不是发、不是付 */
const TASK_MAKE = set("make generate gen create new build compile render prepare vendor lang stub config calc calculate compute export import parse seed");

/** transfer 单独出现多半是传文件；和这些在一起才是转账 */
const MONEY = /^(funds?|money|balances?|out|batch|payments?|all|wallet|bank)$/;

/** 任务名、脚本名直说了的动作 */
export function taskAct(name: string): Spoken | undefined {
	const words = splitWords(name);
	const said = taskEffect(name, words);
	return said && !harmless(name, words, said.effect) ? said : undefined;
}
function taskEffect(name: string, words: string[]): Spoken | undefined {
	for (const [effect, re] of ZH) {
		const m = re.exec(name);
		if (m) return { effect, word: m[0] };
	}
	const at = (list: ReadonlySet<string>) => words.find((w) => list.has(w));
	const destroy = at(TASK_DESTROY);
	if (destroy) return { effect: "data_delete", word: destroy };
	const pay = at(PAY) ?? (words.includes("transfer") && words.some((w) => MONEY.test(w)) ? "transfer" : undefined);
	if (pay && !TASK_MAKE.has(words[0]!)) return { effect: "payment", word: pay };
	const send = at(TASK_SEND);
	if (send && !TASK_MAKE.has(words[0]!)) return { effect: "external_send", word: send };
	const release = at(RELEASE) ?? words.find((w) => w === "ship");
	// build:release 是出发布包，不是发布；build-and-deploy 是
	if (release && !/^(vendor|lang|stub|config|assets?):publish$/i.test(name) && !(release === "release" && words.some((w) => /^(build|bundle|assemble|compile|apk|binary|bin)$/.test(w)))) return { effect: "prod_deploy", word: release };
	return undefined;
}

const SOFT = set(`cache caches cached tmp temp temporary log logs file files dir dirs folder token tokens cookie cookies element node listener listeners timer timers session sessions lock locks artifact artifacts branch branches
	preview metric metrics heartbeat map set state toast modal key keys row rows column columns item items handler event events selection highlight buffer queue`);
/** 定时去删的话，这些也是存着的数据，不只是内存里的东西 */
const KEPT = set("log logs file files dir dirs folder session sessions token tokens row rows item items artifact artifacts");
const LOOKS = set("get calc calculate list is has should can find fetch load build format parse render count compute validate check test mock log on handle describe estimate preview use to from with assert expect");
const SEND_THING = set(`mail mails email emails sms message messages newsletter newsletters notification notifications notify push coupon coupons digest campaign campaigns invite reminder reminders marketing promo promos all
	users customers`);
const SEND_THING_ZH = /^(短信|邮件)$/;
/** 函数名、任务名里直说的动作。scheduled：写在定时任务里，删也算 */
export function identifierAct(name: string, scheduled: boolean): Spoken | undefined {
	const words = splitWords(name);
	if (words.length === 0 || LOOKS.has(words[0]!) || HARMLESS_ZH.test(name)) return undefined;
	for (const [effect, re] of ZH) {
		const m = effect === "prod_deploy" || effect === "data_delete" && !scheduled ? null : re.exec(name);
		if (m) return { effect, word: m[0] };
	}
	const pay = words.find((w) => PAY.has(w)) ?? (words.includes("transfer") && words.some((w) => MONEY.test(w)) ? "transfer" : undefined);
	if (pay) return { effect: "payment", word: pay };
	if (words.some((w) => w === "blast" || w === "broadcast") || words.some((w) => /^(send|deliver|notify|push|email|mail)$/.test(w)) && words.some((w) => w !== "push" && (SEND_THING.has(w) || SEND_THING_ZH.test(w))) && words.length > 1) return { effect: "external_send", word: "send" };
	if (scheduled && words.length > 1 && words.some((w) => TASK_DESTROY.has(w) || w === "expire" || w === "prune" || w === "clean") && !words.some((w) => SOFT.has(w) && !KEPT.has(w))) return { effect: "data_delete", word: words.find((w) => TASK_DESTROY.has(w)) ?? words[0]! };
	return undefined;
}
