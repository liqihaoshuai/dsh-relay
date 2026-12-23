// 升级阈值必须不超过轮次上限：否则「配置 3 轮、上限 2 轮」时人机节点永远不触发。
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')

const dir = await mkdtemp(join(tmpdir(), 'relay-escalate-'))
await writeFile(join(dir, 'keep.txt'), 'x')

/** 造一套 fixture：worker 每轮都真的落一个文件，reviewer 永远驳回。 */
function fixture(config, answers) {
  const state = { registered: [], questions: [], queue: [...(answers ?? [])], workerCalls: 0 }
  let n = 0
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    tools: { register(def) { state.registered.push(def); return () => {} } },
    get: (name) => (name === 'userQuestions' ? {
      async ask(request) {
        if (request.questions[0].id === 'relay-use') return { answers: [{ id: 'relay-use', selected: ['使用 relay'] }] }
        state.questions.push(request)
        const next = state.queue.shift()
        if (next === undefined) throw new Error('no more answers')
        // answerOf 期望数组：[{ id, selected, custom? }]
        const map = next(request)
        const answers = Object.entries(map).map(([id, item]) => ({ id, ...item }))
        return { answers }
      },
    } : undefined),
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(c) { return c },
      listProviders: async () => [{ id: 'yg' }],
      listModels: async () => [{ id: 'gpt-6.1-sol' }],
      async *stream() {
        yield { type: 'text-delta', text: JSON.stringify({ passed: false, score: 10, summary: '还不行', issues: [{ severity: 'major', problem: '缺东西', fix_hint: '补上' }] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation() {
        state.workerCalls += 1
        n += 1
        // 必须每轮落一个内容不同的新文件：否则指纹判定「连续两轮零变化」会先于升级触发，
        // 测不到人机节点（这是夹具问题，不是插件行为）。
        await writeFile(join(dir, `gen-r${state.workerCalls}-${n}.txt`), `attempt ${n} ${process.hrtime.bigint()}`)
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: `第 ${n} 轮做了事` }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, config)
  state.relay = state.registered.find((d) => d.name === 'relay')
  return state
}

const exec = () => ({
  signal: new AbortController().signal,
  agent: { id: 's1', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'yg', model: 'gpt-6.1-sol' } }) } },
})

// ── 场景 1：配置 escalateAfter=3 但 max_rounds=2，第 2 轮驳回必须问人 ──
{
  const st = fixture(
    { humanReview: { escalateAfter: 3 }, workspaceScan: { enabled: false } },
    [
      // 确认清单：开始执行 + 只在连续驳回时问
      () => ({
        'relay-dispatch': { id: 'relay-dispatch', selected: ['开始执行'] },
        'relay-human': { id: 'relay-human', selected: ['只在连续驳回时问'] },
      }),
      // 第 2 轮驳回后的升级询问
      () => ({ 'relay-escalate': { id: 'relay-escalate', selected: ['我都改好了，照此接收'] } }),
    ],
  )
  const out = await st.relay.execute({ task: '做事', acceptance: '做好', max_rounds: 2 }, exec())
  console.log('1', JSON.stringify({ stopped: out.stopped_reason, rounds: out.rounds, decisions: out.human.decisions, asks: st.questions.length }))
  assert.equal(out.human.decisions, 1, '配置 3 但上限 2 时，第 2 轮必须真的问人一次')
  assert.equal(st.questions.length, 2, '应问两次：确认清单 + 升级')
  assert.equal(out.stopped_reason, 'human-accepted', '人选择接收后应以此结束')
  assert.equal(out.passed, true)
  const roadmap = out.human.roadmap.join(' ')
  assert.ok(roadmap.includes('按 2 轮执行'), `roadmap 应说明阈值被收口，实际：${roadmap}`)
  console.log('SCENARIO-1 OK（阈值被收口到轮次上限）')
}

// ── 场景 2：max_rounds=1 单轮，驳回后也要问人（threshold 压到 1）──
{
  const st = fixture(
    { humanReview: { escalateAfter: 3 }, workspaceScan: { enabled: false } },
    [
      () => ({
        'relay-dispatch': { id: 'relay-dispatch', selected: ['开始执行'] },
        'relay-human': { id: 'relay-human', selected: ['只在连续驳回时问'] },
      }),
      () => ({ 'relay-escalate': { id: 'relay-escalate', selected: ['别跑了，到此为止'] } }),
    ],
  )
  const out = await st.relay.execute({ task: '做事', acceptance: '做好', max_rounds: 1 }, exec())
  console.log('2', JSON.stringify({ stopped: out.stopped_reason, decisions: out.human.decisions, asks: st.questions.length }))
  assert.equal(out.human.decisions, 1, '单轮也要问人一次')
  assert.equal(out.stopped_reason, 'human-stopped', '选择到此为止应以 human-stopped 结束')
  console.log('SCENARIO-2 OK（单轮也触发升级）')
}

// ── 场景 3：escalateAfter=0 时保持关闭，不受收口逻辑影响 ──
{
  const st = fixture(
    { humanReview: { escalateAfter: 0 }, workspaceScan: { enabled: false } },
    [() => ({ 'relay-dispatch': { id: 'relay-dispatch', selected: ['开始执行'] } })],
  )
  const out = await st.relay.execute({ task: '做事', acceptance: '做好', max_rounds: 2 }, exec())
  console.log('3', JSON.stringify({ stopped: out.stopped_reason, decisions: out.human.decisions, asks: st.questions.length }))
  assert.equal(out.human.decisions, 0, 'escalateAfter=0 表示关闭，不该问人')
  assert.equal(st.questions.length, 1, '只应有确认清单一次')
  assert.equal(out.stopped_reason, 'max-rounds')
  console.log('SCENARIO-3 OK（0 仍表示关闭）')
}

// ── 场景 4：配置值没超过上限时，文案不该出现「按 N 轮执行」 ──
{
  const st = fixture(
    { humanReview: { escalateAfter: 2 }, workspaceScan: { enabled: false } },
    [() => ({
      'relay-dispatch': { id: 'relay-dispatch', selected: ['开始执行'] },
      'relay-human': { id: 'relay-human', selected: ['只在连续驳回时问'] },
    })],
  )
  const out = await st.relay.execute({ task: '做事', acceptance: '做好', max_rounds: 2 }, exec())
  const roadmap = out.human.roadmap.join(' ')
  console.log('4 roadmap:', roadmap)
  assert.ok(!roadmap.includes('按 2 轮执行'), '配置 2、上限 2 时不该出现收口说明')
  assert.ok(roadmap.includes('连续驳回 2 轮'), '应如实说 2 轮')
  console.log('SCENARIO-4 OK（未超上限时文案正常）')
}

await rm(dir, { recursive: true, force: true })
console.log('\nESCALATE CAP OK')
