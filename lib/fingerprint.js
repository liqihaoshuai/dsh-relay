// 工作区指纹：对每个文件记录 size + 秒级 mtime + 内容 SHA-256。
//
// 只比 (size, mtime) 会漏掉「同一秒写入且大小相同」的改动，因此这里叠加内容哈希。
// 超大文件（默认 > 4 MiB）不读全文，只保留 size+mtime 并在签名里用 `s` 标记，
// 避免在大型仓库里把内存打满；这类文件的盲区在 README 里如实说明。
import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeIncludes, resolveScanPath } from './config.js'

/** 超过这个字节数的文件不计算内容哈希，退回 size+mtime 签名。 */
const HASH_MAX_BYTES = 4 * 1024 * 1024

/**
 * 给单个文件生成指纹签名。
 * @param {string} full 文件绝对路径。
 * @param {{size: number, mtimeMs: number}} info stat 结果。
 * @returns {Promise<string>} 形如 `size:mtimeSec:h:sha256` 或 `size:mtimeSec:s`。
 */
async function signatureOf(full, info) {
  const head = `${info.size}:${Math.floor(info.mtimeMs / 1000)}`
  if (info.size > HASH_MAX_BYTES) return `${head}:s`
  try {
    const content = await readFile(full)
    const digest = createHash('sha256').update(content).digest('hex')
    return `${head}:h:${digest}`
  } catch {
    // 读不到正文时退回 stat 签名，至少还能发现大小/时间变化。
    return `${head}:s`
  }
}

/**
 * 对工作区做快照，用于比对派活前后是否有真实改动。
 * 目录深度与文件数都设上限，避免在大型仓库里扫爆。
 * @param {string} root 工作目录。
 * @param {{maxFiles: number, maxDepth: number, ignore: string[], include?: string[]}} options 扫描上限。
 * @param {AbortSignal} [signal] 取消信号。
 * @returns {Promise<{files: Map<string, string>, truncated: boolean}>} 快照与是否被截断。
 */
export async function snapshotWorkspace(root, options, signal) {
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
        if (info.isFile() && prefix.length > 0) files.set(prefix, await signatureOf(dir, info))
        else truncated = true
      } catch (error) {
        if (error.code !== 'ENOENT' || !prefix) truncated = true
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
        else truncated = true
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        files.set(key, await signatureOf(full, info))
      } catch {
        truncated = true
      }
    }
    if (files.size >= options.maxFiles && queue.length > 0) {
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
export function diffSnapshots(before, after) {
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
