# TNA 详细使用说明

简体中文 · [English](usage.en.md)

从安装到排错，一步一步照着做。想先知道 TNA 是什么，看[首页](../../README.zh-CN.md)；要查某个配置项或部署细节，看[参考手册](README.md)。

TNA 有三种用法，互不依赖，从需要的那一种开始：

| 你想要 | 用什么 | 需要什么 | 跳到 |
|---|---|---|---|
| 知道「测试全过」靠不靠得住 | `tna check`、`tna guard` | Node.js、git | [第 3 节](#3-查测试靠不靠得住) |
| 睡觉时让陌生人用你的产品，毛病当晚修好 | `tna tonight`、`tna morning` | 再加已登录的 Claude Code | [第 4 节](#4-过一晚tonight-与-morning) |
| 把整件事交给 agent，只在该你决定时找你 | `tna`、`tna delegate` … | 再加任一 agent，或一把模型密钥 | [第 5 节](#5-完整的-tna交办确认审阅验收) |

## 1. 准备

| 需要 | 说明 |
|---|---|
| Node.js 22.19 或更新 | `node --version` 查看 |
| git | 要在一个**至少有一次提交**的 git 仓库里用 |
| macOS 或 Linux | Windows 上在 WSL 里运行 |

不需要 Docker。下面这些按功能再装：

| 可选 | 哪里用得上 |
|---|---|
| Claude Code、Codex、OpenCode 等编码 agent | 完整的 TNA 用它们干活；`tna tonight` 目前只支持 Claude Code；`tna guard` 是装给 Claude Code 的 |
| 一把模型 API 密钥，或本机开着的 Ollama / LM Studio | 一个 agent 都没装时，给自带的 pi 用 |
| Chrome、Chromium 或 Edge | `tna tonight` 试网页产品；审阅时截改动前后的画面 |
| Docker Sandboxes（`sbx` 0.48+） | 把 agent 关进微型虚拟机，见 [5.8](#58-把-agent-关进沙箱) |

装好后查一遍这台机器：

```bash
npx tna-cli doctor
```

它列出 Node.js、git、每个 agent 和沙箱的状况。生成过配置之后（见 [5.3](#53-第一次启动)），加 `--probe` 会真的向配置里的每个 agent 问一句话，确认登录有效。

## 2. 安装

不安装，用一次下一次：

```bash
npx tna-cli check
```

装成全局命令，之后直接写 `tna`：

```bash
npm install -g tna-cli
```

```bash
tna --version
```

本文后面都写 `tna`；没有全局安装时，把 `tna` 换成 `npx tna-cli`。

- **桌面应用**（实验）：安装包在 [Releases](https://github.com/sundjly/TNA-agent/releases)，自带 Node.js，见[桌面应用与手机应用](apps.md)。
- **从源码运行**：见[第 9 节](#9-从源码运行)。
- **语言**：命令行跟随系统语言，`TNA_LANG=zh` 或 `TNA_LANG=en` 可以指定。网页在设置里切换。
- **数据放在哪**：全部在 `~/.tna`，用环境变量 `TNA_HOME` 换地方。清单见[第 8 节](#8-文件和环境变量)。

## 3. 查测试靠不靠得住

这一组命令不用账号、API 密钥、模型和配置，也不启动服务。测试在副本里跑，你的文件一个都不动。

### 3.1 先看一个例子

```bash
tna check --demo
```

它拿一个内置的小项目演示：agent 说「做完了，测试全部通过」，而实际上是改了一处期望值才通过的。

### 3.2 查眼前这次改动

在你的仓库里：

```bash
tna check
```

查哪一份改动，按这个顺序定：有没提交的改动就查它；没有就查当前分支相对主干的改动；再没有就查最后一次提交。输出是这个样子：

```
  TNA check  2 个文件有改动，和 HEAD 比，跑的是 npm test
  ? 能通过，只是因为改了 1 处期望值。是你要的吗？

  ? 你原来的测试，在新代码上通不过
      期望值改了  fee.test.js:2
        - assert.equal(fee(50), 8);
        + assert.equal(fee(50), 10);

  ! 把新代码故意改坏 1 处，测试漏掉了 1 处
      fee.js:1
          export const fee = (n) => n > 100 ? 0 : 10;
        → export const fee = (n) => n >= 100 ? 0 : 10;  测试照样通过

  用时 1.2 秒，你的文件一个都没动
  交给 agent 去补：tna check --for-agent
  收据 d3167ca2 · 树 2f4c603，基于 2d87797
```

第一行是结论。它做了三件事：拿**原来的测试**跑新代码，拿**新测试**跑旧代码，再把新代码一处处**故意改坏**看测试发现不发现。

| 退出码 | 意思 |
|---|---|
| 0 | 测试没有被动手脚 |
| 1 | 有要回头看的：测试被跳过、删掉、放宽，原来的测试通不过了，或你认可过的决定变了；测试没能跑起来，但单看改动就看得出测试被动过，也算。加了 `--strict` 时，有行没有测试看着也算 |
| 2 | 没能跑起来，单看改动也没看出问题；或时间用完、新代码一处都没试 |

常用参数：

| 参数 | 作用 |
|---|---|
| `--base main` | 换一个对比的版本 |
| `--command "npm test"` | 指定测试命令；不写就自己认 |
| `--seconds 120` | 故意改坏代码这一步最多花多久（最多 480）。整次检查最多 9 分钟，到点就给出已经查出的，并写明还有几处没试；测试慢就用 `--command` 只跑相关的 |
| `--strict` | 没有测试看着的行也算问题 |
| `--for-agent` | 把结果写成一段话，直接贴给任何 agent 去补 |
| `--ok "为什么"` | 改测试是你要的：认下列出的改动，同一处不再问。只能在终端里用，会先问你 |
| `--trust '路径:value'` / `--untrust` | 这个位置以后换期望值不再问 / 收回 |
| `--json` | 输出 JSON，给脚本用 |

### 3.3 翻一翻历史

```bash
tna check --history
```

只读 git 历史，什么都不运行。读最近 300 个提交，最多挑出五个「改了代码，又顺手放宽、跳过或改写了测试」的。改测试常常是对的，把它当成一份回看清单，不是判决。

### 3.4 让 Claude Code 每次收工都先查

在仓库里运行一次：

```bash
tna guard
```

它在 `.claude/settings.local.json` 里加收工、提问、会话开始三个钩子，并在 `.claude/skills/` 放两个 skill。只影响这台电脑上的这个仓库。之后 Claude Code 每次说做完，都会先查一遍：测试被动了手脚，就让它回去一次，恢复测试或说清为什么；同一轮最多拦一次。没有测试看着的行只告诉你，不拦。

| 写法 | 作用 |
|---|---|
| `tna guard --strict` | 没有测试看着的行也退回去 |
| `tna guard --ask` | 收工时再把它替你拿的主意列成清单，让你勾一次，见 [3.5](#35-它替你定了什么) |
| `tna guard --no-prompts` | 不记你交代的话（缺省记最近 200 句，只存在本仓库的 `.git` 里） |
| `tna guard --no-memory` | 新会话不带 TNA 为这个项目记下的记忆 |
| `tna guard --no-skills` | 不放 skill |
| `tna guard --off` | 卸掉 |

这些参数可以一起写。以后再运行 `tna guard` 只加不减：加上 `--ask` 不会丢掉之前的 `--strict`，关掉的也不会又打开，输出里会写沿用了哪些。要去掉 `--strict` 或 `--ask`，运行 `tna guard --no-strict` 或 `tna guard --no-ask`，别的不动。关掉的那几样要重新打开，先 `tna guard --off` 再装；`--off` 会把记下的话和放好的 skill 一起删掉。

`tna check --stats` 看最近 30 天查了几轮、几轮不用你管。

别的 agent 没有钩子可挂。用 `tna skills <它的 skill 目录>` 把两个 skill 放进去；不支持 skill 的，就让它收工前运行 `tna check --for-agent`。

### 3.5 它替你定了什么

测试全过，不等于你知道它自己拿了哪些主意。

```bash
tna decided
```

它读这次改动和你当时的原话，找出请求里没说、agent 自己拿了主意的行为，每件写一个小例子，在改动前后各真跑一次，列给你。一行答完：回车是全部认可；写编号是要改那一条。认可过的记进 `.tna/decisions.jsonl`（建议提交），以后不再问；后来的改动让它变了，`tna check` 会说。

这一步要用模型：用的是装好的第一个 agent 的登录，改动和周围的源码会发给它。原话取自 `tna guard` 的提问钩子记下的最近一个会话；没装钩子就用 `--asked "当时怎么说的"` 给，都没有时由模型从改动里推测。`--model` 换模型。用 `tna guard --ask` 装过的，Claude Code 每次收工会自己来问，这时还会对着它的收工汇报，找出汇报里漏说或说错的。

### 3.6 留一张收据

每次 `tna check` 都会写一张收据（在本仓库的 `.git/tna/receipts/`），记下查的是哪一份代码、跑了什么、结论是什么。

```bash
tna receipt --md
```

把输出贴进 PR。别人用下面这条核对它有没有被改过、覆不覆盖现在的代码；加 `--rerun` 就重跑一遍。格式见[收据](../receipt.zh.md)。

```bash
tna receipt verify <编号或文件>
```

### 3.7 用在 PR 上

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  tna:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v5
        with: { node-version: 24 }
      - run: npm ci
      - uses: sundjly/TNA-agent@v1.0.0-rc.3
```

结果标在改动的那几行上，也写进任务摘要。测试被动了手脚时缺省只标出来，不让流水线失败；测试没能跑起来、单看改动也没看出问题，或时间用完、新代码一处都没试（退出码 2）时这一步仍然失败。

| `with` 里可写 | 作用 | 缺省 |
|---|---|---|
| `command` | 测试命令 | 自己认 |
| `base` | 和哪一版比 | PR 的目标分支 |
| `seconds` | 故意改坏代码最多花多久（1–480），整次检查最多 9 分钟 | 120 |
| `fail` | 写 `true`：测试被动了手脚时让这一步失败 | `false` |
| `version` | 用哪一版 `tna-cli` | `^1.0.0-rc.1` |

## 4. 过一晚：tonight 与 morning

实验功能。目前只支持 Claude Code，用的是你自己的账号和额度。

**睡前**，在仓库里（改动要先提交：它从最后一次提交拷一份副本动手）：

```bash
tna tonight
```

几个没见过你产品的 agent 各带一件想办成的事来用它，不许看源码。撞到的毛病合并去重，最多留五件，每件在独立副本里修好，再换一个不知情的走同一条路；还不顺的不给你看。

| 参数 | 作用 | 缺省 |
|---|---|---|
| `--people 3` | 几个「用户」，最多 3 | 3 |
| `--fixes 5` | 最多修几件，上限 20 | 5 |
| `--usd 20` | 折算费用到这个数就不再开新的 | 20 |
| `--model` | 换模型 | |

**早上**：

```bash
tna morning
```

它打开一个本机页面，一件件看原来和现在，留或扔。留下的提交到单独的分支 `tna/night-<日期>`，命令结束时会告诉你怎么合并：

```bash
git merge tna/night-2026-12-29
```

扔掉的，下一晚不再端同类上来。

要知道的边界：

- 产品得照 README 就能在本机跑起来；要登录或付款的部分它会绕开。试网页要装有 Chrome、Chromium 或 Edge。
- 它不碰你的文件和分支，推送、发布这类改不回来的命令一律不做。但它**不是沙箱**：程序以你的身份在这台电脑上跑，请用示例数据，别连着线上的库。
- 什么算毛病由模型判断：会漏，也会端上你不在意的。

## 5. 完整的 TNA：交办、确认、审阅、验收

### 5.1 先练一遍

```bash
tna try
```

打开一个示例仓库，里面有三件事在等你：选一个方案、确认一份契约、审一件 agent 说做完了的活。agent 照剧本走，不调用模型也不联网；策略、测试、改动和审阅都是真的。按 Ctrl-C 结束，什么都不留。

### 5.2 准备一个 agent

| agent | 怎么登录 |
|---|---|
| Claude Code | 在 `claude` 里输入 `/login` |
| Codex | `codex login` |
| OpenCode | `opencode auth login` |
| Gemini CLI、Goose 与其他 ACP agent | 各自的登录方式 |
| pi（自带，不用装） | `tna key openrouter`，或开着 Ollama / LM Studio |

一个都没装，就给自带的 pi 存一把密钥。粘贴时不显示；存之前会真的用它问一句，问不通就不存：

```bash
tna key openrouter
```

也可以用 `anthropic`、`openai`、`google`、`deepseek`、`moonshotai`、`zai`、`xai`。`tna key` 看现状，`tna key <服务商> --remove` 删掉。

### 5.3 第一次启动

在你的仓库目录里：

```bash
tna
```

第一次会找出已登录的 agent、认出测试命令、生成配置，再打开浏览器：

```
已生成配置：/home/you/.tna/config.yaml
可用的 agent：Claude Code
已登记仓库：myapp
自动验收命令：npm test

  TNA 1.0.0-rc.3
  http://127.0.0.1:8788/#login=…&actor=you
```

- 那个地址带着登录信息，**当密码对待**。
- `tna --no-open` 不自动打开浏览器；`tna <仓库目录>` 不用先 `cd`。
- `tna --port 9000` 换端口，只在第一次生成配置时起作用；之后改 `~/.tna/config.yaml` 里的 `server.port`。
- 这样启动的 TNA 占着这个终端，按 Ctrl-C 停止；没做完的任务下次启动接着做。想放到后台，见 [5.6](#56-后台运行)。
- 「自动验收命令」是 TNA 亲自跑的检查。没认出来或认错了，改 `~/.tna/config.yaml` 里这个仓库的 `checks`，见 [5.7](#57-多个仓库与配置)。

### 5.4 在网页里走一个任务

1. **交办。** 按 `C`，写一句你要什么。
2. **确认契约。** TNA 起草目标、验收标准、约束、预算、自主程度和由哪个 agent 做。要改哪条点哪条，然后确认。确认之前 agent 不动手。删数据、上线、支付、权限这类高风险的事，至少要有一条针对它写的验收标准，只有自动补的不能确认。算不算高风险先看用词，配了起草模型的再问模型一句，任一说是就算，页面上写明原因；其实不是的，点「不是高风险」或用 `tna task not-high-risk <任务>`。
3. **去忙别的。** 侧栏分「需要你 / 进行中 / 已结束」，橙点表示在等你。只有真正要你选的才会打断你，每个问题都带选项、后果和推荐。
4. **审阅。** 第一屏先回答能不能接受，后面是逐条验收结论、改动、独立验证结论和风险理由；没验证到的部分写在明处。必看的内容没看完，接受按钮不会亮。不满意就写修改要求打回。
5. **接受。** 接受之后才会推出分支 `tna/<任务号>`，推到登记时写的那个仓库：登记的是本机目录，它就是那个目录里多出来的一个分支（`git merge tna/<任务号>` 合进来），不会推到 GitHub；配了 GitHub 的会开 PR。由 TNA 上线永远要人确认两次。

快捷键、设置、提醒等见[参考手册的「界面」](README.md#界面)。

### 5.5 在命令行里走一个任务

TNA 没在运行时，这些命令会自动在后台把它启动。

```bash
tna delegate "给登录接口加上限流"
```

它等 TNA 把契约起草好，打印出来，最后一行就是下一步的命令。任务编号写前几位就行。想再看一遍契约和进度：

```bash
tna show 3f9a21c0
```

确认契约并开工，然后等到它需要你或结束：

```bash
tna confirm 3f9a21c0 && tna wait 3f9a21c0
```

中途 agent 有问题要你选时，`tna inbox` 里会出现。选项从 1 数：

```bash
tna decide 3f9a21c0 2
```

做完后看审阅卡和改动：

```bash
tna review 3f9a21c0 && tna diff 3f9a21c0
```

接受。在终端里它会把必看的内容一条条给你确认：

```bash
tna accept 3f9a21c0
```

不满意时：

| 命令 | 作用 |
|---|---|
| `tna comment <id> <意见>` | 留一条审阅意见 |
| `tna changes <id> <要改什么>` | 打回返工 |
| `tna reject <id> <原因>` | 否决，不再继续 |
| `tna cancel <id> <原因>` | 取消任务 |

确认时可以改契约：

| 写法 | 作用 |
|---|---|
| `--add "只剩最近 90 天的数据"` | 补一条由你判断的验收标准，可以写几次 |
| `--autonomy L2` | 自主程度，见下表 |
| `--budget '{"timeMin":30,"costUsd":2,"interrupts":3}'` | 预算：分钟、美元、最多打断你几次（三项都要写） |
| `--executor '{"agent":"codex"}'` | 由哪个 agent 做 |
| `--step codex="写后端" --step claude="写前端"` | 拆成几步，后一步接着前一步的代码做 |
| `--rivals '[{"agent":"codex"}]'` | 让别的 agent 也各做一份，你接受其中一份 |
| `--fallback '{"agent":"codex"}'` | 检查退回几次仍不通过时，换它从头做；它也不行才找你 |

确认之后，机器检查会先在你仓库现在的内容上跑一遍。本来就不通过的，开工前先问你怎么办，不等 agent 做完才发现。

| 自主程度 | 意思 |
|---|---|
| L0 | 只给建议，agent 不动手 |
| L1 | 每一步都先问你 |
| L2 | 先批计划，再动手 |
| L3 | 做完后由你审阅（本机缺省） |
| L4 | 你授权过的同类低风险改动自动验收；认得出的不可逆动作永远不在内 |

其他常用的：`tna tasks` 列出任务，`tna inbox` 看现在需要你的事，`tna watch` 实时跟着看，`tna batch accept` 一次验收几个低风险任务，`tna task takeover <id>` 自己接手来做，`tna task handback <id>` 再交还给 agent，`tna task watch <id>` 关注别人的任务，走到要紧的一步时通知你。

### 5.6 后台运行

| 命令 | 作用 |
|---|---|
| `tna up` | 在后台启动 |
| `tna status` | 在不在运行、连的是哪里 |
| `tna link` | 打印登录地址（当密码对待） |
| `tna logs --lines 100` | 看后台日志 |
| `tna restart` | 重启，让改过的配置生效 |
| `tna stop` | 停掉；没做完的任务下次接着做 |

### 5.7 多个仓库与配置

再登记一个仓库（只登记，不启动）：

```bash
tna add ~/code/another-repo
```

`tna projects` 列出登记过的。配置在 `~/.tna/config.yaml`，改完运行 `tna restart`。每个仓库最常改的三项：

```yaml
tenants:
  - id: local
    projects:
      - id: myapp
        repos:
          - id: myapp
            source: /home/you/code/myapp
            setup: npm ci                # 每个任务的新工作区里先跑一次，用来装依赖
            checks:                      # TNA 亲自运行的验收命令
              - id: test
                label: 测试
                command: npm test
```

这里只列出要改的几行，层级照这个样子；文件里其余的内容不要动。不认识的字段会让 TNA 启动时报错退出。

`checks` 里的命令必须是策略直接放行的。全部字段见[配置参考](README.md#配置参考)。

后来才装的 agent，运行 `tna doctor --fix` 加进配置。

### 5.8 把 agent 关进沙箱

本机模式下 agent 以你的身份运行，策略是裁决层，不是沙箱。不完全信任的代码，开启隔离：

```bash
tna sandbox on
```

需要先装好 `sbx`（0.48+）并 `sbx login`，再用 `sbx secret set anthropic`（Codex 是 `sbx secret set openai --oauth`）交一次模型凭证。`tna sandbox` 看现状，`tna sandbox off` 关掉。这部分用模拟的 `sbx` 测过，还没有在真实的 `sbx` 上跑过；细节见[用 Docker Sandboxes 隔离](README.md#用-docker-sandboxes-隔离)。

### 5.9 记忆

TNA 为每个项目记下约定和纠正过的事，每次运行带给 agent。

| 命令 | 作用 |
|---|---|
| `tna memory list --q 关键词` | 看和搜 |
| `tna memory add <命名空间> <内容> --layer project` | 写一条 |
| `tna memory correct` / `stale` / `delete` | 纠正、标为过时、删除 |
| `tna context show <清单编号>` | 某次运行带了哪些记忆、为什么带 |

参数用 `tna help memory add` 这样的写法看。

### 5.10 写进脚本

- 所有命令都能加 `--json`（原样输出接口的 JSON）和 `--out <文件>`。
- 长文字用 `--<字段>-file <路径>` 给，`-` 表示标准输入；整个请求体可以用 `--data '{…}'`。
- 退出码：成功 0，被拒绝或出错 1，参数不对 2。`tna wait` 在任务失败或取消时返回 1。
- 脚本里验收必须用 `--inspected` 逐个点名看过的区块，没有一键跳过；这样的验收记为没有查看记录。
- CI 里设 `TNA_URL` 和 `TNA_ACCESS_TOKEN` 连团队的服务端，能做什么由令牌的权限决定。
- agent 不能操作 TNA：策略拒绝 agent 执行 `tna`，命令行也拒绝在 agent 的进程里运行。验收和授权只能由人来做。这两道拦的是顺手调用；要防刻意绕过，请开启沙箱。

## 6. 手机和别的电脑

这一节的功能还在实验，现状见首页的[实验：桌面、手机、中转](../../README.zh-CN.md#实验桌面手机中转)。

**手机。** 先打开手机访问，再出二维码，用手机应用或相机扫：

```bash
tna remote set network
```

```bash
tna device pair
```

`network` 是同一网络内直连；另有 `relay`（只经中转）、`proxy`（只走 `--url` 给的反向代理）、`off`。人在外面时用中转：`tna relay deploy` 把它放进你自己的 Cloudflare 账号。见[应用](apps.md)和[中转](relay.md)。

**一台常开的机器。** 想让几台设备看到同一个收件箱，把 TNA 放在一台不关机的机器上，在别的电脑上登录它：

```bash
tna login https://tna.example.com --pair ABCDE-23456
```

配对码在那台机器上用 `tna device pair` 拿。之后这台电脑上的命令都问那一台；`tna logout` 回到本机。见[放在一台常开的机器上](README.md#放在一台常开的机器上)。

**用这台电脑上的 agent 给那一台干活：**

```bash
tna runner https://tna.example.com --pair <配对码>
```

见[把这台电脑上的 agent 接进去](README.md#把这台电脑上的-agent-接进去)。

## 7. 给团队部署

一份配置文件加一个进程（SQLite，单机）。

**互不信任的客户不能共用一台服务端**：本机 agent 和验收命令以服务的系统用户运行，能直接读到整个数据库。同一家公司里互相信任的几个团队可以共用。见[租户隔离评审](isolation-review.md)。

1. 照 [config/tna.example.yaml](../../config/tna.example.yaml) 写一份配置。密钥只写环境变量名。
2. 启动：

   ```bash
   tna serve /etc/tna/tna.yaml
   ```

   配置在启动时严格校验，不认识的字段、缺失的环境变量都直接报错退出。
3. 成员登录：`tna login https://tna.example.com`，在浏览器里确认。

单点登录（OIDC）、访问令牌、让别的 agent 通过 MCP 委派、GitHub 与 Linear、发布、账单、导出，都在[参考手册的「部署服务端」](README.md#部署服务端)及其后几节。接口见 [HTTP 接口](http-api.md)。可选的执行端 Perimeter 网关见 [gateway.md](../gateway.md)。

## 8. 文件和环境变量

`~/.tna` 里（`TNA_HOME` 可改）：

| 路径 | 内容 |
|---|---|
| `config.yaml` | 配置：agent、仓库、验收命令。改完 `tna restart` |
| `token` | 本机登录令牌（权限 600） |
| `keys.json` | `tna key` 存的模型密钥（权限 600） |
| `tna.sqlite` | 任务、事件、记忆 |
| `agent-audit.jsonl` | 哈希链审计日志 |
| `workspaces/` | 每个任务每个仓库的一份独立检出 |
| `tna.log`、`run.json` | 后台进程的日志和运行信息 |
| `remote.json` | `tna login` 的登录（权限 600） |
| `runner/` | `tna runner` 的工作区、历史和凭证 |

你的仓库里：

| 路径 | 内容 | 要不要提交 |
|---|---|---|
| `.claude/settings.local.json` | `tna guard` 装的钩子 | 不提交，只影响本机 |
| `.claude/skills/tna-check`、`tna-delegate` | `tna guard` 或 `tna skills` 放的 skill | 缺省不提交：放的时候已写进 `.git/info/exclude` |
| `.git/tna/` | 收据、收工检查的账、最近交代的话 | 在 `.git` 里，不会被提交 |
| `.tna/decisions.jsonl`、`.tna/approved.jsonl`、`.tna/policy.json` | 你认可过的决定、认下的测试改动、`--trust` 定下的「以后不再问」 | 建议提交，别人那里才算数 |

环境变量：

| 变量 | 作用 |
|---|---|
| `TNA_HOME` | 数据目录，缺省 `~/.tna` |
| `TNA_LANG` | 命令行语言：`zh` 或 `en` |
| `TNA_URL`、`TNA_ACCESS_TOKEN` | 连别处的 TNA（CI 用）；除本机外必须是 https |
| `TNA_CONFIG` | 从源码用 `npm run tna` 启动服务端时的配置文件路径 |
| `TNA_BROWSER` | 截图用的浏览器路径 |
| `TNA_RELAY_KEY` | `tna relay serve` 的登记密钥 |
| `NO_COLOR` | 输出不带颜色 |

## 9. 从源码运行

```bash
git clone https://github.com/sundjly/TNA-agent.git && cd TNA-agent
```

```bash
npm ci
```

```bash
node scripts/pi-env-patch.ts apply
```

没有构建步骤，`.ts` 直接跑。之后把 `tna` 换成 `node src/tna/cli.ts`：

```bash
node src/tna/cli.ts check --demo
```

用模拟模型跑一整个跨仓库需求的演示，不需要网络和凭据：

```bash
npm run tna:demo
```

要改这个仓库，先读 [AGENTS.md](../../AGENTS.md)。

## 10. 常见问题

| 现象 | 怎么办 |
|---|---|
| 「请在一个 git 仓库的目录里运行 tna」 | `cd` 到仓库里，或写 `tna <仓库目录>` |
| 「这个仓库还没有任何提交」 | 先提交一次，agent 才有起点 |
| 「没有找到能用的编码 agent」 | 登录一个 agent（[5.2](#52-准备一个-agent)），或 `tna key openrouter`，然后再运行一次 `tna`。`tna doctor` 会说每个 agent 差在哪 |
| 「端口 8788 被别的程序占用」 | 在 `~/.tna/config.yaml` 里换一个 `server.port`，再运行一次。配置已经生成后，`--port` 不起作用 |
| 「没有认出测试命令」 | 在 `~/.tna/config.yaml` 里给这个仓库补上 `checks`，再 `tna restart` |
| 改了配置不生效 | `tna restart` |
| 浏览器没有自动打开，或换了一个浏览器 | `tna link` 打印登录地址 |
| 新装的 agent 在界面里选不到 | `tna doctor --fix`，再 `tna restart` |
| `tna check` 退出码是 2 | 测试没能跑起来，或时间用完了：看输出里的原因，多半要用 `--command` 指定测试命令（慢就只跑相关的），或先装好依赖 |
| `tna check` 说原来的测试通不过，但那正是你要的新行为 | `tna check --ok "为什么"` 认下 |
| 「这是 TNA 正在运行的 agent，不能反过来操作 TNA」 | 这条命令是在 agent 的进程里运行的。验收和授权由人在自己的终端里做 |
| 任务写着「等……的额度恢复」 | 不用管，到点自己接着做。充了值想马上继续：`tna task retry <任务号> "充值了"`，或换一个 agent |
| 后台的 TNA 出了问题 | `tna status`，再看 `tna logs` |
| 在 Windows 上 | 在 WSL 里安装和运行 |

**全部卸掉：**

```bash
tna stop
```

在每个装过的仓库里：

```bash
tna guard --off
```

```bash
npm uninstall -g tna-cli
```

最后删掉 `~/.tna`。任务记录、记忆和密钥都在里面，删了就没有了。

## 11. 命令速查

`tna help` 看常用的，`tna help --all` 列出全部，`tna help <命令>` 看参数。

| 做什么 | 命令 |
|---|---|
| 查这次改动的测试 | `tna check` |
| 翻历史 | `tna check --history` |
| 装进 Claude Code | `tna guard`，卸掉 `tna guard --off` |
| agent 替你定了什么 | `tna decided` |
| 收据 | `tna receipt --md`、`tna receipt verify <id>` |
| 过一晚 | `tna tonight`、`tna morning` |
| 练一遍 | `tna try` |
| 启动 | `tna`（前台）、`tna up`（后台） |
| 交办 | `tna delegate "…"` |
| 现在要我做什么 | `tna inbox` |
| 看任务 | `tna tasks`、`tna show <id>` |
| 确认契约 | `tna confirm <id>` |
| 回答问题 | `tna decide <id> <选项>` |
| 等结果 | `tna wait <id>` |
| 审阅 | `tna review <id>`、`tna diff <id>` |
| 打回 / 接受 | `tna changes <id> "…"`、`tna accept <id>` |
| 后台进程 | `tna status`、`tna logs`、`tna restart`、`tna stop` |
| 登记仓库 | `tna add <目录>` |
| 模型密钥 | `tna key <服务商>` |
| 沙箱 | `tna sandbox on` |
| 检查机器 | `tna doctor --probe` |
| 配对手机 | `tna device pair` |
| 连别处的 TNA | `tna login <地址>`、`tna logout` |
| 团队服务端 | `tna serve <配置文件>` |
