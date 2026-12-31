// 配置归一化、默认路由与扫描范围路径工具。
import { join } from 'node:path'

/** 默认执行者：DSH 账号自带的 DeepSeek-V4.1-Flash（模型 id 为 deepseek-flash）。 */
export const DEFAULT_WORKER_ROUTE = { provider: 'deepseek-account', model: 'deepseek-flash' }
/** 默认审核者：DSH 账号自带的 DeepSeek-V4-Pro。 */
export const DEFAULT_REVIEWER_ROUTE = { provider: 'deepseek-account', model: 'deepseek-v4-pro' }

/** 扫描工作区指纹时默认跳过的目录名。 */
const DEFAULT_IGNORE = [
  'node_modules', '.git', '.svn', '.hg', '.bzr',
  'dist', 'build', 'out', 'output', '.next', '.nuxt', '.svelte-kit',
  '__pycache__', '.venv', 'venv', 'env', 'target', 'bin', 'obj',
  '.cache', '.turbo', '.parcel-cache', 'coverage', '.nyc_output',
  '.idea', '.vscode', '.gradle', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.DS_Store', 'Thumbs.db',
]

/**
 * 把用户/模型传入的配置与默认值合并，并对非法值做兜底。
 * @param {unknown} raw 插件层配置（cordis.patch.yml 的 config 段）。
 * @returns 规范化后的配置对象。
 */
export function normalizeConfig(raw) {
  const unwrapped = unwrapVolatile(raw)
  const source = unwrapped !== null && typeof unwrapped === 'object' && !Array.isArray(unwrapped) ? unwrapped : {}
  const scan = source.workspaceScan !== null && typeof source.workspaceScan === 'object' ? source.workspaceScan : {}
  const worker = source.worker !== null && typeof source.worker === 'object' ? source.worker : {}
  const reviewer = source.reviewer !== null && typeof source.reviewer === 'object' ? source.reviewer : {}
  const human = source.humanReview !== null && typeof source.humanReview === 'object' ? source.humanReview : {}
  const parallel = source.parallel !== null && typeof source.parallel === 'object' ? source.parallel : {}
  // 路由必须按「provider + model 一整对」给。只写了一半时保持另一半为空，
  // 由 resolveRoute/assertRoute 报「路由未确定」；不能把用户给的 provider
  // 和默认路由的 model 拼在一起（反之亦然），那样会得到一个看似正常、
  // 实际不存在的模型组合。
  const workerProvider = str(worker.provider).trim()
  const workerModel = str(worker.model).trim()
  const workerConfigured = workerProvider.length > 0 || workerModel.length > 0
  const reviewerProvider = str(reviewer.provider).trim()
  const reviewerModel = str(reviewer.model).trim()
  const reviewerConfigured = reviewerProvider.length > 0 || reviewerModel.length > 0
  const ignore = Array.isArray(scan.ignore) && scan.ignore.length > 0
    ? scan.ignore.filter((item) => typeof item === 'string' && item.length > 0)
    : DEFAULT_IGNORE
  return {
    toolName: typeof source.toolName === 'string' && source.toolName.length > 0 ? source.toolName : 'relay',
    subagentProvider: typeof source.subagentProvider === 'string' && source.subagentProvider.length > 0
      ? source.subagentProvider
      : 'spawn',
    maxRounds: clampInt(source.maxRounds, 3, 1, 6),
    parallel: {
      // 仅在显式传入 subtasks 且工作区指纹比对启用时生效。
      enabled: parallel.enabled === true,
      maxWorkers: clampInt(parallel.maxWorkers, 2, 1, 4),
    },
    humanReview: {
      // 派发前把这次派活的参数摊成一张清单请人过目。关闭后不再问清单。
      confirmBeforeStart: human.confirmBeforeStart !== false,
      // 调用 relay 时没有指定 worker 或 reviewer 时，在对话里弹出模型路由选择问题。
      // 独立于 confirmBeforeStart：即使关掉确认清单，只要问得到人、调用方没写全路由，就会询问。
      // 设为 false 可关闭这个询问（直接使用默认路由）。
      confirmRoute: human.confirmRoute !== false,
      // 是否在派发前先询问「这次是否使用 relay」。默认开启；关闭后保持旧行为。
      confirmRelay: human.confirmRelay !== false,
      // 连续被驳回这么多轮后停下来请人拍板；0 或负数 = 不升级，一直跑到轮次用尽。
      escalateAfter: clampInt(human.escalateAfter, 3, 0, 6),
    },
    worker: {
      // 未显式配置时整对回落到 DSH 账号自带模型；只配一半时另一半留空，交给路由校验报错。
      // source 标记这组配置是「默认」还是「自定义」，供工具描述与提示词区分展示。
      source: workerConfigured ? 'custom' : 'default',
      provider: workerConfigured ? workerProvider : DEFAULT_WORKER_ROUTE.provider,
      model: workerConfigured ? workerModel : DEFAULT_WORKER_ROUTE.model,
      reasoningEffort: str(worker.reasoningEffort),
    },
    reviewer: {
      source: reviewerConfigured ? 'custom' : 'default',
      provider: reviewerConfigured ? reviewerProvider : DEFAULT_REVIEWER_ROUTE.provider,
      model: reviewerConfigured ? reviewerModel : DEFAULT_REVIEWER_ROUTE.model,
      reasoningEffort: str(reviewer.reasoningEffort) || 'high',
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
 * 递归解包 DSH 的 volatile 配置引用（带 .get() 的对象），
 * 让设置页保存的新值在下一次 normalizeConfig 时生效。
 * @param {unknown} value 原始配置值。
 * @returns 解包后的普通值。
 */
export function unwrapVolatile(value) {
  if (value !== null && value !== undefined && typeof value === 'object' && typeof value.get === 'function') {
    return unwrapVolatile(value.get())
  }
  if (Array.isArray(value)) return value.map(unwrapVolatile)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, child] of Object.entries(value)) out[key] = unwrapVolatile(child)
    return out
  }
  return value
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
export function normalizeIncludes(value) {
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
export function isAbsolutePath(value) {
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
export function resolveScanPath(root, entry) {
  return isAbsolutePath(entry) ? entry : join(root, entry)
}

/** 取非空字符串，否则空串。 */
export function str(value) {
  return typeof value === 'string' ? value : ''
}

/** 取整并夹在 [min, max]。 */
export function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}
