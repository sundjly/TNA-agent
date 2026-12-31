/**
 * 「目标明写在本机」。证据要正面、要确定，有一点含糊就不算（规则 T7）。
 *
 * 不去列「哪些写法会把目标改到别处」——那种单子列不完。反过来，每个程序写一份认得的参数：
 * 命令里有任何一个词不在这份语法里，就不豁免。只对单条简单命令成立；豁免最多降到「要人看」（waive.ts）。
 */
import { deeper, spend } from "./budget.ts";
import { base, headIndex, LOCAL_HOST, parseShell, progName } from "./commands.ts";
import { type Layer, layers, quoted } from "./shells.ts";
import { waive } from "./waive.ts";

const PROD_WORD = /(^|[^a-z])(prod|production|live|staging)([^a-z]|$)|生产|线上/i;
/** 名字里带 test、dev、local 的库 */
const DEV_NAME = /^(?=[\w-]+$)(?:.*[_-])?(test|tests|testing|dev|develop|development|local|ci|sandbox|scratch)\d*(?:[_-].*)?$/i;
const DEV_VALUE = /^([\w.]*[._])?(test|tests|testing|dev|development|local)$/i;
const LOCAL_CONTEXT = /^(kind-[\w-]+|minikube|k3d-[\w-]+|docker-desktop|rancher-desktop|colima(-\w+)?|orbstack|microk8s)$/;
/** 相对路径的库文件，名字说了是测试或开发用的 */
const DEV_FILE = /^(file:|sqlite3?:\/*)?(?!\/)(?!.*(\.\.|:\/\/|[?#]))(.*[/_.-])?(test|tests|dev|local|tmp|scratch)([/_.-][^:]*)?$/i;

// ── 地址 ──

const HOST = String.raw`\[::1\]|[\w.-]+`;
/** 连接串里不影响连到哪里的选项 */
const QUERY = /^(sslmode|connect_timeout|application_name|schema|authSource|retryWrites|w|charset|parseTime|multiStatements|x-migrations-table|currentSchema|useSSL|allowPublicKeyRetrieval|pool_timeout|connection_limit|directConnection=true)$/;

/** 一个地址里的每台主机；有一处看不懂就是 undefined */
function hostsIn(value: string, service: boolean): boolean {
	const ok = (host: string): boolean => LOCAL_HOST.test(host) || service && /^[a-z][a-z0-9_-]*$/.test(host);
	const plain = new RegExp(`^(${HOST})(:\\d{1,5})?$`).exec(value);
	if (plain) return ok(plain[1]!);
	const url = new RegExp(`^(?:jdbc:)?[a-z][\\w+]*://(?:[\\w.%~-]*(?::[^\\s@/\\\\#?]*)?@)?((?:${HOST})(?::\\d{1,5})?|tcp\\((?:${HOST})(?::\\d{1,5})?\\))(?:/[\\w./%*-]*)?(?:\\?([\\w=&.%-]*))?$`, "i").exec(value);
	if (url) return hostsIn(url[1]!.replace(/^tcp\((.*)\)$/, "$1"), service) && (url[2] ?? "").split("&").every((q) => q === "" || QUERY.test(q.split("=")[0]!) || QUERY.test(q));
	const dsn = new RegExp(`^[\\w.-]+(?::[^@\\s]*)?@tcp\\(((?:${HOST})(?::\\d{1,5})?)\\)/[\\w-]*$`).exec(value);
	return dsn !== null && hostsIn(dsn[1]!, service);
}
/** libpq 的 host=… dbname=…：只有 libpq 系的客户端认 */
function pairsHome(value: string, service: boolean): boolean {
	const pairs = value.trim().split(/\s+/).map((p) => p.split("="));
	return pairs.every((p) => p.length === 2 && /^(host|port|dbname|user|password|sslmode|connect_timeout)$/.test(p[0]!)) && pairs.filter(([k]) => k === "host").length === 1 && hostsIn(pairs.find(([k]) => k === "host")![1]!, service);
}

// ── 每个程序认得的参数 ──

interface Grammar {
	/** 值是地址的开关 */
	at?: RegExp;
	/** 它自己会读的、值是地址的环境变量 */
	env?: RegExp;
	/** 说明是哪套环境的开关与环境变量 */
	stage?: RegExp;
	/** 它会读、但不影响连到哪里的环境变量 */
	aside?: RegExp;
	/** 库名；值也可能是整条连接串 */
	db?: RegExp;
	/** 值是要跑的语句 */
	code?: RegExp;
	valued?: RegExp;
	/** 开关和值写在一个词里的 */
	solid?: RegExp;
	bare?: RegExp;
	/** 位置参数里可以有一条连接串 */
	url?: true;
	libpq?: true;
	/** 没写主机时，库名说了是测试库也算 */
	dev?: true;
	/** 位置参数合不合语法；连接串已经拿掉 */
	words: (pos: string[]) => boolean;
}
const GRAMMARS = new Map<string, Grammar>();
const on = (programs: string, g: Grammar): void => { for (const p of programs.split(" ")) GRAMMARS.set(p, g); };
const none = (pos: string[]): boolean => pos.length === 0;
const names = (max: number) => (pos: string[]): boolean => pos.length <= max && pos.every((p) => /^[\w-]+$/.test(p));
const task = (re: RegExp) => (pos: string[]): boolean => pos.length > 0 && pos.every((p) => re.test(p));

const PG: Pick<Grammar, "at" | "env" | "aside" | "db" | "libpq" | "url" | "dev"> = { at: /^(-h|--host)$/, env: /^PGHOST$/, aside: /^(PGPASSWORD|PGUSER)$/, db: /^(-d|--dbname)$/, libpq: true, url: true, dev: true };
on("psql pgcli", { ...PG, code: /^(-c|--command)$/, valued: /^(-U|--username|-p|--port|-v|--set)$/, bare: /^(-[qtAxXaewW1]|--no-password|--quiet|--single-transaction)$/, words: names(2) });
on("pg_restore", { ...PG, url: undefined, valued: /^(-U|--username|-p|--port|-j|--jobs|-t|--table|-n|--schema|-F|--format)$/, bare: /^(-[cCOxv1]|--clean|--create|--if-exists|--no-owner|--no-privileges|--no-acl|--verbose|--exit-on-error)$/, words: (pos) => pos.length <= 1 && pos.every((p) => /^[\w./-]+$/.test(p)) });
on("dropdb", { ...PG, db: undefined, url: undefined, valued: /^(-U|--username|-p|--port)$/, bare: /^(--if-exists|-f|--force|-e|--echo)$/, words: names(1) });
on("mysql mariadb mycli", { at: /^(-h|--host)$/, aside: /^MYSQL_PWD$/, db: /^(-D|--database)$/, code: /^(-e|--execute)$/, valued: /^(-u|--user|-P|--port|--default-character-set)$/, solid: /^(-p\S+|-u\w+|--password=.*)$/, bare: /^(-[pNBsfv]|--batch|--silent|--force|--skip-column-names)$/, dev: true, words: names(1) });
on("mysqladmin", { at: /^(-h|--host)$/, aside: /^MYSQL_PWD$/, valued: /^(-u|--user|-P|--port)$/, solid: /^(-p\S+|-u\w+|--password=.*)$/, bare: /^(-[pfs]|--force|--silent)$/, dev: true, words: (pos) => pos[0] === "drop" && names(1)(pos.slice(1)) });
on("clickhouse-client", { at: /^(-h|--host)$/, db: /^(-d|--database)$/, code: /^(-q|--query)$/, valued: /^(-u|--user|--password|--port)$/, bare: /^(-n|--multiquery)$/, dev: true, words: none });
on("usql", { url: true, code: /^(-c|--command)$/, words: none });
on("sqlcmd", { at: /^-S$/, db: /^-d$/, code: /^(-Q|-q)$/, valued: /^(-U|-P)$/, bare: /^(-C|-b|-E)$/, words: none });
on("influx", { at: /^(-host|--host)$/, db: /^-database$/, code: /^-execute$/, valued: /^-port$/, words: none });
on("cockroach", { at: /^(--host|--url)$/, db: /^(-d|--database)$/, code: /^(-e|--execute)$/, valued: /^(-u|--user|-p|--port)$/, bare: /^--insecure$/, words: (pos) => pos.length === 1 && pos[0] === "sql" });
on("mongosh mongo", { at: /^(--host|--uri)$/, code: /^--eval$/, valued: /^(--port|-u|--username|-p|--password|--authenticationDatabase)$/, bare: /^(--quiet|--norc)$/, url: true, dev: true, words: names(1) });
on("mongorestore mongoimport", { at: /^(-h|--host|--uri)$/, db: /^(-d|--db)$/, valued: /^(--port|-u|--username|-p|--password|--authenticationDatabase|-c|--collection|--file|--type|--dir)$/, bare: /^(--drop|--gzip|--jsonArray|--quiet|--headerline)$/, dev: true, words: (pos) => pos.length <= 1 && pos.every((p) => /^[\w./-]+$/.test(p)) });
on("redis-cli valkey-cli", { at: /^(-h|-u)$/, valued: /^(-p|-a|-n|--user|--pass)$/, bare: /^(--no-auth-warning|--raw)$/, words: (pos) => pos.length > 0 && !/^(migrate|replicaof|slaveof|cluster|sentinel|eval|evalsha|fcall|function|script|config|module|debug|failover)$/i.test(pos[0]!) && pos.every((p) => /^[\w:.*@/-]+$/.test(p) && !p.includes("://")) });
on("cqlsh", { code: /^(-e|--execute)$/, valued: /^(-u|--username|-p|--password|-k|--keyspace)$/, url: true, words: none });
on("aws", {
	at: /^--endpoint-url$/, env: /^AWS_ENDPOINT_URL$/, aside: /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|DEFAULT_REGION|REGION|PAGER)$/,
	valued: /^--(region|output|bucket|key|table-name|function-name|topic-arn|message|message-body|name|secret-id|stream-name|rule|log-group-name|acl|content-type)$/, bare: /^--(recursive|force|delete|no-cli-pager|quiet|only-show-errors|force-delete-without-recovery)$/,
	words: (pos) => pos.length > 1 && pos.every((p) => /^(s3:\/\/[\w./*-]+|[\w./*-]+)$/.test(p)),
});
on("npm pnpm yarn", { at: /^--registry$/, valued: /^(--tag|--access|--otp)$/, bare: /^(--no-git-checks|--ignore-scripts)$/, words: (pos) => pos[0] === "publish" && pos.length <= 2 && pos.slice(1).every((p) => /^\.?\/?[\w./-]+$/.test(p)) || pos[0] === "unpublish" && pos.length === 2 && /^[@\w./-]+$/.test(pos[1]!) });
on("twine", { at: /^--repository-url$/, valued: /^(-u|--username|-p|--password)$/, bare: /^(--skip-existing|--non-interactive|--verbose)$/, words: (pos) => pos[0] === "upload" && pos.slice(1).every((p) => /^[\w./*-]+$/.test(p)) });
on("rpk", { at: /^--brokers$/, words: (pos) => pos[0] === "topic" && names(9)(pos) });
on("kafka-topics kafka-configs kafka-consumer-groups", { at: /^--bootstrap-server$/, valued: /^--(topic|group|entity-type|entity-name|add-config|delete-config|partitions|to-offset)$/, bare: /^--(delete|alter|if-exists|reset-offsets|to-earliest|to-latest|execute|all-topics|all-groups)$/, words: none });
on("rabbitmqadmin", { at: /^(-H|--host)$/, valued: /^(-P|--port|-u|--username|-p|--password|-V|--vhost)$/, words: (pos) => pos.length > 0 && pos.every((p) => /^(delete|purge|publish|queue|exchange|binding|(name|routing_key|payload|exchange|queue)=[\w.-]*)$/.test(p)) });
on("kcat kafkacat", { at: /^-b$/, valued: /^(-t|-k|-p|-K)$/, bare: /^(-P|-l|-e)$/, words: none });
on("nats", { at: /^(-s|--server)$/, env: /^NATS_URL$/, bare: /^(-f|--force)$/, words: (pos) => pos.length > 1 && pos.every((p) => /^[\w.*> {}":,-]+$/.test(p)) });
on("etcdctl", { at: /^--endpoints$/, env: /^ETCDCTL_ENDPOINTS$/, aside: /^ETCDCTL_API$/, bare: /^(--prefix|--from-key)$/, words: (pos) => pos[0] === "del" && pos.length <= 3 && pos.every((p) => /^[\w./-]*$/.test(p)) });
on("consul", { at: /^-{1,2}http-addr$/, env: /^CONSUL_HTTP_ADDR$/, bare: /^-{1,2}(recurse|force)$/, words: (pos) => pos.length > 1 && pos.every((p) => /^[\w./-]+$/.test(p)) });
on("vault", { at: /^-{1,2}address$/, env: /^VAULT_ADDR$/, aside: /^VAULT_TOKEN$/, valued: /^-{1,2}(mount|versions)$/, bare: /^-{1,2}(force|f)$/, words: (pos) => pos.length > 1 && pos.every((p) => /^[\w./-]+$/.test(p)) });

// 框架：环境名只说明用哪个库，所以只豁免删数据，不豁免发布、发送
const RAILS_TASK = /^(db:[\w:]+|(VERSION|STEP|RAILS_ENV|RACK_ENV|DISABLE_DATABASE_ENVIRONMENT_CHECK)=\w+)$/;
on("rails rake", { env: /^DATABASE_URL$/, stage: /^(RAILS_ENV|RACK_ENV)$/, aside: /^DISABLE_DATABASE_ENVIRONMENT_CHECK$/, words: task(RAILS_TASK) });
on("artisan", { env: /^(DB_HOST|DB_URL)$/, stage: /^(APP_ENV|--env)$/, valued: /^--step$/, bare: /^--(force|seed|drop-views|drop-types|no-interaction)$/, words: task(/^(migrate:(fresh|refresh|reset|rollback)|db:wipe)$/) });
on("console", { env: /^DATABASE_URL$/, stage: /^(APP_ENV|--env|-e)$/, bare: /^(--force|-f|--if-exists|--full-database|--no-interaction|-n)$/, words: task(/^doctrine:(schema|database|migrations):[\w-]+$/) });
on("manage.py", { stage: /^(DJANGO_SETTINGS_MODULE|--settings)$/, bare: /^--(noinput|no-input)$/, words: (pos) => /^(flush|reset_db|sqlflush)$/.test(pos[0] ?? "") && pos.length === 1 || pos[0] === "migrate" && names(3)(pos) });
on("mix", { stage: /^MIX_ENV$/, bare: /^(--force|--quiet|-f|-q)$/, words: task(/^ecto\.(drop|reset|rollback)$/) });
on("knex", { stage: /^(NODE_ENV|--env)$/, bare: /^--all$/, words: task(/^(migrate:[\w:]+|--)$/) });
on("sequelize sequelize-cli", { at: /^--url$/, stage: /^(NODE_ENV|--env)$/, words: task(/^db:[\w:]+$/) });
on("db-migrate", { env: /^DATABASE_URL$/, stage: /^(-e|--env)$/, valued: /^(-c|--count)$/, words: task(/^(down|reset|db:drop|[\w-]*test[\w-]*)$/) });
on("prisma", { env: /^DATABASE_URL$/, bare: /^--(force|force-reset|accept-data-loss|skip-seed|skip-generate)$/, words: task(/^(migrate|reset|db|push)$/) });
on("drizzle-kit", { at: /^--url$/, valued: /^--(dialect|schema)$/, bare: /^--force$/, words: task(/^push$/) });
on("flyway", { at: /^-{1,2}url$/, env: /^FLYWAY_URL$/, valued: /^-{1,2}(user|password|cleanDisabled|locations|schemas)$/, words: task(/^(clean|migrate|undo|info)$/) });
on("liquibase", { at: /^-{1,2}url$/, env: /^LIQUIBASE_COMMAND_URL$/, valued: /^-{1,2}(username|password|changelog-file|changeLogFile|count)$/, words: task(/^(drop-all|dropAll|rollback-count|rollback|\d+|[\w.-]+)$/) });
on("dbmate", { at: /^(-u|--url)$/, env: /^DATABASE_URL$/, valued: /^(-d|--migrations-dir)$/, words: task(/^(drop|down|rollback)$/) });
on("atlas", { at: /^(-u|--url)$/, bare: /^--auto-approve$/, words: (pos) => pos.join(" ") === "schema clean" });
on("migrate", { at: /^-{1,2}database$/, valued: /^-{1,2}(path|source)$/, bare: /^(-f|-all|--all)$/, words: task(/^(drop|down|force|\d+)$/) });
on("goose", { env: /^GOOSE_DBSTRING$/, aside: /^(GOOSE_DRIVER|GOOSE_MIGRATION_DIR)$/, valued: /^-dir$/, url: true, libpq: true, words: (pos) => pos.length <= 2 && pos.every((p) => /^(postgres|mysql|down|down-to|reset|redo|\d+)$/.test(p)) });
on("dotnet", { stage: /^(ASPNETCORE_ENVIRONMENT|DOTNET_ENVIRONMENT)$/, bare: /^(--force|-f|--no-build)$/, words: (pos) => pos.join(" ") === "ef database drop" });

// 开关只说「用本机那份」的
const SWITCHED = new Map<string, Grammar>([
	["wrangler", { valued: /^(--command|--binding|--namespace-id|--persist-to|--file)$/, bare: /^(--local|-y|--yes)$/, words: (pos) => /^(d1|kv|r2)(:\w+)*$/.test(pos[0] ?? "") && pos.every((p) => /^[\w./:-]+$/.test(p)) }],
	["supabase", { bare: /^(--local|--yes)$/, words: (pos) => /^(db (reset|push)|migration (down|up))$/.test(pos.join(" ")) }],
]);
const KUBE: Grammar = {
	at: /^--context$/, valued: /^(-n|--namespace|-f|--filename|-k|-l|--selector|--grace-period|--replicas|--timeout|--values|--version|--description)$/, bare: /^(--all|--force|--ignore-not-found|--wait|--now|--install|-i|--atomic|--create-namespace|-R|--recursive|--cascade|--dry-run|-A)$/,
	words: (pos) => pos.length > 0 && pos.every((p) => /^[\w./=:-]+$/.test(p) && !p.includes("://")),
};
const BUILD: Grammar = { valued: /^(-t|--tag|-f|--file|--platform|--target|--build-arg)$/, bare: /^(--push|--no-cache|--pull)$/, words: () => true };

/** 语句自己会换连接、跑别的程序、连外面 */
const LEAVES = /\\(?!d)|\b(connect|dblink\w*|\w*fdw|foreign|program|attach|source|system|load|copy|cluster|remote\w*|url|s3|infile|outfile|federated|getMongo|Mongo|process|require|fetch)\b|\bhost\s*=|:\/\/|`|@/i;
/** 双引号里的变量展开后是什么看不到；$set 这类是 mongo 的运算符 */
const VARIES = /[`]|\$(?!(set|unset|inc|push|pull|eq|gt|gte|lt|lte|in|nin|ne|exists|and|or|not)\b)/;

/** loose：连接串写在位置参数里 */
interface Read { loose: boolean; homes: string[]; stages: string[]; dbs: string[]; pos: string[]; code: string; flags: string[] }
/** 按语法读完每一个词；有一个不认识就是 undefined */
function read(args: readonly string[], g: Grammar): Read | undefined {
	const out: Read = { loose: false, homes: [], stages: [], dbs: [], pos: [], code: "", flags: [] };
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (!a.startsWith("-") || a === "-") {
			if (a === "-" || VARIES.test(a)) return undefined;
			const address = g.url && (a.includes("://") || g.libpq && /^\w+\s*=/.test(a) || /@tcp\(/.test(a));
			(address ? out.homes : out.pos).push(a);
			out.loose ||= address === true;
			continue;
		}
		const glued = /^(--?[\w-]+)=([\s\S]*)$/.exec(a);
		const short = glued ? null : /^(-h)(.+)$/.exec(a);
		const flag = glued?.[1] ?? (short && g.at?.test("-h") && !g.at.test(a) && a !== "-help" ? "-h" : a);
		out.flags.push(flag);
		if (g.bare?.test(a)) continue;
		if (g.solid?.test(a)) continue;
		const kind = (["at", "stage", "db", "code", "valued"] as const).find((k) => g[k]?.test(flag));
		if (!kind) return undefined;
		const value = glued ? glued[2]! : flag !== a ? a.slice(2) : args[++i];
		if (value === undefined || value === "" || kind !== "valued" && value.startsWith("-")) return undefined;
		if (kind === "code") {
			if (LEAVES.test(value) || VARIES.test(value)) return undefined;
			out.code += `${value}\n`;
		} else if (VARIES.test(value) && !/^(-p|--pass(word)?|-a)$/.test(flag)) return undefined;
		else if (kind === "at") out.homes.push(value);
		else if (kind === "stage") out.stages.push(value);
		else if (kind === "db") (value.includes("://") || value.includes("=") ? out.homes : out.dbs).push(value);
		else if (value.includes("://") || /^(@|-)/.test(value)) return undefined;
	}
	return out;
}

// ── 判定 ──

/** 只是换个方式启动同一个程序，不注入环境、不换机器 */
const LAUNCH = /^((time|npx|bunx|pnpx|bundle exec|poetry run|uv run|pipenv run|pdm run|pnpm|yarn|pnpm exec|yarn exec)( (--yes|-y|--no-install))? )*$/;
const IN_COMPOSE = /^(docker compose|docker-compose) (exec|run)( (-T|-i|-t|-it|--rm|--no-deps))* [a-z][\w-]* $/;
const IN_CONTAINER = /^docker exec( (-i|-t|-it))* [a-z][\w.-]* $/;

const curlHome = (value: string): boolean => /^(https?:\/\/)?(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|[\w-]+\.(localhost|test))(:\d{1,5})?(\/[^\s\\@#]*|\?[^\s\\@#]*)?$/i.test(value);
const CURL: Grammar = {
	valued: /^(-[sSfikv]*X|--request|-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-H|--header|-F|--form|-u|--user|-o|--output|-w|--write-out|-m|--max-time|--connect-timeout|--retry|-b|--cookie)$|^-[sSfikv]*X(POST|PUT|PATCH|DELETE)$/,
	bare: /^(-[sSfikvG]+|--(silent|show-error|fail|include|insecure|verbose|fail-with-body|compressed|get))$/, words: () => true,
};
function requestHome(prog: string, args: string[]): boolean {
	if (prog === "curl") {
		const out: string[] = [];
		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (CURL.bare!.test(a) || /^-[sSfikv]*X[A-Z]+$/.test(a)) continue;
			if (!a.startsWith("-")) { out.push(a); continue; }
			const eq = a.startsWith("--") ? a.indexOf("=") : -1;
			if (!CURL.valued!.test(eq > 0 ? a.slice(0, eq) : a)) return false;
			const value = eq > 0 ? a.slice(eq + 1) : args[++i];
			if (value === undefined || /^(-H|--header)$/.test(a) && /^\s*(host|forwarded|x-forwarded-\w+|x-original-\w+)\s*:/i.test(value)) return false;
		}
		return out.length > 0 && out.every(curlHome);
	}
	if (prog === "wget") {
		const rest = args.filter((a) => !/^(-q|-O-|--quiet|--(method|post-data|body-data|header)=(?!\s*host\s*:).*)$/i.test(a));
		return rest.length > 0 && rest.every(curlHome);
	}
	const rest = args.filter((a) => !/^(-v|-j|-f|--json|--form|--verbose|--ignore-stdin|--check-status|GET|POST|PUT|PATCH|DELETE)$/.test(a));
	return rest.length > 0 && (curlHome(rest[0]!) || /^:\d*(\/[^\s\\@#]*)?$/.test(rest[0]!)) && rest.slice(1).every((a) => /^\w[\w.[\]-]*(:=|==?)/.test(a));
}

/** 镜像推到哪里：每一个名字都要带本机仓库的地址 */
function imagesHome(prog: string, args: string[]): boolean {
	const local = (image: string) => /^(oci:\/\/|docker:\/\/)?(localhost|127\.0\.0\.1)(:\d+)?\/[\w./:@-]+$/.test(image);
	if (args.some((a) => VARIES.test(a))) return false;
	if (/^(docker|podman|nerdctl|buildah)$/.test(prog)) {
		if (args[0] === "push") return args.length > 1 && args.slice(1).every(local);
		if (args[0] === "volume" && args[1] === "rm") { const rest = args.slice(2).filter((a) => !/^(-f|--force)$/.test(a)); return prog !== "buildah" && rest.length > 0 && rest.every((n) => DEV_NAME.test(n)); }
		const at = args[0] === "buildx" ? 1 : 0;
		const got = args[at] === "build" ? read(args.slice(at + 1), BUILD) : undefined;
		const tags = args.flatMap((a, i) => (/^(-t|--tag)$/.test(args[i - 1] ?? "") ? [a] : /^--tag=/.test(a) ? [a.slice(6)] : []));
		return got !== undefined && got.pos.length === 1 && tags.length > 0 && tags.every(local);
	}
	const pos = args.filter((a) => !/^(--(dest|src)-tls-verify=false|--insecure|--plain-http|--all)$/.test(a));
	if (prog === "skopeo" && pos[0] === "copy" || prog === "crane" && /^(cp|copy|push)$/.test(pos[0] ?? "") || prog === "helm" && pos[0] === "push") return pos.length === 3 && !pos[1]!.startsWith("-") && local(pos[2]!);
	return prog === "oras" && pos[0] === "push" && pos.length > 1 && local(pos[1]!) && pos.slice(2).every((p) => /^[\w./:-]+$/.test(p) && !p.startsWith("-"));
}

/** 引号里的内容拿掉，只剩 shell 自己的符号；没闭合的引号换成分号，按说不清算 */
const unquoted = (command: string): string =>
	command.replace(/'[^']*(?:'|$)|"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)/g, (q) => (q.length > 1 && q.endsWith(q[0]!) ? '""' : ";")).replace(/\d?>&\d|&>/g, ">");

/** 没加引号的花括号、通配、波浪号：展开成几个词、什么词，看不到 */
const EXPANDS = /[{}*?[\]]|(^|[\s=:])~/;
/** 前面写死了目录或网址的通配：展开出来还是那个开头，变不成开关，也换不了主机 */
const ANCHORED = /(^|(?<=\s))(https?:\/\/(\[::1\]|[\w.-]+)(:\d+)?\/|(\w[\w.-]*|\.{1,2}|(?=\/\w))\/)[\w./*?=&%:+-]*(?=\s|$)|\[::1\]/g;

/** 整条命令就这一句：没有别的命令、替换、重定向进来的内容，也没有会展开成别的词的 */
export function plain(command: string): boolean {
	const { segments, nested, heredocs } = parseShell(command);
	if (segments.length !== 1 || nested.length > 0 || heredocs.length > 0) return false;
	const bare = unquoted(command.trim());
	return !/[;&|()<`#\n$]/.test(bare) && !EXPANDS.test(bare.replace(ANCHORED, ""));
}

/** 库名本身说了是测试或开发用的：前提是没有写任何主机和端口 */
function devDatabase({ dbs, pos, code, flags }: Read, prog: string): boolean {
	if (flags.some((f) => /^(-p|-P|--port)$/.test(f))) return false;
	const given = [...dbs, ...(prog === "mysqladmin" ? pos.slice(1) : pos.slice(0, 1))];
	const dropped = [...code.matchAll(/\bdrop\s+(?:database|schema)\s+(?:if\s+exists\s+)?["`]?([\w-]+)/gi)].map((m) => m[1]!);
	if (/\bdrop\s+(database|schema)\b/i.test(code)) return dropped.length > 0 && dropped.every((n) => DEV_NAME.test(n)) && given.every((n) => DEV_NAME.test(n) || /^(postgres|mysql)$/.test(n)) && !/\bdrop\s+(table|column)|\btruncate\b|\bdelete\s+from\b/i.test(code);
	return given.length === 1 && DEV_NAME.test(given[0]!);
}

/** effects：要豁免的那几条命中。环境名、库名只说明得了数据库，别的不豁免 */
export const aimsHome = (whole: string[], inner: Layer, effects: readonly (string | undefined)[]): boolean => waive(() => judge(whole, inner, effects));

function judge(whole: string[], inner: Layer, effects: readonly (string | undefined)[]): boolean {
	if (inner.away || inner.argv.length === 0 || effects.includes(undefined)) return false;
	const text = whole.join(" ");
	if (text.length > 4_000 || PROD_WORD.test(text)) return false;
	const cut = whole.length - inner.argv.length;
	if (cut < 0 || inner.argv.some((w, i) => whole[cut + i] !== w)) return false;
	const outer = whole.slice(0, cut);
	const lead = outer.findIndex((w) => !/^\w+=/.test(w));
	const assigned = outer.slice(0, lead < 0 ? outer.length : lead).map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)] as const);
	const wrap = lead < 0 ? "" : `${outer.slice(lead).join(" ")} `;
	const compose = IN_COMPOSE.test(wrap);
	// 外面的变量传不进容器：写了等于没写，更不能当证据
	if (!(LAUNCH.test(wrap) || (compose || IN_CONTAINER.test(wrap)) && assigned.length === 0)) return false;

	// ./bin/psql 不一定是 psql
	if (/(^|\/)\.\.(\/|$)/.test(inner.argv[0]!) || inner.argv[0]!.includes("/") && !/^(\/usr(\/local)?\/bin\/|\/opt\/homebrew\/bin\/|(\.\/)?node_modules\/\.bin\/|(\.\/)?bin\/(rails|rake)$)/.test(inner.argv[0]!)) return false;
	let prog = progName(inner.argv[0]!).replace(/\.sh$/, "");
	let args = inner.argv.slice(1);
	// python manage.py、php artisan、php bin/console：看的是后面那个
	if (/^(python[\d.]*|php)$/.test(prog) && /^(manage\.py|artisan|console)$/.test(base(args[0] ?? ""))) {
		prog = base(args[0]!);
		args = args.slice(1);
	}
	const alone = assigned.length === 0 && wrap === "";
	if (/^(curl|wget|http|https|xh)$/.test(prog)) return alone && requestHome(prog, args);
	if (/^(docker|podman|nerdctl|buildah|crane|oras|skopeo)$/.test(prog) || prog === "helm" && args[0] === "push") return alone && imagesHome(prog, args);
	if (/^(kubectl|oc|helm)$/.test(prog)) {
		const got = alone ? read(args, prog === "helm" ? { ...KUBE, at: /^--kube-context$/ } : KUBE) : undefined;
		return got !== undefined && got.homes.length === 1 && LOCAL_CONTEXT.test(got.homes[0]!) && got.flags.filter((f) => /^(-f|--filename|-k)$/.test(f)).length < 2;
	}
	if (prog === "grpcurl") {
		const got = alone ? read(args, { valued: /^-d$/, bare: /^-plaintext$/, words: () => true }) : undefined;
		return got !== undefined && got.pos.length === 2 && hostsIn(got.pos[0]!, false);
	}
	const switched = SWITCHED.get(prog);
	if (switched) {
		const got = assigned.length === 0 && !compose ? read(args, switched) : undefined;
		return got !== undefined && args.includes("--local") && switched.words(got.pos);
	}
	if (prog === "sqlite3") {
		const pos = args.filter((a) => !/^-(header|csv|json|batch|bail)$/.test(a));
		return assigned.length === 0 && pos.length <= 2 && (DEV_FILE.test(pos[0] ?? "") || pos[0] === ":memory:") && !pos[0]!.startsWith("-") && !LEAVES.test(pos[1] ?? "") && !VARIES.test(pos[1] ?? "") && !/^\s*\./.test(pos[1] ?? "");
	}

	const g = GRAMMARS.get(prog);
	const got = g && read(args, g);
	// 没写环境就是本机的开发库；真连着生产库，Rails 自己会拒绝（受保护的环境）。写了别的环境照旧往下判
	if (/^(rails|rake)$/.test(prog) && assigned.length === 0 && /^(bundle exec )?$/.test(wrap) && args.length === 1 && /^db:(schema|structure):load$/.test(args[0]!)) return true;
	if (!g || !got) return false;
	if (assigned.some(([k, v]) => !(g.env?.test(k) || g.stage?.test(k) || g.aside?.test(k)) || VARIES.test(v) && !g.aside?.test(k))) return false;
	// cqlsh 的第一个位置参数就是主机
	const hosts = prog === "cqlsh" ? [...got.homes, ...got.pos.splice(0, 1)] : got.homes;
	if (!g.words(got.pos)) return false;
	const homes = [...hosts, ...assigned.filter(([k]) => g.env?.test(k)).map(([, v]) => v)];
	const data = effects.every((e) => e === "data_delete");
	// 同一件事说了两次，说不准谁算数
	if (homes.length > 1 || got.dbs.length > 1 || got.loose && got.dbs.length > 0) return false;
	if (homes.length === 1) {
		const v = homes[0]!;
		const file = g.env !== undefined && /^(file|sqlite)/.test(v) && DEV_FILE.test(v);
		return (GRAMMARS.get(prog)!.stage === undefined || data) && (file || (g.libpq && /^\w+\s*=/.test(v) ? pairsHome(v, compose) : hostsIn(v, compose)));
	}
	if (!data) return false;
	const inline = got.pos.filter((p) => /^\w+=/.test(p) && g.stage?.test(p.slice(0, p.indexOf("=")))).map((p) => p.slice(p.indexOf("=") + 1));
	const stages = [...got.stages, ...inline, ...assigned.filter(([k]) => g.stage?.test(k)).map(([, v]) => v)];
	if (stages.length > 0) return stages.length === 1 && DEV_VALUE.test(stages[0]!);
	return g.dev === true && devDatabase(got, prog);
}

// ── 任务上下文 ──

/** 起来就是隧道、转发或改路由的程序 */
const TUNNELS = /^(autossh|sshuttle|telepresence|mirrord|ngrok|localtunnel|bore|socat|chisel|cloudflared|tailscale|pgbouncer|proxychains4?|kubectx|kubens|kubie|tsh|boundary|iptables|nft|haproxy|stunnel4?|frpc|wg|wg-quick|openvpn|redsocks|mitmproxy|mitmdump|kubefwd|alias|eval|direnv|setx)$/;
/** 脚本、目标、镜像的名字里直说了是干这个的 */
const FORWARDS = /(^|[^a-z])(cloud[-_]?sql[-_]?proxy|(ssh)?tunnels?|prox(y|ies)|port[-_]?forward(ing|er)?|forward(ing|er)?|socat|pgbouncer|ngrok|cloudflared|haproxy|envoy|stunnel)([^a-z]|$)/i;
/** 决定连到哪里的环境变量：各程序语法里认的那些，加上通用的形状 */
const WIRED = /^(PG(?!PASSWORD$|USER$|APPNAME$)\w+|(MYSQL|MARIADB|DB|DATABASE|REDIS|REDISCLI|MONGO|MONGODB|DOCKER|COMPOSE|KUBE|AWS_ENDPOINT|CLOUDSDK|NPM_CONFIG|YARN)_\w+|KUBECONFIG|CURL_HOME|HOME|HOSTALIASES|LD_PRELOAD|DYLD_\w+|BASH_ENV|\w+_(HOST(ADDR|NAME)?|URLS?|URI|DSN|ADDR(ESS)?|DBSTRING|PROXY|ENDPOINTS?|REGISTRY|PROFILE|SERVERS?|BROKERS?)|\w*CONTEXT\w*)$/i;
const wired = (name: string): boolean => WIRED.test(name) || [...GRAMMARS.values()].some((g) => g.env?.test(name));
/** 决定连到哪里的配置文件 */
const WIRING = /(^|\/)(\.(pgpass|pg_service\.conf|my\.cnf|mylogin\.cnf|npmrc|yarnrc(\.yml)?|pypirc|curlrc|wgetrc|netrc|redisclirc|mongorc\.js|bashrc|zshrc|zshenv|zprofile|bash_profile|bash_aliases|profile|envrc)|\.env(\.[\w.-]+)?|\.kube\/config|\.ssh\/config|\.docker\/config\.json|\.aws\/(config|credentials)|config\/database\.ya?ml|etc\/hosts)$/;
const SAMPLE = /\.(example|sample|template|dist)$/;
/** 函数定义：之后的 psql 可能不是原来那个 */
const DEFINES = /(^|[;\n&|])\s*(function\s+\w|[\w-]+\s*\(\s*\))/;

/** 各程序自己改连接去向的子命令；rest 是程序名之后的词 */
function wires(prog: string, rest: readonly string[]): boolean {
	const pos = rest.filter((a) => !a.startsWith("-"));
	const has = (re: RegExp): boolean => rest.some((a) => re.test(a));
	const says = (words: string): boolean => words.split(" ").every((w) => pos.includes(w));
	switch (prog) {
		case "ssh": case "mosh": return beforeHost(rest).some((a) => /^-\w*[LRDwfNW]/.test(a) || /^(LocalForward|RemoteForward|DynamicForward|Tunnel)\b/i.test(a));
		case "nc": case "ncat": case "netcat": return has(/^-\w*[lkce]/) || has(/^--(listen|exec|sh-exec|proxy)\b/);
		case "kubectl": case "oc": return /^(port-forward|proxy)$/.test(verbOf(rest) ?? "") || verbOf(rest) === "config" && !pos.some((a) => /^(view|current-context|get-contexts|get-clusters|get-users)$/.test(a)) || prog === "oc" && /^(login|project)$/.test(pos[0] ?? "");
		case "docker": case "podman": case "nerdctl": case "docker-compose":
			if (pos[0] === "context") return !/^(ls|list|show|inspect)$/.test(pos[1] ?? "");
			return pos.some((p) => /^(run|create|up|start)$/.test(p)) && pos.some((p) => /^[\w./:@-]+$/.test(p) && FORWARDS.test(p));
		case "gcloud": return pos.includes("start-iap-tunnel") || says("container get-credentials") || has(/^-\w*[LRD]$/) || pos[0] === "config" && !/^(list|get|get-value)$/.test(pos[1] ?? "") && !pos.includes("list");
		case "az": return says("bastion tunnel") || says("aks get-credentials");
		case "aws": return says("ssm start-session") || says("configure set") || says("eks update-kubeconfig");
		case "fly": case "flyctl": return /^(proxy|wireguard)$/.test(pos[0] ?? "");
		case "pscale": case "railway": return pos[0] === "connect" || pos[0] === "link";
		case "heroku": return /^ps:(forward|socks)$/.test(pos[0] ?? "") || /^pg:(psql|proxy)$/.test(pos[0] ?? "");
		// 起的服务、跑的模块，名字里直说了是干这个的
		case "systemctl": case "service": case "launchctl": case "brew": return has(FORWARDS);
		case "op": return pos[0] === "inject" && has(/^(-\w*o|--out-file)/) && has(WIRING);
		case "npm": case "pnpm": case "yarn": return (pos[0] === "config" && /^(set|delete|edit)$/.test(pos[1] ?? "") || pos[0] === "set") && has(/registry|proxy|userconfig/i);
		default: return false;
	}
}
/** ssh 主机名之前的开关；后面是远端的命令 */
function beforeHost(rest: readonly string[]): readonly string[] {
	let i = 0;
	while (i < rest.length && rest[i]!.startsWith("-")) i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(rest[i]!) ? 2 : 1;
	return [...rest.slice(0, i), ...rest.slice(i + 1).filter((a) => /^-[LRDN]/.test(a))];
}
const verbOf = (rest: readonly string[]): string | undefined => rest.find((a, i) => !a.startsWith("-") && !/^(-n|--namespace|--context|--kubeconfig|--cluster|--user|-s|--server)$/.test(rest[i - 1] ?? ""));

/** 起的是仓库里的脚本或目标：看名字 */
function launched(prog: string, rest: readonly string[]): string | undefined {
	const pos = rest.filter((a) => !a.startsWith("-"));
	if (/^(npm|pnpm|yarn|bun)$/.test(prog)) return /^(run|run-script|exec|x)$/.test(pos[0] ?? "") ? pos[1] : pos[0];
	if (/^(make|just|task|rake|npx|bunx)$/.test(prog)) return pos[0];
	if (/^python[\d.]*$/.test(prog) && rest.includes("-m")) return rest[rest.indexOf("-m") + 1];
	return /^(sh|bash|zsh|dash|python[\d.]*|node|ruby|tsx|deno)$/.test(prog) && !rest.includes("-c") && !rest.includes("-e") ? base(pos[0] ?? "") : undefined;
}

/** 这条命令会不会改变别的命令连到哪里。只看程序名和它的参数，不在整句里搜词 */
export function reroutes(command: string, depth = 0): boolean {
	if (DEFINES.test(unquoted(command))) return true;
	return parseShell(command).segments.some(({ argv, outs }) => {
		spend(argv.length + 4);
		if (outs.some((o) => WIRING.test(o))) return true;
		if (argv.length > 0 && argv.every((w) => /^\w+=/.test(w))) return argv.some((w) => wired(w.slice(0, w.indexOf("="))));
		return layers(argv, headIndex).some(({ argv: words }) => {
			const prog = base(words[0]!);
			const rest = words.slice(1);
			if (TUNNELS.test(prog) || FORWARDS.test(prog) || wires(prog, rest) || FORWARDS.test(launched(prog, rest) ?? "")) return true;
			if (/^(export|declare|typeset|readonly|read|unset|local)$/.test(prog)) return rest.some((a) => /^[$`]/.test(a) || wired(a.split("=")[0]!));
			if (prog === "source" || prog === ".") return !/(^|\/)(activate|nvm\.sh|\.cargo\/env)$/.test(rest[0] ?? "");
			if (prog === "set") return rest.some((a, i) => /^-\w*a/.test(a) || a === "allexport" && rest[i - 1] === "-o");
			if (/^(cp|mv|ln|install|tee|rsync|sed|perl|git|patch|truncate|vim?|nano)$/.test(prog)) return !(prog === "sed" && !rest.some((a) => /^(-\w*i|--in-place)/.test(a))) && !(prog === "git" && !/^(checkout|restore|show|apply)$/.test(rest.find((a) => !a.startsWith("-")) ?? "")) && rest.some((a) => WIRING.test(a) && !SAMPLE.test(a)) && !(/^(cp|ln)$/.test(prog) && rest.some((a) => SAMPLE.test(a)));
			const inner = depth < 3 ? [...quoted(words).map((q) => q.command), ...(/^(sh|bash|zsh|dash)$/.test(prog) ? rest.filter((_, i) => /^-\w*c$/.test(rest[i - 1] ?? "")) : [])] : [];
			return inner.some((c) => deeper(() => reroutes(c, depth + 1)));
		});
	});
}
