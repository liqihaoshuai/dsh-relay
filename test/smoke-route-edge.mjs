// 路由纠正的边界情况：不能误伤、不能崩。
import assert from 'node:assert/strict'

const mod = await import('../index.js')

function makeCtx(providers = ['deepseek-account', 'yg', 'workbuddy']) {
  const registered = []
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    get: () => undefined,
    tools: { register(def) { registered.push(def); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(c) {
        if (!providers.includes(c.provider)) throw new Error(`no adapter for "${c.provider}"`)
        // 只要 model 不是空、且不含 provider 前缀就当作存在
        if (!c.model || c.model.includes('/')) throw new Error(`provider "${c.provider}" has no configured model "${c.model}"`)
        return c
      },
      listProviders: async () => providers.map((id) => ({ id })),
      listModels: async (p) => [{ id: 'gpt-6.1-sol', provider: p }],
      async *stream() {
        yield { type: 'text-delta', text: JSON.stringify({ passed: true, summary: 'ok', issues: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation() {
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, { workspaceScan: { enabled: false } })
  return registered.find((d) => d.name === 'relay')
}

const exec = () => ({
  signal: new AbortController().signal,
  agent: { id: 's1', session: { header: { cwd: process.cwd() }, requestHeader: () => ({ config: { provider: 'yg', model: 'gpt-6.1-sol' } }) } },
})

// 1) 正常 model（不含斜杠）不该被改动，也不该有前缀提示
{
  const relay = makeCtx()
  const out = await relay.execute({
    task: 'x', max_rounds: 1,
    worker: { provider: 'yg', model: 'gpt-6.1-sol' },
    reviewer: { provider: 'workbuddy', model: 'gpt-6.1-sol' },
  }, exec())
  assert.equal(out.worker_route, 'yg/gpt-6.1-sol')
  assert.ok(!String(out.warning || '').includes('去掉重复的 provider 前缀'), '正常路由不该出现前缀纠正提示')
  console.log('1 OK 正常路由不被误改')
}

// 2) provider 不同、model 里含别的 provider 名 —— 不能乱剥
{
  const relay = makeCtx()
  const out = await relay.execute({
    task: 'x', max_rounds: 1,
    worker: { provider: 'yg', model: 'workbuddy/gpt-6.1-sol' },
    reviewer: { provider: 'workbuddy', model: 'gpt-6.1-sol' },
  }, exec()).catch((e) => ({ error: e.message }))
  // 这种情况不该被「纠正」成 gpt-6.1-sol（因为前缀不是本 provider），应如实报错
  assert.ok(out.error || !String(out.worker_route).includes('yg/gpt-6.1-sol'),
    '前缀不属于本 provider 时不应擅自剥掉')
  console.log('2 OK 非本 provider 的前缀不被误剥')
}

// 3) model 只有一个斜杠且与 provider 相同 → 应剥
{
  const relay = makeCtx()
  const out = await relay.execute({
    task: 'x', max_rounds: 1,
    worker: { provider: 'yg', model: 'yg/gpt-6.1-sol' },
    reviewer: { provider: 'workbuddy', model: 'gpt-6.1-sol' },
  }, exec())
  assert.equal(out.worker_route, 'yg/gpt-6.1-sol')
  assert.ok(out.warning.includes('去掉重复的 provider 前缀'))
  console.log('3 OK 本 provider 前缀被正确剥掉')
}

// 4) 空 provider / model 回退到插件默认路由（DSH 账号自带模型），不再继承父会话的任意路由
{
  const relay = makeCtx()
  const out = await relay.execute({ task: 'x', max_rounds: 1, worker: { provider: '', model: '' } }, exec())
    .catch((e) => ({ error: e.message }))
  if (out.error) {
    assert.ok(false, `空路由应回退到默认路由，不该报错：${out.error}`)
  }
  assert.equal(out.worker_route, 'deepseek-account/deepseek-flash', '空路由应回退到默认 worker（DSH 账号自带 DeepSeek-V4.1-Flash）')
  assert.equal(out.reviewer_route, 'deepseek-account/deepseek-v4-pro', '默认 reviewer 应是 DSH 账号自带 DeepSeek-V4-Pro')
  console.log('4 OK 空路由回退到默认路由')
}

// 4b) 父会话没有任何路由也不影响默认路由生效；环境里没有默认 provider 时才报「不可用」
{
  const relay = makeCtx()
  const bareExec = () => ({
    signal: new AbortController().signal,
    agent: { id: 's1', session: { header: { cwd: process.cwd() }, requestHeader: () => ({ config: {} }) } },
  })
  const out = await relay.execute({ task: 'x', max_rounds: 1 }, bareExec())
  assert.equal(out.worker_route, 'deepseek-account/deepseek-flash')
  assert.equal(out.reviewer_route, 'deepseek-account/deepseek-v4-pro')
  console.log('4b OK 父会话无路由时仍用默认路由')

  const noDefault = makeCtx(['yg', 'workbuddy'])
  const err = await noDefault.execute({ task: 'x', max_rounds: 1 }, bareExec()).catch((e) => e.message)
  assert.ok(String(err).includes('不可用'), `默认 provider 不存在时应报不可用，实际：${String(err).slice(0, 120)}`)
  console.log('4c OK 默认 provider 不在环境里时给出不可用提示')
}

// 5) llm 没有 listProviders 时，路由失败仍要有基本提示，不能崩
{
  const registered = []
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    get: () => undefined,
    tools: { register(def) { registered.push(def); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig() { throw new Error('nope') },
      // 故意不提供 listProviders / listModels
      async *stream() {},
    },
    subagents: { async startActivation() { throw new Error('unused') } },
  }
  mod.apply(ctx, { workspaceScan: { enabled: false } })
  const relay = registered.find((d) => d.name === 'relay')
  const err = await relay.execute({ task: 'x', max_rounds: 1 }, exec()).catch((e) => e.message)
  assert.ok(String(err).includes('不可用'), '仍应报不可用')
  assert.ok(String(err).includes('relay_routes'), '缺少 listProviders 时应退回指向 relay_routes')
  console.log('5 OK llm 无 listProviders 时不崩')
}

console.log('\nROUTE EDGE OK')
