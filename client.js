/**
 * dsh-relay 的浏览器半边：把 relay 工具调用渲染成一张工作流卡片。
 *
 * 挂载点：内置 keyed slot `tool.call.toolview`，key 必须等于工具名（默认 `relay`）。
 * 数据来源：Host 半边 `output.presentationMeta` 写进会话日志的 `meta`，
 * 经 `tool/result` 事件持久化后由客户端 `ToolResultNode.meta` 取出。
 *
 * 约束（见 dsh-doc/references/ui-plugin.md）：
 * - 不 require 任何 @deepseek-ai/dsh-client-* 包，只用平台 seed 的 `react`；
 * - 不用 JSX（浏览器侧无转译），一律 React.createElement；
 * - 颜色全部走 `--dsw-alias-*` 主题变量，不硬编码色值。
 */

window.__ModuleLoader__.load({
  id: 'dsh-relay',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const TOOLVIEW = 'tool.call.toolview'
    const VIEW = 'conversation.view'
    const KEY = 'relay'
    /** 标签栏位置：轨迹是 10、上下文(billion-context) 是 30，工作流插在两者之间。 */
    const VIEW_ORDER = 20

    const C = {
      text: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      border: 'var(--dsw-alias-border-l1)',
      borderSoft: 'var(--dsw-alias-border-l2)',
      ok: 'var(--dsw-alias-state-success-primary)',
      bad: 'var(--dsw-alias-state-error-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
      bg: 'var(--dsw-alias-bg-layer-1)',
      bgSoft: 'var(--dsw-alias-bg-layer-2)',
    }

    const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

    const SEVERITY_LABEL = { blocker: '阻断', major: '重要', minor: '次要' }

    const STOP_LABEL = {
      approved: '审核通过',
      'human-accepted': '你已接收',
      'human-stopped': '按你要求停下',
      declined: '未动手',
      'max-rounds': '轮次用尽',
      'no-progress': '连续无进展',
      aborted: '已中断',
    }

    /** 安全取字符串。 */
    function str(value, fallback) {
      return typeof value === 'string' && value.length > 0 ? value : (fallback === undefined ? '' : fallback)
    }

    /** 安全取数字。 */
    function num(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    }

    /** 单行化并截断，卡片里不显示换行。 */
    function oneLine(text, limit) {
      const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
      return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
    }

    /**
     * 从 ToolArgs（PartialArguments）惰性视图里取一个字符串参数。
     * 只在 start/result 阶段有值；preparing 阶段可能还没有。
     */
    function argText(args, key) {
      if (args === undefined || args === null || typeof args !== 'object') return ''
      try {
        if (typeof args.text === 'function') {
          const value = args.text(key)
          if (typeof value === 'string') return value
        }
      } catch {
        // PartialArguments 在流式不完整时会抛，忽略即可。
      }
      try {
        if (typeof args.value === 'function') {
          const value = args.value(key)
          if (typeof value === 'string') return value
        }
      } catch {
        // 同上。
      }
      return ''
    }

    /** 取 relay 卡片需要的那两个长参数。 */
    function readArgs(block) {
      const args = block && block.args
      return { task: argText(args, 'task'), acceptance: argText(args, 'acceptance') }
    }

    /**
     * 平台通过 props 注入的 useDisclosure。
     * 万一某个版本没注入，退化成组件内部 useState，避免整张卡片抛错让 slot entry 崩掉。
     */
    function useOpenState(props) {
      const injected = props && props.useDisclosure
      if (typeof injected === 'function') {
        const state = injected()
        if (state && typeof state.toggle === 'function') return state
      }
      const [expanded, setExpanded] = React.useState(false)
      return {
        expanded,
        setExpanded,
        toggle: () => setExpanded((open) => !open),
      }
    }

    /** 取出 Host 写进 meta 的卡片数据。 */
    function readMeta(block) {
      const meta = block && block.meta
      if (meta === undefined || meta === null || typeof meta !== 'object') return undefined
      return meta.kind === 'relay' ? meta : undefined
    }

    function Chevron(props) {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 12,
          height: 12,
          'aria-hidden': true,
          style: {
            flex: '0 0 auto',
            opacity: 0.6,
            transform: props.open ? 'rotate(90deg)' : 'none',
            transition: 'transform 120ms ease',
          },
        },
        h('path', {
          d: 'M6 3.5 10.5 8 6 12.5',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function RelayIcon(props) {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 13,
          height: 13,
          'aria-hidden': true,
          style: { flex: '0 0 auto', color: props.color },
        },
        h('path', {
          d: 'M2 5h8.5M8.5 2.5 11 5 8.5 7.5M14 11H5.5M7.5 8.5 5 11l2.5 2.5',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function Badge(props) {
      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            padding: '1px 7px',
            borderRadius: 999,
            border: `1px solid ${props.borderColor || C.borderSoft}`,
            background: props.background || 'transparent',
            color: props.color || C.muted,
            fontSize: 11,
            lineHeight: '16px',
            whiteSpace: 'nowrap',
          },
        },
        props.children,
      )
    }

    /**
     * 人工节点：派发前的确认清单 + 连续驳回后的拍板。
     * 只读投影，没有人的操作按钮 —— 人在这里只回答过问题。
     */
    function HumanBlock(props) {
      const human = props.human
      if (human === undefined || human === null || typeof human !== 'object') return null
      const roadmap = Array.isArray(human.roadmap) ? human.roadmap : []
      const notes = Array.isArray(human.notes) ? human.notes : []
      const asked = num(human.decisions) || 0
      const confirmed = human.confirmed === true
      const modeText = { off: '不问，跑到底', always: '驳一次问一次', threshold: '连续驳回才问' }[str(human.mode)] || str(human.mode)
      if (roadmap.length === 0 && notes.length === 0 && !human.available) return null

      const label = confirmed ? '确认清单：已过目' : human.available === true ? '确认清单' : '人工节点'
      const summary = asked > 0 ? `已问你 ${asked} 次` : confirmed ? '' : ''

      return h(
        'div',
        {
          style: {
            border: `1px solid ${C.borderSoft}`,
            borderRadius: 6,
            padding: '6px 8px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' } },
          h('span', { style: { color: C.text, fontWeight: 600 } }, '👤 人工节点'),
          h(Badge, { color: confirmed ? C.ok : C.muted, borderColor: confirmed ? C.ok : C.borderSoft }, label),
          modeText.length > 0
            ? h(Badge, { color: C.muted, borderColor: C.borderSoft }, modeText)
            : null,
          summary.length > 0
            ? h('span', { style: { color: C.muted, fontSize: 11 } }, summary)
            : null,
        ),
        roadmap.length > 0
          ? h(
            'ul',
            { style: { margin: 0, padding: 0, listStyle: 'none', font: 'inherit' } },
            roadmap.map((step, index) => h(
              'li',
              {
                key: `step-${index}`,
                style: { display: 'flex', gap: 6, lineHeight: 1.6, color: C.muted, alignItems: 'baseline' },
              },
              h('span', { style: { flex: '0 0 auto', color: index === 0 ? C.ok : C.muted } }, index === 0 ? '●' : '○'),
              h('span', { style: { color: C.text } }, str(step)),
            )),
          )
          : null,
        str(human.acceptanceFinal)
          ? h(
            'div',
            { style: { color: C.muted, lineHeight: 1.6, fontSize: 11 } },
            h('span', { style: { color: C.text } }, '验收标准 '),
            h('span', { style: { fontFamily: MONO } }, str(human.acceptanceFinal)),
          )
          : null,
        notes.length > 0
          ? h(
            'div',
            { style: { color: C.muted, lineHeight: 1.6, fontFamily: MONO, fontSize: 11 } },
            notes.map((note, index) => h('div', { key: `note-${index}` }, `· ${str(note)}`)),
          )
          : null,
      )
    }

    /** 一轮的时间线节点。 */
    function RoundRow(props) {
      const row = props.row || {}
      const passed = row.passed === true
      const score = num(row.score)
      const changes = num(row.changeCount) || 0
      const issues = Array.isArray(row.issues) ? row.issues : []
      const files = Array.isArray(row.files) ? row.files : []
      const { expanded, toggle } = useOpenState(props)
      const expandable = issues.length > 0 || files.length > 0

      const head = h(
        'button',
        {
          type: 'button',
          onClick: expandable ? toggle : undefined,
          'aria-expanded': expandable ? expanded : undefined,
          style: {
            display: 'flex',
            alignItems: 'baseline',
            gap: 8,
            width: '100%',
            padding: '5px 0',
            border: 0,
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            textAlign: 'left',
            cursor: expandable ? 'pointer' : 'default',
          },
        },
        h('span', {
          style: {
            flex: '0 0 auto',
            width: 6,
            height: 6,
            borderRadius: 999,
            marginTop: 5,
            background: passed ? C.ok : C.bad,
          },
        }),
        h('span', { style: { flex: '0 0 auto', fontWeight: 600, color: C.text } }, `第 ${num(row.round) ?? props.index + 1} 轮`),
        h('span', { style: { flex: '0 0 auto', color: passed ? C.ok : C.bad } }, passed ? '通过' : '驳回'),
        score !== undefined
          ? h('span', { style: { flex: '0 0 auto', color: C.muted, fontFamily: MONO } }, `${score} 分`)
          : null,
        h(
          'span',
          { style: { flex: '1 1 auto', color: C.muted, textAlign: 'right', fontFamily: MONO, fontSize: 11 } },
          changes > 0 ? `改动 ${changes} 个文件` : '无文件改动',
        ),
        expandable ? h(Chevron, { open: expanded }) : null,
      )

      const body = expandable && expanded
        ? h(
          'div',
          { style: { padding: '2px 0 8px 14px' } },
          str(row.summary)
            ? h('div', { style: { color: C.muted, marginBottom: 6, lineHeight: 1.55 } }, str(row.summary))
            : null,
          issues.length > 0
            ? h(
              'ul',
              { style: { margin: 0, padding: 0, listStyle: 'none' } },
              issues.map((issue, index) => h(
                'li',
                {
                  key: `issue-${index}`,
                  style: {
                    display: 'flex',
                    gap: 6,
                    alignItems: 'baseline',
                    padding: '2px 0',
                    lineHeight: 1.55,
                  },
                },
                h(
                  Badge,
                  {
                    color: str(issue.severity) === 'blocker' ? C.bad : C.warn,
                    borderColor: str(issue.severity) === 'blocker' ? C.bad : C.warn,
                  },
                  SEVERITY_LABEL[str(issue.severity)] || str(issue.severity, '问题'),
                ),
                h(
                  'span',
                  { style: { color: C.text } },
                  str(issue.problem),
                  str(issue.hint)
                    ? h('span', { style: { color: C.muted } }, `　→ ${str(issue.hint)}`)
                    : null,
                ),
              )),
            )
            : null,
          files.length > 0
            ? h(
              'div',
              { style: { marginTop: 6, color: C.muted, fontFamily: MONO, fontSize: 11, lineHeight: 1.7 } },
              files.slice(0, 12).join('  ·  '),
              files.length > 12 ? `  …共 ${files.length} 个` : '',
            )
            : null,
        )
        : null

      return h('div', { style: { borderTop: `1px solid ${C.borderSoft}`, paddingTop: 2 } }, head, body)
    }

    /** 卡片主体。 */
    function RelayView(props) {
      const phase = props.phase
      const block = props.block
      const { expanded, toggle } = useOpenState(props)
      const args = readArgs(block)
      const meta = readMeta(block)
      const isError = block !== undefined && block !== null && block.isError === true

      const stopped = meta === undefined ? '' : str(meta.stopped)
      const passed = meta !== undefined && meta.passed === true
      const rounds = meta === undefined ? 0 : (num(meta.rounds) || 0)
      const worker = meta === undefined ? '' : str(meta.worker)
      const reviewer = meta === undefined ? '' : str(meta.reviewer)
      const rows = meta !== undefined && Array.isArray(meta.rounds_detail) ? meta.rounds_detail : []
      const answer = meta === undefined ? '' : str(meta.answer)
      const summary = meta === undefined ? '' : str(meta.summary)
      const warning = meta === undefined ? '' : str(meta.warning)
      const human = meta === undefined || meta.human === null || typeof meta.human !== 'object' ? undefined : meta.human

      const running = phase !== 'result'
      const hasMeta = meta !== undefined
      const stateColor = isError ? C.bad : running ? C.idle : !hasMeta ? C.muted : passed ? C.ok : C.bad

      const title = running
        ? 'relay · 派活并审核中'
        : isError
          ? 'relay · 执行失败'
          : !hasMeta
            ? 'relay · 已完成'
            : `relay · ${rounds} 轮${passed ? '通过' : '未通过'}`

      const routeLine = worker.length > 0 || reviewer.length > 0
        ? h(
          'span',
          { style: { color: C.muted, fontFamily: MONO, fontSize: 11, whiteSpace: 'nowrap' } },
          `${worker || '?'} → ${reviewer || '?'}`,
        )
        : null

      const header = h(
        'button',
        {
          type: 'button',
          onClick: toggle,
          'aria-expanded': expanded,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            width: '100%',
            padding: '8px 10px',
            border: 0,
            background: 'transparent',
            color: C.text,
            font: 'inherit',
            fontSize: 12.5,
            textAlign: 'left',
            cursor: 'pointer',
          },
        },
        h(RelayIcon, { color: stateColor }),
        h('span', { style: { fontWeight: 600, whiteSpace: 'nowrap' } }, title),
        str(meta && meta.summaryShort) ? h('span', {
          style: { flex: '1 1 auto', color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        }, str(meta.summaryShort)) : h('span', { style: { flex: '1 1 auto' } }),
        routeLine,
        stopped.length > 0 && !running
          ? h(Badge, { color: stateColor, borderColor: stateColor }, STOP_LABEL[stopped] || stopped)
          : null,
        h(Chevron, { open: expanded }),
      )

      const body = expanded
        ? h(
          'div',
          {
            style: {
              padding: '0 10px 10px 10px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            },
          },
          args.task.length > 0
            ? h(
              'div',
              null,
              h('div', { style: { color: C.muted, fontSize: 11, marginBottom: 3 } }, '派给执行者的任务'),
              h(
                'div',
                {
                  style: {
                    color: C.text,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    background: C.bgSoft,
                    border: `1px solid ${C.borderSoft}`,
                    borderRadius: 6,
                    padding: '6px 8px',
                    maxHeight: 160,
                    overflow: 'auto',
                  },
                },
                args.task,
              ),
            )
            : null,
          args.acceptance.length > 0
            ? h(
              'div',
              null,
              h('div', { style: { color: C.muted, fontSize: 11, marginBottom: 3 } }, '验收标准'),
              h(
                'div',
                {
                  style: {
                    color: C.muted,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    maxHeight: 120,
                    overflow: 'auto',
                  },
                },
                args.acceptance,
              ),
            )
            : null,
          warning.length > 0
            ? h(
              'div',
              { style: { color: C.warn, lineHeight: 1.55 } },
              `⚠ ${warning}`,
            )
            : null,
          h(HumanBlock, { human }),
          rows.length > 0
            ? h(
              'div',
              null,
              h('div', { style: { color: C.muted, fontSize: 11, marginBottom: 2 } }, '轮次时间线'),
              rows.map((row, index) => h(RoundRow, {
                key: `round-${index}`,
                row,
                index,
                useDisclosure: props.useDisclosure,
              })),
            )
            : null,
          summary.length > 0 && !running
            ? h(
              'div',
              { style: { color: C.muted, lineHeight: 1.55 } },
              '最终结论：',
              h('span', { style: { color: C.text } }, summary),
            )
            : null,
          answer.length > 0
            ? h(
              'div',
              null,
              h('div', { style: { color: C.muted, fontSize: 11, marginBottom: 3 } }, '执行者交付报告'),
              h(
                'div',
                {
                  style: {
                    color: C.muted,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    maxHeight: 200,
                    overflow: 'auto',
                  },
                },
                answer,
              ),
            )
            : null,
          isError
            ? h('div', { style: { color: C.bad, lineHeight: 1.55 } }, '这次调用失败，没有拿到审核结果。')
            : null,
        )
        : null

      return h(
        'div',
        {
          style: {
            border: `1px solid ${C.border}`,
            borderRadius: 8,
            background: C.bg,
            overflow: 'hidden',
            margin: '4px 0',
          },
        },
        header,
        body,
      )
    }

    // ── 工作流标签页 ───────────────────────────────────────────────
    // 注册到 `conversation.view`（对话 / 轨迹 / 上下文 那一条）。
    // 数据来自 Chat snapshot：每个 tool-call 节点的 data.root 就是 ToolCallBlock。

    /** 把毫秒时间戳格式化成 HH:MM:SS。 */
    function clock(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
      const date = new Date(ms)
      const pad = (value) => String(value).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    /** 没有注入 useChat 时的空选择器，保证 hook 调用次数恒定。 */
    function noChat() {
      return undefined
    }

    /**
     * 从 Chat snapshot 里挑出本会话所有 relay 调用，按出现顺序返回。
     * useChat 是平台注入的选择器 hook；返回 order（稳定引用）与 nodes（稳定对象），
     * 再在渲染体里遍历，避免选择器每次返回新数组触发重渲染。
     *
     * 两个 useChat 必须无条件调用（hooks 规则）：没注入时用空选择器占位。
     */
    function collectRelayCalls(props) {
      const useChat = props && typeof props.useChat === 'function' ? props.useChat : noChat
      const order = useChat((snapshot) => snapshot.order)
      const store = useChat((snapshot) => snapshot.nodes)
      if (!Array.isArray(order) || store === undefined || store === null) return []
      if (typeof store.get !== 'function') return []
      const calls = []
      for (const key of order) {
        const node = store.get(key)
        if (node === undefined || node === null || node.kind !== 'tool-call') continue
        const root = node.data && node.data.root
        if (root === undefined || root === null || root.name !== KEY) continue
        calls.push({ key, anchorSeq: num(node.anchorSeq) || 0, root })
      }
      calls.sort((left, right) => left.anchorSeq - right.anchorSeq)
      return calls
    }

    /** 一次 relay 调用在工作流里的一行。 */
    function WorkflowCall(props) {
      const root = props.root
      const index = props.index
      const open = props.open
      const onToggle = props.onToggle
      const meta = readMeta(root)
      const running = !(root && 'kind' in root && root.kind === 'tool-result')
      const failed = root !== undefined && root !== null && root.isError === true
      const stopped = meta === undefined ? '' : str(meta.stopped)
      const passed = meta !== undefined && meta.passed === true
      const rounds = meta === undefined ? 0 : (num(meta.rounds) || 0)
      const worker = meta === undefined ? '' : str(meta.worker)
      const reviewer = meta === undefined ? '' : str(meta.reviewer)
      const rows = meta !== undefined && Array.isArray(meta.rounds_detail) ? meta.rounds_detail : []
      const task = argText(root && root.args, 'task')
      const color = failed ? C.bad : running ? C.idle : meta === undefined ? C.muted : passed ? C.ok : C.bad
      const title = running
        ? '派活并审核中'
        : failed
          ? '执行失败'
          : meta === undefined
            ? '已完成'
            : `${rounds} 轮${passed ? '通过' : '未通过'}`
      const time = clock(root && root.time)

      return h(
        'div',
        { style: { position: 'relative', paddingLeft: 20, paddingBottom: 14 } },
        // 竖线
        h('div', {
          'aria-hidden': true,
          style: {
            position: 'absolute',
            left: 5,
            top: 14,
            bottom: 0,
            width: 1,
            background: C.borderSoft,
          },
        }),
        // 节点圆点
        h('div', {
          'aria-hidden': true,
          style: {
            position: 'absolute',
            left: 0,
            top: 5,
            width: 11,
            height: 11,
            borderRadius: 6,
            border: `2px solid ${color}`,
            background: running ? 'transparent' : color,
          },
        }),
        h(
          'button',
          {
            type: 'button',
            onClick: onToggle,
            'aria-expanded': open,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              width: '100%',
              padding: '2px 0',
              border: 0,
              background: 'transparent',
              color: C.text,
              font: 'inherit',
              fontSize: 12.5,
              textAlign: 'left',
              cursor: 'pointer',
            },
          },
          h('span', { style: { fontWeight: 600, whiteSpace: 'nowrap' } }, `#${index + 1}`),
          h('span', { style: { color, fontWeight: 600, whiteSpace: 'nowrap' } }, title),
          h('span', {
            style: {
              flex: '1 1 auto',
              color: C.muted,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          }, oneLine(task, 80)),
          worker.length > 0 || reviewer.length > 0
            ? h('span', {
              style: { color: C.muted, fontFamily: MONO, fontSize: 11, whiteSpace: 'nowrap' },
            }, `${worker || '?'} → ${reviewer || '?'}`)
            : null,
          time.length > 0
            ? h('span', { style: { color: C.muted, fontFamily: MONO, fontSize: 11 } }, time)
            : null,
        ),
        open
          ? h(
            'div',
            { style: { marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 } },
            worker.length > 0 || reviewer.length > 0
              ? h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                h(Badge, { color: C.idle, borderColor: C.border }, `执行 ${worker || '继承父级'}`),
                h(Badge, { color: C.warn, borderColor: C.border }, `审核 ${reviewer || '继承父级'}`),
                stopped.length > 0 && !running
                  ? h(Badge, { color, borderColor: color }, STOP_LABEL[stopped] || stopped)
                  : null,
              )
              : null,
            task.length > 0
              ? h(
                'div',
                {
                  style: {
                    color: C.muted,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    background: C.bgSoft,
                    border: `1px solid ${C.borderSoft}`,
                    borderRadius: 6,
                    padding: '6px 8px',
                    maxHeight: 120,
                    overflow: 'auto',
                  },
                },
                task,
              )
              : null,
            h(HumanBlock, {
              human: meta !== undefined && meta.human !== null && typeof meta.human === 'object' ? meta.human : undefined,
            }),
            rows.length > 0
              ? h(
                'div',
                {},
                rows.map((row, rowIndex) => h(RoundRow, {
                  key: `${root.callId || 'call'}-round-${rowIndex}`,
                  row,
                  index: rowIndex,
                })),
              )
              : null,
            running
              ? h('div', { style: { color: C.muted, fontSize: 11.5 } }, '执行者还在跑，审核结果尚未产生。')
              : null,
          )
          : null,
      )
    }

    /** 「工作流」标签页本体。 */
    function WorkflowView(props) {
      const calls = collectRelayCalls(props)
      const openMap = React.useState(() => ({}))
      const openState = openMap[0]
      const setOpenState = openMap[1]
      const toggleIndex = (index) => {
        setOpenState((previous) => {
          const next = Object.assign({}, previous)
          next[index] = previous[index] === true ? false : true
          return next
        })
      }

      const approved = calls.filter((call) => {
        const meta = readMeta(call.root)
        return meta !== undefined && meta.passed === true
      }).length

      const header = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'baseline',
            gap: 8,
            marginBottom: 12,
            paddingBottom: 8,
            borderBottom: `1px solid ${C.borderSoft}`,
          },
        },
        h('span', { style: { fontSize: 13.5, fontWeight: 600, color: C.text } }, '工作流'),
        h('span', { style: { color: C.muted, fontSize: 11.5 } },
          calls.length === 0
            ? '本会话还没有 relay 调用'
            : `共 ${calls.length} 次派活 · ${approved} 次通过`),
      )

      const body = calls.length === 0
        ? h(
          'div',
          { style: { color: C.muted, lineHeight: 1.7, fontSize: 12 } },
          h('div', null, '这里显示主模型通过 relay 派活给子模型、以及独立审核方逐轮判定是否通过的完整链路。'),
          h('div', { style: { marginTop: 6 } }, '让主模型调用 relay 工具后，流程会出现在这里。'),
        )
        : h(
          'div',
          {},
          calls.map((call, index) => h(WorkflowCall, {
            key: call.key,
            root: call.root,
            index,
            open: openState[index] === true,
            onToggle: () => toggleIndex(index),
          })),
        )

      return h(
        'div',
        {
          style: {
            height: '100%',
            overflow: 'auto',
            padding: '14px 16px 24px 16px',
            color: C.text,
            fontSize: 12.5,
          },
        },
        header,
        body,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(TOOLVIEW, () => ctx.slots.register({
          name: TOOLVIEW,
          key: KEY,
        }, RelayView))
        ctx.slots.inject(VIEW, () => ctx.slots.register({
          name: VIEW,
          id: KEY,
          order: VIEW_ORDER,
          label: () => '工作流',
        }, WorkflowView))
      },
    }
  },
})
