// 模型路由选择：调用 relay 时没有明确 worker / reviewer，派发前在对话里询问用户
// 「使用默认路由」还是「自定义路由（自己填 worker / reviewer）」。
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')
const { parseRouteSelection } = await import('../lib/text.js')
const ctxDefault = (await import('../lib/config.js')).normalizeConfig({})

async function makeProject() {
  const dir = await mkdtemp(join(tmpdir(), 'relay-route-choice-'))
  await writeFile(join(dir, 'seed.txt'), 'seed')
  return dir
}

/**
 * @param {{answers?: Array<Function>, config?: object, withQuestions?: boolean}} options
 */
function fixture(options = {}) {
  const state = {
    registered: [],
    askRequests: [],
    queue: [...(options.answers ?? [])],
    workerCalls: 0,
    workerRoutes: [],
    reviewerRoutes: [],
    reviewerPayloads: [],
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    tools: { register(def) { state.registered.push(def); return () => {} } },
    get: (name) => (name === 'userQuestions' && options.withQuestions !== false
      ? {
        async ask(request) {
          state.askRequests.push(request)
          if (request.questions.length === 1 && request.questions[0].id === 'relay-use') {
            return { answers: [{ id: 'relay-use', selected: [options.useRelay ?? '使用 relay'] }] }
          }
          const next = state.queue.shift()
          if (next === undefined) return { answers: [] }
          const map = next(request)
          return { answers: Array.isArray(map) ? map : Object.entries(map ?? {}).map(([id, item]) => ({ id, ...item })) }
        },
      }
      : undefined),
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(c) {
        state.checked = true
        if (c.provider === 'nosuch') throw new Error(`no adapter for "${c.provider}"`)
        return c
      },
      listProviders: async () => [{ id: 'deepseek-account' }, { id: 'yg' }, { id: 'other' }],
      listModels: async () => [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }, { id: 'gpt-6.1-sol' }, { id: 'strong-model' }],
      async *stream(opts) {
        state.reviewerRoutes.push(`${opts.provider}/${opts.model}`)
        state.reviewerPayloads.push(JSON.parse(opts.messages[0].content[0].text))
        yield { type: 'text-delta', text: JSON.stringify({ passed: true, score: 95, summary: '通过', issues: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation(spec) {
        state.workerCalls += 1
        state.workerRoutes.push(`${spec.agentOptions.provider}/${spec.agentOptions.model}`)
        await writeFile(join(spec.cwd ?? process.cwd(), `out-${state.workerCalls}.txt`), `attempt ${state.workerCalls}`)
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: `第 ${state.workerCalls} 轮报告` }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, options.config ?? {})
  state.relay = state.registered.find((d) => d.name === 'relay')
  return state
}

const exec = (dir) => ({
  signal: new AbortController().signal,
  agent: { id: 's1', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } },
})

// ── 0. 解析函数单元：标签写法、仅写一个角色、无标签两个路由、看不懂的内容 ──
{
  assert.deepEqual(parseRouteSelection('worker=yg/gpt-6.1-sol，reviewer=other/strong-model'), {
    worker: { provider: 'yg', model: 'gpt-6.1-sol' },
    reviewer: { provider: 'other', model: 'strong-model' },
  })
  assert.deepEqual(parseRouteSelection('reviewer: deepseek-account/deepseek-v4-pro'), {
    reviewer: { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  })
  assert.deepEqual(parseRouteSelection('yg/gpt-6.1-sol, deepseek-account/deepseek-v4-pro'), {
    worker: { provider: 'yg', model: 'gpt-6.1-sol' },
    reviewer: { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  })
  assert.deepEqual(parseRouteSelection('随便写点什么'), {}, '不认识的内容不硬猜')
  assert.deepEqual(parseRouteSelection('参考 backend/app 的实现'), {}, '路径不是路由')
  assert.deepEqual(parseRouteSelection(''), {})
  console.log('0 OK parseRouteSelection')
}

const dir = await makeProject()
try {
  // ── 1. 没写 worker / reviewer → 弹问题；选「使用默认路由」→ 用 DSH 账号自带模型 ──
  {
    const state = fixture({
      answers: [() => ({
        'relay-route': { selected: ['使用默认路由'] },
        'relay-dispatch': { selected: ['开始执行'] },
        'relay-human': { selected: ['不用问，一路跑'] },
        'relay-acceptance': { selected: ['就这么办'] },
      })],
    })
    const out = await state.relay.execute({ task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir }, exec(dir))
    assert.deepEqual(state.askRequests.map(r => r.questions.map(q => q.id)), [
      ['relay-use'], ['relay-route', 'relay-dispatch', 'relay-human', 'relay-acceptance'],
    ])
    const routeQuestion = state.askRequests[1].questions[0]
    assert.ok(routeQuestion !== undefined, '没写路由时必须有「模型路由」问题')
    assert.equal(routeQuestion.options.length, 2)
    assert.ok(routeQuestion.options.some((o) => o.label.startsWith('使用默认路由')))
    assert.ok(routeQuestion.options.some((o) => o.label.startsWith('自定义路由')))
    assert.ok(routeQuestion.detail.includes('worker（执行）'), '要说明默认执行者')
    assert.ok(routeQuestion.detail.includes('reviewer（审核）'), '要说明默认审核者')
    assert.equal(out.route_choice, 'default')
    assert.equal(out.worker_route, 'deepseek-account/deepseek-flash')
    assert.equal(out.reviewer_route, 'deepseek-account/deepseek-v4-pro')
    assert.deepEqual(state.workerRoutes, ['deepseek-account/deepseek-flash'])
    assert.deepEqual(state.reviewerRoutes, ['deepseek-account/deepseek-v4-pro'])
    assert.ok(out.human.roadmap.join(' ').includes('默认路由'), 'roadmap 要写明最终使用了默认路由')
    console.log('1 OK 没指定路由 → 询问 → 选默认 → 使用 DSH 账号默认模型')
  }

  // ── 2. 选自定义：输入框里写 worker=…，reviewer=… → 用用户选的模型 ──
  {
    const state = fixture({
      answers: [() => ({
        'relay-route': { selected: ['自定义路由'], custom: 'worker=yg/gpt-6.1-sol，reviewer=other/strong-model' },
        'relay-dispatch': { selected: ['开始执行'] },
        'relay-human': { selected: ['不用问，一路跑'] },
        'relay-acceptance': { selected: ['就这么办'] },
      })],
    })
    const out = await state.relay.execute({ task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir }, exec(dir))
    assert.equal(out.route_choice, 'custom')
    assert.equal(out.worker_route, 'yg/gpt-6.1-sol')
    assert.equal(out.reviewer_route, 'other/strong-model')
    assert.deepEqual(state.workerRoutes, ['yg/gpt-6.1-sol'])
    assert.deepEqual(state.reviewerRoutes, ['other/strong-model'])
    assert.equal(state.workerCalls, 1)
    assert.ok(out.human.notes.join(' ').includes('你自定义了模型路由'), '结果里要记下是用户自己选的')
    assert.ok(out.human.roadmap.join(' ').includes('你自定义了'), 'roadmap 写明自定义')
    console.log('2 OK 选自定义并填写 worker/reviewer → 真正生效')
  }

  // ── 3. 只指定了 worker → 问题里只提示缺 reviewer；只填 reviewer → worker 保留调用方指定的 ──
  {
    let captured = ''
    const state = fixture({
      answers: [(request) => {
        const q = request.questions.find((x) => x.id === 'relay-route')
        captured = q ? `${q.question}\n${q.detail}` : ''
        return {
          'relay-route': { selected: ['自定义路由'], custom: 'reviewer=other/strong-model' },
          'relay-dispatch': { selected: ['开始执行'] },
          'relay-human': { selected: ['不用问，一路跑'] },
          'relay-acceptance': { selected: ['就这么办'] },
        }
      }],
    })
    const out = await state.relay.execute({
      task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir,
      worker: { provider: 'yg', model: 'gpt-6.1-sol' },
    }, exec(dir))
    assert.ok(captured.includes('没有指定审核者（reviewer）'), `只缺 reviewer 时问题应点名它：${captured.slice(0, 120)}`)
    assert.ok(!captured.includes('执行者（worker）和审核者（reviewer）'), '已经指定 worker 时不应说两个都没指定')
    assert.equal(out.route_choice, 'custom')
    assert.equal(out.worker_route, 'yg/gpt-6.1-sol', '只写 reviewer 时 worker 保留调用方指定')
    assert.equal(out.reviewer_route, 'other/strong-model', 'reviewer 用用户写的')
    console.log('3 OK 只指定 worker → 只询问缺失的 reviewer → 只覆盖填写的角色')
  }

  // ── 4. 自定义路由不可用 → 退回默认并明确说明，任务照常跑 ──
  {
    const state = fixture({
      answers: [() => ({
        'relay-route': { selected: ['自定义路由'], custom: 'worker=nosuch/model-x' },
        'relay-dispatch': { selected: ['开始执行'] },
        'relay-human': { selected: ['不用问，一路跑'] },
        'relay-acceptance': { selected: ['就这么办'] },
      })],
    })
    const out = await state.relay.execute({ task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir }, exec(dir))
    assert.equal(state.workerCalls, 1, '路由不可用也要用默认继续跑')
    assert.equal(out.worker_route, 'deepseek-account/deepseek-flash', '不可用的自定义路由退回默认')
    assert.equal(out.route_choice, 'default')
    assert.ok(out.human.notes.join(' ').includes('不可用'), '要明确说明自定义路由没生效')
    console.log('4 OK 自定义路由不可用 → 退回默认并说明')
  }

  // ── 5. 写了看不懂的内容 → 退回默认并说明，不崩 ──
  {
    const state = fixture({
      answers: [() => ({
        'relay-route': { selected: ['自定义路由'], custom: '我要用最强的那个模型' },
        'relay-dispatch': { selected: ['开始执行'] },
        'relay-human': { selected: ['不用问，一路跑'] },
        'relay-acceptance': { selected: ['就这么办'] },
      })],
    })
    const out = await state.relay.execute({ task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir }, exec(dir))
    assert.equal(out.worker_route, 'deepseek-account/deepseek-flash')
    assert.equal(out.route_choice, 'default')
    assert.ok(out.human.notes.join(' ').includes('没有识别出'), '说明填的内容没被识别为路由')
    console.log('5 OK 填写内容无法识别为路由 → 退回默认并说明')
  }

  // ── 6. 调用方已同时指定 worker 和 reviewer → 不问路由问题 ──
  {
    const st = fixture({
      answers: [() => ({
        'relay-dispatch': { selected: ['开始执行'] },
        'relay-human': { selected: ['不用问，一路跑'] },
        'relay-acceptance': { selected: ['就这么办'] },
      })],
    })
    const out = await st.relay.execute({
      task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir,
      worker: { provider: 'yg', model: 'gpt-6.1-sol' },
      reviewer: { provider: 'other', model: 'strong-model' },
    }, exec(dir))
    const qs = st.askRequests[1].questions
    assert.ok(!qs.some((q) => q.id === 'relay-route'), '两个路由都已指定时不应再问路由')
    assert.equal(out.route_choice, 'caller')
    assert.equal(out.worker_route, 'yg/gpt-6.1-sol')
    assert.equal(out.reviewer_route, 'other/strong-model')
    console.log('6 OK 两个路由都由调用方指定 → 不问，直接用')
  }

  // ── 7. 没有交互服务（子代理/无 UI）→ 不问也不崩，沿用默认路由 ──
  {
    const st = fixture({ withQuestions: false })
    const out = await st.relay.execute({ task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir }, exec(dir))
    assert.equal(st.askRequests.length, 0)
    assert.equal(st.workerCalls, 1)
    assert.equal(out.worker_route, 'deepseek-account/deepseek-flash')
    assert.equal(out.reviewer_route, 'deepseek-account/deepseek-v4-pro')
    assert.equal(out.route_choice, 'unavailable')
    console.log('7 OK 问不到人 → 静默沿用默认路由')
  }

  // ── 8. 确认清单里选「先别动手」→ 不派发任何子代理 ──
  {
    const st = fixture({
      answers: [() => ({
        'relay-route': { selected: ['使用默认路由'] },
        'relay-dispatch': { selected: ['先别动手'] },
      })],
    })
    const out = await st.relay.execute({ task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir }, exec(dir))
    assert.equal(out.stopped_reason, 'declined')
    assert.equal(st.workerCalls, 0, '用户选择先别动手时一个子模型都不启动')
    console.log('8 OK 确认清单选先别动手 → 不派发')
  }

  // ── 9. 关掉 confirmRoute（配置项）→ 不询问，直接用默认路由 ──
  {
    const st = fixture({
      config: { humanReview: { confirmRoute: false, confirmBeforeStart: false, confirmRelay: false } },
    })
    const out = await st.relay.execute({ task: '做点事', acceptance: '有产出', max_rounds: 1, workspace: dir }, exec(dir))
    assert.equal(st.askRequests.length, 0, 'confirmRoute=false 且 confirmBeforeStart=false 时不问')
    assert.equal(out.worker_route, 'deepseek-account/deepseek-flash')
    assert.equal(st.workerCalls, 1)
    console.log('9 OK 配置 confirmRoute=false → 不询问，直接默认路由')
  }

  // ── 10. 选择不使用 relay → 不启动任何 worker/reviewer，交回主模型 ──
  {
    const st = fixture({ useRelay: '不使用 relay' })
    const out = await st.relay.execute({ task: '做点小事', acceptance: '简单完成', max_rounds: 1, workspace: dir }, exec(dir))
    assert.deepEqual(st.askRequests.map(r => r.questions.map(q => q.id)), [['relay-use']])
    assert.ok(!st.checked)
    assert.equal(out.rounds, 0)
    assert.deepEqual(out.history, [])
    assert.equal(st.relay.output.render({}, out)[0].text, out.answer)
    assert.equal(st.relay.output.presentationMeta({}, out).stopped, 'relay-not-used')
    assert.equal(out.stopped_reason, 'relay-not-used')
    assert.equal(out.route_choice, 'not-used')
    assert.equal(st.workerCalls, 0)
    assert.equal(st.reviewerRoutes.length, 0)
    assert.ok(out.answer.includes('不要再次调用 relay'))
    assert.ok(out.summary.includes('不使用 relay'))
    console.log('10 OK 选择不使用 relay → 不派发，交回主模型')
  }

  // ── 11. 默认路由值来自 config 的默认（DSH 账号自带模型）──
  {
    assert.equal(ctxDefault.worker.provider, 'deepseek-account')
    assert.equal(ctxDefault.worker.model, 'deepseek-flash')
    assert.equal(ctxDefault.reviewer.provider, 'deepseek-account')
    assert.equal(ctxDefault.reviewer.model, 'deepseek-v4-pro')
    assert.equal(ctxDefault.humanReview.confirmRoute, true, '默认开启路由询问')
    assert.equal(ctxDefault.humanReview.confirmRelay, true, '默认开启是否使用 relay 询问')
    console.log('11 OK 默认路由与 confirmRoute/confirmRelay 默认值正确')
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log('\nROUTE CHOICE OK')
