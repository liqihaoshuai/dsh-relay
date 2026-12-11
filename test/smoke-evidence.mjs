// relay 审核载荷端到端验证：造真实改动 → 读证据 → 组装审核方实际收到的 JSON。
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 相对本测试文件导入，避免在代码里写死本机绝对路径。
const { collectFileEvidence, reviewerPayload } = await import('../index.js')

const root = await mkdtemp(join(tmpdir(), 'relay-payload-'))
try {
  const changed = 'def verify_total(rows):\n    return sum(rows)\n'
  await writeFile(join(root, 'stats.py'), changed, 'utf8')
  await writeFile(join(root, 'blob.bin'), Buffer.from([0, 9, 0]))

  const delta = { changed: ['stats.py', 'blob.bin'], added: [], removed: [], total: 2 }
  const evidence = await collectFileEvidence(root, delta)
  const payload = JSON.parse(reviewerPayload({
    input: { task: '实现求和核对', acceptance: '函数返回总和；代码可读', context: '', cwd: root },
    round: 1,
    attempt: 'worker 说已经改好了。',
    delta,
    scanEnabled: true,
    truncated: false,
    previousIssues: [],
    scanScope: [],
    fileEvidence: evidence,
  }))

  // 审核方必须真的能看到改动后的代码内容。
  const files = payload.changed_file_contents.files
  const code = files.find((item) => item.path === 'stats.py')
  assert.equal(code.status, 'ok')
  assert.equal(code.content, changed, '审核方必须拿到与磁盘一致的代码')
  assert.equal(code.reason, 'changed', '要说明为什么给这份文件')
  assert.equal(code.complete, true, '小文件必须整文可见，不能被当成截断')
  assert.equal(files.find((item) => item.path === 'blob.bin').status, 'binary')

  // 自述与代码都在，且提示明确代码优先。
  assert.equal(payload.worker_report, 'worker 说已经改好了。')
  assert(payload.changed_file_contents.note.includes('优先于 worker 自述'))

  // 指纹证据仍然保留，未被新字段挤掉。
  assert.equal(payload.workspace_evidence.change_count, 2)

  // 没有改动文件时给明确说明，而不是空对象。
  const empty = JSON.parse(reviewerPayload({
    input: { task: 't', acceptance: 'a' }, round: 2, attempt: 'x',
    delta: { changed: [], added: [], removed: [], total: 0 },
    scanEnabled: true, truncated: false, previousIssues: [], scanScope: [], fileEvidence: [],
  }))
  assert(empty.changed_file_contents.note.includes('没有可读取的文件正文'))

  // ── 关掉指纹比对比不再等于「零证据」：任务点名的既有文件照样要读到。
  await mkdir(join(root, 'src', 'data'), { recursive: true })
  const referencedBody = 'export function reviewDataDirectory(path: string) {\n  return path.length > 0\n}\n'
  await writeFile(join(root, 'src', 'data', 'reviewDataDirectory.ts'), referencedBody, 'utf8')
  const onlyReferenced = await collectFileEvidence(
    root,
    { changed: [], added: [], removed: [], total: 0 },
    undefined,
    { targets: [{ path: 'src/data/reviewDataDirectory.ts', reason: 'referenced' }] },
  )
  assert.equal(onlyReferenced.length, 1)
  assert.equal(onlyReferenced[0].status, 'ok')
  assert.equal(onlyReferenced[0].content, referencedBody)

  const scanOff = JSON.parse(reviewerPayload({
    input: { task: '核对 reviewDataDirectory.ts 的实现', acceptance: 'a', context: '', cwd: root },
    round: 1, attempt: 'x',
    delta: { changed: [], added: [], removed: [], total: 0 },
    scanEnabled: false, truncated: false, previousIssues: [], scanScope: [], fileEvidence: onlyReferenced,
  }))
  assert(scanOff.workspace_evidence.note.includes('未启用工作区指纹比对'))
  assert(scanOff.changed_file_contents.files[0].path === 'src/data/reviewDataDirectory.ts')
  assert(typeof scanOff.workspace_evidence.change_count === 'object', '关掉扫描时不得伪报 0 个变更')

  // ── 大文件中间不能被整段吞掉：骨架行必须可见，且明确标注截断。
  const filler = Array.from({ length: 900 }, (_, index) => `const padding_${index} = ${index}`).join('\n')
  const middle = 'export async function coreReviewTarget(input) {\n  return input\n}\n'
  const largeBody = `${filler}\n${middle}${filler}\n`
  await writeFile(join(root, 'large.ts'), largeBody, 'utf8')
  const largeEvidence = await collectFileEvidence(root, { changed: ['large.ts'], added: [], removed: [], total: 1 })
  const large = largeEvidence[0]
  assert.equal(large.status, 'ok')
  assert.equal(large.truncated, true, '超预算的大文件必须标明截断')
  assert.equal(large.complete, false)
  assert(
    large.content.includes('coreReviewTarget'),
    '大文件中间的声明/导出骨架必须给到审核方，否则等于没有证据',
  )
  assert(large.content.includes('骨架'), '截断位置要有明确标注')

  console.log('RELAY_REVIEWER_PAYLOAD_OK')
} finally {
  await rm(root, { recursive: true, force: true })
}
