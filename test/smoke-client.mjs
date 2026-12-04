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
assert.deepStrictEqual(plugin.exports.inject, ['slots'])
assert.strictEqual(typeof plugin.exports.apply, 'function')

// ---- 注册检查 --------------------------------------------------------------
const registrations = []
plugin.exports.apply({
  slots: {
    inject(name, callback) {
      assert.ok(name === 'tool.call.toolview' || name === 'conversation.view', `unexpected slot: ${name}`)
      callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
})

const toolview = registrations.find((entry) => entry.options.name === 'tool.call.toolview')
const view = registrations.find((entry) => entry.options.name === 'conversation.view')

assert.ok(toolview, '没有注册 tool.call.toolview')
assert.deepStrictEqual(toolview.options, { name: 'tool.call.toolview', key: 'relay' })
const RelayView = toolview.component
assert.strictEqual(typeof RelayView, 'function')

assert.ok(view, '没有注册 conversation.view')
assert.deepStrictEqual(view.options, { name: 'conversation.view', id: 'relay', order: 20, label: view.options.label })
assert.strictEqual(view.options.label(), '工作流')
const WorkflowView = view.component
assert.strictEqual(typeof WorkflowView, 'function')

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
    },
    {
      round: 2,
      passed: true,
      score: 100,
      summary: '已修复。',
      changeCount: 3,
      issues: [],
      files: ['relay-e2e/card-demo.txt'],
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

// 工作流展开态文案
hookCursor = 0
hookState.length = 0
const workflowTree = expand(WorkflowView({ useChat: fakeUseChat(makeChatSnapshot({ 'tool-1': relayCallNode })), sessionId: 's1' }))
const workflowFlat = JSON.stringify(workflowTree, (key, value) => (typeof value === 'function' ? undefined : value))
for (const expected of ['工作流', '共 1 次派活 · 1 次通过', '2 轮通过', '在 relay-e2e 下创建 card-demo.txt', 'workbuddy/deepseek-v4.1-flash → yg/gpt-5.6-sol']) {
  if (!workflowFlat.includes(expected)) {
    console.error(`FAIL 工作流缺少文案: ${expected}`)
    process.exitCode = 1
  }
}

// 空态文案
const emptyTree = expand(WorkflowView({ useChat: fakeUseChat(makeChatSnapshot({})), sessionId: 's1' }))
const emptyFlat = JSON.stringify(emptyTree, (key, value) => (typeof value === 'function' ? undefined : value))
if (!emptyFlat.includes('本会话还没有 relay 调用')) {
  console.error('FAIL 工作流空态缺少文案')
  process.exitCode = 1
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

// ---- 人工节点徽标文案：七种 stopped 都要有人话 -----------------------------
const STOP_TEXT = {
  approved: '审核通过',
  'human-accepted': '你已接收',
  'human-stopped': '按你要求停下',
  declined: '未动手',
  'max-rounds': '轮次用尽',
  'no-progress': '连续无进展',
  aborted: '已中断',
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

if (process.exitCode !== 1) console.log('CARD SMOKE OK')
