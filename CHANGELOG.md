# Changelog

## 0.2.0 — 2026-12-04

把人机节点搬进审核环：派发前的确认清单、连续驳回后的升级拍板。
交互形态参考 [MonarchAgents](https://github.com/hx2167564036-hash/MonarchAgents)，
实现仍只依赖 DSH 自身的 `userQuestions` 服务（读 `ctx.get('userQuestions')` 或 `ctx.userQuestions`），零运行时依赖不变。

### 新增

- `humanReview.confirmBeforeStart`（默认 `true`）：派发前出确认清单——
  任务摘要、三个问题（开始/先别动手、人机节点、验收标准改不改）、路由与轮次上限、指纹范围。
  选了「先别动手」就一个子代理都不起，`stopped_reason: 'declined'`。
- `humanReview.escalateAfter`（默认 `3`，0–6）：被连续驳回这么多轮后把决定权交回人：
  继续 / 我都改好了照此接收 / 别跑了 / 换一个执行者。按「照此接收」时
  `stopped_reason: 'human-accepted'` 且 `passed: true`，摘要里会标明「未经审核方通过」。
- 返回体新增 `human`（`available/confirmed/mode/decisions/roadmap/notes/acceptanceFinal`）。
  卡片与工作流页都会多出一块「👤 人工节点」：路线图、你在第几轮被问、你选的什么。
- `test/smoke-human.mjs`：四个场景（先别动手 / 改写验收标准 / 第 3 轮升级拿到接收 / 问不到人时静默降级）。

### 变化

- `stopped_reason` 取值从 4 个变成 7 个：新增 `declined`、`human-accepted`、`human-stopped`。
  客户端 `STOP_LABEL` 已同步，读不到时退回原样显示。
- 问不到人（无 `userQuestions`、服务抛错、用户跳过、在子代理里被调用）时，两个节点整套静默跳过，
  行为与 0.1.0 完全一致 —— 不会因为 UI 缺失而失败。

## 0.1.0 — 2026-12-04

首个公开版本。

### 工具

- `relay(task, acceptance, context, worker, reviewer, max_rounds, verify_workspace, scope)`：
  派 worker 子代理执行 → 独立审核 → 不通过带驳回意见打回重做 → 最多 N 轮。
- `relay_routes()`：只读列出当前环境可用的 provider / model。

### 三个关键设计

- `delivery: 'caller'` 让审核环在工具内部闭环，父会话不被中间轮次刷屏。
- 审核方是一次无工具的 `ctx.llm.stream()` 调用 —— 物理上无法改坏东西，也不占
  `maxActiveSubagents` 名额。
- 工作区指纹（`size` + 秒级 `mtime`）堵掉"嘴上说做完了"：零改动会被作为证据交给审核方，
  连续两轮零改动直接终止，不空转烧 token。

### 界面

- 工具行卡片（`tool.call.toolview`，key = 工具名）：展示任务、验收标准、worker/reviewer 路由、
  逐轮结论与驳回意见、改动文件。
- 对话顶部「工作流」标签页（`conversation.view`，`order: 20`）：本会话所有 relay 调用的时间线，
  含历史会话里的调用。

两者的数据都来自 `output.presentationMeta` 投影进 `tool/result` 事件的 `meta` 字段，
主模型看到的仍是正常文本，互不干扰。

### 已知行为

- **共享工作目录会误判**：全量指纹会把别的会话写的文件算到 worker 头上。用 `scope` 参数限定。
  实测同一件小事全量比对被驳回两轮，限定后 1 轮 100 分通过。
- **它会驳回你的验收标准**：审核方只依据 `acceptance` 判定，标准自相矛盾时它必须报冲突，
  而不是替你猜哪个才对。
- 指纹是 `(size, mtime)`，不是内容哈希。同一秒内写入、大小又恰好相同的改动检测不到。
- 卡片是结果卡片，不是实时进度。`relay` 的 `execute` 一次性执行、中途不推事件
  （要实时进度得往会话日志里写自定义事件，会污染持久化格式，没做）。
