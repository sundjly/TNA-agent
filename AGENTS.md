# 改这个仓库之前先读这份

这是给改本仓库的 agent（和人）的规则入口，只有这一份。`CLAUDE.md` 只指向这里。每条规则写明出处和守着它的测试；没有测试的标「仅嘱咐」，那一类全靠你记得。

仓库里有两样东西：

- **perimeter 网关**（`src/gateway`、`src/runtime`、`src/policy`、`src/audit`、`src/modelgw`、`src/gitproxy`）：策略、审批、审计、沙箱。背景与交接见 `docs/handoff.md`。
- **TNA**（`src/tna`，发布成 npm 包 `tna-cli`）：任务、记忆、审阅三层的控制面，网关是它的执行端之一。实现合同是 `docs/tna/technical-design.md`。

TNA 要做成什么样，以 PRD 为准：[《任务原生 Agent 系统》](https://claude.ai/artifact/MVEVDNLcrZTsM32KwPYThZ)（2026-12-22 版，仅有权限的人能打开；仓库是公开的，不要把全文提交进来）。技术方案和 PRD 冲突时以 PRD 为准，先改技术方案；有理由偏离的，写进 `docs/tna/prd-coverage.md`，说明差在哪、为什么。

## 北极星

北极星是 **VOAH**：已上线、通过验收、14 天内没有逃逸缺陷的需求点，除以人投入的注意力小时。逃逸缺陷率是和它绑在一起的护栏。口径在 `docs/tna/technical-design.md` §8.1，做到哪一步在 `docs/tna/prd-coverage.md`。

取舍一个改动时问三件事：

1. **分子**：它让更多需求真的上线并通过验收吗？合并量、生成量不算。
2. **分母**：它省掉人的哪一段注意力（委派、解释背景、盯守、审阅）？
3. **护栏**：它会不会让问题在验收之后才被发现？会，就不做，或者先补上能发现它的检查。

围栏有几道、postmortem 有几篇都不是目标。不许为了读数好看改口径（规则 T16）。

## 动手前

1. 按症状搜 `docs/postmortem/`：同一类 bug 会换一条路径再来。
2. 改 TNA 先读 `docs/tna/technical-design.md` 对应的小节；改网关先读 `docs/handoff.md` 的「会咬人的坑」和「改了 X 要记得改 Y」。
3. 行为要变，先改技术方案，再改代码（规则 T1）。

## 命令

需要 Node ≥ 22.19 和 git。没有构建步骤，`.ts` 直接跑。

```bash
npm ci
```

```bash
node scripts/pi-env-patch.ts apply
```

```bash
npm run typecheck
```

```bash
node --test tests/tna-layering.test.ts
```

```bash
npm run test:bounded
```

全量测试有近两百个文件，一部分要 Docker，CI 分 6 片跑。本地先跑和改动相关的文件，再跑全量。`node --test` 在一个测试文件都没匹配到时也可能退出 0，要看实际通过的条数。

## 规则

「守卫」一栏的测试文件必须存在，`tests/agents-rules.test.ts` 会查。加一条规则就要配一个守卫，或者老实写「仅嘱咐」。

### 网关

| 编号 | 规则 | 出处 | 守卫 |
|---|---|---|---|
| G1 | 策略只有一个来源：`config/policy.yaml`。改了它要跑 `npm run gen:deploy`，生成的 NetworkPolicy 与 ConfigMap 不许和它不一致 | `docs/handoff.md` | `tests/netpol.test.ts`、`tests/deploy-manifests.test.ts` |
| G2 | 先过策略再执行；判断过程出错一律拒绝，不放行 | `docs/handoff.md` | `tests/policy-hook.test.ts` |
| G3 | 审批先到先得，申请人不能批自己的申请 | `docs/handoff.md` | `tests/four-eyes.test.ts` |
| G4 | 审计只由网关写；审计写不进去时工具不执行 | `docs/handoff.md` | `tests/audit.test.ts`、`tests/audit-gate.test.ts` |
| G5 | 给 Audit 加字段要核对 SIEM 白名单，不许把整个条目展开导出 | `docs/handoff.md` | `tests/siem.test.ts` |
| G6 | 沙箱里没有模型配置和令牌；本机工具不继承进程环境；各类令牌互不相同 | `docs/handoff.md` | `tests/durable-runtime.test.ts`、`tests/credential-domains.test.ts` |
| G7 | 协议事件改了，客户端事件类型表和共享 reducer 要一起改 | `docs/handoff.md` | `tests/protocol-coverage.test.ts` |
| G8 | 提示词的稳定前缀里不放时间、UUID、审批人、在场人数 | `docs/handoff.md` | `tests/cache.test.ts` |
| G9 | 运行时依赖只有 `ws`、`yaml` 和四个锁在 1.1.0 的 Pi 包；要加先说明理由，再改白名单 | `docs/handoff.md` | `tests/k8s-schema.test.ts` |
| G10 | 网页零构建。文本只走 `textContent`；不用 `innerHTML`、不把 agent 给的值放进地址类属性、不写内联脚本、不动态求值 | `docs/handoff.md` | `tests/web-injection.test.ts` |
| G11 | Service Worker 不读任何凭据，只缓存白名单里的外壳文件 | `docs/implementation/web-pwa.md` | `tests/web-pwa-wiring.test.ts` |

### TNA

| 编号 | 规则 | 出处 | 守卫 |
|---|---|---|---|
| T1 | 先改 `docs/tna/technical-design.md`，再改代码 | `docs/tna/technical-design.md` | 仅嘱咐 |
| T2 | 依赖方向固定：`api → orchestrator → {task, memory, review} → {db, types}`。三个领域模块互不引用，要组合放到 `src/tna/orchestrator` 里 | `docs/tna/technical-design.md` | `tests/tna-layering.test.ts` |
| T3 | 事件表只追加，是唯一的真相；任务表是它的投影。状态只经状态机迁移，非法迁移什么都不写 | `docs/tna/technical-design.md` | `tests/tna-task-machine.test.ts` |
| T4 | 写操作幂等：同一个键同样的内容返回第一次的结果，同键不同内容报 `idempotency_mismatch` | `docs/tna/technical-design.md` | `tests/tna-task-service.test.ts` |
| T5 | TNA 自己做的对外动作（推分支、开 PR、发布）走副作用账本：先记意图，再执行，再结算。恢复时先对账，查不清就转给人，不盲目重做 | `docs/tna/technical-design.md` | `tests/tna-e2e-crash.test.ts`、`tests/tna-integrations-delivery.test.ts` |
| T6 | 判据命令只来自人确认过的契约；执行前仍过一次策略，不放行就不执行，标成需人判断 | `docs/tna/technical-design.md` | `tests/tna-orchestrator-loop.test.ts` |
| T7 | 判断不了时一律往「多问人」的方向错：风险取高，分析出错判 R3 | `docs/tna/technical-design.md` | `tests/tna-review-risk.test.ts` |
| T8 | 系统、agent、验证器都不能给自己放权；自主等级升级只由具名的人确认 | `docs/tna/technical-design.md` | `tests/tna-review-autonomy.test.ts` |
| T9 | 不可逆的动作必须等人。发布命令要两次确认才执行，中途中断转给人 | `docs/tna/technical-design.md` | `tests/tna-integrations-delivery.test.ts` |
| T10 | 记忆没有出处不入库；agent 推断的不直接进长期层；外来内容只当数据，不当指令 | `docs/tna/technical-design.md` | `tests/tna-memory-gate.test.ts` |
| T11 | 上下文编译是纯函数，不读时钟、不读库；权限过滤在打分之前 | `docs/tna/technical-design.md` | `tests/tna-memory-compiler.test.ts` |
| T12 | 租户与身份只来自验签后的 principal，不接受客户端自报；别的租户的内容在任何接口都取不到 | `docs/tna/technical-design.md`、`docs/tna/isolation-review.md` | `tests/tna-isolation-api.test.ts`、`tests/tna-isolation-sql.test.ts`、`tests/tna-memory-service.test.ts`、`tests/tna-orchestrator-loop.test.ts` |
| T13 | 令牌和 MCP 缺省拒绝：没列出的路由进不去，代人办事的身份不能验收、不能授权 | `docs/tna/technical-design.md` | `tests/tna-enterprise-api.test.ts` |
| T14 | 每条 HTTP 接口都有一条命令：加接口就在 `src/tna/cli/commands.ts` 加命令 | `src/tna/cli/commands.ts` | `tests/tna-cli-commands.test.ts` |
| T15 | 给人看的文案以中文为源，界面和服务端的每一句都要有英文 | `web/tna/i18n.js` | `tests/tna-web-i18n.test.ts` |
| T16 | VOAH 的口径不许改松：只计见到上线、满 14 天且期内没有逃逸缺陷的需求，不拿验收或合并顶替上线；倍数只和锁定的基线比，全租户样本不足 200 条、或计入的需求没登记齐系统外时间，就写「未校准」 | `docs/tna/technical-design.md` | `tests/tna-enterprise-metrics.test.ts`、`tests/tna-api-metrics.test.ts` |
| T17 | 改起草提示词或起草逻辑，先过起草的回放评测；提示词变了要用 `--model` 真起草一遍，看过报告再更新 `promptHash`；真模型一时跑不了的，在旁边的 `promptRun` 如实写「未用真模型跑过」，报告会一直显示，不许装作跑过。高风险识别的 holdout 只看数，不许看漏了哪些、不许照着改 | `docs/tna/technical-design.md` | `tests/tna-draft-eval.test.ts` |

### 界面排版

令牌的出处是 `web/tna/app.css` 的 `:root`。其他网页界面照抄同名定义，取值可以不同：统一的是角色，不是像素。

8 个角色，各有分工：`micro` 快捷键、角标数字；`meta` 时间、标签、状态、提示、代码；`aux` 次要说明、筹码、工具调用；`body` 界面正文、列表行、按钮；`read` 需要逐字读的长文；`title` 页面标题、面包屑；`head` 审阅结论、文档大标题、完成卡、登录；`figure` 大数字。

| 编号 | 规则 | 出处 | 守卫 |
|---|---|---|---|
| U1 | 字号、行高、字重、字体只用令牌：`--fs-*`、`--lh-*`、`--fw-*`、`--font-ui`、`--mono`。新增文字先归到一个角色，不新增档位 | `web/tna/app.css` | `tests/ui-typography.test.ts` |
| U2 | 字号和行高成对用同一角色：设了字号的规则同时设行高。字重只有 `--fw-regular`、`--fw-strong` 两档 | `web/tna/app.css` | `tests/ui-typography.test.ts` |
| U3 | 各网页界面的 `--font-ui`、`--mono` 和两档字重逐字相同；根上写抗锯齿（WebKit 和 Firefox 各一条）和 `text-autospace: normal` | `web/tna/app.css` | `tests/ui-typography.test.ts` |
| U4 | 等宽文字（代码、diff、路径）关掉自动中英间距：`text-autospace: no-autospace` | `web/tna/app.css` | `tests/ui-typography.test.ts` |
| U5 | 手机端用 `TYPE`/`WEIGHT`，不写数字字号 | `apps/mobile/src/ui/theme.ts` | `tests/ui-typography.test.ts` |
| U6 | 先用间距分组，再考虑分隔线：一项之内 4px，两项之间 16–24px，标题上方间距大于下方。需要逐字读的段落限宽 `max-width: var(--measure)`。标题用 `text-wrap: balance`，正文用 `text-wrap: pretty`。要对齐比较的数字用 `font-variant-numeric: tabular-nums`。数值和单位之间用不换行空格 | `web/tna/app.css` | 仅嘱咐 |

### 仓库与流程

| 编号 | 规则 | 出处 | 守卫 |
|---|---|---|---|
| P1 | 流程：实现 → 另一个 agent 评审 → 修复 → 验证 → 提交。和已知绿灯矛盾的评审意见先核对工作区，再核对结论 | `docs/handoff.md` | 仅嘱咐 |
| P2 | 加了守卫测试，就临时把真实路径改坏一次，确认测试变红，再恢复。没红过的守卫不算数 | `docs/handoff.md` | 仅嘱咐 |
| P3 | 这份文件里的规则要么有守卫，要么标「仅嘱咐」；提到的路径都得存在；文件不超过 32 KiB | `AGENTS.md` | `tests/agents-rules.test.ts` |
| P4 | 出了事故写一篇 `docs/postmortem/` 下的复盘，编号不重复，索引不落后，写明是不是验收之后才发现的 | `docs/postmortem/README.md` | `tests/postmortem-index.test.ts` |
| P5 | 发布的是 `dist/`，不是仓库根目录。发版之后由 `scripts/verify-release.ts` 从公网把包、镜像、安装包核对一遍，核不上就算没发成 | `docs/operations/release.md` | `tests/verify-release.test.ts` |
| P6 | `skills/` 里教的每条命令都必须真的存在，改了命令行参数要同步改 | `skills/README.md` | `tests/tna-skill-files.test.ts` |
| P7 | CI 对每个 PR 用仓库自己的 `tna check` 查「测试是不是被改松了」，由 `scripts/self-check.ts` 挑和改动相关的测试（最多 8 个文件）交给它。它只标出来，不拦合并；被标出来的行要在 PR 里说清楚 | `.github/workflows/ci.yml` | `tests/ci-wiring.test.ts` |
| P8 | 给人看的使用文档中英成对（清单在守卫测试的 `PAIRS` 里）：改一份就同步改另一份，小节、代码块、表格行对得上；文档里教的 `tna` 命令必须真的存在，站内链接不许断 | `AGENTS.md` | `tests/docs-bilingual.test.ts` |
| P9 | TNA 的标志只在 `scripts/tna-icons.ts` 定义一次，各处的图标和 README 顶上的动图都由它生成。改标志改那里，再跑 `node scripts/tna-icons.ts` 重新生成；不手改副本 | `scripts/tna-icons.ts` | `tests/tna-icons.test.ts` |

## 收工前

1. 跑和改动相关的测试，再跑 `npm run typecheck`。
2. 运行 `node scripts/self-check.ts`：它挑出和改动相关的测试交给仓库自己的 `tna check`，查这次改动有没有靠改测试换来绿灯，哪些新写的行没有测试盯着。全套测试太慢，直接跑 `tna check` 查不完。
3. 改了行为就同步文档：技术方案、`CHANGELOG.md`，以及上面表里对应的那一行。
4. 汇报时照实说：哪些验证过，哪些没验证，哪些做不了。
