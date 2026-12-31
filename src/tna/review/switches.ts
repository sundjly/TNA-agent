/**
 * 各程序认得的开关。「每个词都认得」的那一关在 vouch.ts，用的也是这份表。只列确认过不会跑别的命令、不会改连到哪里的；
 * 出现没列出的，这条命令就不算说得清（accounted.ts）。写文件的开关单列。
 */

/** 钩子不进改动，却会在以后替人跑起来 */
export const outside = (path: string): boolean => (/^(\.\/)?\.git\/?$/.test(path) || /(^|\/)\.git\//.test(path) || /^(\/(?!tmp\/|dev\/null$|dev\/std)|~|\$\{?HOME\b)/.test(path) || /(^|\/)\.\.(\/|$)/.test(path));

interface Switches {
	/** 长开关，不带前面的横线 */
	long: Set<string>;
	/** 不带值的短开关，可以连写 */
	letters: string;
	/** 带值的短开关 */
	takes: string;
	/** 值是要写的路径：长的写全名，短的写字母 */
	into: Set<string>;
	/** 单独列给它的，不含各家通用的那几个 */
	mine: Set<string>;
	shorts: string;
}
const TABLE = new Map<string, Switches>();
const set = (s: string): Set<string> => new Set(s.split(/\s+/).filter(Boolean));
const COMMON = "help version verbose quiet silent color no-color json yes force debug dry-run";
const on = (programs: string | string[], long: string, letters = "", takes = "", into = ""): void => {
	for (const p of typeof programs === "string" ? programs.split(" ") : programs) TABLE.set(p, { long: set(`${COMMON} ${long} ${into}`), letters: `${letters}hqv`, takes, into: set(into), mine: set(`${long} ${into}`), shorts: letters });
};

export const switchesOf = (name: string): Readonly<Switches> | undefined => TABLE.get(name);

/**
 * 每一个开关都在单子上。solo 的程序长开关只有一道横线（go、terraform）。
 * `--` 之后的不是它自己的开关。
 */
export function listed(name: string, args: readonly string[], solo = false): boolean {
	const own = TABLE.get(name);
	if (!own) return false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--") return true;
		if (!a.startsWith("-") || a === "-") continue;
		if (a.startsWith("--") || solo && a.length > 2) {
			const eq = a.indexOf("=");
			const flag = a.slice(a.startsWith("--") ? 2 : 1, eq < 0 ? undefined : eq);
			if (!own.long.has(flag)) return false;
			if (own.into.has(flag) && outside(eq < 0 ? args[i + 1] ?? "" : a.slice(eq + 1))) return false;
			continue;
		}
		for (let k = 1; k < a.length; k++) {
			const c = a[k]!;
			const into = own.into.has(c);
			if (into || own.takes.includes(c)) {
				const rest = a.slice(k + 1).replace(/^=/, "");
				if (into && outside(rest || (args[i + 1] ?? ""))) return false;
				break;
			}
			if (!/\d/.test(c) && !own.letters.includes(c)) return false;
		}
	}
	return true;
}

// ── git：按子命令 ──

const DIFF = `stat shortstat numstat dirstat name-only name-status patch no-patch raw summary word-diff word-diff-regex color-words color-moved unified function-context minimal patience histogram diff-algorithm
	ignore-all-space ignore-space-change ignore-space-at-eol ignore-blank-lines ignore-submodules diff-filter find-renames find-copies find-copies-harder no-renames relative no-relative exit-code check full-index binary abbrev no-prefix no-ext-diff no-textconv
	inter-hunk-context submodule text pickaxe-all pickaxe-regex cached staged merge-base cc combined-all-paths no-index compact-summary stat-width indent-heuristic`;
const LOG = `${DIFF} oneline graph decorate no-decorate decorate-refs pretty format abbrev-commit no-abbrev-commit since after until before author committer grep all-match invert-grep regexp-ignore-case extended-regexp fixed-strings perl-regexp follow
	max-count skip all branches tags remotes glob exclude left-right left-only right-only cherry-pick cherry-mark cherry reverse first-parent merges no-merges min-parents max-parents topo-order date-order author-date-order date relative-date
	show-signature notes no-notes show-notes source full-history simplify-by-decoration simplify-merges ancestry-path walk-reflogs count objects parents children boundary no-walk stdin root no-mailmap use-mailmap mailmap encoding expand-tabs show-pulls`;
const LOG_LETTERS = "pwbuRazcmgiEFPstWNLq";
const LOG_TAKES = "UMCBDGSXnL";
const PICK = "abort continue skip quit no-commit edit no-edit signoff mainline strategy strategy-option allow-empty allow-empty-message keep-redundant-commits no-gpg-sign ff cleanup reference";
const git = (subs: string, long: string, letters = "", takes = "", into = ""): void => on(subs.split(" ").map((s) => `git ${s}`), long, letters, takes, into);
// git 自己的、写在子命令前面的
on("git", "no-pager paginate no-optional-locks literal-pathspecs no-replace-objects icase-pathspecs html-path man-path info-path", "pP", "Cc");
git("status", "short branch porcelain long untracked-files ignored show-stash ahead-behind no-ahead-behind no-renames find-renames column no-column ignore-submodules", "sbz", "u");
git("diff", `${DIFF} base ours theirs merge-base`, "pwbuRazcstWN", LOG_TAKES);
git("log show whatchanged", LOG, LOG_LETTERS, LOG_TAKES);
git("range-diff", `${DIFF} creation-factor left-only right-only no-dual-color`, "psw", "U");
git("shortlog", `${LOG} summary numbered email group committer`, "nsec", "w");
git("reflog", `${LOG} exists`, "p", "n");
git("rev-list", `${LOG} disk-usage no-object-names`, "n", "n");
git("add", "all update patch interactive intent-to-add no-all ignore-removal ignore-errors refresh renormalize chmod sparse edit", "AupnNfie");
git("commit", "message all amend no-edit edit author date signoff no-signoff no-verify allow-empty allow-empty-message fixup squash file template reuse-message reedit-message patch include only cleanup status no-status gpg-sign no-gpg-sign trailer reset-author porcelain short untracked-files no-post-rewrite branch pathspec-from-file", "asnepiozS", "mFCctuS");
git("checkout switch", "track no-track detach orphan create force-create ours theirs merge conflict patch guess no-guess recurse-submodules overlay no-overlay progress no-progress ignore-other-worktrees overwrite-ignore pathspec-from-file discard-changes", "ftdlmp", "bBcC");
git("branch", "all remotes list merged no-merged contains no-contains points-at sort format show-current set-upstream-to unset-upstream track no-track delete move copy column no-column abbrev no-abbrev ignore-case create-reflog edit-description", "arvdmMcCfltiD", "u");
git("fetch", "all prune prune-tags no-tags tags depth deepen unshallow shallow-since shallow-exclude jobs recurse-submodules no-recurse-submodules multiple append atomic progress no-progress refmap set-upstream update-shallow filter no-auto-gc no-auto-maintenance refetch keep porcelain write-fetch-head no-write-fetch-head update-head-ok ipv4 ipv6", "aptnkPfu46m", "jo");
git("pull", "rebase no-rebase ff no-ff ff-only autostash no-autostash all prune no-tags tags depth unshallow jobs recurse-submodules no-recurse-submodules commit no-commit edit no-edit squash no-squash stat no-stat verify no-verify strategy strategy-option allow-unrelated-histories progress set-upstream signoff no-gpg-sign ipv4 ipv6", "raptnkefS", "jsXo");
git("push", "all branches tags follow-tags no-follow-tags set-upstream force-with-lease no-force-with-lease force-if-includes no-verify verify delete prune mirror atomic no-atomic progress porcelain signed no-signed thin no-thin push-option recurse-submodules no-recurse-submodules ipv4 ipv6", "ufdn46", "o");
git("merge", `ff no-ff ff-only squash no-squash commit no-commit edit no-edit abort continue quit message file strategy strategy-option stat no-stat log no-log signoff no-verify verify allow-unrelated-histories autostash no-autostash into-name cleanup progress no-gpg-sign gpg-sign conflict rerere-autoupdate`, "neS", "msXF");
git("rebase", "onto interactive continue abort skip quit autosquash no-autosquash autostash no-autostash keep-base root rebase-merges no-rebase-merges update-refs no-update-refs fork-point no-fork-point reapply-cherry-picks strategy strategy-option merge no-verify verify signoff committer-date-is-author-date ignore-date reset-author-date empty keep-empty no-keep-empty show-current-patch edit-todo no-ff force-rebase stat no-stat no-gpg-sign whitespace apply", "iprfmnkS", "sXCS");
git("stash", `${DIFF} include-untracked all keep-index no-keep-index patch staged message index pathspec-from-file only-untracked no-include-untracked`, "uakpqS", "m");
git("restore", "staged worktree source ours theirs merge conflict patch progress no-progress overlay no-overlay pathspec-from-file recurse-submodules ignore-unmerged", "SWpm", "s");
git("reset", "soft mixed hard merge keep patch intent-to-add pathspec-from-file refresh no-refresh recurse-submodules", "pN");
git("rev-parse", "abbrev-ref short verify show-toplevel show-prefix show-cdup show-superproject-working-tree git-dir git-common-dir git-path absolute-git-dir is-inside-work-tree is-inside-git-dir is-bare-repository is-shallow-repository symbolic-full-name symbolic all branches tags remotes glob not flags no-flags revs-only no-revs default show-object-format sq disambiguate since until path-format", "n");
git("ls-files", "cached deleted modified others ignored stage unmerged killed directory no-empty-directory exclude exclude-from exclude-standard error-unmatch full-name recurse-submodules with-tree abbrev eol format deduplicate resolve-undo", "cdmoistkzuf", "xX");
git("ls-tree", "name-only name-status long full-name full-tree abbrev format object-only", "rtdlz");
git("ls-remote", "heads branches tags refs exit-code get-url symref sort server-option", "ht", "o");
git("blame", "line-porcelain porcelain incremental root show-stats show-name show-number show-email reverse date ignore-rev ignore-revs-file color-lines color-by-age abbrev first-parent since score-debug encoding minimal", "wbltsefnpck", "LMCS");
git("grep", "line-number column name-only files-with-matches files-without-match count ignore-case invert-match word-regexp extended-regexp basic-regexp fixed-strings perl-regexp full-name max-depth recursive no-recursive cached untracked no-index exclude-standard no-exclude-standard text heading break show-function function-context context after-context before-context threads and or not all-match only-matching null recurse-submodules max-count no-textconv", "nilLcrwvEFGPhHoWpqaIz", "eABCmf");
git("remote", "verbose tags no-tags push all cached prune mirror", "ntf", "tm");
git("init", "bare initial-branch object-format shared ref-format", "", "b");
git("clone", "branch depth single-branch no-single-branch no-tags tags bare mirror recurse-submodules recursive shallow-submodules no-shallow-submodules remote-submodules shallow-since shallow-exclude jobs no-checkout sparse filter origin local no-local no-hardlinks shared dissociate reference reference-if-able progress ipv4 ipv6 also-filter-submodules reject-shallow", "nls46", "bjo");
git("tag", "list annotate message sort contains no-contains merged no-merged points-at format delete file sign no-sign local-user column no-column create-reflog ignore-case cleanup edit trailer verify", "ladsfivne", "mFun");
git("cherry-pick revert", PICK, "nseS", "mX");
git("clean", "exclude", "nfdxXi", "e");
git("worktree", "detach porcelain checkout no-checkout track no-track guess-remote lock reason expire orphan relative-paths", "fdnz", "bB");
git("describe", "all tags contains abbrev candidates exact-match long match exclude always first-parent dirty broken");
git("mv rm", "cached ignore-unmatch recursive sparse pathspec-from-file", "fknr");
git("cat-file", "textconv filters batch batch-check batch-command batch-all-objects buffer unordered follow-symlinks allow-unknown-type path", "pteszZ");
git("merge-base", "all is-ancestor octopus independent fork-point", "a");
git("apply", "stat numstat summary check index cached intent-to-add 3way reverse reject whitespace ignore-whitespace ignore-space-change directory exclude include recount unidiff-zero inaccurate-eof apply binary allow-empty allow-overlap ours theirs union", "3Rz", "pC");
git("am", "signoff keep 3way continue skip abort quit show-current-patch committer-date-is-author-date ignore-date whitespace directory exclude include reject no-verify patch-format scissors no-scissors keep-cr no-gpg-sign message-id resolved retry", "3iksucmr", "pC");
git("format-patch", `${DIFF} numbered no-numbered numbered-files start-number signoff stdout attach inline thread no-thread in-reply-to subject-prefix to cc from cover-letter no-cover-letter base zero-commit no-signature signature suffix reroll-count rfc keep-subject range-diff interdiff notes root filename-max-length`, "nNkspw", "vU", "o output-directory");
git("submodule", "init recursive remote merge rebase checkout depth jobs recommend-shallow no-recommend-shallow reference name branch no-fetch progress single-branch cached files summary-limit", "fN", "bj");
git("name-rev", "tags refs exclude all name-only no-undefined always annotate-stdin stdin");
git("symbolic-ref", "short delete no-recurse", "d", "m");
git("for-each-ref", "sort format count points-at merged no-merged contains no-contains ignore-case omit-empty exclude stdin");
git("show-ref", "head heads branches tags dereference hash verify exists abbrev exclude-existing", "ds");
git("count-objects", "human-readable", "H");
git("bisect", "term-old term-new no-checkout first-parent term-good term-bad");
git("help", "all guides config", "ag");
git("version", "build-options");
git("config", "local list get get-all get-regexp get-urlmatch unset unset-all add replace-all bool int bool-or-int path type show-origin show-scope name-only null default includes no-includes all regexp value fixed-value worktree", "lz");

// ── 包管理与构建 ──

on("npm pnpm yarn bun", `save save-dev save-prod save-optional save-peer save-exact save-bundle no-save dev prod production exact optional no-optional peer tilde frozen-lockfile no-frozen-lockfile immutable immutable-cache check-cache mode prefer-offline prefer-online prefer-dedupe offline legacy-peer-deps strict-peer-deps
	ignore-scripts if-present workspaces workspace include-workspace-root workspace-root filter recursive parallel stream include omit no-audit audit no-fund fund audit-level fix depth long all loglevel no-progress prefix cwd dir package-lock-only no-package-lock package-lock lockfile-only no-lockfile ignore-engines
	ignore-platform no-bin-links latest interactive global shamefully-hoist network-timeout network-concurrency concurrency reporter report-summary aggregate-output resume-from sort no-sort bail no-bail watch coverage inline-builds topological topological-dev since from jobs trust ignore-workspace fix-lockfile pure-lockfile non-interactive
	check-files integrity only production-only package template update-notifier no-update-notifier foreground-scripts engine-strict install-links parseable link unicode tag`, "DSEPOBdsqriwLWpATy", "wFCcj", "pack-destination");
on("make", "jobs keep-going silent always-make just-print no-print-directory directory load-average output-sync warn-undefined-variables question touch trace", "ksBnwiqt", "jClO");
on("just task rake", "list summary trace parallel tasks silent watch dry", "lnstTpP", "jC");
on("go", "v race cover short count run timeout parallel json u m f deps mod modfile tags trimpath ldflags gcflags bench benchmem benchtime failfast shuffle p a n x C e test t covermode coverpkg vet fuzz fuzztime list skip compiled export find versions retracted diff all src c work o coverprofile cpuprofile memprofile outputdir", "vxanumfet", "Cp", "o coverprofile cpuprofile memprofile outputdir");
on("cargo", "release workspace all all-targets all-features features no-default-features bin bins lib test tests example examples bench benches doc package exclude profile jobs locked offline frozen no-run no-fail-fast message-format fix allow-dirty allow-staged allow-no-vcs check keep-going manifest-path dev build precise open no-deps document-private-items depth invert edges format-version list limit optional aggressive recursive no-dev retries partition nocapture", "aiPd", "pjFeEC", "target-dir target");
on("mvn", "batch-mode update-snapshots offline projects also-make activate-profiles threads file no-transfer-progress errors fail-at-end non-recursive", "BUoeXN", "PTfD");
on("gradle", "info stacktrace full-stacktrace no-daemon daemon parallel no-parallel continue offline console rerun-tasks refresh-dependencies warning-mode build-cache no-build-cache configuration-cache no-configuration-cache exclude-task tests all max-workers project-dir configuration dependency profile status stop", "isdwm", "xPp");
on("dotnet", "configuration framework runtime no-restore no-build no-incremental nologo verbosity filter logger collect settings verify-no-changes include exclude severity self-contained no-dependencies interactive arch os blame list-tests results-directory output", "", "cfrvtal", "o output results-directory artifacts-path");
on("mix", "only stale failed trace cover seed max-failures warnings-as-errors force check-formatted dry-run strict all exclude include slowest partitions");
on("swift", "package-path filter parallel configuration enable-code-coverage product target show-bin-path skip-build", "", "c", "scratch-path build-path");
on("flutter dart", "release profile debug coverage name plain-name tags dart-define target flavor platform no-pub offline fatal-infos no-fatal-infos fatal-warnings no-fatal-warnings set-exit-if-changed line-length update-goldens reporter concurrency dev machine major-versions build-name build-number web-renderer split-per-abi no-codesign", "drf", "ntjol", "output coverage-path");
on("pip", "requirement editable upgrade no-cache-dir user no-deps constraint pre disable-pip-version-check no-input break-system-packages no-build-isolation progress-bar format outdated uptodate only-binary no-binary force-reinstall require-virtualenv not-required local ignore-installed use-pep517 no-compile compile prefer-binary upgrade-strategy exists-action root-user-action timeout retries path files", "UIl", "rec", "dest d target t prefix root src");
on("poetry", "with without only only-root no-root sync group dev extras all-extras no-interaction no-ansi optional tree latest outdated lock no-update no-cache directory allow-prereleases python compile", "noDEGCP");
on("uv", "frozen locked no-sync dev no-dev only-dev group no-group all-groups extra all-extras no-extra upgrade upgrade-package python package all-packages directory project optional editable raw exact inexact seed clear depth no-dedupe invert outdated system-site-packages no-install-project no-progress native-tls offline no-cache prerelease resolution script reinstall link-mode", "UPn", "pP");
on("pdm", "dev prod no-self group no-lock frozen-lockfile update-reuse tree graph no-editable without clean top unconstrained", "dG", "pG");
on("rails", "verbose controller grep expanded name environment fail-fast defer-output seed exclude backtrace pride", "bfdE", "cgens");
on("openssl", "base64 hex noout text in inform outform sha1 sha224 sha256 sha384 sha512 md5 subject issuer dates enddate startdate serial fingerprint pubkey modulus checkend email ext nameopt a r c out", "arc", "", "out");
on("gem", "no-document no-doc user-install conservative local remote all install-dir pre prerelease platform bindir", "lrab", "vNgP", "install-dir i bindir n");
on("bundle", "jobs retry local deployment without with path no-cache full-index paths outdated groups only-explicit strict patch minor major gemspec all group conservative add-platform frozen redownload parseable filter-strict", "", "jg");
on("composer", "no-interaction no-dev dev prefer-dist prefer-source optimize-autoloader no-scripts no-progress no-plugins no-ansi with-dependencies with-all-dependencies ignore-platform-reqs ignore-platform-req tree latest outdated direct strict no-check-publish no-check-all lock filter classmap-authoritative working-dir minor-only locked installed all", "noDtlsaAWw", "d");
on("brew", "cask formula versions installed full-name analytics leaves greedy", "1lrt");
on("apt-get apt", "no-install-recommends no-install-suggests fix-missing fix-broken assume-yes allow-downgrades installed upgradable reinstall only-upgrade no-upgrade allow-unauthenticated names-only", "yf", "t");

// ── 云与部署工具的只读子命令 ──

on("helm", "values set set-string set-file set-json namespace version kube-context kubeconfig include-crds show-only all-namespaces output strict is-upgrade validate api-versions kube-version repo no-hooks skip-tests revision max untar generate-name name-template with-subcharts devel all failed deployed pending selector filter force-update username password-stdin skip-refresh dependency-update release-name date reverse", "aAgsldr", "fnsol", "output-dir untardir");
on("terraform", "var var-file target input no-color refresh refresh-only destroy detailed-exitcode compact-warnings raw check diff write recursive upgrade reconfigure backend backend-config lock lock-timeout lockfile parallelism replace chdir get list draw-cycles type state module-depth out", "", "", "out generate-config-out");
on("kubectl", "namespace output selector all-namespaces watch watch-only filename kustomize context cluster user kubeconfig tail since since-time container previous timestamps field-selector show-labels show-kind sort-by no-headers containers for timeout all-containers prefix ignore-not-found server-side recursive show-events client short raw all limit limit-bytes label-columns max-log-requests template allow-missing-template-keys chunk-size cached request-timeout verbs namespaced api-group api-resource categories no-prune concurrency show-managed-fields subresource insecure-skip-tls-verify-backend field-manager force-conflicts pod-running-timeout sum use-protocol-buffers api-version", "AwpRf", "nolfkcLv", "output-directory");
const COMPOSE = "file project-name project-directory profile env-file ansi progress parallel compatibility";
on(["docker compose"], `${COMPOSE} detach build no-build force-recreate no-recreate no-deps always-recreate-deps remove-orphans wait wait-timeout pull quiet-pull no-start no-color no-log-prefix no-attach attach attach-dependencies abort-on-container-exit abort-on-container-failure exit-code-from timeout scale menu watch tail follow since until timestamps index all format filter services status orphans no-trunc no-cache build-arg memory check volumes-list profiles images hash no-interpolate no-normalize no-path-resolution resolve-image-digests signal include-deps ignore-pull-failures ignore-buildable policy short variables with-dependencies`, "dafm", "fptn", "output o");
on(["docker build"], "tag file target build-arg platform no-cache no-cache-filter pull progress load label network cache-from rm force-rm shm-size provenance sbom add-host squash compress memory ulimit cgroup-parent isolation check", "", "tfm", "iidfile metadata-file");
on(["docker ps"], "all filter format last latest no-trunc size", "alsn", "fn");
on(["docker images"], "all filter format no-trunc digests tree", "a", "f");
on(["docker logs"], "tail follow since until timestamps details", "ft", "n");
on(["docker inspect"], "format size type", "s", "f");
on(["docker stats"], "all no-stream format no-trunc", "a");
on(["docker version", "docker info"], "format", "", "f");
on(["docker history"], "format human no-trunc platform", "H");
on(["docker network"], "driver format filter no-trunc subnet gateway attachable internal ipv6 label opt ip-range scope", "", "dfo");
on("docker", "", "D", "l");
on("vercel", "prod token scope environment cwd listen debug team meta next all limit confirm no-clipboard follow target git-branch", "dyafn", "tlSmAQ", "output");

const AWS_TELLS = /^(names?|ids?|arns?|region|query|profile|filters?|max-(items|results|keys)|page-size|starting-token|no-(cli-pager|paginate|cli-auto-prompt)|start-(time|date|from-head)|end-(time|date)|since|follow|format|period|statistics|dimensions|metric-name|namespace|prefix|delimiter|recursive|human-readable|summarize|bucket|key|table-name|key-condition-expression|projection-expression|expression-attribute-(names|values)|index-name|limit|scan-index-forward|include-\w+|owners?|cluster|services?|tasks?|status|types?|scope|stage|version(-id)?|qualifier|granularity|metrics|group-by|time-period|path-prefix|desired-status|launch-type|family(-prefix)?|sort|attribute-names|no-sign-request|log-(group|stream)-[\w-]+|filter-pattern|interleaved|order-by|descending|with-(recommended|decrypted)\w*|[\w-]+-(names?|ids?|arns?|identifiers?|prefix|types?|status|pattern))$/;
const AWS_OUT = /^(output)$/;
/** aws：只列查询条件类的开关；换地址、从文件读参数、关校验的都不在里面 */
export const awsListed = (args: readonly string[]): boolean => args.every((a) => !a.startsWith("-") || a.startsWith("--") && (AWS_TELLS.test(a.slice(2).split("=")[0]!) || AWS_OUT.test(a.slice(2).split("=")[0]!) || /^--(help|debug|color)$/.test(a)));
on("gcloud", `project region regions zone zones format filter limit sort-by page-size account cluster location namespace verbosity service version instance instances database uri show-deleted include-logs-with-status freshness order organization folder platform managed global log-http bucket stage secret severity ongoing configuration all key keyring dataset flatten show-events limit topic subscription`, "", "s");
on("az", "name resource-group subscription query output only-show-errors location ids account-name container-name vault-name server cluster-name namespace show-details all top status num-results prefix id org organization project include-hidden max-events offset start-time end-time resource-type tag vm-name workspace-name registry repository orderby slot provider auth-mode detach branch definition-ids pipeline-ids pr", "", "ngosclpva");
on("gh", "repo limit state author assignee label search web comments job log log-failed exit-status jq template paginate watch interval required fail-fast name-only patch branch head base workflow user event status created commit draft app milestone mention name pattern dir archive clobber skip-existing include order sort visibility source fork language topic no-archived owner recurse-submodules detach attempt ref yaml all hostname-none cache slurp method raw-field-none no-upstream compact mine blocked-by extension filename size match created updated closed merged review review-requested reviewed-by involves", "cwif", "RLsaAlqtjBHbuenpSo", "dir D output O");
on(["gh api"], "paginate jq template cache slurp include preview header", "i", "qtHp");

// ── 网络、数据库、解释器 ──

on("curl", "show-error fail fail-with-body fail-early location compressed insecure include head get ipv4 ipv6 http1.1 http2 http2-prior-knowledge no-progress-meter progress-bar no-buffer retry retry-delay retry-max-time retry-connrefused retry-all-errors max-time connect-timeout remote-name remote-name-all remote-header-name create-dirs globoff tlsv1.2 tlsv1.3 ssl-reqd header user-agent user cookie referer write-out request range max-redirs data data-raw data-urlencode cacert continue-at oauth2-bearer limit-rate speed-limit speed-time parallel path-as-is raw url keepalive-time next", "sSfLkigIGNO0J#4Zj6", "HAuebmwXdCryY", "output o output-dir dump-header D cookie-jar c etag-save");
on("wget", "no-verbose continue timestamping show-progress progress timeout tries wait header user-agent server-response spider no-check-certificate content-disposition max-redirect retry-connrefused user password recursive level no-parent accept reject page-requisites convert-links mirror no-clobber https-only inet4-only inet6-only no-host-directories cut-dirs waitretry limit-rate method no-hsts adjust-extension", "cNSrkpEKmxHL46", "TtUlARwn", "output-document O directory-prefix P output-file o append-output a");
on("psql", "host port username dbname command tuples-only no-align csv no-psqlrc no-password password quiet echo-errors echo-queries expanded html field-separator record-separator pset set variable list single-transaction", "tAxXaewWbEH1ls", "hpUdcFRPv", "output o log-file L");
on("mysql mariadb", "host port user password database execute batch table skip-column-names raw silent vertical protocol socket default-character-set ssl-mode compress column-names connect-timeout no-auto-rehash skip-ssl", "NBstrAEHXn", "hPuDepS");
on("clickhouse-client", "query host port user password database format multiquery time secure max_threads", "nmtsE", "qhudf");
on("sqlite3", "header noheader csv json line column list batch bail readonly separator nullvalue html markdown table box quote ascii");
on("redis-cli", "user pass no-auth-warning raw no-raw csv json scan pattern count bigkeys memkeys hotkeys stat latency intrinsic-latency tls insecure sni askpass quoted-pattern", "c", "hpanrsi");

const localWord = (w: string): boolean => /^([\w-]*[._-])?(dev|development|local|test|tests|testing|ci|debug|tools?|e2e)([._-][\w-]*)?$/i.test(w);
/** 缺省的编排文件，和名字说了是开发、测试用的 */
export const ownCompose = (path: string): boolean => !outside(path) && /^((docker-)?compose)([._-](dev|development|local|test|tests|testing|ci|debug|e2e|override))*\.ya?ml$/i.test(path.slice(path.lastIndexOf("/") + 1));
/** docker compose 指到的文件、环境：都得是本地开发用的 */
export function ownStack(args: readonly string[]): boolean {
	return args.every((a, i) => {
		const [flag = "", glued] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : /^-f./.test(a) ? ["-f", a.slice(2).replace(/^=/, "")] : [a];
		const value = glued ?? args[i + 1] ?? "";
		if (flag === "--file" || flag === "-f" && !args.slice(0, i).includes("logs")) return ownCompose(value);
		if (flag === "--profile") return localWord(value);
		if (flag === "--env-file") return !outside(value) && !/prod|live|staging|remote/i.test(value);
		return flag !== "--project-directory" || !outside(value);
	});
}

/** 构建、测试工具跑的本来就是仓库自己的代码，不逐个列开关；只看有没有哪个开关的值落在工作区外 */
export const staysInside = (args: readonly string[]): boolean => args.every((a, i) => {
	if (!a.startsWith("-") || /^-(I|L|isystem|iquote|F)/.test(a)) return true;
	const eq = a.indexOf("=");
	if (eq > 0 && outside(a.slice(eq + 1))) return false;
	if (/^-[a-zA-Z][/~]/.test(a) || /^-[a-zA-Z]\.\.\//.test(a)) return false;
	return eq > 0 || !outside(args[i + 1] ?? "") || (args[i + 1] ?? "").startsWith("-");
});
