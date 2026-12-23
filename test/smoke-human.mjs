// 人工节点：派发前的确认清单 + 连续驳回后请人拍板。
// 四个场景都走真实的 execute 路径，问与答全靠桩服务。
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')

const dir = await mkdtemp(join(tmpdir(), 'relay-smoke-human-'))
await writeFile(join(dir, 'keep.txt'), 'unchanged')

const pick = (label) => [label]
const answer = (id, label) => ({ [id]: { id, selected: pick(label) } })
/** 把 {[id]: item} 摊成服务真正回传的数组。 */
const answersOf = (map) => Object.values(map)

const exec = () => ({
  signal: new AbortController().signal,
  agent: {
    id: 's1',
    session: {
      header: { cwd: dir },
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    },
  },
})

/**
 * 造一套可观测的假 ctx。
 * @param {{answers: Array<Function>, onWorker?: Function, workerText?: string}} options
 *   answers：每次问人的作答（接收 request）；onWorker：每轮 worker 被调用时执行（用于真的落盘）。
 */
function fixture(options) {
  const state = {
    registered: [],
    questions: [],
    queue: [...(options.answers ?? [])],
    workerCalls: 0,
    reviewerCalls: 0,
    reviewerPayloads: [],
  }
  const userQuestions = {
    async ask(request) {
      if (request.questions[0].id === 'relay-use') return { answers: answersOf(answer('relay-use', '使用 relay')) }
      state.questions.push(request)
      const next = state.queue.shift()
      if (next === undefined) throw new Error('夹具里没有更多答案了')
      return { answers: answersOf(next(request)) }
    },
  }
  const ctx = {
    logger: () => ({ warn() {}, info() {}, debug() {} }),
    effect(fn) { fn(); return () => {} },
    tools: { register(def) { state.registered.push(def); return () => {} } },
    // 真实 Cordis 通过 ctx.get(name) 取服务；插件现在只走这条路。
    get(name) { return name === 'userQuestions' ? userQuestions : undefined },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 2800, getContextOrder: () => 120 },
    llm: {
      async resolveCallConfig(c) { return c },
      listProviders: () => [],
      listModels: () => [],
      async *stream(options) {
        state.reviewerCalls += 1
        state.reviewerPayloads.push(JSON.parse(options.messages[0].content[0].text))
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            passed: false,
            summary: '还不行',
            issues: [{ severity: 'major', problem: '缺东西', fix_hint: '补上' }],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation() {
        state.workerCalls += 1
        if (options.onWorker !== undefined) await options.onWorker(state.workerCalls)
        return {
          childId: 'c',
          name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: '我做完了' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, { humanReview: { escalateAfter: 3 } })
  state.ctx = ctx
  state.relay = state.registered.find((d) => d.name === 'relay')
  return state
}

// ── 场景 A：在确认清单上选「先别动手」 ────────────────────────────────
{
  const st = fixture({ answers: [() => answer('relay-dispatch', '先别动手')] })
  const out = await st.relay.execute({ task: '改点东西' }, exec())
  console.log('A', JSON.stringify({ stopped: out.stopped_reason, rounds: out.rounds, worker: st.workerCalls }))
  if (out.stopped_reason !== 'declined') throw new Error(`A: 期望 declined，实际 ${out.stopped_reason}`)
  if (st.workerCalls !== 0) throw new Error('A: 不该派发子代理')
  if (out.passed !== false) throw new Error('A: 不该算通过')
  const dispatch = st.questions[0].questions.find((q) => q.id === 'relay-dispatch')
  if (dispatch === undefined) throw new Error('A: 缺确认清单问题')
  if (!dispatch.question.includes('worker=') || !dispatch.question.includes('reviewer=')) throw new Error('A: 清单里看不到路由')
  if (!dispatch.detail.includes('【指纹范围】')) throw new Error('A: 清单里看不到指纹范围')
  if (!dispatch.detail.includes('（未填写')) throw new Error('A: 没写验收标准时应该明确警示')
  console.log('SCENARIO-A OK')
}

// ── 场景 B：开始执行，并在确认清单里改写验收标准 ──────────────────────
{
  const st = fixture({
    answers: [() => ({
      ...answer('relay-dispatch', '开始执行'),
      ...answer('relay-human', '不用问，一路跑'),
      'relay-acceptance': { id: 'relay-acceptance', selected: pick('我来改'), custom: '必须给出两句话的技术说明' },
    })],
  })
  const out = await st.relay.execute({ task: '写说明', acceptance: '旧的验收标准', max_rounds: 1 }, exec())
  console.log('B', JSON.stringify({ rounds: out.rounds, acceptance: out.human.acceptanceFinal, mode: out.human.mode, reviewer: st.reviewerCalls }))
  if (out.human.acceptanceFinal !== '必须给出两句话的技术说明') throw new Error('B: 验收标准没有被改写')
  if (st.reviewerPayloads[0]?.acceptance_criteria !== '必须给出两句话的技术说明') throw new Error('B: reviewer 没收到改写后的验收标准')
  if (out.human.mode !== 'off') throw new Error(`B: 期望 off，实际 ${out.human.mode}`)
  if (out.human.confirmed !== true) throw new Error('B: confirmed 应为 true')
  if (st.reviewerCalls === 0) throw new Error('B: 应该真的跑完一轮审核')
  if (st.questions.length !== 1) throw new Error('B: 关掉人机节点后不该再问人')
  console.log('SCENARIO-B OK')
}

// ── 场景 C：连续驳回 3 轮后升级，人选择「照此接收」 ────────────────────
{
  const stamp = Date.now()
  const st = fixture({
    answers: [
      () => ({
        ...answer('relay-dispatch', '开始执行'),
        ...answer('relay-human', '只在连续驳回时问'),
      }),
      () => answer('relay-escalate', '我都改好了，照此接收'),
    ],
    // 每轮都真的落一个文件，避免被「防空转」提前掐掉。
    onWorker: (n) => writeFile(join(dir, `gen-${stamp}-${n}.txt`), `attempt ${n}`),
  })
  const out = await st.relay.execute({ task: '写个功能', acceptance: '有测试', max_rounds: 5 }, exec())
  console.log('C', JSON.stringify({ stopped: out.stopped_reason, passed: out.passed, rounds: out.rounds, decisions: out.human.decisions, asks: st.questions.length }))
  if (out.stopped_reason !== 'human-accepted') throw new Error(`C: 期望 human-accepted，实际 ${out.stopped_reason}`)
  if (out.passed !== true) throw new Error('C: 人拍板接收后应算通过')
  if (out.human.decisions !== 1) throw new Error(`C: 期望拍板 1 次，实际 ${out.human.decisions}`)
  if (st.questions.length !== 2) throw new Error(`C: 期望问人 2 次，实际 ${st.questions.length}`)
  const escalation = st.questions[1].questions[0]
  if (!escalation.question.includes('已连续驳回 3 轮')) throw new Error(`C: 升级文案不对：${escalation.question}`)
  if (!escalation.options.some((o) => o.label.startsWith('继续'))) throw new Error('C: 缺「继续」选项')
  if (!escalation.options.some((o) => o.label.startsWith('我都改好了'))) throw new Error('C: 缺「照此接收」选项')
  console.log('SCENARIO-C OK')
}

// ── 场景 D：问不到人时静默降级，任务照常跑 ─────────────────────────────
{
  const st = fixture({ answers: [() => { throw new Error('channel closed') }] })
  const out = await st.relay.execute({ task: '跑一下', acceptance: '有产出', max_rounds: 1 }, exec())
  console.log('D', JSON.stringify({ stopped: out.stopped_reason, worker: st.workerCalls, available: out.human.available }))
  if (st.workerCalls !== 0) throw new Error('D: 未取得派发确认时不应启动子模型')
  if (out.stopped_reason !== 'relay-not-used') throw new Error(`D: 期望 relay-not-used，实际 ${out.stopped_reason}`)
  if (out.human.available !== true) throw new Error('D: 服务在，只是这次调用失败')
  console.log('SCENARIO-D OK')
}

// ── 场景 E：Cordis 代理 ctx 上直接读 userQuestions 属性会抛 ─────────────
// 回归：曾因 ctx.userQuestions 直接访问报
// `cannot get property "userQuestions" without inject`，让 relay 调用全挂。
// 插件改为只走 ctx.get() 并把异常兜成「问不到人」，这里模拟同样的代理行为。
{
  const st = fixture({ answers: [() => answer('relay-dispatch', '开始执行')] })
  const proxyCtx = new Proxy(st.ctx, {
    get(target, prop, receiver) {
      // 任何未在 inject 里声明的服务，属性访问都会抛（Cordis 的代理行为）。
      if (prop === 'userQuestions') throw new Error('cannot get property "userQuestions" without inject')
      if (prop === 'workingDirectory') throw new Error('cannot get property "workingDirectory" without inject')
      if (prop === 'get') return (key) => target.get(key)
      return Reflect.get(target, prop, receiver)
    },
  })
  const defs = []
  proxyCtx.tools = { register(def) { defs.push(def); return () => {} } }
  proxyCtx.effect = (fn) => { fn(); return () => {} }
  mod.apply(proxyCtx, {})
  const relayDef = defs.find((d) => d.name === 'relay')
  let threw = ''
  let out
  try {
    out = await relayDef.execute({ task: '代理属性访问回归', max_rounds: 1 }, exec())
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error)
  }
  console.log('E', JSON.stringify({ threw, rounds: out?.rounds, stopped: out?.stopped_reason }))
  if (threw.includes('without inject')) throw new Error(`E: 又冒出了 inject 错误：${threw}`)
  if (threw !== '') throw new Error(`E: 不该抛异常，实际：${threw}`)
  if (out.rounds !== 1) throw new Error(`E: 兜底后应照常跑完 1 轮，实际 ${out.rounds}`)
  console.log('SCENARIO-E OK')
}

await rm(dir, { recursive: true, force: true })
