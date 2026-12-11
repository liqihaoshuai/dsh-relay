# Changelog

## 0.8.0 — 2026-12-11

### 新增

- **`workspace` 参数：指向真实项目目录。** 当会话的工作目录与要改的项目不在同一处时
  （例如会话在 `D:\deepseek workspace`，任务要改 `D:\webgis\some-project`），
  指纹比对、改动文件内容读取、以及执行者看到的工作目录都会以 `workspace` 为准。
  必须是绝对路径且确实存在，否则直接报错而不是静默扫描不到文件。

  这个缺陷的实际后果：worker 已经在项目里落了盘，但指纹按会话目录比对得到零改动，
  审核方据此判定「未做任何修改」并给 0 分，两轮都被驳回且理由完全错误。
  复现与修复都有测试覆盖（`test/smoke-workspace.mjs` 场景 1 与 2）。

### 修复

- **`scope` 支持绝对路径。** 此前 `normalizeIncludes` 会把 `D:\webgis\x\backend`
  剥成 `D:/webgis/x/backend` 再拼到 cwd 下面，得到一个不存在的路径，
  扫描结果恒为空。现在绝对路径原样使用，相对路径仍按 cwd 拼接。

### 测试

- 新增 `test/smoke-workspace.mjs`（7 个场景）：不传 `workspace` 时复现看不到项目改动、
  `workspace` 生效后能看到、绝对路径 `scope` 单独可用、相对路径 / 不存在目录 / 文件路径
  三种非法输入都被明确拒绝。

## 0.7.0 — 2026-12-10

### 修复

- **人机升级节点在「阈值 > 轮次上限」时完全失效。** 配置 `escalateAfter: 3` 而
  `max_rounds: 2` 时，永远走不到第 3 轮驳回，人一次都不会被问，两轮跑完直接结束。
  现在实际阈值按本次轮次上限收口（`max(1, min(escalateAfter, maxRounds))`），
  保证轮次用尽之前至少问人一次。被收口时 roadmap 会明确写出原因。
- **关闭指纹比对时「防空转」会误杀每一轮。** `verify_workspace: false` 或
  `workspaceScan.enabled: false` 时 `delta` 恒为 0，原逻辑用它判断「连续两轮没动手」，
  导致第 2 轮必然被判定 no-progress 提前终止。现在只在启用指纹比对时才做这个判断。
  开启扫描时的防空转行为不变。

### 测试

- 新增 `test/smoke-escalate-cap.mjs`：阈值收口到轮次上限、单轮也触发升级、
  `escalateAfter: 0` 仍表示关闭、未超上限时文案不出现收口说明。
- `test/smoke-rounds.mjs` 的防空转场景保持通过，确认修复没有削弱原有保护。

## 0.6.0 — 2026-12-10

### 改进

- **路由误填自动纠正。** 常见错误是把 `provider/model` 整体写进 `model`
  （例如 `provider: "yg"`、`model: "yg/gpt-6.1-sol"`），拼出来变成
  `yg/yg/gpt-6.1-sol`，运行时只报「没有这个模型」，很难看出是自己写重了。
  现在会剥掉与本 provider 重复的前缀，并在结果的 `warning` 里如实说明改了什么。
  只剥「前缀正好等于本 provider」这一种；前缀属于别的厂商时不动，避免误伤。
- **路由不可用时给出可操作提示。** 除了原始错误，还会列出当前可用的 provider、
  常见 provider→model 组合，并点明「provider 与 model 要分开填」这条最常见的踩坑。
  取不到列表时退回只指向 `relay_routes`，不会因为枚举失败而掩盖原报错。

### 测试

- 新增 `test/smoke-route.mjs`：前缀自动纠正、不可用路由的提示内容、
  纠正提示与「同源审核」提示共存。
- 新增 `test/smoke-route-edge.mjs`：正常路由不被误改、非本 provider 前缀不被误剥、
  空路由回退父会话、完全无路由时报「路由未确定」、`llm` 缺 `listProviders` 时不崩。

## 0.5.0 — 2026-12-10

### 修复

- **审核方拿不到代码，只能驳回。** 审核方是一次无工具调用，此前只收到
  文件名 + 大小 + mtime 的指纹，凡涉及「源码是否正确」的验收标准都无法核实，
  只能按规则判不通过。现在每轮把本轮改动文件的实际内容（从磁盘读取，
  单文件截断、总量与数量有预算，二进制/超大/不可读只记状态）放进
  `changed_file_contents` 交给审核方。
- 审核提示词明确：`changed_file_contents` 的证据力高于 worker 自述，
  代码已能证明时不得再以「没贴出源码」为由驳回。
- **worker 交付报告改成固定五节**：改动文件（含真实代码片段）、验证证据
  （命令 + 原始输出 + 退出码）、验收标准逐条对照、未解决与残留风险、一句话结论。
  缺节视为未完成，减少审核方逐个核实。

## 0.4.0 — 2026-12-08

### 变化

- **包名改为 `dsh-subagent-relay`**，发布到 npm，使插件可被插件市场搜索到
  （市场索引只收录已发布到 npm 的插件）。仓库名仍是 `dsh-relay`，`url` 与
  `repository` 字段不变。
- npm 上的 `dsh-relay` 是他人维护的另一个插件（远程访问，与本站无关），
  因此改用 `dsh-subagent-relay` 这个名字。
- 工具名仍是 `relay` / `relay_routes`，`cordis.patch.yml` 的 row id 仍是 `relay`，
  已有配置无需改动。

## 0.3.0 — 2026-12-07

「工作流」标签页改成子模型调用总览，并修掉几个真实缺陷。

### 新增

- 工作流页第一级列出本会话**全部子模型调用**（数据来自 `subagentCatalog` 投影），
  每行显示模型名、第几轮、通过/驳回、分数、任务摘要、改动文件数、时间。
  点开任意一条，看这一轮的完整情况：执行/审核路由、任务全文、审核结论、
  **执行者本轮报告全文**、驳回问题、改动文件。
- `history` 每轮新增 `worker_route` / `reviewer_route` / `worker_report`，
  同步进 output schema 与 `presentationMeta` 投影（客户端字段名 `workerRoute` /
  `reviewerRoute` / `report`）。
- 后台维护类子代理（如 Mnemon 的 `Idle review`）默认折叠，右上角显示「另有 N 条后台任务」
  可展开查看。

### 修复

- **会话隔离**：工作流页此前遍历 `projectionsBySession` 的全部 key，
  会把**其它会话**派出去的子代理也显示出来；现在只读当前会话的 catalog。
- **hooks 规则**：`useOpenState` 里内置 `useState` 原本在条件分支之后，
  注入的 hook 可用时提前返回，同一组件实例的 hook 数量会变；改为无条件先调 `useState`。
- **折叠状态兜底**：注入的 `useDisclosure` 自身抛错时，原本会让整个 slot entry 崩掉；现在包 try/catch 回落内置状态。
- **Cordis 服务访问**：`resolveCwd` 里的 `ctx.workingDirectory` 属性访问在真实代理上下文会抛
  `cannot get property "workingDirectory" without inject`；改为只走 `ctx.get()` 并兜底。
- **同 label 撞名**：两次派活用同一模型同一轮号时，单值索引会让后续子代理全部匹配失败、
  显示成「无改动」；改为按 label 建队列顺序消费。
- 没有该轮数据时不再谎称「无改动」，改为留空并标「无审核记录」。

### 测试

- 新增 `test/smoke-meta.mjs`：真实跑一次 relay，验证每轮报告与两条路由确实进了投影。
- `test/smoke-client.mjs` 补：会话隔离（含反向验证，确认测试能抓住旧 bug）、
  全部子模型列表、同 label 撞名、后台任务折叠、hooks 兜底三种形态、轮次详情渲染。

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
