## 界面排版

令牌的出处是 `web/tna/app.css` 的 `:root`，守卫测试是 `tests/ui-typography.test.ts`。其他网页界面照抄同名定义。

- 字号、行高、字重、字体只用令牌：`--fs-*`、`--lh-*`、`--fw-*`、`--font-ui`、`--mono`。
- 8 个角色，各有分工：
  - `micro` 快捷键、角标数字；`meta` 时间、标签、状态、提示、代码
  - `aux` 次要说明、筹码、工具调用；`body` 界面正文、列表行、按钮
  - `read` 需要逐字读的长文；`title` 页面标题、面包屑
  - `head` 审阅结论、文档大标题、完成卡、登录；`figure` 大数字
- 字号和行高成对用同一角色。字重只有 `--fw-regular`、`--fw-strong` 两档。
- 新增文字先归到一个角色，不新增档位。
- 先用间距分组，再考虑分隔线：一项之内 4px，两项之间 16–24px，标题上方间距大于下方。
- 需要逐字读的段落限宽 `max-width: var(--measure)`。
- 标题用 `text-wrap: balance`，正文用 `text-wrap: pretty`。
- 等宽文字（代码、diff、路径）关掉自动中英间距：`text-autospace: no-autospace`。
- 要对齐比较的数字用 `font-variant-numeric: tabular-nums`。
- 数值和单位之间用不换行空格。
- 手机端用 `TYPE`/`WEIGHT`（在 `apps/mobile/src/ui/theme.ts`），不写数字字号。
