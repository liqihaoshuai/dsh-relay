// dsh-relay —— 审核返修环（派活 → 独立审核 → 不合格打回重做）插件入口。
//
// 本文件只做装配：把 lib/ 下的配置、文本工具、证据、提示词、人在环上、路由与
// 状态机模块接起来，并对外导出插件入口与测试用到的内部函数。
//
// 设计约束（重要）：
//   本包以 `link:` 方式挂在 profile 的 node_modules 下，而 profile 的
//   node_modules 里只有 @deepseek-ai/cosmokit 与 @deepseek-ai/schemastery，
//   没有 dsh-tools / dsh-subagent 等包，所以这里 **不能** import 任何
//   @deepseek-ai/* 模块（会解析失败）。运行时能力一律通过 cordis 的 ctx
//   服务取得：ctx.tools / ctx.subagents / ctx.llm / ctx.systemPrompt。
//   因此整个插件只依赖 Node 内置模块与包内相对模块。
//
// 模块划分：
//   lib/config.js       配置归一化、默认路由（DSH 账号自带模型）、扫描范围路径工具
//   lib/fingerprint.js  工作区指纹：size + mtime + 内容 SHA-256，diffSnapshots
//   lib/text.js         截断、结构化输出解析、审核结论归一化、路径候选
//   lib/prompts.js      审核方协议、执行者交付格式（含结构化验证记录）、返修消息
//   lib/evidence.js     证据候选、文件正文读取、审核载荷、验证记录解析
//   lib/human.js        派发前确认清单、连续驳回后的升级拍板
//   lib/route.js        路由解析、校验、提示，工作目录与委派深度
//   lib/plugin.js       apply：注册工具并运行派活 → 审核 → 返修状态机

export { name, inject, apply } from './lib/plugin.js'
export { Config } from './lib/schema.js'

// 仅用于测试：导出证据读取、载荷组装、指纹与路径归一化，便于在不启动模型的条件下验证
// 审核方实际收到什么、以及扫描范围解析成什么路径。
export {
  collectFileEvidence,
  reviewerPayload,
  extractVerificationEvidence,
  stripVerificationBlock,
} from './lib/evidence.js'
export { normalizeConfig, normalizeIncludes, resolveScanPath, DEFAULT_WORKER_ROUTE, DEFAULT_REVIEWER_ROUTE } from './lib/config.js'
export { snapshotWorkspace, diffSnapshots } from './lib/fingerprint.js'
