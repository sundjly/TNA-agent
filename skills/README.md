# Skills：教别的 agent 用 tna

这里的每个目录是一个 skill：一份 `SKILL.md`，正文只教命令行怎么用。它补的是没有钩子的那些 agent：Claude Code 有 `tna guard` 装的收工钩子强制检查，别的 agent 以前只能靠人每次交代一句「收工前跑一下 `npx tna-cli check --for-agent`」。

| skill | 什么时候用 | 用到的命令 |
|---|---|---|
| `skills/tna-check/SKILL.md` | 改完代码、要说「做完了」之前 | `check`、`receipt` |
| `skills/tna-delegate/SKILL.md` | 人要把一整件事交给 TNA 去做 | `status`、`add`、`restart`、`delegate`、`show`、`wait`、`decide`、`review`、`diff`、`changes`、`comment`、`inbox`、`tasks` |

## 怎么装

skill 随 `tna-cli` 一起发布。在仓库里运行：

```bash
npx tna-cli skills
```

缺省放进 `.claude/skills`（Claude Code 读这里）。别的 agent 各有各的 skill 目录，照它的文档把目录写在后面，例如：

```bash
npx tna-cli skills .agents/skills
```

`tna guard` 装钩子时会顺手放进 `.claude/skills`。拿掉用 `--off`。装的只是这台电脑上的副本，不进 git。tna 只认自己放的那一份（旁边有 `.tna-skill` 记号、内容没改过、没进 git）：人改过的、团队提交进仓库的、别处来的同名 skill，既不覆盖也不删。写的目录从当前目录算起。

## 边界

- skill 什么时候被用，由 agent 自己判断，不保证每次都触发。它替代不了收工钩子的强制力。
- 正文里的每条命令都必须真的存在、参数对得上：`tests/tna-skill-files.test.ts` 用命令行自己的解析器逐条试。改了命令行参数，这里要跟着改。
- 确认契约、验收、否决是人担责任的三步，skill 不教 agent 做，只让它把命令交给人：这和令牌、MCP 的边界一致（代人办事的身份只能委派、留言、回答选择题、要求修改）。回答问题只传人当面选的那一项。

## 还没验证的

在一个没有接 MCP、也没有钩子的 agent 里，只靠这两个 skill 走通一次委派和验收，还没有实测过。
