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
// 四个相对现成插件的差异点：
//   1. delivery: 'caller' —— 子代理结果由工具内部 await，不往父会话注入
//      完成通知，审核环在工具内闭环，主模型上下文只看到最终结论。
//   2. 审核方用 ctx.llm 直接发起一次无工具的模型调用：没有文件系统、没有
//      写权限、没有 shell，天然不可能"顺手改坏东西"，也不消耗子代理名额。
//   3. 工作区指纹 —— 派活前后对 cwd 做 (size, mtime) 快照比对。worker 声称
//      改好了但工作区没有任何变化时，把这件事作为证据交给审核方，堵掉
//      "嘴上说做完了"。连续两轮指纹相同则提前终止，不空转。
//   4. 人在环上 —— 派发前把这次派活的全部参数摊成一张清单请人过目；
//      连续驳回达到阈值后停下来，让人选「再跑一轮 / 调整方案 / 照此接收」。
//      人工节点走 userQuestions 服务，缺服务或调用方是子代理时安静降级，
//      绝不因为「问不到人」把整次派活搞挂。

import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

export const name = 'relay'
export const inject = ['tools', 'subagents', 'llm', 'systemPrompt']
// 仅用于测试：导出证据读取、载荷组装与路径归一化，便于在不启动模型的条件下验证
// 审核方实际收到什么、以及扫描范围解析成什么路径。
export { collectFileEvidence, reviewerPayload, normalizeIncludes, resolveScanPath }

/**
 * 交给审核方的证据里，单个改动文件最多读多少字符。
 * 审核方需要看到真实的代码片段才能核对，但整仓库全量塞进去会撑爆上下文，
 * 所以按「变更文件」逐个读、每个截断，并有总预算。
 */
const EVIDENCE_PER_FILE = 9000
/** 审核方明确要材料时，单文件放大到这个上限（仍保留结构骨架，不整文灌进去）。 */
const EVIDENCE_PER_FILE_EXPANDED = 24000
/** 一轮最多附多少个文件的正文（超出只给文件名清单）。 */
const EVIDENCE_MAX_FILES = 12
/** 一轮附带的文件正文总字符预算。 */
const EVIDENCE_TOTAL = 60000
/** 审核方点名要材料、或补充取证的预算。 */
const EVIDENCE_TOTAL_EXPANDED = 160000
/** 超过这个大小的文件不读正文，只报大小（多半是数据/二进制，不该进审核上下文）。 */
const EVIDENCE_MAX_BYTES = 512 * 1024
/** 每一轮里最多允许「补证据后重审」几次（不计入 worker 轮次）。 */
const EVIDENCE_RETRY_LIMIT = 2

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
  '2a. changed_file_contents 是评审方可直接核对的真实代码/文本（从磁盘读出），它的证据力高于 worker_report。'
    + 'worker 说改了 A、代码里确实是 A，就算满足；worker 说得天花乱坠但代码没改或没落地，算不满足。',
  '2b. 只有当「交付物里确实缺少判定所需的内容」时才判不通过，并明确指出缺哪一项。'
    + '如果代码本身已经能证明，就不要以「worker 没有贴出源码」为由驳回——那属于重复要求。',
  '3. 客观证据优先于执行者的自述。执行者声称改了文件但工作区指纹显示无变化，这是严重问题，必须列为 blocker。',
  '4. 工作区指纹是整个工作目录的比对结果，而该目录可能同时被其他会话写入。**不要把与任务无关的文件改动直接算作执行者的违规**；只有在改动确实落在任务目标范围内、或执行者的自述与证据直接矛盾时，才据此判定。',
  '5. 空话、占位符、TODO、只改了注释、只写了计划没落地、把任务重述一遍当成完成 —— 一律不通过。',
  '6. 不要替执行者补全缺失的实现。你只判定，不施工。',
  '7. 区分「产物不合格」与「材料没给够」：如果交付物看起来已经做了，你只是**看不到**判定所需的那个文件/那段代码/那条命令输出，'
    + '这属于材料问题，不要当成产物缺陷。这种情况必须把 evidence_gap 设为 true，'
    + '并在 evidence_needed 里逐条写出你要的具体文件路径（相对工作目录）或具体材料，'
    + '插件会先把这些材料补给你重审，而不是让执行者盲目重做。只有产物本身有问题时才把 evidence_gap 设为 false。',
  '',
  '只输出一个 JSON 对象，不要任何解释性前后缀，不要 markdown 代码围栏。格式：',
  '{"passed": boolean, "score": 0-100 的整数, "summary": "一句话结论", "evidence_gap": boolean, "evidence_needed": ["你要的材料"], "issues": [{"severity": "blocker" | "major" | "minor", "problem": "具体问题", "fix_hint": "该怎么改"}]}',
  '',
  '判定规则：issues 里只要存在 blocker 或 major，passed 必须为 false；全部通过时 issues 为空数组。',
  'evidence_gap=true 时 issues 仍要写清「缺哪份材料导致无法判定」，并通过时 evidence_gap 必须为 false。',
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
  const human = source.humanReview !== null && typeof source.humanReview === 'object' ? source.humanReview : {}
  const ignore = Array.isArray(scan.ignore) && scan.ignore.length > 0
    ? scan.ignore.filter((item) => typeof item === 'string' && item.length > 0)
    : DEFAULT_IGNORE
  return {
    toolName: typeof source.toolName === 'string' && source.toolName.length > 0 ? source.toolName : 'relay',
    subagentProvider: typeof source.subagentProvider === 'string' && source.subagentProvider.length > 0
      ? source.subagentProvider
      : 'spawn',
    maxRounds: clampInt(source.maxRounds, 3, 1, 6),
    humanReview: {
      // 派发前把这次派活的参数摊成一张清单请人过目。关掉即回到「有没有人都照跑」。
      confirmBeforeStart: human.confirmBeforeStart !== false,
      // 连续被驳回这么多轮后停下来请人拍板；0 或负数 = 不升级，一直跑到轮次用尽。
      escalateAfter: clampInt(human.escalateAfter, 3, 0, 6),
    },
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
 *
 * 绝对路径（Windows 的 `D:/xxx`、POSIX 的 `/xxx`、UNC 的 `//host/share`）
 * 必须原样保留盘符/根，不能当成相对路径处理——否则会被拼到 cwd 下面，
 * 变成一个不存在的路径，扫描结果恒为空。见 resolveScanPath。
 * @param {unknown} value 配置值。
 * @returns {string[]} 归一化后的子路径列表。
 */
function normalizeIncludes(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const unified = item.trim().replace(/\\/g, '/')
    if (unified.length === 0 || unified === '.') continue
    // 绝对路径只去掉末尾斜杠，但必须留住根标记本身：
    // 无脑 replace(/\/+$/, '') 会把 "C:/" 削成 "C:"（不再被 isAbsolutePath 认作绝对路径，
    // 随后被拼到 cwd 下面变成 "D:/work/C:"），把 "/" 削成空串而被整个丢弃 ——
    // 两种都会让扫描范围静默失效。所以先拆出根标记，再清尾巴。
    const absolute = isAbsolutePath(unified)
    let cleaned
    if (absolute) {
      const { root, rest } = splitAbsoluteRoot(unified)
      // 残缺 UNC（`//`、`//host`）没有可用的共享根，丢弃而不是猜一个。
      if (root.length === 0) continue
      const tail = rest.replace(/^\/+|\/+$/g, '')
      cleaned = tail.length === 0
        ? root
        // 根标记有时自带尾斜杠（`C:/`、`/`），有时没有（UNC 的 `//host/share`），
        // 不能一律再补一个，否则出现 `C://proj`。
        : `${root.endsWith('/') ? root : `${root}/`}${tail}`
    } else {
      cleaned = unified.replace(/^\/+|\/+$/g, '')
    }
    if (cleaned.length === 0 || cleaned === '.') continue
    if (!list.includes(cleaned)) list.push(cleaned)
  }
  return list
}

/**
 * 把一个绝对路径拆成「根标记 + 其余部分」。
 *
 * 只有拆出根，才能既去掉末尾多余斜杠、又不在 `C:/`、`/` 这种根路径上把根一起削掉。
 * 只做形态判断，不访问文件系统。
 * @param {string} value 已把反斜杠换成正斜杠的绝对路径。
 * @returns {{root: string, rest: string}} 根标记与其余部分；root 为空表示残缺 UNC。
 */
function splitAbsoluteRoot(value) {
  const drive = /^([A-Za-z]:)\/*/.exec(value)
  if (drive !== null) return { root: `${drive[1]}/`, rest: value.slice(drive[0].length) }
  if (value.startsWith('//')) {
    const unc = /^(\/\/[^/]+\/[^/]+)\/*/.exec(value)
    if (unc !== null) return { root: unc[1], rest: value.slice(unc[0].length) }
    // `//` 或 `//host`：没有共享名，构不成可用的 UNC 根。
    return { root: '', rest: '' }
  }
  if (value.startsWith('/')) return { root: '/', rest: value.slice(1) }
  return { root: '', rest: value }
}

/**
 * 判断一个已统一为正斜杠的路径是否为绝对路径。
 *
 * 认三种形态：Windows 盘符（`C:/`）、UNC（`//server/share`）、POSIX 根（`/`）。
 * 只做形态判断，不访问文件系统。
 * @param {string} value 已把反斜杠换成正斜杠的路径。
 * @returns {boolean} true 表示绝对路径。
 */
function isAbsolutePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (/^[A-Za-z]:\//.test(value)) return true
  if (value.startsWith('//')) return true
  return value.startsWith('/')
}

/**
 * 把一个扫描范围项解析成实际文件系统路径。
 *
 * 绝对路径原样返回；相对路径按 root 拼接。这是「项目在别的盘/别的目录」
 * 这种派活能正确比对指纹的前提。
 * @param {string} root 工作目录。
 * @param {string} entry 归一化后的扫描范围项。
 * @returns {string} 实际路径。
 */
function resolveScanPath(root, entry) {
  return isAbsolutePath(entry) ? entry : join(root, entry)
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
  // 范围项可能是绝对路径（项目在别的盘/目录），统一交给 resolveScanPath 解析。
  const queue = includes.length > 0
    ? includes.map((entry) => ({ dir: resolveScanPath(root, entry), depth: 0, prefix: entry }))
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
function clipCode(text, limit) {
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
 * @param {{allowBare?: boolean}} [options] allowBare=true 表示「只给了路由、没给动词」也算（用于专门的换人提问）。
 * @returns {{provider: string, model: string}|undefined} 目标路由。
 */
function parseRouteSwitch(guidance, options = {}) {
  const text = typeof guidance === 'string' ? guidance.trim() : ''
  if (text.length === 0) return undefined
  const hasSwitchVerb = /换|改成|改到|改用|改用|切换|使用|\buse\b|\bswitch\b|\bchange\b/i.test(text)
  if (!hasSwitchVerb && options.allowBare !== true) return undefined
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
    return { provider, model }
  }
  return undefined
}

/**
 * 把这次派活里「应该给审核方看的既有文件」收集起来。
 *
 * 顺序即优先级：本轮变更 → 任务/验收标准/上下文点名 → 前几轮产物与备份类文件
 * → 审核方点名要的材料。后三者都是「指纹里看不到、但判定必须看」的证据。
 * @param {object} params 参数集合。
 * @returns {Array<{path: string, reason: string}>} 候选清单。
 */
function evidenceTargets(params) {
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
  const passed = parsed.passed === true && blocking.length === 0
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
    '收尾时必须给出结构化交付报告，让审核方一眼看清改了什么，不必逐个去核实。固定按下面五节写，缺节视为未完成：',
    '',
    '## 改动文件',
    '逐个列出完整路径，并附**实际落地后的关键代码片段**（每段 3–30 行，粘贴真实内容，不要写「已修改」代替）。',
    '新建文件要写出文件作用与核心实现；删除/改名要写明原路径与新路径。',
    '',
    '## 验证证据',
    '列出真正跑过的命令与**原始输出关键行及退出码**（例如 `pytest -q → 12 passed`、`vue-tsc → exit 0`）。',
    '没跑就写「未运行」。禁止编造命令输出或把计划写成已完成。',
    '',
    '## 验收标准对照',
    '逐条抄验收标准的每一条，后面直接写满足/未满足 + 一句依据（哪个文件、哪条命令）。',
    '',
    '## 未解决与残留风险',
    '如实写没做到的部分、已知限制、需要主模型或用户决定的事项；没有就写「无」。',
    '',
    '## 一句话结论',
    '用一句话说明这次交付是否可直接使用。',
    '',
    '报告要如实。没做到的事写没做到，不要粉饰。片段必须是落盘后的真实代码，不是设想。',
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

// ─────────────────────────────────────────────────────────── 人在环上
//
// 两处人工节点，都走 `userQuestions` 服务（不是 ctx.tools，所以与工具注册无关）：
//   · 派发前的确认清单 —— 把这次派活的全部参数摊开，人点「开始」才动手；
//   · 连续驳回后的升级 —— 人决定「再跑一轮 / 调整方案 / 照此接收」。
//
// 三条硬约束，决定了下面每个函数都要有兜底而不是抛错：
//   1. `ask()` 只接受「确实是存活根代理」的调用方；从 worker 里再问人会被
//      拒为 DELEGATED_CALLER。relay 本身可以被嵌套调用，所以这里的心理准备
//      是「问不到人」属于正常路径，不是异常路径。
//   2. 用户可能整批跳过：答案项的 selected 为空且无 custom。跳过 != 同意。
//   3. 插件不得因为 UI 缺失而崩：没有 userQuestions 服务时全套静默降级。

/** 人在环上的首选动作。升级时作为第一项，选它就默认继续。 */
const CONTINUE_LABEL = '继续（Recommended）'

/**
 * 读取能问人的 `userQuestions` 服务。
 *
 * 注意：Cordis 的 ctx 是代理，读取未在 inject 中声明的属性会直接抛
 * `cannot get property "userQuestions" without inject`。所以这里只走
 * `ctx.get()`，并把任何异常都兜成「问不到人」—— 绝不让问人这件事
 * 反过来把整次派活搞挂。
 * @param {object} ctx cordis 上下文。
 * @returns {object|undefined} 服务实例。
 */
function resolveUserQuestions(ctx) {
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get('userQuestions')
      if (service !== undefined && service !== null && typeof service.ask === 'function') return service
    }
  } catch {
    // 服务不存在、未注入、或上下文不活跃：一律按「问不到人」处理。
  }
  return undefined
}

/**
 * 判断当前调用方是不是子代理（子代理问不到人，没有必要发请求）。
 * 只看持久化在 Session header 上的委派深度，不看运行时 options —— 后者在
 * 根会话里也可能是 0，分不出层级。
 * @param {object} parent 父代理。
 * @returns {boolean} true 表示处在子代理层级。
 */
function isDelegatedCaller(parent) {
  const depth = parent?.session?.header?.delegationDepth
  return typeof depth === 'number' && Number.isSafeInteger(depth) && depth > 0
}

/**
 * 把一次请求的人机问答包成「绝不抛错」的一层。
 *
 * 技术实现上的坑：`askUserQuestion` 的 schema 要模型给 questions，
 * 而我们这边是插件自己问，所以直接调服务、不经过工具。服务抛的错码
 * （ASK_ABORTED / CALLER_NOT_LIVE / DELEGATED_CALLER / NO_PROVIDER…）
 * 在「问不到」这条线上是等价的，全部折算成一个 outcome 返回。
 * @param {object} params 参数集合。
 * @returns {Promise<{status: string, answers: Array<object>, message: string}>}
 *   status 取值：answered / skipped / unavailable / aborted / failed。
 */
async function askHuman(params) {
  const { service, request, parent, signal } = params
  if (service === undefined) {
    return { status: 'unavailable', answers: [], message: '当前运行环境没有用户交互服务（userQuestions），无法询问你，已按默认继续。' }
  }
  if (isDelegatedCaller(parent)) {
    return { status: 'unavailable', answers: [], message: 'relay 正在子代理里被调用，子代理不能向人类发问，已按默认继续。' }
  }
  if (signal?.aborted === true) {
    return { status: 'aborted', answers: [], message: '这次派活已经被取消，问题没有发出。' }
  }
  try {
    const answer = await service.ask({
      questions: request.questions,
      agent: parent,
      ...signal === undefined ? {} : { signal },
    })
    const answers = Array.isArray(answer?.answers) ? answer.answers : []
    return { status: 'answered', answers, message: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = typeof error?.code === 'string' ? error.code : ''
    if (code === 'ASK_ABORTED' || signal?.aborted === true) {
      return { status: 'aborted', answers: [], message }
    }
    // CONTINUED 之后才能回答、没有人接水管…：都属于「问不到人」，不是派活失败。
    return { status: 'unavailable', answers: [], message }
  }
}

/**
 * 从一批答案里取某个问题的作答。
 * @param {Array<object>} answers 服务回传的答案项。
 * @param {string} id 问题 id。
 * @returns {{selected: string[], custom: string, skipped: boolean}}
 */
function answerOf(answers, id) {
  const hit = Array.isArray(answers)
    ? answers.find((item) => item !== null && typeof item === 'object' && item?.id === id)
    : undefined
  const selected = Array.isArray(hit?.selected) ? hit.selected.filter((item) => typeof item === 'string') : []
  const custom = typeof hit?.custom === 'string' ? hit.custom : ''
  return { selected, custom, skipped: selected.length === 0 && custom.trim().length === 0 }
}

/**
 * 把「派发前的确认清单」摊给人类看。
 *
 * 设计意图来自实际踩过的坑：写错一个 routing id，模型不会告诉你——
 * 它会直接跑起来，跑完才发现派错了人。所以清单里除了任务内容，还必须
 * 把人一眼能挑出错的东西（模型、轮次、指纹范围、要不要问人）都写出来。
 * @param {object} params 参数集合。
 * @returns {Promise<{outcome: string, note: string, role: string}>}
 *   outcome 取值：started / stopped / unavailable / aborted。
 */
async function confirmBeforeStart(params) {
  const { service, task, acceptance, context, workerRoute, reviewerRoute, maxRounds, scanScope, parent, signal } = params
  const request = {
    questions: [
      {
        id: 'relay-dispatch',
        header: '确认清单',
        question: `即将派第 1 轮：worker=${workerRoute} reviewer=${reviewerRoute}，最多 ${maxRounds} 轮。现在开始吗？`,
        detail: [
          `【任务】\n${clip(task, 1200)}`,
          `【验收标准】\n${acceptance.length > 0 ? clip(acceptance, 800) : '（未填写 —— 审核方只能凭任务本身判断，容易放水）'}`,
          context.length > 0 ? `【补充上下文】\n${clip(context, 600)}` : '',
          `【指纹范围】${scanScope.length > 0 ? scanScope.join('、') : '整个工作目录'}`,
        ].filter((line) => line.length > 0).join('\n\n'),
        options: [
          { label: '开始执行', description: '派给 worker 动手，每轮产出后由 reviewer 判定。' },
          { label: '先别动手', description: '这次不派活，把上面的清单再返给我调整。' },
        ],
      },
      {
        id: 'relay-human',
        header: '人机节点',
        question: '跑到一半被连续驳回时，要不要停下来问你的意见？',
        options: [
          { label: '要，被驳回就问我', description: '推荐。每次审核驳回后都征求你的意见，避免继续替错误方向干活。' },
          { label: '只在连续驳回时问', description: '前两轮自动重做，第 3 轮起仍不通过才停下来。' },
          { label: '不用问，一路跑到通过或轮次用尽', description: '最省事，也最容易在错误方向上连跑满轮次。' },
        ],
      },
      {
        id: 'relay-acceptance',
        header: '验收标准',
        question: acceptance.length > 0
          ? '下面是这次交给审核方的验收标准。要改吗？'
          : '你还没写验收标准。要么现在补，要么承认审核方只能凭任务本身判断。',
        detail: acceptance.length > 0 ? clip(acceptance, 800) : '（空）',
        options: [
          { label: '就这么办', description: '按上面的内容交给审核方。' },
          { label: '我来改', description: '用自由文本写下真正的验收标准，它会覆盖这次的 acceptance。' },
        ],
      },
    ],
  }
  const result = await askHuman({ service, request, parent, signal })
  if (result.status === 'aborted') return { outcome: 'aborted', note: '派活已取消，没有发出确认请求。' }
  if (result.status !== 'answered') return { outcome: 'unavailable', note: result.message === '' ? '没有联系上你，按默认继续。' : result.message }

  const dispatch = answerOf(result.answers, 'relay-dispatch')
  const human = answerOf(result.answers, 'relay-human')
  const acceptanceAnswer = answerOf(result.answers, 'relay-acceptance')

  const notes = []
  if (dispatch.skipped) {
    notes.push('你跳过了派发确认，按「已经开始」继续。')
  } else if (dispatch.selected.length > 0 && dispatch.selected[0] !== '开始执行') {
    return { outcome: 'stopped', note: '你在确认清单上选择了「先别动手」，这次没有派活。', role: '' }
  }

  // 默认与配置同义：没作答就按「只在连续驳回时才打断我」。
  let mode = 'threshold'
  if (!human.skipped && human.selected.length > 0) {
    const picked = human.selected[0]
    if (picked.startsWith('要，被驳回就问我')) mode = 'always'
    else if (picked.startsWith('不用问')) mode = 'off'
  }
  if (human.skipped) notes.push('人机节点你没有作答，按「连续驳回才问」处理。')

  let acceptanceOverride = ''
  if (!acceptanceAnswer.skipped) {
    if (acceptanceAnswer.custom.trim().length > 0) {
      acceptanceOverride = acceptanceAnswer.custom.trim()
      notes.push('你改写了验收标准，改后的内容将作为唯一验收口径。')
    } else if (acceptanceAnswer.selected.length > 0 && acceptanceAnswer.selected[0] !== '就这么办') {
      return { outcome: 'stopped', note: '你选择了要改验收标准但没有给出内容，这次没有派活。', role: '' }
    }
  }
  return { outcome: 'started', note: notes.join(' '), mode, acceptanceOverride }
}

/**
 * 连续驳回到阈值之后，把决定权交回人类。
 * @param {object} params 参数集合。
 * @returns {Promise<{outcome: string, note: string, guidance: string}>}
 *   outcome 取值：continue / accept / stop / unavailable / aborted。
 */
async function escalateToHuman(params) {
  const { service, task, history, canContinue, parent, signal, workerRouteLabel = '' } = params
  const last = Array.isArray(history) && history.length > 0 ? history[history.length - 1] : undefined
  const issues = Array.isArray(last?.issues) ? last.issues : []
  const options = []
  if (canContinue) {
    options.push({ label: CONTINUE_LABEL, description: '带着下面这轮的驳回意见再跑一轮。' })
  }
  options.push(
    { label: '我都改好了，照此接收', description: '不再请审核方判定，直接把当前产物当成品交上来，并标注经过你本人确认。' },
    { label: '别跑了，到此为止', description: '停下来，把已产出的内容和未解决的问题原样交给我。' },
  )
  if (canContinue) {
    options.push({ label: '换一个执行者再跑', description: '在下面的「换成哪个执行者」里写 provider/model（如 yg/gpt-6.1-sol），我用新路由接着重做。' })
  }
  const request = {
    questions: [
      {
        id: 'relay-escalate',
        header: '需要你拍板',
        question: `已连续驳回 ${history.length} 轮，最后一轮的结论是：${last?.summary || '（无）'}。接下来怎么办？`,
        detail: [
          `【任务】\n${clip(task, 900)}`,
          `【最后一轮的问题】\n${issues.length > 0 ? clip(renderIssues(issues), 1400) : '（审核方没有列出问题）'}`,
        ].join('\n\n'),
        options,
      },
      {
        // 换执行者必须能拿到目标路由，否则「换一个执行者再跑」只是句口号，
        // 下一轮还是原模型，等于白问。
        id: 'relay-route',
        header: '换成哪个执行者',
        question: '要换成哪个 provider/model？写在这里就会真的切过去；不换就选下面第一项或留空。',
        detail: `当前执行者：${workerRouteLabel.length > 0 ? workerRouteLabel : '（未知）'}。写法示例：yg/gpt-6.1-sol 或 provider=yg model=gpt-6.1-sol。`,
        options: [
          { label: '不换，沿用当前执行者', description: '忽略这一项，继续用现在的模型重做。' },
        ],
      },
    ],
  }
  const result = await askHuman({ service, request, parent, signal })
  if (result.status === 'aborted') return { outcome: 'stop', note: '这次派活被取消了。', guidance: '' }
  if (result.status !== 'answered') return { outcome: 'unavailable', note: result.message === '' ? '没有答话' : result.message, guidance: '' }

  const item = answerOf(result.answers, 'relay-escalate')
  const routeAnswer = answerOf(result.answers, 'relay-route')
  const routeText = routeAnswer.custom.trim()
  if (item.skipped) return { outcome: 'unavailable', note: '你跳过了这次升级询问', guidance: '' }
  if (item.custom.trim().length > 0) {
    const custom = item.custom.trim()
    // 「work 换成 yg/gpt-6.1-sol 进行修改」：既是意见，也是换人指令，两样都要落地。
    const route = parseRouteSwitch(custom, { allowBare: true }) ?? (routeText.length > 0 ? parseRouteSwitch(routeText, { allowBare: true }) : undefined)
    return { outcome: 'continue', note: '你补充了意见。', guidance: custom, ...route === undefined ? {} : { route } }
  }
  const choice = item.selected[0] ?? ''
  if (choice.startsWith('我都改好了')) return { outcome: 'accept', note: '你本人确认接收当前产物。', guidance: '' }
  if (choice.startsWith('别跑了')) return { outcome: 'stop', note: '你选择了到此为止。', guidance: '' }
  if (choice.startsWith('换一个执行者')) {
    const route = routeText.length > 0 ? parseRouteSwitch(routeText, { allowBare: true }) : undefined
    if (route === undefined) {
      return {
        outcome: 'stop',
        note: '你选择了换执行者，但没给出可用的 provider/model（例如 yg/gpt-6.1-sol），这次先停。',
        guidance: '',
      }
    }
    return { outcome: 'continue', note: `你要换成 ${route.provider}/${route.model} 重做。`, guidance: '', route }
  }
  if (choice.startsWith('继续')) {
    const route = routeText.length > 0 ? parseRouteSwitch(routeText, { allowBare: true }) : undefined
    return { outcome: 'continue', note: '你选择了继续重做。', guidance: '', ...route === undefined ? {} : { route } }
  }
  return { outcome: 'stop', note: '不认识的选择，按停止处理。', guidance: '' }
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
async function resolveReferencedPaths(root, texts, ignore, signal, limit = 10) {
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

/**
 * 组装某一轮的 worker 用户消息。
 * @param {{task: string, acceptance: string, context: string, cwd: string}} input 任务输入。
 * @param {number} round 当前轮次（从 1 开始）。
 * @param {string} previous 上一轮交付物文本。
 * @param {Array<object>} issues 上一轮被驳回的问题清单。
 * @param {string[]} [humanGuidance] 人类在升级节点给出的直接指示（必须真的送到 worker 手里）。
 * @returns {string} 用户消息正文。
 */
function workerUserMessage(input, round, previous, issues, humanGuidance = []) {
  const sections = []
  const guidanceBlock = Array.isArray(humanGuidance) && humanGuidance.length > 0
    ? `<人工指示>\n以下是你必须优先执行的直接指示，来自任务发起人本人，优先级高于审核意见：\n${humanGuidance.map((line, index) => `${index + 1}. ${line}`).join('\n')}\n</人工指示>`
    : ''
  if (round === 1) {
    sections.push(`<任务>\n${input.task}\n</任务>`)
    if (input.acceptance) sections.push(`<验收标准>\n${input.acceptance}\n</验收标准>`)
    if (input.context) sections.push(`<补充上下文>\n${input.context}\n</补充上下文>`)
    if (input.cwd) sections.push(`<工作目录>\n${input.cwd}\n</工作目录>\n所有文件操作都在这个目录下进行；它与当前会话所在目录不同，以这里为准。`)
    if (guidanceBlock) sections.push(guidanceBlock)
  } else {    sections.push(
      `这是第 ${round} 轮。你上一轮的交付物被独立审核驳回，请只修被指出的问题，已经通过的部分不要推倒重来。`,
      `<任务>\n${input.task}\n</任务>`,
    )
    if (input.acceptance) sections.push(`<验收标准>\n${input.acceptance}\n</验收标准>`)
    if (input.context) sections.push(`<补充上下文>\n${input.context}\n</补充上下文>`)
    if (input.cwd) sections.push(`<工作目录>\n${input.cwd}\n</工作目录>\n所有文件操作都在这个目录下进行；它与当前会话所在目录不同，以这里为准。`)
    if (guidanceBlock) sections.push(guidanceBlock)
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
  const { input, round, attempt, delta, scanEnabled, truncated, previousIssues, scanScope, fileEvidence, evidenceRound } = params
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
async function collectFileEvidence(root, delta, signal, options = {}) {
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
    let model = str(requested?.model) || fallback.model || inheritedModel
    const reasoningEffort = str(requested?.reasoning_effort) || fallback.reasoningEffort || inheritedEffort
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
   * @returns {Promise<string>} 提示文本，可能为空串。
   */
  async function routeHint() {
    try {
      if (typeof ctx.llm?.listProviders !== 'function') return ''
      const providers = await ctx.llm.listProviders()
      if (!Array.isArray(providers) || providers.length === 0) return ''
      const ids = providers
        .map((item) => (item !== null && typeof item === 'object' ? str(item.id) || str(item.provider) : ''))
        .filter((id) => id.length > 0)
      if (ids.length === 0) return ''
      const lines = ['当前可用的 provider：' + ids.join('、') + '。',
        '提示：provider 与 model 分开填——provider 只写厂商名（如 "yg"），model 只写模型名（如 "gpt-6.1-sol"），不要在 model 里重复 provider 前缀。']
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
      const detail = error instanceof Error ? error.message : String(error)
      const hint = await routeHint()
      throw new Error(
        `relay: ${role} 路由 "${route.provider}/${route.model}" 不可用：${detail}。`
        + (hint.length > 0 ? `\n${hint}` : '调用 relay_routes 可查看当前可用的 provider/model。'),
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
    const { prompt, route, parent, signal, round, cwd } = params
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
        // 子代理的工作目录必须显式传给 startActivation：不传时官方实现会退回
        // `workingDirectory.ensure(parent)`，即沿用会话目录 —— 于是任务要改的
        // 项目在别的目录时，worker 在会话目录里干活，而指纹比对与证据读取都看
        // workspace，两边对不上，审核方只看到「零改动」。
        // 官方 SubagentStartRequest 支持 cwd?:string，绝对路径直接生效。
        ...cwd ? { cwd } : {},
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
    try {
      return await runReviewerActive(params)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      // 热停用后旧调用仍可能等到 worker 返回；不能丢掉交付报告或继续派活。
      if (!/cannot get (?:required service|property).*inactive context/i.test(detail)) throw error
      return {
        raw: '',
        verdict: {
          passed: false,
          score: null,
          interrupted: true,
          summary: '插件重载导致审核未执行或未完成；已保留执行者报告，未获得有效独立审核结论。',
          issues: [{
            severity: 'blocker',
            problem: '插件被停用或重载，旧调用上下文失效，不能继续调用审核服务。',
            fix_hint: '不要重做已完成的工作；待插件稳定后，依据保留的执行者报告与现有文件单独复核。',
          }],
        },
      }
    }
  }

  async function runReviewerActive(params) {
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
        description: '是否对工作目录做改动指纹比对，默认开启。纯咨询类、或只核对既有文件的任务可以关掉；'
          + '关掉只是没有「哪些文件变了」的清单，审核方仍会收到任务里点名文件的实际内容。',
      },
      scope: {
        type: 'array',
        description: '限定指纹比对的子路径，例如 ["src/api"]。可以是相对当前工作目录的路径，'
          + '也可以是绝对路径（项目在别的盘/目录时必须用绝对路径，否则扫不到）。'
          + '省略则比对整个工作目录。工作目录被多个会话共用时强烈建议指定，'
          + '否则别的会话写的文件会被算到执行者头上。',
        items: { type: 'string' },
      },
      workspace: {
        type: 'string',
        description: '实际被修改的项目根目录（绝对路径）。当前会话的工作目录与要改的项目不在同一处时必填——'
          + '例如会话在 D:\\workspace，而任务要改 D:\\webgis\\some-project。'
          + '指定后，指纹比对、改动文件内容读取、以及执行者的工作目录都会以它为准。'
          + '省略则使用当前会话的工作目录。',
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
            worker_route: { type: 'string', description: '本轮执行者路由 provider/model。' },
            reviewer_route: { type: 'string', description: '本轮审核方路由 provider/model。' },
            worker_report: { type: 'string', description: '本轮执行者交回的完整报告。' },
            evidence_round: {
              type: 'integer',
              description: '审核方说材料不够后，插件补材料重审了几次（不消耗执行轮次）。0 表示一次补审都没有。',
            },
          },
          required: ['round', 'worker_stop', 'passed', 'summary', 'issues', 'change_count'],
          additionalProperties: false,
        },
      },
      stopped_reason: { type: 'string', description: '为什么停下：approved / human-accepted / human-stopped / declined / max-rounds / no-progress / aborted / plugin-reloaded。' },
      warning: { type: 'string', description: '需要提醒用户的地方，例如 worker 与 reviewer 用了同一个模型。' },
      human: {
        type: 'object',
        description: '人在环上的执行情况：谁在哪一步被问到、问了什么、答了什么。',
        properties: {
          available: { type: 'boolean', description: '当前环境能不能问到人。' },
          confirmed: { type: 'boolean', description: '派发前的确认清单是否真的过目了。' },
          mode: { type: 'string', description: '被驳回后何时征求人意见：always / threshold / off。' },
          decisions: { type: 'integer', description: '实际由人拍板的次数。' },
          roadmap: { type: 'array', items: { type: 'string' }, description: '两个人机节点分别走到哪了。' },
          notes: { type: 'array', items: { type: 'string' }, description: '人说过的话与选择。' },
          acceptanceFinal: { type: 'string', description: '最终交给审核方的验收标准（可能被你在确认清单里改写）。' },
          routeSwitches: {
            type: 'array',
            items: { type: 'string' },
            description: '升级时你要求换执行者的记录；每一项都表示真的切换了路由，而不是只记下来。',
          },
          guidance: {
            type: 'array',
            items: { type: 'string' },
            description: '你在升级节点给出的直接指示，已逐条注入下一轮执行者的提示词。',
          },
        },
      },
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
      '',
      '人工节点（MonarchAgents 那套「确认清单 + 升级拍板」）：',
      '· 派发前先给用户一份确认清单（任务、验收标准、指纹范围、两条路由、轮次），可当场改验收标准、选择人机节点何时介入。',
      '· 人机节点有三种：每次驳回都问 / 连续驳回 N 轮才问 / 不问。',
      '· 被问到时可选择：继续重做、我都改好了照此接收（你的拍板权威高于审核方）、别跑了到此为止、换一个执行者。',
      '· 问不到人（浏览器端不可用、子代理里调用、用户跳过）时一律静默降级为原来的无人值守行为，不会让任务失败。',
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
        const human = value?.human
        if (human !== undefined && human !== null && typeof human === 'object') {
          lines.push('\n👤 人工节点')
          for (const step of Array.isArray(human.roadmap) ? human.roadmap : []) lines.push(`  · ${step}`)
          if (human.acceptanceFinal !== undefined && human.acceptanceFinal !== '') {
            lines.push(`  · 最终验收标准：${clip(human.acceptanceFinal, 300)}`)
          }
          for (const note of Array.isArray(human.notes) ? human.notes : []) lines.push(`  · ${note}`)
        }
        const history = Array.isArray(value?.history) ? value.history : []
        for (const entry of history) {
          const mark = entry.passed ? '通过' : '驳回'
          const score = typeof entry.score === 'number' ? ` ${entry.score}分` : ''
          lines.push(`\n— 第 ${entry.round} 轮：${mark}${score}（工作区变更 ${entry.change_count ?? 0} 个文件）`)
          if (typeof entry.evidence_round === 'number' && entry.evidence_round > 0) {
            lines.push(`  补证重审：${entry.evidence_round} 次（审核方要材料，插件补完再判，未额外消耗执行轮次）`)
          }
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
          human: (() => {
            const raw = value?.human
            if (raw === null || raw === undefined || typeof raw !== 'object') {
              return { available: false, confirmed: false, mode: '', decisions: 0, roadmap: [], notes: [] }
            }
            return {
              available: raw.available === true,
              confirmed: raw.confirmed === true,
              mode: typeof raw.mode === 'string' ? raw.mode : '',
              decisions: typeof raw.decisions === 'number' ? raw.decisions : 0,
              roadmap: (Array.isArray(raw.roadmap) ? raw.roadmap : []).slice(0, 6).map((step) => clip(String(step), 160)),
              notes: (Array.isArray(raw.notes) ? raw.notes : []).slice(-8).map((note) => clip(String(note), 200)),
            }
          })(),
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
              workerRoute: typeof entry?.worker_route === 'string' ? entry.worker_route : '',
              reviewerRoute: typeof entry?.reviewer_route === 'string' ? entry.reviewer_route : '',
              evidenceRound: typeof entry?.evidence_round === 'number' ? entry.evidence_round : 0,
              report: clip(typeof entry?.worker_report === 'string' ? entry.worker_report : '', 3000),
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

      // worker 路由可以被人在升级节点改掉（「换成 yg/gpt-6.1-sol」），所以用 let。
      let workerRoute = resolveRoute(args?.worker, config.worker, parent)
      const reviewerRoute = resolveRoute(args?.reviewer, config.reviewer, parent)
      await assertRoute(workerRoute, signal, 'worker')
      await assertRoute(reviewerRoute, signal, 'reviewer')

      // workspace 覆盖会话的默认工作目录：任务要改的项目与会话所在目录不同时，
      // 指纹比对、改动文件读取、以及执行者看到的工作目录都必须指向真实项目，
      // 否则 worker 干了活、审核方按错误目录比对会判定「零改动」。
      const sessionCwd = resolveCwd(ctx, parent)
      const requestedWorkspace = typeof args?.workspace === 'string' ? args.workspace.trim() : ''
      const cwdOverrideNotes = []
      let cwd = sessionCwd
      if (requestedWorkspace.length > 0) {
        if (!isAbsolutePath(requestedWorkspace.replace(/\\/g, '/'))) {
          throw new Error(
            `relay: workspace 必须是绝对路径，收到 "${requestedWorkspace}"。`
            + '例如 "D:\\webgis\\some-project"。',
          )
        }
        try {
          const info = await stat(requestedWorkspace)
          if (!info.isDirectory()) {
            throw new Error(`relay: workspace 指向的不是目录："${requestedWorkspace}"。`)
          }
          cwd = requestedWorkspace
          if (sessionCwd.length > 0 && cwd !== sessionCwd) {
            cwdOverrideNotes.push(`本次派活以 "${cwd}" 为工作目录（会话默认是 "${sessionCwd}"）。`)
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          // 目录不存在时给出明确报错，而不是让它退化成「扫描不到任何文件」。
          throw new Error(`relay: workspace 不可用："${requestedWorkspace}"（${detail}）。`)
        }
      }

      const input = { task, acceptance, context: contextText, cwd }
      let workerRouteLabel = `${workerRoute.provider}/${workerRoute.model}`
      const reviewerRouteLabel = `${reviewerRoute.provider}/${reviewerRoute.model}`
      // 换过人没有：结果里要如实反映最终生效的执行者，而不是出发时那个。
      const routeSwitches = []
      // 路由里 model 误带 provider 前缀时，resolveRoute 已自动剥掉；这里如实告诉用户改过。
      const prefixNotes = []
      if (workerRoute.modelPrefixFixed) {
        prefixNotes.push(`worker 的 model 原本写成 "${workerRoute.modelPrefixFixed}"，已去掉重复的 provider 前缀，按 model="${workerRoute.model}" 使用。`)
      }
      if (reviewerRoute.modelPrefixFixed) {
        prefixNotes.push(`reviewer 的 model 原本写成 "${reviewerRoute.modelPrefixFixed}"，已去掉重复的 provider 前缀，按 model="${reviewerRoute.model}" 使用。`)
      }
      const routeWarning = workerRouteLabel === reviewerRouteLabel
        ? `worker 与 reviewer 是同一个模型（${workerRouteLabel}），自我审核容易放过问题；建议给 reviewer 换一个厂商的模型。`
        : ''
      const warning = [routeWarning, ...prefixNotes, ...cwdOverrideNotes].filter((line) => line.length > 0).join(' ')

      log?.info?.(`relay 开始：worker=${workerRouteLabel} reviewer=${reviewerRouteLabel} maxRounds=${maxRounds}`)

      // ── 第一个人工节点：派发前的确认清单 ─────────────────────────────
      // 只看「这次是不是要问人」：问不到人、被跳过、本来就是关的，都直接往下走。
      const humanService = resolveUserQuestions(ctx)
      const humanAvailable = humanService !== undefined && !isDelegatedCaller(parent)
      const confirmEnabled = config.humanReview.confirmBeforeStart && humanAvailable
      let humanNotes = []
      let humanMode = 'threshold'
      let acceptanceFinal = acceptance
      let confirmed = false

      if (confirmEnabled) {
        const confirmedResult = await confirmBeforeStart({
          service: humanService,
          task,
          acceptance,
          context: contextText,
          workerRoute: workerRouteLabel,
          reviewerRoute: reviewerRouteLabel,
          maxRounds,
          scanScope,
          parent,
          signal,
        })
        if (confirmedResult.outcome === 'aborted' || confirmedResult.outcome === 'stopped') {
          return {
            passed: false,
            rounds: 0,
            worker_route: workerRouteLabel,
            reviewer_route: reviewerRouteLabel,
            summary: confirmedResult.note,
            answer: '',
            history: [],
            stopped_reason: 'declined',
            human: {
              available: true,
              roadmap: ['确认清单：你选择了先别动手', '不派发'],
              notes: [confirmedResult.note],
              mode: '',
              confirmed: false,
              decisions: 0,
              acceptanceFinal: acceptance,
            },
          }
        }
        if (confirmedResult.outcome === 'started') {
          confirmed = true
          if (typeof confirmedResult.acceptanceOverride === 'string' && confirmedResult.acceptanceOverride.length > 0) {
            acceptanceFinal = confirmedResult.acceptanceOverride
            input.acceptance = acceptanceFinal
          }
          if (typeof confirmedResult.mode === 'string' && confirmedResult.mode.length > 0) humanMode = confirmedResult.mode
          if (confirmedResult.note.length > 0) humanNotes = confirmedResult.note.split('\n').filter((line) => line.length > 0)
        }
      }

      // 实际生效的升级阈值：配置值按本次轮次上限收口，避免「阈值 > 轮次上限」导致永远不会问人。
      const effectiveEscalateAfter = config.humanReview.escalateAfter > 0
        ? Math.max(1, Math.min(config.humanReview.escalateAfter, maxRounds))
        : 0
      const human = {
        available: humanAvailable,
        roadmap: [
          confirmEnabled
            ? (confirmed ? '确认清单：已过目' : '确认清单：未通过，未派发')
            : `确认清单：${config.humanReview.confirmBeforeStart ? '问不到人，跳过' : '已关闭'}`,
          '轮次派发与独立审核',
          effectiveEscalateAfter > 0 && humanAvailable
            ? (effectiveEscalateAfter === maxRounds && config.humanReview.escalateAfter > maxRounds
              // 配置值被收口时要说明，否则用户以为改配置没生效。
              ? `连续驳回 ${effectiveEscalateAfter} 轮后请你拍板（配置的 ${config.humanReview.escalateAfter} 轮超过轮次上限，按 ${effectiveEscalateAfter} 轮执行）`
              : `连续驳回 ${effectiveEscalateAfter} 轮后请你拍板`)
            : '驳回后自动重做，不打断你',
        ],
        notes: humanNotes,
        mode: humanMode,
        confirmed,
      }
      let humanDecisions = 0
      let lastHumanNote = ''
      // 人类在升级节点给出的直接指示必须真的进到下一轮 worker 提示词里：
      // 只写进 human.notes 是「显示了但没执行」，这正是之前踩过的坑。
      const humanGuidance = []
      // 任务/验收标准/上下文里点名的文件：指纹里看不到，但往往正是审核判定依据。
      const referencedPaths = await resolveReferencedPaths(
        cwd,
        [task, acceptanceFinal, contextText],
        config.workspaceScan.ignore,
        signal,
      )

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
      let rejectedInARow = 0

      for (let round = 1; round <= maxRounds; round += 1) {
        signal?.throwIfAborted?.()

        const prompt = `${workerSystemPrompt()}\n\n${workerUserMessage(input, round, previousAttempt, previousIssues, humanGuidance)}`
        // 每轮都把解析后的 cwd 传下去：workspace 覆盖在轮次之间不能丢，
        // 否则第 2 轮（返修轮）worker 会退回会话目录，改动落到别处。
        const worker = await runWorker({ prompt, route: workerRoute, parent, signal, round, cwd })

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
          // 证据不再只取「本轮指纹变更」：任务点名的既有文件、前几轮产物同样要进来。
          // 否则关掉指纹比对（verify_workspace:false）或任务本来就不改文件时，
          // 审核方完全看不到正文，只能以「没提供源码」驳回——那是证据管道的问题，不是产物的问题。
          const targetsFor = (requested) => evidenceTargets({
            delta,
            history,
            referenced: referencedPaths,
            requested,
          })
          let evidenceRound = 0
          let fileEvidence = cwd
            ? await collectFileEvidence(cwd, delta, signal, { targets: targetsFor([]) })
            : []
          const payloadFor = () => reviewerPayload({
            input,
            round,
            attempt: clip(worker.text, 12000),
            delta,
            scanEnabled,
            truncated,
            previousIssues,
            scanScope,
            fileEvidence,
            evidenceRound,
          })
          let verdictDraft = (await runReviewer({ payload: payloadFor(), route: reviewerRoute, signal })).verdict
          // 审核方说「材料没给够」时先把材料补给它重审，而不是直接让 worker 重做一轮。
          // 这是「证据不可见」与「产物不合格」的分流点，补证据不消耗 worker 轮次。
          while (!verdictDraft.passed && verdictDraft.evidenceGap && evidenceRound < EVIDENCE_RETRY_LIMIT) {
            const wanted = await resolveReferencedPaths(
              cwd,
              verdictDraft.evidenceNeeded,
              config.workspaceScan.ignore,
              signal,
              12,
            )
            const wantedList = wanted.length > 0 ? wanted : verdictDraft.evidenceNeeded
            const expanded = cwd
              ? await collectFileEvidence(cwd, delta, signal, {
                targets: targetsFor(wantedList),
                perFile: EVIDENCE_PER_FILE_EXPANDED,
                total: EVIDENCE_TOTAL_EXPANDED,
              })
              : []
            // 只有真的多拿到东西才值得再问一次审核方，否则就是空转。
            const gained = expanded.filter((item) => item.status === 'ok'
              && !fileEvidence.some((old) => old.status === 'ok' && old.path === item.path))
            const deepened = expanded.filter((item) => {
              if (item.status !== 'ok') return false
              const old = fileEvidence.find((entry) => entry.path === item.path && entry.status === 'ok')
              return old !== undefined && (item.content?.length ?? 0) > (old.content?.length ?? 0)
            })
            if (gained.length === 0 && deepened.length === 0) break
            evidenceRound += 1
            fileEvidence = expanded
            log?.info?.(`relay 第 ${round} 轮：按审核方要求补充 ${gained.length} 份材料后重审（第 ${evidenceRound} 次）`)
            verdictDraft = (await runReviewer({ payload: payloadFor(), route: reviewerRoute, signal })).verdict
          }
          // 补完材料仍然缺：把「读不到」如实变成给 worker 的具体要求，而不是含糊地让他重做。
          if (!verdictDraft.passed && verdictDraft.evidenceGap) {
            const missing = verdictDraft.evidenceNeeded.length > 0
              ? verdictDraft.evidenceNeeded.join('、')
              : '审核方未列出具体材料'
            verdictDraft = {
              ...verdictDraft,
              issues: [...verdictDraft.issues, {
                severity: 'major',
                problem: `审核方要的材料不在工作区里，或插件读不到：${missing}`,
                fix_hint: '下一轮把这份文件的内容、或对应的命令与原始输出直接贴进交付报告，并给出它相对工作目录的确切路径。',
              }],
            }
          }
          verdict = verdictDraft
          verdict.evidenceRound = evidenceRound
          verdict.evidenceFiles = fileEvidence.length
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
          // 每轮的实际工作情况：谁跑的、交回了什么。工作流页展开时直接展示这些，
          // 不用再去会话里翻子代理报告。
          worker_route: workerRouteLabel,
          reviewer_route: reviewerRouteLabel,
          worker_report: clip(worker.text, 4000),
          ...verdict.evidenceRound ? { evidence_round: verdict.evidenceRound } : {},
        })

        log?.info?.(`relay 第 ${round} 轮：${verdict.passed ? '通过' : '驳回'}，变更 ${delta.total} 个文件`)

        previousAttempt = worker.text
        previousIssues = verdict.issues
        finalSummary = verdict.summary

        if (verdict.interrupted) {
          stoppedReason = 'plugin-reloaded'
          break
        }

        if (verdict.passed) {
          passed = true
          stoppedReason = 'approved'
          break
        }

        // 防空转：本轮与上轮指纹一致且上轮也没通过，说明 worker 没真正动手。
        //
        // 只在**启用了指纹比对**时才成立。关掉扫描（verify_workspace:false 或
        // workspaceScan.enabled:false）时 delta 恒为 0，拿它判断「没动手」会把
        // 每一轮都误判成零进展，第 2 轮就被掐掉——这是错误的证据。
        if (scanEnabled && round > 1 && delta.total === 0 && lastDelta.total === 0) {
          stoppedReason = 'no-progress'
          finalSummary = `${finalSummary}（连续两轮工作区零变化，提前终止）`
          break
        }
        lastDelta = delta
        if (baseline !== undefined && nextBaseline !== undefined) {
          baseline.files = nextBaseline.files
        }

        // ── 第二个人工节点：连续驳回达到阈值后请人拍板 ───────────────────
        rejectedInARow += 1
        // 阈值已在上面按轮次上限收口（effectiveEscalateAfter），这里直接用。
        const threshold = effectiveEscalateAfter
        const reached = threshold > 0 && rejectedInARow >= threshold
        // 「每次驳回都问」= 阈值 1；「只在连续才问」按配置；关掉的问不到也就没有。
        const shouldAsk = humanAvailable && humanMode !== 'off' && (humanMode === 'always' ? true : reached)
        if (!shouldAsk) continue

        const decision = await escalateToHuman({
          service: humanService,
          task,
          history,
          canContinue: round < maxRounds,
          parent,
          signal,
          workerRouteLabel,
        })
        humanDecisions += 1
        if (decision.note.length > 0) lastHumanNote = decision.note

        if (decision.outcome === 'accept') {
          passed = true
          stoppedReason = 'human-accepted'
          finalSummary = `${finalSummary}（由你本人确认接收，未经审核方通过）`
          rejectedInARow = 0
          break
        }
        if (decision.outcome === 'continue') {
          if (decision.guidance.length > 0) {
            human.notes = [...human.notes, `第 ${round} 轮驳回后你选择了继续：${clip(decision.guidance, 300)}`]
            // 指示必须真的进到下一轮 worker 手里，不能只显示在结果里。
            humanGuidance.push(decision.guidance)
          } else {
            human.notes = [...human.notes, `第 ${round} 轮驳回后你选择了继续重做。`]
          }
          // 人也可能把「换执行者」写在意见里（「换成 yg/gpt-6.1-sol」）：
          // 解析出路由就真换，解析不出就明确说没换，不留「以为换了」的错觉。
          const switchTo = decision.route ?? parseRouteSwitch(decision.guidance)
          if (switchTo !== undefined) {
            const previousLabel = workerRouteLabel
            const candidate = { provider: switchTo.provider, model: switchTo.model, reasoningEffort: '' }
            try {
              await assertRoute(candidate, signal, 'worker')
              workerRoute = candidate
              workerRouteLabel = `${candidate.provider}/${candidate.model}`
              routeSwitches.push(`第 ${round} 轮被驳回后按你的指示把执行者从 ${previousLabel} 换成 ${workerRouteLabel}。`)
              human.notes = [...human.notes, routeSwitches[routeSwitches.length - 1]]
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error)
              human.notes = [...human.notes, `第 ${round} 轮你要求换到 ${switchTo.provider}/${switchTo.model}，但该路由不可用，仍用 ${previousLabel}：${clip(detail, 200)}`]
            }
          }
          human.notes = human.notes.slice(-8)
          rejectedInARow = 0
          continue
        }
        // 问不到人（浏览器端断线、用户跳过）不该毁掉这次派活：静默降级继续重做。
        if (decision.outcome === 'unavailable') {
          human.notes = [...human.notes, `第 ${round} 轮想请你拍板但没问到人，按继续重做处理。`]
          rejectedInARow = 0
          continue
        }
        // stop / aborted / unavailable(问不到人时 escalateToHuman 也会返回 stop)
        stoppedReason = 'human-stopped'
        finalSummary = decision.note.length > 0 ? `${finalSummary}（${decision.note}）` : finalSummary
        break
      }

      if (signal?.aborted) stoppedReason = 'aborted'
      human.notes = [...human.notes, ...lastHumanNote.length > 0 ? [lastHumanNote] : []]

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
        human: {
          ...human,
          decisions: humanDecisions,
          acceptanceFinal,
          ...routeSwitches.length > 0 ? { routeSwitches } : {},
          ...humanGuidance.length > 0 ? { guidance: humanGuidance.map((line) => clip(line, 300)) } : {},
        },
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
