// dsh-relay —— 审核返修环（派活 → 独立审核 → 不合格打回重做）插件入口。
//
// 设计约束（重要）：
//   本包以 `link:` 方式挂在 profile 的 node_modules 下，而 profile 的
//   node_modules 里只有 @deepseek-ai/cosmokit 与 @deepseek-ai/schemastery，
//   没有 dsh-tools / dsh-subagent 等包，所以这里 **不能** import 任何
//   @deepseek-ai/* 模块（会解析失败）。运行时能力一律通过 cordis 的 ctx
//   服务取得：ctx.tools / ctx.subagents / ctx.llm / ctx.systemPrompt。
//   因此本文件只依赖 Node 内置模块。
//
// 三个相对现成插件的差异点：
//   1. delivery: 'caller' —— 子代理结果由工具内部 await，不往父会话注入
//      完成通知，审核环在工具内闭环，主模型上下文只看到最终结论。
//   2. 审核方用 ctx.llm 直接发起一次无工具的模型调用：没有文件系统、没有
//      写权限、没有 shell，天然不可能"顺手改坏东西"，也不消耗子代理名额。
//   3. 工作区指纹 —— 派活前后对 cwd 做 (size, mtime) 快照比对。worker 声称
//      改好了但工作区没有任何变化时，把这件事作为证据交给审核方，堵掉
//      "嘴上说做完了"。连续两轮指纹相同则提前终止，不空转。

import { readdir, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

export const name = 'relay'
export const inject = ['tools', 'subagents', 'llm', 'systemPrompt']

/** 扫描工作区指纹时默认跳过的目录名。 */
const DEFAULT_IGNORE = [
  'node_modules', '.git', '.svn', '.hg', '.bzr',
  'dist', 'build', 'out', 'output', '.next', '.nuxt', '.svelte-kit',
  '__pycache__', '.venv', 'venv', 'env', 'target', 'bin', 'obj',
  '.cache', '.turbo', '.parcel-cache', 'coverage', '.nyc_output',
  '.idea', '.vscode', '.gradle', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.DS_Store', 'Thumbs.db',
]

/** 审核方必须遵守的输出协议（写进 system prompt）。 */
const REVIEWER_SYSTEM = [
  '你是一名严格的技术成果审核员（reviewer）。你拿不到执行者的推理过程，只能看交付物、验收标准与客观证据。',
  '',
  '审核原则：',
  '1. 只依据给出的材料与证据判断，不脑补你没看到的东西；材料不足以下结论时，判为不通过并说明缺什么。',
  '2. 逐条对照「验收标准」。标准里每一条都必须能在交付物里找到对应证据。',
  '3. 客观证据优先于执行者的自述。执行者声称改了文件但工作区指纹显示无变化，这是严重问题，必须列为 blocker。',
  '4. 工作区指纹是整个工作目录的比对结果，而该目录可能同时被其他会话写入。**不要把与任务无关的文件改动直接算作执行者的违规**；只有在改动确实落在任务目标范围内、或执行者的自述与证据直接矛盾时，才据此判定。',
  '5. 空话、占位符、TODO、只改了注释、只写了计划没落地、把任务重述一遍当成完成 —— 一律不通过。',
  '6. 不要替执行者补全缺失的实现。你只判定，不施工。',
  '',
  '只输出一个 JSON 对象，不要任何解释性前后缀，不要 markdown 代码围栏。格式：',
  '{"passed": boolean, "score": 0-100 的整数, "summary": "一句话结论", "issues": [{"severity": "blocker" | "major" | "minor", "problem": "具体问题", "fix_hint": "该怎么改"}]}',
  '',
  '判定规则：issues 里只要存在 blocker 或 major，passed 必须为 false；全部通过时 issues 为空数组。',
].join('\n')

/**
 * 把用户/模型传入的配置与默认值合并，并对非法值做兜底。
 * @param {unknown} raw 插件层配置（cordis.patch.yml 的 config 段）。
 * @returns 规范化后的配置对象。
 */
function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const scan = source.workspaceScan !== null && typeof source.workspaceScan === 'object' ? source.workspaceScan : {}
  const worker = source.worker !== null && typeof source.worker === 'object' ? source.worker : {}
  const reviewer = source.reviewer !== null && typeof source.reviewer === 'object' ? source.reviewer : {}
  const ignore = Array.isArray(scan.ignore) && scan.ignore.length > 0
    ? scan.ignore.filter((item) => typeof item === 'string' && item.length > 0)
    : DEFAULT_IGNORE
  return {
    toolName: typeof source.toolName === 'string' && source.toolName.length > 0 ? source.toolName : 'relay',
    subagentProvider: typeof source.subagentProvider === 'string' && source.subagentProvider.length > 0
      ? source.subagentProvider
      : 'spawn',
    maxRounds: clampInt(source.maxRounds, 3, 1, 6),
    worker: {
      provider: str(worker.provider),
      model: str(worker.model),
      reasoningEffort: str(worker.reasoningEffort),
    },
    reviewer: {
      provider: str(reviewer.provider),
      model: str(reviewer.model),
      reasoningEffort: str(reviewer.reasoningEffort),
      // 默认不传 temperature：gpt-5 这类推理模型会直接拒掉非默认温度。
      // 需要确定性时在配置里显式给一个数值。
      temperature: typeof reviewer.temperature === 'number' && Number.isFinite(reviewer.temperature)
        ? reviewer.temperature
        : undefined,
    },
    workspaceScan: {
      enabled: scan.enabled !== false,
      maxFiles: clampInt(scan.maxFiles, 4000, 200, 20000),
      maxDepth: clampInt(scan.maxDepth, 8, 1, 24),
      ignore,
      // 只比对这些子路径（相对工作目录）；空数组 = 整个工作目录。
      include: normalizeIncludes(scan.include),
    },
  }
}

/**
 * 归一化「限定扫描范围」配置：去空、去重、统一正斜杠、去掉首尾斜杠。
 * @param {unknown} value 配置值。
 * @returns {string[]} 归一化后的子路径列表。
 */
function normalizeIncludes(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const cleaned = item.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (cleaned.length === 0 || cleaned === '.') continue
    if (!list.includes(cleaned)) list.push(cleaned)
  }
  return list
}

/** 取非空字符串，否则空串。 */
function str(value) {
  return typeof value === 'string' ? value : ''
}

/** 取整并夹在 [min, max]。 */
function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * 对工作区做 (相对路径 → 大小:秒级 mtime) 快照，用于比对派活前后是否有真实改动。
 * 目录深度与文件数都设上限，避免在大型仓库里扫爆。
 * @param {string} root 工作目录。
 * @param {{maxFiles: number, maxDepth: number, ignore: string[], include?: string[]}} options 扫描上限。
 * @param {AbortSignal} [signal] 取消信号。
 * @returns {Promise<{files: Map<string, string>, truncated: boolean}>} 快照与是否被截断。
 */
async function snapshotWorkspace(root, options, signal) {
  const ignore = new Set(options.ignore)
  const includes = normalizeIncludes(options.include)
  const files = new Map()
  let truncated = false
  // 只扫指定子树时，从每个范围目录起步；否则从根扫。
  const queue = includes.length > 0
    ? includes.map((entry) => ({ dir: join(root, entry), depth: 0, prefix: entry }))
    : [{ dir: root, depth: 0, prefix: '' }]
  while (queue.length > 0) {
    signal?.throwIfAborted?.()
    const { dir, depth, prefix } = queue.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      // 范围目录本身可能是文件，或还不存在（正是要检测的新增）。
      try {
        const info = await stat(dir)
        if (info.isFile() && prefix.length > 0) files.set(prefix, `${info.size}:${Math.floor(info.mtimeMs / 1000)}`)
      } catch {
        // 既不存在也读不到：留空即可，比对时会体现为新增。
      }
      continue
    }
    for (const entry of entries) {
      if (files.size >= options.maxFiles) {
        truncated = true
        break
      }
      if (ignore.has(entry.name)) continue
      const full = join(dir, entry.name)
      const key = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (depth < options.maxDepth) queue.push({ dir: full, depth: depth + 1, prefix: key })
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        files.set(key, `${info.size}:${Math.floor(info.mtimeMs / 1000)}`)
      } catch {
        // 读不到就跳过：权限、竞态删除都不值得中断整次派活。
      }
    }
    if (files.size >= options.maxFiles) {
      truncated = true
      break
    }
  }
  return { files, truncated }
}

/**
 * 比对两次快照，给出新增 / 删除 / 修改的文件清单。
 * @param {{files: Map<string, string>}} before 派活前快照。
 * @param {{files: Map<string, string>}} after 派活后快照。
 * @returns {{added: string[], removed: string[], changed: string[], total: number}} 变更摘要。
 */
function diffSnapshots(before, after) {
  const added = []
  const removed = []
  const changed = []
  for (const [path, signature] of after.files) {
    const previous = before.files.get(path)
    if (previous === undefined) added.push(path)
    else if (previous !== signature) changed.push(path)
  }
  for (const path of before.files.keys()) {
    if (!after.files.has(path)) removed.push(path)
  }
  return {
    added: added.slice(0, 200),
    removed: removed.slice(0, 200),
    changed: changed.slice(0, 200),
    total: added.length + removed.length + changed.length,
  }
}

/**
 * 从子代理的 ContentBlock 输出里抽出纯文本。
 * @param {readonly unknown[]} blocks 子代理输出块。
 * @returns {string} 拼接后的文本。
 */
function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/** 截断长文本，保留头尾，中间标注省略量。 */
function clip(text, limit) {
  if (typeof text !== 'string') return ''
  if (text.length <= limit) return text
  const head = text.slice(0, Math.floor(limit * 0.7))
  const tail = text.slice(-Math.floor(limit * 0.25))
  return `${head}\n\n... [已省略 ${text.length - head.length - tail.length} 字] ...\n\n${tail}`
}

/**
 * 从模型回复里抠出第一个 JSON 对象。容忍 ```json 围栏与前后废话。
 * @param {string} text 模型原始回复。
 * @returns {unknown} 解析结果；失败返回 undefined。
 */
function extractJson(text) {
  if (typeof text !== 'string') return undefined
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidates = []
  if (fenced !== null) candidates.push(fenced[1])
  candidates.push(text)
  for (const candidate of candidates) {
    const start = candidate.indexOf('{')
    if (start < 0) continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < candidate.length; index += 1) {
      const char = candidate[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        inString = true
        continue
      }
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            return JSON.parse(candidate.slice(start, index + 1))
          } catch {
            break
          }
        }
      }
    }
  }
  return undefined
}

/**
 * 校验并规整审核方的判定结果。
 * @param {unknown} parsed 解析出的 JSON。
 * @param {string} raw 原始回复，用于失败时回填。
 * @returns {{passed: boolean, score: number|null, summary: string, issues: Array<object>}} 判定。
 */
function normalizeVerdict(parsed, raw) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      passed: false,
      score: null,
      summary: `审核方未按协议返回 JSON，原始回复：${clip(raw, 600)}`,
      issues: [{ severity: 'blocker', problem: '审核输出无法解析', fix_hint: '重做交付物，确保结论可判定' }],
    }
  }
  const issues = Array.isArray(parsed.issues)
    ? parsed.issues
      .filter((item) => item !== null && typeof item === 'object')
      .map((item) => ({
        severity: ['blocker', 'major', 'minor'].includes(item.severity) ? item.severity : 'major',
        problem: typeof item.problem === 'string' ? item.problem : String(item.problem ?? ''),
        fix_hint: typeof item.fix_hint === 'string' ? item.fix_hint : String(item.fix_hint ?? ''),
      }))
    : []
  const blocking = issues.filter((item) => item.severity === 'blocker' || item.severity === 'major')
  // 审核方自相矛盾时以问题清单为准：有 blocker/major 就必须打回。
  const passed = parsed.passed === true && blocking.length === 0
  return {
    passed,
    score: typeof parsed.score === 'number' && Number.isFinite(parsed.score) ? parsed.score : null,
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    issues,
  }
}

/** 把 issue 列表渲染成给 worker 看的待修清单。 */
function renderIssues(issues) {
  if (issues.length === 0) return '（审核方未列出具体问题）'
  return issues
    .map((item, index) => `${index + 1}. [${item.severity}] ${item.problem}${item.fix_hint ? `\n   建议：${item.fix_hint}` : ''}`)
    .join('\n')
}

/**
 * 组装 worker 的系统提示词：定义角色与交付要求。
 * @returns {string} 提示词正文。
 */
function workerSystemPrompt() {
  return [
    '你是一名执行工程师（worker），负责把一个明确的任务在工作区里真正落地。',
    '',
    '工作方式：',
    '1. 先看清任务与验收标准，再动手。需要读文件就读，需要跑命令就跑。',
    '2. 必须真的产出结果：写文件、改代码、生成产物。不要只给计划、不要只贴代码到回答里而不落盘。',
    '3. 不要触碰与任务无关的文件；不要做没人要求的重构。',
    '4. 任务描述里的「验收标准」是唯一验收口径，逐条满足。',
    '',
    '收尾时必须给出简短报告，包含：',
    '- 改了哪些文件（完整路径）',
    '- 怎么验证的（跑了什么命令、看到什么输出）',
    '- 还有什么没解决',
    '报告要如实。没做到的事写没做到，不要粉饰。',
  ].join('\n')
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
function childDepthCap(parent) {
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
function resolveCwd(ctx, parent) {
  const service = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory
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

/**
 * 组装某一轮的 worker 用户消息。
 * @param {{task: string, acceptance: string, context: string, cwd: string}} input 任务输入。
 * @param {number} round 当前轮次（从 1 开始）。
 * @param {string} previous 上一轮交付物文本。
 * @param {Array<object>} issues 上一轮被驳回的问题清单。
 * @returns {string} 用户消息正文。
 */
function workerUserMessage(input, round, previous, issues) {
  const sections = []
  if (round === 1) {
    sections.push(`<任务>\n${input.task}\n</任务>`)
    if (input.acceptance) sections.push(`<验收标准>\n${input.acceptance}\n</验收标准>`)
    if (input.context) sections.push(`<补充上下文>\n${input.context}\n</补充上下文>`)
    if (input.cwd) sections.push(`<工作目录>\n${input.cwd}\n</工作目录>`)
  } else {
    sections.push(
      `这是第 ${round} 轮。你上一轮的交付物被独立审核驳回，请只修被指出的问题，已经通过的部分不要推倒重来。`,
      `<任务>\n${input.task}\n</任务>`,
    )
    if (input.acceptance) sections.push(`<验收标准>\n${input.acceptance}\n</验收标准>`)
    if (input.context) sections.push(`<补充上下文>\n${input.context}\n</补充上下文>`)
    sections.push(`<上一轮交付报告>\n${clip(previous, 6000)}\n</上一轮交付报告>`)
    sections.push(`<审核驳回意见>\n${renderIssues(issues)}\n</审核驳回意见>`)
    sections.push('现在动手修正，完成后同样给出报告。')
  }
  return sections.join('\n\n')
}

/**
 * 组装审核方看到的一份证据材料。
 * @param {object} params 参数集合。
 * @returns {string} 待审核的 JSON 文本。
 */
function reviewerPayload(params) {
  const { input, round, attempt, delta, scanEnabled, truncated, previousIssues, scanScope } = params
  return JSON.stringify({
    task: input.task,
    acceptance_criteria: input.acceptance || '（未提供，请按任务本身判断完成度）',
    context: input.context || undefined,
    working_directory: input.cwd || undefined,
    round,
    workspace_evidence: scanEnabled
      ? {
        note: scanScope.length > 0
          ? `派活前后对工作目录下这些范围做 (size, mtime) 指纹比对的结果：${scanScope.join('、')}。范围之外的改动与本次派活无关，不要计入。truncated=true 表示扫描达到上限，证据不完整。`
          : '派活前后对整个工作目录做 (size, mtime) 指纹比对的结果；该目录可能同时被其他会话写入，与本任务无关的改动不要计入执行者的违规。truncated=true 表示扫描达到上限，证据不完整。',
        scope: scanScope.length > 0 ? scanScope : '（整个工作目录）',
        truncated,
        changed_files: delta.changed,
        added_files: delta.added,
        removed_files: delta.removed,
        change_count: delta.total,
        no_change: delta.total === 0,
      }
      : { note: '本次未启用工作区指纹比对。' },
    previous_rejection: previousIssues.length > 0 ? previousIssues : undefined,
    worker_report: attempt,
  }, null, 2)
}

/**
 * 插件主体：注册 relay 工具与 relay_routes 辅助工具。
 * @param {object} ctx cordis 上下文。
 * @param {unknown} rawConfig 插件配置。
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const log = typeof ctx.logger === 'function' ? ctx.logger('relay') : undefined

  /**
   * 解析一次模型路由：显式参数 > 插件配置 > 继承父会话。
   * @param {{provider?: string, model?: string, reasoning_effort?: string}|undefined} requested 调用方传入的路由。
   * @param {{provider: string, model: string, reasoningEffort: string}} fallback 插件配置的兜底路由。
   * @param {object} parentAgent 父代理，用于继承。
   * @returns {{provider: string, model: string, reasoningEffort: string}} 路由。
   */
  function resolveRoute(requested, fallback, parentAgent) {
    const inherited = parentAgent?.session?.requestHeader?.()?.config
    const inheritedProvider = typeof inherited?.provider === 'string' ? inherited.provider : ''
    const inheritedModel = typeof inherited?.model === 'string' ? inherited.model : ''
    const inheritedEffort = typeof inherited?.reasoningEffort === 'string' ? inherited.reasoningEffort : ''
    const provider = str(requested?.provider) || fallback.provider || inheritedProvider
    const model = str(requested?.model) || fallback.model || inheritedModel
    const reasoningEffort = str(requested?.reasoning_effort) || fallback.reasoningEffort || inheritedEffort
    return { provider, model, reasoningEffort }
  }

  /**
   * 在真正派活前用 llm 运行时校验路由，把「provider/model 不存在」变成一条清楚的报错，
   * 而不是让子代理起不来、报一个看不出原因的错。
   * @param {{provider: string, model: string, reasoningEffort: string}} route 待校验路由。
   * @param {AbortSignal} signal 取消信号。
   * @param {string} role 角色名，用于报错。
   */
  async function assertRoute(route, signal, role) {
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
      throw new Error(
        `relay: ${role} 路由 "${route.provider}/${route.model}" 不可用：${error instanceof Error ? error.message : String(error)}。`
        + '调用 relay_routes 可查看当前可用的 provider/model。',
      )
    }
  }

  /**
   * 生成 worker 子代理的显示标签。
   *
   * `startActivation` 的 `label` 是自由文本（子代理面板上显示的就是它），
   * `name` 才是机读短名且受 `/^[a-z][a-z0-9-]{0,31}$/` 约束 —— 装不下
   * `provider/model` 这种带斜杠和大写的路由，所以显示模型名只能走 label。
   * @param {object} route 已解析的路由。
   * @param {number} round 第几轮。
   * @returns {string} 形如 `<模型名> · relay 第1轮` 的标签。
   */
  function workerLabel(route, round) {
    const head = route.provider && route.model ? route.model : 'worker'
    return `${head} · relay 第${round}轮`
  }

  /**
   * 跑一个 worker 子代理并把它的成品拿回来。
   * delivery:'caller' 让结果只在工具内部 settle，不往父会话注入完成通知。
   * @param {object} params 参数集合。
   * @returns {Promise<{text: string, stopReason: string, diagnostic: string, childId: string}>} 交付物。
   */
  async function runWorker(params) {
    const { prompt, route, parent, signal, round } = params
    const agentOptions = {
      provider: route.provider,
      model: route.model,
      ...route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {},
    }
    let activation
    try {
      activation = await ctx.subagents.startActivation({
        provider: config.subagentProvider,
        // label 是自由文本（子代理面板上显示的就是它），所以这里直接写模型名；
        // name 受 /^[a-z][a-z0-9-]{0,31}$/ 约束，装不下 "provider/model"，故不传 name。
        label: workerLabel(route, round),
        prompt: [{ type: 'text', text: prompt }],
        parent,
        agentOptions,
        // 执行者不再往下派活：审核环是工具自己的职责，不是子代理的。
        maxDepth: childDepthCap(parent),
        signal,
        delivery: 'caller',
      })
    } catch (error) {
      throw new Error(`relay: 无法启动 worker 子代理：${error instanceof Error ? error.message : String(error)}`)
    }
    let settled
    try {
      settled = await activation.result
    } finally {
      try {
        await activation.dispose()
      } catch (error) {
        log?.warn?.(`relay: worker 子代理清理失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return {
      text: blocksToText(settled?.output),
      stopReason: typeof settled?.stopReason === 'string' ? settled.stopReason : 'error',
      diagnostic: typeof settled?.diagnostic === 'string' ? settled.diagnostic : '',
      childId: String(activation.childId ?? ''),
    }
  }

  /**
   * 用 llm 直接发起一次无工具的审核调用：审核方碰不到文件系统，不可能改坏东西。
   * @param {object} params 参数集合。
   * @returns {Promise<{verdict: object, raw: string}>} 判定结果。
   */
  async function runReviewer(params) {
    const { payload, route, signal } = params
    const options = {
      provider: route.provider,
      model: route.model,
      ...route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {},
      system: REVIEWER_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: payload }] }],
      ...config.reviewer.temperature === undefined ? {} : { temperature: config.reviewer.temperature },
      signal,
    }
    let text = ''
    let failure = ''
    for await (const chunk of ctx.llm.stream(options)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
        failure = chunk.reason.failure?.message ?? 'unknown error'
      }
    }
    if (failure) throw new Error(`relay: 审核调用失败：${failure}`)
    if (!text.trim()) throw new Error('relay: 审核方返回了空回复')
    return { verdict: normalizeVerdict(extractJson(text), text), raw: text }
  }

  // ---------------------------------------------------------------- relay 工具

  const relayParameters = {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: '要做的事。写清楚目标与范围，worker 拿到的就是这段话。',
      },
      acceptance: {
        type: 'string',
        description: '验收标准。逐条列出可检查的条件（文件存在、命令通过、输出匹配、数值正确等）。不写就会让审核方凭任务本身判断，容易放水。',
      },
      context: {
        type: 'string',
        description: '可选补充上下文：相关文件路径、既有约定、已知坑、不能动的范围。',
      },
      worker: {
        type: 'object',
        description: '执行者的模型路由。省略则用插件配置，再省略则继承当前会话的路由。',
        properties: {
          provider: { type: 'string', description: 'LLM provider id。' },
          model: { type: 'string', description: '模型 id。' },
          reasoning_effort: { type: 'string', description: '推理强度，省略则用模型默认。' },
        },
        additionalProperties: false,
      },
      reviewer: {
        type: 'object',
        description: '审核方的模型路由。建议与 worker 用不同厂商的模型，同源审核容易自我确认。',
        properties: {
          provider: { type: 'string', description: 'LLM provider id。' },
          model: { type: 'string', description: '模型 id。' },
          reasoning_effort: { type: 'string', description: '推理强度，省略则用模型默认。' },
        },
        additionalProperties: false,
      },
      max_rounds: {
        type: 'integer',
        description: '最多几轮（含首轮），1-6，默认 3。',
      },
      verify_workspace: {
        type: 'boolean',
        description: '是否对工作目录做改动指纹比对，默认开启。纯咨询类任务可以关掉。',
      },
      scope: {
        type: 'array',
        description: '限定指纹比对的子路径（相对工作目录），例如 ["src/api"]。省略则比对整个工作目录。'
          + '工作目录被多个会话共用时强烈建议指定，否则别的会话写的文件会被算到执行者头上。',
        items: { type: 'string' },
      },
    },
    required: ['task'],
    additionalProperties: false,
  }

  const relayOutputSchema = {
    type: 'object',
    properties: {
      passed: { type: 'boolean', description: '最终是否通过审核。' },
      rounds: { type: 'integer', description: '实际用掉的轮数。' },
      worker_route: { type: 'string', description: '执行者路由 provider/model。' },
      reviewer_route: { type: 'string', description: '审核方路由 provider/model。' },
      summary: { type: 'string', description: '最终审核结论。' },
      answer: { type: 'string', description: '最后一轮执行者的交付报告。' },
      history: {
        type: 'array',
        description: '每轮的审核结果与工作区变更。',
        items: {
          type: 'object',
          properties: {
            round: { type: 'integer' },
            worker_stop: { type: 'string' },
            passed: { type: 'boolean' },
            score: { type: 'number' },
            summary: { type: 'string' },
            issues: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  severity: { type: 'string' },
                  problem: { type: 'string' },
                  fix_hint: { type: 'string' },
                },
                required: ['severity', 'problem', 'fix_hint'],
                additionalProperties: false,
              },
            },
            changed_files: { type: 'array', items: { type: 'string' } },
            added_files: { type: 'array', items: { type: 'string' } },
            removed_files: { type: 'array', items: { type: 'string' } },
            change_count: { type: 'integer' },
          },
          required: ['round', 'worker_stop', 'passed', 'summary', 'issues', 'change_count'],
          additionalProperties: false,
        },
      },
      stopped_reason: { type: 'string', description: '为什么停下：approved / max-rounds / no-progress / aborted。' },
      warning: { type: 'string', description: '需要提醒用户的地方，例如 worker 与 reviewer 用了同一个模型。' },
    },
    required: ['passed', 'rounds', 'worker_route', 'reviewer_route', 'summary', 'answer', 'history', 'stopped_reason'],
    additionalProperties: false,
  }

  const relayDefinition = {
    name: config.toolName,
    description: [
      '把一个任务派给独立子代理执行，再由另一个模型独立审核，不通过就带着驳回意见打回重做，直到通过或轮次用尽。',
      '',
      '适用：需要「真的做出东西并被挑错」的任务——写代码、改配置、生成文档、跑通流程。',
      '不适用：纯问答、闲聊、只想要建议（那些直接回答即可）。',
      '',
      '工作方式：worker 是完整子代理，能读写文件和执行命令；reviewer 是一次无工具的模型调用，只判定不施工，因此不可能顺手改坏东西。',
      '每轮会对工作目录做 (size, mtime) 指纹比对，worker 声称完成但工作区零变化会被当作证据交给审核方。',
      '指纹比对是**整个工作目录**的，如果该目录同时被别的会话写入，务必用 scope 参数限定到本任务的子路径，否则会误判。',
      '两轮指纹完全相同时提前终止，不空转。',
      '',
      '建议把 acceptance 写具体（可检查的条件），并让 reviewer 与 worker 用不同厂商的模型。',
      '路由不确定时先调用 relay_routes 看可用 provider/model。',
    ].join('\n'),
    parameters: relayParameters,
    output: {
      schema: relayOutputSchema,
      render: (_args, value) => {
        const lines = []
        const passed = value?.passed === true
        lines.push(`${passed ? '✅ 审核通过' : '❌ 未通过'}（${value?.rounds ?? 0} 轮，停止原因：${value?.stopped_reason ?? '未知'}）`)
        lines.push(`worker: ${value?.worker_route ?? '?'}　reviewer: ${value?.reviewer_route ?? '?'}`)
        if (value?.warning) lines.push(`⚠️ ${value.warning}`)
        const history = Array.isArray(value?.history) ? value.history : []
        for (const entry of history) {
          const mark = entry.passed ? '通过' : '驳回'
          const score = typeof entry.score === 'number' ? ` ${entry.score}分` : ''
          lines.push(`\n— 第 ${entry.round} 轮：${mark}${score}（工作区变更 ${entry.change_count ?? 0} 个文件）`)
          if (entry.summary) lines.push(`  结论：${entry.summary}`)
          if (Array.isArray(entry.issues) && entry.issues.length > 0) {
            for (const issue of entry.issues) {
              lines.push(`  · [${issue.severity}] ${issue.problem}`)
            }
          }
          const touched = [...(entry.changed_files ?? []), ...(entry.added_files ?? [])]
          if (touched.length > 0) lines.push(`  改动：${touched.slice(0, 12).join(', ')}${touched.length > 12 ? ` …共 ${touched.length} 个` : ''}`)
        }
        lines.push('\n——— 最终交付报告 ———')
        lines.push(typeof value?.answer === 'string' && value.answer.length > 0 ? value.answer : '（执行者没有留下报告）')
        return [{ type: 'text', text: lines.join('\n') }]
      },
      // 浏览器卡片读这份投影：必须是无损 JSON（不能有 undefined / Date / Map / 函数）。
      presentationMeta: (_args, value) => {
        const history = Array.isArray(value?.history) ? value.history : []
        return {
          kind: 'relay',
          passed: value?.passed === true,
          rounds: typeof value?.rounds === 'number' ? value.rounds : history.length,
          worker: typeof value?.worker_route === 'string' ? value.worker_route : '',
          reviewer: typeof value?.reviewer_route === 'string' ? value.reviewer_route : '',
          stopped: typeof value?.stopped_reason === 'string' ? value.stopped_reason : '',
          summary: clip(typeof value?.summary === 'string' ? value.summary : '', 400),
          summaryShort: clip((typeof value?.summary === 'string' ? value.summary : '').replace(/\s+/g, ' ').trim(), 80),
          answer: clip(typeof value?.answer === 'string' ? value.answer : '', 4000),
          warning: typeof value?.warning === 'string' ? clip(value.warning, 300) : '',
          rounds_detail: history.slice(0, 12).map((entry) => {
            const issues = Array.isArray(entry?.issues) ? entry.issues : []
            const files = [
              ...(Array.isArray(entry?.changed_files) ? entry.changed_files : []),
              ...(Array.isArray(entry?.added_files) ? entry.added_files : []),
            ]
            return {
              round: typeof entry?.round === 'number' ? entry.round : 0,
              passed: entry?.passed === true,
              ...typeof entry?.score === 'number' ? { score: entry.score } : {},
              summary: clip(typeof entry?.summary === 'string' ? entry.summary : '', 300),
              changeCount: typeof entry?.change_count === 'number' ? entry.change_count : 0,
              issues: issues.slice(0, 8).map((issue) => ({
                severity: typeof issue?.severity === 'string' ? issue.severity : 'major',
                problem: clip(typeof issue?.problem === 'string' ? issue.problem : '', 240),
                hint: clip(typeof issue?.fix_hint === 'string' ? issue.fix_hint : '', 200),
              })),
              files: files.slice(0, 60),
            }
          }),
        }
      },
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `派活并审核：${clip(String(args?.task ?? ''), 60)}`,
      kind: 'other',
      rawInput: args?.task,
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError === true ? 'relay 执行失败' : 'relay 审核环结束',
    }),
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('relay: 需要在一个代理回合内调用（exec.agent 为空）')
      const signal = exec.signal
      signal?.throwIfAborted?.()

      const task = typeof args?.task === 'string' ? args.task.trim() : ''
      if (task.length === 0) throw new Error('relay: task 不能为空')
      const acceptance = typeof args?.acceptance === 'string' ? args.acceptance.trim() : ''
      const contextText = typeof args?.context === 'string' ? args.context.trim() : ''
      const maxRounds = clampInt(args?.max_rounds, config.maxRounds, 1, 6)
      const scanEnabled = config.workspaceScan.enabled && args?.verify_workspace !== false
      // 本次调用可以临时收窄指纹比对范围（相对工作目录的子路径）。
      const scanArgs = Array.isArray(args?.scope) ? args.scope : (typeof args?.scope === 'string' ? [args.scope] : [])
      const scanScope = normalizeIncludes(scanArgs.length > 0 ? scanArgs : config.workspaceScan.include)
      const scanOptions = { ...config.workspaceScan, include: scanScope }

      const workerRoute = resolveRoute(args?.worker, config.worker, parent)
      const reviewerRoute = resolveRoute(args?.reviewer, config.reviewer, parent)
      await assertRoute(workerRoute, signal, 'worker')
      await assertRoute(reviewerRoute, signal, 'reviewer')

      const cwd = resolveCwd(ctx, parent)
      const input = { task, acceptance, context: contextText, cwd }
      const workerRouteLabel = `${workerRoute.provider}/${workerRoute.model}`
      const reviewerRouteLabel = `${reviewerRoute.provider}/${reviewerRoute.model}`
      const warning = workerRouteLabel === reviewerRouteLabel
        ? `worker 与 reviewer 是同一个模型（${workerRouteLabel}），自我审核容易放过问题；建议给 reviewer 换一个厂商的模型。`
        : ''

      log?.info?.(`relay 开始：worker=${workerRouteLabel} reviewer=${reviewerRouteLabel} maxRounds=${maxRounds}`)

      const baseline = scanEnabled && cwd
        ? await snapshotWorkspace(cwd, scanOptions, signal)
        : undefined

      const history = []
      let previousAttempt = ''
      let previousIssues = []
      let lastDelta = { added: [], removed: [], changed: [], total: 0 }
      let stoppedReason = 'max-rounds'
      let passed = false
      let finalSummary = ''

      for (let round = 1; round <= maxRounds; round += 1) {
        signal?.throwIfAborted?.()

        const prompt = `${workerSystemPrompt()}\n\n${workerUserMessage(input, round, previousAttempt, previousIssues)}`
        const worker = await runWorker({ prompt, route: workerRoute, parent, signal, round })

        // 指纹比对用「上一轮结束」作为基准，只看本轮真实改动。
        let delta = { added: [], removed: [], changed: [], total: 0 }
        let truncated = false
        let nextBaseline
        if (baseline !== undefined) {
          nextBaseline = await snapshotWorkspace(cwd, scanOptions, signal)
          truncated = nextBaseline.truncated
          delta = diffSnapshots(baseline, nextBaseline)
        }

        let verdict
        if (worker.stopReason !== 'completed') {
          verdict = {
            passed: false,
            score: null,
            summary: `worker 本轮未正常结束（${worker.stopReason}）${worker.diagnostic ? `：${clip(worker.diagnostic, 400)}` : ''}`,
            issues: [{
              severity: 'blocker',
              problem: `执行者异常终止：${worker.stopReason}`,
              fix_hint: worker.diagnostic ? clip(worker.diagnostic, 400) : '重新执行任务，避免超时或崩溃',
            }],
          }
        } else if (!worker.text) {
          verdict = {
            passed: false,
            score: null,
            summary: 'worker 没有留下任何交付说明',
            issues: [{ severity: 'blocker', problem: '执行者没有产出可审核的报告', fix_hint: '完成任务并给出改动与验证说明' }],
          }
        } else {
          const payload = reviewerPayload({
            input,
            round,
            attempt: clip(worker.text, 12000),
            delta,
            scanEnabled,
            truncated,
            previousIssues,
            scanScope,
          })
          verdict = (await runReviewer({ payload, route: reviewerRoute, signal })).verdict
        }

        history.push({
          round,
          worker_stop: worker.stopReason,
          passed: verdict.passed,
          ...verdict.score === null ? {} : { score: verdict.score },
          summary: verdict.summary,
          issues: verdict.issues,
          changed_files: delta.changed,
          added_files: delta.added,
          removed_files: delta.removed,
          change_count: delta.total,
        })

        log?.info?.(`relay 第 ${round} 轮：${verdict.passed ? '通过' : '驳回'}，变更 ${delta.total} 个文件`)

        previousAttempt = worker.text
        previousIssues = verdict.issues
        finalSummary = verdict.summary

        if (verdict.passed) {
          passed = true
          stoppedReason = 'approved'
          break
        }

        // 防空转：本轮与上轮指纹一致且上轮也没通过，说明 worker 没真正动手。
        if (round > 1 && delta.total === 0 && lastDelta.total === 0) {
          stoppedReason = 'no-progress'
          finalSummary = `${finalSummary}（连续两轮工作区零变化，提前终止）`
          break
        }
        lastDelta = delta
        if (baseline !== undefined && nextBaseline !== undefined) {
          baseline.files = nextBaseline.files
        }
      }

      if (signal?.aborted) stoppedReason = 'aborted'

      return {
        passed,
        rounds: history.length,
        worker_route: workerRouteLabel,
        reviewer_route: reviewerRouteLabel,
        summary: finalSummary,
        answer: previousAttempt,
        history,
        stopped_reason: stoppedReason,
        ...warning ? { warning } : {},
      }
    },
  }

  // tools.register 的效果挂在服务自己的 ctx 上，不会被插件卸载带走；
  // 套一层 ctx.effect 才能保证插件热重载/停用时工具一起消失。
  ctx.effect(() => ctx.tools.register(relayDefinition))

  // ------------------------------------------------------- relay_routes 工具

  /**
   * 列出当前可用的 LLM 路由，方便调用方填 worker/reviewer。
   * 只做只读查询，不改任何状态。
   */
  const routesDefinition = {
    name: 'relay_routes',
    description: '列出当前可用的 LLM provider 及其模型，用于给 relay 的 worker/reviewer 指定路由。只读查询。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          providers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                provider: { type: 'string' },
                models: { type: 'array', items: { type: 'string' } },
                error: { type: 'string' },
              },
              required: ['provider', 'models'],
              additionalProperties: false,
            },
          },
        },
        required: ['providers'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const providers = Array.isArray(value?.providers) ? value.providers : []
        if (providers.length === 0) return [{ type: 'text', text: '没有已注册的 LLM provider。' }]
        const lines = ['可用路由：']
        for (const entry of providers) {
          lines.push(`\n${entry.provider}`)
          if (entry.error) lines.push(`  ⚠️ ${entry.error}`)
          for (const model of entry.models ?? []) lines.push(`  · ${entry.provider}/${model}`)
        }
        lines.push('\n把 provider 与 model 分别填进 relay 的 worker / reviewer 参数即可。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall: () => ({ card: 'generic', title: '列出可用 LLM 路由', kind: 'search' }),
    async execute(_args, exec) {
      // listProviders() 在契约里是同步的，但不同版本/适配层可能返回 Promise，await 两者都吃得下。
      const infos = await ctx.llm.listProviders()
      const providers = []
      for (const info of infos) {
        const provider = typeof info?.id === 'string' ? info.id : String(info?.id ?? '')
        if (!provider) continue
        try {
          const models = await ctx.llm.listModels(provider)
          providers.push({ provider, models: models.map((model) => String(model.id)) })
        } catch (error) {
          providers.push({ provider, models: [], error: error instanceof Error ? error.message : String(error) })
        }
      }
      exec.signal?.throwIfAborted?.()
      return { providers }
    },
  }

  ctx.effect(() => ctx.tools.register(routesDefinition))

  // ------------------------------------------------------------ 系统提示词

  const promptService = ctx.systemPrompt
  if (promptService !== undefined && typeof promptService.section === 'function') {
    promptService.section({
      name: `tool:${config.toolName}`,
      order: promptService.getSectionOrder?.('TOOL_SUBAGENT') ?? 100,
      text: [
        `## ${config.toolName}（派活 + 独立审核 + 打回重做）`,
        '',
        `当一个任务需要「真的做出来并被挑错」时，用 \`${config.toolName}\` 而不是直接自己做：`,
        '- 写代码、改配置、生成文档、跑通流程这类有产物的任务。',
        '- 纯问答、闲聊、只想要建议，直接回答，不要用。',
        '',
        `调用时把验收标准写具体（\`acceptance\`），可检查的条件才防得住放水。`,
        `路由不确定时先调 \`relay_routes\` 看可用的 provider/model；尽量让 reviewer 用与 worker 不同厂商的模型。`,
      ].join('\n'),
    })
  }

  log?.info?.(`relay 已加载：工具 ${config.toolName} / relay_routes，子代理后端 ${config.subagentProvider}`)
}
