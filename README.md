# dsh-relay

把「派活 → 独立审核 → 不合格打回重做」放进一次 DSH 工具调用。执行者是完整子代理，审核方是另一个厂商的模型；审核不通过时带着具体问题打回重做，直到通过或轮次用尽。

适用 DeepSeek Harness `>=0.2.2-0 <0.3.0`。零运行时依赖，浏览器端只依赖 React。

## 功能

- **跨模型独立审核**：worker 与 reviewer 用不同厂商模型，避免同源自我确认；审核方无工具、不能改文件。
- **审核返修环**：一次调用内部闭环，中间轮次不刷屏主会话，最多 N 轮。
- **工作区指纹**：派活前后做 `(size, mtime)` 比对，执行者声称完成但文件没动会被作为证据交给审核方。
- **人在环上**：派发前弹确认清单，连续驳回达到阈值（默认 3 轮）时请你拍板；无 UI 或子代理里调用时静默跳过。
- **结果视图**：对话里提供工具卡片和「工作流」标签页，可查看每轮结论、驳回意见与改动文件。

## 安装

在 DSH profile 目录执行：

```bash
pnpm add "git+https://github.com/liqihaoshuai/dsh-relay.git"
```

再在 profile 的 `package.json` 里把 `dsh-relay` 加进 `dsh.profile.bundles`，并用 `plugin_manager` 启用该 bundle。改 bundle 配置不用重启 DSH，改插件源码需要重启。

## 使用

1. 先调用 `relay_routes` 查看当前环境可用的 provider / model。
2. 在 `cordis.patch.yml` 的 `config` 里把 worker 和 reviewer 配成两个不同厂商的路由，默认值只是示例，新环境基本都要改。
3. 调用 `relay`，必填 `task`，建议写清 `acceptance`（逐条可检查的条件）。可选 `context`、`worker`、`reviewer`、`max_rounds`、`scope`、`verify_workspace`。

返回里重点看 `passed`、`summary`、`history` 和 `stopped_reason`，其中 `max-rounds`、`no-progress` 不代表完成。

派发前的确认清单和连续驳回后的升级拍板默认开启。不需要时在 `cordis.patch.yml` 的 `humanReview` 里把 `confirmBeforeStart` 设为 `false`、`escalateAfter` 设为 `0`。

## 注意事项

- worker 和 reviewer 必须用不同厂商模型，路由相同时结果会挂 `warning`。
- 工作目录被多个会话共用时务必传 `scope`（如 `["src/api"]`），否则别的会话写的文件会被算到执行者头上。
- 审核方只看执行者报告和文件清单，看不到文件内容；严格审核要在 `acceptance` 里要求贴出关键输出。
- 指纹基于 `(size, mtime)`：超大仓库会截断（结果里 `truncated: true`），同一秒写入且大小相同的改动检测不到。
- `acceptance` 必须自洽，标准自相矛盾时审核方会驳回，而不是替你猜哪个才对。
- 子代理权限在启动时固定，不能从内部提权。
- 纯问答、闲聊、单文件小改动别用，派活开销大于收益。人机节点需要宿主提供 `userQuestions`，缺失时自动跳过。
