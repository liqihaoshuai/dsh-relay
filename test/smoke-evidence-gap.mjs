// 证据管道与人工指示的端到端验证（这三条都是「显示了但没真正生效」的典型）。
//
//   1. 审核方说「材料没给够」→ 插件补材料重审，不消耗 worker 轮次。
//   2. 关掉指纹比对（verify_workspace:false）→ 不再等于「零证据」，任务点名文件的正文照样到审核方手里。
//   3. 人在升级节点说「换成 x/y」→ 下一轮真的换路由，指示也真的进到 worker 提示词里。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')

const created = []
/**
 * 造一个带 backend/api.py 的项目目录。
 * @returns {Promise<string>} 项目目录。
 */
async function freshProject() {
  const dir = await mkdtemp(join(tmpdir(), 'relay-evidence-'))
  await mkdir(join(dir, 'backend'), { recursive: true })
  await writeFile(join(dir, 'backend', 'api.py'), 'def handler():\n    return 1\n', 'utf8')
  await writeFile(join(dir, 'backend', 'hidden.py'), 'def deep_impl():\n    return 2\n', 'utf8')
  created.push(dir)
  return dir
}

/**
 * 把 reviewer options 里的 JSON 载荷解析出来。
 * @param {object} options reviewer 调用参数。
 * @returns {object} 载荷。
 */
function parsePayload(options) {
  const parts = []
  for (const message of options?.messages ?? []) {
    for (const block of message?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  const text = parts.join('\n')
  return JSON.parse(text.slice(text.indexOf('{')))
}

/**
 * 夹具：mock worker / reviewer / 人机问答，全部可观测。
 * @param {object} options 选项。
 * @returns {{relay: object, state: object}} 工具定义与观测状态。
 */
function fixture(options = {}) {
  const state = {
    registered: [],
    workerCalls: 0,
    workerPrompts: [],
    agentOptions: [],
    reviewerPayloads: [],
    verdicts: options.verdicts ?? [],
    answers: options.answers ?? (async () => []),
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    tools: { register(def) { state.registered.push(def); return () => {} } },
    get: (name) => (name === 'userQuestions'
      ? { async ask(request) { return { answers: await state.answers(request) } } }
      : undefined),
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(c) {
        if ((options.rejectRoutes ?? []).includes(`${c.provider}/${c.model}`)) {
          throw new Error('没有这个模型')
        }
        return c
      },
      listProviders: async () => [{ id: 'yg' }, { id: 'other' }],
      listModels: async () => [{ id: 'gpt-6.1-sol' }, { id: 'strong-model' }],
      async *stream(opts) {
        if (options.reviewerError) throw new Error(options.reviewerError)
        state.reviewerPayloads.push({ options: opts })
        const index = state.reviewerPayloads.length - 1
        const verdict = state.verdicts[index] ?? { passed: true, score: 90, summary: 'ok', issues: [] }
        yield { type: 'text-delta', text: JSON.stringify(verdict) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation(spec) {
        state.workerCalls += 1
        const text = (spec.prompt ?? []).map((block) => block?.text ?? '').join('\n')
        state.workerPrompts.push(text)
        state.agentOptions.push(spec.agentOptions)
        return {
          childId: 'c',
          name: 'w',
          result: Promise.resolve({
            output: [{ type: 'text', text: `第 ${state.workerCalls} 轮报告` }],
            stopReason: 'completed',
          }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, {
    workspaceScan: { enabled: true },
    humanReview: { escalateAfter: options.escalateAfter ?? 0, confirmBeforeStart: false },
  })
  return { relay: state.registered.find((def) => def.name === 'relay'), state }
}

const exec = () => ({
  signal: new AbortController().signal,
  agent: {
    id: 's1',
    session: {
      header: { cwd: '' },
      requestHeader: () => ({ config: { provider: 'yg', model: 'gpt-6.1-sol' } }),
    },
  },
})

try {
  {
    const { relay, state } = fixture({ reviewerError: 'cannot get required service "llm" in inactive context' })
    const out = await relay.execute({ task: '完成并审核', max_rounds: 3, verify_workspace: false }, exec())
    assert.equal(out.passed, false)
    assert.equal(out.stopped_reason, 'plugin-reloaded')
    assert(out.summary.includes('插件重载导致审核未执行'))
    assert.equal(out.answer, '第 1 轮报告')
    assert.equal(out.history[0].worker_report, '第 1 轮报告')
    assert.equal(state.workerCalls, 1, '插件失效不得继续派活或自动重试审核')
    console.log('SCENARIO-LIFECYCLE OK（审核上下文失效时保留报告并明确停止）')
  }
  {
    const { relay } = fixture({ reviewerError: 'provider network failure' })
    await assert.rejects(relay.execute({ task: '普通错误不得伪报重载', max_rounds: 1 }, exec()), /provider network failure/)
  }
  // ── 场景 1：审核方要材料 → 插件补读 → 重审，不额外派活 ──────────────────
  {
    const projectDir = await freshProject()
    const { relay, state } = fixture({
      verdicts: [
        // 第一次：产物看着没问题，就是看不到 backend/hidden.py 的实现
        // （任务正文没点名它、本轮也没改它，所以首轮证据里本来就不该有）。
        {
          passed: false,
          score: 40,
          summary: '缺少判定所需的文件正文',
          evidence_gap: true,
          evidence_needed: ['backend/hidden.py'],
          issues: [{ severity: 'major', problem: '看不到 deep_impl 的实现', fix_hint: '提供 backend/hidden.py' }],
        },
        { passed: true, score: 95, summary: '看到实现，通过', issues: [] },
      ],
    })
    const out = await relay.execute({
      task: '核对 backend/api.py 的实现', acceptance: 'handler 返回 1', max_rounds: 1,
      workspace: projectDir,
    }, exec())
    assert.equal(state.workerCalls, 1, '补证据重审不得再派一次 worker（不消耗执行轮次）')
    assert.equal(state.reviewerPayloads.length, 2, '第一次驳回后应补材料重审一次')
    // 首轮确实没有 hidden.py —— 否则重审就没补到任何东西，测试也就证明不了补证据这条链路。
    const first = parsePayload(state.reviewerPayloads[0].options)
    assert.equal(
      (first.changed_file_contents.files ?? []).some((item) => item.path.endsWith('hidden.py')),
      false,
      '首轮证据里不该有 hidden.py（它既没被点名也没被改动）',
    )
    const second = parsePayload(state.reviewerPayloads[1].options)
    const requested = (second.changed_file_contents.files ?? []).find((item) => item.path.endsWith('hidden.py'))
    assert.ok(requested !== undefined, '补审载荷必须包含审核方点名要的文件')
    assert.equal(requested.status, 'ok')
    assert.equal(requested.reason, 'requested', '要标明这份文件是「审核方点名要的」')
    assert.ok(String(requested.content).includes('def deep_impl'), '补审必须给到真实正文')
    assert.equal(second.evidence_round, 1, '载荷要说明这是第几次补证')
    assert.equal(out.passed, true, '补到材料后应能通过')
    assert.equal(out.rounds, 1)
    assert.equal(out.history[0].evidence_round, 1)
    console.log('SCENARIO-GAP-1 OK（补证据重审不消耗执行轮次）')
  }

  // ── 场景 2：关掉指纹比对 → 任务点名文件的正文仍要到审核方手里 ────────────
  {
    const projectDir = await freshProject()
    const { relay, state } = fixture()
    const out = await relay.execute({
      task: '核对 backend/api.py 是否实现了 handler', acceptance: '能看到 handler 源码',
      max_rounds: 1, workspace: projectDir, verify_workspace: false,
    }, exec())
    const payload = parsePayload(state.reviewerPayloads[0].options)
    assert.ok(String(payload.workspace_evidence.note).includes('未启用工作区指纹比对'))
    assert.equal(payload.workspace_evidence.change_count, null, '关掉扫描时不得伪报「0 个变更」')
    const files = payload.changed_file_contents.files ?? []
    const target = files.find((item) => item.path.endsWith('api.py'))
    assert.ok(target !== undefined,
      `关掉指纹时任务点名文件仍必须作为证据，实际 ${JSON.stringify(files.map((item) => item.path))}`)
    assert.equal(target.status, 'ok')
    assert.equal(target.reason, 'referenced')
    assert.ok(String(target.content).includes('def handler'))
    assert.equal(out.passed, true)
    console.log('SCENARIO-GAP-2 OK（verify_workspace:false 不再等于零证据）')
  }

  // ── 场景 3：人在升级节点说「换成 other/strong-model」→ 真换路由并进到提示词 ──
  {
    const projectDir = await freshProject()
    const { relay, state } = fixture({
      escalateAfter: 1,
      verdicts: [
        { passed: false, score: 30, summary: '不对', issues: [{ severity: 'major', problem: '没实现', fix_hint: '重写' }] },
        { passed: true, score: 92, summary: 'ok', issues: [] },
      ],
      answers: async () => ([
        {
          id: 'relay-escalate',
          selected: [],
          custom: 'work换成 other/strong-model 进行修改，不要再自己编',
        },
      ]),
    })
    const out = await relay.execute({
      task: '改项目', acceptance: '有实现', max_rounds: 2, workspace: projectDir,
    }, exec())
    assert.equal(state.workerCalls, 2, '被驳回后应再派一轮')
    assert.equal(state.agentOptions[0].model, 'gpt-6.1-sol', '第一轮用原执行者')
    assert.equal(state.agentOptions[1].provider, 'other', '按人的指示应换成 other')
    assert.equal(state.agentOptions[1].model, 'strong-model')
    assert.equal(out.worker_route, 'other/strong-model', '最终生效的执行者要如实反映')
    assert.ok(Array.isArray(out.human.routeSwitches) && out.human.routeSwitches.length === 1, '要记录这次切换')
    assert.ok(String(out.human.routeSwitches[0]).includes('other/strong-model'))
    const secondPrompt = state.workerPrompts[1]
    assert.ok(secondPrompt.includes('人工指示'), '人工指示必须进到下一轮 worker 提示词')
    assert.ok(secondPrompt.includes('不要再自己编'), '指示原文要送到 worker 手里')
    console.log('SCENARIO-GAP-3 OK（人工指示真的切换了执行者并注入提示词）')
  }

  // ── 场景 4：换人指示指向不存在的路由 → 明确说明没换成，不静默假装 ─────────
  {
    const projectDir = await freshProject()
    const { relay, state } = fixture({
      escalateAfter: 1,
      rejectRoutes: ['nope/not-a-model'],
      verdicts: [
        { passed: false, score: 30, summary: '不对', issues: [{ severity: 'major', problem: '没实现', fix_hint: '重写' }] },
        { passed: true, score: 92, summary: 'ok', issues: [] },
      ],
      answers: async () => ([
        { id: 'relay-escalate', selected: [], custom: '换成 nope/not-a-model' },
      ]),
    })
    const out = await relay.execute({
      task: '改项目', acceptance: '有实现', max_rounds: 2, workspace: projectDir,
    }, exec())
    assert.equal(state.workerCalls, 2, '路由不可用也要继续重做，不能把任务停掉')
    assert.equal(state.agentOptions[1].provider, 'yg', '路由不可用时必须留在原执行者')
    assert.equal(state.agentOptions[1].model, 'gpt-6.1-sol')
    assert.equal(out.worker_route, 'yg/gpt-6.1-sol')
    assert.equal(out.human.routeSwitches, undefined, '没成功换人就不能记成换过')
    const notes = out.human.notes.join('\n')
    assert.ok(notes.includes('不可用'), `要让用户知道没换成，实际 ${JSON.stringify(out.human.notes)}`)
    assert.ok(notes.includes('nope/not-a-model'), '要指出他想换到哪')
    console.log('SCENARIO-GAP-4 OK（换人失败时如实说明并留在原执行者）')
  }

  console.log('EVIDENCE GAP OK')
} finally {
  for (const dir of created) await rm(dir, { recursive: true, force: true })
}
