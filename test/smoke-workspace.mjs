// workspace 参数与绝对路径 scope：项目不在会话目录时，指纹与证据都必须指向真实项目。
//
// 本文件除覆盖「指纹能看到改动」之外，还把两件容易被无声放过的事钉死：
//   1. 传给 worker 的 cwd —— mock 严格断言 spec.cwd，并**按 spec.cwd 下的相对路径**
//      落盘。旧实现不传 cwd，场景 2/3/8 直接失败（worker 会落到会话目录）。
//   2. 审核方真正拿到什么 —— 捕获 reviewer options.messages 里的 JSON，
//      逐项核对 changed_file_contents 的 status/content 与磁盘一致。
//      旧实现把绝对 delta key 又拼了一次 root，证据变成 unreadable，场景 3/7 失败。
//
// 审核方的「通过」也不是无人值守的固定回执：mock 先检查证据里是否真有本轮改动
// 文件的可读正文，缺证据就判不通过，避免它替插件掩盖证据缺失。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const mod = await import('../index.js')

// 造两个互不相关的目录：会话目录 sessionDir，项目目录 projectDir。
const sessionDir = await mkdtemp(join(tmpdir(), 'relay-ws-session-'))

/**
 * 每个场景用**独立**项目目录：共用同一目录时，前一场景写下的文件会进入
 * 后一场景的基线，导致「本轮改动」被算成 0（是夹具问题，不是插件行为）。
 * @returns {Promise<string>} 新项目目录。
 */
async function freshProject() {
  const dir = await mkdtemp(join(tmpdir(), 'relay-ws-project-'))
  await mkdir(join(dir, 'backend'), { recursive: true })
  await writeFile(join(dir, 'backend', 'server.py'), 'baseline\n')
  createdProjects.push(dir)
  return dir
}
const createdProjects = []

/**
 * 从一个已落盘的 delta key 里取出「相对项目根的路径」。
 *
 * scope 用绝对路径时，指纹 key 的前缀就是那个绝对项（`D:/proj/backend`），
 * 所以这里不能假设 key 一定是相对路径。
 * @param {string} projectDir 项目根目录。
 * @param {string} key 指纹 key。
 * @returns {string} 相对项目根的路径（正斜杠）。
 */
function relToProject(projectDir, key) {
  const base = projectDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const unified = key.replace(/\\/g, '/')
  return unified.startsWith(`${base}/`) ? unified.slice(base.length + 1) : unified
}

/**
 * 把 reviewer 收到的 options.messages 拍平成纯文本（正文就是一份 JSON）。
 * @param {object} options reviewer 调用的 options。
 * @returns {string} 拼好的文本。
 */
function payloadText(options) {
  const messages = options?.messages ?? []
  const parts = []
  for (const message of messages) {
    for (const block of message?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * 解析 reviewer options 里的载荷。
 * @param {object} options reviewer 调用的 options。
 * @returns {object} 载荷对象。
 */
function parsePayload(options) {
  const text = payloadText(options)
  return JSON.parse(text.slice(text.indexOf('{')))
}

/**
 * 造 fixture。
 *
 * worker mock 的关键约束：
 *   · 一定先断言 `spec.cwd` 是期望的那个目录（插件没传 cwd 就直接炸）；
 *   · 落盘路径**由收到的 spec.cwd 决定**（`join(spec.cwd, rel)`），测试不预先
 *     指定一个目录 —— cwd 传错就必然写到错的地方，指纹比对随之看不到改动，
 *     正是要复现的 bug。
 *
 * `absoluteWrite` 只用于「不传 workspace、但任务正文点名了外部绝对路径」这一个
 * 场景：此时 worker 的 cwd 仍是会话目录（断言不放宽），它按任务里的绝对路径把
 * 文件写进项目，于是指纹 key 变成绝对路径 —— 这是触发 collectFileEvidence
 * 重复拼 root 的那个组合。这是「任务内容里给了绝对路径」，不是测试替 worker 选目录。
 *
 * @param {{expectCwd: string, absoluteWrite?: string}} options 夹具参数。
 * @returns {{relay: object, state: object}} 工具定义与观测状态。
 */
function fixture(options = {}) {
  const { expectCwd } = options
  // 未显式给出时，落盘目录就是「收到的 cwd」，不额外配置。
  const absoluteWrite = options.absoluteWrite
  const state = {
    registered: [],
    workerCalls: 0,
    specCwds: [],
    written: [],
    reviewerPayloads: [],
  }
  /** 造一份「审核方自己核对证据」的判定。 */
  function verdictFor(opts, forcePassed) {
    const payload = parsePayload(opts)
    const readable = (payload?.changed_file_contents?.files ?? []).filter((item) => item?.status === 'ok')
    const hadChanges = (payload?.workspace_evidence?.changed_files ?? []).length > 0
    // 有改动却没有任何可读正文 = 插件没把证据交上来：判不通过，不让 mock 替它兜底。
    if (hadChanges && readable.length === 0) {
      return { passed: false, score: 20, summary: '证据里没有可读的改动文件正文', issues: [{ severity: 'blocker', problem: 'changed_file_contents 为空', fix_hint: '按 delta 路径读取文件正文' }] }
    }
    return forcePassed ?? { passed: true, score: 90, summary: 'ok', issues: [] }
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    tools: { register(def) { state.registered.push(def); return () => {} } },
    get: (name) => (name === 'userQuestions'
      ? { async ask() { return { answers: [] } } }   // 全部跳过，不打扰
      : undefined),
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(c) { return c },
      listProviders: async () => [{ id: 'yg' }],
      listModels: async () => [{ id: 'gpt-6.1-sol' }],
      async *stream(opts) {
        // 记下审核方实际收到的材料，供后面逐项断言（不再只看「有没有通过」）。
        state.reviewerPayloads.push({ options: opts })
        yield { type: 'text-delta', text: JSON.stringify(verdictFor(opts)) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation(spec) {
        state.workerCalls += 1
        const n = state.workerCalls
        assert.equal(typeof spec?.cwd, 'string', 'startActivation 必须收到 cwd')
        state.specCwds.push(spec.cwd)
        assert.equal(spec.cwd, expectCwd, `startActivation 的 cwd 应为 "${expectCwd}"，实际 "${spec.cwd}"`)
        // 落盘位置由 **收到的 spec.cwd** 决定（普通场景），不再由测试预先指定目录；
        // 只有「任务正文给了外部绝对路径」的场景才走显式绝对路径分支。
        const rel = join('backend', `written-${n}-${Date.now()}-${Math.random().toString(16).slice(2)}.py`)
        const base = absoluteWrite ?? spec.cwd
        const target = join(base, rel)
        await mkdir(join(base, 'backend'), { recursive: true })
        await writeFile(target, `content ${n} ${Date.now()} ${Math.random()}\n`)
        state.written.push({ target, rel: rel.replace(/\\/g, '/') })
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: `写了 ${rel}` }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, { workspaceScan: { enabled: true }, humanReview: { escalateAfter: 0, confirmBeforeStart: false, confirmRelay: false } })
  return { relay: state.registered.find((d) => d.name === 'relay'), state }
}

/**
 * 取第 index 次审核调用的载荷。
 * @param {object} state 夹具状态。
 * @param {number} [index=0] 第几次（从 0 开始）。
 * @returns {object} 解析后的载荷。
 */
function payloadAt(state, index = 0) {
  const entry = state.reviewerPayloads[index]
  assert.ok(entry !== undefined, `应有第 ${index + 1} 次审核调用`)
  return parsePayload(entry.options)
}

/**
 * 断言审核方拿到的 changed_file_contents 与磁盘一致。
 * @param {object} payload 审核载荷。
 * @param {{projectDir: string, written: Array<{target: string, rel: string}>}} expect 期望。
 * @returns {Promise<void>}
 */
async function assertEvidenceMatchesDisk(payload, expect) {
  const files = payload?.changed_file_contents?.files
  assert.ok(Array.isArray(files) && files.length > 0, 'changed_file_contents.files 不能为空')
  for (const item of expect.written) {
    const key = item.rel
    // 证据里的 path 可能是相对 key，也可能是绝对 key（绝对 scope 时），两种都要能对上。
    const found = files.find((entry) => relToProject(expect.projectDir, entry.path) === key)
    assert.ok(found !== undefined,
      `证据里应包含本轮改动的 ${key}，实际 ${JSON.stringify(files.map((f) => f.path))}`)
    assert.equal(found.status, 'ok',
      `${key} 的 status 应为 ok（旧实现会因重复拼 root 变成 unreadable），实际 ${found.status}`)
    const onDisk = await readFile(item.target, 'utf8')
    assert.equal(found.content, onDisk, `${key} 的 content 必须与磁盘一致`)
  }
}

const exec = () => ({
  signal: new AbortController().signal,
  agent: {
    id: 's1',
    session: {
      header: { cwd: sessionDir },
      requestHeader: () => ({ config: { provider: 'yg', model: 'gpt-6.1-sol' } }),
    },
  },
})

// ── 场景 1：不传 workspace → worker 的 cwd 是会话目录，活干到了错误的地方 ────
// 这正是「不传 workspace」的真实后果：worker 落在会话目录、改动写在那里，而任务
// 要改的项目一个文件都没动。指纹只认得会话目录里的改动，审核方据此核对项目时
// 完全对不上。断言 cwd 与落盘位置都在会话目录、项目目录保持原样。
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ expectCwd: sessionDir })
  const before = await readFile(join(projectDir, 'backend', 'server.py'), 'utf8')
  const out = await relay.execute({ task: '改项目', acceptance: '有改动', max_rounds: 1 }, exec())
  console.log('1', JSON.stringify({ changed: out.history[0]?.change_count, cwd: state.specCwds[0], passed: out.passed }))
  assert.equal(state.specCwds[0], sessionDir, '不传 workspace 时应传会话目录')
  assert.equal(state.workerCalls, 1)
  // 改动落在会话目录（被扫到），而项目目录里一个字节都没变 —— 这就是「干错地方」。
  assert.ok(state.written.every((item) => item.target.startsWith(sessionDir)), '不传 workspace 时改动应落在会话目录')
  assert.equal(await readFile(join(projectDir, 'backend', 'server.py'), 'utf8'), before, '项目里的文件不该被改动')
  // delta 的 key 全都是相对会话目录的，没有一条指向项目目录。
  const projectKey = projectDir.replace(/\\/g, '/')
  const changedKeys = [...out.history[0].changed_files, ...out.history[0].added_files]
  assert.ok(changedKeys.length >= 1, '会话目录里确实有新写入（被扫到了）')
  assert.ok(!changedKeys.some((key) => key.replace(/\\/g, '/').startsWith(projectKey)),
    `改动不该出现在项目目录里：${JSON.stringify(changedKeys)}`)
  console.log('SCENARIO-1 OK（不传 workspace：worker 落在会话目录，项目零改动）')
}

// ── 场景 2：传 workspace=项目目录 → cwd 传下去、指纹与证据都指向真实项目 ─────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ expectCwd: projectDir })
  const out = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: projectDir,
  }, exec())
  console.log('2', JSON.stringify({ changed: out.history[0]?.change_count, passed: out.passed, cwd: state.specCwds[0], warning: String(out.warning || '').slice(0, 60) }))
  assert.equal(state.specCwds[0], projectDir, 'workspace 必须传给 startActivation.cwd')
  assert.ok(out.history[0].change_count >= 1, `应看到项目里的改动，实际 ${out.history[0]?.change_count}`)
  assert.equal(out.passed, true, '看到改动后审核方应通过')
  assert.ok(String(out.warning || '').includes('为工作目录'), '应提示用了 workspace 覆盖')
  await assertEvidenceMatchesDisk(payloadAt(state), { projectDir, written: state.written })
  console.log('SCENARIO-2 OK（workspace 生效：cwd 传给子代理，指纹与证据都指向真实项目）')
}

// ── 场景 3：scope 用绝对路径 → delta key 变成绝对路径，证据必须仍能读到正文 ──
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ expectCwd: projectDir })
  const absScope = join(projectDir, 'backend')
  const out = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: projectDir,
    scope: [absScope],
  }, exec())
  console.log('3', JSON.stringify({ changed: out.history[0]?.change_count, cwd: state.specCwds[0] }))
  assert.equal(state.specCwds[0], projectDir)
  assert.ok(out.history[0].change_count >= 1, '绝对路径 scope 应能扫到改动')
  const payload = payloadAt(state)
  // 绝对 scope 下 delta key 以绝对项为前缀，这段 JSON 里就该出现绝对路径。
  // 本轮写的是新文件，落在 added_files 里，两个清单合起来检查。
  const deltaKeys = [
    ...(payload.workspace_evidence.changed_files ?? []),
    ...(payload.workspace_evidence.added_files ?? []),
  ]
  assert.ok(deltaKeys.length > 0, `本轮应有 delta，实际 ${JSON.stringify(payload.workspace_evidence)}`)
  assert.ok(JSON.stringify(deltaKeys).includes(projectDir.replace(/\\/g, '/')),
    `绝对 scope 下 delta key 应是绝对路径，实际 ${JSON.stringify(deltaKeys)}`)
  // 关键断言：绝对 delta key 也要能读出正文（旧实现 join(root, absKey) 拼坏，status=unreadable）。
  await assertEvidenceMatchesDisk(payload, { projectDir, written: state.written })
  assert.equal(out.passed, true, '证据可读时审核方应通过')
  console.log('SCENARIO-3 OK（绝对 scope：绝对 delta path 能直接读到正文，且与磁盘一致）')
}

// ── 场景 4：workspace 是相对路径 → 明确报错，不静默失效 ──────────────────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ expectCwd: projectDir })
  const err = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: 'relative/path',
  }, exec()).catch((e) => e.message)
  console.log('4', JSON.stringify({ err: String(err).slice(0, 100) }))
  assert.ok(String(err).includes('必须是绝对路径'), '相对路径应被明确拒绝')
  assert.equal(state.workerCalls, 0, '报错时不该派活')
  console.log('SCENARIO-4 OK（相对路径被明确拒绝，且未派发）')
}

// ── 场景 5：workspace 目录不存在 → 明确报错，不派发 ───────────────────────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ expectCwd: projectDir })
  const missing = join(projectDir, 'not-there')
  const err = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: missing,
  }, exec()).catch((e) => e.message)
  console.log('5', JSON.stringify({ err: String(err).slice(0, 100) }))
  assert.ok(String(err).includes('workspace 不可用'), '不存在的目录应明确报错')
  assert.equal(state.workerCalls, 0)
  console.log('SCENARIO-5 OK（不存在的目录被明确拒绝，且未派发）')
}

// ── 场景 6：workspace 指向文件而非目录 → 明确报错，不派发 ─────────────────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ expectCwd: projectDir })
  const filePath = join(projectDir, 'backend', 'server.py')
  const err = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 1,
    workspace: filePath,
  }, exec()).catch((e) => e.message)
  console.log('6', JSON.stringify({ err: String(err).slice(0, 100) }))
  assert.ok(String(err).includes('不是目录'), '指向文件时应明确报错')
  assert.equal(state.workerCalls, 0)
  console.log('SCENARIO-6 OK（文件路径被拒绝，且未派发）')
}

// ── 场景 7：不传 workspace + 绝对 scope → root 是会话目录、delta key 是绝对路径 ─
// 这是旧实现 join(root, absKey) 拼得最离谱的组合：root 与 key 完全是两个目录。
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ expectCwd: sessionDir, absoluteWrite: projectDir })
  const out = await relay.execute({
    task: `改项目 ${projectDir}`, acceptance: '有改动', max_rounds: 1,
    scope: [join(projectDir, 'backend')],
  }, exec())
  console.log('7', JSON.stringify({ changed: out.history[0]?.change_count, cwd: state.specCwds[0] }))
  assert.equal(state.specCwds[0], sessionDir, '不传 workspace 时 cwd 仍是会话目录')
  assert.ok(out.history[0].change_count >= 1, '不传 workspace 时绝对 scope 仍应生效')
  const payload = payloadAt(state)
  await assertEvidenceMatchesDisk(payload, { projectDir, written: state.written })
  assert.equal(out.passed, true, '证据可读时审核方应通过')
  console.log('SCENARIO-7 OK（不传 workspace + 绝对 scope：root 与绝对 key 不同源时证据仍与磁盘一致）')
}

// ── 场景 8：两轮返修，cwd 每轮都保持 workspace ────────────────────────────
{
  const projectDir = await freshProject()
  const state = {
    registered: [],
    workerCalls: 0,
    specCwds: [],
    written: [],
    reviewerPayloads: [],
  }
  let reviewerCalls = 0
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    tools: { register(def) { state.registered.push(def); return () => {} } },
    get: (name) => (name === 'userQuestions' ? { async ask() { return { answers: [] } } } : undefined),
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(c) { return c },
      listProviders: async () => [{ id: 'yg' }],
      listModels: async () => [{ id: 'gpt-6.1-sol' }],
      async *stream(opts) {
        reviewerCalls += 1
        state.reviewerPayloads.push({ options: opts })
        const payload = parsePayload(opts)
        const readable = (payload?.changed_file_contents?.files ?? []).filter((item) => item?.status === 'ok')
        // 两轮都必须有可读正文；缺证据一律不通过（否则会掩盖证据缺失）。
        const ok = readable.length > 0 && reviewerCalls >= 2
        const verdict = ok
          ? { passed: true, score: 95, summary: '第 2 轮通过', issues: [] }
          : {
            passed: false,
            score: 30,
            summary: readable.length === 0 ? '证据缺失' : '第 1 轮还差一点',
            issues: [{ severity: 'major', problem: '还缺东西', fix_hint: '补齐' }],
          }
        yield { type: 'text-delta', text: JSON.stringify(verdict) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation(spec) {
        state.workerCalls += 1
        const n = state.workerCalls
        assert.equal(typeof spec?.cwd, 'string', '返修轮也必须收到 cwd')
        state.specCwds.push(spec.cwd)
        assert.equal(spec.cwd, projectDir, `第 ${n} 轮的 cwd 应为项目目录，实际 "${spec.cwd}"`)
        const rel = join('backend', `round-${n}-${Date.now()}-${Math.random().toString(16).slice(2)}.py`)
        const target = join(spec.cwd, rel)
        await mkdir(join(spec.cwd, 'backend'), { recursive: true })
        await writeFile(target, `round ${n} ${Date.now()}\n`)
        state.written.push({ target, rel: rel.replace(/\\/g, '/') })
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({ output: [{ type: 'text', text: `第 ${n} 轮写了 ${rel}` }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, { workspaceScan: { enabled: true }, humanReview: { escalateAfter: 0, confirmBeforeStart: false, confirmRelay: false } })
  const relay = state.registered.find((d) => d.name === 'relay')
  const out = await relay.execute({
    task: '改项目', acceptance: '有改动', max_rounds: 2,
    workspace: projectDir,
  }, exec())
  console.log('8', JSON.stringify({ rounds: out.rounds, passed: out.passed, cwds: state.specCwds, calls: state.workerCalls }))
  assert.equal(state.workerCalls, 2, '应跑满两轮')
  assert.deepEqual(state.specCwds, [projectDir, projectDir], '两轮的 cwd 都必须保持项目目录')
  assert.equal(out.passed, true, '第 2 轮审核通过')
  // 第 2 轮的证据同样要与磁盘一致（返修轮的 delta 是新一轮改动）。
  await assertEvidenceMatchesDisk(payloadAt(state, state.reviewerPayloads.length - 1),
    { projectDir, written: [state.written.at(-1)] })
  console.log('SCENARIO-8 OK（两轮返修 cwd 都保持 workspace，第 2 轮证据仍与磁盘一致）')
}

// ── 场景 9：非法 workspace 一律不派发（汇总校验） ──────────────────────────
{
  const projectDir = await freshProject()
  const { relay, state } = fixture({ expectCwd: projectDir })
  const cases = [
    { workspace: 'relative/path', expect: '必须是绝对路径' },
    { workspace: join(projectDir, 'nope'), expect: 'workspace 不可用' },
    { workspace: join(projectDir, 'backend', 'server.py'), expect: '不是目录' },
  ]
  for (const item of cases) {
    const err = await relay.execute({ task: 'x', acceptance: 'y', max_rounds: 1, workspace: item.workspace }, exec())
      .catch((e) => e.message)
    assert.ok(String(err).includes(item.expect),
      `"${item.workspace}" 应报「${item.expect}」，实际 "${String(err).slice(0, 80)}"`)
  }
  assert.equal(state.workerCalls, 0, '三种非法 workspace 都不该派发')
  assert.equal(state.written.length, 0, '不该有任何落盘')
  console.log('SCENARIO-9 OK（非法 workspace 全部拒绝且零派发）')
}

// ── 场景 10：normalizeIncludes / resolveScanPath 的根路径不丢 ──────────────
// 0.8.0 的 `replace(/\/+$/, '')` 会把 "C:/" 削成 "C:"、" / " 削成空串然后丢掉，
// 结果绝对根范围被拼到 cwd 下面变成 "D:/work/C:" 这种不存在的路径。
{
  const { normalizeIncludes, resolveScanPath } = mod
  assert.equal(typeof normalizeIncludes, 'function', 'index.js 应导出 normalizeIncludes')
  assert.equal(typeof resolveScanPath, 'function', 'index.js 应导出 resolveScanPath')

  assert.deepEqual(normalizeIncludes(['/']), ['/'], 'POSIX 根必须保留')
  assert.deepEqual(normalizeIncludes(['C:/']), ['C:/'], '盘符根必须保留（不能削成 "C:"）')
  assert.deepEqual(normalizeIncludes(['D:\\']), ['D:/'], '反斜杠盘符根应统一成正斜杠并保留')
  assert.deepEqual(normalizeIncludes(['  /  ']), ['/'], '带空白的根仍要归一化成 "/"')
  assert.deepEqual(normalizeIncludes(['//host/share']), ['//host/share'], 'UNC 根必须保留')
  assert.deepEqual(normalizeIncludes(['//']), [], '残缺 UNC 丢弃，不猜根')
  assert.deepEqual(normalizeIncludes(['//host']), [], '残缺 UNC 丢弃')

  // 归一化幂等：反复归一化结果不变。
  for (const raw of ['/', 'C:/', 'D:\\', '//host/share', '/src', 'C:/proj']) {
    const once = normalizeIncludes([raw])
    assert.deepEqual(normalizeIncludes(once), once, `"${raw}" 归一化应幂等`)
  }

  // 根路径解析后必须还是根，不能被拼到 root 下面。
  assert.equal(resolveScanPath('D:/work', normalizeIncludes(['C:/'])[0]), 'C:/')
  assert.equal(resolveScanPath('D:/work', normalizeIncludes(['/'])[0]), '/')
  // 相对路径行为不变：仍拼到 root 下，两端斜杠仍去掉。
  assert.deepEqual(normalizeIncludes(['src/', ' /src/ ', 'a\\b']), ['src', '/src', 'a/b'])
  assert.equal(resolveScanPath('D:/work', 'src'), join('D:/work', 'src'))
  assert.equal(resolveScanPath('D:/proj', 'C:/other'), 'C:/other', '绝对项原样使用')
  // 绝对非根路径不应被拼出重复斜杠（`C://proj`）。
  assert.deepEqual(normalizeIncludes(['C:/proj/']), ['C:/proj'])
  console.log('SCENARIO-10 OK（根路径 / 与 C:/ 不再丢失、相对路径行为不变）')
}

// ── 场景 11：自检 —— 本文件的关键断言在旧实现上确实会失败 ─────────────────
// 用备份的 0.8.0 index.js（环境变量 RELAY_OLD_INDEX 指向它）复跑，
// 确认旧实现下「cwd 未传」「绝对 delta path 读取失败」都会被抓住。
{
  const oldPath = process.env.RELAY_OLD_INDEX
  if (oldPath === undefined || oldPath.length === 0) {
    console.log('SCENARIO-11 SKIP（未提供 RELAY_OLD_INDEX，跳过旧实现自检）')
  } else {
    // Windows 上动态 import 绝对路径必须转成 file URL，否则报 ERR_UNSUPPORTED_ESM_URL_SCHEME。
    const old = await import(pathToFileURL(oldPath).href)
    const projectDir = await freshProject()
    const seenCwds = []
    const payloads = []
    const registered = []
    const oldCtx = {
      logger: () => ({ info() {}, warn() {}, debug() {} }),
      effect: (fn) => { fn(); return () => {} },
      tools: { register(def) { registered.push(def); return () => {} } },
      get: (name) => (name === 'userQuestions' ? { async ask() { return { answers: [] } } } : undefined),
      systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
      llm: {
        async resolveCallConfig(c) { return c },
        listProviders: async () => [{ id: 'yg' }],
        listModels: async () => [{ id: 'gpt-6.1-sol' }],
        async *stream(options) {
          payloads.push({ options })
          yield { type: 'text-delta', text: JSON.stringify({ passed: true, score: 90, summary: 'ok', issues: [] }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      subagents: {
        async startActivation(spec) {
          // 旧实现不传 cwd：把这件事记下来，然后像 0.8.0 的测试那样直接写项目目录，
          // 这样 delta 仍会产生（否则自检根本没触发到 bug 2）。
          seenCwds.push(spec?.cwd)
          const rel = join('backend', `old-${Date.now()}-${Math.random().toString(16).slice(2)}.py`)
          await writeFile(join(projectDir, rel), 'old\n')
          return {
            childId: 'c', name: 'w',
            result: Promise.resolve({ output: [{ type: 'text', text: '旧实现报告' }], stopReason: 'completed' }),
            dispose: async () => {},
          }
        },
      },
    }
    old.apply(oldCtx, { workspaceScan: { enabled: true }, humanReview: { escalateAfter: 0, confirmBeforeStart: false } })
    const oldRelay = registered.find((d) => d.name === 'relay')
    // 用绝对 scope + workspace，两个 bug 一起触发。
    await oldRelay.execute({
      task: '改项目', acceptance: '有改动', max_rounds: 1,
      workspace: projectDir,
      scope: [join(projectDir, 'backend')],
    }, exec())
    // 断言 1：旧实现没有传 cwd（这正是 bug 1）。
    assert.equal(seenCwds[0] === undefined || seenCwds[0] === '', true,
      `旧实现本不该传 cwd，实际传了 "${seenCwds[0]}" —— 说明自检用错了旧文件`)
    // 断言 2：旧实现把绝对 delta key 拼坏，证据状态不是 ok（这正是 bug 2）。
    const oldPayload = parsePayload(payloads.at(-1).options)
    const files = oldPayload?.changed_file_contents?.files ?? []
    assert.ok(files.length > 0, '旧实现应当产生了 delta（否则自检没触发到 bug）')
    const bad = files.filter((item) => item.status !== 'ok')
    assert.ok(bad.length > 0,
      `旧实现应当读不到绝对 delta path（status 非 ok），实际全部可读：${JSON.stringify(files.map((f) => f.status))}`)
    console.log('SCENARIO-11 OK（旧实现上确实失败：cwd 未传 + 绝对 delta path 读不到）',
      JSON.stringify({ oldCwds: seenCwds, oldStatuses: files.map((f) => f.status) }))
  }
}

await rm(sessionDir, { recursive: true, force: true })
for (const dir of createdProjects) await rm(dir, { recursive: true, force: true })
console.log('\nWORKSPACE PARAM OK')
