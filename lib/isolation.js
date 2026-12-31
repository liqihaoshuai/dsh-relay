// 分片 worker 的隔离工作副本：复制工作区到临时目录，通过后在主工作区合并。
import {
  chmod, copyFile, cp, mkdir, mkdtemp, rm, stat,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

// 只跳过版本库和缓存目录；node_modules / .venv / venv 也完整复制，
// 避免 worker 通过共享依赖目录写坏原工作区。复制会带来额外磁盘和启动时间成本。
const SKIP_NAMES = new Set([
  '.git', '.svn', '.hg',
  '.cache', '.turbo', '.parcel-cache', '.next', '.nuxt',
])

/**
 * 为单个分片创建隔离工作副本。
 * @param {string} sourceDir 原工作区绝对路径。
 * @returns {Promise<{root: string, dir: string, cleanup: () => Promise<void>}>} 副本句柄。
 */
export async function createIsolatedWorkspace(sourceDir) {
  const root = await mkdtemp(join(tmpdir(), 'relay-subtask-'))
  const dir = join(root, 'workspace')
  try {
    await mkdir(dir, { recursive: true })
    await cp(sourceDir, dir, {
      recursive: true,
      dereference: true,
      filter: (source) => !SKIP_NAMES.has(basename(source).toLowerCase()),
    })
    return {
      root,
      dir,
      cleanup: async () => { await rm(root, { recursive: true, force: true }) },
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

/**
 * 把隔离副本中的分片改动合并回主工作区。调用方必须保证路径均在已审核的 scope 内。
 * @param {string} workDir 隔离副本目录。
 * @param {string} targetDir 主工作区目录。
 * @param {{added: string[], changed: string[], removed: string[]}} changes 相对工作区的改动。
 */
export async function mergeIsolatedChanges(workDir, targetDir, changes) {
  for (const relativePath of [...changes.added, ...changes.changed]) {
    const source = join(workDir, relativePath)
    const target = join(targetDir, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
    try {
      await chmod(target, (await stat(source)).mode)
    } catch {
      // Windows 或只读文件系统可能不支持 chmod；内容已复制。
    }
  }
  for (const relativePath of changes.removed) {
    await rm(join(targetDir, relativePath), { force: true })
  }
}
