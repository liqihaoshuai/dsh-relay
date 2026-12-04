# dsh-relay

把「派活 → 独立审核 → 不合格打回重做」这三步做进一个 DSH 工具调用里。

现有插件要么只有委派（`@kiritoko1029/dsh-multi-agent`），要么只有审核（`@nanmicoder/dsh-agent-teams`，但只在 DSH 内部模型之间）。这个插件补的是中间那一环：**执行者和审核者是两个不同厂商的模型，审核不通过会带着具体驳回意见打回重做，最多 N 轮。**

- DSH 版本要求：`>=0.2.2-0 <0.3.0`（`engines.dsh`）
- 零运行时依赖，只 import `node:fs/promises` 与 `node:path`
- 客户端部分只 `require('react')`，不依赖任何 Harness Client 包

## 目录结构

```
dsh-relay/
├── index.js            Host 半边：relay / relay_routes 两个工具、审核环主循环、工作区指纹
├── client.js           浏览器半边：工具行卡片 + 顶部「工作流」标签页
├── cordis.patch.yml    bundle 层配置（默认 worker / reviewer 路由）
├── package.json        含 dsh.bundle.patch 与 dsh.client
└── test/               五个冒烟测试，不依赖 DSH 运行时
    ├── smoke-basic.mjs     注册、配置解析、指纹、结论归一化
    ├── smoke-rounds.mjs    多轮返修、终止条件
    ├── smoke-scope.mjs     scope 限定指纹范围（含对照组）
    ├── smoke-human.mjs     确认清单 / 升级拍板 / 静默降级
    └── smoke-client.mjs    卡片与工作流页的渲染（桩掉 react 与 __ModuleLoader__）
```

跑测试（不需要装 DSH）：

```bash
node test/smoke-basic.mjs
node test/smoke-rounds.mjs
node test/smoke-scope.mjs
node test/smoke-human.mjs
node test/smoke-client.mjs
# 或一次跑完
npm test
```

五个脚本成功时退出码为 0，最后一行分别打印 `SMOKE OK` / `SCENARIO3 OK` / `SCENARIO4 OK` / `SCENARIO-D OK` / `CARD SMOKE OK`。

## 它做什么

一次 `relay` 调用内部跑完：

```
① 确认清单（问人：开始 / 先别动手；人机节点；验收标准要不要改）
   ↓ 你点了「开始执行」
worker 子代理（完整代理：能读写文件、跑命令）
   ↓ 交付物
工作区指纹比对（派活前 vs 派活后）
   ↓ 证据
reviewer 模型调用（无工具，只判定不施工）
   ↓ {"passed": false, "issues": [...]}
不通过 → 带驳回意见续接 worker 重做 → 轮次 +1
   ↓ 连续驳回达到阈值（默认 3）
② 升级拍板（问人：继续 / 照此接收 / 到此为止 / 换执行者）
   ↓ 通过 / 轮次用尽 / 连续两轮零改动 / 你喊停
最终结论 + 每轮审核记录 + 交付报告
```

主会话只看到最后那份结果，中间每一轮的子代理输出不会灌进上下文。

两个问人的节点都需要宿主有 `userQuestions`（有 UI 就有）；没有、或在子代理里调用，都会静默跳过、照旧跑完。

## 四个关键设计

**1. `delivery: 'caller'`：审核环在工具内部闭环**

子代理默认会在结束时往父会话注入一条完成通知。`delivery: 'caller'` 让结果只在这里被 `await`，不产生通知 —— 否则三轮返修会在主上下文里留下三条互不相干的子代理报告，反而更乱。

**2. 审核方不是子代理，是一次无工具的模型调用**

`reviewer` 通过 `ctx.llm.stream()` 直接发起，没有 tools、没有文件系统、没有 shell。好处有两个：审核者物理上不可能"顺手改坏东西"；也不占用 `maxActiveSubagents`（默认 8）的名额。

**3. 工作区指纹：堵掉"嘴上说做完了"**

派活前对 cwd 做一次 `(size, mtime)` 快照，派活后再做一次。worker 声称改好了但工作区零变化，这个事实会作为 `workspace_evidence.no_change = true` 交给审核方，按规则必须判 blocker。连续两轮都零改动则直接终止，不空转烧 token。

指纹只扫 `size` 和秒级 `mtime`，不做内容哈希 —— 大仓库做哈希太慢，而"文件到底动没动"这个粒度足够用。

**但全量指纹有个真坑：工作目录是共享的。**

如果一个目录同时有别的会话在写（多个会话共用的活目录就是），派遣期间别人写的文件也会出现在指纹差异里，审核方会当成 worker 越界，判定"任务要求只做一件事，但工作区多了 15 个文件"—— 明明是别人的事。

实测代价：同一件小事（写一个 14 字节文件）全量比对时被驳回两轮仍未通过，加上 `scope` 后 1 轮 100 分通过。

所以有 `scope` 参数，把指纹比对限定到本任务的子路径：

```jsonc
relay({
  task: "在 relay-probe 下创建 status.txt …",
  acceptance: "…",
  scope: ["relay-probe"],          // 只比对 <cwd>/relay-probe 子树
})
```

限定后：范围外的改动不进证据；范围内的新增/修改/删除照常检测；范围目录**事先不存在**（worker 要新建整个目录）也能检测到。不传 `scope` 时才退回全量比对，那时审核方的提示语里也会标明"该目录可能被其他会话写入，无关改动不要计入"。

## 人在环上（第二个人工节点）

上面那条流程在两端各有一个「该问人了」的位置，默认都开着：

```
① 派发前确认清单 ── 问你：开始 / 先别动手；人机节点（要不要打断）；验收标准（要不要改）
      ↓ 你点了「开始执行」
   worker → reviewer → …
      ↓ 被连续驳回 N 次（默认 3）
② 升级拍板 ─────── 问你：继续（推荐）/ 我都改好了，照此接收 / 别跑了，到此为止 / 换一个执行者
```

**为什么加这两个点**：审核环自己转的时候，方向错了它会一路按轮次硬跑，三轮全废；而人只需要看一眼就能止损。反过来，每个小任务都被叫人来看，又变成了负担 —— 所以第二个人工节点的阈值可调，`escalateAfter: 0` 直接关掉。

三件事必须说清楚：

- **它不阻塞在你身上，除了这两个点。** 除此之外，所有轮次自动跑完。
- **没有 `userQuestions` 服务时静默退回老行为**：确认清单跳过、升级节点跳过，派活照常。装在无 UI 的环境、或在子代理里调用 `relay`（子代理问不到活人），都不会因为问不到人而失败 —— 这一条有专门的冒烟测试（场景 D）。
- **问不到人不等于失败**：抛错、超时、用户跳过，都按「继续重做」处理，不会把已经跑出来的东西扔掉。

这是从 [MonarchAgents](https://github.com/hx2167564036-hash/MonarchAgents) 的「确认清单 + 连续打回 3 次自动升级呈报」搬过来的交互形态；不同之处在实现——它的 Cabinet 与 Minister 可以是同一个模型（真实归档里就是同一个），`relay` 的 reviewer 永远不能动手，且两者路由相同会挂 warning。

配 `cordis.patch.yml`：

```yaml
        humanReview:
          confirmBeforeStart: true   # false = 以前的行为，派了就送
          escalateAfter: 3           # 0 = 关掉；上限 6
```

## 安装

### 从仓库安装（推荐）

在 profile 目录（例如 `~/.dsh/profiles/desktop`）里：

```bash
# 把 bundle 装进 profile
pnpm add "git+https://github.com/liqihaoshuai/dsh-relay.git"
```

然后把包名加进 `package.json` 的 `dsh.profile.bundles`：

```jsonc
{
  "dsh": {
    "profile": {
      "bundles": [
        // ...
        "dsh-relay"
      ]
    }
  }
}
```

改完 `bundles` 后**不需要重启 DSH**：bundle 支持热启停，用 `plugin_manager` 把它关掉再打开即可。只有改动 `index.js` 本身需要重启进程。

### 本地 link（开发态）

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{
  "dependencies": {
    "dsh-relay": "link:D:/path/to/dsh-relay"
  }
}
```

然后在 profile 目录跑 `pnpm install`。

### 装完先做一件事

`relay_routes` 是只读的探测工具，先调它看看你这个 DSH 里到底有哪些 provider / model 可用：

```
relay_routes()  →  { providers: [{ provider: "<厂商 A>", models: [...] }, { provider: "<厂商 B>", models: [...] }] }
```

`cordis.patch.yml` 里的默认路由只是示例，**装到你的环境里几乎一定得改**。改完热启停 bundle 生效。

## 配置

`cordis.patch.yml` 里的 `config` 段（下面的 provider 名是示例，换成你环境里 `relay_routes` 列出来的）：

```yaml
- insert:
    - id: relay
      name: dsh-relay
      config:
        toolName: relay              # 工具名，改成别的可以挂多套
        subagentProvider: spawn      # 子代理后端，与内置 subagent 工具共用
        maxRounds: 3                 # 最多几轮（含首轮），1-6
        worker:
          provider: <执行者厂商>
          model: <执行者模型>
        reviewer:
          provider: <审核者厂商>       # 必须与 worker 不同厂商
          model: <审核者模型>
          reasoningEffort: high      # 可省略
        workspaceScan:
          enabled: true
          maxFiles: 4000
          maxDepth: 8
          include: []                # 全局限定指纹范围，可被工具的 scope 参数覆盖
        humanReview:
          confirmBeforeStart: true   # 派发前先出确认清单；false = 派了就送
          escalateAfter: 3           # 连续驳回几轮后请你拍板，0 = 关，上限 6
```

**worker 和 reviewer 必须用不同厂商的模型。** 同源审核会自我确认 —— 这不是理论问题，同一个模型审自己刚写的东西，通过率明显偏高。插件在两者路由相同时会在结果里挂一条 `warning`。

`reviewer.temperature` 默认不传（推理模型通常只接受默认温度）。换到普通对话模型后可以显式给 `0.1`。

## 工具参数

| 参数 | 说明 |
| --- | --- |
| `task` | 必填。要做的事，worker 拿到的就是这段话 |
| `acceptance` | 验收标准，逐条列可检查的条件。不写就只能凭任务本身判断，容易放水 |
| `context` | 补充上下文：相关文件、既有约定、已知坑、不能动的范围 |
| `worker` | 覆盖执行者路由 `{provider, model, reasoning_effort}` |
| `reviewer` | 覆盖审核方路由 |
| `max_rounds` | 覆盖轮次上限 |
| `verify_workspace` | 关掉工作区指纹比对（纯咨询类任务用） |
| `scope` | 限定指纹比对的子路径数组，如 `["src/api"]`。工作目录被多个会话共用时**必须**指定，否则别的会话写的文件会被算到 worker 头上 |

辅助工具 `relay_routes` 列出当前可用的 provider / model，只读。

## 返回

```jsonc
{
  "passed": false,
  "rounds": 3,
  "worker_route": "<provider>/<model>",
  "reviewer_route": "<另一个厂商>/<model>",
  "summary": "最后一轮的审核结论",
  "answer": "最后一轮执行者的交付报告",
  "history": [
    { "round": 1, "passed": false, "score": 45, "issues": [...], "changed_files": [...] }
  ],
  "stopped_reason": "human-accepted",
  // approved / human-accepted / human-stopped / declined / max-rounds / no-progress / aborted
  "human": {
    "available": true,
    "confirmed": true,               // 确认清单过没过
    "mode": "threshold",             // always / threshold / off
    "decisions": 1,                  // 你在这里被问了几次
    "roadmap": ["确认清单：已过目", "轮次派发与独立审核", "连续驳回 3 轮后请你拍板"],
    "notes": ["第 3 轮驳回后你选择了继续"],
    "acceptanceFinal": "…"           // 如果确认清单上改了验收标准，这里是最终生效的那份
  }
}
```

`stopped_reason` 很重要：

- `max-rounds` 说明没通过但轮次用完了，`no-progress` 说明执行者卡住了 —— 两者都不该当成"差不多完成了"
- `human-accepted` 是你本人按下的「照此接收」，**没有经过审核方通过**，卡片上会分开标注
- `declined` 是你在确认清单上选了「先别动手」，一个子代理都没起

`human.decisions > 0` 表示这次至少有一次是人拍的板，与审核方自己判定的结果不是一个性质。

## 对话里的卡片

工具调用在对话里不是一坨折叠文本，而是一张流程卡片：

```
▸ relay · 2 轮未通过                      <worker 路由> → <reviewer 路由> ⊘轮次用尽
  展开后：
    派给执行者的任务   在 relay-e2e 下创建 card-demo.txt
    验收标准           1. 文件存在  2. 内容为三行 …
    轮次时间线
      ● 第 1 轮  驳回  82 分        无文件改动
          [阻断] 第 4 条与第 5 条验收标准互相矛盾
                  → 统一类型要求后再判
      ● 第 2 轮  通过  100 分       改动 3 个文件
          a.js  ·  b.js  ·  c.js
    最终结论：全部验收标准满足。
    执行者交付报告     …
```

实现方式是两层：

- **数据**：`index.js` 的 `output.presentationMeta` 把结果裁剪成卡片要的形状（`passed/rounds/worker/reviewer/stopped/rounds_detail[]`），DSH 会把它持久化进 `tool/result` 事件的 `meta` 字段。主模型看到的仍然是正常文本，卡片读到的是 `meta` —— 两者互不干扰。
- **渲染**：`client.js` 是浏览器端 bundle，注册到 `tool.call.toolview` 这个 keyed slot，`key` 必须精确等于工具名 `relay`。它只 `require('react')`，着色全部走 `--dsw-alias-*` 主题 token，跟随明暗主题。

改完 `client.js` 后，热启停 bundle 即可生效（`plugin_manager set_bundle` 关再开）。DSH 用文件 `mtime/size` 计算客户端产物版本，所以文件一改就会被重新加载，不用重启进程。

卡片是**结果卡片**：它显示整条流程，不是实时进度条。要看实时的子代理动态，用左侧团队面板（worker 就是普通子代理，本来就在那儿）。

## 对话顶部的「工作流」标签页

除了工具行里的卡片，插件还会在对话顶部那条 `对话 / 轨迹 / 上下文` 的标签栏里插一格 **工作流**（`order: 20`，正好夹在 `轨迹`(10) 与 `上下文`(30) 之间）：

```
对话    轨迹    [工作流]    上下文    ⋯
────────────────────────────────────────
工作流                              共 3 次派活 · 2 次通过
● #1  2 轮通过   在 relay-e2e 下创建…   <worker 路由> → <reviewer 路由>   16:30:12
│      └ 展开：执行 / 审核 徽标、任务全文、逐轮驳回意见
● #2  3 轮未通过  重构错误处理…           <另一组 worker → reviewer>                 16:41:05
○ #3  派活并审核中  …                                                              16:52:20
```

它跟工具行卡片读同一份数据（`tool/result` 的 `meta`），但视角不同：**工具行卡片是「这一次调用」的详情，工作流页是「这个会话里所有派活」的时间线**，用来一眼看出哪次通过了、哪次还在跑、用的什么模型组合。

实现上同样零平台依赖：

- 注册 `conversation.view`（list slot，`id: 'relay'`、`order: 20`、`label: () => '工作流'`）。`label` 用 thunk，切换语言时会被重读。
- 数据从 Chat snapshot 取：`props.useChat(s => s.order)` + `props.useChat(s => s.nodes)`，遍历 `order`，筛 `node.kind === 'tool-call' && node.data.root.name === 'relay'`，按 `anchorSeq` 升序。**这样连历史会话里的 relay 调用也能显示**，因为它们本来就在会话日志里。
- 同样的约束：只 `require('react')`、不用 JSX、颜色走 `--dsw-alias-*`、`useChat` 无条件调用（hooks 规则，没注入时用空选择器占位）。

空态会提示「本会话还没有 relay 调用」。运行中的调用显示空心节点与「执行者还在跑，审核结果尚未产生」。

## 什么时候别用

- 纯问答、闲聊、只要建议 —— 直接回答
- 单文件小改动、你自己两秒能改完的 —— 派活的开销比改动本身大
- 需要连续多轮交互才能确定需求的 —— 先把需求问清楚再派

## 限制

- 审核方看不到文件内容，只能看 worker 的报告 + 改动文件清单。要更严格的审核，在 `acceptance` 里要求 worker 贴出关键输出。
- 指纹比对在超大仓库会截断（`maxFiles`），截断时结果里 `truncated: true`，审核方会被告知证据不完整。
- 指纹是 `(size, mtime)`，不是内容哈希。同一秒内写入、大小又恰好相同的改动检测不到。
- 子代理的权限在启动时固定，不能从内部扩大 —— 需要提权的话得在主会话里先调整。
- 卡片是结果卡片，不是实时进度。`relay` 的 `execute` 是一次性的，中途不往外推送事件；要实时进度得往会话日志里写自定义事件，那会污染持久化格式，没做。

## 已知行为：共享工作目录会误判（已修）

实测中真踩了一次：在多会话共用的活目录里派活，写一个 14 字节文件的小任务被驳回两轮仍未通过。理由是"任务要求只做这一件事，但工作区指纹显示另有 15 个文件增删"。

**那些文件是别的会话写的。** worker 在报告里查到了对方会话的 `session_event_read` 记录、时间戳对得上，但审核方按规则只能看它拿到的证据，它没错——错的是证据本身混进了无关内容。

修法是 `scope` 参数。限定后同一个任务 1 轮 100 分通过。默认仍是全量比对（对独立工作目录是对的），但提示语里会告诉审核方"该目录可能被其他会话写入"。

**用法**：工作目录不是这个任务独占的，就传 `scope`。

## 已知行为：它会驳回你的验收标准

实测中出现过一次，值得写下来。

给 worker 派了一个 FizzBuzz 任务，验收标准第 4 条我手写的期望输出里，把第 2、8、14 项误写成了字符串 `"2"`、`"8"`、`"14"`，而同一条标准的第 5 条又要求"非 Fizz/Buzz 位置必须是 Number"。审核方没有放水通过，而是判 `passed: false`，并在 issue 里明确指出**矛盾出在验收标准本身，不在代码**。

这是设计意图，不是 bug：审核方只依据你给的 `acceptance` 判定，标准自相矛盾时它必须报冲突，而不是替你猜哪个才对。**它驳回你，往往是在告诉你标准写错了。** 修正标准后重跑，同一份代码一轮就通过了（100 分）。

推论：`acceptance` 里的示例值要写准。写 `[1,2,"Fizz",...]` 就别在别处写"全部是数字"。
