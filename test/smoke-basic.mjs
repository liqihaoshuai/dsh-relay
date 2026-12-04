// 冒烟测试：用假 ctx 把插件跑起来，验证注册、配置解析、工作区指纹、审核结论归一化。
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')
console.log('exports:', Object.keys(mod).sort().join(','))

const registered = []
const sections = []
const disposers = []

const ctx = {
  logger: () => ({ warn: (...a) => console.log('[warn]', ...a), info: () => {}, debug: () => {} }),
  effect(fn) {
    const d = fn()
    disposers.push(d)
    return () => { if (typeof d === 'function') d() }
  },
  tools: {
    register(def) {
      registered.push(def)
      return () => {}
    },
  },
  systemPrompt: {
    section(s) { sections.push(s); return () => {} },
    getSectionOrder: (n) => ({ TOOL_SUBAGENT: 2800 }[n] ?? 100),
    getContextOrder: () => 120,
  },
  llm: {
    async resolveCallConfig(c) { return c },
    listProviders: async () => [{ id: 'a', name: 'A' }],
    listModels: async (p) => [{ provider: p, id: 'm1', name: 'M1' }],
    async *stream() {},
  },
  subagents: {
    async startActivation() { throw new Error('not used in smoke') },
  },
}

mod.apply(ctx, {
  worker: { provider: 'deepseek', model: 'deepseek-flash' },
  reviewer: { provider: 'yg', model: 'gpt-5.6-sol', reasoningEffort: 'high' },
})

console.log('registered tools:', registered.map((d) => d.name).join(', '))
console.log('system sections:', sections.map((s) => `${s.name}@${s.order}`).join(', '))

const relay = registered.find((d) => d.name === 'relay')
const routes = registered.find((d) => d.name === 'relay_routes')
if (!relay || !routes) throw new Error('tools missing')

// 1) 参数 schema 是否合法结构
console.log('relay params keys:', Object.keys(relay.parameters.properties).join(','))
console.log('relay required:', relay.parameters.required.join(','))
console.log('output schema keys:', Object.keys(relay.output.schema.properties).join(','))

// 2) render 是否能在最小返回值下工作
const minimal = {
  passed: false,
  rounds: 1,
  worker_route: 'deepseek/deepseek-flash',
  reviewer_route: 'yg/gpt-5.6-sol',
  summary: '测试',
  answer: '成品',
  history: [{ round: 1, passed: false, score: 40, summary: '不够', issues: [{ severity: 'blocker', problem: '缺文件', fix_hint: '补上' }], changed: 0 }],
  stopped_reason: 'max-rounds',
  warning: '',
}
const blocks = relay.output.render({ task: 't' }, minimal)
console.log('render ok, blocks:', blocks.length, '| chars:', blocks[0].text.length)

// 3) relay_routes 实际执行
const routesOut = await routes.execute({}, { signal: new AbortController().signal, agent: { id: 's1' } })
console.log('routes exec:', JSON.stringify(routesOut).slice(0, 200))

// 4) 工作区指纹：真实目录跑一次（间接通过 relay.execute 前的快照？改为直接验证 diff 行为）
const dir = await mkdtemp(join(tmpdir(), 'relay-smoke-'))
await mkdir(join(dir, 'src'), { recursive: true })
await writeFile(join(dir, 'src', 'a.txt'), 'hello')
await writeFile(join(dir, 'b.txt'), 'x'.repeat(100))

// 用一个受控的 subagents 桩，验证完整 execute 主循环
let workerCalls = 0
ctx.subagents.startActivation = async (spec) => {
  workerCalls += 1
  console.log(`  [worker ${workerCalls}] provider=${spec.agentOptions.provider}/${spec.agentOptions.model} maxDepth=${spec.maxDepth} delivery=${spec.delivery} label=${spec.label}`)
  // 第 1 轮：不写文件，模拟「假跑」；第 2 轮：写一个文件
  if (workerCalls === 2) await writeFile(join(dir, 'src', 'b.txt'), 'fixed')
  return {
    childId: 'c1',
    name: 'w1',
    result: Promise.resolve({
      output: [{ type: 'text', text: workerCalls === 1 ? '我改好了（其实没改）' : '这次真改了' }],
      stopReason: 'completed',
    }),
    dispose: async () => {},
  }
}
let reviewerCalls = 0
ctx.llm.stream = async function* (opts) {
  reviewerCalls += 1
  console.log(`  [reviewer ${reviewerCalls}] provider=${opts.provider}/${opts.model} temp=${opts.temperature}`)
  const verdict = reviewerCalls === 1
    ? { passed: false, score: 30, summary: '工作区没有任何改动', issues: [{ severity: 'blocker', problem: '未产生任何文件改动', fix_hint: '真的去改文件' }] }
    : { passed: true, score: 95, summary: '已按要求修改', issues: [] }
  yield { type: 'text-delta', text: JSON.stringify(verdict) }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

const execResult = await relay.execute(
  { task: '把 src/b.txt 改掉', acceptance: 'src/b.txt 内容变化', context: dir },
  { signal: new AbortController().signal, agent: { id: 's1', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } } },
)
console.log('execute result:', JSON.stringify(execResult, null, 2).slice(0, 1200))

await rm(dir, { recursive: true, force: true })
console.log('\nSMOKE OK')
