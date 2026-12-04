// 场景 2：worker 永远不落盘（假跑），审核永远驳回 → 应在第 2 轮被「防空转」提前掐掉。
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')

const registered = []
const ctx = {
  logger: () => ({ warn() {}, info() {}, debug() {} }),
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { registered.push(def); return () => {} } },
  systemPrompt: { section: () => () => {}, getSectionOrder: () => 2800, getContextOrder: () => 120 },
  llm: {
    async resolveCallConfig(c) { return c },
    listProviders: () => [],
    async *stream() {
      yield { type: 'text-delta', text: JSON.stringify({ passed: false, score: 10, summary: '还是没改', issues: [{ severity: 'blocker', problem: '零改动', fix_hint: '动手' }] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  },
  subagents: {
    async startActivation() {
      return {
        childId: 'c', name: 'w',
        result: Promise.resolve({ output: [{ type: 'text', text: '我做完了（其实什么都没做）' }], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  },
}

mod.apply(ctx, {})
const relay = registered.find((d) => d.name === 'relay')
const dir = await mkdtemp(join(tmpdir(), 'relay-smoke2-'))
await writeFile(join(dir, 'keep.txt'), 'unchanged')

const out = await relay.execute(
  { task: '改点东西', acceptance: '必须有改动' },
  { signal: new AbortController().signal, agent: { id: 's1', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } } },
)
await rm(dir, { recursive: true, force: true })
console.log(JSON.stringify({ passed: out.passed, rounds: out.rounds, stopped_reason: out.stopped_reason, summary: out.summary, warning: out.warning }, null, 2))
if (out.stopped_reason !== 'no-progress') throw new Error(`expected no-progress, got ${out.stopped_reason}`)
console.log('SCENARIO2 OK')

// 场景 3：worker 异常终止 → 不应调用 reviewer，直接 blocker
let reviewerCalled = 0
ctx.llm.stream = async function* () { reviewerCalled += 1; yield { type: 'finish', reason: { kind: 'stop' } } }
ctx.subagents.startActivation = async () => ({
  childId: 'c', name: 'w',
  result: Promise.resolve({ output: [], stopReason: 'max-tokens', diagnostic: 'token budget exhausted' }),
  dispose: async () => {},
})
const out3 = await relay.execute({ task: 'x', max_rounds: 1 }, { signal: new AbortController().signal, agent: { id: 's1', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } } })
console.log(JSON.stringify({ passed: out3.passed, rounds: out3.rounds, reviewerCalled, issue: out3.history[0].issues[0].problem }, null, 2))
if (reviewerCalled !== 0) throw new Error('reviewer should be skipped when worker aborts')
if (out3.passed) throw new Error('should not pass')
console.log('SCENARIO3 OK')
