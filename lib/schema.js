// DSH 插件设置页的 Config schema。
//
// 字段标成 .volatile() 后，DSH 设置页可以在不重启插件的情况下修改并持久化；
// 业务代码每次 execute 时用 normalizeConfig(rawConfig) 重新读取当前值。
import Schema from '@deepseek-ai/schemastery'

const live = (schema) => schema.volatile()

export const Config = Schema.object({
  toolName: Schema.string().default('relay').description('工具名称（修改后需重载插件生效）'),
  subagentProvider: Schema.string().default('spawn').description('运行 worker 的子代理后端'),

  maxRounds: live(
    Schema.number()
      .min(1)
      .max(6)
      .step(1)
      .default(3)
      .description('单个任务最大执行/返修轮次（1–6）'),
  ),

  worker: Schema.object({
    provider: live(Schema.string().default('deepseek-account').description('默认执行者的 provider')),
    model: live(Schema.string().default('deepseek-flash').description('默认执行者的 model')),
    reasoningEffort: live(Schema.string().default('').description('执行者的推理强度，留空使用模型默认')),
  }).description('默认执行者（worker）'),

  reviewer: Schema.object({
    provider: live(Schema.string().default('deepseek-account').description('默认审核者的 provider')),
    model: live(Schema.string().default('deepseek-v4-pro').description('默认审核者的 model')),
    reasoningEffort: live(Schema.string().default('high').description('审核者的推理强度，留空使用模型默认')),
  }).description('默认审核者（reviewer）'),

  parallel: Schema.object({
    enabled: live(
      Schema.boolean()
        .default(false)
        .description('允许主模型提交经过校验的独立分片并行执行'),
    ),
    maxWorkers: live(
      Schema.number()
        .min(1)
        .max(4)
        .step(1)
        .default(2)
        .description('最多同时运行的 worker 数（1–4）'),
    ),
  }).description('并行分片'),

  humanReview: Schema.object({
    confirmBeforeStart: live(
      Schema.boolean().default(true).description('派发前显示确认清单'),
    ),
    confirmRoute: live(
      Schema.boolean().default(true).description('调用方未指定 worker/reviewer 时询问模型路由'),
    ),
    confirmRelay: live(
      Schema.boolean().default(true).description('派发前先询问是否使用 relay'),
    ),
    escalateAfter: live(
      Schema.number()
        .min(0)
        .max(6)
        .step(1)
        .default(3)
        .description('连续驳回多少轮后请人拍板；0 表示关闭'),
    ),
  }).description('人工确认'),

  workspaceScan: Schema.object({
    enabled: live(Schema.boolean().default(true).description('启用工作区指纹比对')),
    maxFiles: live(
      Schema.number().min(200).max(20000).step(1).default(4000).description('单次扫描最多文件数'),
    ),
    maxDepth: live(
      Schema.number().min(1).max(24).step(1).default(8).description('文件夹扫描深度'),
    ),
  }).description('工作区扫描'),
})
