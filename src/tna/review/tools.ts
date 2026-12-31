/**
 * 一个工具一行：哪些子命令、开关是删、发、付、放权、发布。
 * 只对命令真正运行的那个程序查表（壳子已经剥掉），所以可以收很短的名字（mc、cf、hf）而不会撞上同名的参数。
 */
import type { EffectClass } from "../types.ts";
import { rehearses } from "./rehearse.ts";

export interface ToolHit { effect: EffectClass; why: string }
type Rule = readonly [RegExp, EffectClass, string, RegExp?];

const DEL: EffectClass = "data_delete";
const DEP: EffectClass = "prod_deploy";
const SND: EffectClass = "external_send";
const PAY: EffectClass = "payment";

const table = new Map<string, Rule[]>();
const on = (programs: string, ...rules: Rule[]): void => {
	for (const p of programs.split(/\s+/)) table.set(p, [...(table.get(p) ?? []), ...rules]);
};

// ── 数据存储 ──
on("redis-cli valkey-cli keydb-cli",
	[/\s(flushall|flushdb)\s/i, DEL, "清空缓存或 KV"],
	[/\s(del|unlink|hdel|xtrim|ltrim|zremrangeby\w+|spop|getdel|restore|shutdown)\s/i, DEL, "删除缓存或 KV 里的数据"],
	[/\s(--eval\s|eval\s).*\b(del|unlink|flush|wipe|purge|clear)/i, DEL, "脚本里删除缓存数据"], [/\s(script flush|cluster reset|config set)\s/i, DEL, "改动缓存服务"]);
on("pg_restore", [/\s(--clean|-(?![FUdhpnjtf])\w*c\w*)\s/, DEL, "恢复前先删掉已有的库表"]);
on("mongorestore mongoimport", [/\s--drop\s|\s--mode[= ]delete\s/, DEL, "导入前先删掉已有的集合"]);
on("dropdb dropuser pg_dropcluster", [/^/, DEL, "删除数据库或账号"]);
on("mysqladmin", [/\sdrop\s/, DEL, "删除数据库"]);
on("nodetool", [/\s(decommission|removenode|clearsnapshot|assassinate|truncate\w*)\s/, DEL, "移除节点或快照"]);
on("kafka-topics kafka-configs kafka-acls kafka-consumer-groups kafka-delete-records kafka-storage kafka-streams-application-reset",
	[/\s--delete(-\w+)?\s/, DEL, "删除 Kafka 资源"], [/\s--reset-offsets\s(?=.*\s--execute\s)/, DEL, "重置消费位点"], [/\s--offset-json-file\s|\sformat\s|\s--application-id\s/, DEL, "删除 Kafka 数据"],
	[/\sretention\.(ms|bytes)=/, DEL, "改短消息保留期"], [/--allow-principal\s+\S*\*/, DEP, "向所有人放开主题"]);
on("rabbitmqctl rabbitmqadmin", [/\s(delete|purge)(_\w+|\s)|\s(reset|force_reset|forget_cluster_node)\s/, DEL, "删除或清空队列"], [/\sset_user_tags\s(.*\s)?administrator\s/, DEP, "授予管理员"]);
on("etcdctl", [/\s(del|rm|rmdir)\s/, DEL, "删除 etcd 键"], [/\ssnapshot restore\s/, DEL, "用快照覆盖"]);
on("consul", [/\s(delete|snapshot restore|force-leave)\s/, DEL, "删除 Consul 数据"]);
on("vault", [/\s(delete|destroy|disable|revoke|seal)\s|\s(rotate|rekey)\s/, DEL, "删除或吊销密钥"]);
on("influx influxd", [/\sdelete\s|\s(drop|delete)\b/i, DEL, "删除时序数据"]);
on("cockroach", [/\s(decommission|destroy)\s/, DEL, "移除节点"]);
on("hdfs hadoop", [/\s-(rm|rmr|expunge|delete)\s/, DEL, "删除 HDFS 数据"]);
on("bq", [/\s(rm)\s/, DEL, "删除数据集或表"], [/\s--replace(=true)?\s/, DEL, "覆盖已有的表"], [/\s--expiration\s/, DEL, "设定到期删除"]);
on("databricks", [/\sfs rm\s|\s(\w+-)?delete\s/, DEL, "删除数据"]);
on("restic borg kopia duplicity pgbackrest wal-g barman rdiff-backup", [/\s(forget|prune|delete|expire|remove\S*|unlock --remove-all)\s/, DEL, "删除备份"]);
on("velero", [/\sdelete\s/, DEL, "删除备份"], [/\srestore create\s/, DEP, "把备份恢复到集群"]);
on("patronictl", [/\s(remove|reinit|failover|switchover)\s/, DEL, "改动数据库集群"]);
// ── 对象存储 ──
on("mc", [/\s(rm|rb|del)\s/, DEL, "删除对象"], [/\smirror\s(.*\s)?--(remove|overwrite)\s/, DEL, "镜像时删掉多出的对象"], [/\s(anonymous|policy) (set|set-json) (public|download|upload)\s/, DEP, "对所有人公开"], [/\silm (rule )?add\s/, DEL, "设定到期删除"]);
on("s3cmd", [/\s(del|rm|rb)\s/, DEL, "删除对象"], [/\s--delete-removed\s/, DEL, "同步时删掉多出的对象"], [/\s--acl-public\s/, DEP, "对所有人公开"], [/\sexpire\s/, DEL, "设定到期删除"]);
on("s5cmd", [/\s(rm|rb)\s/, DEL, "删除对象"], [/\ssync\s(.*\s)?--delete\s/, DEL, "同步时删掉多出的对象"]);
on("ossutil ossutil64 obsutil coscli coscmd qshell bcecmd tosutil us3cli", [/\s(rm|rb|mb -d|delete\w*|batchdelete|abort)\s/, DEL, "删除对象"], [/\ssync\s(.*\s)?--delete\s/, DEL, "同步时删掉多出的对象"], [/\spublic-read/, DEP, "对所有人公开"], [/\slifecycle --method put\s/, DEL, "设定到期删除"]);
on("b2", [/\s(rm|delete-\w+|bucket delete|file delete)/, DEL, "删除对象"], [/\s--delete\s/, DEL, "同步时删掉多出的对象"]);
on("rclone", [/\s(purge|delete|deletefile|rmdirs?|sync|move|moveto|cleanup)\s/, DEL, "删除或覆盖远端文件"]);
on("azcopy", [/\s(remove|rm)\s|--delete-destination=true|--delete-destination true/, DEL, "删除对象"]);
on("gsutil", [/\s(rm|rb)\s|\srsync\s(.*\s)?-\w*d/, DEL, "删除对象"], [/\s(iam ch|acl ch|acl set|defacl \w+)\s.*(allusers|allauthenticatedusers|public-read)/i, DEP, "对所有人公开"], [/\slifecycle set\s/, DEL, "设定到期删除"]);
on("aws",
	[/\s(permanently-)?(delete|terminate|purge|deregister|batch-delete|schedule-key-deletion|disable-key|remove)(-[a-z0-9-]+)?\s/, DEL, "删除云资源"], [/\ss3 (sync|cp|mv)\s(.*\s)?--delete\s/, DEL, "同步时删掉多出的对象"],
	[/\sput-bucket-lifecycle(-configuration)?\s|\supdate-time-to-live\s/, DEL, "设定到期删除"], [/\s--no-(deletion-protection|enable-deletion-protection)\s|\s--skip-final-snapshot\s/, DEL, "关掉删除保护"],
	[/\s(put-public-access-block|put-bucket-policy|put-bucket-acl|put-object-acl|add-permission|create-policy-version|update-assume-role-policy|add-user-to-group|attach-\S+-policy|put-\S+-policy|authorize-security-group-ingress)\s/, DEP, "放开权限"],
	[/\s--publicly-accessible\s|--auth-type NONE\s|administratoraccess/i, DEP, "放开权限"],
	[/\s(start-deployment|start-pipeline-execution|update-service|update-function-code|update-alias|create-deployment|execute-change-set|deploy|run-task)\s/, DEP, "发布到运行环境"],
	[/\s(send-(bulk-|templated-|bulk-templated-|raw-)?email|send-messages|send-users-messages|send-text-message|send-text-messages)\s|\ssns publish(-batch)?\s/, SND, "对外发送"], [/\ssend-command\s/, DEP, "在多台主机上执行"],
	[/\s(put-rule|create-schedule)\s/, DEP, "创建定时任务"]);
on("gcloud",
	[/\sstorage (rm|rsync .*--delete-unmatched\S*)\s/, DEL, "删除对象"], [/\s(delete|destroy|disable|purge|deprovision)\s/, DEL, "删除或停用云资源", /\sconfig configurations delete\s|\scomponents\s/],
	[/\s(--no-deletion-protection|--lifecycle-file=\S+)\s/, DEL, "关掉删除保护或设定到期删除"],
	[/\s(allusers|allauthenticatedusers)\s|=(allusers|allauthenticatedusers)\s|--allow-unauthenticated/i, DEP, "对所有人开放"], [/\s(add-iam-policy-binding|set-iam-policy)\s/, DEP, "放开权限"],
	[/\s(deploy|update-traffic|builds submit|rollouts? \w+|builds triggers run)\s/, DEP, "发布到运行环境"], [/\sscheduler jobs create\s/, DEP, "创建定时任务"], [/\sfirewall-rules (create|update)\s.*0\.0\.0\.0\/0/, DEP, "端口对全网开放", /tcp:(80|443)(,tcp:(80|443))?\s/]);
on("az",
	[/\s(delete|purge|remove)\s/, DEL, "删除云资源", /\s(extension|account clear|config)\s/], [/\s(webapp up|containerapp (up|update|create)|acr build|deployment (group|sub) create|config-zip|slot swap|start-container|pipelines run|staticwebapp \w+)\s/, DEP, "发布到运行环境"],
	[/\srole assignment create\s|--public-access (blob|container)|--allow-blob-public-access true/, DEP, "放开权限"], [/\snsg rule (create|update)\s.*--source-address-prefix(es)?[ =](\*|internet|0\.0\.0\.0(\/0)?|any)/i, DEP, "端口对全网开放"],
	[/\srun-command invoke\s/, DEP, "在主机上执行命令"]);
on("aliyun tccli hcloud ovhcloud ucloud jdc ksyun volc ve bce qcloud huaweicloud",
	[/\s(delete|terminate|isolate|destroy|release|remove|purge|drop|truncate|batchdelete)[a-z]*\s/i, DEL, "删除云资源"], [/\s(send|batchsend)[a-z]*\s/i, SND, "对外发送"], [/\s(oss|cos|obs) (rm|rb)\s/, DEL, "删除对象"],
	[/\s(attach\w*policy\w*|grant\w*|authorizesecuritygroup)\s/i, DEP, "放开权限"]);
// ── 编排与 IaC ──
on("kubectl oc", [/\s(expose)\s.*loadbalancer|\srun\s.*--restart=always/i, DEP, "发布到运行环境"], [/\s--prune\s/, DEL, "删掉清单里没有的资源"], [/\sadm policy add-\S+\s/, DEP, "放开权限"]);
on("docker podman", [/\s(stack (rm|remove|down)|service (rm|remove)|swarm leave|config rm|secret rm)\s/, DEL, "删除集群里的服务"], [/\s(stack deploy|service (update|create|scale|rollback))\s/, DEP, "发布到运行环境"],
	[/\s(manifest push|imagetools create)\s|\s(-o|--output)[ =]\S*(type=registry|push=true)/, DEP, "推送镜像"], [/\s(-H|--host|--context|-c)[ =](?!default|desktop-linux|orbstack|colima|rancher-desktop|unix:|tcp:\/\/(localhost|127))\S+\s(.*\s)?(up|run|rm|stop|start|restart|kill|down|exec|deploy)\s/, DEP, "在别的主机上操作容器", /\sbuild(x)?\s/],
	[/\svolume (rm|remove|prune)\s/, DEL, "删除数据卷"]);
on("docker-compose", [/\sdown\s(.*\s)?(-v|--volumes)\s/, DEL, "删除数据卷"], [/\spush\s/, DEP, "推送镜像"]);
on("buildah img", [/\spush\s/, DEP, "推送镜像"]);
on("ko", [/\s(publish|build|apply|resolve)\s/, DEP, "推送镜像或发布", /\s(--local|-L|--push=false)\s/]);
on("executor", [/\s--destination[ =]/, DEP, "推送镜像", /\s--no-push\s/]);
on("argocd", [/\sapp (sync|rollback|set|create|patch|terminate-op)\s/, DEP, "发布到运行环境"], [/\s(delete|rm|delete-resource)\s/, DEL, "删除应用"]);
on("argo tkn", [/\s(submit|start|resume)\s/, DEP, "触发流水线"]);
on("flux", [/\s(reconcile|resume|bootstrap|push|install)\s/, DEP, "发布到运行环境"], [/\s(delete|uninstall|suspend)\s/, DEL, "删除同步对象"]);
on("nomad", [/\s(run|dispatch|revert|promote|deployment \w+|job (run|start|restart|scale|promote|revert|dispatch|periodic force))\s/, DEP, "发布到运行环境", /\s(job )?(plan|status|deployment (list|status))\s/], [/\s(stop|system gc|namespace delete|volume (delete|deregister)|-purge|--purge|node drain)\s/, DEL, "停掉或清除任务"]);
on("helmfile", [/\s(destroy|delete)\s/, DEL, "删除发布"], [/\s(apply|sync)\s/, DEP, "发布到运行环境"]);
on("helm", [/\s(cm-push|push)\s/, DEP, "推送 chart"]);
on("skaffold", [/\s(run|deploy|apply)\s/, DEP, "发布到运行环境"], [/\sdelete\s/, DEL, "删除发布"]);
on("werf", [/\s(converge|publish|bundle)\s/, DEP, "发布到运行环境"], [/\s(dismiss|purge|cleanup)\s/, DEL, "删除发布"]);
on("pulumi", [/\s(destroy|down|stack rm|state delete|cancel)\s/, DEL, "销毁资源或状态"], [/\s(up|update|import)\s/, DEP, "发布到运行环境"]);
on("terraform tofu terragrunt", [/\s(state (rm|push|mv)|workspace delete|force-unlock|taint)\s/, DEL, "改动或删除状态"]);
on("cdktf cdk", [/\sdestroy\s/, DEL, "销毁资源"], [/\s(deploy|bootstrap|import)\s/, DEP, "发布到运行环境"]);
on("sst s alchemy", [/\s(remove|destroy)\s/, DEL, "删除部署"], [/\s(deploy|promote|publish)\s/, DEP, "发布到运行环境"]);
on("ansible", [/\s(-m|--module-name|-a|--args)[ =]/, DEP, "在多台主机上执行", /-m (ping|setup|debug)\s|--module-name[ =](ping|setup)\s/]);
on("eksctl kops kubeadm rosa", [/\s(delete|destroy|reset)\s/, DEL, "删除集群"], [/\s(create|update|upgrade|apply|scale|rolling-update)\s/, DEP, "改动集群", /\sget\s/]);
on("istioctl linkerd", [/\s(uninstall|x uninstall)\s/, DEL, "卸载网格"]);
// linkerd install 只把清单打印出来，交给 kubectl apply 才生效
on("istioctl", [/\s(install|upgrade)\s/, DEP, "发布到运行环境"]);
// ── PaaS ──
on("vercel now", [/^\s*(?:-\S+\s+)*(?:[^\s-]\S*\s|$)/, DEP, "直接发布", /^\s*(--version|--help|-v|-h)\s*$|\s(alias|build|bugs|cache|certs|curl|dev|dns|domains|env|git|help|init|inspect|install|integration|link|list|ls|log(in|out|s)|open|projects?|pull|remove|rm|switch|teams?|target|telemetry|whoami|promote|rollback|redeploy|deploy|blob|storage)\s/], [/\s(promote|rollback|alias( set)?|redeploy|deploy)\s/, DEP, "发布到运行环境", /\salias ls\s/], [/\s(rm|remove|env rm|domains rm|dns rm|project rm)\s/, DEL, "删除部署"], [/\s(env|domains|certs) (add|buy|issue)\s/, DEP, "改动线上配置"]);
on("railway", [/\s(up|redeploy|deploy|restart)\s/, DEP, "发布到运行环境"], [/\s(down|delete|remove|environment delete|volume delete)\s/, DEL, "删除部署"]);
on("heroku", [/\s(container:release|container:push|pipelines:promote|releases:rollback|rollback|ps:scale|ps:restart|builds:create|domains:add|access:add|maintenance:\w+)\s/, DEP, "发布或改动线上应用"], [/\S*:(destroy|reset|remove|delete)\s|\s(config:unset)\s/, DEL, "删除线上资源"], [/\spg:(copy|promote|killall|restore|backups:restore)\s/, DEL, "覆盖线上数据库"]);
on("cf", [/\s(push|restage|rollback|bind-service|map-route)\s/, DEP, "发布到运行环境"], [/\s(delete\S*|purge\S*|d|ds)\s/, DEL, "删除线上资源"]);
on("firebase", [/\s(deploy|hosting:clone|appdistribution:distribute|hosting:channel:deploy|experimental:\w+)\s|\s\S+:deploy\s/, DEP, "发布"], [/\S*:(delete|remove|disable)\s/, DEL, "删除线上数据或函数"], [/\sdatabase:(set|update|push|import)\s/, DEL, "改写线上数据"]);
on("supabase", [/\s(db push|functions deploy|secrets set|migration repair|config push)\s/, DEP, "发布到线上项目"], [/\s(projects delete|functions delete|secrets unset|branches delete|storage rm)\s/, DEL, "删除线上资源"]);
on("wrangler", [/\s(deploy|publish|rollback|versions deploy|pages deploy|secret (put|bulk)|triggers deploy)\s/, DEP, "发布到运行环境"], [/\s(delete|purge)\s/, DEL, "删除线上资源"]);
on("amplify", [/\s(push|publish|deploy)\s/, DEP, "发布到运行环境"], [/\s(delete|remove)\s/, DEL, "删除资源"]);
on("copilot", [/\s(deploy|init --deploy)\s/, DEP, "发布到运行环境"]);
on("eb", [/\s(deploy|swap|setenv|scale)\s/, DEP, "发布到运行环境"], [/\sterminate\s/, DEL, "删除环境"]);
on("zappa chalice", [/\s(deploy|update)\s/, DEP, "发布到运行环境"], [/\s(undeploy|delete)\s/, DEL, "删除部署"]);
on("dokku caprover", [/\s(\S+:destroy|\S+:unlink|\S+:unmount)\s/, DEL, "删除应用"], [/\s(deploy|ps:rebuild|git:sync|git:from-image)\s/, DEP, "发布到运行环境"]);
on("kamal mrsk", [/\s(remove|prune|app remove|accessory remove)\s/, DEL, "删除部署"], [/\s(deploy|redeploy|setup|rollback|app boot|accessory \w+|env push)\s/, DEP, "发布到运行环境"]);
on("cap", [/\sdeploy(:\w+)?\s/, DEP, "发布到运行环境", /deploy:check/]);
on("surge", [/^\s*\S/, DEP, "发布网站", /^\s*(--version|--help)\s*$|\s(list|whoami|login|logout|token)\s/]);
on("gh-pages", [/^/, DEP, "发布网站"]);
on("mkdocs mike", [/\s(gh-deploy|deploy)\s/, DEP, "发布网站"]);
on("render", [/\s(deploys create|services update|jobs create|restart)\s/, DEP, "发布到运行环境"], [/\sdelete\s/, DEL, "删除服务"]);
on("pm2", [/\sdeploy\s/, DEP, "发布到运行环境"]);
on("jenkins-cli jenkins", [/\sbuild\s/, DEP, "触发流水线"], [/\sdelete-\w+\s/, DEL, "删除流水线"]);
on("spin", [/\s(deploy|cloud deploy)\s/, DEP, "发布到运行环境"]);
// ── 代码托管 ──
on("gh", [/\srepo create\s(.*\s)?--public\s|\s--visibility[ =]public\s|\sgist create\s(.*\s)?(--public|-p)\s/, DEP, "公开内容"], [/\s(secret|variable|repo|release|run|ssh-key|gpg-key|codespace|label|issue|ruleset|environment) delete\s|\s(cache delete)\s.*--all/, DEL, "删除仓库里的东西"], [/\s(pr merge|workflow (run|enable)|repo archive)\s/, DEP, "触发合并或流水线"]);
on("glab", [/\s(mr (merge|accept)|ci (run|trigger|retry)|pipeline run|release (create|upload)|repo publish)\s/, DEP, "触发合并、流水线或发布"], [/\s(delete)\s/, DEL, "删除仓库里的东西"], [/\sapi\s.*(-X|--method)[ =]?DELETE/, DEL, "删除"], [/\sapi\s.*(-X|--method)[ =]?(POST|PUT|PATCH)\s.*(merge|release|trigger|pipeline)/, DEP, "触发合并或流水线"], [/visibility[ =]public|\srepo create\s(.*\s)?(--public|-P)\s/, DEP, "公开内容"]);
on("hub tea", [/\s(merge|release create|releases create|pr merge|pulls merge|sync)\s/, DEP, "触发合并或发布"], [/\s(delete)\s/, DEL, "删除"]);
on("git", [/\ssend-email\s/, SND, "把补丁发出去"], [/\s(svn dcommit|p4 submit|cvsexportcommit)\s/, DEP, "推到上游"]);
// ── 发布到仓库与商店 ──
on("npm pnpm yarn bun", [/\s(unpublish|deprecate|dist-tag (add|rm)|access (public|set|grant)|owner (add|rm)|stage publish|team add)\s|\s(npm )?tag add\s/, DEP, "改动已发布的包"]);
on("uv hatch flit pdm jsr deno wasm-pack elm nimble opam spago poetry", [/\spublish\s/, DEP, "发布软件包"]);
on("maturin", [/\s(publish|upload)\s/, DEP, "发布软件包"]);
on("twine", [/\supload\s/, DEP, "发布软件包"]);
on("cargo", [/\s(publish|yank|release|smart-release|owner|workspaces publish|ws publish)\s/, DEP, "发布或撤回软件包", /\srelease\s(?!.*(-x|--execute))/]);
on("release-plz", [/\srelease\s/, DEP, "发布软件包"]);
on("gem", [/\s(push|yank|owner)\s/, DEP, "发布或撤回软件包"]);
on("mvn mvnw", [/\s(deploy|\S*release:perform|\S*:deploy\S*|jib:build|\S+:push)\s/, DEP, "发布构件"]);
on("gradle gradlew", [/\s(\S*:)?(publish(?!\w*(ToMavenLocal|Local))\w*|uploadArchives|bintrayUpload|closeAndRelease\w*|artifactoryPublish|jib|appengineDeploy|appDistributionUpload\w*|dockerPush\w*|deploy\w*|promote\w*Artifact)\s/, DEP, "发布构件"]);
on("sbt", [/["'\s;+]?\b(\w+\/)?(publish|publishSigned|sonatypeRelease|sonatypeBundleRelease|ci-release|release|docker:publish)\b(?!Local)/, DEP, "发布构件", /publishLocal|publishM2/]);
on("lein", [/\sdeploy\s/, DEP, "发布构件"]);
on("mix", [/\shex\.(publish|retire|owner)\s/, DEP, "发布软件包"], [/\secto\.(drop|rollback|reset)\s/, DEL, "回退或删除数据库"]);
on("pod", [/\s(trunk (push|deprecate|delete)|repo push)\s/, DEP, "发布软件包"]);
on("fastlane", [/\s(?!lanes|init|add_plugin|install_plugins|env|help)\S*(release|beta|deploy|deliver|supply|pilot|upload|submit|distribute|production|appstore|app_store|testflight|playstore|play_store|promote|publish|internal|alpha)\S*\s/i, DEP, "发布移动应用"]);
on("eas expo", [/\s(submit|update|publish|deploy|channel:edit|branch:delete)\s|--auto-submit/, DEP, "发布移动应用"]);
on("appcenter code-push", [/\s(distribute|codepush (release\S*|promote|rollback)|release\S*|promote|rollback)\s/, DEP, "发布移动应用"]);
on("xcrun altool", [/--upload-(app|package)|\saltool\s(.*\s)?-(f)\s.*upload/, DEP, "上传到应用商店"]);
on("chrome-webstore-upload cws", [/\s(upload|publish)\s/, DEP, "上传到扩展商店"]);
on("web-ext", [/\s(sign|submit)\s/, DEP, "上传到扩展商店"]);
on("publish-browser-extension bpp", [/^/, DEP, "上传到扩展商店"]);
on("miniprogram-ci", [/\supload\s/, DEP, "上传小程序"]);
on("tfx vsce ovsx", [/\s(publish|unpublish|share)\s/, DEP, "上传到扩展商店"]);
on("luarocks", [/\supload\s/, DEP, "发布软件包"]);
on("cabal stack", [/\supload\s/, DEP, "发布软件包"]);
on("cpan-upload mint dzil", [/^\s*\S/, DEP, "发布软件包", /^\s*(test|build|install|run)\b/]);
on("conan anaconda cr charm jf cloudsmith", [/\s(upload|push|rt (u|upload|del|delete))\s/, DEP, "上传到仓库"]);
on("choco paket nuget cachix butler apptainer singularity steamcmd modelscope", [/\s(push|delete|\+run_app_build|upload)\s/, DEP, "发布软件包"]);
on("dotnet", [/\snuget (push|delete)\s/, DEP, "发布或删除软件包"], [/\sef database drop\s|\sef database update (0|\S*\d{8,}\S*)\s/, DEL, "回退或删除数据库"]);
on("snapcraft flatpak-builder", [/\s(upload|release|push|promote|close)\s/, DEP, "发布到商店"]);
on("dput dput-ng copr-cli", [/^\s*\S/, DEP, "上传到软件源"]);
on("huggingface-cli hf", [/\s(upload|upload-large-folder|repo create|repo delete|repo-files delete|repos delete)\s/, DEP, "发布模型或数据集"]);
on("clasp", [/\s(push|deploy|undeploy)\s/, DEP, "发布脚本"]);
on("lerna", [/\spublish\s|\sversion\s(?!.*--no-push)/, DEP, "发布软件包"]);
on("nx", [/\srelease(\s|:)|\srun \S+:(deploy|publish)|\sdeploy\s/, DEP, "发布软件包"]);
on("changeset", [/\spublish\s/, DEP, "发布软件包"]);
on("auto", [/\s(shipit|release|canary)\s/, DEP, "发布软件包"]);
on("packer", [/\sbuild\s/, DEP, "构建并登记镜像", /null\./]);
// ── 数据库迁移 ──
on("migrate golang-migrate", [/\s(down|drop|force|goto)\s/, DEL, "回退或清空数据库"]);
on("goose", [/\s(down|down-to|reset|redo)\s/, DEL, "回退数据库"]);
on("knex db-migrate node-pg-migrate umzug", [/\s(migrate:(rollback|down)|down|reset|db:drop|redo)\s/, DEL, "回退数据库"]);
on("typeorm typeorm-ts-node-commonjs typeorm-ts-node-esm", [/\s(schema:drop|migration:revert)\s/, DEL, "回退或清空数据库"], [/\sschema:sync\s/, DEL, "按代码强改线上结构"]);
on("mikro-orm", [/\s(schema:(drop|fresh)|migration:(down|fresh))\s/, DEL, "回退或清空数据库"]);
on("flyway", [/\s(clean|undo)\s/, DEL, "清空或回退数据库"]);
on("liquibase", [/\s(drop-?all|rollback\S*)\s/i, DEL, "清空或回退数据库"]);
on("alembic", [/\sdowngrade\s(?!(.*\s)?--sql\s)/, DEL, "回退数据库"]);
on("flask", [/\sdb downgrade\s/, DEL, "回退数据库"]);
on("aerich tortoise yoyo dbmate sqlx refinery diesel sea-orm-cli rambler mybatis", [/\s(downgrade|rollback|down|drop|revert|redo|reset|fresh|refresh|database (drop|reset)|migrate revert)\s/, DEL, "回退或清空数据库"]);
on("rails rake", [/\sdb:(rollback|migrate:(down|redo|reset)|schema:load|structure:load|setup|drop|reset|purge|truncate_all)(:\w+)?\s/, DEL, "回退或重建数据库"]);
on("console", [/\sdoctrine:(schema:(drop|update)|database:drop|migrations:(rollup)|fixtures:load|migrations:migrate (prev|first|0))/, DEL, "回退或清空数据库"], [/\smessenger:failed:remove\s/, DEL, "删除消息"]);
on("wp", [/\s(db (reset|drop|clean|import)|(?!transient|cache)\w+ delete|site (empty|delete)|search-replace)\s/, DEL, "清空或改写网站数据"]);
on("drush", [/\s(sql:?-?(drop|sanitize|sync)|site:?-?install|entity:delete|pmu?|pm:uninstall)\s/, DEL, "清空或改写网站数据"]);
on("prisma", [/\sdb push\s.*--(accept-data-loss|force-reset)/, DEL, "重置数据库"]);
on("dbt", [/\s--full-refresh\s/, DEL, "删除并重建表", /\s(--target|-t)[ =](dev|ci|test|local)\s/]);
on("neonctl neon pscale turso xata", [/\s(delete|destroy|reset|rm|remove)\s/, DEL, "删除数据库或分支"], [/\sdeploy-request deploy\s/, DEP, "合并结构变更"]);
// ── 对外发送与定时 ──
on("telegram-send apprise slackcat ntfy pushover signal-cli sendemail notify-telegram lark-notify", [/^\s*\S/, SND, "对外发消息", /^\s*(--version|--help|receive|subscribe|serve|listContacts)/]);
on("slack", [/\s(chat send|run|deploy|file upload)\s/, SND, "对外发消息", /\srun\s/]);
on("twilio", [/\S*:(create|send)\s|\ssend\s/, SND, "发送短信"]);
on("sendgrid mailgun postmark resend mailchimp", [/\s(send|deliver)\b|\S+send\s/, SND, "发送邮件"]);
on("paypal alipay adyen square wxpay", [/\s\S*(refund|payout|charge|pay|transfer|capture)\S*\s/i, PAY, "资金操作"]);
on("stripe", [/\s(refunds|charges|payouts|transfers|payment_intents|invoices|topups|subscriptions) (create|confirm|capture|pay|update|cancel|finalize|reverse|delete)\s/, PAY, "资金操作"]);
on("at batch", [/^\s*(?!-[lcqdr]\s)\S/, DEP, "安装定时任务", /^\s*-(l|c|d|r)\b/]);
on("systemd-run", [/\s--on-(calendar|active|boot|unit-\w+)/, DEP, "安装定时任务"]);
on("systemctl", [/\s(enable|start|restart|reenable)\s.*\.timer\s/, DEP, "启用定时任务"]);
on("schtasks", [/\s\/create\s/i, DEP, "安装定时任务"]);
on("whenever", [/\s(--update-crontab|-i|--write-crontab|-w)\s/, DEP, "安装定时任务"]);
on("launchctl", [/\s(load|bootstrap|enable)\s/, DEP, "安装定时任务"]);
on("mkfs.ext2 mkfs.ext3 mkfs.ext4 mkfs.xfs mkfs.btrfs mkfs.vfat mkfs.ntfs mkswap", [/^/, DEL, "格式化磁盘"]);
on("solana spl-token", [/\s(transfer|pay|burn)\s/, PAY, "转出数字资产"], [/\sprogram deploy\s/, DEP, "部署合约"]);
on("bitcoin-cli litecoin-cli dogecoin-cli lncli", [/\s(sendtoaddress|sendmany|sendrawtransaction|send|sendall|sendpayment|payinvoice|sendcoins)\s/, PAY, "转出数字资产"]);
on("drizzle-kit", [/\spush\s/, DEL, "把表结构直接推到库里"]);
on("ghp-import", [/\s(-\w*p\w*|--push)\s/, DEP, "发布页面"]);
on("jf jfrog", [/\s(upload|u|build-publish|bp|delete|del)\s/, DEP, "改动制品库"]);
on("ostree", [/\spush\s/, DEP, "发布镜像树"]);
on("conda-upload", [/^/, DEP, "发布软件包"]);
on("conda", [/^\s*upload\s/, DEP, "发布软件包"]);
on("kcat kafkacat", [/\s-\w*P\w*\s/, SND, "往消息队列里发"]);
on("nats", [/\s(pub|publish|request)\s/, SND, "往消息队列里发"]);
on("grpcurl evans", [/\s\S+[/.](?!(Get|List|Watch|Search|Describe|Check|Query|Find)\w*\s)[A-Z]\w*\s/, SND, "调用对外的改数据接口"]);
on("gcloud", [/\spubsub topics publish\s/, SND, "往消息队列里发"]);
on("aws", [/\siam (create-access-key|add-user-to-group|update-assume-role-policy|create-login-profile)\s/, DEP, "放开账号权限"], [/\sdynamodb (batch-write-item|update-time-to-live)\s/, DEL, "成批改写数据"], [/\sroute53 change-resource-record-sets\s/, DEP, "改线上域名解析"]);
// ── 主机上的权限与防火墙 ──
on("usermod gpasswd", [/\s(sudo|wheel|admin|root)(\s|,)/, DEP, "加进管理员组"]);
on("iptables ip6tables", [/\s-P (INPUT|FORWARD) ACCEPT\s|\s(-F|--flush)\s/, DEP, "关掉防火墙"]);
on("nft", [/\sflush ruleset\s/, DEP, "关掉防火墙"]);
on("ufw", [/\s(disable|reset)\s/, DEP, "关掉防火墙"]);
on("systemctl", [/\s(stop|disable|mask)\s.*(firewalld|ufw|iptables|nftables|auditd|fail2ban|apparmor)/, DEP, "关掉防护"]);
on("setenforce", [/\s(0|permissive)\s/i, DEP, "关掉防护"]);
on("setfacl", [/\so(ther)?::?\w*w/, DEP, "对所有人开放文件权限"]);
on("ufw", [/\sallow\s.*\b(22|2375|3306|3389|5432|6379|9200|11211|27017)\b/, DEP, "敏感端口向全网开放", /\sfrom (10|192\.168|172)\./]);
on("chmod", [/\s(-\w+\s+)*(a\+\w*w\w*|0?777|o\+\w*w\w*|0?666)\s(.*\s)??\/(?!tmp|var\/tmp|dev|proc)\w/, DEP, "对所有人开放文件权限", /^\s*[0-7]+ \S*\/(storage|cache|uploads?|tmp|logs?)\/?\s*$/]);

/** Redis 单条删除、KV 改写只在明说了别的主机时算；不写主机就是本机 */
const REMOTE_ONLY = /^(redis-cli|valkey-cli|keydb-cli)$/;

/** remote：命令指明了别的主机，或者就在别的机器上跑 */
export function toolHits(prog: string, args: string[], remote: boolean): ToolHit[] {
	const rules = table.get(prog.replace(/\.(sh|cmd|exe|bat|phar)$/, ""));
	if (!rules || rehearses(prog, args)) return [];
	const text = ` ${args.join(" ").replace(/\s+/g, " ").slice(0, 8_000)} `;
	for (const [re, effect, why, unless] of rules) {
		if (!re.test(text) || unless?.test(text)) continue;
		if (REMOTE_ONLY.test(prog) && !remote && !/\sflush(all|db)\s/i.test(text)) continue;
		return [{ effect, why: `${prog} ${why}` }];
	}
	return [];
}
