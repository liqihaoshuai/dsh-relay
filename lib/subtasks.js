// 并行分片的参数校验与文件范围归属判断。
// subtasks 由主模型显式提供，插件只校验边界并执行，不自动拆分任务。

export const MAX_SUBTASKS = 8
const SUBTASK_ID = /^[A-Za-z0-9._-]+$/
const CASE_INSENSITIVE_PATHS = process.platform === 'win32'

function canonicalScopePath(value) {
  const path = String(value).replace(/\\/g, '/')
  return CASE_INSENSITIVE_PATHS ? path.toLowerCase() : path
}

/**
 * 归一化一条 scope 路径：只允许工作区内的相对文件/目录前缀。
 * @param {unknown} value 原始路径。
 * @returns {string} 合法时返回去掉首尾斜杠、使用 `/` 的路径；非法返回空串。
 */
export function normalizeSubtaskScopePath(value) {
  if (typeof value !== 'string') return ''
  let path = value.trim().replace(/\\/g, '/')
  while (path.startsWith('./')) path = path.slice(2)
  path = path.replace(/\/+/g, '/').replace(/\/+$/, '')
  if (path.length === 0 || path === '.') return ''
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return ''
  if (/[*?[\]{}]/.test(path)) return ''
  const parts = path.split('/')
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) return ''
  if (parts[0].toLowerCase() === '.git') return ''
  return path
}

/**
 * 判断 inner 范围是否等于或位于 outer 范围之内。
 * Windows 文件路径不区分大小写，比较时统一小写；其他平台保持大小写敏感。
 * @param {string} inner 内层范围。
 * @param {string} outer 外层范围。
 * @returns {boolean} 是否被包含。
 */
export function scopeWithin(inner, outer) {
  const left = canonicalScopePath(inner)
  const right = canonicalScopePath(outer)
  return left === right || left.startsWith(`${right}/`)
}

/**
 * 判断两个文件/目录范围是否重叠（相同或互为父目录）。
 * @param {string} left 已归一化的范围。
 * @param {string} right 已归一化的范围。
 * @returns {boolean} 是否重叠。
 */
export function scopesOverlap(left, right) {
  return scopeWithin(left, right) || scopeWithin(right, left)
}

/**
 * 判断相对工作区路径是否属于某个分片范围。
 * @param {string} filePath 指纹中的相对路径。
 * @param {string[]} scopes 该分片的范围列表。
 * @returns {boolean} 是否归属该分片。
 */
export function fileInScopes(filePath, scopes) {
  const path = canonicalScopePath(String(filePath).replace(/^\.\//, ''))
  return Array.isArray(scopes) && scopes.some((scope) => scopeWithin(path, scope))
}

/**
 * 解析并校验主模型提交的 subtasks。
 * @param {unknown} raw 原始参数。
 * @returns {Array<{id: string, task: string, acceptance: string, context: string, scope: string[]}>} 校验后的分片。
 */
export function validateSubtasks(raw) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('relay: subtasks 必须是数组')
  if (raw.length === 0) return []
  if (raw.length > MAX_SUBTASKS) throw new Error(`relay: subtasks 最多支持 ${MAX_SUBTASKS} 个分片，收到 ${raw.length} 个`)
  const ids = new Set()
  const subtasks = []
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    const label = `subtasks[${index}]`
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`relay: ${label} 必须是对象`)
    }
    const task = typeof item.task === 'string' ? item.task.trim() : ''
    if (task.length === 0) throw new Error(`relay: ${label}.task 不能为空`)
    const acceptance = typeof item.acceptance === 'string' ? item.acceptance.trim() : ''
    if (acceptance.length === 0) {
      throw new Error(`relay: ${label}.acceptance 不能为空；每个并行分片必须有独立验收标准`)
    }
    const context = typeof item.context === 'string' ? item.context.trim() : ''
    const rawScope = Array.isArray(item.scope) ? item.scope : (typeof item.scope === 'string' ? [item.scope] : [])
    if (rawScope.length === 0) {
      throw new Error(`relay: ${label}.scope 不能为空；每个并行分片必须声明允许修改的工作区相对路径`)
    }
    const scope = []
    const seenScope = new Set()
    for (const entry of rawScope) {
      const normalized = normalizeSubtaskScopePath(entry)
      if (normalized.length === 0) {
        throw new Error(`relay: ${label}.scope 中的 "${String(entry)}" 无效；只允许工作区内的相对文件/目录路径，不能是绝对路径、.. 或通配符`)
      }
      const key = canonicalScopePath(normalized)
      if (!seenScope.has(key)) {
        seenScope.add(key)
        scope.push(normalized)
      }
    }
    const id = typeof item.id === 'string' && item.id.trim().length > 0 ? item.id.trim() : `subtask-${index + 1}`
    if (!SUBTASK_ID.test(id)) throw new Error(`relay: ${label}.id 只能包含字母、数字、点、下划线和连字符`)
    if (id === 'integration') throw new Error(`relay: ${label}.id "integration" 是保留值，请换一个分片 id`)
    if (ids.has(id)) throw new Error(`relay: subtasks 中 id "${id}" 重复`)
    ids.add(id)
    subtasks.push({ id, task, acceptance, context, scope })
  }
  for (let left = 0; left < subtasks.length; left += 1) {
    for (let right = left + 1; right < subtasks.length; right += 1) {
      for (const leftScope of subtasks[left].scope) {
        for (const rightScope of subtasks[right].scope) {
          if (scopesOverlap(leftScope, rightScope)) {
            throw new Error(
              `relay: 并行分片范围重叠：${subtasks[left].id} 的 "${leftScope}" 与 ${subtasks[right].id} 的 "${rightScope}" 重叠；请拆成互不重叠的文件/目录范围`,
            )
          }
        }
      }
    }
  }
  return subtasks
}

/**
 * 把一份完整指纹差异按分片范围过滤。
 * @param {{added: string[], removed: string[], changed: string[], total: number}} delta 完整差异。
 * @param {string[]} scopes 分片范围。
 * @returns {{added: string[], removed: string[], changed: string[], total: number}} 过滤后的差异。
 */
export function filterDeltaByScopes(delta, scopes) {
  const added = delta.added.filter((path) => fileInScopes(path, scopes))
  const removed = delta.removed.filter((path) => fileInScopes(path, scopes))
  const changed = delta.changed.filter((path) => fileInScopes(path, scopes))
  return { added, removed, changed, total: added.length + removed.length + changed.length }
}
