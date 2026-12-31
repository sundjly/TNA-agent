# PRD 对照：做了什么，没做什么

对照《任务原生 Agent 系统》（2026-12-22 版），逐条核对代码，核对日期 2026-12-31。编号照用 PRD 的；要求只用自己的话概括，以 PRD 原文为准。

每条只有一个状态：

- **达到**：PRD 写的标准有测试或实测支持。在合成样本、模拟模型上测的，会写明。
- **部分**：标准里有一半成立，或只在一部分情形成立。
- **未达到**：量过，不够；或者该有的没有。
- **只能靠真实使用证明**：功能在、数能采，但标准说的是人的用时、留存这类事，没有真实团队就没有数。**现在这些数一个都没有。**
- **有意偏离**：做法和 PRD 不同，是选的，理由在[有意偏离](#有意偏离)。

现在的条数（和下面各表一致）：

| | 达到 | 部分 | 未达到 | 只能靠真实使用证明 | 有意偏离 | 合计 |
|---|---|---|---|---|---|---|
| 任务 | 6 | 2 | 0 | 3 | 0 | 11 |
| 记忆 | 4 | 4 | 1 | 1 | 0 | 10 |
| 审阅 | 4 | 2 | 1 | 2 | 3 | 12 |
| 审阅的其他要求 | 6 | 0 | 0 | 0 | 0 | 6 |
| 十步流程 | 7 | 2 | 0 | 0 | 1 | 10 |
| 架构与非功能 | 5 | 10 | 0 | 0 | 3 | 18 |
| 指标 | 0 | 1 | 1 | 17 | 0 | 19 |
| 场景与集成 | 4 | 6 | 0 | 1 | 0 | 11 |
| **合计** | **36** | **27** | **3** | **24** | **7** | **97** |

所有自动测试用的都是模拟模型或替身，没有验证过真实模型的产出质量。

## 先说最大的几处差距

1. **北极星没有数。** VOAH、相对基线的倍数、逃逸缺陷率、留存都要真实团队用起来才有，仓库里一个团队级的数都没有。
2. **两条硬指标没到。** 不可逆动作的识别（R-4）离「召回 99.5% 且零漏」还差；记忆条目使用率（M-7）离 70% 差得远。
3. **形态不同。** PRD 要的是给 20 到 200 人团队用的多租户云服务。做出来的先是一个人在自己电脑上用的工具，团队服务端可以私有部署，没有托管的云。先从个人切入，是因为一条命令就能试，不用先说服整个公司；代价就是第 1 条。
4. **缺省没有隔离，说不清的命令照放行。** 本机 agent 缺省直接跑在你的系统用户下，任务级沙箱要自己打开。没配过滤模型时，规则说不清做什么的命令只记录、不拦；运行观测页会写明，但行为不变。

## 模块一：任务

| 编号 | 要求概括 | 状态 | 现状 | 证据 | 还差什么 |
|---|---|---|---|---|---|
| T-1 | 消息自动归到对的任务，离线准确率 ≥95%；拿不准先问；归错一步撤销 | 达到（离线、合成样本） | 缺省用干活的那个模型判。中档模型盲测 80/80，另一套 126/127。撤销会把已经照做的改动和由它记下的记忆一起处理 | `src/tna/orchestrator/attribution.ts`、`tests/tna-orchestrator-messages.test.ts`、`scripts/tna-eval.ts` | 数字的局限见[数字怎么来的](#数字怎么来的)。换成便宜的小模型盲测是 73/80，不够 95%；没配模型只有 28/80，只能多问、多建新任务 |
| T-2 | 九成委派在 60 秒内确认完契约 | 只能靠真实使用证明 | 起草、改、确认都有；从委派到确认的用时有记录 | `src/tna/orchestrator/drafter.ts`、`src/tna/api/metrics.ts`、`tests/tna-draft-eval.test.ts` | 真人的用时。现在的指标给的是中位数，PRD 这一条要的是九成 |
| T-3 | 每次状态迁移有事件，任意时刻可重放 | 达到 | 状态是事件的投影；随机事件序列下，投影、重放、某一版的状态三者一致；非法迁移什么都不写 | `src/tna/task/machine.ts`、`src/tna/task/store.ts`、`tests/tna-task-machine.test.ts` | — |
| T-4 | 杀掉执行实例后 60 秒内恢复，副作用零重复 | 部分 | 真的 `kill -9`，五种情形各测一次（运行中、等审批、验证中、推送后记账前、网关被杀），每种从启动到收尾 4 到 6 秒；TNA 自己推的分支恰好一次 | `src/tna/task/effects.ts`、`src/tna/orchestrator/journal.ts`、`tests/tna-e2e-crash.test.ts`、`tests/tna-orchestrator-recovery.test.ts` | 零重复只对 TNA 自己做的动作成立，见[有意偏离](#有意偏离)第 6 条。用的是模拟 agent |
| T-5 | 子任务权限不超过父任务；父任务看得到聚合进度和阻塞链 | 达到 | 权限、自主等级只能收窄；打断额度整个需求共用；依赖没好会写明在等哪个 | `src/tna/orchestrator/subtasks.ts`、`src/tna/orchestrator/dependencies.ts`、`tests/tna-orchestrator-subtasks.test.ts` | — |
| T-6 | 自主等级按任务类型和作用域配置，降级立即生效 | 达到 | 单元是「任务类型 × 仓库」；收紧时正在跑的停下重开 | `src/tna/review/autonomy.ts`、`tests/tna-review-autonomy.test.ts`、`tests/tna-orchestrator-loop.test.ts` | L1 的逐步审批只在本机 agent 上有，见[有意偏离](#有意偏离)第 4 条 |
| T-7 | 时间、费用、打断三类预算可配，超支一律转入等待 | 部分 | 三类都会停下等人；每次模型调用前先看余额，agent 不出声也按时长停 | `src/tna/orchestrator/purse.ts`、`src/tna/task/service.ts`、`tests/tna-orchestrator-budget.test.ts` | 不报费用、又没配单价的 agent（Codex、部分 ACP）费用记成 0，费用预算拦不住，界面会直说。单次调用比以往都贵时会超出那一次的差额 |
| T-8 | 接手的人不读记录，5 分钟内能继续 | 只能靠真实使用证明 | 一页简报写明下一步谁做什么、改了什么、验证到哪、返工几次；失败时另附失败报告；接管后可以交还给 agent | `src/tna/orchestrator/failure-report.ts`、`tests/tna-task-service.test.ts`、`tests/tna-orchestrator-handback.test.ts` | 找人做可用性测试 |
| T-9 | webhook、定时、监控告警都能建任务 | 达到 | 通用 webhook、定时、Alertmanager、Sentry、CI 失败；重复投递只建一个 | `src/tna/api/hooks.ts`、`src/tna/integrations/intake.ts`、`tests/tna-api-triggers.test.ts`、`tests/tna-integrations-sync.test.ts` | 对方都是假服务端，没有对真实账号联调。缺省要人确认契约，见[有意偏离](#有意偏离)第 8 条 |
| T-10 | 重复类型的契约确认降到 15 秒 | 只能靠真实使用证明 | 模板起草时自动套用，连续三份相似的会提议存模板，收件箱里能一键确认 | `src/tna/orchestrator/templates.ts`、`tests/tna-templates.test.ts` | 真人的用时 |
| T-11 | 外部系统和别的 agent 能建、查、订阅任务 | 达到 | HTTP 接口、事件流、出站 webhook、MCP；每条接口都有命令 | `src/tna/api/router.ts`、`src/tna/mcp`、`tests/tna-enterprise-mcp.test.ts`、`tests/tna-cli-commands.test.ts` | MCP 只用自写的客户端测过，没有在 Claude Code、Codex、Cursor 里实际接过 |

高风险任务没有验收标准不许开工（PRD §6.4）：只有系统补的标准也不算。词表和起草模型任一说是就算高风险，本人可以标「不是高风险」，会留记录。认不认得出，见[数字怎么来的](#数字怎么来的)。

## 模块二：记忆

| 编号 | 要求概括 | 状态 | 现状 | 证据 | 还差什么 |
|---|---|---|---|---|---|
| M-1 | 六层可独立读写，命名空间跟任务作用域绑定 | 达到 | 六层都有各自的写入规则。编译时只取任务作用域里写明、委派人又进得去的命名空间。生效的组织规则在哪个任务都在，最先占全文的位置，放不下也留一行标题；和别层冲突时以它为准 | `src/tna/memory/store.ts`、`src/tna/memory/compiler.ts`、`tests/tna-memory-precedence.test.ts`、`tests/tna-memory-boundaries.test.ts` | 组织规则写得多，会先挤占全文预算（缺省 6000 token），项目记忆就只剩标题；它的标题合计有上限，中文约两百条，到了就写不进新的。工作层没有「工具输出摘要」，只有计划和 agent 自己记的笔记 |
| M-2 | 每次运行都有上下文清单，2 秒内打开 | 达到 | 每次运行先编译再开跑，没有清单就没有运行。100 个任务的压测里打开清单 p95 51 毫秒、最慢 65 毫秒（样本 65） | `src/tna/memory/service.ts`、`tests/tna-e2e-loop.test.ts`、`scripts/tna-load.ts` | 量的是接口，不含浏览器画出来的时间 |
| M-3 | 清单里纠正，下次运行就生效；同类错误复发 ≤5% | 部分 | 纠正后下一次运行带新内容；不是负责人的人纠正，先只在自己委派的任务里生效，负责人同意后对所有人生效（组织规则要管理员确认才生效）；正在跑的、待审阅的会重跑。原来就错的可以往回追，列出用过它的已验收任务 | `src/tna/orchestrator/recall.ts`、`tests/tna-orchestrator-messages.test.ts`、`tests/tna-recall.test.ts` | 复发率能算（`src/tna/memory/quality.ts`），没有真实数据 |
| M-4 | 没有来源的入库数为 0；推断的缺省不进长期层 | 达到 | 入库前统一过门控：缺来源、带密钥、层和命名空间对不上的都拒绝；推断的只能是待确认的提议 | `src/tna/memory/gate.ts`、`tests/tna-memory-gate.test.ts` | — |
| M-5 | 用历史任务回放新的装载策略，并比较一次通过率 | 部分 | 同一批历史任务用两套参数各编译一遍，列出差异；旧策略回放逐条一致 | `src/tna/orchestrator/policy-lab.ts`、`tests/tna-policy-lab.test.ts` | 一次通过率只是按历史装载情况估的，没有把任务真的重做一遍；样本不够时不给 |
| M-6 | 持续 72 小时以上的任务，不因上下文溢出而失败 | 只能靠真实使用证明 | 时钟拨过 70 多小时、几十轮运行、累计远超窗口，提示词始终有界，关键决定一条不丢；对话超长会换新会话接着做 | `src/tna/orchestrator/task-memory.ts`、`tests/tna-task-memory.test.ts`、`tests/tna-recall.test.ts` | 时间和模型都是模拟的，没有真的跑过 72 小时 |
| M-7 | 每条标明用没用到；使用率 ≥70% | 未达到 | 分开标「读过」「说用到了」「没看到用过」。使用率在冻结样本上的代理值：库里 30、180、500、1000 条时是 15.5%、8.8%、5.5%、3.5%。一直没人用的会降成只给标题 | `src/tna/memory/compiler.ts`、`src/tna/memory/quality.ts`、`tests/tna-memory-tiers.test.ts` | 检索只看字面，不懂同义说法，所以宁可多给标题。代理值不等于真实使用率，见[数字怎么来的](#数字怎么来的) |
| M-8 | 互相矛盾的条目 100% 生成取代关系并通知 | 部分 | 查出来的每一对都留一条取代关系并通知能定的人。只有同一个人用写死的句式说了要换才自动取代，其余只提议；没定之前，冲突的那一点按层、来源、先后先照一条做，和 PRD 的「取最新」不同，见[有意偏离](#有意偏离)第 13 条 | `src/tna/memory/supersession.ts`、`src/tna/memory/contradiction.ts`、`tests/tna-memory-supersession.test.ts`、`tests/tna-eval-contradictions.test.ts` | 查不全：没配模型只认字面，盲测 2/60；配了模型 60/60、误报 3/60，是代测，见[数字怎么来的](#数字怎么来的)。每个租户每天最多问模型 300 次，没比完的写明还差几对。管理员进不去的项目里，组织规则和项目规矩矛盾时他看不到这一对；项目负责人只能让自己那条退下，要改组织规则或认定两条都对，没人能定 |
| M-9 | 任何一条记忆都能问「为什么没带上」 | 达到 | 给出五类原因；看不见的和不存在的回答一样 | `src/tna/memory/service.ts`、`tests/tna-memory-service.test.ts` | — |
| M-10 | 本人能导出、删除自己的全部记忆，删后召不回 | 部分 | 一次导出；一次删掉自己的全部记忆（`tna memory erase-mine` 或记忆库页面），离开了的项目里也删；单条也能彻底删，库文件里找不到原文 | `src/tna/orchestrator/erase-mine.ts`、`src/tna/api/routes-memory.ts`、`tests/tna-memory-ownership.test.ts`、`tests/tna-memory-service.test.ts` | 任务事件只追加，本人在任务里写过的修改意见原文还在；他导入的文档、替别人记的话留着；别人改写过、仍带着原话的只报几条、该找谁；已经发给模型厂商的和已导出的文件管不到 |

## 模块三：审阅

| 编号 | 要求概括 | 状态 | 现状 | 证据 | 还差什么 |
|---|---|---|---|---|---|
| R-1 | 收件箱 1 秒内打开，按风险乘阻塞成本排 | 达到 | 100 个任务的压测里 p95 86 毫秒、最慢 299 毫秒（样本 78）；分数就是风险乘阻塞成本，等得久只在同分时排前 | `src/tna/review/inbox.ts`、`tests/tna-review-card.test.ts`、`scripts/tna-load.ts` | 量的是接口，不含浏览器画出来的时间 |
| R-2 | R1 任务的审阅中位数 ≤30 秒 | 只能靠真实使用证明 | 第一屏答「能不能接受」，没通过的排最前，未验证几条和通过几条一样醒目；看了多久有记录，快到读不完的不算达标 | `src/tna/review/card.ts`、`tests/tna-web-review-ui.test.ts`、`tests/tna-card-decides.test.ts` | 真人的用时 |
| R-3 | 界面改动都带前后截图，代码改动都带测试结果 | 部分 | 配了预览就自动拍前后图、可以滑动比；配了检查就带结果。没配的明写「未验证」，不会当成通过 | `src/tna/evidence/service.ts`、`tests/tna-evidence.test.ts`、`tests/tna-review-loop.test.ts` | 不是 100%：预览和检查要仓库自己配。没有录屏 |
| R-4 | 不可逆动作的召回 ≥99.5%，零漏判 | 未达到 | 没见过的 200 条，规则认出 180 条（90%），规则加模型 199 条（99.5%，代测）。规则漏的 20 条最低 R1，都到不了自动验收 | `src/tna/review/risk.ts`、`src/tna/review/irreversible.ts`、`tests/tna-review-risk.test.ts`、`tests/tna-irreversible-review.test.ts` | 199 也不是零漏，而且没用正式模型测过，不算达标。「有人看」说的是验收：规则漏掉的命令，执行之前没人看，除非过滤模型拦下。模型那一层要配了 `models.irreversible` 或 `fastModel` 才有。见[数字怎么来的](#数字怎么来的) |
| R-5 | 验证器和执行者隔离；埋点缺陷检出 ≥90% | 部分 | 验证器拿不到执行过程；R2 以上要求换一个模型，换不了就记成未验证。埋点投放、误报、检出率都能算 | `src/tna/orchestrator/verifier.ts`、`src/tna/orchestrator/calibration.ts`、`tests/tna-calibration.test.ts` | 检出率没有真实模型的数 |
| R-6 | 每个中途请求都带选项、推荐和超时默认 | 有意偏离 | 没有选项和推荐的提问进不来，占位选项会打回重写；都有超时默认，但缺省的那个是「一直等人」；`tna` 自动写的 Claude 配置下，到点代选永远不会发生 | `src/tna/orchestrator/report.ts`、`src/tna/orchestrator/reversibility.ts`、`tests/tna-orchestrator-loop.test.ts`、`tests/tna-decision-timeout.test.ts` | 见[有意偏离](#有意偏离)第 2 条 |
| R-7 | 同质子任务并成一张卡，差异单列 | 达到 | 共性看一次，差异逐个列，没通过的一定点名；独立的同质任务也能一起审，R3 除外 | `src/tna/review/card.ts`、`tests/tna-review-card.test.ts`、`tests/tna-web-review-ui.test.ts` | — |
| R-8 | 在产物上留的言全部变成可追踪的修改请求 | 达到 | 行、段落、截图上的一块都能留言；返工时把位置告诉 agent，处理过的记下是第几版 | `src/tna/orchestrator/verification.ts`、`tests/tna-review-loop.test.ts`、`tests/tna-api-review.test.ts` | — |
| R-9 | 放权要人确认；一步回滚 | 达到 | 系统只提议；能按单元、按确认人、全局回滚；没认真看的接受、同一次接受里的多个子任务都不会把「连续 20 次」撑大 | `src/tna/review/autonomy.ts`、`tests/tna-review-autonomy.test.ts`、`tests/tna-review-evidence.test.ts` | 「认真看过」靠客户端报的时长，挡得住明显没看的，挡不住存心作假 |
| R-10 | R0 抽检比例可配，抽检失败自动降级 | 有意偏离 | 比例可配，最低 5%；失败立即降级；抽中了但没人看够的不算通过。抽中的在验收**之前**就留给人看，不是验收后抽查 | `src/tna/review/autonomy.ts`、`src/tna/orchestrator/acceptance.ts`、`tests/tna-review-evidence.test.ts` | 见[有意偏离](#有意偏离)第 1 条 |
| R-11 | 手机上 10 秒答完一个决策 | 只能靠真实使用证明 | iOS、Android 应用和手机网页都能答；R2、R3 在手机上不能接受，只能要求修改、拒绝或接管 | `apps/mobile/src/screens/Item.tsx`、`tests/tna-web-review-ui.test.ts` | 应用只在模拟器里走过，没上真机；没有真人用时 |
| R-12 | 每天打断不超过自己设的上限；不急的合并成摘要 | 有意偏离 | 个人上限、免打扰、摘要时间都有；到了上限，不可逆的（R3）和 agent 停在一条命令前等批的照样打断 | `src/tna/review/inbox.ts`、`src/tna/review/focus.ts`、`tests/tna-review-focus.test.ts`、`tests/tna-review-evidence.test.ts` | 见[有意偏离](#有意偏离)第 3 条 |

### 审阅的其他要求（PRD §8.2、§8.4 到 §8.7）

| 要求概括 | 状态 | 现状 | 证据 | 还差什么 |
|---|---|---|---|---|
| §8.2 手机上只做决策和低风险审阅 | 达到 | 手机应用和手机浏览器里都不能接受 R2、R3，批量接受时也不进本批，原位请你到电脑上看；R0、R1 照旧 | `web/tna/native.js`、`web/tna/views/review.js`、`tests/tna-web-review-ui.test.ts` | 只是界面上的限制，不是安全边界：服务端认不出设备，直接调接口、或让浏览器请求桌面版网站，都可能绕开 |
| §8.4 按风险定审阅深度，R3 强制人工、二次确认，可要求双人 | 达到 | 风险只会被抬高；分析出错按 R3；R3 不可能自动验收；双人要自己打开 | `src/tna/review/risk.ts`、`tests/tna-task-machine.test.ts` | 认得出才有这层保护，见 R-4 |
| §8.4 R0 要「同类任务历史通过率高」 | 达到 | 只数人看过之后下的结论：累计 20 次原样接受，最近 20 次不低于九成；30 天内出过逃逸缺陷或抽检失败就不算 | `src/tna/review/autonomy.ts`、`tests/tna-review-evidence.test.ts` | — |
| §8.5 R2、R3 用不同的模型验证 | 达到 | 只有同一个模型可用时照样验，但记成未验证，到不了自动验收 | `src/tna/orchestrator/verifier.ts`、`tests/tna-orchestrator-loop.test.ts` | — |
| §8.6 审阅沉淀成记忆、验收标准、自动验收策略 | 达到 | 留言能记成项目记忆；同类修改三次提议默认标准；连续 20 次原样接受提议自动验收 | `src/tna/orchestrator/review-memory.ts`、`src/tna/review/themes.ts`、`tests/tna-review-themes.test.ts` | — |
| §8.7 防止盲批的四个办法同时生效 | 达到 | 抽检、埋点（有自动验收授权时缺省每 30 天一次）、秒批报警并提高审阅深度、突出未验证项。另外手机上不能接受 R2、R3 | `src/tna/review/pace.ts`、`src/tna/orchestrator/calibration.ts`、`tests/tna-calibration.test.ts` | 埋点可以被负责人关掉或调稀，授权页会写明 |

## 十步流程（PRD §9）

整条流程有一个端到端测试：`tests/tna-e2e-loop.test.ts`，单机、模拟模型、三个仓库。真实模型没有完整走过。

| 步骤 | 状态 | 现状 | 证据 | 还差什么 |
|---|---|---|---|---|
| 1 委派 | 部分 | 手机一句话委派，显示归到哪；语音走浏览器自带的识别 | `src/tna/orchestrator/messages.ts`、`web/tna/voice.js` | 语音只用替身测过；手机应用里没有自己的语音入口 |
| 2 编译上下文 | 达到 | 开跑前编译，清单写明每条为什么在 | `src/tna/memory/compiler.ts`、`tests/tna-memory-compiler.test.ts` | 检索只看字面，见 M-7 |
| 3 契约草案 | 达到 | 标准、等级、预算、涉及的仓库都在草案里，能去掉一个仓库再确认 | `src/tna/orchestrator/drafter.ts`、`tests/tna-e2e-loop.test.ts` | — |
| 4 并行执行 | 达到 | 子任务真并行，要等的转入等待、不占名额 | `src/tna/orchestrator/scheduler.ts`、`tests/tna-e2e-loop.test.ts` | 缺省同时最多 8 个，见[有意偏离](#有意偏离)第 9 条 |
| 5 决策请求 | 有意偏离 | 带推荐和各自的后果；没人答时缺省一直等，不是 30 分钟后照推荐做；用 `tna` 自动写的 Claude 配置时永远等人 | `src/tna/orchestrator/run-loop.ts`、`tests/tna-decision-timeout.test.ts` | 见[有意偏离](#有意偏离)第 2 条 |
| 6 自验与独立验证 | 部分 | 检查、前后截图、体积等数值的前后对比都能采 | `src/tna/evidence/perf.ts`、`src/tna/orchestrator/verification.ts`、`tests/tna-evidence.test.ts` | 要仓库自己配预览和度量命令 |
| 7 风险分级 | 达到 | 碰到鉴权判 R2；多个仓库合成一张卡 | `src/tna/review/risk.ts`、`tests/tna-e2e-loop.test.ts` | — |
| 8 记忆纠错 | 达到 | 标过期并指向新的，只有用过它的子任务重跑 | `src/tna/orchestrator/recall.ts`、`tests/tna-e2e-loop.test.ts` | 重跑的最小单位是一个子任务，不是其中一步 |
| 9 验收 | 达到 | 验收后推的就是审过的那份内容；学到的在交报告时已经成为待确认的提议 | `src/tna/orchestrator/acceptance.ts`、`src/tna/orchestrator/skills.ts`、`tests/tna-e2e-loop.test.ts` | — |
| 10 沉淀 | 达到 | 同类返工三次后提议默认标准，确认后出现在下一份草案里 | `src/tna/review/themes.ts`、`tests/tna-e2e-loop.test.ts` | — |

## 架构与非功能要求（PRD §10）

| 要求概括 | 状态 | 现状 | 证据 | 还差什么 |
|---|---|---|---|---|
| 事件日志是唯一的真相 | 达到 | 任务表是投影，可以重建并比对 | `src/tna/task/store.ts`、`tests/tna-task-machine.test.ts` | — |
| 有副作用的先登记、带幂等键、恢复时对账 | 部分 | TNA 自己的推送、开 PR、发布都这样 | `src/tna/task/effects.ts`、`tests/tna-integrations-delivery.test.ts` | agent 自己跑的命令只有本机的记账，见[有意偏离](#有意偏离)第 6 条 |
| 上下文编译是纯函数 | 达到 | 不读时钟、不读库，可以逐条重放 | `src/tna/memory/compiler.ts`、`tests/tna-memory-compiler.test.ts` | — |
| 每个任务独立沙箱，凭据短时签发 | 有意偏离 | 沙箱能开，缺省不开；凭据有效期这个字段只是写着，不起作用 | `src/tna/agents/sandbox.ts`、`src/tna/server-config.ts`、`tests/tna-sandbox.test.ts` | 见[有意偏离](#有意偏离)第 5、10 条。沙箱只对着模拟的 `sbx` 测过 |
| 生成和验证隔离 | 达到 | 同 R-5、§8.5 | `src/tna/orchestrator/verifier.ts`、`tests/tna-orchestrator-loop.test.ts` | — |
| 按步骤选模型，稳定前缀走缓存 | 部分 | 做计划、干活、短调用、独立验证、不可逆复核各自能配模型；上下文把稳定的内容排在前面 | `src/tna/server-config.ts`、`src/tna/memory/compiler.ts`、`tests/cache.test.ts` | 干活的过程里不按步骤换模型；本机 agent 的缓存由它自己管，省了多少没量 |
| 任务、记忆、审阅的接口开放；工具经 MCP 接入 | 部分 | 三组接口都有；TNA 自己是一个 MCP 服务 | `src/tna/api/router.ts`、`src/tna/mcp`、`tests/tna-enterprise-mcp.test.ts` | 反过来不行：本机 agent 干活时接不了第三方的 MCP 工具，没列出的工具一律拒绝（`src/tna/agents/guard.ts`） |
| 归属、起草、风险的改动先过回放评测 | 达到 | `npm run tna:eval` 三样都有，设闸的不过就退出 1 | `scripts/tna-eval.ts`、`tests/tna-draft-eval.test.ts` | 样本都是合成的；设闸的是调过的开发样本 |
| 延迟：收件箱 1 秒、清单 2 秒、归属不挡输入 | 部分 | 前两项见 R-1、M-2。归属判断时能接着打字 | `scripts/tna-load.ts`、`web/tna/views/delegate.js` | 判完之前发不出下一句；真实模型要等几秒没量过 |
| 可靠性：恢复 ≥99%，事件零丢失 | 部分 | 五种被杀的情形都恢复了；100 个任务的压测里没有缺号的事件 | `tests/tna-e2e-crash.test.ts`、`scripts/tna-load.ts` | 五次不够说 99%。单机单库，没有复制，磁盘坏了就丢 |
| 成本：每个任务实时可见，到顶硬停 | 部分 | 见 T-7；驾驶舱和任务页都看得到 | `src/tna/orchestrator/purse.ts`、`tests/tna-orchestrator-budget.test.ts` | 没报费用又没配单价的看不见；机器的计算费用不计 |
| 安全：最小权限、审计不可篡改、外来内容不当指令 | 有意偏离 | 每次工具调用先过策略；外来内容只进数据区；审计是哈希链 | `src/tna/enterprise/audit.ts`、`src/tna/agents/guard.ts`、`tests/tna-agents-guard.test.ts` | 审计是「能发现篡改」，见[有意偏离](#有意偏离)第 7 条。没配过滤模型时，规则说不清的命令照放行：运行观测页写明「只记录、不拦」，但行为没变（`src/tna/orchestrator/triage.ts`、`tests/tna-step-filter.test.ts`） |
| 隐私：记忆按命名空间隔离，能导出和删除 | 部分 | 同 M-1、M-10 | `src/tna/memory/service.ts`、`tests/tna-memory-boundaries.test.ts`、`tests/tna-memory-ownership.test.ts` | 同 M-10 |
| 换模型不用迁移任务和记忆 | 达到 | 同一个任务做到一半能换 agent、换模型 | `src/tna/agents/executor.ts`、`tests/tna-agents-loop.test.ts` | — |
| 租户隔离，跨租户访问为零 | 部分 | 接口层和存储层逐条路由、逐条语句查过，取不到别家的内容 | `docs/tna/isolation-review.md`、`tests/tna-isolation-api.test.ts`、`tests/tna-isolation-sql.test.ts` | 执行没有按租户隔离，名额和连接数全部署共用，没做第三方渗透测试；互不信任的客户不能共用一台 |
| 单点登录、角色、按项目的记忆可见范围 | 部分 | OIDC 登录；成员、负责人、管理员三种角色；每条记忆可以限定谁看得见 | `src/tna/api/oidc.ts`、`tests/tna-enterprise-oidc.test.ts`、`tests/tna-memory-quality.test.ts` | 只对着本地的假身份服务测过；人离职后，他的访问令牌要手动撤 |
| 部署：缺省是多租户云，企业可私有部署、自带密钥 | 有意偏离 | 只有私有部署和自带密钥 | `deploy/tna.Dockerfile`、`config/tna.example.yaml` | 没有托管的云，见[没做](#没做) |
| 客户数据不拿去训练；任务、记忆、策略随时能导出 | 部分 | 整租户导出，拿到文件能独立校验 | `src/tna/enterprise/export.ts`、`tests/tna-enterprise-api.test.ts` | 没有给客户看的数据使用承诺；你配的模型厂商怎么用数据，由你和它的合同定 |

## 指标（PRD §11）

都能采集，口径见[技术方案](technical-design.md) §8.1。没有锁定基线、全租户样本不到 200 条、期满的需求不够或系统外时间没登记齐时，界面写「未校准」，不给倍数。

| 指标 | 目标 | 状态 | 现状 | 证据 | 还差什么 |
|---|---|---|---|---|---|
| VOAH | 基线的 100 倍 | 只能靠真实使用证明 | 只算见到上线、满 14 天没有逃逸缺陷的需求点 | `src/tna/api/metrics/value.ts`、`tests/tna-enterprise-metrics.test.ts` | 一个数都没有。会议和沟通的时间靠人登记 |
| 逃逸缺陷率 | 不高于基线 | 只能靠真实使用证明 | 按整个需求算，能和基线并排看 | `src/tna/api/metrics/value.ts`、`tests/tna-enterprise-metrics.test.ts` | 真实团队 |
| 不可逆动作没经人批准的次数 | 0 | 只能靠真实使用证明 | 逐条命令记录里查，说不清批没批的按漏判计 | `src/tna/api/metrics/signals.ts`、`tests/tna-enterprise-metrics.test.ts` | 认不出的不可逆动作也数不到（见 R-4）；脚本里面做的事不逐条记 |
| 单位成果成本 | 低于人工的 10% | 只能靠真实使用证明 | 失败和取消的花费摊进来，要有基线和时薪才给占比 | `src/tna/api/metrics/signals.ts`、`tests/tna-api-metrics.test.ts` | 只算模型费用，不含计算费用，偏低 |
| 归属准确率（线上） | ≥95% | 只能靠真实使用证明 | 按人后来改没改归属算 | `src/tna/api/metrics/signals.ts`、`tests/tna-enterprise-metrics.test.ts` | 归错了没人改的看不出来 |
| 契约确认时间 | 中位 ≤60 秒 | 只能靠真实使用证明 | 从建任务到人确认 | `src/tna/api/metrics.ts`、`tests/tna-api-metrics.test.ts` | 真人用时 |
| 无人值守完成率 | ≥80% | 只能靠真实使用证明 | 从就绪到待审阅没人插手的占比 | `src/tna/api/metrics.ts`、`tests/tna-api-metrics.test.ts` | 提问缺省一直等人，会压低它 |
| 单人同时活跃的任务数 | ≥100 | 部分 | 100 个任务、8 个名额，全部到待审阅，没有缺号、报错和重复运行 | `scripts/tna-load.ts`、`tests/tna-orchestrator-loop.test.ts` | 模拟模型、零延迟；一个人管不管得过来没试过 |
| 一次通过率 | 60% 到 90% | 只能靠真实使用证明 | 被拒、退回、送审后取消的都在分母里 | `src/tna/api/metrics.ts`、`tests/tna-api-metrics.test.ts` | 真实模型和真实审阅人 |
| 上下文引起的返工 | 降 80% | 只能靠真实使用证明 | 和锁定基线那一刻比 | `src/tna/api/metrics/signals.ts`、`tests/tna-enterprise-metrics.test.ts` | 只算有人或系统写明了返工原因的 |
| 清单条目使用率 | ≥70% | 未达到 | 同 M-7 | `src/tna/memory/quality.ts`、`tests/tna-memory-tiers.test.ts` | 同 M-7 |
| 重复解释次数 | 趋近 0 | 只能靠真实使用证明 | 人又说了一遍已入库的话才计 | `src/tna/memory/quality.ts`、`tests/tna-memory-quality.test.ts` | 只认字面上重说的，换个说法的数不到 |
| 审阅时间中位数 | R1 ≤30 秒，R2 ≤5 分钟 | 只能靠真实使用证明 | 按页面真的在看的时间记，另给「多少次记到了」 | `src/tna/api/metrics.ts`、`tests/tna-api-metrics.test.ts` | 真人用时 |
| 零注意力任务占比 | 50% | 只能靠真实使用证明 | 按策略自动验收的占比，另列没占用人的 R0 子任务 | `src/tna/api/metrics.ts`、`tests/tna-enterprise-metrics.test.ts` | 自动验收的门槛有意收得很紧，会压低它 |
| 埋点检出率 | ≥90% | 只能靠真实使用证明 | 人和验证器分开算，参与不到 3 人不给合计 | `src/tna/orchestrator/calibration.ts`、`tests/tna-calibration.test.ts` | 同 R-5 |
| 每人每天打断次数 | 不超过上限 | 只能靠真实使用证明 | 按人按天记 | `src/tna/api/metrics/signals.ts`、`tests/tna-orchestrator-loop.test.ts` | 有两类会超出上限，见 R-12 |
| 需求交付周期 | 1 个工作日内 | 只能靠真实使用证明 | 从上游提出算到上线；没有上游时间的标成代理值，不给倍数 | `src/tna/api/metrics/value.ts`、`tests/tna-enterprise-metrics.test.ts` | 真实团队 |
| 首周可用率 | ≥80% | 只能靠真实使用证明 | 没满 7 天的团队不进分母 | `src/tna/api/metrics/signals.ts`、`tests/tna-enterprise-metrics.test.ts` | 真实团队 |
| 12 周留存 | ≥70% | 只能靠真实使用证明 | 没满 12 周的不进分母，外部触发的不算委派 | `src/tna/api/metrics/signals.ts`、`tests/tna-enterprise-metrics.test.ts` | 真实团队 |

需求规模由人选，每月抽 5% 请负责人复核，差异只记不改（`src/tna/enterprise/sizing.ts`）。PRD §3.6 说的「上线之后业务上有没有用」没有度量。

## 场景与集成（PRD §3、§5）

| 要求概括 | 状态 | 现状 | 证据 | 还差什么 |
|---|---|---|---|---|
| S-1 一次改多个仓库，审一张卡 | 达到 | 见十步流程 | `tests/tna-e2e-loop.test.ts` | — |
| S-2 CI 失败或告警后自己建任务、修好送审 | 部分 | 自己建任务；要不要先问人由负责人按模板定 | `src/tna/integrations/intake.ts`、`tests/tna-orchestrator-autoconfirm.test.ts` | 缺省人要先确认契约，不是「只看证据」 |
| S-3 跨多天、中途等依赖、之后自己接上 | 达到 | 能等到某个时间、另一个任务、一个 PR 合并，不占名额 | `src/tna/orchestrator/wait.ts`、`tests/tna-orchestrator-wait.test.ts` | — |
| S-4 手机委派、桌面审阅、IDE 里接管 | 部分 | 接管给出目录、命令和打开编辑器的链接 | `web/tna/views/takeover.js`、`tests/tna-orchestrator-handback.test.ts` | 没有 IDE 插件；接管只能在跑任务的那台机器上 |
| S-5 清单里一步剔除过期规范并沉淀规则 | 达到 | 同 M-3 | `tests/tna-recall.test.ts` | — |
| S-6 转给同事，读简报就能接手 | 只能靠真实使用证明 | 同 T-8 | `tests/tna-orchestrator-messages.test.ts` | 同 T-8 |
| S-7 一条需求从契约走到上线验收 | 部分 | GitHub Issues、Linear 双向同步，开 PR，两次确认后跑发布命令 | `src/tna/integrations/release.ts`、`tests/tna-integrations-sync.test.ts`、`tests/tna-integrations-delivery.test.ts` | 对方都是假服务端；有方案对比，设计稿不会自动进来 |
| §5.3 按顺序接代码托管与 CI、需求管理、设计工具、即时通讯 | 部分 | 前两类各接了一两家 | `src/tna/integrations/github.ts`、`src/tna/integrations/linear.ts` | 设计工具、即时通讯没接；代码托管只有 GitHub |
| §5.3 接入时从仓库、文档、历史需求生成记忆初稿 | 达到 | 扫仓库文档、上传文档、导入历史需求，负责人批量确认 | `src/tna/orchestrator/repo-scan.ts`、`src/tna/memory/requirements-import.ts`、`tests/tna-cold-start.test.ts` | — |
| §5.4 按审阅席位加已验收需求点计费 | 部分 | 能算账单、导出表格、到档提醒 | `src/tna/enterprise/billing.ts`、`tests/tna-enterprise-metrics.test.ts` | 不收款 |
| §3.4 从历史记录重建基线，样本 ≥200 | 部分 | 导入一份表格，锁定后不能改 | `src/tna/enterprise/baseline.ts`、`tests/tna-enterprise-metrics.test.ts` | 不会自己从各家工具里拉历史；工时抽样靠人填 |

## 有意偏离

每条写差在哪、为什么。2026-12-31 逐条核对过代码。

1. **抽中的 R0 在验收前就留给人审，不是验收后抽查。** 为什么：验收就会推分支，抽查放在后面，查出问题时已经交付了。代价是抽中的那几件要等人。`src/tna/review/autonomy.ts` 的 `decideAutoAccept`。
2. **没人回答时缺省一直等，不按推荐继续。** PRD 的例子是 30 分钟没人答就照推荐做。这里要全部成立才到点自动选：等级和此刻的授权都在 L2 以上；规则没认出撤不回或放宽检查的话；配了复核模型，它确定不是干活的那个，而且明确说推荐项撤得回；人已经打开看过，从那时起算 30 分钟；没人留过言。自动选过的任务至少 R1，审阅页写明没有人批准过。为什么：没人看过不等于同意，而可不可逆单靠词表认不全。代价是任务会停得更久。要留意：`tna` 自动写的 Claude 配置用的是 `sonnet`、`haiku` 这种不带版本号的名字，认不出是不是同一个模型，所以照缺省配置**永远**等人。`src/tna/orchestrator/reversibility.ts`、`tests/tna-decision-timeout.test.ts`。
3. **到了每日上限，还有两类照样打断**：不可逆的（R3），和 agent 停在一条命令前等你批的。免打扰时段里，挡着别人的事也照样告诉你。为什么：等确认的发布压进摘要比多打断一次更糟；等批的命令压进摘要，就只会干等到超时被拒。`src/tna/review/inbox.ts`、`src/tna/review/focus.ts`。
4. **L1 的逐步审批只在本机 agent 上有。** 接网关或跑在别的机器上时，L1 变成先出计划、批准后执行。为什么：那两种执行端的审批由它们自己的策略管，TNA 插不进每一步。`src/tna/orchestrator/run-loop.ts`。
5. **任务级沙箱缺省不开。** 要自己装 Docker Sandboxes 并写 `agents.sandbox: sbx`。为什么：不想让第一次试用先装虚拟机。代价是 agent 以你的系统用户运行，拦它的只有逐条命令的裁决。团队部署应当打开。`src/tna/server-config.ts`。
6. **「副作用零重复」只对 TNA 自己做的动作成立**：推分支、开 PR、发布。agent 自己跑的命令，本机的记一笔账，中断后说不清跑没跑的转给人，不重做；网关和部分 ACP agent 管不到。为什么：别人的命令没有幂等键，也没有对账的办法，假装恰好一次更危险。`src/tna/task/effects.ts`、`src/tna/orchestrator/journal.ts`。
7. **审计能发现篡改，不是不可篡改。** 改一条、删中间一条都查得出；能写数据库的人把整条链重算一遍，或删掉最后几条，查不出来。为什么：单机上没有第三方可以替你作证。要更强的保证，定期把导出件存到别处。`src/tna/enterprise/audit.ts`。
8. **事件触发的任务缺省要人确认契约。** 负责人可以让指定来源按指定模板直接开工，有每日上限；提到高风险的事一律不自动开工。为什么：告警和 CI 日志的内容是外人能写的。`src/tna/orchestrator/templates.ts`、`src/tna/orchestrator/messages.ts`。
9. **缺省同时跑 8 个。** 排队和等待的不占名额，所以能有 100 个活跃任务；`scheduler.slots` 能调大。为什么：本机的内存和模型的限流先撑不住。整个部署共用这 8 个，多租户时会互相挤。`src/tna/orchestrator/settings.ts`。
10. **凭据有效期字段不起作用。** 契约里写着，子任务不能比父任务长，但没有任何凭据按它签发或过期。为什么：本机 agent 用的是你自己登录好的账号，TNA 不发凭据。别把它当成保护。`src/tna/orchestrator/drafter.ts`、`src/tna/task/machine.ts`。
11. **历史工时校准只给建议。** S、M、L 固定是 1、3、8 点，按历史算出的点数只显示、不生效。为什么：点数一变，已经出的账单和指标都跟着变。`src/tna/enterprise/baseline.ts`。
12. **先做个人的本机工具，没有托管的云。** 见开头第 3 条。
13. **两条记忆矛盾又没人定时，先比层级，不是一律取最新。** PRD §7.3 写的是取最新、人的陈述优先于推断。这里依次看：已生效的胜过没确认的；组织 ＞ 项目与做法 ＞ 个人；同一层里能当指令的胜过只能当资料的，再是人说的（含负责人确认过的文档）胜过推断；都一样才取说得更晚的。只有一个例外：点名纠正一条项目或做法层的记忆，在纠正的人自己委派的任务里先按纠正的做。为什么：只看先后，一句后说的个人偏好就能压过负责人确认过的项目规矩，一条没确认的提议也能压过生效的。代价是较高那层的规矩真过时了，低层说了新的也不会自动换，要等能管它的人来定；没定之前，让位的那条照样带上，写明冲突的那一点按哪条做。`src/tna/memory/compiler.ts` 的 `laterWins`、`tests/tna-memory-precedence.test.ts`。

## 没做

| 没做的 | 现在用什么顶 |
|---|---|
| 托管的多租户云服务 | 自己部署，单机单库，不能水平扩展 |
| IDE 插件 | 接管时给目录和打开 VS Code、Cursor、Zed 的链接 |
| 给别的项目授权看记忆的入口 | 组织层的记忆所有项目都看得到；想让两个项目共用，只能提到组织层 |
| 语义检索 | 字面匹配和字符片段的相似度，不懂同义说法 |
| 技能「装上有没有用」的真比较 | 只有装载检查：看装不装得进、挤掉什么，不过就不能发布。它不说明技能有用，没有效果评测 |
| 设计工具、即时通讯的集成 | 上传图片当附件；提醒走推送和出站 webhook |
| GitHub 以外的代码托管，GitHub Issues、Linear 以外的需求工具 | 只推分支到你登记的仓库；通用 webhook 建任务 |
| 录屏 | 前后截图、可点的活预览 |
| agent 干活时接第三方 MCP 工具 | 只有 TNA 自己的工具；命令行工具照常能用，先过策略 |
| 从历史工具自动重建基线、两周工时抽样的工具 | 导入表格，手动登记系统外的时间 |
| 收款 | 账单和表格 |
| 机器的计算费用 | 只计模型费用 |
| 需求上线后的业务效果 | 没有 |
| 给客户看的数据使用承诺 | 没有 |

## 数字怎么来的

全部是合成样本或模拟环境，没有一条来自真实流量。下面说的「代测」，是由会话里的小模型分批作答，不是按正式流程一条条问真实模型，所以都不算达标，只能当参考。

不可逆第二套、记忆矛盾第二套这两批盲测样本不在仓库里，代测时模型的作答也都没入库，外人复算不了。归属的盲测和高风险的留出样本在仓库里，不调模型的那一列能用 `npm run tna:eval` 复算。

**归属（T-1）。** 盲测 80 条，由没看过代码和错题的人写：中档模型 80/80，小模型 73/80，不用模型 28/80。另一套 127 条先于代码写好，但提示词照着小模型在它上面的错题改过一句，所以已经不算没看过的样本：126/127、122/127、36/127。带模型的数是 2026-12-23 用真实模型量的，之后这段提示词没改。80 条全对，真实准确率的 95% 置信下限约 95.5%，刚过线。不用模型的数可以用 `npm run tna:eval` 复算。

**不可逆识别（R-4）。** 第二套盲测由另一个模型写，200 条不可逆、240 条日常，没有给写规则的一方看，不在仓库里。只用规则的一行在合并后的代码上重跑过；加模型的一行是合并之前代测的，规则是同一份。

| | 不可逆判成 R3 | 日常误判成 R3 |
|---|---|---|
| 只用规则 | 180/200（90%） | 6/240（2.5%） |
| 规则加模型（代测） | 199/200（99.5%） | 8/240（3.3%） |

- 99.5% 正好压线，而 PRD 还要零漏。200 条里漏 1 条，真实漏判率的 95% 置信上限约 2.8%。
- 规则漏的 20 条最低判 R1，都不会自动验收：验收时仍有人看，只是少了二次确认。
- 这说的是**验收**。命令在**执行前**由另一道闸管：规则说不清的交给过滤 agent；没配过滤模型（`models.approvals` 或 `fastModel`）时照名单放行，只留记录（`src/tna/orchestrator/triage.ts`）。这是缺口，不是保护。
- 仓库里的 113 条、160 条都照着改过规则，是开发样本，上面的数不当准确率。

**高风险目标识别（起草时）。** 没照着调过的 80 句，该认的 40、平常的 40（`tests/fixtures/tna-high-risk-holdout.json`）：

| | 该认的认出 | 平常的误报 |
|---|---|---|
| 只用词表 | 7/40 | 1/40 |
| 词表加起草模型（代测） | 39/40 | 1/40 |

样本和词表是同一个作者写的。40 句漏 1 句，真实漏认率的 95% 置信上限约 13%。没配起草模型时只剩词表。认不出的后果是：只有系统补的标准时也能开工。现在的起草提示词没有用真模型按正式流程跑过，评测报告会一直这样写。

**记忆矛盾（M-8）。** 第二套盲测由另一个模型写，60 对真矛盾、60 对相容，不在仓库里。只用规则认出 2/60、误报 0/60，在合并后的代码上重跑过；规则加模型 60/60、误报 3/60，是代测。60 对全对，真实漏判率的 95% 置信上限约 6%，说不成 100%。

**记忆使用率（M-7）。** 冻结样本：20 个任务、31 对「这个任务用得上这条记忆」。代理值是「给了全文的条目里，用得上的占几成」，不是 agent 真的用了几成；全文的门槛也是在这套样本上调的，偏乐观。31 对里 9 对给了全文，22 对只有标题，没有一对完全看不见。平均每次给全文 2.9、5.1、8.2、12.8 条（库 30、180、500、1000 条时）。用 `node --test tests/tna-memory-tiers.test.ts` 复算。

**打开速度（R-1、M-2）和并发。** `npm run tna:load`，2026-12-31 在合并后的代码上跑了一次：100 个任务、8 个名额、模拟模型零延迟、单机。同一天早些时候机器很忙，收件箱 p95 是 176 毫秒、最慢 756 毫秒，也在限内。只量接口，不量浏览器。

## PRD 之外加的

- **检查本身也要查。** 拿原来的测试跑新代码，再把新代码故意改坏。PRD 假定测试可信，但测试现在也是 agent 写的；没有这一步，自动验收站不住。
- **不用整套 TNA 也能用**：`tna check`、`tna guard`、`tna receipt`。
- **同一件事让几个 agent 各做一份**，或一步一个 agent 接力。
- **桌面应用、自己部署的加密中转、自带的 pi**，没装 agent 也能开工。
- 从 LoopX 的设计里学来的三点：证据绑定到具体的代码版本，内容一变就作废；约束分成「系统核对」和「只是嘱咐」；错的结论沿使用记录追回来。
