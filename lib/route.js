// 路由：解析调用参数 / 插件配置 / 父会话继承，并在派活前校验可用性。
import { str } from './config.js'

/**
 * 解析一次模型路由：显式参数 > 插件配置 > 继承父会话。
 *
 * 路由按「provider + model 一整对」选择来源，不会把请求里的 provider 和
 * 配置/默认里的 model 拼在一起。只给了一半（provider 或 model 缺一个）时
 * 该对就是残缺的，交给 assertRoute 报「路由未确定」，避免出现看似正常、
 * 实际不存在的模型组合。
 * @param {{provider?: string, model?: string, reasoning_effort?: string}|undefined} requested 调用方传入的路由。
 * @param {{provider: string, model: string, reasoningEffort: string}} fallback 插件配置的兜底路由。
 * @param {object} parentAgent 父代理，用于继承。
 * @returns {{provider: string, model: string, reasoningEffort: string}} 路由。
 */
export function resolveRoute(requested, fallback, parentAgent) {
  // DSH 0.4.0 起优先使用 Agent 的实时模型选择（parent.model.current()）；
  // 0.3.x 及旧测试桩没有 model.current()，继续回退到会话最近一次请求配置。
  let inherited
  try {
    const current = parentAgent?.model?.current?.()
    if (current !== null && typeof current === 'object') inherited = current
  } catch {
    // 读取实时选择失败时继续走旧接口。
  }
  if (inherited === undefined) {
    try {
      inherited = parentAgent?.session?.requestHeader?.()?.config
    } catch {
      inherited = undefined
    }
  }
  const inheritedProvider = typeof inherited?.provider === 'string' ? inherited.provider : ''
  const inheritedModel = typeof inherited?.model === 'string' ? inherited.model : ''
  const inheritedEffort = typeof inherited?.reasoningEffort === 'string' ? inherited.reasoningEffort : ''
  const requestedProvider = str(requested?.provider).trim()
  const requestedModel = str(requested?.model).trim()
  const fallbackProvider = str(fallback?.provider).trim()
  const fallbackModel = str(fallback?.model).trim()
  let provider
  let model
  if (requestedProvider.length > 0 || requestedModel.length > 0) {
    // 调用方显式指定了路由：整对用它；缺的那半留空，不借别处的值来拼。
    provider = requestedProvider
    model = requestedModel
  } else if (fallbackProvider.length > 0 || fallbackModel.length > 0) {
    provider = fallbackProvider
    model = fallbackModel
  } else {
    provider = inheritedProvider
    model = inheritedModel
  }
  const reasoningEffort = str(requested?.reasoning_effort) || fallback?.reasoningEffort || inheritedEffort
  // 常见误填：把 "provider/model" 整体写进 model（例如 provider=yg、model=yg/gpt-6.1-sol），
  // 拼出来变成 "yg/yg/gpt-6.1-sol"，运行时只会报「没有这个模型」，很难看出是自己写重了。
  // 这里直接剥掉重复的 provider 前缀，并把这件事记下来，供上层提示。
  let modelPrefixFixed = ''
  if (provider && model.startsWith(`${provider}/`)) {
    const stripped = model.slice(provider.length + 1)
    if (stripped.length > 0) {
      modelPrefixFixed = model
      model = stripped
    }
  }
  return { provider, model, reasoningEffort, modelPrefixFixed }
}

/**
 * 生成一条「可用路由」提示，附在路由错误后面。
 *
 * 失败信息里只说「没有这个模型」使用者仍要自己回去翻 relay_routes；
 * 这里直接把当前环境的 provider 与（尽量）模型名列出来，并点明正确填法。
 * 任何一步失败都只是少一段提示，绝不让它影响上面的原始报错。
 * @param {object} ctx cordis 上下文。
 * @returns {Promise<string>} 提示文本，可能为空串。
 */
export async function routeHint(ctx) {
  try {
    if (typeof ctx.llm?.listProviders !== 'function') return ''
    const providers = await ctx.llm.listProviders()
    if (!Array.isArray(providers) || providers.length === 0) return ''
    const ids = providers
      .map((item) => (item !== null && typeof item === 'object' ? str(item.id) || str(item.provider) : ''))
      .filter((id) => id.length > 0)
    if (ids.length === 0) return ''
    const lines = ['当前可用的 provider：' + ids.join('、') + '。',
      '提示：provider 与 model 分开填——provider 只写厂商名（如 "deepseek-account"），model 只写模型名（如 "deepseek-flash"），不要在 model 里重复 provider 前缀。']
    // 只对最常见的两三个 provider 取模型名，避免一次调用打太多请求。
    const detail = []
    if (typeof ctx.llm?.listModels === 'function') {
      for (const id of ids.slice(0, 3)) {
        try {
          const models = await ctx.llm.listModels(id)
          if (Array.isArray(models) && models.length > 0) {
            const names = models
              .map((m) => (m !== null && typeof m === 'object' ? str(m.id) || str(m.model) : ''))
              .filter((n) => n.length > 0)
              .slice(0, 8)
            if (names.length > 0) detail.push(`  ${id}: ${names.join(', ')}`)
          }
        } catch {
          // 单个 provider 取不到模型就跳过，不影响其余提示。
        }
      }
    }
    if (detail.length > 0) lines.push('常见组合：', ...detail)
    lines.push('完整列表请调用 relay_routes。')
    return lines.join('\n')
  } catch {
    return ''
  }
}

/**
 * 在真正派活前用 llm 运行时校验路由，把「provider/model 不存在」变成一条清楚的报错，
 * 而不是让子代理起不来、报一个看不出原因的错。
 * @param {object} ctx cordis 上下文。
 * @param {{provider: string, model: string, reasoningEffort: string}} route 待校验路由。
 * @param {AbortSignal} signal 取消信号。
 * @param {string} role 角色名，用于报错。
 */
export async function assertRoute(ctx, route, signal, role) {
  if (!route.provider || !route.model) {
    throw new Error(
      `relay: ${role} 路由未确定（provider="${route.provider}" model="${route.model}"）。`
      + '请在参数里给出 provider+model，或在插件配置里设置，或先调用 relay_routes 查看可用路由。',
    )
  }
  const callConfig = {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {},
  }
  try {
    await ctx.llm.resolveCallConfig(callConfig, signal)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const hint = await routeHint(ctx)
    throw new Error(
      `relay: ${role} 路由 "${route.provider}/${route.model}" 不可用：${detail}。`
      + (hint.length > 0 ? `\n${hint}` : '调用 relay_routes 可查看当前可用的 provider/model。'),
    )
  }
}

/**
 * 绑定 ctx 的路由辅助方法。
 * @param {object} ctx cordis 上下文。
 * @returns {{assertRoute: (route: object, signal: AbortSignal, role: string) => Promise<void>}} 辅助方法。
 */
export function createRouteHelpers(ctx) {
  return {
    assertRoute: (route, signal, role) => assertRoute(ctx, route, signal, role),
  }
}

/**
 * 算出 worker 子代理的绝对委派深度上限。
 *
 * 注意 `maxDepth` 语义是「绝对深度上限」而不是「还能往下派几层」：
 * 根代理深度为 0，它的子代理深度为 1，`resolveChildDepth` 里
 * `childDepth = delegationDepthOf(parent) + 1`，然后断言 `childDepth > maxDepth` 就抛
 * SubagentDepthError。所以传 0 会让 worker 根本起不来。
 * 这里取「父深度 + 1」：worker 能起来，但它自己再派活时深度会超限而被拒——
 * 正好实现「执行者不再往下派」。
 * @param {object} parent 父代理。
 * @returns {number} 绝对深度上限。
 */
export function childDepthCap(parent) {
  const headerDepth = parent?.session?.header?.delegationDepth
  const runtimeDepth = parent?.options?.subagentDepth
  const fromHeader = typeof headerDepth === 'number' && Number.isSafeInteger(headerDepth) && headerDepth >= 0
    ? headerDepth
    : 0
  const fromRuntime = typeof runtimeDepth === 'number' && Number.isSafeInteger(runtimeDepth) && runtimeDepth >= 0
    ? runtimeDepth
    : 0
  return Math.max(fromHeader, fromRuntime) + 1
}

/**
 * 解析调用方当前的工作目录。
 * 优先用 workingDirectory 服务（它才是每个 Session 生效目录的唯一所有者），
 * 拿不到再退回 Session header，最后退回服务的默认目录。
 * @param {object} ctx cordis 上下文。
 * @param {object} parent 父代理。
 * @returns {string} 工作目录，可能为空串。
 */
export function resolveCwd(ctx, parent) {
  // 只走 ctx.get()：Cordis 的 ctx 是代理，读未 inject 的属性会抛
  // `cannot get property "workingDirectory" without inject`。
  let service
  try {
    if (typeof ctx?.get === 'function') service = ctx.get('workingDirectory')
  } catch {
    // 服务不可用：退回下面的兜底。
  }
  const session = parent?.session
  if (service !== undefined && session !== undefined && typeof service.get === 'function') {
    try {
      const resolved = service.get(session)
      if (typeof resolved === 'string' && resolved.length > 0) return resolved
    } catch {
      // 服务可用但拿不到这个 Session 的目录：继续走下面的兜底。
    }
  }
  if (typeof session?.header?.cwd === 'string' && session.header.cwd.length > 0) return session.header.cwd
  if (typeof service?.defaultDirectory === 'string') return service.defaultDirectory
  return ''
}
