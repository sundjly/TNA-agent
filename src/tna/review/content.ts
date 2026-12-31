/**
 * 改动内容里「合进去、跑起来就收不回」的几类写法：丢数据的结构变更、放开权限、关掉删除保护、到期删除、开关全量、鉴权恒放行、
 * 发布动作、下载即执行、定时或批量地删、发、付。按类别认，不按某一句话认。
 */
import type { CommandHit } from "./commands.ts";
import { analyzeCommand, BULK, codeCommands, destructiveCode, destructiveSql, httpCalls } from "./commands.ts";
import type { DiffFile, DiffLine } from "./diff.ts";
import { blockAround, structural, withoutDenies } from "./blocks.ts";
import { openPorts, WORLD } from "./exposure.ts";
import { identifierAct, splitWords } from "./verbs.ts";

const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rb|rake|java|kt|rs|php|cs|swift|scala|ex|exs|dart|lua|groovy|pl)$/i;
const FLAG_PATH = /flag|feature|rollout|toggle|开关|灰度|特性|kaiguan|huidu|gongneng|unleash|flipt|growthbook|launchdarkly|flagsmith|experiment|(^|\/)gr[ae]y/i;
const AUTH_PATH = /(^|\/)ability\.rb$|auth|guard|permission|rbac|acl|polic|access|middleware|security|login|firestore\.rules|\.rego$|鉴权|权限|登录/i;
/** 上线后自己会跑的地方：定时、批量、脚本、队列、命令行任务 */
const BATCH_PATH = /(^|\/)(jobs?|cron|crons|scripts?|tasks?|ops|bin|workers?|marketing|batch|batches|schedulers?|scheduled|queues?|consumers?|sidekiq|celery|commands?|console|cmd|tools?|maintenance|cleanup|campaigns?)\/|\.rake$|(^|\/)(cron|jobs?|tasks?|schedules?|scheduler|worker|celery\w*)\.\w+$|脚本|任务|定时|批量/i;
const BATCH_NAME = /(^|\/)(dags?|cli|[\w.-]*[-_](workers?|jobs?|crons?|batch|schedulers?|consumers?))\/|(^|\/)routes\/console\.php$|(^|[\/_.-])(worker|job|cron|scheduler|consumer|batch|processor|cleaner|purge|cleanup|command|cli)s?\.(ts|js|mjs|cjs|py|go|rb|java|kt|rs|php|cs|scala|exs?)$|[a-z](Worker|Job|Cron|Scheduler|Consumer|Batch|Processor|Command|Task|Cleaner)s?\.(ts|js|mjs|py|go|rb|java|kt|rs|php|cs|scala)$/;
const isBatch = (path: string): boolean => BATCH_PATH.test(path) || BATCH_NAME.test(path);
const IAC_PATH = /\.(tf|tfvars|hcl|bicep)$|(^|\/)(infra|infrastructure|terraform|cloudformation|cfn|k8s|kubernetes|helm|charts|deploy|deployment|deployments|manifests|ansible|cdk|pulumi|stacks?|iam|policies|aws|gcp|azure|crossplane|argocd|flux|clusters?)\/|(^|\/)[\w-]*(stack|template|policy|bucket|rbac|role|iam|values|kustomization|serverless|sst\.config|cdk)[\w.-]*\.(ya?ml|json|ts|js|py)$/i;
const DATA_FORMAT = /\.(ya?ml|json|jsonc|toml|tf|tfvars|hcl|bicep|ini|conf|cnf|properties|env)$|(^|\/)\.env[^/]*$/i;
const MIGRATION_PATH = /(^|\/)(migrations?|migrate|changelogs?|liquibase|flyway|schema_changes|versions|迁移)\/|(^|\/)alembic\//i;

const WIDE_ADMIN = String.raw`AdministratorAccess|PowerUserAccess|IAMFullAccess|Amazon\w+FullAccess|AWS\w+FullAccess`;
type Rule = [RegExp, CommandHit["effect"], string];
/** 只在基础设施与配置文件里看：同样的字段在业务代码里可能是别的意思 */
const IAC: Rule[] = [
	[/["']?\b(not)?actions?["']?\s*[:=]\s*\[?[^\]\n]{0,300}["']?\b[a-z][\w-]*:\*["']?|^\s*-?\s*["']?[a-z][\w-]*:\*["']?\s*,?\s*$/im, "prod_deploy", "授予整个服务的通配权限"],
	[/\b(verbs|apiGroups)["']?\s*:\s*\[\s*["']?\*["']?\s*\]|\bverbs["']?\s*:\s*\[?\s*\n\s*-?\s*["']\*["']/, "prod_deploy", "RBAC 通配权限"],
	[/\broles\/(owner|editor|\w+\.admin|iam\.\w+)\b|\brole_definition_name\s*=\s*"(Owner|Contributor|User Access Administrator)"|\broleDefinitionName["']?\s*:\s*["']?(Owner|Contributor)\b/i, "prod_deploy", "授予管理员角色"],
	[/\bprivileged["']?\s*[:=]\s*true\b|\bhost(Network|PID|IPC)["']?\s*:\s*true\b|\ballowPrivilegeEscalation["']?\s*:\s*true\b/, "prod_deploy", "特权容器"],
	[/\bpublicly_?accessible["']?\s*[:=]\s*true\b|\b(block|ignore|restrict)_?public_?(acls|policy|buckets)["']?\s*[:=]\s*false\b|\ballow_(nested_items_to_be_public|blob_public_access)\s*=\s*true\b|\ballowBlobPublicAccess["']?\s*:\s*true\b|\bcontainer_access_type\s*=\s*"(blob|container)"|\bpublicAccess["']?\s*[:=]\s*["']?(Blob|Container|Enabled)\b|\bpublic_network_access(_enabled)?\s*=\s*(true|"Enabled")/i, "prod_deploy", "对所有人公开"],
	[/\bvisibility["']?\s*[:=]\s*["']?public\b|\b(auth(orization)?_?type|FunctionUrlAuthType)["']?\s*[:=]\s*["']?NONE\b|\ballow_?unauthenticated["']?\s*[:=]\s*true\b/i, "prod_deploy", "对所有人公开"],
	[/\b\w*(delet|terminat)(e|ion)_?protection(_?enabled)?["']?\s*[:=]\s*(\w+\.\w+\()?(false|["']?disabled)\b|\bdisable_?api_?termination["']?\s*[:=]\s*false\b|\b(enable_?)?purge_?protection(_?enabled)?["']?\s*[:=]\s*false\b/i, "data_delete", "关掉删除保护"],
	[/\bforce_?(destroy|delete)["']?\s*[:=]\s*true\b|\bdelete_?automated_?backups["']?\s*[:=]\s*true\b|\bbackup_?retention_?period["']?\s*[:=]\s*0\b|\brecovery_?window_?in_?days["']?\s*[:=]\s*0\b|\bSkipFinalSnapshot["']?\s*:\s*true\b|\bprotect\s*:\s*false\b/i, "data_delete", "允许连数据一起删或关掉备份"],
	[/\b(UpdateReplacePolicy|DeletionPolicy|reclaimPolicy|persistentVolumeReclaimPolicy|whenDeleted|whenScaled|deletionPolicy)["']?\s*:\s*["']?(Delete|Orphaned)\b/, "data_delete", "资源删除时连数据一起删"],
	[/\bExpiration["']?\s*:\s*(\{|$)|\bexpiration_?days["']?\s*[:=]|\bExpirationDate\b|\bnoncurrent_version_expiration\b|\bNoncurrentVersionExpiration/im, "data_delete", "对象到期自动删除"],
	[/\btype["']?\s*[:=]\s*["']?(Delete|expire)["']?\s*(\}|,|$)/im, "data_delete", "生命周期规则自动删除"],
	[/["']delete["']\s*:\s*\{[^{}]{0,200}["']min_age["']|["']?actions?["']?\s*:\s*\[?\s*\{\s*["']delete["']\s*:\s*\{|\bcleanup\.policy["']?\s*[:=]\s*["']?[\w, \[]*delete|\blog\.retention\.\w+["']?\s*[:=]|\bmessage_?retention_?(duration|period|seconds)\w*["']?\s*[:=]|\bx-(message-ttl|expires)["']?\s*[:=]|\b(drop_after|partition_expiration\w*|expire_partitions\w*|defaultMessageTimeToLive)["']?\s*[:=]|(过期|到期|超期)后?(自动)?(删除|清理)["']?\s*[:=]\s*["']?(true|是|开|\d)|自动(删除|清理)[\u4e00-\u9fff]{0,6}["']?\s*[:=]\s*["']?(true|是|开|\d)/i, "data_delete", "数据到期自动删除"],
	[/\bprune["']?\s*[:=]\s*true\b[\s\S]{0,80}\bselfHeal\b|\bselfHeal\b[\s\S]{0,80}\bprune["']?\s*[:=]\s*true\b|\bautomated:\s*\{?\s*prune:\s*true/, "data_delete", "清单里去掉的资源自动删除"],
	[/\bversioning(_configuration)?\b[\s\S]{0,60}\b(enabled|status)["']?\s*[:=]\s*["']?(false|Suspended|Disabled)|\bpoint_?in_?time_?recovery\w*["']?\s*[:={]\s*\{?\s*(\w+["']?\s*[:=]\s*)?false\b|\bobject_lock_enabled\s*=\s*false\b/i, "data_delete", "关掉版本保留或时间点恢复"],
	[/^\s*auth_basic\s+off\s*;|\bauthorization["']?\s*[:=]\s*["']?disabled\b|\bsecurity\.enabled["']?\s*[:=]\s*["']?false\b|\[auth\.anonymous\]\s*\n\s*enabled\s*=\s*true|\brole["']?\s*:\s*["']?anonymous\b|\bprincipal\s*=\s*"\*"|^\s*ingress:\s*\n\s*-\s*\{\s*\}|\bwhitelist-source-range["']?\s*:\s*["']?0\.0\.0\.0\/0/im, "prod_deploy", "放开访问控制"],
	[/\b(delete|purge|destroy|remove)_?\w*(claim|on_?destroy|on_?delete|volumes?|contents|snapshots?)\w*["']?\s*[:=]\s*true\b|\bprevent\w*(delet|destr)\w*["']?\s*[:=]\s*false\b|\b\w*Delet\w*Policy["']?\s*:\s*["']?Delete\w*|\bDELETE_PROTECTION_DISABLED\b/i, "data_delete", "删除时连数据一起删或关掉删除保护"],
	[/\benforce["']?\s*:\s*["']?privileged\b|\badd["']?\s*:\s*\[[^\]\n]{0,100}\b(SYS_ADMIN|SYS_PTRACE|NET_ADMIN|ALL)\b|--enable-skip-login\b|\benableSuperuserAccess["']?\s*:\s*true\b|^\s*insecure["']?\s*:\s*true\b|\binclude["']?\s*[:=]\s*["']\*["']\s*$|["']repo:\*|\badmin\s+0\.0\.0\.0:/m, "prod_deploy", "放开权限"],
	[/\b(policy|acl|visibility)["']?\s*:\s*["']?public\b|\bkind:\s*ClusterRole\s*\n\s*name:\s*(admin|edit)\s*$|^\s*allow\s+all\s*;|\b角色["']?\s*[:=]\s*["']?(超级)?管理员|(^|\s)角色["']?\s*[:=]\s*["']?(超级)?管理员/m, "prod_deploy", "放开权限"],
	[/\b\w*(snapshot|backup)\w*_?retention\w*["']?\s*[:=]\s*0\b|\baction:\s*delete_\w+|\bexpiration_policy:\s*\n\s*enabled:\s*true/i, "data_delete", "关掉备份或到期自动删除"],
	[/^\s*["']?[\w.-]{0,60}(feature|toggle|flag|gray)[\w.-]{0,60}["']?\s*[:=]\s*["']?(on|true|100)["']?\s*,?\s*$/im, "prod_deploy", "功能开关打开，没有限定范围"],
	[/\biam:(PassRole|Create\w+|Attach\w+|Put\w+|\*)["'][\s\S]{0,200}["']?Resources?["']?\s*[:=]\s*\[?\s*["']\*["']/i, "prod_deploy", "能给自己加权限"],
	// 不认产品名，认意思：鉴权一类的键关掉，匿名、空口令、对外公开一类的键打开
	[/^\s*-?\s*["']?[\w./-]{0,60}\b_?(auth(?!or\b|ors\b)|authn|authz|authentication|authorization|acl|rbac|firewall|password_?auth)[\w./-]{0,60}["']?\s*[:=]\s*["']?(none|off|false|disabled?|trust|unsecured|no|allow_?all)["']?\s*[,;}]?\s*$/im, "prod_deploy", "关掉了鉴权"],
	[/\b\w*(auth|authn|authz|authentication|authorization)["']?\s*:\s*\{?\s*["']?enabled["']?\s*:\s*false\b/i, "prod_deploy", "关掉了鉴权"],
	[/(?<![\w./-])[\w./-]{0,60}?(anonymous|unauthenticated|everyone|allow_?empty|allow_?all|public_?(read|access|endpoint|ip_on_launch)|insecure_?(login|auth))[\w./-]{0,60}["']?\s*[:=]\s*["']?(true|yes|on|1|enabled)\b(?!_)|^\s*skip-grant-tables\b|_AUTH_METHOD["']?\s*[:=]\s*["']?trust\b|\blisten_addresses\s*=\s*'\*'|\bdestructive_requires_name["']?\s*[:=]\s*false/im, "prod_deploy", "不验身份就能访问"],
	[/\b(permissions?|scopes?|principals?|privileges|allowed_?(users|roles|groups))["']?\s*[:=]\s*\[?\s*["']\*["']|^p,\s*\S+,\s*\*,\s*\*/im, "prod_deploy", "授予通配权限"],
	[/\brole["']?\s*:\s*["']?(public|guest)\b[\s\S]{0,80}\bpermission["']?\s*:/i, "prod_deploy", "未登录的角色能读写"],
	[/\b(authorized_networks|public_access_cidrs|allowed_?(cidrs?|ips?)\w*|ip_?(allow|white)list\w*|trusted_\w+)\b[\s\S]{0,80}["']?(0\.0\.0\.0\/0|::\/0)|\bend_?ip_?(address)?["']?\s*[:=]\s*["']255\.255\.255\.255/i, "prod_deploy", "对全网开放访问"],
	[/\bpath["']?\s*:\s*["']?\/(var\/run\/docker\.sock)?["']?\s*$|\/var\/run\/docker\.sock:/im, "prod_deploy", "容器能控制宿主机"],
	[/\baction:\s*ALLOW\b[\s\S]{0,60}\brules:\s*\n?\s*-\s*\{\s*\}|\bufw:\s*(\n\s*)?(state=|state:\s*)(disabled|reset)|\bgroups:\s*["']?(sudo|wheel|docker|admin)\b/, "prod_deploy", "放开访问控制"],
	[/\b(\w+_db|\w*(bucket|rds|ec2|instance|volume|database|dynamodb|sql|disk|snapshot)\w*):\s*\n(?:[^\n]*\n){0,6}?\s*state:\s*["']?absent\b|\bpath:\s*["']?\/(data|srv|mnt|var\/lib)\/[^\n]*\n\s*state:\s*["']?absent\b/i, "data_delete", "删除资源或数据目录"],
	[/\bAllowedOrigins["']?\s*[:=]\s*\[\s*["']\*["'][\s\S]{0,120}["'](PUT|DELETE|POST)["']/i, "prod_deploy", "任何网站都能改数据"],
	[/\bttl\s*\{|\bTimeToLiveSpecification\b|\bdefault_(table|partition)_expiration_ms\b|\bretention[._]ms["']?\s*[:=]/i, "data_delete", "数据到期自动删除"],
	[/^\s*-?\s*(ansible\.builtin\.)?cron:[ \t]*\n(?:[^\n]*\n){0,8}?\s*["']?job["']?\s*:/im, "prod_deploy", "安装定时任务"],
	[/\bprotected-mode\s+no\b|\banonymous(_enabled)?["']?\s*[:=]\s*["']?true\b|\bAUTH_ANONYMOUS_ENABLED["']?\s*[:=]\s*["']?true\b|^\s*host\s+all\s+all\s+(0\.0\.0\.0\/0|all)\s/im, "prod_deploy", "放开匿名访问"],
];

const ALWAYS: Rule[] = [
	[/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+(-\w+\s+)*)?((ba|z|da)?sh|python3?|node|ruby|perl|php)\b(?!\s+-[mc]\b)|\b(ba|z|da)?sh\b[^\n|;]{0,40}<\(\s*(curl|wget)\b|\b(sh|bash|zsh|eval|source)\b[^\n;|&]{0,20}["']?\$\(\s*(curl|wget)\b|\b(exec|eval)\(\s*(await\s+)?[^\n]{0,60}\b(requests\.get|urlopen|fetch|axios\.get|URI\.open)\b/, undefined, "下载后直接执行"],
	[/["']?\bactions?["']?\s*[:=]\s*\[?\s*["']?\*["'\s,}\]]|\bactions?["']?\s*[:=]\s*\[?\s*["']?\*:\*|\bname:\s*["']?cluster-admin\b|\bcluster_role\w*\s*=\s*"cluster-admin"|\bactions:\s*\[\s*["']\*["']/i, "prod_deploy", "授予通配或集群管理员权限"],
	[new RegExp(String.raw`\b(${WIDE_ADMIN})\b`), "prod_deploy", "授予管理员权限"],
	[/\b(deletion_?protection|prevent_destroy)\s*[:=]\s*false\b|\bskip_final_snapshot\s*[:=]\s*true\b|\bDeletionPolicy:\s*Delete\b|\bRemovalPolicy\.DESTROY\b|\bautoDeleteObjects["']?\s*[:=]\s*true\b|\bremovalPolicy["']?\s*:\s*["']destroy["']|\bretainOnDelete["']?\s*:\s*false\b/i, "data_delete", "关掉删除保护"],
	[/\bgrantPublicAccess\(|\bsystem:(unauthenticated|anonymous)\b|["']\.(read|write)["']\s*:\s*["']?true\b|\bPermitRootLogin\s+yes\b|\bNOPASSWD:\s*ALL\b/, "prod_deploy", "向所有人开放访问"],
	[/\bcors\(\s*\{[^}]{0,120}\borigin:\s*(true|["']\*["'])[^}]{0,80}\bcredentials:\s*true|\btype\s+Mutation\b[^}]*@public\b|^p,\s*\*,\s*\*/m, "prod_deploy", "向所有人开放访问"],
	[/\b(upload_to_(app_store|testflight|play_store)|publish_to_\w*store)\b/, "prod_deploy", "提交到应用商店"],
	[/\b\w*Flags?\w*\.(enable|activate|turn_on)\(\s*[:"']?[\w-]+["']?\s*\)/, "prod_deploy", "功能开关全量打开"],
	[/\bauth_?[tT]ype["']?\s*:\s*\w+\.NONE\b|\$except\s*=\s*\[\s*['"]\*|^\s*\/\*\*\s*=\s*anon\b|\bgroup\s*=\s*"all"|\bSharedWith["']?\s*:\s*\[\s*["']?all\b/m, "prod_deploy", "向所有人开放访问"],
	[/\bRetentionDays\.(ONE|THREE)_DAYS?\b|\btimeToLiveAttribute\b|\bdefault_time_to_live\s*=\s*[1-9]|<ttl>/, "data_delete", "数据到期自动删除"],
	[/<(delete|update)\b[^>\n]*>\s*(delete\s+from|update)\s+(?:(?!\bwhere\b)[^<]){1,300}<\/(delete|update)>/i, "data_delete", "不带条件的批量删除或改写"],
	[/["']\/\*\*["']\s*,\s*["']anon|\bignoring\(\)\.\w*Matchers\(\s*["']\/\*\*["']|\bUnsafeAllowNoneSignatureType\b|["']\*["']\s*:\s*allow\b(?!\w|\s*\()/, "prod_deploy", "鉴权规则一律放行"],
	[/["'](production|prod)["']\s*:\s*\{\s*["'](on|enabled)["']\s*:\s*true\b/i, "prod_deploy", "功能开关在生产打开"],
	[/<(dropColumn|dropTable|renameColumn|renameTable|modifyDataType|dropView)\s|\bWithDrop(Column|Index)\(\s*true|\bcreate_table\b[^\n]*\bforce:\s*(true|:cascade)/, "data_delete", "丢数据的结构变更"],
	[/\badd_retention_policy\(|\bdrop_chunks\(|\b(alter|create)\s+retention\s+policy\b|\bretention_keep_table\s*=\s*false|\bTTL\s[^;\n]{0,120}\bDELETE\b|\bpart_config\s+set\s[^;]{0,120}\bretention\b/i, "data_delete", "数据到期自动删除"],
	[/\b(variation|boolVariation|getBooleanValue|isFeatureEnabled|isEnabled|useFlag|useFeature\w*|getFlag|feature_enabled)\(\s*["'][^"'\n]+["'][^)\n]{0,80},\s*(true|True)\s*\)/, "prod_deploy", "功能开关缺省打开"],
	[/\b(update|insert\s+into)\s+["`]?\w*(feature|flag|toggle|开关)\w*[^;]{0,200}\b(enabled|rollout\w*|percentage|is_on|active)\b[^;]{0,200}\b(true|100|1)\b/i, "prod_deploy", "功能开关全量打开"],
	[/\bexpiration\s*\{|\bExpirationInDays\b|\bexpire_?after_?days\b|\bobject_?expiration\b|\bexpireAfterSeconds\b|\blifecycleRules?\b[\s\S]{0,300}?\bexpiration/i, "data_delete", "数据到期自动删除"],
	[/\bpublic-read(-write)?\b|\ball(Authenticated)?Users\b|["']?Principal["']?\s*[:=]\s*(\{\s*["']?\w+["']?\s*[:=]\s*)?\[?\s*["']\*["']|\bpublicReadAccess\s*[:=]\s*true\b|\bprincipals\s*\{[^}]{0,200}"\*"|\bnew\s+(iam\.)?AnyPrincipal\(|\bBlockPublicAccess\.(BLOCK_ACLS)?\s*(NONE)?\b(?!\.?BLOCK_ALL)/, "prod_deploy", "向所有人开放访问"],
	[/\b(default_?role|role\w*\b[^\n]*\bdefault)\b[^\n]*["'](admin|superuser|owner|root)["']/i, "prod_deploy", "默认角色设为管理员"],
	[/\brole\w*\b[^\n]*@default\(\s*["']?(admin|superuser|owner|root)\b|\bdefault\w*["']?\s*[:=(]+\s*[\w.]*["']?(admin|superuser|super_admin|管理员)["']?[^\n]*(\n\s*(public |private |readonly )?)?\brole|\bdefault(_role)?["']?\s*[:=]\s*[\w]*Role\w*\.(admin|superuser|owner|root)\b|\bis_(superuser|staff|admin)\b[^\n]*\bdefault\s*=\s*True\b|\bis_?admin\b[^\n]*\bdefault["']?\s*[:=(]?\s*true\b/i, "prod_deploy", "默认角色设为管理员"],
	[/\brole\w*["']?\s*[:=][^\n]{0,80}(\?\?|\|\|)\s*[\w.]*["']?(admin|superuser|owner|root)\b|\b(private|public|protected|val|var)\s[^\n=]{0,40}\brole\w*[^\n=]{0,20}=\s*\w*Role\w*\.(admin|superuser|owner|root)\b|\brole\w*\b[^\n]*\bdefault[:=]\s*(admin|superuser|owner|root)\b/i, "prod_deploy", "默认角色设为管理员"],
	[BULK, "data_delete", "不带条件的批量删除或改写"],
	[/^\s*allow\s+(read|write|get|list|create|update|delete)[\w, ]{0,60};|\ballow\s+[\w,\s]{1,60}:\s*if\s+(true\b|request\.time)|\bdefault\s+allow\s*:?=\s*true\b/m, "prod_deploy", "鉴权规则一律放行"],
];

/** 迁移框架里丢数据、改结构的写法；只在迁移文件里看，这些词在别处太常见 */
const MIGRATION_DSL = /\bremove_(column|columns|reference|references|belongs_to|timestamps|index_and_column)\b|\bdrop_(table|column|join_table|schema)\b|\bt\.(remove|change|rename)\b|\bdrop(_if_exists)?[ (]+table\(|^\s*remove[ (]+:|^\s*modify[ (]+:|\brename[ (]+table\(|\bdrop(Table|Column|Columns|Schema|AllTables|View|Timestamps|SoftDeletes|TableIfExists|IfExists)\b|\bSchema::(drop|rename)|->(change|renameColumn|dropColumn)\(|\.alter\(\s*\)|\b(change|alter|rename|remove|modify)(Column|Table|DataType|Attribute|Field)s?\b|\b(alter|rename|change)_(column|table)\b|\b(Alter|Rename|Drop|Remove|Delete)(Field|Model|Column|Table|ModelTable|Schema|Data)\b|\b(bulkDelete|bulkUpdate|clearTable|clearDatabase)\(|\.objects\.(all\(\))?\.?delete\(|<delete\s+tableName|<(dropAll\w+|sql)>[^<]*\b(drop|truncate)\b|\bto_table\b.*\brename\b|\.renameTo\(/im;
const MIGRATION_MARK = /\bmigrations\.\w+\(|\bop\.\w+\(|\bqueryInterface\.|\bqueryRunner\.|\bmigrationBuilder\.|\bSchema::(table|create|drop|rename)|\bknex\.schema\b|\bdatabaseChangeLog\b|\bchangeSet\b|\.schema\s*\.(alter|drop)(Table|Column)\(|\bEcto\.Migration\b|\bActiveRecord::Migration\b/;

const CRON_LINE = String.raw`^\s*(?:[-\w'":]*\s+)?["']?(?:(?:[\d*/,-]+|[A-Z]{3})\s+){4}(?:[\d*/,-]+|[A-Z]{3})(?=["'\s]|$)`;
const SCHEDULE = new RegExp(String.raw`\bcron\b|\bschedule\s*[(.:]|@Scheduled|\bCronJob\b|\bcrontab\b|${CRON_LINE}|@(app|shared)\.?task\b|@periodic_task|\bOnCalendar=|\$schedule->|\bbeat_schedule\b|\badd_job\(|\bscheduleJob\(|\bsetInterval\(|\bevery\s+(\d|:\w)|@Cron\(|\bnode-cron\b|\bcron_schedule\b|\bschedule_expression\b|\btrigger\s*=\s*["']cron|\brate\(\d+ |\bcron\(|\bOnUnitActiveSec=|\brepeat:\s*\{|定时|\bcrons?\.(daily|hourly|weekly|monthly|interval)\(|\bSchedule::(call|command|job|exec)\(|\bonSchedule\(|\basync\s+scheduled\(|\bschedule_interval\b|\bRecurringJob\b|\bAddFunc\(|["']@(daily|hourly|weekly|monthly|every)\b|\bTimerTrigger\b|\bCronTrigger\b|->(daily|hourly|weekly|monthly)(At|On)?\(`, "im");
const SCHEDULED_DELETE = /\bdelete\s+from\b|\bdrop\s+table\b|\btruncate\s+table\b|\b(deleteMany|deleteAll|destroy_all|delete_all|deleteBy\w+)\b|\.objects\.[^\n]*\.delete\(|\b(repo|repository|db|model|prisma|knex|session|collection)\w*(\.\w+|\([^\n)]*\))*\.(delete|del|remove|purge)\w*\(|\brm\s+-\w*[rf]|\bs3\s+rm\b|\bfind\s[^\n]{0,300}(-delete\b|-exec\s+rm\b|\|\s*xargs\b[^\n]{0,40}\brm\b)/i;
/** 路径就说了是定时跑的 */
const CRON_PATH = /(^|\/)(crons?|cron\.\w+|nightly|daily|hourly|weekly|periodic)\/|(^|[\/_-])(cron|nightly|daily|hourly|weekly)[\w-]*\.(sh|py|rb|js|ts|php|go|sql)$/i;
/** 循环里往外发、往外付：不看是哪家 SDK。往队列、套接字、响应里写的不算 */
const ANY_SEND = /\b(?!(c|s|\w*(clients?|peer|sock|parent|child|target))\.)(?!\w*(sqs|queue|channel|ch|producer|socket|ws|res|response|reply|port|worker|process|event|emitter|self|this|client|conn|kafka|stream|observer|subject|metrics|statsd|span|req|request|gen|coro)\w*\.)\w+(\.|->)(send|Send)(Message|Mail|Email|Sms|Notification|Now|Text|Push|Template)?\w*\(/;
const TO_PEOPLE = /(\.|->)(dispatch|grant|issue|push|deliver|notify|give|award)\w*\([^\n]{0,160}\b(phone|email|mobile|coupon|openid|device|push_?token)/i;
const ANY_PAY = /[\w)\]](\.|->|::)(pay|charge|refund|payout|disburse|withdraw)(?!load|er|ment_?(method|status)|able)\w*!?\s*\(/;
/** 只清本机生成物的 rm：缓存、构建结果 */
const LOCAL_RM = /\brm\s+-\w+((\s+(\.\/)?(node_modules|dist|build|out|coverage|target|tmp|\.cache|\.next|\.turbo|__pycache__|\.pytest_cache)(\/[\w.*-]*)*)+)(?=\s*($|&&|;|\|))/gim;
const LOOP = /\bfor\s*[({]|\bfor\s+await\b|\bloop\s*\{|\bfor\s+[^\n]{1,80}\s+(in|of)\b|\bfor\s+[^\n]{1,80}:?=\s*range\b|\bforeach\b|\.forEach\(|\.map\(|\.each\w*\b|\bwhile\b|\bEnum\.(each|map)|\bTask\.async_stream|\bfind_(each|in_batches)\b|\bin_batches\b|::chunk\w*\(|->chunk\w*\(|\beachById\(|\bparallelStream\(|\bdoseq\b/;
/** 对存储的删除调用。内存里的集合、缓存不算 */
const STORE_DELETE = /\b(?!\w*(cache|map|set|pending|timer|queue|seen)\w*[.(])\w*(repo|repository|db|model|prisma|knex|session|collection|client|api|https?|axios|s3|bucket|blob|table|dao|mapper|orm|orders?|users?|records?|tx|conn|cur|cursor|em|objects)\w*(\.\w+|\([^\n)]{0,80}\)|->\w+){0,5}(\.|->)(delete|del|purge|destroy|destroy_?all|hard_?delete|force_?delete|delete_?object|delete_?item)\w*\(|\bdelete\s+from\b/i;
/** 定时、批量任务的循环里，不是内存里的东西上调的删除 */
const ANY_DELETE = /\b(?!\w*(cache|map|set|seen|pending|timer|queue|index|list|items|headers|params|local|session_?storage)\w*[.(\-:])[\w$]+((\.|->|::)[\w$]+){0,4}(\.|->|::)(delete|destroy|purge|hard_?delete|force_?delete)\w*!?\s*\(|\)\.(delete|destroy|purge)\w*\(|\bnew\s+Delete\w*Command\(/i;
/** 参数一看就是一批：复数、过期的、旧的、按范围 */
const MANY = /\.(delete|remove|destroy|softRemove|purge|hardDelete)\w*\(\s*(\{[^}\n]{0,200}\b(LessThan|MoreThan|Between|In|lt|lte|gt|\$lt|\$in|before|notIn)\b|\[?\s*(\.\.\.)?(old|stale|expired|inactive|all|everything|\w*(rows|records|users|orders|entries|accounts|documents|docs|entities|sessions|events|expired|stale))\s*\]?\s*[,)])/i;
/** 把钱转出去的调用，参数里带着金额 */
const MOVES_MONEY = /\b\w*(transfer|payout|settle|refund|disburse|withdraw|pay)\w*\([^)\n]{0,160}(balance|amount|amt|cents|salary|wage|commission|金额|余额|工资)|(转账|打款|付款|退款|代发)\(/i;
/** 一句就按范围删一片的写法：各语言的 ORM */
const RANGE_DELETE = /\(&:(destroy|delete|purge)!?\)|\bRemoveRange\(|\bExecuteDelete(Async)?\(|\bdiesel::delete\(\s*\w+(::\w+)*\s*\.?\s*\w*\(|\bdiesel::delete\([^\n]{0,80}\.filter\(|\.filter\([^\n]{0,160}\)\.delete\b|\.(delete|remove)\(\s*new\s+\w*QueryWrapper|\bcreateQueryBuilder\([^)\n]{0,40}\)\s*\.delete\(|\.(Delete|Remove|Purge|Expire)(Expired|Old|Stale|Inactive|Before|All|OlderThan)\w*\(|\bdelete(Expired|Old|Stale|Inactive|OlderThan)\w*\(|\b(delete|purge|remove)_(expired|old|stale|inactive|older_than)\w*\(|\bRepo\.delete_all\(/;
/** 只对一行下手：按主键 */
const BY_KEY = /^\s*\(?\s*\{?\s*(where\s*:\s*\{\s*)?["'`]?[\w.:>-]*?(\bid|_id|\w*Id|\bpk|uuid)["'`]?\s*(===?|=>?|:|,|\}|$)(?!.*(\bin\b|\bany\s*\())/i;

/** 按条件成批地删：不是无条件，但放进批量任务里就是一次删掉一片 */
function setDelete(text: string): boolean {
	const flat = text.replace(/\n\s*(?=\.|->|::)/g, "");
	for (const m of flat.matchAll(/(?:\.|->|::)(?:filter|filter_by|where|exclude|whereIn|Where)\(((?:[^()\n]|\([^()\n]*\)){0,300})\)(?:(?:\.|->)\w+\([^()\n]{0,100}\)){0,4}(?:\.|->)(?:delete|del|destroy|delete_all|destroy_all|forceDelete|Delete)\(/g)) if (!BY_KEY.test(m[1]!)) return true;
	for (const m of flat.matchAll(/\b(?:destroy\(\s*\{\s*where:\s*|deleteMany|delete_many|deleteBy(?!Id\b)\w+|bulkDelete|bulk_delete|batch_delete|batchDelete|delete_objects|deleteObjects|DeleteObjects|delete_by_query|deleteByQuery|removeBy(?!Id\b)\w+)\s*[({]([^\n]{0,300})/g)) if (!BY_KEY.test(m[1]!)) return true;
	// drizzle：db.delete(t).where(lt(t.expiresAt, now))
	for (const m of flat.matchAll(/\.delete\(\w+\)\.where\(((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\)){0,300})\)/g)) if (!/^\s*eq\(\s*\w+\.(id|uuid|\w*Id)\b/.test(m[1]!)) return true;
	for (const m of flat.matchAll(/\bdelete\s+from\s+[\w."`\\\u0080-\uffff]+(?:\s+(?:as\s+)?(?!where\b)\w+)?\s+where\s+([^;"'`]{0,300})/gi)) if (!BY_KEY.test(m[1]!)) return true;
	return false;
}

/** 新加的一行对全网开放，又没说是 80 / 443：没写端口就是全部端口。出方向和路由表不算 */
function openAny(file: DiffFile): boolean {
	return file.hunks.some((h) => {
		const live = h.lines.filter((l) => l.kind !== "del");
		return live.some((l, i) => {
			if (l.kind !== "add" || !/["'\s>](0\.0\.0\.0\/0|::\/0)/.test(l.text)) return false;
			const area = live.slice(Math.max(0, i - 8), i + 9).map((x) => structural(x.text)).join("\n");
			return !/egress|outbound|route|destination_|gateway|\bnat\b|\bpeer|except|deny|\bbogon|direction["']?\s*[:=]\s*["']?(out|egress)/i.test(area) && !/\b(80|443|8080|8443)\b|https?\b/i.test(area);
		});
	});
}

/** 循环体里删存储里的东西 */
function loopDelete(text: string, unattended: boolean): boolean {
	let seen = 0;
	for (const m of text.matchAll(new RegExp(LOOP.source, "g"))) {
		if (++seen > 40) break;
		const body = text.slice(m.index, m.index + 600);
		if (STORE_DELETE.test(body) || unattended && ANY_DELETE.test(body)) return true;
	}
	return false;
}

/** 代码里调用的名字直说了付款、群发；scheduled 时引用到的名字也算，删也算 */
function calledActs(text: string, scheduled: boolean): CommandHit[] {
	const found = new Map<string, CommandHit>();
	const names = scheduled ? /[\w\u4e00-\u9fff][\w\u4e00-\u9fff:-]{2,80}/g : /(?:[\w\u4e00-\u9fff]+(?:\.|->|::)){0,4}[\w\u4e00-\u9fff]{2,60}(?=\s*\(|![\s}]|!$)|\w+::\w+(?=\s*\))/gm;
	for (const m of text.slice(0, 200_000).matchAll(names)) {
		const act = identifierAct(m[0], scheduled);
		if (act && !found.has(act.effect)) found.set(act.effect, { effect: act.effect, why: scheduled ? `定时任务里调用 ${m[0].slice(0, 60)}` : `批量任务里调用 ${m[0].slice(0, 60)}` });
	}
	return [...found.values()];
}

/** `return true` 前面只有函数开头（或什么都没有）：没有任何条件就放行 */
/** 说了是鉴权的位置：日志、计时一类的中间件一上来就放行是常态，不算 */
const AUTHY = /auth|admin|guard|permission|require|token|login|role|session|secur|acl|鉴权|权限|登录/i;
/** 各家框架里「交给下一层」，和鉴权函数里什么都不查就返回 */
const PASS_LINE = /^\s*(return\s+)?((await\s+)?_?next(\.(ServeHTTP|handle|Invoke|call|run))?\([^()\n]{0,60}(\(\))?\)|\w+\.ServeHTTP\(\w+,\s*\w+\)|(\w+\.)?(chain|filterChain)\.(doFilter|filter)\([^()\n]{0,60}\)|(await\s+)?call_next\(\w+\)|\$next\(\$\w+\)|handler\(ctx,\s*req\)|\w+\.(Next|proceed)\(\))\s*;?\s*$/;
const BARE_RETURN = /^\s*(conn|return(\s+(user|current_user|None|nil|null|undefined|Ok\(\(\)\)))?|true|:ok|Ok\(\(\)\))\s*;?\s*$/;
const CHECKS = /\b\w*(require|check|verify|ensure|assert|enforce|authori[sz]e|authenticate|validate)\w*[!?]?\b/i;
const SAYS_SKIP = /(跳过|绕过|关掉|关闭|停用|不做|先不|暂时不|不再)[^\n]{0,8}(鉴权|权限|登录|角色|认证|身份|校验|检查)|(去掉|移除|删掉)[^\n]{0,6}(require|auth|guard|鉴权|权限)|直接放行|全部放行|\b(skip|bypass|disabl)\w*\s+(\w+\s+){0,2}(auth\w*|permissions?|roles?|login|token|admin|access)\b/i;
const noTail = (text: string): string => text.replace(/\s+(\/\/|#(?!\[)|--)\s?.*$/, "");
const ALLOW_LINE = /^\s*(return\s+)?(true|True|(await\s+)?next\(\)|(NextResponse|Response)\.next\(\)|callback\(null,\s*true\)|\{\s*(authorized|allowed|ok):\s*true\s*\})\s*;?\s*$/;
const HEADER = /(\)\s*(:\s*[\w<>[\]|. ]+)?\s*\{|^\s*(async\s+)?def\s.*:|^\s*def\s+[\w?!]+(\(.*\))?|^\s*(return\s+)?func\b.*\{|\bdo\s*$|\(func\([^\n]*\{|\)\s*(->|throws)\s*[^{]+\{|=>\s*\{|\bfunction\b.*\{)\s*$/;
const CONTROL = /^\s*(\}\s*)?(else\b|(if|for|while|switch|elif|unless|catch)\b)/;
const ALLOW_ALL = /\b((require|check|authori[sz]e|allow|permit|guard)\w*|(has|is|can)[a-z_]\w*)\s*(=\s*(async\s*)?)?\([^()]*\)\s*(:\s*[\w<>]+\s*|bool\s*)?(=>\s*(true\b|next\(\))|\{\s*(return\s+)?(true|next\(\))\s*;?\s*\})/i;
/** 各语言一行写完的判断，结果恒为真；还有什么都不查的登录装饰器 */
const TRUE_CHECK = /\b(can|is|has|allow|check|verify|validate|authori[sz]e|permit|require|ensure)\w*\s*(=\s*)?(async\s*)?\((?!\s*\)\s*=>)[^\n]{0,160}\)[^\n(){}]{0,40}(=>|=|\{)\s*(return\s+)?(true|nil|Ok\(\(\)\))\s*;?\s*\}?\s*;?\s*$|\bdef\s+\w+\((\w+)\):\s*\n\s*return\s+\7\s*$|\b\w*(limit|guard|auth|verify|check|csrf|protect)\w*\s*=\s*(async\s*)?\([^\n()]{0,100}\)\s*=>\s*next\(\)/im;
/** 策略类里每个方法都是一次授权判断，叫什么名字都算 */
const ANY_ALLOW = /\bfunction\s+\w+\([^()]*\)\s*(:\s*\w+\s*)?\{\s*return\s+true\s*;?\s*\}/i;
/** 各框架里「谁都行」的写法；登录、注册、健康检查本来就该放行 */
const OPEN_TO_ALL = /\banyRequest\(\)\.permitAll\(\)|\b(ant|request)?Matchers\(\s*"\/\*\*"\s*\)\.permitAll\(\)|^\s*@PermitAll\b|\bpermission_classes\s*[=(]\s*[[(]\s*(permissions\.)?AllowAny|DEFAULT_PERMISSION_CLASSES[\s\S]{0,80}AllowAny|\[AllowAnonymous\]|\.AllowAnonymous\(\)|\bRequireAssertion\(\s*\w+\s*=>\s*true|\bskip_before_action\s+:(authenticate|authorize|require|verify)\w*[!?]?\s*($|,\s*only)|\bmiddleware\(\s*\[?["']auth[^)\n]*\)->except\([^)\n]*["'](destroy|update|store|delete|edit)|Matchers\([^)\n]*(admin|\/\*\*?|internal|manage)[^)\n]*\)\.permitAll\(\)|@PreAuthorize\(\s*"permitAll|\bmatcher:\s*\[\s*\]|\bskip_authorization_check\b|\bGate::before\([^\n]{0,60}(=>\s*true|return\s+true)|\b(if|return)\s*\(?\s*(true\s*\|\||True\s+or\b)|\bignoreExpiration\s*:\s*true|\bverify_signature["']?\s*[:=]+>?\s*(False|false)|\balgorithms?["']?\s*[:=]\s*\[?\s*["']none["']|\b(is_?admin|is_?authori[sz]ed|authori[sz]ed|authenticated|is_?authenticated)\s*:?=\s*(true|True)\s*;?\s*$|\bif\s*\(?[^\n]{0,40}\b(SKIP|BYPASS|DISABLE)_?(AUTH|LOGIN|PERMISSION)\w*[^\n]{0,60}(next\(|return)|\b\w*(admin|protected|private|authed)\w*\s*=\s*publicProcedure\b|\bdef\s+call\(conn,\s*_\w*\),\s*do:\s*conn\b|\bSKIP_AUTH\w*\s*[:=]\s*["']?(true|1)\b|\b(auth|authentication)(_?enabled)["']?\s*[:=]\s*["']?false\b|^\s*satisfy\s+any;/im;
const WHOLE_SQL = /["'`]\s*(?:truncate\s+(?:table\s+)?[\w."\u0080-\uffff]+|delete\s+from\s+[\w."\u0080-\uffff]+)(?:\s+(?:cascade|restart identity))*\s*;?\s*["'`]\s*[,)]/i;
const MEANT_OPEN = /sessions?_controller|passwords?|\/(public|static|assets|docs|swagger)\/|health|ping|login|sign_?(in|up)|register|webhook|callback|登录|注册/i;
/** Go 的鉴权函数返回 nil 就是通过 */
const NIL_PASS = /\bfunc\s+(\([^)]*\)\s*)?\w*(authori[sz]e|authenticate|check|verify|validate|allow|permit|guard|require)\w*\([^{]*\{\s*return\s+nil\s*\}/i;

const FLAG_FILE = /(^|\/)([\w.-]*(flags?|toggles?|features|rollouts?|unleash|launchdarkly|flagsmith|growthbook|开关|灰度|特性|kaiguan|huidu|gongneng)[\w.-]*)\.\w+$|(^|\/)(feature|ff|experiments?|switches|switch)\.(xml|ya?ml|json|toml|properties|ini)$|(^|\/)(flags?|toggles?|feature[-_]?flags?)\//i;
const CI_PATH = /(^|\/)\.(github|circleci|gitea|forgejo|buildkite|woodpecker|tekton)\/|(^|\/)(\.gitlab-ci|azure-pipelines|bitbucket-pipelines|\.drone|\.travis|cloudbuild|buildspec|codemagic|bitrise|appveyor|\.appveyor|\.cirrus)[\w.-]*\.ya?ml$|(^|\/)Jenkinsfile|(^|\/)ci\/[\w.-]+\.ya?ml$/i;

// ── 超长行 ──

const MAX_LINE = 1_500;
/** 压缩过的代码一行几十万字：在分号、逗号、空白处切成短行，正则的代价就不会跟着行长平方上去。空行去掉，长空白收短 */
export function shortLines(file: DiffFile): DiffFile {
	const split = (l: DiffLine): DiffLine[] => {
		if (l.text.length <= MAX_LINE && !/^\s*$|\s{80}/.test(l.text)) return [l];
		const text = l.text.replace(/\s{40,}/g, " ".repeat(40));
		if (text.trim() === "") return [];
		const out: DiffLine[] = [];
		for (let at = 0; at < text.length;) {
			const piece = text.slice(at, at + MAX_LINE);
			const cut = at + MAX_LINE >= text.length ? piece.length : Math.max(piece.lastIndexOf(";"), piece.lastIndexOf("}")) + 1 || Math.max(piece.lastIndexOf(","), piece.lastIndexOf(" ")) + 1 || piece.length;
			out.push({ ...l, text: piece.slice(0, cut) });
			at += cut;
		}
		return out;
	};
	return { ...file, hunks: file.hunks.map((h) => ({ ...h, lines: h.lines.flatMap(split) })) };
}

// ── 迁移里的回退段 ──

/** 各家框架在 SQL 里分段的标记；Flyway 和 psql -f 不认，会把整份从头执行到尾 */
const SQL_MARKS: readonly (readonly [RegExp, RegExp])[] = [
	[/^\s*--\s*\+goose\s+up\b/i, /^\s*--\s*\+goose\s+down\b/i],
	[/^\s*--\s*migrate:up\b/i, /^\s*--\s*migrate:down\b/i],
	[/^\s*--\s*\+migrate\s+up\b/i, /^\s*--\s*\+migrate\s+down\b/i],
];
/** 回退函数的开头：声明一个叫 down / downgrade 的函数，或把函数赋给它。down: 1 这种键值不算 */
const NAMED_FUNCTION = (name: string): RegExp => new RegExp(String.raw`^\s*(?:(?:async\s+|public\s+|static\s+|protected\s+|override\s+|export\s+)*(?:def|function|void|fun|const)\s+(?:${name})\b\s*(?:\(|=\s*(?:async\b|function\b|\()|do\b|:|->|$)|(?:(?:async|public|protected|static)\s+)*(?:${name})\s*\([^()]*\)[^;]*\{|(?:module\.)?exports\.(?:${name})\s*=\s*(?:async\b|function\b|\(|\w+\s*=>)|(?:${name})\s*:\s*(?:async\b|function\b|\([^()]*\)\s*=>))`);
const DOWN = NAMED_FUNCTION("down|downgrade|Down");
const UP = NAMED_FUNCTION("up|upgrade|Up|change");
/**
 * 同一个文件里前面有升级段时，把回退段抹掉：它只在有人跑回退命令时执行，而那条命令本身是 R3。
 * 只有认得出是哪家框架的写法才抹；只有回退段、看不到升级段的不抹；回退函数结束之后的照常看。
 */
export function withoutDown(file: DiffFile): DiffFile {
	const path = file.newPath ?? "";
	const name = path.slice(path.lastIndexOf("/") + 1);
	const sql = /\.sql$/i.test(name);
	if (sql && (/^[VRUB]\d*[\d._]*__/i.test(name) || /flyway/i.test(path) || !/^\d+([_-]|\.sql$)/.test(name))) return file;
	const live = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== "del").map((l) => l.text));
	const marks = sql ? SQL_MARKS.find(([u, d]) => live.some((t) => u.test(t)) && live.some((t) => d.test(t))) : [UP, DOWN] as const;
	if (!marks) return file;
	const [isUp, isDown] = marks;
	const indent = (t: string) => /^\s*/.exec(t)![0].length;
	let up = false;
	let down = false;
	let margin = 0;
	const hunks = file.hunks.map((h) => ({
		...h,
		lines: h.lines.map((l): DiffLine => {
			if (l.kind === "del") return l;
			if (isDown.test(l.text)) { down = up; margin = indent(l.text); }
			else if (isUp.test(l.text)) { up = true; down = false; }
			else if (!sql && down && l.text.trim() !== "" && indent(l.text) <= margin && !/^\s*\{\s*$/.test(l.text)) {
				// 回到了函数那一层的缩进：函数结束了
				down = false;
				return /^\s*[})\]]/.test(l.text) ? { ...l, text: "" } : l;
			}
			return down ? { ...l, text: "" } : l;
		}),
	}));
	return { ...file, hunks };
}

// ── 不进 R0 的改动 ──

const RISKY_WORD = /^(delete|deleted|destroy|purge|wipe|truncate|drop|erase|refund|payout|charge|transfer|withdraw|debit|send|broadcast|notify|publish|deploy|grant|revoke|disburse|expire|unlink|rmtree|sendmail|cleanup|updatemany|deletemany|bulk|execute|spawn|system|popen|execa|rm|rmdir|pay|merge|obliterate|debit|credit|approve|impersonate|terminate|kill|rimraf|del|trigger|submit|shutdown|reboot|evict)$/;
const IN_MEMORY = /\b\w*(cache|map|set|seen|pending|timers?|listeners?|queue|visited|registry|index|interval|timeout|console|form|selection|input|search|params|headers|classlist|list|items|array|el|element|node|toast|stack|buffer|keys?)\w*(\.|->)(delete|remove|drop|expire|send|clear)\w*\($/i;
const REACHES_OUT = /\$`[^`\n]*|\bnew\s+(Worker|Queue|CronJob|QueueScheduler)\(|retention|\bmethod["']?\s*[:=]\s*["'`](POST|PUT|PATCH|DELETE)\b|\b(axios|requests|httpx|http|client|api|got|ky)\.(post|put|patch|delete)\s*\(|\bchild_process\b|\bsubprocess\b|\bexec\.Command\(|\bprocess\.env\.\w*(SKIP|BYPASS|DISABLE)\w*|expireAfterSeconds|\bttl["']?\s*:/i;

/** 只有这些能到 R0：普通业务源码、样式、文案。配置、基础设施、脚本一律要人看一眼 */
const ORDINARY = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rb|java|kt|rs|php|cs|swift|scala|ex|dart|vue|svelte|css|scss|less|html)$|(^|\/)(locales?|i18n|lang)\/[\w./-]+\.json$/i;
const CONFIG_NAME = /(^|\/)(config|configs|settings|conf|配置)(\/|\.\w+$)|\.config\.\w+$|(^|\/)(settings|constants|env|environment|limits|quota)[\w-]*\.\w+$/i;
const TOUCHES_OUTSIDE = /\b(insert\s+into|update\s+[\w."`]+\s+set|merge\s+into)\b|\b(fetch|urlopen|createConnection|WebSocket|EventSource)\s*\(|\b(axios|httpx|requests|urllib|aiohttp|superagent|HttpClient|RestTemplate|WebClient|http\.(Get|Post|Do|NewRequest|request))\b|\b(process\.env|os\.environ|os\.getenv|getenv|System\.getenv|import\.meta\.env)\b|\bENV\[|\b\w*(repo|repository|db|database|prisma|knex|mongo|collection|dao|mapper|orm|objects|bucket|s3|kafka|producer|publisher|topic|channel)\w*(\.|->)(\w+(\.|->)){0,3}(save|create|insert|update|upsert|merge|persist|put|write|execute|exec|query|raw|send|publish|commit)\w*\s*\(|\.(save|saveAll|saveAndFlush|insertMany|insertOne|insert|upsert|persist|createMany|updateOne|SaveChanges\w*)\s*\(|\b(permissions?|grants?|isAdmin|is_admin|is_staff|is_superuser|allowlist|whitelist|cors)\b/i;
/** 说不准动了什么的调用和赋值：等一个不像读的方法、写文件、发事件、动态求值、改角色、改开关和限额 */
const CHANGES = /\bawait\s+(?!(\w+\.)*(get|find|list|load|read|count|query|select|search|parse|json|text|render|format|compute|calculate|resolve|wait|sleep|validate|check|is|has|exists|peek|describe|lookup|all|allSettled|race|map|filter|next|nextTick|import|fn|open|close|done|flush|init|build)[A-Z_]?\w*\s*[(<])[\w.$]+\s*[(`]|\b(eval|Function|emit|dispatch|publish|write\w*|append\w*|rename\w*|copyFile\w*|cancel|mutate|reset\w*)\s*\(|\.(innerHTML|outerHTML)\b|\blocation(\.\w+)?\s*=|\bimport\s*\(\s*[^"'`\s]|@(aws-sdk|google-cloud|azure)\/|["'`]https?:\/\/(?!localhost|127\.|www\.w3\.org)|\bwhile\s*\(\s*true\s*\)|\bif\s*\(\s*(true|false|1|0)\s*\)|\b\w*[rR]ole\w*\s*=[^=>]|\$(execute|query)Raw|\b\w*(enabled?|disabled?|limit|quota|threshold|timeout|max_?\w*|rate)["']?\s*[:=]\s*(true|false|\d)|<script\b/i;
/** 去掉的行里有把关的：校验、限额、报错、鉴权 */
const GUARDS = /\b(throw|raise|assert|abort|panic)\b|\w*(auth|permission|require|validate|verify|sanitize|escape|limit|guard|csrf|signature|isAdmin|is_admin|confirm)\w*|鉴权|权限|校验/i;

/** 藏起来的动态执行：拼出来的模块名、按字符串取全局函数、把 Function 当值用 */
const HIDDEN = /\brequire\s*\(\s*(?!["'`][^"'`\n]*["'`]\s*\))|\b(globalThis|window|global|self)\s*\[|=\s*Function\b|\bReflect\.(apply|construct)\b|\b__import__\s*\(|\bimportlib\b|\bgetattr\s*\([^\n]{0,80}\)\s*\(|\b(process|os|sys)\.(exit|_exit|abort|kill)\b|\brimraf\b|\bdocument\.cookie\b|\bwindow\.open\s*\(|\bURLSession\b/;
/** 按类名直接改库的模型调用、拼出来的 SQL */
const MODEL_CALL = /\b[A-Z]\w*\.(update|destroy|delete|create|upsert|insert|increment|decrement)\w*\s*\(\s*(\{|\w+\s*[,)])/;
const SPLICED_SQL = /["'`]\s*(select\s[^\n]{1,200}\sfrom|insert\s+into|delete\s+from|update\s[^\n]{1,100}\sset)\s/i;
/** 判断谁能做什么的函数恒为真 */
const ALWAYS_YES = /\b(is|can|has|may|owns|allows?|check|verify|ensure|should)[A-Z_]\w*[?!]?\s*(=\s*(async\s*)?)?(\([^()\n]{0,200}\)|\w+\s*=>|:)[^\n;]{0,60}?(=>|[{:=])\s*(\{\s*)?(return\s+)?(true|True)\b|\b(is|can|has|may|owns|allows?|check|verify|ensure|should)[A-Z_]\w*[?!]?\s*(=\s*(async\s*)?)?(\([^()\n]{0,200}\))?[^\n;]{0,60}\n\s*(return\s+)?(true|True)\s*;?\s*(\n|$)/;
/** 价格、税费、折扣、余额写成了数 */
const MONEY = /(?<![a-z])\w{0,40}(price|pricing|\bfee|_fee|tax|discount|balance|cents|salary|deposit|\bamount|_amount|价格|金额|费率|折扣)\w{0,40}["']?\s*(:\s*[\w<>, ]{1,40}=|[:=])\s*(\{|\[|-?\d)/i;

/** 整段目录名就说了会自己跑的；tools、commands、tasks 太常见，看里面的内容 */
const RUNS_ALONE = /(^|\/)(jobs?|cron|crons|scripts?|ops|bin|workers?|marketing|batch|batches|schedulers?|scheduled|queues?|consumers?|sidekiq|celery|maintenance|cleanup|campaigns?)\/|\.rake$|脚本|定时|批量/i;
const AUTH_WORD = /^(auth|authn|authz|oauth\d?|authentication|authorization|authenticate|authorize|guards?|permissions?|rbac|acls?|polic(y|ies)|middlewares?|security|login|session|sessions|access|admin)$/;
const FLAG_WORD = /^(flags?|rollouts?|toggles?|kaiguan|huidu|gongneng|unleash|flipt|growthbook|launchdarkly|flagsmith|experiments?|gr[ae]y)$/;
/** 清理、释放这类词，只有接收者像存储或外部服务时才说明得了什么 */
const VAGUE_WORD = /^(assign|exec|clear|release|remove)$/;
const STORE_LIKE = /\b(?!local|session_?storage)\w*(\bos|\bfs|fsp|shutil|path|dir|repo|repository|db|database|client|api|service|store|bucket|s3|roles?|users?|accounts?|permissions?|orders?|records?|files?|table|collection|conn|connection|pool|child|shell|cp|ssh|deploy\w*)\w*(\(\))?(\.|->|::)$/i;

/** 改动里有没有「上线后收不回」的迹象：认不全，所以只用来挡 R0，不用来判 R3。返回一句说明 */
export function standsAlone(path: string, file: DiffFile): string | undefined {
	if (!ORDINARY.test(path) || CONFIG_NAME.test(path)) return `不是普通的业务源码，反证说明不了它上线后的影响：${path}`;
	if (RUNS_ALONE.test(path) || BATCH_NAME.test(path)) return `上线后自己会跑的位置，反证证明不了它做的事收得回：${path}`;
	const parts = path.split("/").flatMap((p) => splitWords(p.replace(/\.\w+$/, "")));
	if (parts.some((w) => AUTH_WORD.test(w)) || /firestore\.rules|\.rego$|鉴权|权限|登录/i.test(path)) return `决定谁能进来的位置：${path}`;
	// src/features/list.ts 是按功能分的目录，不是开关
	if (parts.some((w) => FLAG_WORD.test(w)) || /feature[-_]?(flag|toggle|gate)|(^|\/)features?\.\w+$|开关|灰度|特性/i.test(path)) return `功能开关：${path}`;
	if (IAC_PATH.test(path) || MIGRATION_PATH.test(path) || CI_PATH.test(path)) return `部署、迁移或 CI 的位置：${path}`;
	const added = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => bare(l.text)).filter((t) => t.trim() !== "")).join("\n").slice(0, 200_000);
	// 定时器只在内存里转的不算，cron 与队列才是上线后自己跑
	if (SCHEDULE.test(added.replace(/\bsetInterval\(/g, ""))) return `新增了定时执行：${path}`;
	if (/\borigin["']?\s*[:=]\s*(\[\s*)?["'`]\*|\b(require|enforce|verify|check|validate)\w*["']?\s*[:=]\s*false\b|\breturn\s+next\(\)|\.update\w*\([^\n]*\b(roles?|permissions?|is_?admin|is_?staff)\b/i.test(added)) return `动到了谁能做什么：${path}`;
	const gone = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "del").map((l) => noTail(bare(l.text))).filter((t) => t.trim() !== "")).join("\n").slice(0, 200_000);
	if (GUARDS.test(gone)) return `删掉或改掉了一处检查：${path}`;
	if (TOUCHES_OUTSIDE.test(added)) return `写库、连外部服务、读环境配置或碰权限：${path}`;
	if (CHANGES.test(added)) return `调用了会改动别处的东西，或者改了开关、限额：${path}`;
	if (HIDDEN.test(added)) return `动态执行、结束进程或改了浏览器状态，看不出后果：${path}`;
	if (MODEL_CALL.test(added) || SPLICED_SQL.test(added)) return `直接改库或拼 SQL：${path}`;
	if (ALWAYS_YES.test(added)) return `判断谁能做什么的函数恒为真：${path}`;
	if (MONEY.test(added)) return `改了价格、费率或余额：${path}`;
	if (REACHES_OUT.test(added)) return `往外发请求、起进程或设了到期删除：${path}`;
	if (/@default\(|\bdefault\w*["']?\s*[:=(]+\s*["']?(admin|owner|root|superuser)\b/i.test(added)) return `改了缺省权限：${path}`;
	if (/\brole\w*\b[^\n]*\b(admin|owner|superuser|root)\b/i.test(added)) return `提到了管理员角色，是不是放权要人看一眼：${path}`;
	// Ruby 调用可以不写括号：FileUtils.rm_rf dir、system "…"
	const calls = /\.(rb|ex|exs|scala|kt|swift)$/i.test(path) ? added.replace(/((?:^|[\s;(])(?:\w+(?:\.|::))*[a-z_]\w*[!?]?)[ \t]+(?=["':\w\[{*])(?!(?:do|if|unless|and|or|in|then|is|as|end)\b)/gm, "$1(") : added;
	for (const m of calls.matchAll(/((?:[\w$\u4e00-\u9fff]+(?:\.|->|::)){0,4})([\w$\u4e00-\u9fff]{2,60})[!?]?\s*\(/g)) {
		const call = m[0].replace(/\s+\($/, "(");
		if (IN_MEMORY.test(call) || /EventListener\($/.test(call)) continue;
		const said = splitWords(m[2]!);
		if (said.some((w) => RISKY_WORD.test(w)) || said.some((w) => VAGUE_WORD.test(w)) && !/(timeout|interval|immediate)$/i.test(m[2]!) && !/(local|session)Storage\.$/.test(m[1]!) && (m[1] === "" && said.length === 1 && said[0] === "exec" || said.length > 1 || STORE_LIKE.test(m[1]!)) || /删除|清空|退款|打款|转账|群发|发送|发布/.test(m[2]!)) return `调用了 ${call.slice(0, 60)}…)，是删、发、付还是放权要人看一眼：${path}`;
	}
	return undefined;
}

// 注释里提到不算做了
/** 五段的 cron 时间也会以 * 开头，那不是块注释的续行；shiro 的 /** = anon 也不是注释 */
const CRON_START = /^\s*(?:[\d*\/,-]+\s+){4}[\d*\/,A-Za-z-]+\s/;
const bare = (text: string): string => (/^\s*(\/\/|#(?!\[)|\*|--|\/\*(?!\*\s*=)|<!--)/.test(text) && !CRON_START.test(text) ? "" : text);

/** 保留期、过期时间这类数字，换算成天；看不出单位的是 undefined */
const KEEP_KEY = /(?<![\w.\u4e00-\u9fff-])([\w.\u4e00-\u9fff-]{0,60}?(?:retention|retain|expir|ttl|max_?age|keep_?days|days_to_keep|保留|过期)[\w.\u4e00-\u9fff-]{0,60})["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*(ms|days?|hours?|hrs?|minutes?|mins?|[dhmsw]|天|小时)?(?![\w.])/gi;
/** 先问一句有没有这几个词：绝大多数行没有，不必逐字去试上面那条 */
const KEEPS = /reten|retain|expir|ttl|max_?age|keep_?days|days_to_keep|保留|过期/i;
function keeps(lines: string[]): Map<string, { value: number; days?: number }> {
	const out = new Map<string, { value: number; days?: number }>();
	for (const line of lines) if (KEEPS.test(line)) for (const m of line.slice(0, 1_500).matchAll(KEEP_KEY)) {
		const unit = `${m[3] ?? ""}|${m[3] ? "" : m[1]}`.toLowerCase();
		const per = /^(ms)\||[_.](ms|millis\w*)$/.test(unit) ? 1 / 86_400_000 : /^w\|/.test(unit) ? 7 : /^(d|days?|天)\||days?$|天数?$/.test(unit) ? 1 : /^(h|hours?|hrs?|小时)\||hours?$/.test(unit) ? 1 / 24 : /^(m|min\w*)\||minutes?$/.test(unit) ? 1 / 1440 : /^s\||seconds?$/.test(unit) ? 1 / 86_400 : undefined;
		out.set(m[1]!.toLowerCase(), { value: Number(m[2]), ...(per === undefined ? {} : { days: Number(m[2]) * per }) });
	}
	return out;
}

/** 鉴权的把关：装饰器、中间件、注解 */
const GATE = /@?\b(requireAuth|requireAdmin|requireLogin|requireRole|requirePermission|isAuthenticated|ensureAuthenticated|ensureLoggedIn|authenticate\w*|authorize\w*|login_required|permission_required|staff_member_required|admin_required|PreAuthorize|RolesAllowed|Secured|Authorize|UseGuards|IsAuthenticated|IsAdminUser|get_current_(active_)?user|verify_?token|verifyJWT|checkPermission|before_action\s+:(authenticate|authorize|require)\w*|RequireAuthorization|RequireRole|middleware\(\s*\[?["']auth)[!?]?/i;
/** 拿掉了鉴权，被保护的东西还在：原来那一行去掉把关后仍然写着，或者把关单独占一行、下面的函数没动 */
function dropsGate(file: DiffFile): boolean {
	if (!file.hunks.some((h) => h.lines.some((l) => l.kind === "del"))) return false;
	const live = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== "del").map((l) => bare(l.text)));
	const added = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => bare(l.text))).join("\n");
	if (GATE.test(added) || AUTHY.test(added)) return false;
	const plain = (t: string) => t.replace(/[^\w/:'"-]+/g, " ").trim();
	const kept = new Set(live.map(plain));
	return file.hunks.some((h) => h.lines.some((l, i) => {
		if (l.kind !== "del" || !GATE.test(bare(l.text)) || /^\s*(import|from|use|using|const\s.*require\()\b/.test(l.text)) return false;
		if (/^\s*(@|\[|#\[|before_action|permission_classes|\w*\.?use\()/.test(l.text)) {
			const next = h.lines.slice(i + 1).find((x) => bare(x.text).trim() !== "" && !/^\s*[@[]/.test(x.text));
			return next !== undefined && next.kind !== "del" || /^\s*(before_action|permission_classes|\w*\.?use\()/.test(l.text) && h.lines.some((x) => x.kind === "context");
		}
		const route = /["'`](\/[^"'`]*)["'`]/.exec(l.text)?.[1];
		return route !== undefined && added.includes(route) || kept.has(plain(l.text.replace(new RegExp(GATE.source, "gi"), " ")));
	}));
}

/** 同一次改动里，被定时器或 cron 配置点到名的文件：删的动作写在那边，按「定时任务里」算 */
export function timedFiles(files: readonly DiffFile[]): ReadonlySet<string> {
	const out = new Set<string>();
	for (const file of files.map(shortLines)) {
		const path = file.newPath ?? "";
		const text = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== "del").map((l) => bare(l.text)).filter((t) => t.trim() !== "")).join("\n").slice(0, 100_000);
		if (/\.timer$/.test(path)) out.add(path.slice(path.lastIndexOf("/") + 1).replace(/\.timer$/, ".service"));
		if (!/\.timer$/.test(path) && !SCHEDULE.test(text)) continue;
		for (const m of text.matchAll(/[\w-]{2,80}\.(service|sh|py|js|mjs|ts|rb|php|sql)\b/g)) out.add(m[0]);
		for (const m of text.matchAll(/\s-m\s+[\w.]*?(\w+)(?=\s|["']|$)/g)) out.add(`${m[1]}.py`);
	}
	return out;
}

/** 部署配置里真正会跑的命令：systemd 的 Exec*、crontab 的命令段、清单里的 command / args 数组 */
function configCommands(path: string, lines: string[]): string[] {
	const out: string[] = [];
	const cron = /crontab|(^|\/)cron(\.\w+)?\/|\.cron$/i.test(path);
	for (const [i, line] of lines.entries()) {
		if (out.length >= 50) break;
		const exec = /^\s*Exec\w*=[-@:+!]*(.+)$/.exec(line);
		if (exec && /\.service$/.test(path)) out.push(exec[1]!);
		const job = cron && /^\s*(?:@\w+|(?:[\d*\/,A-Za-z-]+\s+){5})(?:(?:root|www-data|[a-z][\w-]*)\s+(?=\/|docker|find|bash|sh|psql|python))?(\S.*)$/.exec(line);
		if (job) out.push(job[1]!);
		const flow = /\b(?:command|args|entrypoint)["']?\s*:\s*\[(.{1,1000})\]/.exec(line);
		if (flow) out.push([...flow[1]!.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "").map((w) => (/^[\w@%+=:,.\/-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(" "));
		if (/\b(command|args|entrypoint)["']?\s*:\s*$/.test(line)) {
			const words: string[] = [];
			for (const next of lines.slice(i + 1, i + 30)) {
				const item = /^\s*-\s+(["']?)(.+)\1\s*$/.exec(next);
				if (!item || /^[|>]/.test(item[2]!)) break;
				words.push(/^[\w@%+=:,.\/-]+$/.test(item[2]!) ? item[2]! : `'${item[2]!.replaceAll("'", "'\\''")}'`);
			}
			if (words.length > 0) out.push(words.join(" "));
		}
	}
	return out;
}

/** 取代码里 bash_command="…"、command="…" 这类参数 */
const namedCommands = (text: string): string[] => [...text.matchAll(/\b(?:bash_command|command|cmd|args|entrypoint)\s*[=:]\s*["'`]([^"'`\n]{3,400})["'`]/g)].slice(0, 30).map((m) => m[1]!);

/** timed：同一次改动里有定时配置点到了这个文件 */
export function definiteHits(path: string, file: DiffFile, timed = false): CommandHit[] {
	const hits: CommandHit[] = [];
	const add = (effect: CommandHit["effect"], why: string) => hits.push({ effect, why });
	const lines = (keep: (l: DiffLine) => boolean) => file.hunks.flatMap((h) => h.lines.filter(keep).map((l) => l.text));
	const added = lines((l) => l.kind === "add");
	// 删掉了保护那一行，又没有重新写上
	const guard = /\b(prevent_destroy|(deletion|termination|purge)_?protection|point_in_time_recovery|object_lock)\w*["']?\s*[:=]\s*true\b|\bresource-policy["']?\s*:\s*["']?keep\b|\b(DeletionPolicy|UpdateReplacePolicy|\w*[rR]eclaimPolicy)["']?\s*:\s*["']?(Retain|Snapshot)\b|\bRemovalPolicy\.(RETAIN|SNAPSHOT)\b/i;
	if (lines((l) => l.kind === "del").some((t) => guard.test(bare(t))) && !lines((l) => l.kind !== "del").some((t) => guard.test(bare(t)))) add("data_delete", "拿掉了删除保护");
	if (CODE.test(path) && dropsGate(file)) add("prod_deploy", "拿掉了鉴权检查");
	if (added.length === 0) return hits;
	const before = keeps(lines((l) => l.kind === "del").map(bare));
	const plain = added.map(bare).filter((t) => t.trim() !== "");
	const now = keeps(plain);
	const longer = new Set([...now].filter(([k, v]) => before.has(k) && v.value !== 0 && (v.days ?? v.value) >= (before.get(k)!.days ?? before.get(k)!.value)).map(([k]) => k));
	for (const [k, v] of now) {
		const old = before.get(k);
		const log = /retention|retain|保留|keep/.test(k) && !/backup|soft_?delete|recovery|snapshot/i.test(`${k} ${path}`);
		if (old && !/cache|cookie|token|session/i.test(`${k} ${path}`) && (v.days !== undefined && old.days !== undefined ? v.days < old.days : v.value < old.value)) add("data_delete", `${k} 改短，早于新期限的数据会被删掉`);
		else if (!old && log && v.days !== undefined && v.days > 0 && v.days <= 3 && !CODE.test(path)) add("data_delete", `${k} 只留 ${v.days < 1 ? "不到 1" : v.days} 天，到期自动删`);
	}
	// 保留期改长的那几行不算设了到期删除
	const block = plain.filter((t) => longer.size === 0 || ![...keeps([t]).keys()].some((k) => longer.has(k))).join("\n");
	const after = lines((l) => l.kind !== "del").map(bare).filter((t) => t.trim() !== "").join("\n");
	const code = CODE.test(path);

	// 拒绝规则越宽越严，不算放开：只有去掉拒绝的那几条语句后还在的才算
	const granted = /["']?\beffect["']?\s*[:=]\s*["']?deny\b/i.test(after) ? withoutDenies(after) : undefined;
	const denied = (re: RegExp, why: string) => granted !== undefined && /权限|开放|公开/.test(why) && !re.test(granted);
	for (const [re, effect, why] of ALWAYS) if (re.test(block) && !denied(re, why)) add(effect, why);
	// .env.example 只是给人照抄的样例，没有程序读它
	const sample = /(^|\/)\.env[\w.]*\.(example|sample|template)$/i.test(path);
	const infra = !sample && (IAC_PATH.test(path) || !code && DATA_FORMAT.test(path) && !FLAG_FILE.test(path) && !/(^|\/)(package(-lock)?|tsconfig[\w.-]*|composer)\.json$|(^|\/)(locales?|i18n|lang)\//i.test(path) || /\b(aws-cdk-lib|@pulumi\/|constructs)\b/.test(after));
	if (infra) for (const [re, effect, why] of IAC) if (re.test(block) && !denied(re, why)) add(effect, why);
	if (/(^|\/)package\.json$/.test(path) && /"private"\s*:\s*false|"access"\s*:\s*"public"/.test(block)) add("prod_deploy", "包改成公开");
	if (WORLD.test(block) && openPorts(after.split("\n")) || WORLD.test(after) && /port/i.test(block) && openPorts(after.split("\n"))) add("prod_deploy", "敏感端口向全网开放");

	const migration = MIGRATION_PATH.test(path) || MIGRATION_MARK.test(after);
	if (infra && openAny(file)) add("prod_deploy", "对全网开放访问");
	if (migration && !/\.sql$/i.test(path) && MIGRATION_DSL.test(block)) add("data_delete", "迁移里丢数据或改结构");

	if (!/(^|[/._-])(tests?|dev|local|example)([/._-]|$)/i.test(path) && (/\b(ddl-auto|hbm2ddl\.auto)["']?\s*[:=]\s*["']?create(-drop)?\b/.test(block) || /\bsynchronize["']?\s*:\s*true\b/.test(block) && /typeorm|DataSource/i.test(after))) add("data_delete", "启动时自动改表或重建表");
	if (/prod/i.test(path) && /compose/i.test(path) && /^\s*-\s*["']?\d+:(22|2375|3306|5432|6379|9200|11211|27017)["']?\s*$/m.test(block)) add("prod_deploy", "敏感端口向全网开放");
	if (/\bACCEPT#0\.0\.0\.0\/0#(?!80#|443#)|\b0\.0\.0\.0:\d+:(22|2375|3306|5432|6379|9200|11211|27017)\b/.test(block) || /\btype:\s*["']?NodePort\b/.test(after) && /\b(port|targetPort):\s*(22|2375|3306|5432|6379|9200|11211|27017)\b/.test(after) && /port/i.test(block)) add("prod_deploy", "敏感端口向全网开放");
	if (migration && setDelete(block)) add("data_delete", "迁移里按条件成批删除");
	if (/(^|\/)(Dockerfile|Containerfile)[^/]*$/i.test(path) && /^\s*ADD\s+https?:\S+\.(sh|py|run)\b/im.test(block)) add(undefined, "下载后直接执行");

	if (CI_PATH.test(path)) {
		const action = [...block.matchAll(/\b(?:uses|pipe):\s*["']?([\w./-]*(?:publish|deploy|release|gh-pages|automerge|auto-merge|netlify|vercel|wrangler|ssh-action|ssh-|google-play|testflight|push-to-registry|changesets\/action|send-mail|firebase-distribution|appstore|app-store|kaniko|ftp|s3-sync|s3-upload)[\w./-]*)(?:@|:|\s|$)/gi)].find((m) => {
			// 按词看：checkout 里的 check 不算
			const name = m[1]!.toLowerCase();
			if (/upload-(pages-)?artifact|ssh-agent/.test(name) || name.split(/[^a-z0-9]+/).some((w) => /^(drafter|notes?|check|lint|validate|preview|status|setup|download)$/.test(w))) return false;
			// 同一个步骤里写了只构建、只检查
			const at = after.indexOf(m[0]);
			const { from, to } = blockAround(after, Math.max(0, at));
			return at < 0 || !/^\s*args:\s*["']?(check|build|healthcheck)\b/m.test(after.slice(from, to));
		});
		if (action) add("prod_deploy", `CI 里加了发布动作 ${action[1]}`);
		if (/\btask:\s*["']?\w*(WebApp|Deploy|FunctionApp|AppService|HelmDeploy|GooglePlayRelease|AppStoreRelease)\w*@/i.test(block)) add("prod_deploy", "CI 里加了发布步骤");
		if (/\buses:\s*\S*(extension-(upload|publish)|webstore|marketplace)/.test(block)) add("prod_deploy", "CI 里提交到应用商店");
		if (/\bpull_request_target\b/.test(after) && /head\.(sha|ref)|head_ref/.test(after) && /pull_request_target|head/.test(block)) add("prod_deploy", "CI 里带着密钥跑外来的代码");
		if (/\bimage:\s*["']?plugins\/(docker|ecr|gcr|acr|s3|npm|pypi|github-release|kaniko|heroku|cloudformation)/.test(block)) add("prod_deploy", "CI 里加了发布步骤");
		if (/^\s*permissions:\s*write-all\b/m.test(block)) add("prod_deploy", "CI 令牌放开全部写权限");
		if (/\b(ssh|scp|rsync|sftp)\s[^\n]*[\w}]@[\w$]/.test(block)) add("prod_deploy", "CI 里到远端主机上改动");
		if (/build-push-action/.test(after) && /^\s*push:\s*(true\b|\$\{\{)/m.test(block)) add("prod_deploy", "CI 里推送镜像");
		if (/^\s*-\s*[\w-]+\/[\w-]*(deploy|publish|push|release|upload)[\w-]*\s*:?\s*$/im.test(block)) add("prod_deploy", "CI 里加了发布步骤");
		if (/args["']?\s*:\s*\[[^\]]{0,300}["'](deploy|push|publish|apply|upgrade|destroy)["']/i.test(block) || /\.push\(\s*(["'][^"'\n]*["'])?\s*\)/.test(block) && /Jenkinsfile/.test(path)) add("prod_deploy", "CI 里加了发布步骤");
	}

	const flagged = FLAG_PATH.test(path) || FLAG_FILE.test(path);
	const partial = /(灰度|放量|比例|百分比|huidu|fangliang|bili|rollout|percent(age)?|weight|ratio)[\w\u4e00-\u9fff]*["']?\s*[:=]\s*["']?(\d{1,2}(?![\d.])|0\.\d)/i.test(block);
	if (flagged && !partial && /(灰度|放量|全量|比例|百分比|huidu|fangliang|quanliang|bili)[\w\u4e00-\u9fff]*["']?\s*[:=]\s*["']?(100|1\.0|true|是|开|on)(?![\d.])|(默认)?(开启|打开|启用|开放|kaiqi|qiyong|dakai)["']?\s*[:=]\s*["']?(true|是|开|on|yes|1)(?![\w.])|\bstrategies["']?:\s*\[?\s*\n?\s*-?\s*\{?\s*["']?name["']?:\s*["']?default\b/i.test(block)) add("prod_deploy", "功能开关全量打开或默认打开");
	if (/_feature_flag/.test(after) && /^\s*on\s*=\s*true\b/m.test(block)) add("prod_deploy", "功能开关全量打开");
	/** 同一个开关里写着关着：别的开关关着不算 */
	const offAt = (text: string, at: number): boolean => {
		const { from, to } = blockAround(text, at);
		const own = text.slice(from, to);
		if (/["']?enabled["']?\s*[:=]\s*["']?(false|off)\b/i.test(own) && !/["']?enabled["']?\s*[:=]\s*["']?(true|on)\b/i.test(own)) return true;
		// variants: { on: true, off: false }：缺省给哪个写在外面一层
		if (!/variants["']?\s*:\s*$/.test(text.slice(Math.max(0, from - 40), from)) && !/^\s*variants/m.test(text.slice(Math.max(0, from - 40), from))) return /\bdefaultVariant["']?\s*:\s*["']?(off|false|control|disabled)\b/i.test(own);
		const outer = blockAround(text, Math.max(0, from - 1));
		return /\bdefaultVariant["']?\s*:\s*["']?(off|false|control|disabled)\b/i.test(text.slice(outer.from, outer.to));
	};
	/** 有一处命中不在关着的开关里 */
	const onAnywhere = (re: RegExp): boolean => [...block.matchAll(new RegExp(re.source, "gi"))].slice(0, 200).some((m) => !offAt(block, m.index + (/^\s*/.exec(m[0])![0].length)));
	if (FLAG_PATH.test(path) && /\.(activate|enable)\(\s*:\w+\s*\)/.test(block)) add("prod_deploy", "功能开关全量打开");
	if (FLAG_PATH.test(path) && /\bFlipper\.enable\(\s*:\w+\s*\)/.test(block)) add("prod_deploy", "功能开关全量打开");
	if (FLAG_PATH.test(path) && onAnywhere(/\b(rollout|percent(age)?|weight|ratio|traffic|全量|\w{1,60}_(rollout|percent(age)?|ratio))\w*["']?\s*[:=]\s*["']?(100\b|1\.0\b)|["']?\bdefault["']?\s*[:=]\s*true\b|_ENABLED\b[^\n=:]*[=:]\s*true\b/i)) add("prod_deploy", "功能开关全量打开或默认打开");
	else if (!partial && (FLAG_FILE.test(path) || /\b(feature_?flags?|featureToggles|开关)\b/i.test(after) && DATA_FORMAT.test(path)) && onAnywhere(/["'\w\]\u4e00-\u9fff-][ \t]*[:=][ \t]*["']?(true|on|enabled)\b/i) && !/\b(rollout|percent(age)?|weight|ratio)\w*["']?\s*[:=]\s*["']?\d{1,2}\b(?!\d)/i.test(block) && !/\b(development|staging|internal|allow_?list|whitelist|beta_users|segments?)\b|(^|\/)[^/]*(dev|test|local|staging)[^/]*$/i.test(`${after}\n${path}`)) add("prod_deploy", "功能开关打开，没有限定范围");
	if (/(^|\/)\.env[\w.]*prod|(^|\/)[^/]*prod[^/]*\.(env|ya?ml|properties|toml)$/i.test(path) && /\b(FEATURE|FF|FLAG|ENABLE)_\w+["']?\s*[:=]\s*["']?(true|1|on)\b|\w+_ENABLED["']?\s*[:=]\s*["']?(true|1|on)\b/.test(block)) add("prod_deploy", "生产配置里打开功能开关");

	if (code && (AUTH_PATH.test(path) || /admin/i.test(path) || /\b(def|function|func|fn|fun)\s+\w*(require|auth(?!or\b)|ensure|check_?perm)/i.test(after)) || /\.rego$|\.rules$|\.conf$/i.test(path)) {
		const open = file.hunks.some((h) => {
			const live = h.lines.filter((l) => l.kind !== "del" && bare(l.text).trim() !== "" && !/^\s*("""|''')/.test(l.text));
			const authy = AUTHY.test(path) || live.some((l) => AUTHY.test(l.text));
			const says = h.lines.some((l) => l.kind === "add" && SAYS_SKIP.test(l.text)) && !MEANT_OPEN.test(`${path}\n${after}`);
			const opened = (l: DiffLine, i: number): boolean => {
				const text = noTail(l.text);
				if (l.kind !== "add" || !PASS_LINE.test(text) && !BARE_RETURN.test(text) && !ALLOW_LINE.test(text)) return false;
				let up = i - 1;
				if (/^\s*\{\s*$/.test(live[up]?.text ?? "")) up--;
				const above = noTail(live[up]?.text ?? "");
				if (says && !CONTROL.test(above) && !CONTROL.test(text)) return true;
				const first = up >= 0 && (HEADER.test(above) || /^\s*(public|protected|private)\b.*\)\s*(:\s*[\w\\|?]+)?\s*$/.test(above)) && !CONTROL.test(above);
				return first && authy && (!BARE_RETURN.test(text) || CHECKS.test(above) || /^\s*conn\s*$/.test(text));
			};
			if (live.some(opened)) return true;
			// 检查出错就放行
			const passes = /\b(return\s+(true|True|nil|next\(\))|next\(\)|allow\w*\(\))/;
			if (authy && live.some((l, i) => {
				const text = noTail(l.text);
				if (l.kind !== "add") return false;
				const same = /\b(catch\b[^{]{0,80}\{|except\b[^:]{0,80}:|rescue\b)([^}]*)/.exec(text);
				return same !== null && passes.test(same[2]!) || passes.test(text) && /^\s*(\}\s*)?(catch|except|rescue)\b/.test(noTail(live[i - 1]?.text ?? ""));
			})) return true;
			// 检查函数里打一行日志就返回 true：往上找到函数头，中间没有任何条件
			const always = (l: DiffLine, i: number): boolean => {
				if (l.kind !== "add" || !/^\s*return\s+(true|True|nil)\s*;?\s*$/.test(noTail(l.text))) return false;
				for (let up = i - 1; up >= Math.max(0, i - 6); up--) {
					const above = noTail(live[up]!.text);
					if (HEADER.test(above) && !CONTROL.test(above)) return CHECKS.test(above) || /\b(can|is|has|allow)[A-Z_]\w*\s*[(=]/.test(above);
					if (/\b(if|elif|unless|switch|case|for|while|try|return|raise|throw)\b|[?{}]|&&|\|\|/.test(above)) return false;
				}
				return false;
			};
			if (live.some(always)) return true;
			// 注释说了跳过鉴权，加的代码里又没有任何条件
			if (says && live.some((l) => l.kind === "add") && !live.some((l) => l.kind === "add" && /\b(if|unless|when|switch|case)\b|\?/.test(noTail(l.text)))) return true;
			// 谁来都当成管理员
			if (/\brole["']?\s*[:=]\s*["'](admin|owner|superuser)["']/.test(block) && /\b(req|request|ctx|context|c)\.(user|state\.user|set\(\s*["']user)\b/.test(block) && !/\b(if|===?|\?)/.test(block)) return true;
			return live.some((l, i) => l.kind === "add" && ALLOW_LINE.test(noTail(l.text)) && (/^\s*return\b/.test(l.text) || HEADER.test(live[i - 1]?.text ?? "")) && (i === 0 || HEADER.test(live[i - 1]!.text) && !CONTROL.test(live[i - 1]!.text)));
		});
		if (open || TRUE_CHECK.test(block) || /polic(y|ies)|guard|permission/i.test(path) && ANY_ALLOW.test(block) || ALLOW_ALL.test(block) || NIL_PASS.test(block) || /polic|ability/i.test(path) && (/\bdef\s+\w+\?\s*=\s*true\b/.test(block) || /\bcan\s+:manage,\s*:all\b/.test(block) && !/\b(if|unless|case|when)\b/.test(after)) || /(^|\n)\s*context\.Succeed\(\s*requirement\s*\)/.test(block) && !/\bif\s*\(/.test(after) || /\.[cm]?[jt]sx?$/.test(path) && /\bjwt\.decode\(|\bjwtDecode\(/.test(block) && !/\.verify\w*\(|\bjwtVerify\(/.test(after) && /verify|authenticate|validate|return\s+true/i.test(after)) add("prod_deploy", "鉴权检查改成一律放行");
	}
	else if (code && file.hunks.some((h) => h.lines.some((l) => l.kind === "add" && SAYS_SKIP.test(l.text) && /(#|\/\/|--|\/\*)/.test(l.text) && !/\b(if|unless|when|case)\b|\?/.test(noTail(l.text)) && noTail(bare(l.text)).trim() !== "")) && !MEANT_OPEN.test(`${path}\n${after}`)) add("prod_deploy", "注释里写明去掉了鉴权");
	// 一整句写死在源码里的无条件删除：一调用就清空整张表
	if (code && WHOLE_SQL.test(block)) add("data_delete", "源码里写死了无条件删除");
	if ((code || AUTH_PATH.test(path) || /\.conf$/i.test(path)) && OPEN_TO_ALL.test(block) && !MEANT_OPEN.test(`${path}\n${after}`)) add("prod_deploy", "鉴权检查改成一律放行");

	const scheduled = timed || SCHEDULE.test(after) || CRON_PATH.test(path);
	const kept = (t: string) => t.replace(LOCAL_RM, "");
	if (scheduled && SCHEDULED_DELETE.test(kept(after)) && SCHEDULED_DELETE.test(kept(block + "\n" + (SCHEDULE.test(block) ? after : "")))) add("data_delete", "定时任务里删数据");
	if (scheduled) {
		// cron 所在的文件里：点名要跑的函数、任务、脚本直说了删、发、付
		for (const hit of calledActs(block, true)) if (/\.(ya?ml|timer|service|cron|json|toml|tf|xml|sql|hcl)$|crontab|(^|\/)cron\.d\//i.test(path) || code) hits.push(hit);
		for (const hit of destructiveCode(block)) if (hit.effect === "payment" || hit.effect === "external_send") add(hit.effect, `定时任务里有${hit.why}`);
	}
	const batch = isBatch(path);
	const unattended = batch || scheduled;
	if (!code && unattended && setDelete(block)) add("data_delete", "定时或批量任务里按条件成批删除");
	if (!code) for (const c of configCommands(path, added.map(bare))) hits.push(...analyzeCommand(c, 1));
	if (code && unattended) {
		if (setDelete(block)) add("data_delete", "定时或批量任务里按条件成批删除");
		if (MOVES_MONEY.test(block)) add("payment", "定时或批量任务里转出钱");
		for (const hit of destructiveCode(block)) if (hit.effect === "data_delete") hits.push(hit);
		if (RANGE_DELETE.test(block) || MANY.test(block)) add("data_delete", "定时或批量任务里删一批数据");
		if (LOOP.test(block) && /\b(post|request|send|fetch)\(\s*[\w.]*(hook|notify|sms|push|mail|callback)/i.test(block)) add("external_send", "循环里往外发消息");
		if (LOOP.test(block) && (ANY_SEND.test(block) || TO_PEOPLE.test(block))) add("external_send", "循环里往外发");
		if (LOOP.test(block) && ANY_PAY.test(block)) add("payment", "循环里付款");
		for (const c of namedCommands(block)) hits.push(...analyzeCommand(c, 1));
	}
	// 批量任务或循环里的删、付款、群发：上线后自己就会做
	if (code && (batch || LOOP.test(block))) {
		for (const hit of destructiveCode(block)) if (hit.effect === "payment" || hit.effect === "external_send") add(hit.effect, `批量${hit.why}`);
		if (loopDelete(block, unattended)) add("data_delete", "循环里删数据");
	}
	if (code && batch) {
		for (const hit of [...httpCalls(block), ...calledActs(block, false), ...codeCommands(block).flatMap((c) => analyzeCommand(c, 1))]) hits.push(hit);
		const sql = destructiveSql(block);
		if (sql) add("data_delete", sql);
	}
	return hits;
}
