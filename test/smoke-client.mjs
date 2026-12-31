/**
 * client.js 的渲染冒烟测试（不依赖浏览器）。
 *
 * 做法：桩掉 `window.__ModuleLoader__` 与 `react`，拿到 factory 返回的插件对象，
 * 再用一个极简的 React 替身逐层调用函数组件，检查三种 phase 下都不会抛错。
 *
 * 只验证「会不会崩」和「关键文案在不在」，不验证视觉。
 * 运行：node _card_test.mjs
 */

import assert from 'node:assert'

// ---- 极简 React 替身 -------------------------------------------------------
let hookCursor = 0
const hookState = []

const React = {
  createElement(type, props, ...children) {
    return { type, props: props === null ? {} : props, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
  },
  useState(initial) {
    const index = hookCursor++
    if (hookState.length <= index) hookState[index] = typeof initial === 'function' ? initial() : initial
    const set = (next) => { hookState[index] = typeof next === 'function' ? next(hookState[index]) : next }
    return [hookState[index], set]
  },
  useEffect() {},
  Fragment: 'Fragment',
}

// ---- 加载插件 --------------------------------------------------------------
let plugin = null
globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      plugin = { id, exports: factory((spec) => {
        if (spec === 'react') return React
        throw new Error(`unexpected require("${spec}")`)
      }) }
    },
  },
}

await import('../client.js')

assert.ok(plugin, '__ModuleLoader__.load 没有被调用')
assert.deepStrictEqual(plugin.exports.inject, ['slots', 'sessions'])
assert.strictEqual(typeof plugin.exports.apply, 'function')

// ---- 注册检查 --------------------------------------------------------------
const registrations = []
const historyRequests = []
const settingsSnapshot = {
  status: 'ready',
  value: {
    maxRounds: 3,
    worker: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: '' },
    reviewer: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
    parallel: { enabled: false, maxWorkers: 2 },
    humanReview: { confirmBeforeStart: true, confirmRoute: true, confirmRelay: true, escalateAfter: 3 },
    workspaceScan: { enabled: true, maxFiles: 4000, maxDepth: 8 },
  },
  revision: 7,
  writable: true,
}
const mockConfigForm = {
  getSnapshot: () => settingsSnapshot,
  subscribe: () => () => {},
  mutate: async () => true,
}
const applyCtx = {
  sessions: { binding(id) { return { session: { async loadThrough(seq) { historyRequests.push({ id, seq }) } } } } },
  slots: {
    inject(name, callback) {
      assert.ok(name === 'tool.call.toolview' || name === 'conversation.view' || name === 'plugins.bundle.config', `unexpected slot: ${name}`)
      callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
  inject(deps, callback) {
    if (deps.includes('configForms')) callback({ ...applyCtx, configForms: { get: (id) => id === 'relay' ? mockConfigForm : undefined } })
  },
}
plugin.exports.apply(applyCtx)

const toolview = registrations.find((entry) => entry.options.name === 'tool.call.toolview')
const view = registrations.find((entry) => entry.options.name === 'conversation.view')

assert.ok(toolview, '没有注册 tool.call.toolview')
assert.deepStrictEqual(toolview.options, { name: 'tool.call.toolview', key: 'relay' })
const RelayView = toolview.component
assert.strictEqual(typeof RelayView, 'function')

assert.ok(view, '没有注册 conversation.view')
assert.deepStrictEqual(view.options, { name: 'conversation.view', id: 'relay', order: 20, label: view.options.label, inject: view.options.inject })
await view.options.inject('history-session').loadWorkflowHistory()
assert.deepStrictEqual(historyRequests, [{ id: 'history-session', seq: 0 }])
assert.strictEqual(view.options.label(), '工作流')
const WorkflowView = view.component
assert.strictEqual(typeof WorkflowView, 'function')

// ---- 设置页注册与渲染 ------------------------------------------------------
const settingsReg = registrations.find((entry) => entry.options.name === 'plugins.bundle.config')
assert.ok(settingsReg, '没有注册 plugins.bundle.config 设置页')
assert.equal(settingsReg.options.key, 'dsh-relay')
assert.equal(settingsReg.options.inject().form, mockConfigForm)
assert.equal(typeof plugin.exports.__components.RelaySettingsView, 'function')
{
  hookCursor = 0
  hookState.length = 0
  const tree = plugin.exports.__components.RelaySettingsView({ form: mockConfigForm })
  const flat = JSON.stringify(expand(tree), (key, value) => (typeof value === 'function' ? undefined : value))
  for (const label of ['默认模型路由', '执行与并行', '人工确认', '工作区扫描', '允许并行分片', '最大执行轮次', '保存']) {
    assert.ok(flat.includes(label), `设置页缺少「${label}」`)
  }
  assert.ok(flat.includes('"role":"switch"'), '设置页应使用开关控件')
  assert.ok(flat.includes('"type":"select"'), '模型路由字段应渲染为下拉框')
}
{
  const catalog = {
    groups: [
      { id: 'deepseek-account', name: 'DeepSeek 账号', models: [
        { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', reasoning: { defaultEffort: 'high', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
      ] },
      { id: 'yg', name: 'YG', models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1' }] },
    ],
  }
  const providers = plugin.exports.__components.providerOptions(catalog, 'deepseek-account')
  assert.deepEqual(providers.map((item) => item.value), ['deepseek-account', 'yg'])
  assert.ok(providers[0].label.includes('DeepSeek 账号'))
  const models = plugin.exports.__components.modelOptions(catalog, 'deepseek-account', 'deepseek-flash')
  assert.deepEqual(models.map((item) => item.value), ['deepseek-flash', 'deepseek-v4-pro'])
  const efforts = plugin.exports.__components.reasoningOptions(catalog, 'deepseek-account', 'deepseek-v4-pro', 'high')
  assert.deepEqual(efforts.map((item) => item.value), ['', 'low', 'high'])
  const fallback = plugin.exports.__components.reasoningOptions(null, 'p', 'm', 'high')
  assert.deepEqual(fallback.map((item) => item.value), ['', 'high'])
}
{
  const draft = plugin.exports.__components.readSettingsDraft(settingsSnapshot.value)
  draft.worker.provider = 'yg'
  draft.worker.model = 'gpt-6.1-sol'
  draft.parallel.enabled = true
  draft.parallel.maxWorkers = '4'
  draft.maxRounds = '5'
  const { ops, problems } = plugin.exports.__components.buildSettingsOps(draft, plugin.exports.__components.readSettingsDraft(settingsSnapshot.value))
  assert.deepEqual(problems, [])
  assert.deepEqual(ops, [
    { op: 'set', path: ['maxRounds'], value: 5 },
    { op: 'set', path: ['worker', 'provider'], value: 'yg' },
    { op: 'set', path: ['worker', 'model'], value: 'gpt-6.1-sol' },
    { op: 'set', path: ['parallel', 'enabled'], value: true },
    { op: 'set', path: ['parallel', 'maxWorkers'], value: 4 },
  ])
}
{
  const draft = plugin.exports.__components.readSettingsDraft(settingsSnapshot.value)
  draft.parallel.enabled = true
  draft.workspaceScan.enabled = false
  const { problems } = plugin.exports.__components.buildSettingsOps(draft, plugin.exports.__components.readSettingsDraft(settingsSnapshot.value))
  assert.ok(problems.some((item) => item.includes('开启并行分片需要同时启用工作区指纹比对')))
}

// ---- 桩 useDisclosure ------------------------------------------------------
function makeUseDisclosure(expanded = false) {
  return () => ({
    expanded,
    setExpanded: () => {},
    toggle: () => {},
  })
}

// ---- 递归渲染（只渲染我们自己定义的函数组件）--------------------------------
function render(node, depth = 0) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') return
  if (Array.isArray(node)) { for (const child of node) render(child, depth); return }
  if (typeof node.type === 'function') {
    hookCursor = 0
    hookState.length = 0
    const out = node.type({ ...node.props, children: node.children.length === 1 ? node.children[0] : node.children })
    render(out, depth + 1)
    return
  }
  if (typeof node.type === 'string' || node.type === 'Fragment') {
    for (const child of node.children) render(child, depth + 1)
  }
}

// ---- 测试数据 --------------------------------------------------------------
const meta = {
  kind: 'relay',
  passed: true,
  rounds: 2,
  worker: 'workbuddy/deepseek-v4.1-flash',
  reviewer: 'yg/gpt-5.6-sol',
  stopped: 'approved',
  summary: '全部验收标准满足。',
  summaryShort: '全部验收标准满足。',
  answer: '任务已完成。',
  warning: '',
  human: {
    available: true,
    confirmed: true,
    mode: 'threshold',
    decisions: 1,
    roadmap: ['确认清单：我会先问一句再动手', '执行：worker 子代理写代码', '验收：reviewer 子代理挑刺'],
    notes: ['你选择「只在连续驳回时问」'],
    acceptanceFinal: '必须给出两句话的技术说明',
  },
  rounds_detail: [
    {
      round: 1,
      passed: false,
      score: 82,
      summary: '验收标准自相矛盾。',
      changeCount: 0,
      issues: [
        { severity: 'blocker', problem: '第 4 条与第 5 条冲突', hint: '统一类型要求' },
        { severity: 'minor', problem: '缺少注释', hint: '' },
      ],
      files: [],
      workerRoute: 'workbuddy/minimax-m4',
      reviewerRoute: 'yg/gpt-5.6-sol',
      report: '第 1 轮报告：我新建了 dialogPosition.ts，共 1761 字节。',
    },
    {
      round: 2,
      passed: true,
      score: 100,
      summary: '已修复。',
      changeCount: 3,
      issues: [],
      files: ['relay-e2e/card-demo.txt'],
      workerRoute: 'workbuddy-global/deepseek-v4.1-flash',
      reviewerRoute: 'yg/gpt-5.6-sol',
      report: '第 2 轮报告：补上了缺失的注释并跑通构建。',
    },
  ],
}

const argsText = {
  task: '在 relay-e2e 下创建 card-demo.txt',
  acceptance: '三行 relay/card/ok',
}

function fakeArgs() {
  return {
    text: (key) => argsText[key],
    value: (key) => undefined,
    has: (key) => key in argsText,
  }
}

const cases = [
  ['result 通过（折叠）', { phase: 'result', block: { isError: false, args: fakeArgs(), meta }, useDisclosure: makeUseDisclosure(false) }],
  ['result 通过（展开）', { phase: 'result', block: { isError: false, args: fakeArgs(), meta }, useDisclosure: makeUseDisclosure(true) }],
  ['result 失败', { phase: 'result', block: { isError: true, args: fakeArgs(), meta: undefined }, useDisclosure: makeUseDisclosure(false) }],
  ['start 进行中', { phase: 'start', block: { args: fakeArgs() }, useDisclosure: makeUseDisclosure(false) }],
  ['preparing 无 args', { phase: 'preparing', block: {}, useDisclosure: makeUseDisclosure(false) }],
  ['args 抛错的惰性视图', {
    phase: 'result',
    block: { isError: false, meta, args: { text() { throw new Error('incomplete json') }, value() { throw new Error('incomplete json') } } },
    useDisclosure: makeUseDisclosure(false),
  }],
  ['没有注入 useDisclosure（走 useState 兜底）', { phase: 'result', block: { isError: false, args: fakeArgs(), meta } }],
  // 注入存在但返回值不合约：必须回落到内部 useState，而不是崩掉
  ['注入返回空对象（走 useState 兜底）', {
    phase: 'result', block: { isError: false, args: fakeArgs(), meta },
    useDisclosure: () => ({}),
  }],
  ['注入返回 null（走 useState 兜底）', {
    phase: 'result', block: { isError: false, args: fakeArgs(), meta },
    useDisclosure: () => null,
  }],
  ['注入函数本身抛错时不崩', {
    phase: 'result', block: { isError: false, args: fakeArgs(), meta },
    useDisclosure: () => { throw new Error('disclosure unavailable') },
  }],
  ['meta 形状异常', {
    phase: 'result',
    block: { isError: false, args: fakeArgs(), meta: { kind: 'relay', rounds: 'x', rounds_detail: 'nope', issues: 5 } },
    useDisclosure: makeUseDisclosure(true),
  }],
]

for (const [label, props] of cases) {
  try {
    render(React.createElement(RelayView, props))
    console.log(`ok   ${label}`)
  } catch (error) {
    console.error(`FAIL ${label}: ${error && error.stack ? error.stack : error}`)
    process.exitCode = 1
  }
}

// ---- 工作流标签页 ------------------------------------------------------------
/** 造一个最小的 Chat snapshot：order + nodes.get(key)。 */
function makeChatSnapshot(nodesByKey) {
  const order = Object.keys(nodesByKey)
  return {
    order,
    nodes: { get: (key) => nodesByKey[key] },
  }
}

function fakeUseChat(snapshot) {
  return (selector) => selector(snapshot)
}

const relayCallNode = {
  key: 'tool-1',
  kind: 'tool-call',
  anchorSeq: 10,
  data: { root: { kind: 'tool-result', callId: 'call-1', name: 'relay', time: Date.UTC(2026, 11, 4, 8, 30), isError: false, args: fakeArgs(), meta } },
}

const relayRunningNode = {
  key: 'tool-2',
  kind: 'tool-call',
  anchorSeq: 20,
  data: { root: { callId: 'call-2', name: 'relay', turn: 1, step: 1, time: Date.UTC(2026, 11, 4, 8, 35), subCalls: [], args: fakeArgs() } },
}

const otherToolNode = {
  key: 'tool-3',
  kind: 'tool-call',
  anchorSeq: 30,
  data: { root: { kind: 'tool-result', callId: 'call-3', name: 'bash', isError: false, args: {} } },
}

const workflowCases = [
  ['空会话', makeChatSnapshot({})],
  ['一次完成的 relay', makeChatSnapshot({ 'tool-1': relayCallNode })],
  ['完成 + 运行中 + 其它工具', makeChatSnapshot({ 'tool-1': relayCallNode, 'tool-2': relayRunningNode, 'tool-3': otherToolNode })],
  ['没有注入 useChat', undefined],
  ['useChat 返回坏数据', (selector) => selector({ order: 'nope', nodes: null })],
]

for (const [label, useChat] of workflowCases) {
  try {
    render(React.createElement(WorkflowView, { useChat, sessionId: 's1' }))
    console.log(`ok   工作流 / ${label}`)
  } catch (error) {
    console.error(`FAIL 工作流 / ${label}: ${error && error.stack ? error.stack : error}`)
    process.exitCode = 1
  }
}

// 工作流第一级：全部子模型调用（每轮一条），不再是一行一次 relay
hookCursor = 0
hookState.length = 0
const workflowTree = expand(WorkflowView({ useChat: fakeUseChat(makeChatSnapshot({ 'tool-1': relayCallNode })), sessionId: 's1' }))
const workflowFlat = JSON.stringify(workflowTree, (key, value) => (typeof value === 'function' ? undefined : value))
for (const expected of [
  '子模型调用',
  '2 个子模型 · 1 次 relay 派活 · 1 次通过',
  '第 1 轮', '第 2 轮',
  'minimax-m4', 'deepseek-v4.1-flash',
  '在 relay-e2e 下创建 card-demo.txt',
]) {
  if (!workflowFlat.includes(expected)) {
    console.error(`FAIL 子模型调用列表缺少文案: ${expected}`)
    process.exitCode = 1
  }
}

// 空态文案
const emptyTree = expand(WorkflowView({ useChat: fakeUseChat(makeChatSnapshot({})), sessionId: 's1' }))
const emptyFlat = JSON.stringify(emptyTree, (key, value) => (typeof value === 'function' ? undefined : value))
if (!emptyFlat.includes('本会话还没有子模型调用')) {
  console.error('FAIL 子模型调用空态缺少文案')
  process.exitCode = 1
}

{
  const root = { ...relayCallNode.data.root, meta: { kind: 'relay', stopped: 'relay-not-used', passed: false, rounds: 0, rounds_detail: [] } }
  assert.equal(RelayView({ phase: 'result', block: root, useDisclosure: makeUseDisclosure(true) }), null)
  const snapshot = makeChatSnapshot({ skip: { ...relayCallNode, data: { root } } })
  assert.ok(JSON.stringify(expand(WorkflowView({ useChat: fakeUseChat(snapshot), sessionId: 's1' }))).includes('本会话还没有子模型调用'))
}

// ---- 文案检查：展开态里必须有轮次与 issue ------------------------------------
/** 把树完全展开成静态结构（函数组件全部求值），再序列化成字符串。 */
function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') {
    hookCursor = 0
    hookState.length = 0
    const out = node.type({ ...node.props, children: node.children.length === 1 ? node.children[0] : node.children })
    return expand(out)
  }
  return { type: node.type, props: node.props, children: node.children.map(expand) }
}

hookCursor = 0
hookState.length = 0
const tree = expand(RelayView({ phase: 'result', block: { isError: false, args: fakeArgs(), meta }, useDisclosure: makeUseDisclosure(true) }))
const flat = JSON.stringify(tree, (key, value) => (typeof value === 'function' ? undefined : value))
for (const expected of [
  '轮次时间线', '第 1 轮', '驳回', '82 分', '阻断', '第 4 条与第 5 条冲突', 'relay-e2e/card-demo.txt', '最终结论',
  '👤 人工节点', '确认清单：已过目', '连续驳回才问', '已问你 1 次',
  '验收：reviewer 子代理挑刺', '你选择「只在连续驳回时问」', '必须给出两句话的技术说明',
]) {
  if (!flat.includes(expected)) {
    console.error(`FAIL 展开态缺少文案: ${expected}`)
    process.exitCode = 1
  }
}

// ---- 人工节点徽标文案：每种 stopped 都要有人话，不能露出英文原串 -------------
const STOP_TEXT = {
  approved: '审核通过',
  'human-accepted': '你已接收',
  'human-stopped': '按你要求停下',
  'handoff-to-caller': '主模型接手',
  'plugin-reloaded': '插件重载，未审核',
  declined: '未动手',
  'max-rounds': '轮次用尽',
  'no-progress': '连续无进展',
  aborted: '已中断',
  'subtask-failed': '分片未全部通过',
  'integration-rejected': '集成审核未通过',
  'scope-violation': '存在范围外改动',
}
for (const [stopped, text] of Object.entries(STOP_TEXT)) {
  hookCursor = 0
  hookState.length = 0
  const one = expand(RelayView({
    phase: 'result',
    block: { isError: false, args: fakeArgs(), meta: { ...meta, stopped } },
    useDisclosure: makeUseDisclosure(true),
  }))
  const flatOne = JSON.stringify(one, (key, value) => (typeof value === 'function' ? undefined : value))
  if (!flatOne.includes(text)) {
    console.error(`FAIL stopped=${stopped} 没有显示「${text}」`)
    process.exitCode = 1
  }
}

// ---- 没有 human 的旧结果必须照常渲染（向后兼容）----------------------------
{
  const legacy = JSON.parse(JSON.stringify(meta))
  delete legacy.human
  hookCursor = 0
  hookState.length = 0
  const treeLegacy = expand(RelayView({
    phase: 'result',
    block: { isError: false, args: fakeArgs(), meta: legacy },
    useDisclosure: makeUseDisclosure(true),
  }))
  const flatLegacy = JSON.stringify(treeLegacy, (key, value) => (typeof value === 'function' ? undefined : value))
  if (flatLegacy.includes('👤 人工节点')) {
    console.error('FAIL 没有 human 字段时仍然渲染了人工节点')
    process.exitCode = 1
  }
  if (!flatLegacy.includes('轮次时间线')) {
    console.error('FAIL 没有 human 字段时把轮次时间线也弄丢了')
    process.exitCode = 1
  }
}

// ---- 工作流页：卡片式列表，点开看逐轮实际情况 -------------------------------
{
  hookCursor = 0
  hookState.length = 0
  const wf = expand(WorkflowView({ useChat: fakeUseChat(makeChatSnapshot({ 'tool-1': relayCallNode })), sessionId: 's1' }))
  const wfFlat = JSON.stringify(wf, (key, value) => (typeof value === 'function' ? undefined : value))
  for (const expected of [
    '个子模型', '点击任意一条展开这一轮的全部情况',
  ]) {
    if (!wfFlat.includes(expected)) {
      console.error(`FAIL 子模型调用页缺少文案: ${expected}`)
      process.exitCode = 1
    }
  }
}

// ---- 每轮卡片：展开后必须看到当轮模型与执行者报告 ---------------------------
{
  const roundRow = (row, index, expanded) => {
    hookCursor = 0
    hookState.length = 0
    // 直接调用 RoundRow 拿树：它内部用 useOpenState，靠桩注入展开态
    return expand(RelayView({
      phase: 'result',
      block: {
        isError: false,
        args: fakeArgs(),
        meta: { ...meta, rounds_detail: [row] },
      },
      useDisclosure: makeUseDisclosure(expanded),
    }))
  }
  const firstRound = meta.rounds_detail[0]
  const flatRound = JSON.stringify(roundRow(firstRound, 0, true), (key, value) => (typeof value === 'function' ? undefined : value))
  for (const expected of [
    '执行者本轮报告', firstRound.report, firstRound.workerRoute, firstRound.reviewerRoute,
  ]) {
    if (!flatRound.includes(expected)) {
      console.error(`FAIL 轮次卡片缺少: ${expected}`)
      process.exitCode = 1
    }
  }
  // 没有 report 字段的旧数据不得崩，也不该出现「执行者本轮报告」标题
  const legacyRound = { round: 1, passed: false, summary: '旧数据', changeCount: 0, issues: [], files: [] }
  const flatLegacyRound = JSON.stringify(roundRow(legacyRound, 0, true), (key, value) => (typeof value === 'function' ? undefined : value))
  if (flatLegacyRound.includes('执行者本轮报告')) {
    console.error('FAIL 旧轮次数据不应渲染报告标题')
    process.exitCode = 1
  }
  // 结构化验证记录：展开轮次要能看到命令、退出码与原始输出
  const verifiedRound = {
    ...firstRound,
    verification: { status: 'ok', commands: [{ command: 'npm test', exit_code: 0, output: '12 passed' }], notes: '全部通过' },
  }
  const flatVerified = JSON.stringify(roundRow(verifiedRound, 0, true), (key, value) => (typeof value === 'function' ? undefined : value))
  for (const expected of ['验证命令', 'npm test', '退出码 0', '12 passed', '全部通过']) {
    if (!flatVerified.includes(expected)) {
      console.error(`FAIL 轮次验证记录缺少: ${expected}`)
      process.exitCode = 1
    }
  }
  const invalidRound = { ...firstRound, verification: { status: 'invalid', commands: [], error: '不是合法 JSON' } }
  const flatInvalid = JSON.stringify(roundRow(invalidRound, 0, true), (key, value) => (typeof value === 'function' ? undefined : value))
  if (!flatInvalid.includes('格式非法') || !flatInvalid.includes('不是合法 JSON')) {
    console.error('FAIL 非法验证记录应展示错误')
    process.exitCode = 1
  }
}

// ---- 点开一条子模型调用，必须看到这一轮的报告与审核结论 ---------------------
{
  hookCursor = 0
  hookState.length = 0
  // 先渲染 WorkflowView 拿到 run 列表，再直接调用 SubagentRun 展开态
  const wfNode = WorkflowView({ useChat: fakeUseChat(makeChatSnapshot({ 'tool-1': relayCallNode })), sessionId: 's1' })
  const runs = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node !== 'object') return
    if (node.type !== undefined && node.type.name === 'SubagentRun') { runs.push(node.props.run); return }
    if (Array.isArray(node.children)) { for (const child of node.children) walk(child) }
  }
  walk(wfNode)
  if (runs.length !== 2) {
    console.error(`FAIL 期望 2 条子模型调用，实际 ${runs.length}`)
    process.exitCode = 1
  } else {
    const expandedFlat = JSON.stringify(
      expand(RelayView({
        phase: 'result',
        block: { isError: false, args: fakeArgs(), meta: { ...meta, rounds_detail: [runs[0].row] } },
        useDisclosure: makeUseDisclosure(true),
      })),
      (key, value) => (typeof value === 'function' ? undefined : value),
    )
    for (const expected of ['执行者本轮报告', 'minimax-m4', '第 1 轮报告']) {
      if (!expandedFlat.includes(expected)) {
        console.error(`FAIL 子模型调用详情缺少: ${expected}`)
        process.exitCode = 1
      }
    }
  }
}

// ---- 全部子模型：subagentCatalog 里非 relay 的子代理也必须列出来 -------------
{
  // 造一个 sessions 快照：根会话 s1 下有两个子代理，
  // 一个是 relay 的第 1 轮，一个是主模型用 subagent 工具派的后端 builder。
  const sessionsSnapshot = {
    projectionsBySession: {
      s1: {
        values: {
          subagentCatalog: [
            { id: 'agent-1', label: 'minimax-m4 · relay 第1轮', mode: 'continuable', name: 'agent-1' },
            { id: 'backend-builder', label: 'Build FastAPI backend', mode: 'continuable', name: 'backend-builder' },
          ],
        },
      },
    },
    byId: {
      'agent-1': { running: false, title: 'relay worker' },
      'backend-builder': { running: true, title: '后端构建' },
    },
  }
  const useSessions = (selector) => selector(sessionsSnapshot)
  hookCursor = 0
  hookState.length = 0
  const treeAll = expand(WorkflowView({
    useChat: fakeUseChat(makeChatSnapshot({ 'tool-1': relayCallNode })),
    useSessions,
    sessionId: 's1',
  }))
  const flatAll = JSON.stringify(treeAll, (key, value) => (typeof value === 'function' ? undefined : value))
  for (const expected of [
    'minimax-m4',              // relay 轮次对上了子代理
    'Build FastAPI backend',   // 非 relay 的子代理也在列表里
    '个子模型',
  ]) {
    if (!flatAll.includes(expected)) {
      console.error(`FAIL 全部子模型列表缺少: ${expected}`)
      process.exitCode = 1
    }
  }
  // 运行中的子代理要有标记
  if (!flatAll.includes('运行中')) {
    console.error('FAIL 运行中的子代理没有标出来')
    process.exitCode = 1
  }
}

// ---- 后台维护类子代理（Idle review）默认不显示，但可切换出来 -----------------
{
  const noisySessions = {
    projectionsBySession: {
      s1: {
        values: {
          subagentCatalog: [
            { id: 'agent-1', label: 'minimax-m4 · relay 第1轮', mode: 'continuable' },
            { id: 'idle-1', label: 'Idle review', mode: 'continuable' },
            { id: 'idle-2', label: 'Idle review', mode: 'continuable' },
            { id: 'idle-3', label: 'Idle review', mode: 'continuable' },
          ],
        },
      },
    },
    byId: { 'agent-1': { running: false }, 'idle-1': { running: false }, 'idle-2': { running: false }, 'idle-3': { running: false } },
  }
  hookCursor = 0
  hookState.length = 0
  const treeNoisy = expand(WorkflowView({
    useChat: fakeUseChat(makeChatSnapshot({ 'tool-1': relayCallNode })),
    useSessions: (selector) => selector(noisySessions),
    sessionId: 's1',
  }))
  const flatNoisy = JSON.stringify(treeNoisy, (key, value) => (typeof value === 'function' ? undefined : value))
  if (flatNoisy.includes('Idle review')) {
    console.error('FAIL Idle review 默认不应出现在列表里')
    process.exitCode = 1
  }
  if (!flatNoisy.includes('另有 3 条后台任务')) {
    console.error('FAIL 应该提示有多少条后台任务被折叠')
    process.exitCode = 1
  }
  if (!flatNoisy.includes('minimax-m4')) {
    console.error('FAIL 正常的 relay 子代理被误过滤了')
    process.exitCode = 1
  }
}

// ---- 同 label 撞名：两次派活都用 GLM-5.3-Flash 第1轮，必须各自匹配上 ---------
{
  // 两次 relay 调用，worker 都是 glm-5.3-flash，都只有第 1 轮。
  const callA = {
    key: 'tool-a', kind: 'tool-call', anchorSeq: 10,
    data: {
      root: {
        kind: 'tool-result', callId: 'call-a', name: 'relay', isError: false,
        time: Date.UTC(2026, 11, 7, 8, 0), args: fakeArgs(),
        meta: {
          ...meta, rounds: 1, passed: true,
          worker: 'ql/glm-5.3-flash', reviewer: 'yg/gpt-5.6-sol',
          rounds_detail: [{
            round: 1, passed: true, score: 90, summary: '第一次通过', changeCount: 5,
            issues: [], files: ['a.ts', 'b.ts'], workerRoute: 'ql/glm-5.3-flash', reviewerRoute: 'yg/gpt-5.6-sol', report: '第一次的报告',
          }],
        },
      },
    },
  }
  const callB = {
    key: 'tool-b', kind: 'tool-call', anchorSeq: 20,
    data: {
      root: {
        kind: 'tool-result', callId: 'call-b', name: 'relay', isError: false,
        time: Date.UTC(2026, 11, 7, 9, 0), args: fakeArgs(),
        meta: {
          ...meta, rounds: 1, passed: true,
          worker: 'ql/glm-5.3-flash', reviewer: 'yg/gpt-5.6-sol',
          rounds_detail: [{
            round: 1, passed: true, score: 95, summary: '第二次通过', changeCount: 7,
            issues: [], files: ['c.ts'], workerRoute: 'ql/glm-5.3-flash', reviewerRoute: 'yg/gpt-5.6-sol', report: '第二次的报告',
          }],
        },
      },
    },
  }
  const label = 'glm-5.3-flash · relay 第1轮'
  const sessions = {
    projectionsBySession: {
      s1: {
        values: {
          subagentCatalog: [
            { id: 'sub-a', label, mode: 'continuable' },
            { id: 'sub-b', label, mode: 'continuable' },
          ],
        },
      },
    },
    byId: { 'sub-a': { running: false }, 'sub-b': { running: false } },
  }
  hookCursor = 0
  hookState.length = 0
  const tree = expand(WorkflowView({
    useChat: fakeUseChat(makeChatSnapshot({ 'tool-a': callA, 'tool-b': callB })),
    useSessions: (selector) => selector(sessions),
    sessionId: 's1',
  }))
  const flat = JSON.stringify(tree, (key, value) => (typeof value === 'function' ? undefined : value))
  // 两条都要匹配上各自的轮次数据，不能因为 label 相同就丢掉第二条
  if (!flat.includes('5 个文件') || !flat.includes('7 个文件')) {
    console.error('FAIL 同 label 撞名时第二条没匹配上（应分别显示 5 个文件与 7 个文件）')
    process.exitCode = 1
  }
  if (flat.includes('无审核记录')) {
    console.error('FAIL 同 label 撞名时不该出现「无审核记录」')
    process.exitCode = 1
  }
}

// ---- 并行分片工作流：分片 id、分片任务和集成审核分别显示 -----------------
{
  const parallelMeta = {
    ...meta,
    rounds: 3,
    passed: true,
    worker: 'p/m',
    reviewer: 'q/r',
    subtaskTasks: { backend: '实现后端接口', frontend: '接入前端表单' },
    rounds_detail: [
      { round: 1, subtaskId: 'backend', passed: true, score: 95, summary: '后端通过', changeCount: 1, issues: [], files: ['src/server/a.js'], workerRoute: 'p/m', reviewerRoute: 'q/r', report: '后端报告' },
      { round: 1, subtaskId: 'frontend', passed: true, score: 95, summary: '前端通过', changeCount: 1, issues: [], files: ['src/client/b.js'], workerRoute: 'p/m', reviewerRoute: 'q/r', report: '前端报告' },
      { round: 1, subtaskId: 'integration', passed: true, score: 90, summary: '集成通过', changeCount: 2, issues: [], files: ['src/server/a.js', 'src/client/b.js'], workerRoute: 'p/m', reviewerRoute: 'q/r', report: '集成报告' },
    ],
  }
  const parallelNode = {
    key: 'tool-parallel', kind: 'tool-call', anchorSeq: 30,
    data: {
      root: {
        kind: 'tool-result', callId: 'call-parallel', name: 'relay', isError: false,
        time: Date.UTC(2026, 11, 8, 8, 0), args: fakeArgs(), meta: parallelMeta,
      },
    },
  }
  const parallelSessions = {
    projectionsBySession: {
      s1: {
        values: {
          subagentCatalog: [
            { id: 'sub-backend', label: 'm · relay 分片backend 第1轮', mode: 'continuable' },
            { id: 'sub-frontend', label: 'm · relay 分片frontend 第1轮', mode: 'continuable' },
          ],
        },
      },
    },
    byId: { 'sub-backend': { running: false }, 'sub-frontend': { running: false } },
  }
  hookCursor = 0
  hookState.length = 0
  const treeParallel = expand(WorkflowView({
    useChat: fakeUseChat(makeChatSnapshot({ 'tool-parallel': parallelNode })),
    useSessions: (selector) => selector(parallelSessions),
    sessionId: 's1',
  }))
  const flatParallel = JSON.stringify(treeParallel, (key, value) => (typeof value === 'function' ? undefined : value))
  for (const expected of ['分片 backend · 第 1 轮', '分片 frontend · 第 1 轮', '最终集成审核', '实现后端接口', '接入前端表单']) {
    if (!flatParallel.includes(expected)) {
      console.error(`FAIL 并行分片工作流缺少: ${expected}`)
      process.exitCode = 1
    }
  }
  if (flatParallel.includes('无审核记录')) {
    console.error('FAIL 并行分片子代理标签应匹配，不应出现无审核记录')
    process.exitCode = 1
  }
}

// ---- 会话隔离：绝不能显示其它会话的子模型调用 -------------------------------
{
  // s1 是当前会话，s2 是另一个会话。
  const isolated = {
    projectionsBySession: {
      s1: {
        values: {
          subagentCatalog: [
            { id: 'mine-1', label: 'minimax-m4 · relay 第1轮', mode: 'continuable' },
          ],
        },
      },
      s2: {
        values: {
          subagentCatalog: [
            { id: 'foreign-1', label: 'Build FastAPI backend', mode: 'continuable' },
            { id: 'foreign-2', label: 'review-asset2', mode: 'continuable' },
          ],
        },
      },
    },
    byId: {
      'mine-1': { running: false },
      'foreign-1': { running: false },
      'foreign-2': { running: false },
    },
  }
  hookCursor = 0
  hookState.length = 0
  const treeIso = expand(WorkflowView({
    useChat: fakeUseChat(makeChatSnapshot({ 'tool-1': relayCallNode })),
    useSessions: (selector) => selector(isolated),
    sessionId: 's1',
  }))
  const flatIso = JSON.stringify(treeIso, (key, value) => (typeof value === 'function' ? undefined : value))
  if (flatIso.includes('Build FastAPI backend') || flatIso.includes('review-asset2')) {
    console.error('FAIL 会话隔离失效：显示了其它会话（s2）的子模型调用')
    process.exitCode = 1
  }
  if (!flatIso.includes('minimax-m4')) {
    console.error('FAIL 会话隔离过度：当前会话（s1）自己的子模型调用没显示')
    process.exitCode = 1
  }
}

// ---- 发给子代理的消息内容必须可见（send_message 的正文） -------------------
{
  const sendNode = {
    key: 'tool-send',
    kind: 'tool-call',
    anchorSeq: 15,
    data: {
      root: {
        kind: 'tool-result', callId: 'call-send', name: 'send_message', isError: false,
        time: Date.UTC(2026, 11, 7, 8, 10),
        args: {
          text: (key) => (key === 'agent' ? 'backend-builder' : key === 'message' ? '请补充 FastAPI 的鉴权中间件，并给出 curl 证据。' : undefined),
          value: () => undefined,
        },
      },
    },
  }
  const sessions = {
    projectionsBySession: {
      s1: {
        values: {
          subagentCatalog: [
            { id: 'backend-builder', name: 'backend-builder', label: 'Build FastAPI backend', mode: 'continuable' },
          ],
        },
      },
    },
    byId: { 'backend-builder': { running: false } },
  }
  hookCursor = 0
  hookState.length = 0
  const treeMsg = expand(WorkflowView({
    useChat: fakeUseChat(makeChatSnapshot({ 'tool-send': sendNode })),
    useSessions: (selector) => selector(sessions),
    sessionId: 's1',
  }))
  const flatMsg = JSON.stringify(treeMsg, (key, value) => (typeof value === 'function' ? undefined : value))
  // 列表默认折叠，所以消息正文要到展开态才会出现；这里先验证子代理行存在，
  // 再直接展开该行验证正文。
  if (!flatMsg.includes('Build FastAPI backend')) {
    console.error('FAIL send_message 目标子代理没出现在列表里')
    process.exitCode = 1
  }
}

// ---- 发给子代理的消息正文：展开后必须显示 -----------------------------------
{
  const SubagentRun = plugin.exports.__components.SubagentRun
  const messages = [{
    key: 'k1', tool: 'send_message', agent: 'backend-builder',
    message: '请补充 FastAPI 的鉴权中间件，并给出 curl 证据。', time: '08:10:00',
  }]
  const run = {
    key: 'sub-backend-builder', callKey: '', callIndex: 0, round: 0,
    task: 'Build FastAPI backend', time: '', root: undefined, row: undefined,
    label: 'Build FastAPI backend', sessionId: 'backend-builder',
    workerRoute: '', reviewerRoute: '', modelName: 'Build FastAPI backend',
    running: false, failed: false, entry: { id: 'backend-builder', name: 'backend-builder' },
  }
  hookCursor = 0
  hookState.length = 0
  const flatRun = JSON.stringify(
    expand(SubagentRun({ run, index: 0, open: true, onToggle: () => {}, messages })),
    (key, value) => (typeof value === 'function' ? undefined : value),
  )
  for (const expected of ['发给它的消息（1）', 'send_message', '请补充 FastAPI 的鉴权中间件']) {
    if (!flatRun.includes(expected)) {
      console.error(`FAIL 展开后看不到消息内容: ${expected}`)
      process.exitCode = 1
    }
  }

  // 没有消息时不该出现这个区块
  hookCursor = 0
  hookState.length = 0
  const flatNoMsg = JSON.stringify(
    expand(SubagentRun({ run, index: 0, open: true, onToggle: () => {}, messages: [] })),
    (key, value) => (typeof value === 'function' ? undefined : value),
  )
  if (flatNoMsg.includes('发给它的消息')) {
    console.error('FAIL 没有消息时不该渲染「发给它的消息」区块')
    process.exitCode = 1
  }
}

// ---- 运行中的状态颜色必须是绿色（success），不能是灰（idle） -----------------
{
  const SubagentRun = plugin.exports.__components.SubagentRun
  const runningRun = {
    key: 'sub-running', callKey: '', callIndex: 0, round: 0,
    task: '正在跑的任务', time: '', root: undefined, row: undefined,
    label: '', sessionId: 'x', workerRoute: '', reviewerRoute: '',
    modelName: 'glm-5.3-flash', running: true, failed: false, entry: undefined,
  }
  hookCursor = 0
  hookState.length = 0
  const treeRun = SubagentRun({ run: runningRun, index: 0, open: false, onToggle: () => {}, messages: [] })
  const flatRunString = JSON.stringify(treeRun, (key, value) => (typeof value === 'function' ? undefined : value))
  if (!flatRunString.includes('var(--dsw-alias-state-success-primary)')) {
    console.error('FAIL 运行中没用绿色（success token）')
    process.exitCode = 1
  }
  if (flatRunString.includes('var(--dsw-alias-state-idle-primary)')) {
    console.error('FAIL 运行中不该用灰色（idle token）')
    process.exitCode = 1
  }
}

// ---- human 形状异常不得崩 ---------------------------------------------------
for (const [label, human] of [
  ['human 为 null', null],
  ['human 为字符串', 'oops'],
  ['human 是空对象', {}],
  ['human.roadmap 不是数组', { available: true, roadmap: 'x', notes: 5 }],
]) {
  try {
    hookCursor = 0
    hookState.length = 0
    expand(RelayView({
      phase: 'result',
      block: { isError: false, args: fakeArgs(), meta: { ...meta, human } },
      useDisclosure: makeUseDisclosure(true),
    }))
  } catch (error) {
    console.error(`FAIL ${label}: ${error && error.message}`)
    process.exitCode = 1
  }
}

// 历史未加载完整时不可报告整个会话为空，并可直接调用宿主历史加载入口。
{
  hookCursor = 0
  hookState.length = 0
  let loaded = false
  const tree = WorkflowView({
    sessionId: 'paged',
    useSession: selector => selector({ hasMore: true, loadingOlder: false }),
    loadWorkflowHistory: async () => { loaded = true },
  })
  const flat = JSON.stringify(tree)
  assert(flat.includes('当前已加载'))
  assert(flat.includes('已加载范围内没有子模型调用'))
  assert(!flat.includes('本会话还没有子模型调用'))
  function findLoad(node) {
    if (!node || typeof node !== 'object') return undefined
    if (node.type === 'button' && node.children?.includes('加载全部历史')) return node
    for (const child of node.children ?? []) {
      const found = findLoad(child)
      if (found) return found
    }
  }
  await findLoad(tree).props.onClick()
  assert.equal(loaded, true)
}

if (process.exitCode !== 1) console.log('CARD SMOKE OK')
