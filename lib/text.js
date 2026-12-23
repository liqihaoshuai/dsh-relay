// 纯文本工具：截断、结构化输出解析、审核结论归一化、路径候选提取。

/**
 * 从子代理的 ContentBlock 输出里抽出纯文本。
 * @param {readonly unknown[]} blocks 子代理输出块。
 * @returns {string} 拼接后的文本。
 */
export function blocksToText(blocks) {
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
export function clip(text, limit) {
  if (typeof text !== 'string' || limit <= 0) return ''
  if (text.length <= limit) return text
  const marker = '\n…[已省略]…\n'
  if (limit <= marker.length) return text.slice(0, limit - 1) + '…'
  const room = limit - marker.length
  const tail = Math.floor(room / 4)
  return text.slice(0, room - tail) + marker + text.slice(text.length - tail)
}

/**
 * 代码的「结构行」：函数/类/接口/导出/路由声明这类「能看出这个文件到底有什么」的行。
 * 抽骨架时只认这些，避免把中间的业务实现整段吸进来又把预算撑满。
 */
const SKELETON_STRONG = new RegExp([
  '\\b(?:function|class|interface|enum|struct|impl|def|func|fn)\\b',
  '^\\s*(?:export|import)\\b',
  '\\b(?:async|public|private|protected|static|override|readonly)\\b',
  '\\b(?:describe|it|test)\\s*\\(',
  '^\\s*(?:router|app|server)\\.(?:get|post|put|delete|use)\\b',
].join('|'), 'm')
const SKELETON_PATTERN = new RegExp([
  '^\\s*(?:export|import|from)\\b',
  '\\b(?:function|class|interface|type|enum|struct|impl|def|func|fn|pub\\s+fn)\\b',
  '^\\s*(?:const|let|var)\\s+[A-Za-z_$][\\w$]*\\s*[=:]',
  '^\\s*(?:async\\s+)?[A-Za-z_$][\\w$]*\\s*\\([^)]*\\)\\s*(?::|\\{|=)',
  '^\\s*(?:public|private|protected|static|readonly)\\s',
  '^\\s*(?:if|for|while|switch|try|catch|return|throw)\\b',
  '^\\s*[A-Za-z_$][\\w$.]*\\s*:\\s*(?:string|number|boolean|unknown|any|void|null)\\b',
  '^\\s*(?:#|//)\\s*@',
].join('|'), 'm')

/**
 * 截断源码时保留可核对的骨架。
 *
 * 直接头尾截断会把大文件的中间整段藏掉（例如 50KB 的 .vue 组件，核心实现正好在中间），
 * 审核方只能看到开头 import 和结尾括号，等于没有证据。这里在头尾之外，从被省略的中段
 * 里抽出声明/导出/受控结构行，标注行号后拼接，让审核方能判断「这个文件里到底有没有实现」。
 * 抽取分两档：函数/类/导出这类强结构行优先占预算，普通 const/return 填充剩余——
 * 否则一个上万行的数据文件会把预算全用在 padding 上，真正的实现仍然看不见。
 * @param {string} text 文件全文。
 * @param {number} limit 目标字符上限。
 * @returns {{text: string, elided: boolean, elidedLines: number}} 截断结果。
 */
export function clipCode(text, limit) {
  if (typeof text !== 'string') return { text: '', elided: false, elidedLines: 0 }
  if (text.length <= limit) return { text, elided: false, elidedLines: 0 }
  const lines = text.split('\n')
  // 骨架最多占四成预算，剩下的给头与尾；三段都留，任何一端都不是唯一入口。
  const skeletonBudget = Math.floor(limit * 0.4)
  const headBudget = Math.floor(limit * 0.38)
  const tailBudget = limit - skeletonBudget - headBudget
  const head = text.slice(0, headBudget)
  const tail = text.slice(-tailBudget)
  const headLineCount = head.split('\n').length
  const tailLineCount = tail.split('\n').length
  const midStart = headLineCount
  const midEnd = Math.max(midStart, lines.length - tailLineCount)
  const strongBudget = Math.floor(skeletonBudget * 0.8)
  const skeleton = []
  let used = 0
  let weakUsed = 0
  const append = (index, line, strong) => {
    const trimmed = line.replace(/\s+$/, '')
    if (trimmed.length === 0) return
    const stamped = `${index + 1}: ${trimmed.slice(0, 240)}`
    const cost = stamped.length + 1
    if (strong) {
      if (used + cost > strongBudget) return
      used += cost
    } else {
      if (used + weakUsed + cost > skeletonBudget) return
      weakUsed += cost
    }
    skeleton.push({ index, line: stamped, strong })
  }
  for (let index = midStart; index < midEnd; index += 1) {
    const line = lines[index]
    if (line === undefined) continue
    if (SKELETON_STRONG.test(line)) append(index, line, true)
  }
  for (let index = midStart; index < midEnd; index += 1) {
    const line = lines[index]
    if (line === undefined) continue
    if (SKELETON_STRONG.test(line)) continue
    if (SKELETON_PATTERN.test(line)) append(index, line, false)
  }
  // 两档各自按扫描顺序收集，合并后按行号排序，读起来才是文件的真实顺序。
  skeleton.sort((left, right) => left.index - right.index)
  const elidedLines = Math.max(0, midEnd - midStart)
  const parts = [head]
  parts.push(`\n\n... [中间省略 ${elidedLines} 行；下面是其中 ${skeleton.length} 行声明/导出/结构骨架，行号对应原文件] ...\n`)
  if (skeleton.length > 0) parts.push(`${skeleton.map((item) => item.line).join('\n')}\n`)
  parts.push(`... [骨架结束；再接文件末尾 ${tailLineCount} 行] ...\n\n${tail}`)
  return { text: parts.join(''), elided: true, elidedLines }
}

/** 这些后缀像文件路径而不是模型名，用来排除 `src/index.js` 这类误匹配。 */
const FILE_LIKE_SUFFIX = /\.(?:js|mjs|cjs|ts|tsx|jsx|vue|py|md|json|ya?ml|css|scss|html|txt|sh|ps1|go|rs|java|kt|cs|cpp|h|hpp|sql|toml|ini|cfg|lock)$/i

/**
 * 从人类的一句指示里解析「换执行者」的目标路由。
 *
 * 实测中最常见的是「work 换成 yg/gpt-6.1-sol 进行修改」这类自由文本。原先这条指示
 * 只被塞进 human.notes 显示，路由根本没换，下一轮还是原模型重做——等于没听人的话。
 * 这里把它解析成真实路由，解析不出就不猜。
 * @param {string} guidance 人类指示原文。
 * @returns {{provider: string, model: string}|undefined} 目标路由。
 */
export function parseRouteSwitch(guidance) {
  const text = typeof guidance === 'string' ? guidance.trim() : ''
  if (text.length === 0) return undefined
  // 必须有「换/改用」这类动词才算换人指令。只凭一个 provider/model 形态的串
  // （如「参考 backend/app 的实现」）就切执行者，会把人没要求的事做了。
  const hasSwitchVerb = /换|改成|改到|改用|切换|使用|\buse\b|\bswitch\b|\bchange\b/i.test(text)
  if (!hasSwitchVerb) return undefined
  // 显式写法优先级最高：provider=xx model=yy。
  const providerEq = /provider\s*[=:：]\s*[`"']?([A-Za-z0-9._-]+)/i.exec(text)
  const modelEq = /model\s*[=:：]\s*[`"']?([A-Za-z0-9._:/@-]+)/i.exec(text)
  if (providerEq !== null && modelEq !== null) {
    const provider = providerEq[1]
    let model = modelEq[1]
    if (provider.length > 0 && model.startsWith(`${provider}/`)) model = model.slice(provider.length + 1)
    if (provider.length > 0 && model.length > 0 && !FILE_LIKE_SUFFIX.test(model)) return { provider, model }
  }
  // 简写：provider/model。
  for (const match of text.matchAll(/([A-Za-z][A-Za-z0-9._-]*)\s*\/\s*([A-Za-z0-9][A-Za-z0-9._:@-]*)/g)) {
    const provider = match[1]
    const model = match[2]
    if (provider.length === 0 || model.length === 0) continue
    if (FILE_LIKE_SUFFIX.test(model) || FILE_LIKE_SUFFIX.test(provider)) continue
    // 说明文字里的占位写法（provider/model）不是真实路由，别把它当成换人指令。
    if (provider === 'provider' && model === 'model') continue
    return { provider, model }
  }
  return undefined
}

/**
 * 解析用户在路由选择问题里填写的模型路由。
 *
 * 支持两种写法：
 *   1. 带标签：`worker=provider/model，reviewer=provider/model`（也可用冒号，可只写其中一个）；
 *   2. 不带标签、恰好两个 `provider/model`：按顺序依次视为 worker、reviewer。
 * 解析不出就返回 undefined 字段，不猜。
 * @param {string} text 用户输入原文。
 * @returns {{worker?: {provider: string, model: string}, reviewer?: {provider: string, model: string}}} 解析结果。
 */
export function parseRouteSelection(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw.length === 0) return {}
  const cleanModel = (value) => value.replace(/[.,;:]+$/, '')
  const pick = (labelPattern) => {
    const re = new RegExp('(?:' + labelPattern + ')\\s*(?:=|:|：)\\s*[`"\']?([A-Za-z0-9][A-Za-z0-9._-]*)\\s*\\/\\s*([A-Za-z0-9][A-Za-z0-9._:@-]*)', 'i')
    const m = re.exec(raw)
    if (m === null) return undefined
    const provider = m[1]
    const model = cleanModel(m[2])
    if (provider.length === 0 || model.length === 0) return undefined
    if (FILE_LIKE_SUFFIX.test(model) || FILE_LIKE_SUFFIX.test(provider)) return undefined
    if (provider === 'provider' && model === 'model') return undefined
    return { provider, model }
  }
  const worker = pick('worker|执行者?|执行模型')
  const reviewer = pick('reviewer|审核者?|审核模型')
  if (worker !== undefined || reviewer !== undefined) return { ...worker ? { worker } : {}, ...reviewer ? { reviewer } : {} }
  // 没写标签：只接受恰好两个 provider/model，按出现顺序分别当 worker、reviewer。
  const pairs = []
  for (const match of raw.matchAll(/([A-Za-z][A-Za-z0-9._-]*)\s*\/\s*([A-Za-z0-9][A-Za-z0-9._:@-]*)/g)) {
    const provider = match[1]
    const model = cleanModel(match[2])
    if (provider.length === 0 || model.length === 0) continue
    if (FILE_LIKE_SUFFIX.test(model) || FILE_LIKE_SUFFIX.test(provider)) continue
    if (provider === 'provider' && model === 'model') continue
    pairs.push({ provider, model })
  }
  if (pairs.length === 2) return { worker: pairs[0], reviewer: pairs[1] }
  return {}
}

/**
 * 从模型回复里抠出第一个 JSON 对象。容忍 ```json 围栏与前后废话。
 * @param {string} text 模型原始回复。
 * @returns {unknown} 解析结果；失败返回 undefined。
 */
export function extractJson(text) {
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
export function normalizeVerdict(parsed, raw) {
  if (typeof parsed?.passed !== 'boolean' || !Array.isArray(parsed.issues)
    || parsed.issues.some(item => !item || typeof item !== 'object' || Array.isArray(item))
    || (parsed.evidence_gap !== undefined && typeof parsed.evidence_gap !== 'boolean')) {
    return {
      invalid: true,
      passed: false,
      score: null,
      summary: `审核方未按协议返回 JSON，原始回复：${clip(raw, 600)}`,
      issues: [{ severity: 'blocker', problem: '审核输出无效', fix_hint: '保留交付物，单独复核审核结论' }],
      evidenceGap: false,
      evidenceNeeded: [],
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
  const passed = parsed.passed && blocking.length === 0 && parsed.evidence_gap !== true
  // 「材料没给够」与「产物不合格」是两种驳回：前者应该由插件补材料重审，
  // 不该直接变成 worker 重做一轮。只按审核方显式声明判定，不猜关键词。
  const evidenceGap = passed !== true && parsed.evidence_gap === true
  const evidenceNeeded = Array.isArray(parsed.evidence_needed)
    ? parsed.evidence_needed
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item.length > 0)
      .slice(0, 12)
    : []
  return {
    passed,
    score: typeof parsed.score === 'number' && Number.isFinite(parsed.score) ? parsed.score : null,
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    issues,
    evidenceGap,
    evidenceNeeded,
  }
}

/** 把 issue 列表渲染成给 worker 看的待修清单。 */
export function renderIssues(issues) {
  if (issues.length === 0) return '（审核方未列出具体问题）'
  return issues
    .map((item, index) => `${index + 1}. [${item.severity}] ${item.problem}${item.fix_hint ? `\n   建议：${item.fix_hint}` : ''}`)
    .join('\n')
}
