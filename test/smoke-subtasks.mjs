// 并行分片：subtasks 校验、并发 worker、分片审核、范围外改动拦截和最终集成审核。
import assert from 'node:assert/strict'
import { access, lstat, mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { apply } from '../index.js'
import { validateSubtasks, filterDeltaByScopes, scopeWithin } from '../lib/subtasks.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function verificationBlock() {
  return '\n\n<!-- relay-verification -->\n'
    + JSON.stringify({ commands: [{ command: 'npm test', exit_code: 0, output: 'tests passed' }], notes: '分片验证通过' })
    + '\n<!-- /relay-verification -->'
}

function fixture(options = {}) {
  const state = {
    registered: [],
    active: 0,
    maxActive: 0,
    workerCalls: [],
    workerLabels: [],
    reviewerPayloads: [],
    reviewerCalls: 0,
    workerDirs: [],
    askRequests: [],
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    get: (name) => (name === 'userQuestions' && options.userQuestions !== undefined ? options.userQuestions : undefined),
    tools: { register(def) { state.registered.push(def); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(config) { return config },
      listProviders: async () => [],
      listModels: async () => [],
      async *stream(streamOptions) {
        const payload = JSON.parse(streamOptions.messages[0].content[0].text)
        state.reviewerPayloads.push(payload)
        state.reviewerCalls += 1
        const failed = typeof options.failAcceptance === 'string'
          ? payload.acceptance_criteria === options.failAcceptance
          : (typeof options.failWhen === 'function' && options.failWhen(payload, state.reviewerCalls))
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            passed: !failed,
            score: failed ? 35 : 95,
            summary: failed ? '分片审核驳回' : '审核通过',
            issues: failed ? [{ severity: 'major', problem: '还差一点', fix_hint: '补齐' }] : [],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation(spec) {
        state.active += 1
        state.maxActive = Math.max(state.maxActive, state.active)
        const prompt = spec.prompt[0].text
        state.workerCalls.push(prompt)
        state.workerLabels.push(spec.label)
        state.workerDirs.push(spec.cwd)
        try {
          await sleep(options.delayMs ?? 25)
          if (options.onWorker) await options.onWorker(spec, prompt, state)
          const report = `已完成分片。${verificationBlock()}`
          return {
            childId: 'c', name: 'w',
            result: Promise.resolve({ output: [{ type: 'text', text: report }], stopReason: 'completed' }),
            dispose: async () => {},
          }
        } finally {
          state.active -= 1
        }
      },
    },
  }
  apply(ctx, options.rawConfig ?? options.config ?? {
    parallel: { enabled: true, maxWorkers: 2 },
    workspaceScan: { enabled: true },
    humanReview: { confirmRelay: false, confirmBeforeStart: false, confirmRoute: false, escalateAfter: 0 },
  })
  state.relay = state.registered.find((def) => def.name === 'relay')
  return state
}

function makeExec(dir) {
  return {
    signal: new AbortController().signal,
    agent: { id: 's1', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } },
  }
}

const subtasks = [
  { id: 'a', task: '修改 A 模块', acceptance: 'A 验收通过', scope: ['src/a'] },
  { id: 'b', task: '修改 B 模块', acceptance: 'B 验收通过', scope: ['src/b'] },
]

// ── 1. subtasks 参数校验 ─────────────────────────────────────
{
  assert.equal(validateSubtasks(undefined).length, 0)
  assert.equal(validateSubtasks([]).length, 0)
  assert.deepEqual(validateSubtasks(subtasks).map((item) => item.id), ['a', 'b'])
  const throwMessage = (input, pattern) => {
    assert.throws(() => validateSubtasks(input), (error) => pattern.test(String(error.message)))
  }
  throwMessage([{ task: 'x', scope: ['src/a'] }], /acceptance 不能为空/)
  throwMessage([{ task: 'x', acceptance: 'ok' }], /scope 不能为空/)
  throwMessage([{ task: 'x', acceptance: 'ok', scope: ['src/a'] }, { task: 'y', acceptance: 'ok', scope: ['src/a/file.c'] }], /范围重叠/)
  throwMessage([{ task: 'x', acceptance: 'ok', scope: ['../outside'] }], /无效/)
  throwMessage([{ task: 'x', acceptance: 'ok', scope: ['C:/outside'] }], /无效/)
  throwMessage([{ task: 'x', acceptance: 'ok', scope: ['src/**/*'] }], /无效/)
  throwMessage([{ id: 'same', task: 'x', acceptance: 'ok', scope: ['src/a'] }, { id: 'same', task: 'y', acceptance: 'ok', scope: ['src/b'] }], /重复/)
  throwMessage([{ id: 'integration', task: 'x', acceptance: 'ok', scope: ['src/a'] }], /保留值/)
  assert.equal(scopeWithin('src/a', 'src'), true)
  assert.equal(scopeWithin('src/a', 'src/ab'), false)
  if (process.platform === 'win32') {
    throwMessage([{ task: 'x', acceptance: 'ok', scope: ['Src/A'] }, { task: 'y', acceptance: 'ok', scope: ['src/a'] }], /范围重叠/)
  }
  const delta = { added: ['src/a/new.js', 'src/b/new.js', 'other.txt'], removed: ['src/a/old.js'], changed: ['src/a/x.js', 'src/ab/x.js', 'src/b/y.js'], total: 7 }
  assert.deepEqual(filterDeltaByScopes(delta, ['src/a', 'src/b']), { added: ['src/a/new.js', 'src/b/new.js'], removed: ['src/a/old.js'], changed: ['src/a/x.js', 'src/b/y.js'], total: 5 })
  console.log('1 OK subtasks 校验与范围过滤')
}

// ── 2. 并行开启：两个分片真正并发、分片审核、最终集成审核 ──
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-'))
  try {
    const st = fixture({
      delayMs: 40,
      onWorker: async (spec, prompt) => {
        const target = prompt.includes('修改 A 模块') ? 'src/a/a.txt' : 'src/b/b.txt'
        await mkdir(dirname(join(spec.cwd, target)), { recursive: true })
        await writeFile(join(spec.cwd, target), `changed ${target}`)
      },
    })
    const out = await st.relay.execute({
      task: '并行修改两个模块',
      acceptance: '总体验收通过',
      subtasks,
      workspace: dir,
      verify_workspace: true,
    }, makeExec(dir))
    assert.equal(out.passed, true, JSON.stringify(out.summary))
    assert.equal(out.stopped_reason, 'approved')
    assert.equal(out.parallel.enabled, true)
    assert.equal(out.parallel.concurrency, 2)
    assert.equal(st.maxActive, 2, '两个分片应同时运行 worker')
    assert.equal(st.workerCalls.length, 2)
    assert.equal(st.workerLabels.includes('deepseek-flash · relay 分片a 第1轮'), true)
    assert.equal(st.workerLabels.includes('deepseek-flash · relay 分片b 第1轮'), true)
    assert.equal(out.subtasks.length, 2)
    assert.equal(out.subtasks.every((item) => item.passed === true && item.rounds === 1), true)
    assert.equal(out.integration.passed, true)
    assert.equal(out.history.filter((row) => row.subtask_id === 'integration').length, 1)
    const projectedMeta = st.relay.output.presentationMeta({}, out)
    assert.equal(projectedMeta.subtaskTasks.a, '修改 A 模块')
    assert.equal(projectedMeta.subtaskTasks.b, '修改 B 模块')
    assert.equal(st.reviewerCalls, 3, '两个分片审核 + 一次集成审核')
    assert.equal(await readFile(join(dir, 'src/a/a.txt'), 'utf8'), 'changed src/a/a.txt', '分片 A 的改动应合并回原工作区')
    assert.equal(await readFile(join(dir, 'src/b/b.txt'), 'utf8'), 'changed src/b/b.txt', '分片 B 的改动应合并回原工作区')
    assert.equal(st.workerDirs.every((workerDir) => workerDir !== dir), true, '并行 worker 应使用独立临时工作副本')
    for (const workerDir of st.workerDirs) {
      await assert.rejects(access(workerDir), '分片结束后应清理隔离工作副本')
    }
    const acceptances = st.reviewerPayloads.map((payload) => payload.acceptance_criteria)
    assert.equal(acceptances.includes('A 验收通过'), true)
    assert.equal(acceptances.includes('B 验收通过'), true)
    assert.equal(acceptances.includes('总体验收通过'), true)
    const integrationPayload = st.reviewerPayloads.find((payload) => payload.acceptance_criteria === '总体验收通过')
    const integrationChanged = [
      ...integrationPayload.workspace_evidence.changed_files,
      ...integrationPayload.workspace_evidence.added_files,
    ]
    assert.ok(integrationChanged.includes('src/a/a.txt'))
    assert.ok(integrationChanged.includes('src/b/b.txt'))
    assert.equal(integrationPayload.verification_evidence.status, 'missing', '集成审核不得冒充已重新执行命令')
    assert.deepEqual(integrationPayload.verification_evidence.commands, [])
    assert.ok(integrationPayload.worker_report.includes('没有重新执行任何命令或测试'))
    console.log('2 OK 并行 worker + 分片审核 + 最终集成审核')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 3. 并行开关关闭：显式分片仍按顺序执行，不并发 ──────────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-serial-'))
  try {
    const st = fixture({
      delayMs: 20,
      config: { parallel: { enabled: false, maxWorkers: 2 }, workspaceScan: { enabled: true }, humanReview: { confirmRelay: false, confirmBeforeStart: false, confirmRoute: false, escalateAfter: 0 } },
      onWorker: async (spec, prompt) => {
        const target = prompt.includes('修改 A 模块') ? 'src/a/a.txt' : 'src/b/b.txt'
        await mkdir(dirname(join(spec.cwd, target)), { recursive: true })
        await writeFile(join(spec.cwd, target), 'serial')
      },
    })
    const out = await st.relay.execute({ task: '顺序分片', acceptance: '总体通过', subtasks, workspace: dir }, makeExec(dir))
    assert.equal(out.passed, true)
    assert.equal(st.maxActive, 1, '并行关闭时不得同时启动两个 worker')
    assert.equal(out.parallel.enabled, false)
    assert.equal(out.parallel.concurrency, 1)
    assert.equal(st.workerDirs.length, 2)
    assert.equal(st.workerDirs.every((workerDir) => workerDir !== dir), true, '关闭并行后串行分片仍应使用隔离副本')
    assert.equal(st.workerLabels.includes('deepseek-flash · relay 分片a 第1轮'), true)
    assert.equal(st.workerLabels.includes('deepseek-flash · relay 分片b 第1轮'), true)
    assert.equal(await readFile(join(dir, 'src/a/a.txt'), 'utf8'), 'serial')
    assert.equal(await readFile(join(dir, 'src/b/b.txt'), 'utf8'), 'serial')
    console.log('3 OK 并行关闭 → 分片串行执行')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 4. 范围外改动只留在隔离副本，不污染原工作区 ─────────────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-leak-'))
  try {
    const st = fixture({
      delayMs: 10,
      onWorker: async (spec, prompt) => {
        const target = prompt.includes('修改 A 模块') ? 'src/a/a.txt' : 'src/b/b.txt'
        await mkdir(dirname(join(spec.cwd, target)), { recursive: true })
        await writeFile(join(spec.cwd, target), 'ok')
        if (prompt.includes('修改 A 模块')) {
          await mkdir(join(spec.cwd, 'shared'), { recursive: true })
          await writeFile(join(spec.cwd, 'shared/leak.txt'), 'unowned')
        }
      },
    })
    const out = await st.relay.execute({ task: '范围测试', acceptance: '总体通过', subtasks, workspace: dir }, makeExec(dir))
    assert.equal(out.passed, false)
    assert.equal(out.stopped_reason, 'scope-violation')
    assert.equal(out.subtasks.find((item) => item.id === 'a').stopped_reason, 'scope-violation')
    assert.ok(out.subtasks.find((item) => item.id === 'a').summary.includes('shared/leak.txt'))
    assert.equal(out.integration, undefined, '范围违规不应进入集成审核')
    await assert.rejects(access(join(dir, 'shared/leak.txt')), '范围外改动不得合并到原工作区')
    await assert.rejects(access(join(dir, 'src/a/a.txt')), '违规分片的 scope 内改动也不得部分合并')
    assert.equal(await readFile(join(dir, 'src/b/b.txt'), 'utf8'), 'ok', '其他合规分片仍可正常合并')
    console.log('4 OK 范围外改动被隔离并拦截，不污染原工作区')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 5. 分片审核驳回 → 总体失败、不进入集成审核 ──────────────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-fail-'))
  try {
    const st = fixture({
      delayMs: 10,
      config: { parallel: { enabled: true, maxWorkers: 2 }, workspaceScan: { enabled: true }, humanReview: { confirmRelay: false, confirmBeforeStart: false, confirmRoute: false, escalateAfter: 0 } },
      onWorker: async (spec, prompt) => {
        const target = prompt.includes('修改 A 模块') ? 'src/a/a.txt' : 'src/b/b.txt'
        await mkdir(dirname(join(spec.cwd, target)), { recursive: true })
        await writeFile(join(spec.cwd, target), 'ok')
      },
      failWhen: (payload) => payload.acceptance_criteria === 'B 验收通过',
    })
    const out = await st.relay.execute({ task: '失败分片', acceptance: '总体通过', subtasks, workspace: dir, max_rounds: 1 }, makeExec(dir))
    assert.equal(out.passed, false)
    assert.equal(out.stopped_reason, 'subtask-failed')
    assert.equal(out.subtasks.find((item) => item.id === 'b').passed, false)
    assert.equal(out.integration, undefined, '分片失败时不应伪称完成集成审核')
    console.log('5 OK 分片失败 → subtask-failed，不执行集成审核')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 6. 重叠范围在派发前拒绝，不启动任何 worker ─────────────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-invalid-'))
  try {
    const st = fixture()
    await assert.rejects(
      st.relay.execute({ task: '非法分片', acceptance: '总体通过', subtasks: [
        { id: 'a', task: 'A', acceptance: 'A 通过', scope: ['src'] },
        { id: 'b', task: 'B', acceptance: 'B 通过', scope: ['src/b'] },
      ], workspace: dir }, makeExec(dir)),
      /范围重叠/,
    )
    assert.equal(st.workerCalls.length, 0)
    console.log('6 OK 重叠范围在派发前被拒绝')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 7. 单个分片不重复集成审核 ───────────────────────────────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-single-'))
  try {
    await mkdir(join(dir, 'src/a'), { recursive: true })
    await writeFile(join(dir, 'src/a/keep.txt'), 'existing')
    const st = fixture({
      onWorker: async (spec) => {
        assert.equal(await readFile(join(spec.cwd, 'src/a/keep.txt'), 'utf8'), 'existing', '隔离副本应保留原有文件')
        await mkdir(join(spec.cwd, 'src/a'), { recursive: true })
        await writeFile(join(spec.cwd, 'src/a/only.txt'), 'only')
      },
    })
    const out = await st.relay.execute({ task: '单分片', acceptance: '总体验收通过', subtasks: [subtasks[0]], workspace: dir }, makeExec(dir))
    assert.equal(out.passed, true)
    assert.equal(out.stopped_reason, 'approved')
    assert.equal(out.integration, undefined)
    assert.equal(st.reviewerCalls, 1, '单分片只应有一次分片审核')
    assert.equal(out.history.length, 1)
    assert.equal(out.human.roadmap.some((step) => step.includes('不重复集成审核')), true)
    assert.equal(out.human.roadmap.some((step) => step.includes('再做最终集成审核')), false)
    assert.equal(await readFile(join(dir, 'src/a/only.txt'), 'utf8'), 'only')
    assert.equal(await readFile(join(dir, 'src/a/keep.txt'), 'utf8'), 'existing')
    console.log('7 OK 单分片不重复集成审核')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 8. 全局 scope 约束分片范围并忽略范围外改动 ──────────────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-global-'))
  try {
    await mkdir(join(dir, 'docs'), { recursive: true })
    await writeFile(join(dir, 'docs/original.txt'), 'original')
    const st = fixture({
      onWorker: async (spec) => {
        await mkdir(join(spec.cwd, 'src/a'), { recursive: true })
        await writeFile(join(spec.cwd, 'src/a/a.txt'), 'ok')
        // 模拟其他会话在并行执行期间修改了全局 scope 之外的 docs。
        await writeFile(join(dir, 'docs/external.txt'), 'other session')
      },
    })
    const out = await st.relay.execute({ task: '全局范围', acceptance: '总体通过', subtasks: [subtasks[0]], scope: ['src'], workspace: dir }, makeExec(dir))
    assert.equal(out.passed, true)
    assert.equal(st.workerCalls.length, 1)
    const rejected = fixture()
    await assert.rejects(
      rejected.relay.execute({ task: '越界', acceptance: '总体通过', subtasks: [subtasks[0]], scope: ['docs'], workspace: dir }, makeExec(dir)),
      /不在本次全局 scope/,
    )
    assert.equal(rejected.workerCalls.length, 0)
    console.log('8 OK 全局 scope 校验生效，范围外改动不影响分片')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 9. 派发确认清单展示分片 id、任务和 scope ────────────────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-confirm-'))
  try {
    const st = fixture({
      userQuestions: {
        async ask(request) {
          st.askRequests.push(request)
          return {
            answers: [
              { id: 'relay-dispatch', selected: ['开始执行'] },
              { id: 'relay-human', selected: ['不用问，一路跑到通过或轮次用尽'] },
              { id: 'relay-acceptance', selected: ['就这么办'] },
            ],
          }
        },
      },
      config: {
        parallel: { enabled: true, maxWorkers: 2 },
        workspaceScan: { enabled: true },
        humanReview: { confirmRelay: false, confirmBeforeStart: true, confirmRoute: false, escalateAfter: 0 },
      },
      onWorker: async (spec, prompt) => {
        const target = prompt.includes('修改 A 模块') ? 'src/a/a.txt' : 'src/b/b.txt'
        await mkdir(dirname(join(spec.cwd, target)), { recursive: true })
        await writeFile(join(spec.cwd, target), 'ok')
      },
    })
    const out = await st.relay.execute({ task: '确认分片', acceptance: '总体通过', subtasks, workspace: dir }, makeExec(dir))
    assert.equal(out.passed, true)
    const dispatch = st.askRequests[0].questions.find((question) => question.id === 'relay-dispatch')
    assert.ok(dispatch.detail.includes('【并行分片】共 2 个'))
    assert.ok(dispatch.detail.includes('a：修改 A 模块；范围：src/a'))
    assert.ok(dispatch.detail.includes('b：修改 B 模块；范围：src/b'))
    console.log('9 OK 确认清单展示分片方案')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 10. 单个分片失败保留具体停止原因，也不进入集成审核 ─────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-single-fail-'))
  try {
    const st = fixture({
      failWhen: (payload) => payload.acceptance_criteria === 'A 验收通过',
      onWorker: async (spec) => {
        await mkdir(join(spec.cwd, 'src/a'), { recursive: true })
        await writeFile(join(spec.cwd, 'src/a/fail.txt'), 'fail')
      },
    })
    const out = await st.relay.execute({ task: '单分片失败', acceptance: '总体通过', subtasks: [subtasks[0]], workspace: dir, max_rounds: 1 }, makeExec(dir))
    assert.equal(out.passed, false)
    assert.equal(out.stopped_reason, 'max-rounds')
    assert.equal(out.integration, undefined)
    assert.equal(st.reviewerCalls, 1)
    console.log('10 OK 单分片失败保留 max-rounds，不做重复集成审核')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 11. 开关切换：开→关影响下一次分片；并行配置不影响普通 relay ──
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-toggle-'))
  let parallelEnabled = true
  const rawConfig = {
    parallel: {
      enabled: { get: () => parallelEnabled },
      maxWorkers: { get: () => 2 },
    },
    workspaceScan: { enabled: true },
    humanReview: { confirmRelay: false, confirmBeforeStart: false, confirmRoute: false, escalateAfter: 0 },
  }
  try {
    const st = fixture({
      rawConfig,
      delayMs: 25,
      onWorker: async (spec, prompt) => {
        const target = prompt.includes('修改 A 模块') ? 'src/a/a.txt' : 'src/b/b.txt'
        await mkdir(dirname(join(spec.cwd, target)), { recursive: true })
        await writeFile(join(spec.cwd, target), `run ${parallelEnabled ? 'parallel' : 'serial'}`)
      },
    })

    const first = await st.relay.execute({ task: '开关打开时分片', acceptance: '总体通过', subtasks, workspace: dir }, makeExec(dir))
    assert.equal(first.passed, true)
    assert.equal(first.parallel.enabled, true)
    assert.equal(first.parallel.concurrency, 2)
    assert.equal(st.maxActive, 2, '打开并行后下一次分片应并发')
    assert.equal(st.workerDirs.every((workerDir) => workerDir !== dir), true)

    parallelEnabled = false
    st.workerDirs.length = 0
    st.workerCalls.length = 0
    st.maxActive = 0
    const second = await st.relay.execute({ task: '开关关闭时分片', acceptance: '总体通过', subtasks, workspace: dir }, makeExec(dir))
    assert.equal(second.passed, true)
    assert.equal(second.parallel.enabled, false)
    assert.equal(second.parallel.concurrency, 1)
    assert.equal(st.maxActive, 1, '关闭并行后下一次分片应串行')
    assert.equal(st.workerDirs.length, 2)
    assert.equal(st.workerDirs.every((workerDir) => workerDir !== dir), true, '关闭并行后分片仍应使用隔离副本')
    assert.equal(await readFile(join(dir, 'src/a/a.txt'), 'utf8'), 'run serial')
    assert.equal(await readFile(join(dir, 'src/b/b.txt'), 'utf8'), 'run serial')

    // 即使设置重新打开，未传 subtasks 的旧式单任务也必须走原有单 worker 分支。
    parallelEnabled = true
    st.workerDirs.length = 0
    st.workerCalls.length = 0
    st.workerLabels.length = 0
    const ordinary = await st.relay.execute({ task: '普通单任务', acceptance: '普通通过', workspace: dir }, makeExec(dir))
    assert.equal(ordinary.passed, true)
    assert.equal(ordinary.subtasks, undefined, '普通 relay 不应出现并行结果字段')
    assert.equal(ordinary.integration, undefined, '普通 relay 不应进入集成审核')
    assert.deepEqual(st.workerDirs, [dir], '并行开关不应改变普通 relay 的 worker 工作目录')
    assert.deepEqual(st.workerLabels, ['deepseek-flash · relay 第1轮'], '普通 relay 标签不应带分片 id')
    console.log('11 OK 开关切换生效，普通 relay 不受并行配置影响')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 12. 依赖目录完整复制而非链接，worker 写依赖不影响原工作区 ──
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-subtasks-deps-'))
  try {
    const dependencyDirs = ['node_modules', '.venv', 'venv']
    for (const name of dependencyDirs) {
      await mkdir(join(dir, name), { recursive: true })
      await writeFile(join(dir, name, 'marker.txt'), 'original')
    }
    const st = fixture({
      config: {
        parallel: { enabled: false, maxWorkers: 2 },
        workspaceScan: { enabled: true },
        humanReview: { confirmRelay: false, confirmBeforeStart: false, confirmRoute: false, escalateAfter: 0 },
      },
      onWorker: async (spec) => {
        assert.notEqual(spec.cwd, dir)
        for (const name of dependencyDirs) {
          const info = await lstat(join(spec.cwd, name))
          assert.equal(info.isDirectory(), true, `${name} 应复制为真实目录`)
          assert.equal(info.isSymbolicLink(), false, `${name} 不应是指向外部的链接`)
          await writeFile(join(spec.cwd, name, 'marker.txt'), 'changed in copy')
        }
        await mkdir(join(spec.cwd, 'src/a'), { recursive: true })
        await writeFile(join(spec.cwd, 'src/a/deps.txt'), 'ok')
      },
    })
    const out = await st.relay.execute({ task: '依赖隔离', acceptance: '总体通过', subtasks: [subtasks[0]], workspace: dir }, makeExec(dir))
    assert.equal(out.passed, true)
    assert.equal(out.parallel.enabled, false)
    assert.equal(await readFile(join(dir, 'src/a/deps.txt'), 'utf8'), 'ok')
    for (const name of dependencyDirs) {
      assert.equal(await readFile(join(dir, name, 'marker.txt'), 'utf8'), 'original', `${name} 原目录不应被 worker 修改`)
    }
    console.log('12 OK 依赖目录完整复制，worker 修改依赖不影响原工作区')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

console.log('\nSUBTASKS PARALLEL OK')
