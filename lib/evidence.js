// 审核证据：候选收集、文件正文读取、审核载荷组装、执行者结构化验证记录解析。
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { isAbsolutePath, normalizeIncludes, resolveScanPath } from './config.js'
import { clip, clipCode } from './text.js'

/**
 * 交给审核方的证据里，单个改动文件最多读多少字符。
 * 审核方需要看到真实的代码片段才能核对，但整仓库全量塞进去会撑爆上下文，
 * 所以按「变更文件」逐个读、每个截断，并有总预算。
 */
export const EVIDENCE_PER_FILE = 9000
/** 审核方明确要材料时，单文件放大到这个上限（仍保留结构骨架，不整文灌进去）。 */
export const EVIDENCE_PER_FILE_EXPANDED = 24000
/** 一轮最多附多少个文件的正文（超出只给文件名清单）。 */
export const EVIDENCE_MAX_FILES = 12
/** 一轮附带的文件正文总字符预算。 */
export const EVIDENCE_TOTAL = 60000
/** 审核方点名要材料、或补充取证的预算。 */
export const EVIDENCE_TOTAL_EXPANDED = 160000
/** 超过这个大小的文件不读正文，只报大小（多半是数据/二进制，不该进审核上下文）。 */
export const EVIDENCE_MAX_BYTES = 512 * 1024
/** 每一轮里最多允许「补证据后重审」几次（不计入 worker 轮次）。 */
export const EVIDENCE_RETRY_LIMIT = 2

/**
 * 把这次派活里「应该给审核方看的既有文件」收集起来。
 *
 * 顺序即优先级：本轮变更 → 任务/验收标准/上下文点名 → 前几轮产物与备份类文件
 * → 审核方点名要的材料。后三者都是「指纹里看不到、但判定必须看」的证据。
 * @param {object} params 参数集合。
 * @returns {Array<{path: string, reason: string}>} 候选清单。
 */
export function evidenceTargets(params) {
  const { delta, history, referenced, requested } = params
  const targets = []
  const seen = new Set()
  const push = (path, reason) => {
    if (typeof path !== 'string') return
    const key = path.replace(/\\/g, '/')
    if (key.length === 0 || seen.has(key)) return
    seen.add(key)
    targets.push({ path: key, reason })
  }
  for (const entry of requested ?? []) push(entry, 'requested')
  for (const entry of [...(delta?.changed ?? []), ...(delta?.added ?? [])]) push(entry, 'changed')
  for (const entry of referenced ?? []) push(entry, 'referenced')
  // 前几轮改过的文件也要在：审核方常常要看「上一轮说改好的那个文件现在还对不对」。
  for (const entry of history ?? []) {
    for (const path of entry?.changed_files ?? []) push(path, 'history')
    for (const path of entry?.added_files ?? []) push(path, 'history')
  }
  return targets
}

/**
 * 从任务/验收标准/上下文/审核方诉求里抠出「像文件路径」的标记。
 *
 * 审核方说「需要 reviewDataDirectory.ts」时，插件要能把它翻译成工作区里的真实文件，
 * 否则只能等 worker 下一轮自己贴——那正是「证据不可见却让 worker 重做」的老问题。
 * 只做形态匹配，是否真实存在由调用方 stat 校验。
 * @param {string} text 任意文本。
 * @returns {string[]} 候选路径（去重，按出现顺序）。
 */
function extractPathCandidates(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const pattern = /(?:[A-Za-z]:)?[\w@.\-]+(?:[\\/][\w@.\- ]+)*\.[A-Za-z0-9]{1,8}\b/g
  const seen = []
  for (const match of text.match(pattern) ?? []) {
    const cleaned = match.trim().replace(/^[./\\]+/, '').replace(/\\/g, '/')
    if (cleaned.length === 0 || cleaned.length > 200) continue
    // 排除明显不是路径的（IP、版本号、纯小数），也排除带空格的 URL 片段。
    if (/^\d+(?:\.\d+)+$/.test(cleaned)) continue
    if (/\s{2,}/.test(cleaned)) continue
    if (!seen.includes(cleaned)) seen.push(cleaned)
  }
  return seen
}

/**
 * 把「任务/验收标准/上下文/审核方诉求」里点名的文件，解析成工作区里真实存在的相对路径。
 *
 * 只写文件名（`reviewDataDirectory.ts`）时，先按工作目录直接试，再在有限深度内按文件名找；
 * 找不到就丢弃——不猜、不报错。这样审核方要材料时能立刻拿到，不必等 worker 下一轮重贴。
 * @param {string} root 工作目录。
 * @param {string[]} texts 待扫描的文本。
 * @param {string[]} ignore 扫描时要跳过的目录名。
 * @param {AbortSignal} [signal] 取消信号。
 * @param {number} [limit] 最多解析出多少个路径。
 * @returns {Promise<string[]>} 真实存在的路径（相对 root 的写法，绝对项保持绝对）。
 */
export async function resolveReferencedPaths(root, texts, ignore, signal, limit = 10) {
  if (typeof root !== 'string' || root.length === 0) return []
  const candidates = []
  for (const text of texts) {
    for (const candidate of extractPathCandidates(text)) {
      if (!candidates.includes(candidate)) candidates.push(candidate)
    }
  }
  if (candidates.length === 0) return []
  const ignoreSet = new Set(Array.isArray(ignore) ? ignore : [])
  const found = []
  const searchByName = async (basename) => {
    // 只按文件名找：深度受限、命中即返回，避免在大型仓库里做全量遍历。
    const queue = [{ dir: root, depth: 0 }]
    const matches = []
    while (queue.length > 0 && matches.length < 3) {
      signal?.throwIfAborted?.()
      const { dir, depth } = queue.pop()
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (ignoreSet.has(entry.name)) continue
        const full = join(dir, entry.name.replace(/[\\/]/g, ''))
        if (entry.isFile() && entry.name === basename) {
          matches.push(relative(root, full).replace(/\\/g, '/'))
          if (matches.length >= 3) break
        } else if (entry.isDirectory() && depth < 4) {
          queue.push({ dir: full, depth: depth + 1 })
        }
      }
    }
    return matches
  }
  for (const candidate of candidates) {
    if (found.length >= limit) break
    signal?.throwIfAborted?.()
    const absolute = isAbsolutePath(candidate.replace(/\\/g, '/'))
    const direct = absolute ? candidate : join(root, candidate)
    try {
      const info = await stat(direct)
      if (info.isFile()) {
        const entry = absolute ? candidate.replace(/\\/g, '/') : relative(root, direct).replace(/\\/g, '/')
        if (!found.includes(entry)) found.push(entry)
        continue
      }
    } catch {
      // 直接路径不存在：下面按文件名再找一次。
    }
    const basename = candidate.replace(/\\/g, '/').split('/').pop() ?? ''
    if (basename.length === 0 || basename.length > 120) continue
    for (const match of await searchByName(basename)) {
      if (found.length >= limit) break
      if (!found.includes(match)) found.push(match)
    }
  }
  return found
}

/** 执行者报告末尾结构化验证记录的开始 / 结束标记。 */
export const VERIFICATION_OPEN = '<!-- relay-verification -->'
export const VERIFICATION_CLOSE = '<!-- /relay-verification -->'

/** 结构化验证记录的展示上限：防止执行者回传大量命令/输出把审核上下文撑爆。 */
export const VERIFICATION_MAX_COMMANDS = 20
export const VERIFICATION_MAX_COMMAND_CHARS = 500
export const VERIFICATION_MAX_OUTPUT_CHARS = 4000
export const VERIFICATION_MAX_TOTAL_CHARS = 16000
export const VERIFICATION_MAX_NOTES_CHARS = 800

/**
 * 从执行者报告里解析结构化的验证记录。
 *
 * 约定：报告末尾用 `<!-- relay-verification -->` 与 `<!-- /relay-verification -->` 包住一个 JSON 对象，
 * 形如 `{"commands":[{"command":"...","exit_code":0,"output":"..."}],"notes":"..."}`。
 * 这里只做格式校验与归一化，**不重新执行命令**，也不改写命令与输出内容。
 * @param {string} text 执行者本轮完整报告。
 * @returns {{status: 'ok'|'missing'|'invalid', commands: Array<{command: string, exit_code: number|null, output: string}>, notes: string, error: string}}
 *   status: ok=格式完整；missing=没有该块；invalid=有块但格式不合法（附 error）。
 */
export function extractVerificationEvidence(text) {
  const raw = typeof text === 'string' ? text : ''
  const start = raw.lastIndexOf(VERIFICATION_OPEN)
  if (start < 0) {
    return { status: 'missing', commands: [], notes: '', error: '执行者报告末尾没有结构化验证记录块' }
  }
  const afterStart = raw.slice(start + VERIFICATION_OPEN.length)
  const end = afterStart.indexOf(VERIFICATION_CLOSE)
  if (end < 0) {
    return { status: 'invalid', commands: [], notes: '', error: '结构化验证记录缺少结束标记' }
  }
  const body = afterStart.slice(0, end).trim()
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch (error) {
    return { status: 'invalid', commands: [], notes: '', error: `结构化验证记录不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', commands: [], notes: '', error: '结构化验证记录必须是 JSON 对象' }
  }
  if (!Array.isArray(parsed.commands)) {
    return { status: 'invalid', commands: [], notes: '', error: '结构化验证记录缺少 commands 数组' }
  }
  const commands = []
  let outputBudget = VERIFICATION_MAX_TOTAL_CHARS
  let omittedForCount = 0
  let omittedForBudget = 0
  let truncatedOutputs = 0
  for (const [index, item] of parsed.commands.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { status: 'invalid', commands: [], notes: '', error: `commands[${index}] 必须是对象` }
    }
    if (typeof item.command !== 'string' || item.command.trim().length === 0) {
      return { status: 'invalid', commands: [], notes: '', error: `commands[${index}].command 必须是非空字符串` }
    }
    if (typeof item.output !== 'string') {
      return { status: 'invalid', commands: [], notes: '', error: `commands[${index}].output 必须是字符串（原始输出）` }
    }
    const exit = item.exit_code
    if (!(exit === null || (typeof exit === 'number' && Number.isInteger(exit)))) {
      return { status: 'invalid', commands: [], notes: '', error: `commands[${index}].exit_code 必须是整数或 null` }
    }
    // 超出条数 / 输出预算的命令不静默丢弃：在 notes 里如实写明省略了多少条。
    if (commands.length >= VERIFICATION_MAX_COMMANDS) {
      omittedForCount += 1
      continue
    }
    if (outputBudget <= 0) {
      omittedForBudget += 1
      continue
    }
    const outLimit = Math.min(VERIFICATION_MAX_OUTPUT_CHARS, outputBudget)
    const originalOutput = item.output
    const output = originalOutput.length <= outLimit ? originalOutput : clip(originalOutput, outLimit)
    if (output !== originalOutput) truncatedOutputs += 1
    outputBudget -= Math.min(originalOutput.length, outLimit)
    commands.push({
      command: clip(item.command, VERIFICATION_MAX_COMMAND_CHARS),
      exit_code: exit,
      output,
    })
  }
  const rawNotes = typeof parsed.notes === 'string' ? parsed.notes : ''
  const noteParts = []
  if (rawNotes.length > 0) noteParts.push(clip(rawNotes, VERIFICATION_MAX_NOTES_CHARS))
  if (omittedForCount > 0) {
    noteParts.push(`（插件已省略 ${omittedForCount} 条验证命令：共 ${parsed.commands.length} 条，超过展示上限 ${VERIFICATION_MAX_COMMANDS} 条）`)
  }
  if (omittedForBudget > 0) {
    noteParts.push(`（插件已省略 ${omittedForBudget} 条验证命令：验证输出合计超过 ${VERIFICATION_MAX_TOTAL_CHARS} 字符预算）`)
  }
  if (truncatedOutputs > 0) {
    noteParts.push(`（插件已截断 ${truncatedOutputs} 条命令的输出：单条上限 ${VERIFICATION_MAX_OUTPUT_CHARS} 字符、合计上限 ${VERIFICATION_MAX_TOTAL_CHARS} 字符）`)
  }
  return { status: 'ok', commands, notes: noteParts.join('\n'), error: '' }
}

/**
 * 去掉报告末尾的结构化验证记录块，避免同一份内容在审核载荷里重复出现。
 * @param {string} text 执行者本轮完整报告。
 * @returns {string} 去掉验证块后的报告正文。
 */
export function stripVerificationBlock(text) {
  const raw = typeof text === 'string' ? text : ''
  const start = raw.lastIndexOf(VERIFICATION_OPEN)
  if (start < 0) return raw
  const afterStart = raw.slice(start + VERIFICATION_OPEN.length)
  const end = afterStart.indexOf(VERIFICATION_CLOSE)
  if (end < 0) return raw
  return (raw.slice(0, start) + afterStart.slice(end + VERIFICATION_CLOSE.length)).trim()
}

/**
 * 组装审核方看到的一份证据材料。
 * @param {object} params 参数集合。
 * @returns {string} 待审核的 JSON 文本。
 */
export function reviewerPayload(params) {
  const { input, round, attempt, delta, scanEnabled, truncated, previousIssues, scanScope, fileEvidence, evidenceRound, verification } = params
  const evidenceItems = Array.isArray(fileEvidence) ? fileEvidence : []
  const readable = evidenceItems.filter((item) => item?.status === 'ok')
  return JSON.stringify({
    task: input.task,
    acceptance_criteria: input.acceptance || '（未提供，请按任务本身判断完成度）',
    context: input.context || undefined,
    working_directory: input.cwd || undefined,
    round,
    // 补证据重审时要说清「这是第几次补材料」，否则审核方会以为自己看的是同一份东西。
    evidence_round: evidenceRound ?? 0,
    workspace_evidence: scanEnabled
      ? {
        note: scanScope.length > 0
          ? `派活前后对工作目录下这些范围做指纹比对的结果：${scanScope.join('、')}。范围之外的改动与本次派活无关，不要计入。truncated=true 表示扫描达到上限，证据不完整。`
          : '派活前后对整个工作目录做指纹比对的结果；该目录可能同时被其他会话写入，与本任务无关的改动不要计入执行者的违规。truncated=true 表示扫描达到上限，证据不完整。',
        scope: scanScope.length > 0 ? scanScope : '（整个工作目录）',
        truncated,
        changed_files: delta.changed,
        added_files: delta.added,
        removed_files: delta.removed,
        change_count: delta.total,
        no_change: delta.total === 0,
      }
      : {
        note: '本次未启用工作区指纹比对，因此没有「哪些文件变了」的清单。'
          + '下面的 changed_file_contents 是按任务、验收标准与补充上下文里点名的文件（以及本轮 worker 实际写到的文件）直接从磁盘读出的内容，'
          + '同样可以直接核对，不要因为缺少指纹就判「无证据」。',
        change_count: null,
        no_change: false,
      },
    // 文件的实际内容：审核方据此直接核对实现，不必只凭 worker 自述。
    changed_file_contents: readable.length > 0
      ? {
        note: '下面是从磁盘直接读出的文件内容（大文件已按「头 + 中段声明骨架 + 尾」截断，truncated=true 表示省略了中间实现）。'
          + 'reason 说明为什么给你这份文件：changed=本轮指纹变更，added=本轮新增，referenced=任务/验收标准/上下文里点名，'
          + 'history=前几轮改过，requested=你上一轮点名要的材料。'
          + '这些内容优先于 worker 自述：自述与代码不一致时以代码为准。'
          + '如果你要的证据仍然不在这里，把 evidence_gap 设为 true 并在 evidence_needed 里写出确切路径。',
        files: evidenceItems,
      }
      : {
        note: evidenceItems.length > 0
          ? '本轮没有读到任何可核对的正文，逐项状态见 files。'
          : '本轮没有可读取的文件正文（未启用指纹且任务里没有点名文件）。',
        files: evidenceItems,
      },
    previous_rejection: previousIssues.length > 0 ? previousIssues : undefined,
    // 结构化验证记录：worker 在报告末尾按协议回传，由插件解析。插件不重新执行命令。
    verification_evidence: verification !== undefined && verification !== null
      ? {
        note: '执行者按协议在报告末尾回传的结构化验证记录，插件只校验格式并原样呈现，未重新执行这些命令。'
          + 'status=ok 表示格式完整；missing 表示报告里没有该块；invalid 表示块存在但格式非法（error 说明原因）。'
          + 'command 与 output 为执行者自述的原始命令与原始输出，exit_code 为执行者自述的退出码；'
          + '当验收标准要求跑命令或测试时，据此核对退出码与输出是否满足，不要只凭报告正文里的「已通过」。',
        ...verification,
      }
      : {
        note: '本次审核载荷未附带结构化验证记录（旧调用或未启用），请按 worker_report 与文件内容判断。',
        status: 'missing',
        commands: [],
      },
    worker_report: attempt,
  }, null, 2)
}

/**
 * 读取给审核方核对的文件正文。
 *
 * 证据范围不再只等于「本轮指纹变更的文件」：那会让审核方在两种常见情形下变成瞎子——
 *   · 任务要求核对的是既有文件（指纹没变，但它们才是判定依据）；
 *   · 关掉指纹比对（verify_workspace:false）时变更清单恒为空，所有正文都没了。
 * 所以候选来自三处并按可信度排序：本轮变更 → 任务/验收标准/上下文点名 → 历史轮次产物
 * → 审核方点名要的材料。存在性由 stat 校验，读不到就如实记状态，不中断审核。
 * @param {string} root 工作目录。
 * @param {{added: string[], changed: string[]}} delta 本轮变更摘要。
 * @param {AbortSignal} [signal] 取消信号。
 * @param {{targets?: Array<{path: string, reason: string}>, perFile?: number, total?: number}} [options]
 *   额外候选、单文件与总预算覆盖。
 * @returns {Promise<Array<object>>} 逐文件证据。
 */
export async function collectFileEvidence(root, delta, signal, options = {}) {
  const perFile = typeof options.perFile === 'number' && options.perFile > 0 ? options.perFile : EVIDENCE_PER_FILE
  const total = typeof options.total === 'number' && options.total > 0 ? options.total : EVIDENCE_TOTAL
  const candidates = []
  const pushCandidate = (path, reason) => {
    if (typeof path !== 'string' || path.length === 0) return
    const normalized = path.replace(/\\/g, '/')
    if (candidates.some((item) => item.path === normalized)) return
    candidates.push({ path: normalized, reason })
  }
  // 审核方点名要的材料排最前：它是「为什么这次要重审」的直接原因。
  for (const target of Array.isArray(options.targets) ? options.targets : []) {
    pushCandidate(target?.path, target?.reason ?? 'requested')
  }
  for (const entry of [...(delta?.changed ?? [])]) pushCandidate(entry, 'changed')
  for (const entry of [...(delta?.added ?? [])]) pushCandidate(entry, 'added')
  for (const entry of [...(delta?.removed ?? [])]) pushCandidate(entry, 'removed')

  const evidence = []
  let budget = total
  for (const candidate of candidates) {
    if (evidence.length >= EVIDENCE_MAX_FILES) {
      evidence.push({ path: candidate.path, reason: candidate.reason, status: 'skipped_count' })
      continue
    }
    signal?.throwIfAborted?.()
    if (budget <= 0) {
      evidence.push({ path: candidate.path, reason: candidate.reason, status: 'skipped_budget' })
      continue
    }
    // delta 的 key 可能已经是绝对路径（scope 用绝对路径时，前缀就是那个绝对项），
    // 此时 `join(root, key)` 会拼成 `root/delta_key` 这种不存在的路径，证据全部读不到。
    // 统一交给 resolveScanPath：绝对路径原样用，相对路径才拼 root。
    const full = resolveScanPath(root, candidate.path)
    let info
    try {
      info = await stat(full)
    } catch {
      evidence.push({ path: candidate.path, reason: candidate.reason, status: 'unreadable' })
      continue
    }
    if (!info.isFile()) {
      evidence.push({ path: candidate.path, reason: candidate.reason, status: 'not_a_file' })
      continue
    }
    if (info.size > EVIDENCE_MAX_BYTES) {
      evidence.push({ path: candidate.path, reason: candidate.reason, status: 'too_large', bytes: info.size })
      continue
    }
    let text
    try {
      text = await readFile(full, 'utf8')
    } catch {
      evidence.push({ path: candidate.path, reason: candidate.reason, status: 'unreadable' })
      continue
    }
    // 含 NUL 的按二进制处理：读成文本会变乱码，进审核上下文没有意义。
    if (text.includes('\u0000')) {
      evidence.push({ path: candidate.path, reason: candidate.reason, status: 'binary', bytes: info.size })
      continue
    }
    const limit = Math.min(perFile, budget)
    const clipped = clipCode(text, limit)
    evidence.push({
      path: candidate.path,
      reason: candidate.reason,
      status: 'ok',
      bytes: info.size,
      lines: text.length === 0 ? 0 : text.split('\n').length,
      // 原文件本身是否已经读全（审核方据此判断自己看到的是不是完整文件）。
      complete: clipped.elided === false,
      truncated: clipped.elided,
      ...clipped.elided ? { elided_lines: clipped.elidedLines } : {},
      content: clipped.text,
    })
    budget -= Math.min(text.length, limit)
  }
  return evidence
}
