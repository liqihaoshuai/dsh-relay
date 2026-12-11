// workspace 参数与绝对路径 scope：项目不在会话目录时，指纹必须比对到真实项目。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const mod = await import('../index.js')

// 造两个互不相关的目录：会话目录 sessionDir，项目目录 projectDir。
const sessionDir = await mkdtemp(join(tmpdir(), 'relay-ws-session-'))

/**
 * 每个场景用**独立**项目目录：共用同一目录时，前一场景写下的文件会进入
 * 后一场景的基线，导致「本轮改动」被算成 0（是夹具问题，不是插件行为）。
 * @returns {Promise<string>} 新项目目录。
 */
async function freshProject() {
  const dir = await mkdtemp(join(tmpdir(), 'relay-ws-project-'))
  await mkdir(join(dir, 'backend'), { recursive: true })
  await writeFile(join(dir, 'backend', 'server.py'), 'baseline\n')
  createdProjects.push(dir)
  return dir
}
const createdProjects = []

/** 造 fixture：worker 真的往 projectDir 写文件。 */
function fixture(options = {}) {
  const projectDir = options.projectDir
  const state = { registered: [], workerCalls: 0, projectsWritten: [] }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    tools: { register(def) { state.registered.push(def); return () => {} } },
    get: (name) => (name === 'userQuestions'
      ? { async ask() { return { answers: [] } } }   // 全部跳过，不打扰
      : undefined),
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(c) { return c },
      listProviders: async () => [{ id: 'yg' }],
      listModels: async () => [{ id: 'gpt-6.1-sol' }],
      async *stream() {
        // 审核方通过：只关心「有没有看到改动」
        yield { type: 'text-delta', text: JSON.stringify({ passed: true, score: 90, summary: 'ok', issues: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation() {
        state.workerCalls += 1
        const n = state.workerCalls
        // 每轮写一个内容唯一的新文件，避免同毫秒同名被指纹判成没变。
        const p = join(projectDir, 'backend', `written-${n}.py`)
        await writeFile(p, `content ${n} ${Date.now()} ${Math.random()}`)
        state.projectsWritten.push(p)
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: `写了 ${p}` }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, { workspaceScan: { enabled: true }, humanReview: { escalateAfter: 0, confirmBeforeStart: false } })
  return { relay: state.registered.find((d) => d.name === 'relay'), state }
}

const exec = () => ({
  signal: new AbortController().signal,
  agent: {
    id: 's1',
    session: {
      header: { cwd: sessionDir },
      requestHeader: () => ({ config: { provider: 'yg', model: 'gpt-6.1-sol' } }),
    },
  },
})

// ── 场景 1：不传 workspace（旧行为）→ 项目在别处，指纹看不到改动 ──────────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ projectDir })
  const out = await relay.execute({ task: '改项目', acceptance: '有改动', max_rounds: 1 }, exec())
  console.log('1', JSON.stringify({ changed: out.history[0]?.change_count, passed: out.passed }))
  assert.equal(out.history[0].change_count, 0, '不指定 workspace 时，会话目录下确实没有改动')
  assert.equal(state.workerCalls, 1)
  console.log('SCENARIO-1 OK（复现：不传 workspace 看不到项目改动）')
}

// ── 场景 2：传 workspace=项目目录 → 指纹比到真实项目，看得到改动 ────────────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ projectDir })
  const out = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: projectDir,
  }, exec())
  console.log('2', JSON.stringify({ changed: out.history[0]?.change_count, passed: out.passed, warning: String(out.warning || '').slice(0, 80) }))
  assert.ok(out.history[0].change_count >= 1, `应看到项目里的改动，实际 ${out.history[0]?.change_count}`)
  assert.equal(out.passed, true, '看到改动后审核方应通过')
  assert.ok(String(out.warning || '').includes('为工作目录'), '应提示用了 workspace 覆盖')
  console.log('SCENARIO-2 OK（workspace 生效，指纹比到真实项目）')
}

// ── 场景 3：scope 用绝对路径 → 也能定位到项目 ─────────────────────────────
{
  const projectDir = await freshProject()
  const { relay } = fixture({ projectDir })
  const out = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: projectDir,
    scope: [join(projectDir, 'backend')],
  }, exec())
  console.log('3', JSON.stringify({ changed: out.history[0]?.change_count }))
  assert.ok(out.history[0].change_count >= 1, '绝对路径 scope 应能扫到改动')
  console.log('SCENARIO-3 OK（scope 支持绝对路径）')
}

// ── 场景 4：workspace 是相对路径 → 明确报错，不静默失效 ──────────────────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ projectDir })
  const err = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: 'relative/path',
  }, exec()).catch((e) => e.message)
  console.log('4', JSON.stringify({ err: String(err).slice(0, 100) }))
  assert.ok(String(err).includes('必须是绝对路径'), '相对路径应被明确拒绝')
  assert.equal(state.workerCalls, 0, '报错时不该派活')
  console.log('SCENARIO-4 OK（相对路径被明确拒绝）')
}

// ── 场景 5：workspace 目录不存在 → 明确报错 ───────────────────────────────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ projectDir })
  const missing = join(projectDir, 'not-there')
  const err = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: missing,
  }, exec()).catch((e) => e.message)
  console.log('5', JSON.stringify({ err: String(err).slice(0, 100) }))
  assert.ok(String(err).includes('workspace 不可用'), '不存在的目录应明确报错')
  assert.equal(state.workerCalls, 0)
  console.log('SCENARIO-5 OK（不存在的目录被明确拒绝）')
}

// ── 场景 6：workspace 指向文件而非目录 → 明确报错 ─────────────────────────
{
  const projectDir = await freshProject()
  const { relay } = fixture({ projectDir })
  const filePath = join(projectDir, 'backend', 'server.py')
  const err = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: filePath,
  }, exec()).catch((e) => e.message)
  console.log('6', JSON.stringify({ err: String(err).slice(0, 100) }))
  assert.ok(String(err).includes('不是目录'), '指向文件时应明确报错')
  console.log('SCENARIO-6 OK（文件路径被拒绝）')
}

// ── 场景 7：不传 workspace 时，scope 用绝对路径也能工作 ───────────────────
{
  const projectDir = await freshProject()
  const { relay } = fixture({ projectDir })
  const out = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    scope: [join(projectDir, 'backend')],
  }, exec())
  console.log('7', JSON.stringify({ changed: out.history[0]?.change_count }))
  assert.ok(out.history[0].change_count >= 1, '不传 workspace 时绝对 scope 仍应生效')
  console.log('SCENARIO-7 OK（绝对 scope 单独可用）')
}

await rm(sessionDir, { recursive: true, force: true })
for (const dir of createdProjects) await rm(dir, { recursive: true, force: true })
console.log('\nWORKSPACE PARAM OK')
