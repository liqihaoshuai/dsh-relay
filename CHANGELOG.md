# Changelog

## 1.1.0 — 2026-12-31

**新增插件设置页与并行分片执行。**

- 新增 `Config` 设置 schema（`@deepseek-ai/schemastery`），暴露默认 worker / reviewer 路由、推理强度、最大轮次、并行开关与最大并行数、人工确认与工作区扫描参数，并全部通过 volatile 配置支持保存后热生效。
- 在 `plugins.bundle.config` 设置页注册 relay 配置组件：分「默认模型路由 / 执行与并行 / 人工确认 / 工作区扫描」四组，支持修改、校验、保存和状态提示；同时兼容本地别名 `dsh-relay` 与 npm 包名 `dsh-subagent-relay`。
- 默认 provider / model / 思考强度改为读取 DSH 模型目录的下拉选择，模型列表随 provider 联动；开关改用 DSH 原生 Switch 样式（深灰底/浅色圆点关闭，品牌色底/前景色圆点开启）。
- `normalizeConfig` 支持解包 volatile 引用；`relay.execute` 每次执行重新读取当前配置，设置只影响后续新任务。
- 新增 `subtasks` 参数：主模型显式提交分片（`id` 可省略、`task`、`acceptance`、`scope`）；插件校验每片独立验收标准、合法相对 scope、唯一 id、非重叠范围，默认最多 8 片；不传时保持原有单 worker 串行流程。
- 真实分片隔离执行：每个显式 `subtasks` 分片（无论并行开关开启还是关闭）都使用独立临时工作副本；设置页开启「允许并行分片」后按 `parallel.maxWorkers` 并发运行（默认最多 2，可设 1–4），未开启时按顺序执行。临时副本不复制 `.git` / 缓存目录，`node_modules` / `.venv` / `venv` 完整复制而非链接共享；每个分片独立完成 worker→reviewer 返修循环，只有审核通过且累计改动全部在其 scope 内时才合并回原工作区，范围外改动只留在副本中并被拦截，结束后清理副本。
- 单分片通过后不再重复集成审核；多分片全部通过后做一次最终集成审核。最终集成审核只审核现有材料，不启动集成 worker，也不重新执行测试或命令，集成验证记录如实标为 `missing`。分片失败得到 `subtask-failed`（单分片失败保留其具体停止原因），集成驳回得到 `integration-rejected`，最终工作区出现未归属任何分片的改动得到 `scope-violation`。
- 全局 `scope` 作为分片的外层允许范围：分片 scope 必须位于全局 scope 内，分片模式的初始/最终扫描也只覆盖全局 scope。工作区扫描未启用时设置页会阻止开启并行，并在关闭指纹比对时自动关闭并行开关。
- 派发前确认清单展示各分片 id、任务摘要和 scope；客户端补齐 `subtask-failed` / `integration-rejected` / `scope-violation` 中文状态文案。新增 `subtasks` / `integration` / `parallel` 输出字段与历史记录 `subtask_id`；工作流卡片按分片显示 `分片 id · 第 N 轮` 与分片自己的任务，`最终集成审核` 单独标注，普通 relay 仍显示 `第 N 轮`；任务摘要支持悬停全文。并行 worker 子代理标签带分片 id，避免同模型同轮号撞标签。
- 新增 `test/smoke-subtasks.mjs` 并扩展客户端测试，覆盖 schema volatile 字段、配置解包、热更新读取、设置页注册/渲染/保存与并行依赖校验，以及 subtasks 校验、并发与串行隔离执行、依赖目录完整复制、隔离副本清理、范围外改动不污染原工作区、全局 scope 约束、单分片不重复集成、确认清单分片展示和分片失败路径。

## 1.0.7 — 2026-12-28

**兼容 DSH 0.4.0-rc.1。**

- 更新 `engines.dsh` 与 `@deepseek-ai/dsh` peer 依赖范围：`>=0.2.2-0 <0.4.0-0 || ^0.4.0-rc.1`，允许在 0.4.0-rc.1 及后续 0.4.x 中加载，不再被插件管理器按版本范围拒绝。
- 适配 0.4.0 的 Agent 模型选择接口：`resolveRoute` 优先读取 `parent.model.current()` 的实时 provider/model/reasoningEffort；没有该接口的旧宿主（0.2.x/0.3.x）继续回退到 `session.requestHeader()`，保持向后兼容。
- 按 0.4.0-rc.1 安装包逐项核对：`ctx.tools.register` 工具定义与 schema 子集校验、`ctx.llm.stream`/`resolveCallConfig`、`ctx.subagents.startActivation`（`delivery: 'caller'`、`maxDepth`、`agentOptions`、`cwd`）、`ctx.userQuestions.ask`、`ctx.systemPrompt.section` 与 `tool.call.toolview` / `conversation.view` 客户端槽位均保持兼容；relay 未使用 0.4.0 移除的 `agentCarrier`、`parentAgentOptionsForDelegation`、结构化子代理输出协议或已废弃的工具选择器。
- 新增回归断言：`parent.model.current()` 优先、旧 `requestHeader()` 回退、实时读取异常时回退，以及兼容范围覆盖 0.4.0-rc.1。

测试：`npm test` 全套通过。

## 1.0.6 — 2026-12-23

**稳定性修复：确认流程、审核结论、证据预算和结果状态。**

- 修复用户改写验收标准后只更新展示、不传给 worker/reviewer 的问题；现在最终验收标准会进入两份模型提示词和审核载荷。
- 修复首次询问或升级询问异常时默认继续派发的问题；有交互服务但没有拿到明确确认时不启动子模型。无 UI / 子代理环境仍保持无人值守兼容。
- 修复升级时直接填写 `provider/model` 却没有换执行者的问题；选择「换一个执行者」后直接填写路由即可生效。
- 审核返回 `passed: true` 与 `evidence_gap: true` 时强制按未通过处理；审核 JSON 无效时重试一次，仍无效则停止并标记「审核结果无效」，不误报通过。
- 修复验证输出总预算在剩余 1–3 字符时因 `slice(-0)` 溢出的问题；单条和总量预算现在都严格生效。
- 工作区扫描现在区分「未检查文件改动」「文件检查不完整」「无文件改动」，不再把关闭扫描伪报成 0 个文件。
- 修复人工接收、主模型接手、未获得确认等状态被显示为「未通过」的问题；未使用 relay 的结果继续隐藏，不进入子模型工作流列表。
- 连续无进展只在确实启用且完整完成文件扫描时判断；人工介入阈值文案与实际轮次保持一致。
- 收紧插件工具描述：简单修改、问答、查询和代码解释不主动使用 relay；复杂、多文件、高风险或用户明确要求时才使用。

测试：新增边界预算、矛盾审核、验收标准传递、未确认不派发和状态展示回归；npm test 全套通过。

## 1.0.5 — 2026-12-22

**新增派发前的「是否使用 relay」选择。**

- 调用 relay 后，先向用户说明：relay 会额外调用 worker 执行、reviewer 审核，适合复杂、多文件、高风险或需要独立审核的任务，简单任务会增加成本和等待时间。
- 用户可选「使用 relay」或「不使用 relay」；选择不使用时不启动任何 worker/reviewer，工具结果明确交回主模型直接处理原任务。
- 选择使用后，继续进入默认 / 自定义 worker 与 reviewer 的路由选择；原有确认清单和路由选择逻辑保持不变。
- 增加配置项 `humanReview.confirmRelay`，默认开启；设为 false 可关闭这个询问。没有交互服务时保持无人值守兼容；已经有交互服务但无法取得确认时不派发子模型。
- 新停止原因 `relay-not-used`，新路由标记 `route_choice: not-used`。

测试：扩展 `test/smoke-route-choice.mjs`，覆盖用户选择不使用 relay、不派发子模型、交回主模型的行为；npm test 全套通过。

## 1.0.3 — 2026-12-16

**模型路由改为「默认或自己选」：调用 relay 没指定 worker / reviewer 时，对话里会问用户。**

- 新增派发前的「模型路由」询问：调用 `relay` 时没有明确给出 worker（执行者）或 reviewer（审核者）时，插件在对话里发出一个问题——「使用默认路由」或「自定义路由」（在输入框里写 `worker=provider/model，reviewer=provider/model`，可只写一个，另一个用默认；也可直接写两个 `provider/model` 按顺序分配）。用户选了自定义就按用户选的执行，选默认或没作答就使用默认路由。
- 只指定了其中一个时，问题只提示缺失的那个，另一个保留调用方指定的路由。两个都由调用方显式指定时不再询问。
- 自定义路由不可用或格式认不出来时，退回默认路由并在结果 `human.notes` 里说明，任务不中断。
- 该询问独立于确认清单：即使关掉 `confirmBeforeStart`，只要问得到人且路由没写全就会问；可用新配置项 `humanReview.confirmRoute: false` 整体关闭。没有交互服务或在子代理里调用时静默沿用默认路由。
- 返回结果新增 `route_choice`：`default`（默认路由）/ `custom`（用户自己选）/ `caller`（调用方指定）/ `unavailable`（问不到人沿用当前路由）；`human.roadmap` 里也写明这次路由的来源。
- 工具描述、系统提示词与 README 大幅精简模型路由说明：不再在描述里罗列配置项和配置文件，不再要求用户改配置文件；只说明「如果用户没有自定义模型，调用 relay 就使用默认路由（DSH 账号自带的 DeepSeek-V4.1-Flash 做执行、DeepSeek-V4-Pro 做审核）；用户也可以自己选 worker 和 reviewer」。
- 修复 1.0.1 中调用方传空 worker 路由时会直接报「路由未确定」而没有任何询问机会的问题：现在由对话询问兜底。

测试：新增 `test/smoke-route-choice.mjs`（默认/自定义/只缺一个/自定义不可用/无法识别/两个都指定/无交互服务/先别动手/关闭询问/默认值），`npm test` 全套通过。

## 1.0.1 — 2026-12-16

1.0.0 的宿主兼容性与边界修复。

- **修复 DSH 0.3.0-rc.2 下工具注册失败**：`history[].verification.commands[].exit_code` 的输出 schema 从 `type: ['integer', 'null']` 改为宿主支持子集内的 `oneOf: [{type:'integer'}, {type:'null'}]`。DSH 的 `assertSupportedJsonSchema` 明确拒绝 type 数组，1.0.0 会在注册 `relay` 工具时抛 JsonSchemaError。
- **新增宿主 schema 子集回归测试** `test/smoke-host-schema.mjs`：镜像 DSH `dsh-tools` 的受支持子集（单 type 字符串、oneOf、允许的关键字等），注册 `relay` / `relay_routes` 后逐个校验 parameters 与 output.schema。
- **结构化验证记录加上限**：最多 20 条命令、单条命令 500 字符、单条输出 4000 字符、全部输出合计 16000 字符、notes 800 字符；超出的命令/输出被省略或截断，并在 `notes` 里写明数量。审核载荷不再可能被大量命令撑到 MB 级。
- **路由按整对解析**：`normalizeConfig` 只在 provider 与 model 都缺时回落到默认路由；只配置一半不再与默认的另一半拼接成错误模型（如 `yg/deepseek-flash`），而是路由未确定、由 `assertRoute` 报错。`resolveRoute` 同样按整对选择来源。
- **报告正文剥离验证块**：返回历史的 `worker_report` 与最终 `answer` 不再重复包含 `<!-- relay-verification -->` 原始块（结构化记录仍在 `history[].verification` 与审核载荷里），下一轮提供给 worker 的上一轮报告同样不再带原始块。
- **界面展示验证记录**：`client.js` 的轮次卡片与子模型调用面板展开后显示「验证命令」、退出码、原始输出与 notes；`invalid` 时显示格式错误；旧记录没有该字段时不显示。
- **默认 reviewer 推理强度对齐**：`normalizeConfig({})` 的 reviewer `reasoningEffort` 默认值也设为 `high`，与随包 `cordis.patch.yml` 一致。
- README 补充：验证记录展示上限、读不到正文时的指纹降级（`:s` 签名）与大仓库哈希成本说明。

## 1.0.0 — 2026-12-16

1.0：默认开箱即用、证据链补齐、指纹升级、主体拆模块。

### 默认路由改为 DSH 账号自带模型（所有人通用，不依赖个人配置）

- 默认 worker：`deepseek-account/deepseek-flash`（显示名 DeepSeek-V4.1-Flash）。
- 默认 reviewer：`deepseek-account/deepseek-v4-pro`（显示名 DeepSeek-V4-Pro）。
- 两者都是 DSH 账号自带的模型，任何登录了 DSH 账号的环境都可用，不再默认指向某个第三方 provider 的示例路由。
- 优先级：显式参数 > 插件配置（`cordis.patch.yml`）> 上述默认值。`cordis.patch.yml` 里的示例路由同步改为这两个模型。
- 注意：默认 reviewer 与 worker 同属 DSH 账号、但模型不同（Flash 执行、Pro 审核）；环境里若有其它厂商模型，仍建议显式让 reviewer 跨厂商。

### 验证命令原始输出结构化回传

- worker 报告末尾必须附 `<!-- relay-verification -->` 包住的 JSON 验证记录：`commands[].command / exit_code / output`（可带 `notes`）。
- 插件解析并校验格式（`ok` / `missing` / `invalid`），**原样**送进审核载荷的 `verification_evidence` 字段；报告正文与验证块分离，不重复出现。
- 审核方协议新增两条：要求跑命令/测试而验证记录缺失或非法时判不通过；验收标准要求命令通过时必须核对结构化记录里的退出码与原始输出，不采信正文里「已通过」的口头声明。
- 返回的每轮 `history[].verification`、渲染文本与卡片投影都带上验证记录；旧历史缺该字段时投影为 `{status:'missing',commands:[]}`，不崩。
- 边界如实说明：插件**不重新执行**这些命令，`status=ok` 只代表格式完整，命令与输出的真实性仍由审核方交叉核对。

### 工作区指纹升级为内容哈希

- 每个文件签名从 `size:mtime` 改为 `size:mtimeSec:h:SHA-256`，同大小、同秒写入的改动不再漏检。
- 超过 4 MiB 的文件不读全文，退回 `size:mtime:s`，避免大仓库扫爆内存；该盲区已写入 README。

### index.js 拆分为 lib/ 模块

- `lib/config.js`（配置、默认路由、扫描路径）、`lib/fingerprint.js`（指纹与 diff）、`lib/text.js`（截断/解析/结论归一化）、`lib/prompts.js`（提示词）、`lib/evidence.js`（证据与验证记录）、`lib/human.js`（人工节点）、`lib/route.js`（路由解析与校验）、`lib/plugin.js`（apply 状态机）。
- 根 `index.js` 只做装配与对外导出，原有导出名（`apply`、`collectFileEvidence`、`reviewerPayload`、`normalizeIncludes`、`resolveScanPath`）全部保留。

### 测试

- 新增 `test/smoke-v1.mjs`：默认路由、同大小同秒内容改动识别、验证记录解析/非法格式/载荷透传、端到端与卡片投影、旧历史兼容。
- `test/smoke-route-edge.mjs` 按新默认路由语义更新；`test/smoke-evidence-gap.mjs` 显式指定路由，避免依赖默认值。

## 0.9.4 — 2026-12-14

- 升级拍板合并成一个问题、四个选项：继续重做 / 我都改好了照此接收 / 别跑了到此为止 / 换一个执行者再跑 / 主模型自己修改自己测试。换执行者的 provider/model 写在同一个问题的自由输入里，不再弹第二个问题。
- 新增「主模型自己修改自己测试」：以 `handoff-to-caller` 停止，不判为通过、不再派活，把执行者报告与未解决问题交回主模型。
- 选了换执行者却没写可用路由时，留在原执行者继续重做并说明未更换，不再直接终止任务；说明文字里的 `provider/model` 占位写法不会被误当成真实路由。
- 修正自由输入的换人识别：只有带「换/改用」这类动词时才切换执行者，`参考 backend/app 的实现` 这类路径文字不再被误判成换人指令。

## 0.9.3 — 2026-12-14

- 审核阶段因插件停用／重载出现 inactive context 时，返回明确的“插件重载导致审核未执行或未完成”和 `plugin-reloaded` 停止原因，保留执行者报告及当轮记录，不继续派活、不自动重试。普通网络错误不伪装为插件重载。

## 0.9.2 — 2026-12-14

- 工作流增加“加载全部历史”入口；历史尚未加载完整时标明“当前已加载”，不再把当前对话窗口的统计冒充整个会话。复用宿主 loadThrough 分页加载，不修改会话事件。
- 兼容声明加入 `^0.3.0-rc.1`，保留原有 0.2.x 范围；同步 engines 与 peerDependencies，不使用版本豁免。
- 对照 0.3.0-rc.1 的工具注册、子代理、LLM 和客户端槽位契约；现有 conversation.view 注册及 useChat 仍受支持，不因焦点协议变更重写界面。

## 0.9.1 — 2026-12-12

只清理代码，无行为改动。`evidenceTargets` 解构了一个从未使用的 `scanRoot` 参数（0.9.0 遗留），
删掉它，免得下一个人以为那里还有未完成的逻辑。发这一版是为了让 npm 产物、GitHub Release
资产与仓库 HEAD 三者完全一致。

## 0.9.0 — 2026-12-12

这一版只修一件根因：**审核方看不到它该看的东西，于是把「材料没给够」当成「产物不合格」，
让 worker 反复重做。** 六处证据管道缺陷一起收口，另外补上「人的指示只被显示、没被真的执行」。

### 修复

- **大文件中间整段被吞。** 单文件上限 6000 字符且用头 70% + 尾 25% 的 `clip`，
  50KB 的组件（如 `ModulePlan.vue`）审核方只看到开头 import 和结尾括号，核心实现
  正好落在被省略的中间。现在改用 `clipCode`：头 + **中段声明/导出/结构骨架（带原文件行号）**
  + 尾，单文件上限提到 9000；并且分两档抽骨架 —— 函数/类/导出这类强结构行优先占预算，
  普通 `const/return` 填充剩余，否则上万行的数据文件会把预算全用在 padding 上。
  证据里新增 `complete` / `truncated` / `elided_lines`，审核方能明确知道自己看到的是不是全文。

- **证据只等于「本轮指纹变更」，而且关掉指纹就一条不剩。** 原来
  `const fileEvidence = scanEnabled && cwd ? collectFileEvidence(...) : []`，
  于是 `verify_workspace: false` 或「任务本身不改文件、只核对既有实现」时，
  `changed_file_contents` 恒为空，审核方只能以「没提供源码」驳回。
  现在证据候选来自四处并按可信度排序：审核方点名要的材料 → 本轮变更 → 任务/验收标准/
  上下文里点名的文件（`reason: "referenced"`，按文件名在工作区内有限深度回查）→ 前几轮产物
  （`reason: "history"`）。指纹关闭时 `workspace_evidence.change_count` 给 `null` 而不是伪报 `0`，
  并在 note 里说明「没有变更清单，但正文照样可直接核对」。

- **证据不足被当成产物缺陷，直接变成 worker 重做。** 审核协议新增
  `evidence_gap` / `evidence_needed` 两个字段：审核方「看不到判定所需的材料」时必须显式声明，
  而不是混在 `issues` 里。插件收到后先按点名清单补读取证、**用同一份 worker 报告重审**，
  最多 2 次且不消耗执行轮次（`history[].evidence_round` 记录补审次数，卡片上显示「补证重审 N 次」）；
  只有真的多拿到内容才值得再问，否则立即停止，不空转。补完仍缺时，把「插件读不到这份材料」
  写成一条明确的 major 问题交给 worker，要求它下一轮把文件内容或命令原始输出贴进报告。

- **人工指示只进了 `human.notes`，没有被执行。** 升级节点上用户写「work 换成 yg/gpt-6.1-sol
  进行修改」，此前只是把这句话记进备注，下一轮还是原模型。现在：
  - 升级问卷新增「换成哪个执行者」一问（可写 `yg/gpt-6.1-sol` 或 `provider=yg model=gpt-6.1-sol`）；
  - `parseRouteSwitch` 从自由文本里解析目标路由，先 `assertRoute` 校验再真正切换，
    `worker_route` 与每轮 `history[].worker_route` 反映最终生效的执行者；
  - 路由不可用时如实说明「没换成」并留在原执行者，不静默假装；
  - 指示原文以 `<人工指示>` 段落注入下一轮 worker 提示词（此前根本到不了 worker 手里）。

- **`human.notes` 被无条件裁剪。** 原来每次继续都 `slice(-6)`，多轮之后早期的关键决策
  会被悄悄丢掉。现在裁到最近 8 条，且换人记录单独存在 `human.routeSwitches` 里，不会丢。

### 新增

- 输出新增 `human.routeSwitches`、`human.guidance`、`history[].evidence_round`，
  卡片对应显示「补证重审 N 次」。
- `verify_workspace` 的说明改为「关掉只是没有变更清单，正文仍会交给审核方」。

### 测试

- 新增 `test/smoke-evidence-gap.mjs`（4 个场景，全部走真实 `execute` + mock 子代理/审核方）：
  1. 审核方要一份「既没被任务点名、也没被改动」的文件 → 插件补读后重审，
     `workerCalls` 仍为 1，第二份载荷里该文件 `reason: "requested"`；
  2. `verify_workspace: false` 时任务点名文件的正文仍到审核方手里，`change_count === null`；
  3. 人写「换成 other/strong-model」→ 第二轮 `agentOptions` 真的变了、
     `worker_route` 变了、`<人工指示>` 出现在 worker 提示词里；
  4. 换成不存在的路由 → 留在原执行者、`routeSwitches` 不出现、备注里明确说「不可用」。
- `test/smoke-evidence.mjs` 补三组断言：`reason` / `complete` 字段、
  关掉指纹时证据仍可见、**大文件中段的骨架行必须出现在证据里**（防止退回「头尾截断」）。

## 0.8.1 — 2026-12-11

0.8.0 的 `workspace` 参数只修了一半：解析出的目录进了指纹比对，却没送到执行者手上，
绝对路径 `scope` 形成的绝对 delta key 也在读证据时被重复拼了一次 root。本版把这两处补齐。

### 修复

- **`workspace` 解析出的 cwd 没有传给执行子代理。** `execute` 里算出了 `cwd`
  （`workspace` 覆盖或会话目录），也用它做了指纹比对与证据读取，但 `runWorker`
  既没接收也没传递，`ctx.subagents.startActivation(...)` 里没有 `cwd`。官方实现
  在不传 `cwd` 时会退回 `workingDirectory.ensure(parent)`，也就是**沿用会话目录** ——
  于是任务要改的项目在别处时，worker 在会话目录里干活，指纹却在项目目录里比对，
  两边对不上，审核方看到的仍是「零改动」。0.8.0 的测试用 mock 直接往项目目录写文件，
  恰好绕过了这条链路，所以没被发现。
  现在 `cwd` 由 `execute` 每轮传给 `runWorker`，再传给
  `ctx.subagents.startActivation({ cwd, ... })`（官方 `SubagentStartRequest` 支持
  `cwd?: string`，绝对路径直接生效）。返修轮同样保持 `cwd`，不会退回会话目录。

- **`collectFileEvidence` 对绝对 delta path 重复拼接 root。** 原来是
  `const full = join(root, relativePath)`。`scope` 用绝对路径时，指纹 key 的前缀
  就是那个绝对项（`D:/proj/backend/x.py`），再 `join(root, key)` 会得到
  `D:/proj/D:/proj/backend/x.py` 这种不存在的路径，证据全部变成 `unreadable` ——
  审核方再次只看到文件名、看不到正文。现在复用 `resolveScanPath`：绝对路径原样读、
  相对路径才拼 `root`，两种 key 都能读到正文。

- **`normalizeIncludes` 丢根：`/` 与 `C:/` 被削掉。** 原实现对绝对路径只做
  `replace(/\/+$/, '')`，把 `"C:/"` 削成 `"C:"`（不再被认作绝对路径，随后被拼到
  cwd 下面变成 `D:/work/C:`），把 `"/"` 削成空串后**整个丢弃**（范围项直接消失，
  静默变成「不限范围」）。现在先拆出根标记再清尾巴：盘符根、POSIX 根、UNC 根都保留，
  残缺 UNC（`//`、`//host`）丢弃而不猜。相对路径行为不变。

### 测试

- 重写 `test/smoke-workspace.mjs`（11 个场景）：
  - worker mock 必须收到 `spec` 并断言 `spec.cwd`，然后**按 `spec.cwd` 下的相对路径**
    落盘 —— 插件没传 cwd 就当场失败，不再靠测试自己猜目录来凑。
  - 捕获 reviewer 的 `options.messages` JSON，断言 `changed_file_contents` 的
    `status` / `content` 与磁盘逐字节一致。
  - 覆盖相对 scope、绝对 scope、无 workspace 的绝对 scope（root 与 key 不同源）、
    两轮返修 cwd 保持、非法 workspace（相对路径 / 不存在 / 指向文件）一律不派发。
  - 新增根路径归一化断言：`/`、`C:/`、`D:\`、UNC 保留，残缺 UNC 丢弃，幂等，
    相对路径行为不变。
  - 审核方 mock 不再固定返回通过：先核对证据里有没有本轮改动文件的可读正文，
    缺证据就判不通过，避免 mock 替插件掩盖证据缺失。
  - 场景 11 是**旧实现自检**：设 `RELAY_OLD_INDEX` 指向 0.8.0 的 `index.js` 时，
    复跑并断言旧实现「没传 cwd」且「绝对 delta path 读不到」，确认新测试真的能抓住这两个 bug。
- 已验证：新测试在 0.8.0 上失败（`startActivation 必须收到 cwd`），
  在「只修 cwd」的变体上仍失败（`status 应为 ok ... 实际 unreadable`），
  在两个 bug 都修好后全通过。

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
- 问不到人（无 `userQuestions` 或在子代理里调用）时保持无人值守兼容；已发起询问但服务失败或用户跳过时不派发，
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
