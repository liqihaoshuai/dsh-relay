import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')

const dir = await mkdtemp(join(tmpdir(), 'relay-meta-'))
await writeFile(join(dir, 'a.txt'), 'x')

const registered = []
const ctx = {
  logger: () => ({ warn() {}, info() {}, debug() {} }),
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { registered.push(def); return () => {} } },
  get(name) { return name === 'userQuestions' ? undefined : undefined },
  systemPrompt: { section: () => () => {}, getSectionOrder: () => 2800, getContextOrder: () => 120 },
  llm: {
    async resolveCallConfig(c) { return c },
    listProviders: () => [],
    listModels: () => [],
    async *stream() {
      yield { type: 'text-delta', text: JSON.stringify({ passed: true, score: 95, summary: '达标', issues: [] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  },
  subagents: {
    async startActivation() {
      await writeFile(join(dir, `gen-${Date.now()}.txt`), 'changed')
      return {
        childId: 'c', name: 'w',
        result: Promise.resolve({ output: [{ type: 'text', text: '第 1 轮报告：我新建了 selection.ts，1761 字节。' }], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  },
}
mod.apply(ctx, {})
const relay = registered.find((d) => d.name === 'relay')

const out = await relay.execute(
  { task: '写个选择模块', acceptance: '有文件产出', max_rounds: 1 },
  { signal: new AbortController().signal, agent: { id: 's', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } } },
)

const meta = relay.output.presentationMeta({}, out)
const round = meta.rounds_detail[0]
console.log('round keys:', Object.keys(round).join(','))
console.log('report:', JSON.stringify(round.report))
console.log('workerRoute:', JSON.stringify(round.workerRoute))
console.log('reviewerRoute:', JSON.stringify(round.reviewerRoute))

let failed = false
if (typeof round.report !== 'string' || !round.report.includes('selection.ts')) {
  console.error('FAIL: report 没进投影'); failed = true
}
if (typeof round.workerRoute !== 'string' || round.workerRoute.length === 0) {
  console.error('FAIL: workerRoute 没进投影'); failed = true
}
if (typeof round.reviewerRoute !== 'string' || round.reviewerRoute.length === 0) {
  console.error('FAIL: reviewerRoute 没进投影'); failed = true
}

await rm(dir, { recursive: true, force: true })
if (failed) process.exit(1)
console.log('META OK')
