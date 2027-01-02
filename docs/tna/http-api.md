# TNA HTTP 接口契约

前端与服务端的唯一约定。类型名指 `src/tna/types.ts`；改接口先改这里。

## 1. 通则

- 前缀 `/api/v1`，请求与响应都是 JSON（UTF-8）。请求体上限 256 KiB。时间一律是毫秒时间戳。
- 文本上限（按字符）：`/messages` 的 `text`、`background` 与触发器、定时任务的正文 16384；触发标题 500（Webhook 为 200），链接 2000；审阅意见、提交说明、各类原因 4000。超出回 400 并指出字段。
- 身份：demo 模式用 `Authorization: Bearer <共享 token>` 加 `X-Actor: <名字>`；production 模式用 JWT（Bearer 或登录会话 cookie）。两种模式都可以用访问令牌（`Authorization: Bearer tna_tok_…`，见 §12），只能调用 §12 列出的那些接口。**请求体里的任何身份字段都不被采信。**
- cookie 会话的写请求必须带 `X-CSRF-Token`，且 Origin 精确匹配。
- 写请求可带 `Idempotency-Key`（≤ 128 字符）：同键同内容返回首次结果（会话接口除外）。记忆写接口只记结果里的 id 与标志位，重发时返回该条目的现状；账本不存记忆正文，删除记忆时一并清掉相关记录。
- 乐观并发：会改变审阅结论的写请求带 `expectedVersion`（= `Task.version`），不匹配返回 409。之后只多了记账（`usage.recorded`、`attention.recorded`）的不算不匹配。
- 错误体：`{ "error": { "code": TnaErrorCode, "message": string } }`。`message` 可直接给用户看。

| code | 状态码 | 前端应当 |
|---|---|---|
| `invalid_input`、`gate_rejected` | 400 | 显示 message |
| 未登录 | 401，code=`unauthenticated` | 回到登录 |
| `forbidden` | 403 | 显示 message |
| `not_found` | 404 | 对象不存在或无权查看，两者不区分 |
| `conflict`、`invalid_transition`、`idempotency_mismatch` | 409 | 刷新对象后重试 |
| `unavailable` | 503 | 稍后重试 |
| 传输层拒绝 | 405 / 413 / 415（`invalid_input`）、421（`forbidden`）、429 / 500（`unavailable`） | 按 code 处理 |

## 2. 会话与项目

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /me` | — | `{ actor, tenantId, mode: "demo"\|"production"\|"token", csrfToken?, admin: boolean, agent?, scopes?, practice? }`（`agent`、`scopes` 只在用访问令牌时有；`practice: true` 表示这是 `tna try` 的练习） |
| `GET /projects` | — | `{ projects: ProjectView[] }` |
| `POST /session` | 无请求体；须带 Bearer 凭证且 Origin 命中 | `{}` 并下发会话 cookie |
| `DELETE /session` | — | `{ logoutUrl? }` 并清除 cookie。给了 `logoutUrl` 就把浏览器带过去，退掉公司账号那边的会话 |
| `POST /session/cli` | `{ challenge }`（verifier 的 SHA-256，base64url） | `{ code }`，60 秒内有效、只能用一次。只有 production 模式的浏览器会话能调，给 `tna login` 用；demo 模式一律 403，改用配对码（`tna login --pair`） |
| `POST /auth/cli`（不在 `/api/v1` 下） | `{ code, verifier }` | `{ session }`：与浏览器同一份会话，浏览器退出它也失效。带 `Origin` 的请求一律 403 |
| `GET /auth/config`（不在 `/api/v1` 下） | — | `{ oidc: boolean, mode?: "demo"\|"production", pairing?: true }`，不用登录。`mode` 只在主通道上报；`production` 又没有 `oidc` 时只能粘贴企业凭证；`pairing` 表示这条通道只能配对进来 |
| `GET /auth/oidc/login?return=#/…` | — | 303 到公司登录页（Authorization Code + PKCE S256）。`return` 只接受本站的界面路由，别的一律回首页 |
| `GET /auth/oidc/callback` | 由 IdP 跳回 | 303 回界面；失败时地址带 `?login=denied\|expired\|failed\|unavailable\|no_tenant` |

`ProjectView = { id, name, owner, repos: { id, name, checks: { id, label }[] }[], taskTypes: string[], defaults: { budget: Budget, autonomy: AutonomyLevel }, executor?: { agent: string, model?: string }, isOwner: boolean }`

## 3. 委派与归属

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `POST /messages` | `{ text, project?, taskId?, kind?: "task"\|"requirement", background? }` | `MessageResult` |
| `POST /messages/:id/reassign` | `{ taskId }` 或 `{ newTask: true, project? }` | `MessageResult` |
| `POST /messages/:id/undo` | — | `MessageResult` |
| `POST /tasks/:id/merge` | `{ into }` | `{ task }`（`into` 的新状态） |

```ts
MessageResult = {
  messageId: string,
  action: "attached" | "created" | "ask" | "chat" | "undone",
  task?: TaskSummary,                 // attached / created
  options?: { taskId: string, title: string, confidence: number, reason: string }[],  // ask
  reason: string,                     // 一句话：为什么这样归
  canRecreate?: true,                 // 仅 undo：可直接 reassign { newTask: true } 另建任务
  reconfirm?: string[],               // undo / reassign：由这句话记下、人确认过的记忆编号，已退回待确认
}
```

撤销或改归属时，照这句话做过事的任务会回到执行中把那部分拿掉（已验收、已取消的不动）。由它记下的记忆：没人确认过的撤掉，确认过的退回待确认、列在 `reconfirm` 里，不直接删。撤销后的消息只能再 `reassign { newTask: true }`。

`taskId` 给定时直接归入，不做判断；例外是目标任务的契约已经确认、这句话又说到任务里没有的高风险的事：回 `action=ask`，`options` 只有这一个任务，由人选并进去还是另开（当天反问次数用完就直接另建，`reason` 里写明）。`action=ask` 时前端让人在 `options` 与「新任务」之间选，再调 `reassign`。

`ask` 没人回答时也在 `GET /inbox` 里：`id` 为 `route:<messageId>`，`category: "decision"`，`routes` 是前几个决策选项对应的任务 id（其后一项是新任务），`decision.timeout` 到了按新任务处理。回答：`POST /decisions/<taskId>/<messageId>/resolve { option }`，或照常调 `reassign`。已回答再答回 409。

`newTask` 建任务要有项目：依次取 `project`、消息自带的项目、本人最近任务的项目；都没有且不止一个项目时回 400 `invalid_input`「请指明项目」，前端让人选一个再发。闲聊判断（`chat`）也可以这样改成任务。

## 4. 任务

```ts
TaskSummary = Pick<Task, "id"|"kind"|"taskType"|"project"|"title"|"state"|"ball"|"waitingOn"|"size"|"createdAt"|"updatedAt"|"version">
  & { risk?: RiskLevel, parent?: string, children: number, blocking: number, autonomy?: AutonomyLevel, costUsd: number, delegator: string, executor: string, pullRequests?: PullRequest[], releasedAt?: number }
```

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /tasks?project=&state=a,b&parent=&kind=&limit=&before=` | — | `{ tasks: TaskSummary[], next?: string }` |
| `GET /tasks/:id` | `background=1`（可选）：页面不在前台时自己刷新的，不算人打开过 | `{ task: Task, summary: TaskSummary, draftHash?: string, progress?: AggregateProgress, rollup?: { activeMs, costUsd, interruptsUsed, decisions }, children: TaskSummary[], unreleased?: { repo, why }[] }`（`unreleased`：已验收、还没见到上线时，还差哪个仓库；`why` 是 `pending` 代码没合到位、`closed` PR 关掉了没合并、`releasing` 发布没走完、`abandoned` 交付或发布被放弃、`unset` 没配发布也没写明合并即上线；`rollup`：有子任务时，父子合计；`draftHash`：当前契约草案的标识） |
| `GET /tasks/:id?at=` | 事件序号，或带时区的 ISO 时间 | `{ task, history: { seq, time, version, readOnly: true } }`：按事件重放出当时的任务；只读，权限同现查；那时任务还不存在返回 404。命令行 `tna show <id> --at <…>` |
| `GET /tasks/:id/events?from=` | — | `{ events: TaskEvent[] }` |
| `GET /tasks/:id/brief` | — | `{ brief: TaskBrief, markdown: string }`：`nextStep` 写明谁做什么；含不确定、取舍、按意图的改动、验证与风险、成果位置、返工原因；`context` 是最近一次运行装了全文、只列标题、agent 自己读的条数；`markdown` 约一页 |
| `GET /tasks/:id/artifacts/:artifactId` | — | `text/plain`，强制 `nosniff`、`Content-Disposition: attachment`；正文超过 1 MiB（截图 8 MiB）时截断并带 `X-Truncated: 1`；父任务路径也能取到可见的直接子任务的产物，同号不同内容返回 409 |
| `GET /tasks/:id/evidence/:evidenceId` | — | 同上；截图为 `image/png` |
| `POST /tasks/:id/confirm` | `ConfirmRequest` | `{ task }` |
| `POST /tasks/:id/redraft` | `{ goal?, background? }` | `{ task }` |
| `POST /tasks/:id/not-high-risk` | `{ expectedVersion, reason? }`：说这份草案不是高风险的事（只限本人，令牌不行）。`task.draft.risky` 为真时才能标，标过投影到 `task.notHighRisk = { by, at, reason? }`；重新起草后作废。为什么算高风险在 `task.draft.risk = { words, model?: "yes"\|"no", reason?, asks? }` | `{ task }` |
| `POST /tasks/:id/cancel` | `{ reason }` | `{ task }` |
| `POST /tasks/:id/retry` | `{ reason }`；失败后再试。在等额度的（`task.waitingOn.kind === "capacity"`，`until.at` 是下次再试的时间）也能用：不等了，现在就试 | `{ task }` |
| `POST /tasks/:id/takeover` | — | `{ task }` |
| `POST /tasks/:id/watch`、`POST /tasks/:id/unwatch` | `{ who? }`：关注、取消关注。不给 `who` 是自己，看得到任务就行；替别人加减要能操作这个任务，对方得是同项目成员。停下来等人、待审阅、被要求修改、失败、验收、取消时，关注者的收件箱多一条通知（`watch:<taskId>`，看过任务就消失），开了推送的也推 | `{ task }` |
| `POST /tasks/:id/handback` | `{ note? }`；接管之后交还给 agent，用原来的工作区，带上简报。只有接管人或项目负责人能做，提交之后、L0、契约没确认过的不行（409） | `{ task }` |
| `POST /tasks/:id/submit` | `{ summary }`（接管人提交） | `{ task }` |
| `POST /tasks/:id/handoff` | `{ to, note }` | `{ task }` |
| `POST /tasks/:id/executor` | `{ executor: { agent, model? }, reason }`；换 agent 或模型，从现有改动接着做 | `{ task }` |
| `POST /tasks/:id/autonomy` | `{ level, reason }` | `{ task }` |
| `POST /tasks/:id/leftovers/:leftoverId` | `{ outcome: "undone"\|"kept", note? }`：`task.leftovers` 是取消前已经做过、碰到工作区以外的事（`certain: false` = 说不清做没做成，含退出码不是 0 的；最多 200 条，放不下时最后一条写明还有几条），系统不自动撤销；人说这一条已经收拾了还是留着。处理过的再处理返回 409 | `{ task }` |
| `POST /tasks/:id/steps/:stepId/flag` | —：`card.stepReview` 里的这一步不该自动放行（只限本人）。过滤 agent 放的：关掉这个项目的过滤 agent；人允许过的：收回这个任务里的允许 | `{ task }` |
| `POST /projects/:id/step-filter` | `{ on: boolean }`：过滤 agent 开关（只限项目负责人本人） | `{ on }` |
| `POST /tasks/:id/findings/dismiss` | `{ expectedVersion, evidenceId, reason }`：把验证方的一条阻断意见，或 `card.evidence` 里 `kind: "irreversible"` 的一条（模型认为不可逆）标为误报（只限本人）。风险等级不降 | `{ task }` |
| `POST /tasks/:id/defects` | `{ description }`（验收后发现的缺陷） | `{ task }` |

```ts
ConfirmRequest = {
  expectedVersion: number, tookMs?: number, size?: RequirementSize,
  draftHash?: string,   // 人看的是哪一版草案；criteria 里沿用草案判据（带 id）时必填，不符返回 409
  // 以草案为底的编辑；缺省 = 原样确认
  criteria?: { id?: string, text: string, check: "machine"|"human", checkId?: string, repo?: string }[],
  constraints?: string[], budget?: Budget, autonomy?: AutonomyLevel,
  // 拆成几步，每步一个 agent（缺省随 executor）。同一仓库里有 dependsOn 的，后一步从前一步的成果起步
  subtasks?: { key: string, goal: string, repo: string, criteriaIds: string[], dependsOn: string[], executor?: { agent: string, model?: string } }[],
  fallback?: { agent: string, model?: string },   // 备选：执行者自检用尽仍不过时，换它从头做；不能和 rivals 一起用
  rivals?: { agent: string, model?: string }[],   // 比稿：再找这几个各做一份，最多 3 个
}
```

**接力。** 同一仓库里有先后的子任务排成一条线（两个不相干的都要被第三个接着做时，它们也会分先后），各自的 diff 只含自己的改动。前一步重新送审或被取消后，后面已经动过手的收到 `upstream.changed`，改动搬到新起点上重做；有冲突时文件里留 `<<<<<<<` 标记。人接管着的不自动重做，提交时才搬，有冲突就退回并列出文件。没有配置 `source` 的仓库做不到，返回 400。`criteriaIds` 没分到的判据：机器检查每一步都跑，要人判断的归最后一步。

**比稿。** 带 `rivals` 时同一份契约复制成几个任务，执行者各不相同（同一个 agent 的同一个模型返回 400），互相记在 `task.relations.rivals`。各自执行、各自检查、各自独立验证，不参与自动验收与批量接受。都送审时收件箱只占一格；`ReviewCard.rivals` 列出每一份的验证结论、通过的标准、风险、没被检查证明的处数（`unproven`，反证没跑成、或一处改坏都没被发现时没有）、源码改动行数（`lines`，测试、文档、依赖不数，算不出时没有）、文件数与花费；证据更足的在前，证据一样时改得少的在前。接受其中一份，其余的自动取消。拆成子任务的需求、来自 issue / 流水线 / 告警的任务、`L0` 任务不能比稿。

**备选。** 带 `fallback` 时，执行者自检退回用尽（缺省 2 次）仍有机器检查不过，系统换它在新工作区里从头做一遍，用同一份预算，只换一次；送审过、有人接管过的不换。执行者的额度用完、30 分钟内回不来时也换它，这时在原工作区接着做。时间线上是一条 `executor.changed`。和执行者是同一个 agent 的同一个模型、`L0`、同时带了 `rivals` 的返回 400。

**开工前先跑一遍。** 确认之后、第一次运行之前，机器检查先在起点上跑一次。本来就不过的，任务转成 `waiting`，带一个编号以 `baseline` 开头的 `choice` 决策请求，选项依次是：修好它也算这件事、不靠它判断、我修好了重新查一遍。没有超时代选；「不靠它判断」令牌不能代答（403）。

机器判据的命令不能由请求直接给出：`id` 指向草案里已有的判据则沿用其命令；新增机器判据只能用 `checkId` 引用项目配置里的检查。

## 5. 收件箱、决策、审阅

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /inbox` | `viewing=1`（可选）：人正开着列表看，`items` 里的提问算本人看到了；角标、后台刷新不要带 | `{ items: InboxItem[], digest: InboxItem[], groups: { taskType, project, taskIds }[], interruptsToday: number, interruptLimit: number, quietUntil?, nextDigestAt?, budget?: { month, ratio, total, limit, currency } }`（`interruptLimit` 已按个人设置取小；`budget` 只给管理员） |
| `POST /decisions/:taskId/:requestId/resolve` | `{ option: number, note? }` | `{ task }`；`task.decisionRequests[]` 的 `timeout.defaultOption` 是 `keep_waiting` 就一直等，是数字则从 `shownAt`（能作答的本人第一次看到）起算 `afterMin` 分钟；没有 `shownAt` 就是还没起算。`replied: { by, at }`：提问之后有人留过话，不再自动处理。步骤审批带 `risk`（这条命令自己的风险） |
| `POST /decisions/:taskId/:requestId/follow` | — | `{ task }`；不点选项，撤下提问，让 agent 按提问之后的留言重新来。没人留过话、或不是 agent 自己提的问题，返回 `invalid_transition` |
| `GET /tasks/:id/card` | `background=1`（可选，同 `GET /tasks/:id`） | `{ card: ReviewCard, version: number }`。`card.deviations`（有才带）：`{ memoryId, rule, instead?, by, how? }[]`，最近这次运行没照着做的规矩 `rule`：不带 `how` = 按委派人 `by` 没确认的纠正 `instead` 做；`expired` = 他说过期了、负责人还没答复（`instead` 是他指的替代）；`removed` = `by` 在这个任务里剔除了它。同时记进 `unverified`（只有编号），这样的任务不自动验收 |
| `POST /tasks/:id/accept` | `{ expectedVersion, inspected: string[], attentionMs? }` | `{ task, confirmed: number, required: number }` |
| `POST /tasks/:id/request-changes` | `{ expectedVersion, summary, commentIds?: string[], cause?, theme?, attentionMs? }` | `{ task }` |
| `POST /tasks/:id/reject` | `{ expectedVersion, reason, attentionMs? }` | `{ task }` |
| `POST /tasks/:id/comments` | `{ text, anchor?, cause? }` | `{ task, commentId }` |
| `POST /tasks/:id/comments/:commentId/withdraw` | — | `{ task }` |
| `POST /tasks/:id/delivery/retry` | `{ repo? }`（缺省 = 全部卡住的仓库） | `{ task, pending: boolean }` |
| `POST /tasks/:id/delivery/abandon` | `{ repo, reason }` | `{ task }` |
| `POST /batch/accept` | `{ items: { taskId, expectedVersion, inspected }[] }` | `{ results: { taskId, ok: boolean, error? }[] }` |
| `POST /attention` | `{ taskId, surface: "contract"\|"decision"\|"review"\|"other", ms }` | `{}` |

- R3 的 `accept` 第一次只记确认（`confirmed: 1, required: 2`，任务仍在 `in_review`），第二次才验收。前端必须把两次操作做成两个明确动作，不得自动补发。
- `inspected` 必须包含 `card.mustInspect` 的全部区块，否则 403。区块 id：`criteria`、`unverified`、`risk`、`notes`、`changes`、`verifier`。
- 批量接受逐条校验、逐条生效；R3 与抽中复核的任务不允许进批量。
- 抽中复核的任务：`card.sampled = true`，`mustInspect` 至少含 `criteria`、`changes`、`verifier`，不出现在收件箱的 `groups` 里。
- `card.irreversible: EffectClass[]`：本次改动里的不可逆操作类别（父任务为子任务的并集），供第二步确认逐项列出。验收本身只推送分支，不执行这些操作。
- 撤回评论：评论作者或能操作该任务的人，只限 `open` 的评论；撤回后 `ReviewComment.status` 为 `"withdrawn"`，仍出现在卡片里，但不能再带进要求修改。`:id` 可以是父任务（卡片里含子任务的评论）。
- 交给 agent 的评论只限能操作该任务的人写的未处理评论；要求修改时带了 `commentIds` 的，当时未勾选的评论不再带给 agent。
- 排序：`InboxItem.points?: number` 是这件事关系到的需求点（所属的需求加上在等它的别的需求，S=1、M=3、L=8）；不属于定了规模的需求时没有这个字段。`score` 与它、风险和等待时长相乘。
- 卡住的交付：收件箱条目带 `InboxItem.delivery?: { repo, status: "conflict"|"failed"|"manual" }`（`manual` = 查不清推没推出去）。只对已验收任务；重试从不强推。
- 不属于任何任务的条目 `taskId` 为空串：`InboxItem.session?`（人自己开的会话）、`InboxItem.conflicts?: number`（这个范围有几对矛盾的记忆等人选，最多数到 100）、`InboxItem.replaced?: { id, notice, namespace, winner, loser }`（没问过人就换掉的记忆，只在 `digest` 里；`winner`、`loser` 是正文，撤回用 `id`，看过了用 `notice`）、`InboxItem.remember?: { notice, task, memories, texts }`（一次修改意见里建议记成项目约定的几条，只在 `digest` 里；用 `POST /memories/batch` 一起确认或否决）。带着项目的按项目过滤；个人与组织范围的，限定了项目的令牌看不到。
- `delivery/retry` 最多等 10 秒（不超过处理超时的一半）。`pending: false` 表示这次尝试已结束，是否成功看收件箱里该条目还在不在（成功的同时有 `delivery.recorded` 事件与 `task.delivery` 记录）；`pending: true` 表示推送仍在后台进行，结果从收件箱和事件流得知，重复提交不会并发推送。
- 评论锚点 `anchor`：`{ artifactId, path?, line?, quote? }` 指 diff 的一行；`selector: "block:N"` 加 `quote` 指文档第 N 段（从 0 数）；`region: { x, y, w, h }`（0–1，相对图片宽高）加 `viewport` 指截图上的一块，此时 `artifactId` 填截图证据的 id。位置会原样写进返工提示词。处理过的评论带 `addressedIn`（在第几次提交里处理的）。
- 证据 `kind: "counter"` 是反证的结果（没有正文）：`counter: { repo, old?, fresh?: "pass"|"fail", dropped[], idle[], unreached[], tried, caught, missed: { path, line, from, to }[], left, held[], live, skipped? }`；有 `skipped` 时其余不作数。
- 证据除测试与截图外还有 `kind: "perf"`（`perf: { before?, after, unit, changePct?, better, tolerancePct }`，变差超过容差时 `ok: false`）与 `kind: "repro"`（没有正文，`repro` 里是起点、分支、要跑的命令和预览地址）。截图的 `shot: { path, viewport, diffRatio?, changed? }` 里 `diffRatio: 0` 表示没有可见变化。改过的文档全文是 `kind: "document"` 的产物。
- `delivery/abandon` 表示人已经自己处理掉了：不再尝试，原因记进任务日志；正在尝试时返回 409 `conflict`。

### 预览、接管、方案稿、推送

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /tasks/:id/preview` | — | `Preview` |
| `POST /tasks/:id/preview` | —（起送审那一版；已在跑就返回现状） | `Preview` |
| `POST /tasks/:id/preview/stop` | — | `Preview` |
| `GET /tasks/:id/workspace` | — | `{ available: true, path }` 或 `{ available: false, reason: "remote"\|"not_yours"\|"missing" }` |
| `GET /tasks/:id/decisions/:requestId/options/:n` | — | 方案稿正文：图片，或 `text/plain` 的 markdown / HTML 源码 |
| `POST /tasks/:id/decisions/:requestId/options/:n/open` | —（仅 HTML 稿） | `{ url: "/tna-sandbox/<票据>" }`，10 分钟内有效 |
| `GET /push` | — | `{ enabled, publicKey?, native }`，`native` = 手机应用能登记推送 |
| `POST /push/subscriptions` | `{ endpoint, keys: { p256dh, auth }, lang: "zh"\|"en" }` | `{}` |
| `POST /push/unsubscribe` | `{ endpoint }` | `{}` |
| `POST /push/test` | — | `{ devices: number }` |

```ts
Preview = { available: boolean, sameMachine: boolean, state: "off"|"starting"|"running"|"failed",
  origin?, urls?: string[], since?, idleStopMs?, reason? }
```

预览地址的主机名总与你打开 TNA 用的不同（`localhost` ↔ `127.0.0.1`）：TNA 的会话 cookie 是 `SameSite=Strict`，被审的页面跨站发请求时带不上它。

- 预览只绑回环；`sameMachine: false` 时浏览器打不开它，要先转发端口。任务离开待审阅就自动停。
- 工作区路径只在 demo 模式、从本机访问、且本人正是接管人时给出。
- `/tna-sandbox/*` 不需要登录态，凭限时的随机票据取；响应自带 `sandbox; default-src 'none'`，脚本、表单、网络都不可用，只能嵌在本站页面里。
- 推送端点只接受已知浏览器厂商的推送域名；正文缺省只有类别，不含标题。

## 6. 记忆与上下文清单

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /memories?layer=&namespace=&status=&q=` | — | `{ memories: MemoryView[] }` |
| `POST /memories` | `{ layer, namespace, content, subject?, tags?, visibleTo?, summary?, expiresAt? }` | `{ memory: MemoryView, superseded? }` |
| `GET /memories/:id/history` | — | `{ versions: MemoryEntry[] }` |
| `POST /memories/:id/confirm` · `/reject` | — | `{ memory }`；拒绝时多一个 `rerun`：按这条提议先做的任务换回旧的重跑 |
| `POST /memories/:id/correct` | `{ content, manifestId?, was? }` | `{ memory, superseded?, rerun: boolean, recall? }` |
| `POST /memories/:id/stale` | `{ replacementId?, manifestId?, was? }` | `{ memory, rerun: boolean, recall?, ask? }`；不能拍板的人得到 `ask`（意见的编号）：先只在他自己委派的任务里不用，等负责人答复 |
| `POST /memories/:id/restore` | — | `{ memory }`：撤销标过期，回到标之前的状态。被别的条目取代的走取代关系的撤回，返回 409 |
| `GET /memories/asks` | — | `{ decide: MemoryAsk[], mine: MemoryAsk[] }`：等本人答复的意见，和本人提的、还没答复的。对组织层提的意见只通知管理员，答复之前对谁都不生效。`MemoryAsk = { id, memoryId, kind: "stale"\|"pin", taskType?, replacementId?, by, at, status, entry }` |
| `POST /memories/asks/:id` | `{ accept: boolean }` | `{ memory, rerun, recall? }`：同意就对所有人生效；不同意，或提的人自己收回，就恢复原样。已经答复过的 409 |
| `POST /memories/erase-mine` | `{ confirm }`（本人的名字） | `{ memories, proposals, themes, left: { count, ask, note } }`：删掉本人的个人记忆、各处记着本人原话的条目与历史版本（不看现在还看不看得见；他导入的文档、替别人记下的话不动），以及审阅提议、返工归类里抄下的原文；`left` 是别人从本人的话改过来、删不到的，只数本人看得见的，`ask` 是该找谁，`note` 不管有没有都是同一句「可能还有你看不到的，请找管理员」；只有本人能调，访问令牌不可用。任务事件里的原话不删 |
| `POST /memories/:id/recall` | — | `{ recall? }`；要能对这条记忆拍板 |
| `GET /recalls/:id` | — | `RecallView`：受影响任务（`cited` = agent 展开读过或说用过，`loaded` = 内容进过上下文）、学到的记忆、看不见的个数、是否截断 |
| `POST /recalls/:id` | `{ taskId, action: "fine"\|"fix" }` | `RecallView`；要能操作该任务；访问令牌不可用 |
| `DELETE /memories/:id` | — | `{}`；记着自己原话的条目，作者可删，负责人会收到通知 |
| `GET /memories/export` | — | `{ owner, entries, history }` |
| `GET /memories/notices` | — | `{ notices: MemoryNotice[] }`；`supersession` 是对应的取代关系，已有结论的不列。`kind` 为 `restored`：取代它的那条被删了，它恢复了或退回待确认；有效期已过的在 `message` 里写明。`asked` 是有人提了意见（`otherId` 是意见的编号），或提了一条要管理员确认的组织级说法（`otherId` 就是那条记忆），`answered` 是意见有了答复，`review_proposed` 是修改意见建议记成项目约定，`proposals` 列出还没处理的那几条 |
| `GET /memories/supersessions` | `status?: "proposed"\|"applied"\|"both"\|"undone"`、`limit?`（1–200，缺省 100）、`before?`（查询参数） | `{ supersessions: SupersessionView[], next?, uncompared, judge: "model"\|"literal", note? }`：检出的每一对矛盾，新的在前；有 `next` 就还有下一页，拿它当 `before` 再取；`uncompared` 是看得见的条目之间还有多少对没比过；`judge` 为 `literal` 是没配模型，只认得出字面上的矛盾，`note` 写明这一点 |
| `GET /memories/review-queue?project=` | — | `{ items: { entry: MemoryView, reason }[] }`；不带 `project` = 本人负责的全部项目 |
| `GET /manifests/:id` | — | `{ manifest: ContextManifest, removed: string[], citedBy: Record<string, string[]> }`（`removed`：本任务内已被人剔除的记忆 id，只含看得见的；`citedBy`：记忆 id 到引用过它的子任务标题） |
| `POST /manifests/:id/remove` | `{ memoryId }` | `{ rerun: boolean }`。组织规则只有管理员能剔除，别人 403 |
| `POST /manifests/:id/pin` | `{ memoryId, on: boolean }` | `{ memory, ask? }`；不能拍板的人得到 `ask`，先只给他自己的这类任务置顶，`on: false` 收回 |
| `GET /manifests/:id/why/:memoryId` | — | `{ included, cause?, detail }` |
| `GET /manifests/:id/open/:cite` | — | `{ rendered }`：清单里某个编号的全文；外部内容带数据围栏；剔除过、现在读不到的按不存在 |
| `POST /memories/session` | `{ commonDir, origin?, session, run }` | `{ manifestId?, count?, text? }`：给会话开始钩子用。认不出项目或没有内容时是 `{}`。访问令牌不能调 |
| `POST /sessions/report` | `{ commonDir, origin?, session, outcome: "needs_you"\|"unwatched"\|"clean", start?, summary?, mark?, branch?, machine? }` | `{ id? }`：给收工钩子用。人自己开的会话有要看的地方就在本人的收件箱里记一条（`InboxItem.session`，`taskId` 为空），要人看的，同一个会话的同一个 `start`（那台机器给这段历史起的编号）只占一条，没有测试看着的一个会话只留最新一条；`clean` 只消掉同一个 `start` 的；`mark` 是那几处的指纹，看过的同一个 `mark` 不再提。认不出项目时是 `{}`。访问令牌不能调 |
| `POST /sessions/:id/dismiss` | — | `{ ok: true }`：看过了。只能动本人的 |

自己开的会话的清单（`taskId` 以 `session:` 开头）没有任务，只有本人能看和剔除。

`q` 按词查：顺序不限，命中多、词稀有的排前面，一个词都没对上的不返回。

清单条目的 `form`：`full`、`summary_with_pointer`、`index`（上下文里只有一行标题）、`native`（没装，agent 自己从仓库文件读，`tokens=0`）。`opened`＝本次运行里展开或查出来读过；`usage.cited`＝agent 在报告里说用到了；`outdated`＝来源文件里已经没有这句话；`scores` 是打分明细。清理队列的 `reason`：`often_removed`、`source_changed`、`no_sign_of_use`、`long_unused`。指标 `memory_cite_rate` 的分母是装了全文、被展开或被引用的条目（目录行与 `native` 不算），分子是 agent 自称引用的。

清单里同时带上、还没人给结论的矛盾对在 `conflicts`（`[后写的, 先有的][]`）。`unconfirmed` 是编译时还没人确认过。让位的那条带 `pendingSupersededBy = { memoryId, cite, newer, supersession?, keep? }`：冲突的那一点先按 `cite` 做，其余照旧；标题说不全又放得下时仍给全文；`newer` = 那条说得更晚；`supersession` 是取代关系的编号，没有就是委派人点名纠正、还在等确认（只有项目层和做法层，只在他委派的任务里）；`keep` 是看的人现在能选的（`new`、`old`、`both`），空着就是轮不到他定。

`was` 取 `wrong`（原来就是错的）或 `outdated`（从今以后不适用，缺省）。`recall` 是追回记录的 id，收件箱里对应一项（`InboxItem.recall`）。登记逃逸缺陷也会建。

`SupersessionView = { id, winner, loser, later, keep, text: { winner, loser }, namespace, why, step: "rule"|"model", status, auto, at, by?, decidedAt?, decidable, undoable, log: { action, actor, at }[] }`：`winner` 取代 `loser`；`proposed` 时冲突的那一点先按 `winner` 做；`later` 是后说的那条（它没确认、层级更低，或是推断时，不是 `winner`），`keep` 是看的人能选的；`auto` 是没经人确认、同一个人后说的自动生效（`by` 为 `orchestrator`）。只给两条都看得见的人，访问令牌用不了。

`MemoryView = MemoryEntry & { canDecide: boolean }`。`rerun=true` 表示有任务带着修正后的上下文重跑。带 `manifestId` = 人是在那个任务的清单上动手的：能操作该任务时，它装过这一条就重跑，不看 agent 自述引用。经 `/confirm` 或 `POST /memories` 同主题新写取代旧条目时同样重跑（响应不带 `rerun`）。任务层记忆只有能操作该任务的人能生效、确认、置顶、标过期，其他人写入或纠正只成为提议。

## 7. 治理与度量

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /grants` | — | `{ grants: AutonomyGrant[], uncalibrated: { id, name, gaps, everyDays }[], weak: { id, accepted, needed }[] }`；`uncalibrated` 是自动验收开着、定期校准却有缺口的项目，`gaps` 取 `off`（关掉了）、`rare`（隔 90 天以上）、`no_humans`、`no_verifier`；`weak` 是生效中、但看过之后原样接受不满 `needed` 次的 L4，`id` 对应 `grants` |
| `POST /grants` | `{ taskType, repo, level, sampleRate }`；`level: "L4"` 时 `sampleRate` 不低于 0.05，否则 `invalid_input` | `{ grant }` |
| `POST /grants/rollback` | `{ by: "unit", taskType, repo, reason }` · `{ by: "confirmer", confirmer, reason }` · `{ by: "all", reason }` | `{ grants }` |
| `GET /proposals` | — | `{ proposals: PolicyProposal[] }` |
| `POST /proposals/:id/confirm` · `/dismiss` | `{ content? }`（只对 `confirm` 的记忆提议有意义：确认前改过措辞） | `{ proposal }` |
| `POST /spot-checks/:taskId` | `{ pass: boolean, note? }`；`pass: true` 要求本人在最近这次提交之后打开过、并看够最短时长，否则 `forbidden` | `{ task }` |
| `GET /cockpit?project=` | — | `Cockpit` |
| `GET /metrics?project=&from=&to=` | — | `Metrics` |
| `GET /metrics/trend?project=&weeks=` | `weeks` 2–26，缺省 12 | `{ from, to, series: { id, label, unit, target?, goal?, points: { from, to, value, numerator, denominator }[] }[] }` |

授权、回滚与策略确认只对项目负责人或管理员开放。

```ts
Cockpit = {
  byState: Partial<Record<TaskState, number>>, active: number, waitingOnHuman: number,
  slots: { used: number, total: number },   // used 只数自己租户的，total 是全部署的
  requirements: { task: TaskSummary, progress: AggregateProgress }[],
  blocked: { task: TaskSummary, reason: string }[],
  spend: { todayUsd: number, totalUsd: number },
  // 近 days 天，按任务计；抽检失败过的只算 failed；unseen 是抽中了但没人真的看成的，不算通过
  spotChecks: { days: number, autoAccepted: number, passed: number, failed: number, unseen: number, failures: TaskSummary[] },
  // 进行中的任务用掉额度的几成（时间、费用取高的），最多 8 件；分解过的需求列子任务
  budget: { usedUsd: number, limitUsd: number, tasks: { task: TaskSummary, share: number, by: "cost" | "time" }[] },
}
Metrics = {
  // 分母为零时 value 为 null，前端显示「暂无数据」，不得显示 0
  items: { id: string, label: string, value: number | null, unit: "ratio"|"count"|"ms"|"usd"|"points_per_hour",
           target?: string, goal?: { op: ">="|"<=", value: number },   // goal 只在目标写得成一个数时有，画目标线用
           numerator: number, denominator: number, note?: string,
           pending?: string,       // 还不能给数时缺什么，此时 value 为 null，界面写「尚未校准」
           change?: number }[],    // 相对锁定基线时的变化，-0.8 = 下降 80%；只有 context_rework_share 有
  // 按项目与规模档分别报告，不跨项目平均。size=null 是该项目全部规模
  groups: Record<"voah"|"cycle_ms"|"escaped_rate", { project, size: "S"|"M"|"L"|null, value, numerator, denominator,
           baseline: { version, value, samples, tenantSamples, sufficient } | null,   // 没有锁定的基线时为 null，界面显示「未校准」
           multiple: number | null, pending?: string, outsideHours?: number }[]>,   // outsideHours：只有 voah 有，计入分母的系统外小时，要和倍数一起显示
                                                          // pending：为什么不给倍数（样本不够、系统外时间没登记齐、周期是代理值……）；escaped_rate 只算需求
  generatedAt: number,
}
```

## 8. 触发器、集成与发布

### 8.1 触发器

`POST /hooks/:source`：不走用户鉴权，只认签名。头 `X-TNA-Timestamp`（毫秒，偏差 ≤ 5 分钟）、`X-TNA-Delivery`（去重 id）、`X-TNA-Signature: sha256=<hex>`，签名内容为 `<timestamp>.<delivery>.<原始请求体>`。请求体 `{ title, body?, url?, taskType? }` 一律按外部资料处理：可以创建待确认契约的任务，不能自动开始执行。成功返回 `202 { taskId }`，重复投递返回同一 `taskId`。上限见 §1。

配置里 `kind` 不是 `generic` 的来源用各家官方的鉴权，请求体上限 2 MiB，成功返回 `202 { accepted: true, duplicate: boolean }`：先落库再应答，处理在后台，失败会重试。签名不对与来源不存在同样回 401。

| kind | 鉴权 | 去重 | 认得的事件 |
|---|---|---|---|
| `github` | `X-Hub-Signature-256` | `X-GitHub-Delivery`；CI 按仓库 + 流水线 + 分支 | `workflow_run`、`check_suite`、`issues`、`pull_request`、`status` |
| `linear` | `Linear-Signature`，`webhookTimestamp` 偏差 ≤ 5 分钟 | `Linear-Delivery` | `Issue` |
| `alertmanager` | `Authorization: Bearer <密钥>` | `fingerprint` + `startsAt` | 每次最多 100 条告警 |
| `sentry` | `Sentry-Hook-Signature` | `Request-ID`；按 issue id | `issue`、`event_alert`、`metric_alert` |

投递 id 不在各家的签名范围内，所以换 id 重放旧内容仍会被接收；后续处理按内容的时间与「第几次发生」判断，不会因此多建任务。不认得的事件照样回 202。

定时任务的来源记为 `schedule.<id>`（Webhook 来源名不含点，两者不会撞）；标题与正文超限时启动即报错。

### 8.2 集成状态

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /integrations` | — | `{ connections: Connection[] }`（只含看得见的项目） |
| `POST /integrations/:id/retry` | — | `{ connection }`；只限项目负责人与管理员 |

```ts
Connection = {
  id: string, kind: "delivery"|"requirement"|"hook", provider: "github"|"linear"|"alertmanager"|"sentry"|"generic",
  project: string, name: string, status: "ok"|"error"|"waiting", lastAt: number | null, error?: string, errorAt?: number,
  linked?: number, problems: { taskId?: string, label: string, error: string }[],
}
```

任务上的 `Task.origin`（来源）、`Task.pullRequests`、`Task.releases`、`Task.releasedAt`、`Task.releasedHow` 见 `types.ts`。其中的 `url` 来自外部，前端只对 http(s) 给链接。卡在 GitHub 这一段的交付沿用 §5 的 `delivery/retry` 与 `delivery/abandon`。

### 8.3 发布

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `POST /tasks/:id/release/check` | `{ repo }` | `{ task }`；检查在后台跑，结果见 `release.checked` 事件 |
| `POST /tasks/:id/release/confirm` | `{ repo, attempt, commit, confirmed }` | `{ task, confirmed, required: 2 }` |
| `POST /tasks/:id/release/resolve` | `{ repo, released: boolean, note }` | `{ task }`；只用于 `status: "unknown"` |
| `POST /tasks/:id/release/abandon` | `{ repo, reason }` | `{ task }` |
| `POST /tasks/:id/release/record` | `{ note, at?, ackClosed? }` | `{ task }`；没接发布的，由人登记已经上线。`at` 是带时区的 ISO 时间，缺省现在。`ackClosed: true`：登记的人确认过，关掉了没合并的 PR，改动是从别的途径上线的 |

- 确认的是看到的那一次检查：`attempt`、`commit` 与当前不符，或 `confirmed`（页面上已有的确认次数，0 或 1）已经变了，返回 409。前端必须把两次确认做成两个明确动作。
- 第二次确认后立即在后台执行配置里的命令；请求不能指定或改动命令。
- 手工登记只限已验收的顶层任务，只有委派人或项目负责人本人能做，访问令牌不行（403）；时间不早于验收、不早于最后一次合并、交付或发布、不晚于现在（400）；还有 PR 开着、有 PR 关掉了没合并又没带 `ackClosed`、交付没推完、有发布审批在走，或想把已登记的时间往前改，返回 409。14 天观察期从登记那一刻起算。
- 收件箱条目带 `InboxItem.release?: { repo, status }`：等确认的是 `decision`，检查没过、失败与查不清的是 `exception`。

## 9. 事件流

`GET /stream?since=<gseq>`：SSE。因为 `EventSource` 不能带头，前端用 `fetch` 读流。每条：

```text
id: <gseq>
event: task
data: { "gseq", "taskId", "type", "state", "version", "at" }
```

只通知变化，不带内容，收到后按需拉取。每 20 秒一条注释行保活。断线后用最后的 `gseq` 续传；`event: reset` 表示缺口过大，应整体刷新。

## 10. 链路、观测与外观

| 方法与路径 | 说明 |
|---|---|
| `GET /tasks/:id/trace` | 这个任务（含看得见的子任务）从提问到交付的每一步 |
| `GET /tasks/:id/trace?format=otlp` | 同样的内容，OTLP/JSON 格式；进行中的步骤不导出 |
| `GET /observability?project&hours` | 一段时间内的汇总，`hours` 1–168，缺省 24。只统计本人看得见的任务。不可逆复核最近连续 3 次以上没看成时多一个 `reviewer: { model, failed, why }`；没轮到问模型的不算，同一父任务的算一次，有一次成功就没有这个字段。有本机 agent 而没配过滤模型时多一个 `stepFilter: "none"`：规则说不清、名单没管的命令只记录、不拦 |
| `GET /observability/integrity?project` | 重算事件日志的哈希链。一次最多查 500 个任务，`total` 大于 `checked` 说明没查全 |
| `GET /me/preferences` | `{ preferences }`；没设过为 `null` |
| `POST /me/preferences` | `{ theme, mode, glass, lang?, notify? }`，整份覆盖。`lang` 为 `auto` / `zh` / `en`，`notify` 为是否弹系统提醒；不传的按 `auto` 和开处理 |

```ts
Span = {
  id, traceId, taskId, parentId?, runId?, name,
  kind: "route"|"draft"|"context"|"run"|"model"|"tool"|"verify"|"check"|"diff"|"deliver"|"human"|"queue",
  status: "running"|"ok"|"error"|"denied"|"cancelled"|"lost",   // denied = 策略拦下；lost = 服务重启时断掉
  startedAt, endedAt?, attrs: Record<string, string|number|boolean>,
}
Trace = { now, traceId, spans: Span[], tasks: { id, title, state, events, dropped, chain: { ok, brokenAt? } }[] }
Observability = {
  now, from, truncated, slots: { used, total }, queue: { waiting, oldestSince: number|null }, denied,
  kinds: { kind, count, failed, p50, p95, max }[], series: { at, count, failed }[],   // 固定 24 段
  running: Brief[], failures: Brief[],                                               // 各最多 20 条
  api?: { since, routes: { route, count, failed, p50, p95 }[] },                      // 只给管理员（demo 令牌也给）；部署里不止一个租户时不给
}
Preferences = { theme: "graphite"|"ocean"|"forest"|"dusk"|"amber"|"rose", mode: "auto"|"light"|"dark", glass: boolean }
```

`human` 和 `queue` 由事件推出，不单独存。`dropped` 是超过单任务上限（5000 步）没记下来的步数，大于 0 时合计偏小。

每个响应都带 `x-request-id`；5xx 时服务端日志里是同一个编号，界面的报错里也会显示它。

## 11. 静态页面

`GET /` 与 `/tna/*` 提供 `web/tna/`，带同源 CSP（`default-src 'self'`，无内联脚本与样式）、`nosniff`、`Referrer-Policy: no-referrer`、`frame-ancestors 'none'`。

## 12. 令牌、MCP 与管理

**访问令牌。** 明文 `tna_tok_<id>.<随机串>` 只在创建时返回一次，库里只存 sha256。令牌能做的不超过建它的人，管理员的令牌也没有管理权限。没列在下表里的接口一律 403：验收、确认契约、授权、发布、导出都必须本人在界面上做。R3 决策、计划与预算放行同样拒绝。以令牌做的事，事件里 `actor` 是 `{ kind: "agent", id: "agent:<名称>/<令牌 id>", onBehalfOf: <本人> }`。

| 作用域 | 能调用 |
|---|---|
| `read` | `GET` 的 `/me`、`/projects`、`/tasks…`、`/inbox`、`/memories`、`/memories/:id/history`、`/manifests/:id`、`/cockpit`、`/metrics`、`/stream`、`/openapi.json` |
| `delegate` | `POST /messages`、`/tasks/:id/comments`、`/memories/propose` |
| `review` | `POST /decisions/:taskId/:requestId/resolve`（只限选择题）、`/tasks/:id/request-changes` |

限定了项目的令牌看不到别的项目，也看不到个人记忆。

| 方法与路径 | 请求 | 响应 | 谁能用 |
|---|---|---|---|
| `GET /tokens?all=1` | — | `{ tokens, scopes }` | 本人；`all` 只给管理员 |
| `POST /tokens` | `{ kind: "personal"\|"service", name, scopes, projects?, days }`（1–365 天） | `{ token, secret }` | 本人；`service` 只给管理员且必须限定项目 |
| `POST /tokens/:id/revoke` | — | `{ token }` | 本人或管理员 |
| `POST /memories/propose` | `{ namespace, content, key? }` | 只作提议，等人确认后才生效 | 成员 |
| `GET /admin/members` | — | `{ admins, projects, outbound }` | 负责人、管理员 |
| `GET /baselines?project=` | — | `{ projects: { project, versions, current, calibration }[] }` | 负责人、管理员 |
| `POST /baselines` | `{ project, format: "csv"\|"json", content, note? }`，≤ 4 MiB、5000 条 | `{ baseline }`；有一条不合格就整份拒绝并点名 | 同上 |
| `POST /baselines/:project/:version/lock` | — | `{ baseline }`；锁定后不可改、不可删，并记下当时的上下文返工占比作起点。`sufficient` 看全租户现行基线合计够不够 200 条（几个项目里相同的记录只算一次） | 同上 |
| `GET /outside-time?project=` | — | `{ items: OutsideTime[] }`；会议、线下沟通、盯守花的时间，计入 VOAH 的分母 | 项目成员 |
| `POST /outside-time` | `{ project, role, hours（0.1–2000）, source: "calendar"\|"self", taskId? , from?, note? }`；`taskId`（一个需求）与 `from`（两周时段的第一天，`YYYY-MM-DD`，过完才能登记）选一样 | `{ item }`；同一人、同一角色、同一需求或重叠时段登记过的返回 409 | 项目成员 |
| `POST /outside-time/:id/void` | `{ reason }` | `{ item }`；作废不删除 | 登记人、项目负责人；管理员要先是这个项目的成员 |
| `GET /size-reviews` · `POST /size-reviews/:taskId` | `{ size, note? }` | 本月抽中的 5% 需求与复核结果 | 项目负责人 |
| `GET /billing?month=2026-01&format=csv\|json` | — | `{ bill, alerts, payment: "none" }`；带 `format` 时是下载文件 | 管理员 |
| `GET /admin/audit?before=&limit=&action=` · `/admin/audit/verify` | — | `{ entries, more }` · `{ ok, checked, brokenAt? }` | 管理员 |
| `POST /admin/export` | `{ blobs? }` | NDJSON 流；先留痕再开始传。含记忆的取代关系与记录（`memory_supersession`、`memory_supersession_log`）、意见（`memory_ask`）、`routing_policy`、`contract_template`、`skill`、`skill_version`；牵涉个人记忆的取代关系不导 | 管理员 |
| `GET/POST /admin/webhooks` · `POST /admin/webhooks/:id/disable` | `{ url, events, projects? }` | `{ subscription, secret }`，密钥只返回一次 | 管理员 |
| `GET /admin/deliveries?subscription=&status=` · `POST /admin/deliveries/:id/redeliver` | — | `{ deliveries }` · `{ delivery }`；只有死信能重投 | 管理员 |
| `GET/POST /me/focus` | `{ dailyLimit?, quiet?: { from, to }, digestAt: string[], timeZone }`，时刻写 `HH:MM` | `{ focus, adminLimit }` | 本人 |
| `GET /openapi.json` | — | OpenAPI 3.1，由路由表生成 | 登录即可 |

基线 CSV 的列：`id,proposed_at,released_at,size,escaped_defects`，加至少一个 `hours_<角色>`。JSON 是 `{ id, proposedAt, releasedAt, size, hours: { 角色: 小时 }, escapedDefects }` 的数组。带时刻的时间必须写时区。

**出站 webhook。** 请求体 `{ id, event, at, task: { id, project, kind, state, version } }`，不含标题和正文。头 `x-tna-event`、`x-tna-delivery`（重试不变，用来去重）、`x-tna-timestamp`（毫秒）、`x-tna-signature: sha256=<hex>`，签名内容 `<timestamp>.<delivery>.<原始请求体>`。只发 https 与配置里列出的主机，不跟随跳转，解析到内网地址不连。失败后等 1、5、15、60、240、720 分钟重试，用尽进死信。

**MCP。** `POST /mcp`：JSON-RPC 2.0，协议版本 2025-06-18，无会话、不推流（`GET` 回 405），只认访问令牌，每次调用走同样的权限检查。工具：`delegate_task`、`list_tasks`、`get_task`、`get_brief`、`list_inbox`、`get_review_card`、`resolve_decision`、`comment`、`search_memory`、`propose_memory`。stdio 版见 [README](README.md#让别的-agent-委派给-tna)。

## 13. 项目知识：导入、模板、技能、装载策略、校准

除注明外，写接口只对项目负责人开放；看不见的项目、任务、记忆一律 404。

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /projects/:id/import` | — | `{ imports, pending: MemoryView[], vanished: MemoryView[] }`（`vanished`：来源文档里已经没有的条目） |
| `POST /projects/:id/import/repos` | `{ repos?: string[] }`（缺省 = 全部） | `{ imports }` |
| `POST /projects/:id/import/documents` | `{ files: { path, text }[] }` | `{ imports }` |
| `POST /projects/:id/import/requirements` | `{ file, format: "csv"\|"json", text }` | `{ imports }` |
| `POST /memories/batch` | `{ items: { id, action: "confirm"\|"reject"\|"stale"\|"keep", content? }[] }`，最多 200 条 | `{ done, failed: { id, code, message }[] }`，逐条生效，权限同单条接口 |
| `POST /memories/:id/amend` | `{ visibleTo?, tags?, expiresAt?: number\|null }` | `{ memory }` |
| `POST /memories/notices/:id/resolve` | `{ keep?: "new"\|"old"\|"both", scope? }` | `{ rerun }`；`keep` 只用于「可能矛盾」的通知，不带则只关闭；`both` 带 `scope` 时把适用范围写进后写那条 |
| `POST /memories/supersessions/:id/resolve` | `{ keep: "new"\|"old"\|"both", scope? }` | `{ rerun, recall? }`；含义同上，按取代关系的编号。选中的那条还是提议时，选它就等于确认它。无权 403 `forbidden`，已经取代过 409 `invalid_transition` |
| `POST /memories/supersessions/:id/undo` | — | `{ memory }`：恢复被取代的那条。能管理这条记忆的人可用；自动生效的，作者本人也可用 |
| `POST /tasks/:id/comments/:commentId/remember` | `{ content? }` | `{ memory, rerun }`；能看见任务的人都可以提，未经负责人的只成为提议 |
| `GET /projects/:id/templates` | — | 模板与待确认的系统提议 |
| `POST /projects/:id/templates/:taskType` | `{ name, criteria, constraints, budget?, autonomy?, subtasks, autoConfirm? }`（`subtasks[].executor?` 指定由谁做；`criteria[].filler: true` = 这条当初是系统补的，高风险的事不算数，原样带回即可；`autoConfirm: { sources, dailyLimit }` 让这些触发来源的任务按模板自动确认契约，事件里提到高风险的事除外） | `{ template }` |
| `POST /projects/:id/templates/:taskType/status` · `DELETE /projects/:id/templates/:taskType` | `{ active }` · — | `{ template }` · 删除结果 |
| `POST /tasks/:id/template` | `{ name? }` | `{ template }`，非负责人得到 `{ proposal }`，等负责人确认；限能操作该任务的人，契约须已确认 |
| `POST /template-proposals/:id/confirm` · `/dismiss` | `{ body? }`（改过的模板）· — | `{ template }` · `{}` |
| `GET /projects/:id/skills` | — | `{ skills }`，含全部版本与装载检查的结果。技能的条目不能走 `/memories/:id/` 下的 `confirm`、`reject`、`stale`、`restore`（409）；负责人对在用的技能 `correct`，得到新的候选版本 |
| `POST /skills/:id/revise` · `/evaluate` | `{ content }` · — | `{ skill }` · `{ evaluation }` |
| `POST /skills/:id/publish` | —（带请求体返回 400） | 装载检查的结果是 `pass` 才能发布，否则 409；没有「知道了照样发布」。检查只说明装得进、没挤掉用过的，不证明技能有用 |
| `POST /skills/:id/rollback` · `/retire` | `{ version? }` · — | 发布后的技能与是否重跑 |
| `GET /routing-policy?project=` | — | 现行参数、来源与切换记录；不带 `project` = 整个租户，只限管理员 |
| `POST /routing-policy/compare` | `{ project?, change }` | 装载差异、被引用条目保留率、标注样本结果、一次通过率估计（含方法与样本量） |
| `POST /routing-policy/activate` · `/rollback` | `{ project?, change, note }` · `{ project?, note }` | `{ version }` |
| `GET /calibration` | — | 本人的校准记录，任何人都只能看自己的 |
| `GET /projects/:id/calibration` | — | `{ settings, verifier }`；不含任何人的个人结果 |
| `POST /projects/:id/calibration` | `{ everyDays, verifier, humans }`，`everyDays: 0` = 不定期投放。没人设过时 `settings.byDefault: true`：项目里有生效的 L4 授权就按每 30 天，没有就不投放 | `{ settings }` |
| `POST /projects/:id/calibration/start` | `{ verifier, humans }`；两次手动投放之间至少隔 1 小时，否则 `conflict` | `{ started }` |

- `/import/` 下的请求体上限 2 MB；历史需求只提炼常见验收标准与术语，原文不入库。
- `change` 只写要改的参数：`tokenBudget`、`minScore`（低于它的只列标题）、`recencyHalfLifeDays`、`fullFormMaxTokens`、`usagePenalty`（只对没有 `indexBudget` 的旧版策略）、`indexBudget`、`weights`。比现行参数让标注样本装进更多不该装的记忆的，不能切换。
- 埋点混在本人的 `GET /inbox` 里，形状与真任务相同，走同一组 `/tasks/:id…` 接口。作出决定（`accept`、`request-changes`、`reject`，含 `/batch/accept` 的单条结果）时，响应多一个 `calibration` 字段，说明这是埋点、缺陷是什么、有没有发现。对埋点做其他写操作会让它作废，不计入结果。其他人访问同一编号得到 404。

## 14. 手机与桌面设备

配对过的设备用自己的凭证代表**本人**（和访问令牌不同：访问令牌的动作记在 agent 名下、只能做列出的几件事）。凭证 30 天不用作废；生产部署里满 90 天也要重新配对。随时能单独移除，立即生效。

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /remote` | — | `{ configurable, mode: "off"\|"network"\|"proxy"\|"relay", listening, port?, url?, routes: { url, kind: "lan"\|"tailscale"\|"url"\|"relay" }[], addresses: string[], relay?: { url, state: "connecting"\|"online"\|"failed", error?, web, key: boolean }, error? }`；生产部署 `configurable: false`，`routes` 是公开地址。`addresses` 是应用实际用的地址，直连与中转都带着加密钥匙，写法见 [relay.md](relay.md#地址) |
| `POST /remote` | `{ mode, url? }`（`url` 必须是 https，`proxy` 时必填） | 同上；只限管理员，不能从设备上改 |
| `POST /remote/relay` | `{ url?, key? }`；`key` 是中转的登记口令，不给 `url` 就是不用中转了 | 同上；最多等 8 秒看连没连上，权限同 `POST /remote` |
| `POST /devices/pairings` | — | `{ code, expiresAt, link, urls, name }`；一次性，10 分钟。`link` 就是二维码内容，`#` 后面的 `k` 是隧道钥匙、`r` 是中转地址，都不会发给任何服务器；`urls` 只有手输得动的直连地址。不能从设备上发 |
| `GET /devices?all=1` | — | `{ devices: { id, owner, name, platform, createdAt, lastSeenAt, expiresAt, push, current }[] }`；`all` 只限管理员 |
| `POST /devices/:id/revoke` | — | `{}`；本人或管理员 |
| `POST /devices/push` · `DELETE /devices/push` | `{ token, lang: "zh"\|"en" }`（Expo 推送令牌）· — | `{}`；只有设备自己能调 |
| `POST /session/web` | — | `{ code }`，60 秒内打开 `/auth/web?code=…&to=#/…` 换网页会话；只有设备自己能调。`?for=home-screen` 的码给 iPhone「添加到主屏幕」用，10 分钟内有效 |

登录之前的三个地址，不在 `/api/v1` 下：

- `POST /auth/device`：`{ code, name, platform: "ios"\|"android"\|"macos"\|"windows"\|"linux"\|"web"\|"cli" }` → `{ device, credential, server: { id, name, urls } }`。只有 `ios`、`android`、`cli`（另一台电脑上的 `tna login --pair`）返回 `credential`，其余下发 HttpOnly cookie（一直在用就自动续期）。一分钟内猜错 20 次后全部拒绝一分钟。
- `GET /auth/hello?device=…&nonce=…` → `{ server, proof }`，`proof = base64url(HMAC-SHA256(SHA-256(credential), "tna-hello\0" + device + "\0" + nonce))`。局域网地址会换主人，设备换到一个地址时先核对它，对上了才发凭证。
- `GET /auth/web`：见上。
- `GET /tna/app.json`：整个网页界面打成一份。浏览器经中转打开时，壳页面用它从电脑取界面代码。

**独立端口。** 本机模式的主端口始终只听回环，共享令牌只在那里有效。打开手机访问后另开一个端口（首次选定后不变）：只认设备凭证，只接受内网、链路本地与 Tailscale（`100.64.0.0/10`）来源，Host 只认内网 IP、`.local`、单段主机名、`*.ts.net` 与配置的公开地址；没有 `/hooks`、`/mcp`、`/auth/cli`。`proxy` 模式只听回环，由 `tailscale serve` 或自己的反向代理接入。`relay` 模式不开端口，只经中转。应用的接口在局域网里也走加密隧道，内嵌的网页界面仍是明文 http，见 [relay.md](relay.md#谁看得到什么)。

**手机应用的推送。** 每台手机自己开，经 Expo 转给苹果和谷歌，这条路没有端到端加密，缺省只含类别、任务编号、待办数和服务器编号；`push.includeTitle: true` 才带标题，`push.mobileApp: false` 整个关掉。

## 15. 接入的机器

`tna runner` 自己用的接口：别的机器上的 agent 连过来领活。只限管理员的机器；访问令牌用不了（领到的活里有提示词和整份工作区）。没配本机 agent 的部署一律 503。

要用一份专门的凭证（设备平台 `runner`）：配对时 `POST /auth/device` 的 `platform` 写 `runner`，或者拿电脑上的登录换一份（`/runners/enroll`）。它只能调这一节除 `enroll` 以外的接口，别的一律 403；别的登录也调不了这些接口。一份凭证就是一台机器，移除这台设备，机器就离开名单。

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `POST /runners/enroll` | `{ name }`：设备列表里显示的名字 | `{ device, credential }`。只有本机、命令行登录（`platform: "cli"`）和网页上的管理员能换；拿来换的那台设备被移除时，换出来的一起作废 |
| `POST /runners/hello` | `{ machine, agents: { id, name, kind, model?, planModel?, models? }[] }`；`id` 是那台机器上的名字（小写字母、数字、`-`） | `{ runner, agents: { id, name }[], pollMs }`；`agents[].id` 是它们在名单里的编号（`<id>-at-<runner>`）。重复报到只更新 |
| `POST /runners/poll` | `{ running: string[], acked?: string[], released?: string[] }`：那边正在跑的运行编号；上次收到的 `commands` 的编号；已经删掉工作区的会话 | 长轮询，最多挂 20 秒：`{ jobs, commands, release, gone }`。`jobs` 是新派的活（`runId`、`sessionRef`、`repo`、`prompt`、`agent`、`setup?` 等）；`commands` 是 `{ id, runId, kind: "abort" }` 或 `{ id, runId, kind: "approval", approvalId, allow, actor }`；`release` 是可以删掉工作区的会话；这两样没确认收到就每次都再给，这边重启也不丢；`gone` 是这边已经不认的运行。名单里没有这台机器时 404，重新报到 |
| `POST /runners/runs/:runId/workspace` | `{ have? }`：那边手上这个会话最新的提交 | `{ commit, base?, bundle, head? }`：工作区现在的内容。`bundle` 是 base64 的 git bundle；有 `base` 时只含它之后的部分。`head` 是工作区的起点提交，历史另外从 `/history` 取 |
| `POST /runners/runs/:runId/history` | `{ have: string[] }`：那边已经有的提交（最多 64 个） | 不是 JSON：一个 git bundle（`application/octet-stream`，流式），里面的 `refs/tna/base` 是工作区的起点提交连同历史，`have` 之前的部分不带。`204` = 不用给（那边已经有了，或者起点是空仓库）。超过 2 GB 时 503 |
| `POST /runners/runs/:runId/events` | `{ seq, events }`：`seq` 是这一批第一条的序号，重发的部分不会记两遍。事件有 `usage`、`command`、`denied`、`approval`、`progress`、`effect`、`step` | `{}`；`{ gone: true }` = 这次运行这边不认了，停下；`{ retry: true }` = 这边刚重启，过一会儿再发 |
| `POST /runners/runs/:runId/upload` | `{ commit, offset, data }`：收工时的改动分块传，`data` 是 base64，一块原始大小最多 256 KB；`commit` 是这份 bundle 的末端 | `{ size }`：这边已经收到多少字节，从这里接着传 |
| `POST /runners/runs/:runId/result` | `{ outcome, workspace?: { base?, commit, size } }`：`workspace` 指刚传完的那份；`outcome` 是 `completed`（带 `finalText`）、`aborted`、`lost` 或 `failed`（带 `reason`；没有额度的再带 `capacity: { resetAt?, topUp? }`） | 同上，另有 `{ resend: true }` = 这边没有完整的那份，从头再传；`{ rejected: true }` = 改动收不进来，这次运行按失败记，那边自己留一份。改动先收进工作区再记结果；同一次运行只收第一份；只出计划的运行不收改动 |
| `POST /runners/leave` | — | `{ left }`：从名单里拿掉，手上的活算丢了，这份凭证一起作废 |

`GET /me` 的 `agents` 里，接入的 agent 那台机器没连着时带 `offline: true`；只列自己租户接进来的机器。
