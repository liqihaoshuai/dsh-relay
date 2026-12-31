// 插件设置页的 Host 侧约定：Config schema 暴露 volatile 字段，
// normalizeConfig 解包 volatile 引用，execute 每次读取最新配置。
import assert from 'node:assert/strict'
import { Config, normalizeConfig, apply } from '../index.js'

// 1. schema 的字段声明
{
  assert.equal(Config.type, 'object')
  const resolved = Config({})
  assert.equal(typeof resolved.maxRounds.get, 'function', 'maxRounds 应是 volatile 配置')
  assert.equal(typeof resolved.worker.provider.get, 'function', 'worker.provider 应是 volatile 配置')
  assert.equal(typeof resolved.reviewer.model.get, 'function', 'reviewer.model 应是 volatile 配置')
  assert.equal(typeof resolved.parallel.enabled.get, 'function', 'parallel.enabled 应是 volatile 配置')
  assert.equal(typeof resolved.humanReview.confirmRelay.get, 'function', 'humanReview 字段应是 volatile 配置')
  assert.equal(typeof resolved.workspaceScan.maxDepth.get, 'function', 'workspaceScan 字段应是 volatile 配置')
}

// 2. normalizeConfig 能解包 DSH 传入的 volatile 引用
{
  const ref = (get) => ({ get })
  const config = normalizeConfig({
    maxRounds: ref(() => 5),
    worker: { provider: ref(() => 'yg'), model: ref(() => 'gpt-6.1-sol'), reasoningEffort: ref(() => 'high') },
    reviewer: { provider: ref(() => 'other'), model: ref(() => 'strong-model') },
    parallel: { enabled: ref(() => true), maxWorkers: ref(() => 4) },
    humanReview: { confirmRelay: ref(() => false), escalateAfter: ref(() => 1) },
    workspaceScan: { maxFiles: ref(() => 1234), maxDepth: ref(() => 6) },
  })
  assert.equal(config.maxRounds, 5)
  assert.equal(config.worker.provider, 'yg')
  assert.equal(config.worker.model, 'gpt-6.1-sol')
  assert.equal(config.reviewer.provider, 'other')
  assert.equal(config.parallel.enabled, true)
  assert.equal(config.parallel.maxWorkers, 4)
  assert.equal(config.humanReview.confirmRelay, false)
  assert.equal(config.humanReview.escalateAfter, 1)
  assert.equal(config.workspaceScan.maxFiles, 1234)
  assert.equal(config.workspaceScan.maxDepth, 6)
}

// 3. 设置保存后，下一次 execute 会读取新值；旧任务不重读中途值
{
  const registered = []
  const workerRoutes = []
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    get: () => undefined,
    tools: { register(def) { registered.push(def); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(config) { return config },
      listProviders: async () => [],
      listModels: async () => [],
      async *stream() {
        yield { type: 'text-delta', text: JSON.stringify({ passed: true, summary: 'ok', issues: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation(spec) {
        workerRoutes.push(`${spec.agentOptions.provider}/${spec.agentOptions.model}`)
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  let maxRounds = 2
  let workerProvider = 'yg'
  let workerModel = 'gpt-6.1-sol'
  const ref = (get) => ({ get })
  const rawConfig = {
    maxRounds: ref(() => maxRounds),
    worker: { provider: ref(() => workerProvider), model: ref(() => workerModel) },
    reviewer: { provider: ref(() => 'deepseek-account'), model: ref(() => 'deepseek-v4-pro') },
    parallel: { enabled: ref(() => true), maxWorkers: ref(() => 3) },
  }
  apply(ctx, rawConfig)
  const relay = registered.find((def) => def.name === 'relay')
  const exec = {
    agent: { id: 's1', session: { header: { cwd: process.cwd() }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } },
    signal: new AbortController().signal,
  }
  const first = await relay.execute({ task: 'x', acceptance: 'ok', max_rounds: 1, verify_workspace: false }, exec)
  assert.equal(first.worker_route, 'yg/gpt-6.1-sol')
  assert.deepEqual(workerRoutes, ['yg/gpt-6.1-sol'])

  // 设置页更新后只影响后续调用
  workerProvider = 'other'
  workerModel = 'strong-model'
  maxRounds = 4
  const second = await relay.execute({ task: 'x', acceptance: 'ok', verify_workspace: false }, exec)
  assert.equal(second.worker_route, 'other/strong-model')
  assert.deepEqual(workerRoutes, ['yg/gpt-6.1-sol', 'other/strong-model'])
}

console.log('SETTINGS OK')
