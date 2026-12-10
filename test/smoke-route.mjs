// 路由健壮性：model 误带 provider 前缀应被自动纠正；不可用路由应给出可操作的提示。
import assert from 'node:assert/strict'

const mod = await import('../index.js')

/**
 * 造一套最小 ctx。
 * @param {{providers?: string[], modelsByProvider?: Record<string, string[]>}} opts
 */
function makeCtx(opts = {}) {
  const providers = opts.providers ?? ['yg', 'workbuddy', 'ql']
  const modelsByProvider = opts.modelsByProvider ?? { yg: ['gpt-6.1-sol', 'gpt-5.6-sol'], workbuddy: ['deepseek-v4.1-flash'] }
  const registered = []
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    get: () => undefined,
    tools: { register(def) { registered.push(def); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      // 只接受「provider 与 model 都存在」的组合，模拟真实运行时。
      async resolveCallConfig(callConfig) {
        const provider = callConfig.provider
        const model = callConfig.model
        if (!providers.includes(provider)) {
          throw new Error(`no adapter registered for provider "${provider}"`)
        }
        const models = modelsByProvider[provider] ?? []
        if (!models.includes(model)) {
          throw new Error(`pi-ai provider "${provider}" has no configured model "${model}"`)
        }
        return callConfig
      },
      listProviders: async () => providers.map((id) => ({ id, name: id })),
      listModels: async (p) => (modelsByProvider[p] ?? []).map((id) => ({ id, provider: p })),
      async *stream() {
        yield { type: 'text-delta', text: JSON.stringify({ passed: true, score: 95, summary: '达标', issues: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation() {
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: '做完了' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, { workspaceScan: { enabled: false } })
  return { ctx, relay: registered.find((d) => d.name === 'relay') }
}

const exec = () => ({
  signal: new AbortController().signal,
  agent: { id: 's1', session: { header: { cwd: process.cwd() }, requestHeader: () => ({ config: { provider: 'yg', model: 'gpt-6.1-sol' } }) } },
})

// ── 场景 A：model 误带 provider 前缀，应自动纠正并跑通 ─────────────────
{
  const { relay } = makeCtx()
  const out = await relay.execute({
    task: '随便做点事',
    max_rounds: 1,
    worker: { provider: 'yg', model: 'yg/gpt-6.1-sol' },
    reviewer: { provider: 'yg', model: 'gpt-5.6-sol' },
  }, exec())
  console.log('A', JSON.stringify({ worker: out.worker_route, passed: out.passed, warning: out.warning }))
  assert.equal(out.worker_route, 'yg/gpt-6.1-sol', '应剥掉重复前缀，而不是 yg/yg/gpt-6.1-sol')
  assert.equal(out.passed, true, '纠正后应正常跑完')
  assert.ok(typeof out.warning === 'string' && out.warning.includes('去掉重复的 provider 前缀'),
    '应提示 model 被自动纠正过')
  console.log('SCENARIO-A OK（自动纠正前缀）')
}

// ── 场景 B：路由确实不可用，报错必须给出可操作提示 ─────────────────────
{
  const { relay } = makeCtx()
  let message = ''
  try {
    await relay.execute({
      task: '随便做点事',
      max_rounds: 1,
      worker: { provider: 'nosuch', model: 'whatever' },
      reviewer: { provider: 'yg', model: 'gpt-6.1-sol' },
    }, exec())
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  console.log('B message 片段:', message.slice(0, 400))
  assert.ok(message.includes('不可用'), '应说明路由不可用')
  assert.ok(message.includes('当前可用的 provider'), '应列出可用 provider')
  assert.ok(message.includes('yg'), '列表里应有真实 provider')
  assert.ok(message.includes('不要在 model 里重复 provider 前缀'), '应点明常见误填')
  assert.ok(message.includes('relay_routes'), '应指向 relay_routes')
  console.log('SCENARIO-B OK（不可用路由给出可操作提示）')
}

// ── 场景 C：前缀纠正后与 reviewer 撞同一模型，两条提示都要在 ───────────
{
  const { relay } = makeCtx()
  const out = await relay.execute({
    task: '随便做点事',
    max_rounds: 1,
    worker: { provider: 'yg', model: 'yg/gpt-6.1-sol' },
    reviewer: { provider: 'yg', model: 'gpt-6.1-sol' },
  }, exec())
  console.log('C warning:', out.warning)
  assert.ok(out.warning.includes('同一个模型'), '应提示 worker 与 reviewer 同源')
  assert.ok(out.warning.includes('去掉重复的 provider 前缀'), '同时应提示前缀被纠正')
  console.log('SCENARIO-C OK（两条提示共存）')
}

console.log('\nROUTE GUARD OK')
