// relay 审核载荷端到端验证：造真实改动 → 读证据 → 组装审核方实际收到的 JSON。
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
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
  assert(empty.changed_file_contents.note.includes('没有可读取的改动文件正文'))

  console.log('RELAY_REVIEWER_PAYLOAD_OK')
} finally {
  await rm(root, { recursive: true, force: true })
}
