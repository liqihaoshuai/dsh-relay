// 1.0 新特性验证：
//   A. 默认路由是 DSH 账号自带模型（deepseek-account/deepseek-flash + deepseek-account/deepseek-v4-pro），
//      且不依赖会话/个人配置。
//   B. 工作区指纹含内容哈希：同大小、同秒写入的改动也能检测到。
//   C. 结构化验证记录：worker 报告末尾的标记块被解析、校验并原样送进审核载荷与返回历史。
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, utimes, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')
const {
  DEFAULT_WORKER_ROUTE, DEFAULT_REVIEWER_ROUTE, normalizeConfig,
  snapshotWorkspace, diffSnapshots,
  extractVerificationEvidence, stripVerificationBlock, reviewerPayload,
} = mod
const {
  VERIFICATION_MAX_COMMANDS, VERIFICATION_MAX_TOTAL_CHARS, VERIFICATION_MAX_OUTPUT_CHARS,
} = await import('../lib/evidence.js')
const { clip, normalizeVerdict } = await import('../lib/text.js')

// ── 0. 边界：截断不能因负零回退成整段文本，审核矛盾不能误判通过 ─────────────
{
  for (const limit of [0, 1, 2, 3, 4, 10]) assert.ok(clip('x'.repeat(100), limit).length <= limit)
  const contradictory = normalizeVerdict({ passed: true, evidence_gap: true, evidence_needed: ['a.txt'], issues: [] }, '{}')
  assert.equal(contradictory.passed, false)
  assert.equal(contradictory.evidenceGap, true)
  const invalid = normalizeVerdict({ passed: 'yes', issues: [] }, '{}')
  assert.equal(invalid.invalid, true)
  console.log('0 OK 截断预算与审核结论边界')
}

// ── A. 默认路由 ─────────────────────────────────────────────────────────────
{
  assert.equal(DEFAULT_WORKER_ROUTE.provider, 'deepseek-account')
  assert.equal(DEFAULT_WORKER_ROUTE.model, 'deepseek-flash', 'DSH 账号里 DeepSeek-V4.1-Flash 的模型 id 是 deepseek-flash')
  assert.equal(DEFAULT_REVIEWER_ROUTE.provider, 'deepseek-account')
  assert.equal(DEFAULT_REVIEWER_ROUTE.model, 'deepseek-v4-pro')

  const cfg = normalizeConfig({})
  assert.deepEqual({ provider: cfg.worker.provider, model: cfg.worker.model }, DEFAULT_WORKER_ROUTE, '空配置应回落到默认 worker')
  assert.deepEqual({ provider: cfg.reviewer.provider, model: cfg.reviewer.model }, DEFAULT_REVIEWER_ROUTE, '空配置应回落到默认 reviewer')
  // 显式配置仍然优先
  const custom = normalizeConfig({ worker: { provider: 'p1', model: 'm1' }, reviewer: { provider: 'p2', model: 'm2', reasoningEffort: 'high' } })
  assert.equal(custom.worker.provider, 'p1')
  assert.equal(custom.worker.model, 'm1')
  assert.equal(custom.reviewer.provider, 'p2')
  assert.equal(custom.reviewer.model, 'm2')
  assert.equal(custom.reviewer.reasoningEffort, 'high')
  assert.equal(cfg.reviewer.reasoningEffort, 'high', '默认 reviewer 推理强度应与随包 cordis.patch.yml 一致')
  // 半覆盖：只给 provider 或只给 model 时，不能拿默认路由的另一半来拼；缺的一半保持为空，
  // 由 assertRoute 报「路由未确定」。
  const halfProvider = normalizeConfig({ worker: { provider: 'yg' } })
  assert.equal(halfProvider.worker.provider, 'yg')
  assert.equal(halfProvider.worker.model, '', '只配 provider 时不应拼上默认的 deepseek-flash')
  const halfModel = normalizeConfig({ reviewer: { model: 'gpt-6.1-sol' } })
  assert.equal(halfModel.reviewer.provider, '', '只配 model 时不应拼上默认的 deepseek-account')
  assert.equal(halfModel.reviewer.model, 'gpt-6.1-sol')
  // resolveRoute 按整对选择来源，不跨来源拼半对
  const { resolveRoute } = await import('../lib/route.js')
  const parent = { session: { requestHeader: () => ({ config: { provider: 'pp', model: 'mm' } }) } }
  const pickedRequestHalf = resolveRoute({ provider: 'yg' }, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: '' }, parent)
  assert.equal(pickedRequestHalf.provider, 'yg')
  assert.equal(pickedRequestHalf.model, '')
  const pickedConfigHalf = resolveRoute({}, { provider: 'yg', model: '', reasoningEffort: '' }, parent)
  assert.equal(pickedConfigHalf.provider, 'yg')
  assert.equal(pickedConfigHalf.model, '')
  const pickedDefault = resolveRoute({}, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: '' }, parent)
  assert.equal(pickedDefault.provider, 'deepseek-account')
  assert.equal(pickedDefault.model, 'deepseek-flash')
  // DSH 0.4.0-rc.1：优先读取 parent.model.current() 的实时选择，旧 requestHeader 只作回退。
  const currentParent = {
    model: { current: () => ({ provider: 'current-provider', model: 'current-model', reasoningEffort: 'high' }) },
    session: { requestHeader: () => ({ config: { provider: 'stale-provider', model: 'stale-model', reasoningEffort: 'low' } }) },
  }
  const pickedCurrent = resolveRoute({}, { provider: '', model: '', reasoningEffort: '' }, currentParent)
  assert.equal(pickedCurrent.provider, 'current-provider')
  assert.equal(pickedCurrent.model, 'current-model')
  assert.equal(pickedCurrent.reasoningEffort, 'high')
  const fallbackParent = {
    model: { current: () => undefined },
    session: { requestHeader: () => ({ config: { provider: 'legacy-provider', model: 'legacy-model' } }) },
  }
  const pickedLegacy = resolveRoute({}, { provider: '', model: '', reasoningEffort: '' }, fallbackParent)
  assert.equal(pickedLegacy.provider, 'legacy-provider')
  assert.equal(pickedLegacy.model, 'legacy-model')
  const brokenCurrentParent = {
    model: { current: () => { throw new Error('not ready') } },
    session: { requestHeader: () => ({ config: { provider: 'fallback-provider', model: 'fallback-model' } }) },
  }
  const pickedFallback = resolveRoute({}, { provider: '', model: '', reasoningEffort: '' }, brokenCurrentParent)
  assert.equal(pickedFallback.provider, 'fallback-provider')
  assert.equal(pickedFallback.model, 'fallback-model')
  // 兼容声明：必须覆盖 DSH 0.4.0-rc.1，同时保留 0.3.x。
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.engines.dsh.includes('^0.4.0-rc.1'), 'engines.dsh 必须覆盖 0.4.0-rc.1')
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh'], pkg.engines.dsh, 'peerDependencies 与 engines 保持一致')
  console.log('A OK 默认路由为 DSH 账号自带模型，显式配置优先，半覆盖不跨来源拼对')
}

// ── B. 内容哈希指纹 ─────────────────────────────────────────────────────────
const root = await mkdtemp(join(tmpdir(), 'relay-v1-'))
try {
  const options = { maxFiles: 100, maxDepth: 4, ignore: ['node_modules'] }
  await writeFile(join(root, 'same-size.txt'), 'AAAA')
  await writeFile(join(root, 'other.txt'), 'hello')
  const before = await snapshotWorkspace(root, options)
  const sig = before.files.get('same-size.txt')
  assert.match(sig, /:h:[0-9a-f]{64}$/, '指纹签名必须带 SHA-256 内容哈希')
  // 同大小、同一 mtime（秒级）写入不同内容
  const fixed = new Date('2026-01-01T00:00:00.000Z')
  await utimes(join(root, 'same-size.txt'), fixed, fixed)
  const before2 = await snapshotWorkspace(root, options)
  await writeFile(join(root, 'same-size.txt'), 'BBBB')
  await utimes(join(root, 'same-size.txt'), fixed, fixed)
  const after = await snapshotWorkspace(root, options)
  // 确认 size 与秒级 mtime 完全相同，只有内容变了
  const a = before2.files.get('same-size.txt').split(':')
  const b = after.files.get('same-size.txt').split(':')
  assert.equal(a[0], b[0], 'size 应相同（构造条件）')
  assert.equal(a[1], b[1], '秒级 mtime 应相同（构造条件）')
  assert.notEqual(before2.files.get('same-size.txt'), after.files.get('same-size.txt'), '同大小同秒的内容改动必须被内容哈希识别')
  const delta = diffSnapshots(before2, after)
  assert.deepEqual(delta.changed, ['same-size.txt'])
  assert.equal(delta.total, 1)
  // 内容不变时不应报变更
  const stable = await snapshotWorkspace(root, options)
  assert.equal(diffSnapshots(after, stable).total, 0, '内容未变不应误报变更')
  console.log('B OK 内容哈希可检测同大小同秒写入的改动')
} finally {
  await rm(root, { recursive: true, force: true })
}

// ── C. 结构化验证记录 ───────────────────────────────────────────────────────
{
  const block = (obj) => `报告正文\n\n<!-- relay-verification -->\n${JSON.stringify(obj)}\n<!-- /relay-verification -->`
  const okText = block({ commands: [{ command: 'npm test', exit_code: 0, output: '1..12\n# pass 12' }], notes: '全部通过' })
  const ok = extractVerificationEvidence(okText)
  assert.equal(ok.status, 'ok')
  assert.equal(ok.commands.length, 1)
  assert.equal(ok.commands[0].command, 'npm test')
  assert.equal(ok.commands[0].exit_code, 0)
  assert.equal(ok.commands[0].output, '1..12\n# pass 12')
  assert.equal(ok.notes, '全部通过')
  assert.ok(stripVerificationBlock(okText).includes('报告正文'))
  assert.ok(!stripVerificationBlock(okText).includes('relay-verification'), '审核正文里不应重复出现验证块')
  assert.equal(stripVerificationBlock('没有块的普通报告'), '没有块的普通报告')

  // 没运行命令但如实声明
  const empty = extractVerificationEvidence(block({ commands: [], notes: '未运行任何命令，纯文档任务' }))
  assert.equal(empty.status, 'ok')
  assert.equal(empty.commands.length, 0)

  // 缺失 / 非法
  assert.equal(extractVerificationEvidence('普通报告，没有任何标记').status, 'missing')
  assert.equal(extractVerificationEvidence('<!-- relay-verification -->{"commands":[]}').status, 'invalid', '缺结束标记应判非法')
  assert.equal(extractVerificationEvidence(block({ commands: 'npm test' })).status, 'invalid')
  assert.equal(extractVerificationEvidence(block({ commands: [{ command: '', exit_code: 0, output: '' }] })).status, 'invalid')
  assert.equal(extractVerificationEvidence(block({ commands: [{ command: 'npm test', exit_code: '0', output: 'x' }] })).status, 'invalid', 'exit_code 必须是整数或 null')
  assert.equal(extractVerificationEvidence(block({ commands: [{ command: 'npm test', exit_code: 0 }] })).status, 'invalid', '缺少原始输出应判非法')
  const nullExit = extractVerificationEvidence(block({ commands: [{ command: 'killed', exit_code: null, output: 'terminated' }] }))
  assert.equal(nullExit.status, 'ok')
  assert.equal(nullExit.commands[0].exit_code, null)
  const tight = extractVerificationEvidence(block({ commands: [4000, 4000, 4000, 3999, 50000].map((size) => ({ command: 'x', exit_code: 0, output: 'x'.repeat(size) })) }))
  assert.equal(tight.commands.reduce((sum, item) => sum + item.output.length, 0), VERIFICATION_MAX_TOTAL_CHARS)

  // 载荷里必须原样带上结构化验证记录
  const payload = JSON.parse(reviewerPayload({
    input: { task: 't', acceptance: 'npm test 通过', cwd: '/tmp/x' }, round: 1, attempt: '报告正文',
    delta: { changed: [], added: [], removed: [], total: 0 }, scanEnabled: true, truncated: false,
    previousIssues: [], scanScope: [], fileEvidence: [], verification: ok,
  }))
  assert.equal(payload.verification_evidence.status, 'ok')
  assert.equal(payload.verification_evidence.commands[0].command, 'npm test')
  assert.equal(payload.verification_evidence.commands[0].exit_code, 0)
  assert.equal(payload.verification_evidence.commands[0].output, '1..12\n# pass 12')
  assert.ok(payload.verification_evidence.note.includes('未重新执行'))
  const noVerification = JSON.parse(reviewerPayload({
    input: { task: 't', acceptance: 'a' }, round: 1, attempt: 'x',
    delta: { changed: [], added: [], removed: [], total: 0 }, scanEnabled: true, truncated: false,
    previousIssues: [], scanScope: [], fileEvidence: [],
  }))
  assert.equal(noVerification.verification_evidence.status, 'missing')
  console.log('C OK 结构化验证记录的解析、校验与载荷透传')
}

// ── C2. 验证记录上限：条数、单条/总输出、notes 都有封顶，省略如实写进 notes ──
{
  const wrap = (obj) => `报告\n<!-- relay-verification -->\n${JSON.stringify(obj)}\n<!-- /relay-verification -->`
  const huge = {
    commands: Array.from({ length: 200 }, (_, index) => ({
      command: `cmd ${String(index).padStart(3, '0')} ${'c'.repeat(1200)}`,
      exit_code: index % 2,
      output: 'x'.repeat(7999),
    })),
    notes: 'n'.repeat(5000),
  }
  const capped = extractVerificationEvidence(wrap(huge))
  assert.equal(capped.status, 'ok')
  assert.ok(capped.commands.length > 0 && capped.commands.length <= VERIFICATION_MAX_COMMANDS, `命令条数必须封顶，实际 ${capped.commands.length}`)
  const totalOutput = capped.commands.reduce((sum, item) => sum + item.output.length, 0)
  assert.ok(totalOutput <= VERIFICATION_MAX_TOTAL_CHARS, `验证输出总量必须封顶，实际 ${totalOutput}`)
  assert.ok(capped.commands.every((item) => item.output.length <= VERIFICATION_MAX_OUTPUT_CHARS))
  assert.ok(capped.commands.every((item) => item.command.length <= 600), 'command 也要截断')
  assert.ok(capped.notes.length < 1500, `notes 必须封顶，实际 ${capped.notes.length}`)
  assert.ok(capped.notes.includes('省略'), '省略命令要在 notes 里说明')
  assert.ok(capped.notes.includes('截断'), '截断输出要在 notes 里说明')
  // 载荷体积必须被限制住，而不是 1.6MB 级别
  const payload = reviewerPayload({
    input: { task: 't', acceptance: 'a' }, round: 1, attempt: 'x',
    delta: { changed: [], added: [], removed: [], total: 0 }, scanEnabled: true, truncated: false,
    previousIssues: [], scanScope: [], fileEvidence: [], verification: capped,
  })
  assert.ok(payload.length < 40000, `审核载荷必须受控，实际 ${payload.length}`)
  // 条数上限单独验证：每条输出很短时会保留满 20 条，其余在 notes 中说明
  const manyShort = extractVerificationEvidence(wrap({
    commands: Array.from({ length: 35 }, (_, index) => ({ command: `echo ${index}`, exit_code: 0, output: 'ok' })),
  }))
  assert.equal(manyShort.status, 'ok')
  assert.equal(manyShort.commands.length, VERIFICATION_MAX_COMMANDS)
  assert.ok(manyShort.notes.includes('省略 15 条'), `省略条数要写明，实际 notes：${manyShort.notes}`)
  console.log(`C2 OK 验证记录上限生效（commands=${capped.commands.length}，输出 ${totalOutput} 字符，载荷 ${payload.length} 字符）`)
}

// ── D. 端到端：worker 报告带验证块 → 审核方收到结构化字段 → 返回历史可见 ────
{
  const dir = await mkdtemp(join(tmpdir(), 'relay-v1-e2e-'))
  const registered = []
  let reviewerPayloadSeen = ''
  const ctx = {
    logger: () => ({ warn() {}, info() {}, debug() {} }),
    effect: (fn) => { fn(); return () => {} },
    get: () => undefined,
    tools: { register(def) { registered.push(def); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
    llm: {
      async resolveCallConfig(c) { return c },
      listProviders: async () => [{ id: 'deepseek-account' }],
      listModels: async () => [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }],
      async *stream(opts) {
        reviewerPayloadSeen = opts.messages[0].content[0].text
        yield { type: 'text-delta', text: JSON.stringify({ passed: true, score: 95, summary: '通过', issues: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    subagents: {
      async startActivation(spec) {
        await writeFile(join(dir, 'done.txt'), 'ok')
        return {
          childId: 'c', name: 'w',
          result: Promise.resolve({
            output: [{ type: 'text', text: '改动说明：新建 done.txt\n\n<!-- relay-verification -->\n{"commands":[{"command":"node -e \\"process.exit(0)\\"","exit_code":0,"output":"exit 0"}],"notes":"真实执行"}\n<!-- /relay-verification -->' }],
            stopReason: 'completed',
          }),
          dispose: async () => {},
        }
      },
    },
  }
  mod.apply(ctx, { humanReview: { confirmBeforeStart: false, escalateAfter: 0 } })
  const relay = registered.find((d) => d.name === 'relay')
  const out = await relay.execute(
    { task: '写 done.txt 并跑一条命令', acceptance: 'done.txt 存在；命令退出码 0', max_rounds: 1 },
    { signal: new AbortController().signal, agent: { id: 's', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } } },
  )
  assert.equal(out.passed, true)
  assert.equal(out.worker_route, 'deepseek-account/deepseek-flash', '默认 worker 路由应生效')
  assert.equal(out.reviewer_route, 'deepseek-account/deepseek-v4-pro', '默认 reviewer 路由应生效')
  const payload = JSON.parse(reviewerPayloadSeen)
  assert.equal(payload.verification_evidence.status, 'ok')
  assert.equal(payload.verification_evidence.commands[0].exit_code, 0)
  assert.equal(payload.verification_evidence.commands[0].output, 'exit 0')
  assert.ok(payload.worker_report.includes('改动说明'), '审核正文仍保留报告主体')
  assert.ok(!payload.worker_report.includes('relay-verification'), '验证块不应在 worker_report 里重复')
  assert.equal(out.history[0].verification.status, 'ok')
  assert.equal(out.history[0].verification.commands[0].command, 'node -e "process.exit(0)"')
  assert.ok(!out.history[0].worker_report.includes('relay-verification'), '返回历史的报告正文不应重复包含验证块')
  assert.ok(!out.answer.includes('relay-verification'), '最终 answer 不应重复包含验证块')
  assert.ok(out.answer.includes('改动说明'), 'answer 仍保留报告正文')
  // 渲染文本与卡片投影都要带上验证记录
  const text = relay.output.render({}, out)[0].text
  assert.ok(text.includes('验证记录：1 条命令'), '渲染文本应展示验证记录摘要')
  assert.ok(text.includes('npm'.slice(0, 0) + 'node -e'), '渲染文本应列出命令')
  const meta = relay.output.presentationMeta({}, out)
  assert.equal(meta.rounds_detail[0].verification.status, 'ok')
  assert.equal(meta.rounds_detail[0].verification.commands[0].exit_code, 0)
  assert.equal(meta.rounds_detail[0].verification.commands[0].output, 'exit 0')
  // 旧历史（无 verification）投影不得崩
  const legacyMeta = relay.output.presentationMeta({}, { ...out, history: [{ round: 1, passed: true, summary: '旧', issues: [], change_count: 1 }] })
  assert.deepEqual(legacyMeta.rounds_detail[0].verification, { status: 'missing', commands: [] })
  await rm(dir, { recursive: true, force: true })
  console.log('D OK 端到端：默认路由生效、验证记录进载荷/历史/渲染/卡片投影')
}

console.log('\nV1 FEATURES OK')
