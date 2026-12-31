/**
 * dsh-subagent-relay 的浏览器半边：把 relay 工具调用渲染成一张工作流卡片。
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
  id: 'dsh-subagent-relay',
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
      // 运行中的圆点与文字统一用绿色（success），与「已通过」同色系但由状态文案区分。
      // 之前用 idle（灰）标运行中，看起来像「未开始/已停止」，与语义相反。
      running: 'var(--dsw-alias-state-success-primary)',
      bg: 'var(--dsw-alias-bg-layer-1)',
      bgSoft: 'var(--dsw-alias-bg-layer-2)',
    }

    const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

    const SEVERITY_LABEL = { blocker: '阻断', major: '重要', minor: '次要' }

    const STOP_LABEL = {
      approved: '审核通过',
      'human-accepted': '你已接收',
      'human-stopped': '按你要求停下',
      'handoff-to-caller': '主模型接手',
      'plugin-reloaded': '插件重载，未审核',
      declined: '未动手',
      'max-rounds': '轮次用尽',
      'no-progress': '连续无进展',
      aborted: '已中断',
      'relay-not-used': '未使用 relay',
      'invalid-review': '审核结果无效',
      'confirmation-missing': '未获得确认',
      'subtask-failed': '分片未全部通过',
      'integration-rejected': '集成审核未通过',
      'scope-violation': '存在范围外改动',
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
     *
     * 注意：内置 useState 必须**无条件**调用。若按「注入可用就提前 return」来写，
     * 同一个组件实例在 props.useDisclosure 出现或消失时会改变 hook 数量，
     * React 会抛 "Rendered more/fewer hooks than expected"。
     */
    function useOpenState(props) {
      const [expanded, setExpanded] = React.useState(false)
      const injected = props && props.useDisclosure
      if (typeof injected === 'function') {
        try {
          const state = injected()
          if (state && typeof state.toggle === 'function') return state
        } catch {
          // 注入的 hook 自己崩了（版本不匹配等）：走下面的内置兜底，
          // 不要让一个折叠状态把整个 slot entry 拖垮。
        }
      }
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

    /**
     * 一轮的结构化验证记录：执行者回传的命令、退出码与原始输出。
     * missing 不渲染；invalid 显示格式错误；旧记录没有这个字段时不显示。
     */
    function VerificationBlock(props) {
      const verification = props.verification
      if (verification === null || verification === undefined || typeof verification !== 'object') return null
      const status = str(verification.status)
      if (status === 'missing') return null
      const commands = Array.isArray(verification.commands) ? verification.commands : []
      const notes = str(verification.notes)
      const error = str(verification.error)
      const invalid = status === 'invalid'
      const textStyle = { color: C.text, lineHeight: 1.55, whiteSpace: 'pre-wrap', fontFamily: MONO, fontSize: 11.5 }
      const boxStyle = {
        color: C.text,
        lineHeight: 1.55,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
        background: C.bgSoft,
        border: `1px solid ${C.borderSoft}`,
        borderRadius: 6,
        padding: '6px 8px',
        maxHeight: 180,
        overflow: 'auto',
        fontFamily: MONO,
        fontSize: 11.5,
      }
      return h(
        'div',
        null,
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 3 } },
          h('span', { style: { color: C.muted, fontSize: 11 } }, '验证命令'),
          invalid ? h(Badge, { color: C.bad, borderColor: C.bad }, '格式非法') : null),
        invalid
          ? h('div', { style: { color: C.bad, fontSize: 11.5, lineHeight: 1.55 } }, error || '结构化验证记录格式非法')
          : commands.length === 0
            ? h('div', { style: { color: C.muted, fontSize: 11.5, lineHeight: 1.55 } }, '执行者声明未运行验证命令')
            : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              commands.map((item, index) => {
                const exit = typeof item?.exit_code === 'number' ? item.exit_code : null
                const exitColor = exit === 0 ? C.ok : exit === null ? C.warn : C.bad
                return h(
                  'div',
                  { key: `verify-${index}`, style: { border: `1px solid ${C.borderSoft}`, borderRadius: 6, padding: '6px 8px' } },
                  h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap', marginBottom: 3 } },
                    h(Badge, { color: exitColor, borderColor: exitColor }, exit === null ? '无退出码' : `退出码 ${exit}`),
                    h('span', { style: textStyle }, str(item?.command))),
                  str(item?.output).length > 0 ? h('div', { style: boxStyle }, str(item.output)) : null,
                )
              }),
            ),
        notes.length > 0 ? h('div', { style: { color: C.muted, fontSize: 11, lineHeight: 1.55, marginTop: 3, whiteSpace: 'pre-wrap' } }, notes) : null,
      )
    }

    /**
     * 一轮的卡片：默认一行摘要，点开看这一轮的实际工作情况。
     * 展开后依次是：结论、执行者当轮用的模型、执行者报告全文、验证记录、驳回问题、改动文件。
     */
    function RoundRow(props) {
      const row = props.row || {}
      const passed = row.passed === true
      const score = num(row.score)
      const changes = num(row.changeCount) || 0
      const issues = Array.isArray(row.issues) ? row.issues : []
      const files = Array.isArray(row.files) ? row.files : []
      const workerRoute = str(row.workerRoute)
      const reviewerRoute = str(row.reviewerRoute)
      const evidenceRound = num(row.evidenceRound) || 0
      const report = str(row.report)
      const subtaskId = str(row.subtaskId)
      const verification = row.verification
      const hasVerification = verification !== null && verification !== undefined && typeof verification === 'object' && str(verification.status) !== 'missing'
      const { expanded, toggle } = useOpenState(props)
      const expandable = issues.length > 0 || files.length > 0 || report.length > 0 || evidenceRound > 0 || hasVerification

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
            padding: '6px 0',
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
        h('span', { style: { flex: '0 0 auto', fontWeight: 600, color: C.text } }, subtaskId === 'integration'
          ? '最终集成审核'
          : subtaskId ? `分片 ${subtaskId} · 第 ${num(row.round) ?? props.index + 1} 轮` : `第 ${num(row.round) ?? props.index + 1} 轮`),
        h('span', { style: { flex: '0 0 auto', color: passed ? C.ok : C.bad } }, passed ? '通过' : '驳回'),
        score !== undefined
          ? h('span', { style: { flex: '0 0 auto', color: C.muted, fontFamily: MONO } }, `${score} 分`)
          : null,
        workerRoute.length > 0
          ? h('span', {
            style: { flex: '0 1 auto', color: C.muted, fontFamily: MONO, fontSize: 11, whiteSpace: 'nowrap' },
          }, workerRoute)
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
          { style: { padding: '2px 0 10px 14px', display: 'flex', flexDirection: 'column', gap: 6 } },
          str(row.summary)
            ? h('div', { style: { color: C.muted, lineHeight: 1.55 } }, str(row.summary))
            : null,
          workerRoute.length > 0 || reviewerRoute.length > 0
            ? h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
              workerRoute.length > 0
                ? h(Badge, { color: C.idle, borderColor: C.border }, `执行 ${workerRoute}`)
                : null,
              reviewerRoute.length > 0
                ? h(Badge, { color: C.warn, borderColor: C.border }, `审核 ${reviewerRoute}`)
                : null,
              evidenceRound > 0
                ? h(Badge, { color: C.warn, borderColor: C.border }, `补证重审 ${evidenceRound} 次`)
                : null,
            )
            : null,
          report.length > 0
            ? h(
              'div',
              null,
              h('div', { style: { color: C.muted, fontSize: 11, marginBottom: 3 } }, '执行者本轮报告'),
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
                    maxHeight: 320,
                    overflow: 'auto',
                    fontFamily: MONO,
                    fontSize: 11.5,
                  },
                },
                report,
              ),
            )
            : null,
          h(VerificationBlock, { verification }),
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
              { style: { color: C.muted, fontFamily: MONO, fontSize: 11, lineHeight: 1.7 } },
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
      if (phase === 'result' && !isError && stopped === 'relay-not-used') return null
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
      const neutralStop = ['human-accepted', 'human-stopped', 'handoff-to-caller', 'declined', 'relay-not-used', 'confirmation-missing'].includes(stopped)
      const stateColor = isError ? C.bad : running ? C.running : !hasMeta ? C.muted : passed ? C.ok : neutralStop ? C.warn : C.bad

      const title = running
        ? 'relay · 派活并审核中'
        : isError
          ? 'relay · 执行失败'
          : !hasMeta
            ? 'relay · 已完成'
            : stopped === 'human-accepted'
              ? `relay · ${rounds} 轮人工接收`
              : stopped === 'handoff-to-caller'
                ? `relay · ${rounds} 轮主模型接手`
                : stopped === 'confirmation-missing'
                  ? 'relay · 未获得确认'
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

    /** 没有注入 useSessions 时的空选择器。 */
    function noSessions() {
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
        if (!root.isError && readMeta(root)?.stopped === 'relay-not-used') continue
        calls.push({ key, anchorSeq: num(node.anchorSeq) || 0, root })
      }
      calls.sort((left, right) => left.anchorSeq - right.anchorSeq)
      return calls
    }

    /** 发给子代理的工具：send_message / subagent / subagent_fork。 */
    const AGENT_TOOLS = ['send_message', 'subagent', 'subagent_fork']

    /**
     * 从 Chat snapshot 里取出本会话发给子代理的工具调用及其**内容**。
     *
     * 为什么要读这里而不是 subagentCatalog：catalog 投影只有 id/createdAt/mode/label/name，
     * 不含任何工具调用内容。真正「发了什么」记录在 tool/call 事件里
     * （send_message 带 agent + message，subagent 带 prompt），Chat snapshot 能读到。
     *
     * @returns {Array<{agent: string, tool: string, message: string, time: string, key: string}>}
     */
    function collectAgentMessages(props) {
      const useChat = props && typeof props.useChat === 'function' ? props.useChat : noChat
      const order = useChat((snapshot) => snapshot.order)
      const store = useChat((snapshot) => snapshot.nodes)
      if (!Array.isArray(order) || store === undefined || store === null) return []
      if (typeof store.get !== 'function') return []
      const messages = []
      for (const key of order) {
        const node = store.get(key)
        if (node === undefined || node === null || node.kind !== 'tool-call') continue
        const root = node.data && node.data.root
        if (root === undefined || root === null) continue
        const name = str(root.name)
        if (AGENT_TOOLS.indexOf(name) < 0) continue
        const args = root.args
        const agent = argText(args, 'agent') || argText(args, 'name')
        // send_message 用 message，subagent/subagent_fork 用 prompt
        const body = argText(args, 'message') || argText(args, 'prompt')
        if (agent.length === 0 && body.length === 0) continue
        messages.push({
          key,
          tool: name,
          agent,
          message: body,
          description: argText(args, 'description'),
          time: clock(root.time),
          anchorSeq: num(node.anchorSeq) || 0,
        })
      }
      messages.sort((left, right) => left.anchorSeq - right.anchorSeq)
      return messages
    }

    /**
     * 这些子代理是插件自己的后台维护任务，不是用户派出去干活的，默认不显示。
     * 例如 dsh-mnemon 的自动记忆审查（label 固定为 "Idle review"、标题 "Mnemon · Idle review"），
     * 一次空闲就能刷出十几条，把真正的工作记录淹掉。
     */
    const NOISE_LABELS = ['idle review', 'mnemon · idle review', 'background review', 'auto review']

    /** 判断一条子代理记录是不是后台维护类噪音。 */
    function isNoiseRun(run) {
      const label = str(run.label).trim().toLowerCase()
      const model = str(run.modelName).trim().toLowerCase()
      // 只认明确的后台维护名字，避免误伤正常子代理。
      return NOISE_LABELS.indexOf(label) >= 0 || NOISE_LABELS.indexOf(model) >= 0
    }

    /**
     * 全部子模型调用记录。
     *
     * 数据以 `subagentCatalog` 投影为准 —— 那里有本会话派出去的**每一个**子代理
     * （relay 的 worker、主模型用 subagent 工具派的、其它插件派的都在里面），
     * 所以这里能看到「全部」，而不只是 relay 的轮次。
     *
     * relay 的每一轮再用 label（`<model> · relay 第N轮`）对回去，挂上该轮的
     * 审核结论、报告、改动文件；对不上的子代理只显示它自己的基本信息和任务。
     */
    function collectSubagentRuns(props, calls) {
      // 会话隔离：只读当前会话的 catalog。`projectionsBySession` 里装着**所有**会话，
      // 遍历它的 key 会把别的会话派出去的子代理也拉进来。
      const sessionId = props !== null && props !== undefined && typeof props.sessionId === 'string'
        ? props.sessionId
        : ''
      const useSessions = props && typeof props.useSessions === 'function' ? props.useSessions : noSessions
      const projections = useSessions((state) => state && state.projectionsBySession)
      const summaries = useSessions((state) => state && state.byId)

      // 先把 relay 的每一轮摊平，按 label 建**队列**。
      // 必须用队列而不是单值索引：同一个模型可能在两次派活里都叫「relay 第1轮」，
      // 单值索引会让第二次之后的子代理全部匹配失败，看起来像「无改动」。
      const relayByLabel = Object.create(null)
      const relayRuns = []
      for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
        const call = calls[callIndex]
        const meta = readMeta(call.root)
        const subtaskTasks = meta !== undefined && meta !== null && meta.subtaskTasks !== null && typeof meta.subtaskTasks === 'object'
          ? meta.subtaskTasks
          : {}
        const rows = meta !== undefined && Array.isArray(meta.rounds_detail) ? meta.rounds_detail : []
        const task = argText(call.root && call.root.args, 'task')
        const time = clock(call.root && call.root.time)
        const parentWorker = meta === undefined ? '' : str(meta.worker)
        const parentReviewer = meta === undefined ? '' : str(meta.reviewer)
        const stillRunning = !(call.root && 'kind' in call.root && call.root.kind === 'tool-result')
        const failed = call.root !== undefined && call.root !== null && call.root.isError === true

        if (rows.length === 0) {
          relayRuns.push({
            key: `${call.key}-pending`,
            callKey: call.key,
            callIndex,
            round: 0,
            task,
            time,
            root: call.root,
            row: undefined,
            subtaskId: '',
            label: '',
            sessionId: '',
            workerRoute: parentWorker,
            reviewerRoute: parentReviewer,
            running: stillRunning,
            failed,
          })
          continue
        }

        for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
          const row = rows[rowIndex]
          const round = num(row && row.round) ?? rowIndex + 1
          const subtaskId = str(row && row.subtaskId)
          const subtaskTask = subtaskId.length > 0 && typeof subtaskTasks[subtaskId] === 'string' ? subtaskTasks[subtaskId] : ''
          const rowTask = subtaskId === 'integration' ? '最终集成审核' : (subtaskTask.length > 0 ? subtaskTask : task)
          // 新记录有 workerRoute；旧记录没有，退回整次派活的 worker 路由。
          const route = str(row && row.workerRoute) || parentWorker
          const reviewerRoute = str(row && row.reviewerRoute) || parentReviewer
          const model = route.length > 0 ? route.split('/').pop() : ''
          const guessLabel = model.length > 0 && subtaskId !== 'integration'
            ? (subtaskId.length > 0 ? `${model} · relay 分片${subtaskId} 第${round}轮` : `${model} · relay 第${round}轮`)
            : ''
          if (guessLabel.length > 0) {
            if (relayByLabel[guessLabel] === undefined) relayByLabel[guessLabel] = []
            relayByLabel[guessLabel].push(relayRuns.length)
          }
          relayRuns.push({
            key: `${call.key}-r${round}`,
            callKey: call.key,
            callIndex,
            round,
            subtaskId,
            task: rowTask,
            time,
            root: call.root,
            row,
            label: guessLabel,
            sessionId: '',
            workerRoute: route,
            reviewerRoute,
            running: false,
            failed: false,
          })
        }
      }

      // 再按当前会话的 subagentCatalog 展开子代理；能对上 relay 轮次的合并成一条。
      const runs = []
      const usedRelay = Object.create(null)
      const seenEntries = Object.create(null)
      const own = sessionId.length > 0 && projections !== undefined && projections !== null
        ? projections[sessionId]
        : undefined
      const entries = own === undefined || own === null || own.values === undefined || own.values === null
        ? undefined
        : own.values.subagentCatalog
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string') continue
          if (seenEntries[entry.id] === true) continue
          seenEntries[entry.id] = true
          const label = typeof entry.label === 'string' ? entry.label : ''
          const summary = summaries === undefined || summaries === null ? undefined : summaries[entry.id]
          // 队列消费：同 label 的第 1 个条目对第 1 条 relay 轮次，第 2 个对第 2 条。
          let matchedIndex
          const queue = label.length > 0 ? relayByLabel[label] : undefined
          if (Array.isArray(queue)) {
            while (queue.length > 0 && usedRelay[queue[0]] === true) queue.shift()
            if (queue.length > 0) matchedIndex = queue.shift()
          }
          const matched = matchedIndex === undefined ? undefined : relayRuns[matchedIndex]
          if (matchedIndex !== undefined) usedRelay[matchedIndex] = true
          runs.push({
            key: `sub-${entry.id}`,
            callKey: matched === undefined ? '' : matched.callKey,
            callIndex: matched === undefined ? 0 : matched.callIndex,
            round: matched === undefined ? 0 : matched.round,
            subtaskId: matched === undefined ? '' : str(matched.subtaskId),
            task: matched === undefined ? (label || entry.name || entry.id) : matched.task,
            time: matched === undefined ? '' : matched.time,
            root: matched === undefined ? undefined : matched.root,
            row: matched === undefined ? undefined : matched.row,
            label,
            sessionId: entry.id,
            workerRoute: matched === undefined ? '' : matched.workerRoute,
            reviewerRoute: matched === undefined ? '' : matched.reviewerRoute,
            modelName: label.length > 0 ? label : (typeof entry.name === 'string' ? entry.name : entry.id),
            running: summary !== undefined && summary !== null && summary.running === true,
            failed: matched === undefined ? false : matched.failed,
            entry,
          })
        }
      }

      // 对不上任何子代理的 relay 轮次（例如子代理会话已清理）仍然列出来，不丢数据。
      for (let index = 0; index < relayRuns.length; index += 1) {
        if (usedRelay[index] === true) continue
        const run = relayRuns[index]
        runs.push({
          ...run,
          modelName: run.workerRoute.length > 0 ? run.workerRoute.split('/').pop() : 'worker',
        })
      }

      return runs
    }

    /**
     * 一条子模型调用记录。
     *
     * 第一级只给一行：第几轮、用的哪个模型、通过还是驳回、改了几个文件。
     * 点开是这一轮的全部情况：任务、执行者报告全文、审核结论、驳回问题、改动文件。
     */
    function SubagentRun(props) {
      const run = props.run
      const row = run.row || {}
      const hasRow = run.row !== undefined
      const subtaskId = str(run.subtaskId)
      const stageText = subtaskId === 'integration'
        ? '最终集成审核'
        : subtaskId.length > 0
          ? `分片 ${subtaskId} · 第 ${run.round} 轮`
          : run.round > 0 ? `第 ${run.round} 轮` : ''
      const passed = hasRow && row.passed === true
      const stopped = hasRow ? str(row.stopped) : ''
      const scanStatus = hasRow ? str(row.scanStatus) : ''
      const score = hasRow ? num(row.score) : undefined
      const changes = hasRow ? (num(row.changeCount) || 0) : 0
      const issues = hasRow && Array.isArray(row.issues) ? row.issues : []
      const files = hasRow && Array.isArray(row.files) ? row.files : []
      // 路由优先用这一轮的，旧记录没有就退回整次派活的。
      const workerRoute = hasRow ? (str(row.workerRoute) || str(run.workerRoute)) : str(run.workerRoute)
      const reviewerRoute = hasRow ? (str(row.reviewerRoute) || str(run.reviewerRoute)) : str(run.reviewerRoute)
      const report = hasRow ? str(row.report) : ''
      const verification = hasRow ? row.verification : undefined
      const summary = hasRow ? str(row.summary) : ''
      const open = props.open
      const onToggle = props.onToggle
      const messages = Array.isArray(props.messages) ? props.messages : []

       const neutral = ['human-accepted', 'human-stopped', 'handoff-to-caller', 'declined', 'relay-not-used', 'confirmation-missing'].includes(stopped)
       const color = run.failed ? C.bad : run.running ? C.running : !hasRow ? C.muted : passed ? C.ok : neutral ? C.warn : C.bad
      const stateText = run.failed
        ? '执行失败'
        : run.running
          ? '运行中'
          : !hasRow
            ? '无审核记录'
             : stopped === 'human-accepted'
               ? '人工接收'
               : stopped === 'handoff-to-caller'
                 ? '主模型接手'
                 : passed
                   ? '通过'
                   : '驳回'
      const modelName = workerRoute.length > 0 ? workerRoute.split('/').pop() : str(run.modelName, 'worker')
      const time = str(run.time)

      return h(
        'div',
        {
          style: {
            border: `1px solid ${C.borderSoft}`,
            borderRadius: 8,
            marginBottom: 8,
            background: C.bg,
            overflow: 'hidden',
          },
        },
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
              padding: '9px 12px',
              border: 0,
              background: 'transparent',
              color: C.text,
              font: 'inherit',
              fontSize: 12.5,
              textAlign: 'left',
              cursor: 'pointer',
            },
          },
          h('span', {
            'aria-hidden': true,
            style: {
              flex: '0 0 auto',
              width: 9,
              height: 9,
              borderRadius: 5,
              border: `2px solid ${color}`,
              background: run.running ? 'transparent' : color,
            },
          }),
          h('span', { style: { flex: '0 0 auto', fontWeight: 600, whiteSpace: 'nowrap', fontFamily: MONO } }, modelName),
          stageText.length > 0
            ? h('span', { style: { flex: '0 0 auto', color: C.muted, fontFamily: MONO, fontSize: 11, whiteSpace: 'nowrap' } },
              stageText)
            : null,
          h('span', { style: { flex: '0 0 auto', color, fontWeight: 600, whiteSpace: 'nowrap' } }, stateText),
          score !== undefined
            ? h('span', { style: { flex: '0 0 auto', color: C.muted, fontFamily: MONO, fontSize: 11 } }, `${score} 分`)
            : null,
          h('span', {
            title: str(run.task),
            style: {
              flex: '1 1 auto',
              color: C.muted,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          }, oneLine(str(run.task), 80)),
          h('span', { style: { flex: '0 0 auto', color: C.muted, fontFamily: MONO, fontSize: 11, whiteSpace: 'nowrap' } },
            // 没有该轮数据时不能写「无改动」——那是把「不知道」说成了「没改」。
            !hasRow ? '' : scanStatus === 'disabled' ? '未检查文件改动' : scanStatus === 'partial' ? '文件检查不完整' : changes > 0 ? `${changes} 个文件` : '无文件改动'),
          time.length > 0
            ? h('span', { style: { flex: '0 0 auto', color: C.muted, fontFamily: MONO, fontSize: 11 } }, time)
            : null,
          h(Chevron, { open }),
        ),
        open
          ? h(
            'div',
            {
              style: {
                padding: '8px 12px 12px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                borderTop: `1px solid ${C.borderSoft}`,
              },
            },
            workerRoute.length > 0 || reviewerRoute.length > 0
              ? h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                workerRoute.length > 0
                  ? h(Badge, { color: C.idle, borderColor: C.border }, `执行 ${workerRoute}`)
                  : null,
                reviewerRoute.length > 0
                  ? h(Badge, { color: C.warn, borderColor: C.border }, `审核 ${reviewerRoute}`)
                  : null,
              )
              : null,
            // 主模型发给这个子代理的消息（send_message / subagent 的 prompt 全文）。
            messages.length > 0
              ? h(
                'div',
                null,
                h('div', { style: { color: C.muted, fontSize: 11, marginBottom: 3 } },
                  `发给它的消息（${messages.length}）`),
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  messages.map((message, messageIndex) => h(
                    'div',
                    {
                      key: `msg-${messageIndex}`,
                      style: {
                        border: `1px solid ${C.borderSoft}`,
                        borderRadius: 6,
                        padding: '6px 8px',
                        background: C.bgSoft,
                      },
                    },
                    h(
                      'div',
                      { style: { display: 'flex', gap: 6, alignItems: 'baseline', marginBottom: 4 } },
                      h(Badge, { color: C.muted, borderColor: C.border }, str(message.tool, 'tool')),
                      str(message.time).length > 0
                        ? h('span', { style: { color: C.muted, fontFamily: MONO, fontSize: 11 } }, str(message.time))
                        : null,
                    ),
                    str(message.message).length > 0
                      ? h(
                        'div',
                        {
                          style: {
                            color: C.text,
                            lineHeight: 1.6,
                            whiteSpace: 'pre-wrap',
                            maxHeight: 220,
                            overflow: 'auto',
                            fontFamily: MONO,
                            fontSize: 11.5,
                          },
                        },
                        str(message.message),
                      )
                      : h('div', { style: { color: C.muted, fontSize: 11 } }, '（这次调用没有附带正文）'),
                  )),
                ),
              )
              : null,
            str(run.task).length > 0
              ? h(
                'div',
                null,
                h('div', { style: { color: C.muted, fontSize: 11, marginBottom: 3 } },
                  subtaskId === 'integration' ? '集成审核材料' : subtaskId.length > 0 ? `分片 ${subtaskId} 的任务` : '派给这个子模型的任务'),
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
                      maxHeight: 140,
                      overflow: 'auto',
                    },
                  },
                  str(run.task),
                ),
              )
              : null,
            summary.length > 0
              ? h(
                'div',
                { style: { color: C.muted, lineHeight: 1.55 } },
                '审核结论：',
                h('span', { style: { color: C.text } }, summary),
              )
              : null,
            report.length > 0
              ? h(
                'div',
                null,
                h('div', { style: { color: C.muted, fontSize: 11, marginBottom: 3 } }, '执行者本轮报告'),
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
                      maxHeight: 360,
                      overflow: 'auto',
                      fontFamily: MONO,
                      fontSize: 11.5,
                    },
                  },
                  report,
                ),
              )
              : null,
            h(VerificationBlock, { verification }),
            issues.length > 0
              ? h(
                'ul',
                { style: { margin: 0, padding: 0, listStyle: 'none' } },
                issues.map((issue, issueIndex) => h(
                  'li',
                  {
                    key: `issue-${issueIndex}`,
                    style: { display: 'flex', gap: 6, alignItems: 'baseline', padding: '2px 0', lineHeight: 1.55 },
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
                    str(issue.hint) ? h('span', { style: { color: C.muted } }, `　→ ${str(issue.hint)}`) : null,
                  ),
                )),
              )
              : null,
            files.length > 0
              ? h(
                'div',
                { style: { color: C.muted, fontFamily: MONO, fontSize: 11, lineHeight: 1.7 } },
                files.slice(0, 12).join('  ·  '),
                files.length > 12 ? `  …共 ${files.length} 个` : '',
              )
              : null,
            run.running
              ? h('div', { style: { color: C.muted, fontSize: 11.5 } }, '这个子模型还在跑。')
              : null,
          )
          : null,
      )
    }

    /**
     * 挑出「发给这个子代理」的消息。
     *
     * 匹配依据：send_message 的 agent 参数就是子代理的 name（如 agent-10、backend-builder），
     * 而 catalog 的 name 与之一致。relay 的 worker 由 relay 内部派发，不会走 send_message，
     * 所以这里匹配不到是正常的 —— 那种情况展开后看到的是 relay 那轮的完整记录。
     */
    function messagesFor(run, messages) {
      if (!Array.isArray(messages) || messages.length === 0) return []
      const names = []
      if (str(run.entry && run.entry.name).length > 0) names.push(str(run.entry && run.entry.name))
      if (str(run.modelName).length > 0) names.push(str(run.modelName))
      if (str(run.label).length > 0) names.push(str(run.label))
      const hits = []
      for (const message of messages) {
        const agent = str(message.agent)
        if (agent.length === 0) continue
        if (names.indexOf(agent) >= 0) hits.push(message)
      }
      return hits
    }

    /** 「工作流」标签页本体：第一级是全部子模型调用，点开看这一轮的完整情况。 */
    function WorkflowView(props) {
      const useSession = typeof props.useSession === 'function' ? props.useSession : noSessions
      const hasMore = useSession((state) => state && state.hasMore) === true
      const loadingOlder = useSession((state) => state && state.loadingOlder) === true
      const historyFailed = useSession((state) => state && state.historyLoadStatus) === 'error'
      const historyState = React.useState('')
      const historyStatus = historyState[0]
      const setHistoryStatus = historyState[1]
      const loadHistory = async () => {
        setHistoryStatus('loading')
        try {
          await props.loadWorkflowHistory()
          setHistoryStatus('')
        } catch {
          setHistoryStatus('error')
        }
      }
      const calls = collectRelayCalls(props)
      const runs = collectSubagentRuns(props, calls)
      const agentMessages = collectAgentMessages(props)
      const openMap = React.useState(() => ({}))
      const openState = openMap[0]
      const setOpenState = openMap[1]
      // 后台维护类子代理默认不显示，这里记是否临时展开它们。
      const noiseState = React.useState(false)
      const showNoise = noiseState[0] === true
      const setShowNoise = noiseState[1]
      const toggleKey = (key) => {
        setOpenState((previous) => {
          const next = Object.assign({}, previous)
          next[key] = previous[key] === true ? false : true
          return next
        })
      }

      const approved = calls.filter((call) => {
        const meta = readMeta(call.root)
        return meta !== undefined && meta.passed === true
      }).length

      // 后台维护类子代理默认折叠掉，避免把真正的工作记录淹掉。
      const noiseCount = runs.filter((run) => isNoiseRun(run)).length
      const visible = showNoise ? runs : runs.filter((run) => !isNoiseRun(run))
      const running = visible.filter((run) => run.running).length

      const header = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'baseline',
            gap: 10,
            flexWrap: 'wrap',
            marginBottom: 12,
            paddingBottom: 8,
            borderBottom: `1px solid ${C.borderSoft}`,
          },
        },
        h('span', { style: { fontSize: 13.5, fontWeight: 600, color: C.text } }, '子模型调用'),
        hasMore ? h('span', { style: { color: C.muted, fontSize: 11.5 } }, '当前已加载') : null,
        hasMore && typeof props.loadWorkflowHistory === 'function'
          ? h('button', {
            type: 'button',
            disabled: loadingOlder || historyStatus === 'loading',
            onClick: loadHistory,
          }, loadingOlder || historyStatus === 'loading' ? '加载历史中…'
            : historyFailed || historyStatus === 'error' ? '重试加载全部历史' : '加载全部历史')
          : null,
        historyStatus === 'error'
          ? h('span', { role: 'alert', style: { color: C.bad } }, '历史加载失败，已加载记录保留')
          : null,
        visible.length === 0
          ? h('span', { style: { color: C.muted, fontSize: 11.5 } }, hasMore ? '已加载范围内没有子模型调用' : '本会话还没有子模型调用')
          : h('span', { style: { color: C.muted, fontSize: 11.5 } },
            `${visible.length} 个子模型 · ${calls.length} 次 relay 派活 · ${approved} 次通过`),
        running > 0
          ? h(Badge, { color: C.running, borderColor: C.running }, `${running} 个运行中`)
          : null,
        noiseCount > 0
          ? h(
            'button',
            {
              type: 'button',
              onClick: () => setShowNoise((previous) => previous !== true),
              style: {
                border: 0,
                background: 'transparent',
                color: C.muted,
                font: 'inherit',
                fontSize: 11,
                cursor: 'pointer',
                textDecoration: 'underline',
                padding: 0,
              },
            },
            showNoise ? `隐藏 ${noiseCount} 条后台任务` : `另有 ${noiseCount} 条后台任务`,
          )
          : null,
        visible.length > 0
          ? h('span', { style: { flex: '1 1 auto', color: C.muted, fontSize: 11, textAlign: 'right' } },
            '点击任意一条展开这一轮的全部情况')
          : null,
      )

      const body = visible.length === 0
        ? h(
          'div',
          { style: { color: C.muted, lineHeight: 1.7, fontSize: 12 } },
          h('div', null, '这里汇总主模型派给每个子模型的全部调用：谁跑的、第几轮、交回了什么、审核结果如何。'),
          h('div', { style: { marginTop: 6 } }, '让主模型调用 relay 工具后，每一轮子模型调用都会出现在这里。'),
        )
        : h(
          'div',
          {},
          visible.map((run, index) => h(SubagentRun, {
            key: run.key,
            run,
            index,
            open: openState[run.key] === true,
            onToggle: () => toggleKey(run.key),
            messages: messagesFor(run, agentMessages),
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

    /* ------------------------------------------------------------ 设置页 */

    const SETTINGS_DEFAULTS = {
      maxRounds: '3',
      worker: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: '' },
      reviewer: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
      parallel: { enabled: false, maxWorkers: '2' },
      humanReview: { confirmBeforeStart: true, confirmRoute: true, confirmRelay: true, escalateAfter: '3' },
      workspaceScan: { enabled: true, maxFiles: '4000', maxDepth: '8' },
    }

    function settingsString(value, fallback) {
      return typeof value === 'string' ? value : fallback
    }

    function settingsNumberString(value, fallback) {
      return typeof value === 'number' && Number.isFinite(value) ? String(value) : fallback
    }

    function settingsGroup(value, key) {
      const child = value && typeof value === 'object' ? value[key] : undefined
      return child && typeof child === 'object' ? child : {}
    }

    /** 把 ConfigForm snapshot 里的已解析值转成表单草稿（数字先保留字符串，方便输入）。 */
    function readSettingsDraft(value) {
      const v = value && typeof value === 'object' ? value : {}
      const w = settingsGroup(v, 'worker')
      const r = settingsGroup(v, 'reviewer')
      const p = settingsGroup(v, 'parallel')
      const hr = settingsGroup(v, 'humanReview')
      const ws = settingsGroup(v, 'workspaceScan')
      return {
        maxRounds: settingsNumberString(v.maxRounds, SETTINGS_DEFAULTS.maxRounds),
        worker: {
          provider: settingsString(w.provider, SETTINGS_DEFAULTS.worker.provider),
          model: settingsString(w.model, SETTINGS_DEFAULTS.worker.model),
          reasoningEffort: settingsString(w.reasoningEffort, SETTINGS_DEFAULTS.worker.reasoningEffort),
        },
        reviewer: {
          provider: settingsString(r.provider, SETTINGS_DEFAULTS.reviewer.provider),
          model: settingsString(r.model, SETTINGS_DEFAULTS.reviewer.model),
          reasoningEffort: settingsString(r.reasoningEffort, SETTINGS_DEFAULTS.reviewer.reasoningEffort),
        },
        parallel: {
          enabled: p.enabled === true,
          maxWorkers: settingsNumberString(p.maxWorkers, SETTINGS_DEFAULTS.parallel.maxWorkers),
        },
        humanReview: {
          confirmBeforeStart: hr.confirmBeforeStart !== false,
          confirmRoute: hr.confirmRoute !== false,
          confirmRelay: hr.confirmRelay !== false,
          escalateAfter: settingsNumberString(hr.escalateAfter, SETTINGS_DEFAULTS.humanReview.escalateAfter),
        },
        workspaceScan: {
          enabled: ws.enabled !== false,
          maxFiles: settingsNumberString(ws.maxFiles, SETTINGS_DEFAULTS.workspaceScan.maxFiles),
          maxDepth: settingsNumberString(ws.maxDepth, SETTINGS_DEFAULTS.workspaceScan.maxDepth),
        },
      }
    }

    function parseSettingsInteger(value, label, min, max, problems) {
      const text = String(value === undefined || value === null ? '' : value).trim()
      const n = Number(text)
      if (!Number.isInteger(n) || n < min || n > max) {
        problems.push(`${label} 必须是 ${min}–${max} 的整数`)
        return undefined
      }
      return n
    }

    function buildSettingsOps(draft, initial) {
      const problems = []
      const ops = []
      const set = (path, value) => ops.push({ op: 'set', path, value })
      const text = (value) => String(value === undefined || value === null ? '' : value).trim()

      const maxRounds = parseSettingsInteger(draft.maxRounds, '最大轮次', 1, 6, problems)
      if (maxRounds !== undefined && String(maxRounds) !== String(initial.maxRounds)) set(['maxRounds'], maxRounds)

      for (const role of ['worker', 'reviewer']) {
        const current = draft[role]
        const base = initial[role]
        for (const field of ['provider', 'model', 'reasoningEffort']) {
          const next = text(current[field])
          if ((field === 'provider' || field === 'model') && next.length === 0) {
            problems.push(`${role}.${field} 不能为空`)
            continue
          }
          if (next !== text(base[field])) set([role, field], next)
        }
      }

      if (draft.parallel.enabled !== initial.parallel.enabled) set(['parallel', 'enabled'], draft.parallel.enabled)
      const maxWorkers = parseSettingsInteger(draft.parallel.maxWorkers, '最大并行数', 1, 4, problems)
      if (maxWorkers !== undefined && String(maxWorkers) !== String(initial.parallel.maxWorkers)) set(['parallel', 'maxWorkers'], maxWorkers)
      if (draft.parallel.enabled === true && draft.workspaceScan.enabled !== true) {
        problems.push('开启并行分片需要同时启用工作区指纹比对')
      }

      for (const field of ['confirmBeforeStart', 'confirmRoute', 'confirmRelay']) {
        if (draft.humanReview[field] !== initial.humanReview[field]) set(['humanReview', field], draft.humanReview[field])
      }
      const escalateAfter = parseSettingsInteger(draft.humanReview.escalateAfter, '升级阈值', 0, 6, problems)
      if (escalateAfter !== undefined && String(escalateAfter) !== String(initial.humanReview.escalateAfter)) {
        set(['humanReview', 'escalateAfter'], escalateAfter)
      }

      if (draft.workspaceScan.enabled !== initial.workspaceScan.enabled) set(['workspaceScan', 'enabled'], draft.workspaceScan.enabled)
      const maxFiles = parseSettingsInteger(draft.workspaceScan.maxFiles, '最大扫描文件数', 200, 20000, problems)
      if (maxFiles !== undefined && String(maxFiles) !== String(initial.workspaceScan.maxFiles)) set(['workspaceScan', 'maxFiles'], maxFiles)
      const maxDepth = parseSettingsInteger(draft.workspaceScan.maxDepth, '最大扫描深度', 1, 24, problems)
      if (maxDepth !== undefined && String(maxDepth) !== String(initial.workspaceScan.maxDepth)) set(['workspaceScan', 'maxDepth'], maxDepth)

      return { ops, problems }
    }

    const settingsInputStyle = {
      boxSizing: 'border-box',
      width: '100%',
      height: 30,
      padding: '0 9px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-primary)',
      font: 'inherit',
      fontSize: 12.5,
    }

    function catalogGroups(catalog) {
      return catalog && Array.isArray(catalog.groups)
        ? catalog.groups.filter((group) => group && typeof group.id === 'string')
        : []
    }

    function providerOptions(catalog, current) {
      const options = catalogGroups(catalog).map((group) => ({
        value: group.id,
        label: group.name && group.name !== group.id ? `${group.name}（${group.id}）` : group.id,
      }))
      if (current && !options.some((option) => option.value === current)) {
        options.unshift({ value: current, label: `${current}（当前值）` })
      }
      return options.length > 0 ? options : [{ value: current || '', label: current || '暂无可用 provider' }]
    }

    function modelOptions(catalog, provider, current) {
      const group = catalogGroups(catalog).find((item) => item.id === provider)
      const models = group && Array.isArray(group.models) ? group.models : []
      const options = models.map((model) => ({
        value: model.id,
        label: model.name && model.name !== model.id ? `${model.name}（${model.id}）` : model.id,
      }))
      if (current && !options.some((option) => option.value === current)) {
        options.unshift({ value: current, label: `${current}（当前值）` })
      }
      return options.length > 0 ? options : [{ value: current || '', label: current || '暂无可用模型' }]
    }

    function reasoningOptions(catalog, provider, model, current) {
      const group = catalogGroups(catalog).find((item) => item.id === provider)
      const entry = group && Array.isArray(group.models) ? group.models.find((item) => item.id === model) : undefined
      const efforts = entry && entry.reasoning && Array.isArray(entry.reasoning.efforts) ? entry.reasoning.efforts : []
      const options = [{ value: '', label: '模型默认' }]
      for (const effort of efforts) {
        if (!effort || typeof effort.id !== 'string') continue
        options.push({
          value: effort.id,
          label: effort.name && effort.name !== effort.id ? `${effort.name}（${effort.id}）` : effort.id,
        })
      }
      if (current && !options.some((option) => option.value === current)) {
        options.push({ value: current, label: `${current}（当前值）` })
      }
      return options
    }

    function SettingsSelect({ value, options, onChange, disabled, label }) {
      return h(
        'select',
        {
          'aria-label': label,
          value,
          disabled,
          onChange: (event) => onChange(event.target.value),
          style: { ...settingsInputStyle, padding: '0 6px', cursor: disabled ? 'default' : 'pointer' },
        },
        options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
      )
    }

    function RelaySwitch({ checked, onChange, disabled, label }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': label,
          disabled: disabled === true,
          onClick: () => onChange(!checked),
          style: {
            boxSizing: 'border-box',
            background: checked ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l3)',
            cursor: disabled ? 'default' : 'pointer',
            border: 0,
            borderRadius: 999,
            flex: 'none',
            width: 36,
            height: 20,
            padding: 2,
            position: 'relative',
            opacity: disabled ? 0.5 : 1,
          },
        },
        h('span', {
          style: {
            display: 'block',
            width: 16,
            height: 16,
            borderRadius: '50%',
            background: checked
              ? 'var(--dsw-alias-label-primary-foreground)'
              : 'var(--dsw-alias-switch-thumb)',
            transition: 'transform .12s',
            transform: checked ? 'translateX(16px)' : 'translateX(0)',
          },
        }),
      )
    }

    function SettingsRow({ label, hint, children }) {
      return h(
        'div',
        { style: { display: 'contents' } },
        h('div', { style: { color: C.text, fontSize: 12.5, lineHeight: 1.5 } }, label),
        h('div', { style: { display: 'flex', alignItems: 'center', minWidth: 0 } }, children),
        h('div', { style: { color: C.muted, fontSize: 12, lineHeight: 1.6 } }, hint || ''),
      )
    }

    function SettingsSection({ title, children }) {
      return h(
        'section',
        { style: { marginBottom: 22 } },
        h('h3', {
          style: {
            margin: '0 0 10px 0',
            fontSize: 13.5,
            fontWeight: 600,
            color: C.text,
            paddingBottom: 7,
            borderBottom: `1px solid ${C.borderSoft}`,
          },
        }, title),
        h('div', {
          style: {
            display: 'grid',
            gridTemplateColumns: 'minmax(110px, 170px) minmax(150px, 230px) minmax(0, 1fr)',
            gap: '10px 16px',
            alignItems: 'center',
          },
        }, children),
      )
    }

    function RelaySettingsView(props) {
      const form = props.form
      const [snapshot, setSnapshot] = React.useState(() => form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : { status: 'unavailable', value: undefined, revision: undefined, writable: false })
      const [draft, setDraft] = React.useState(() => readSettingsDraft(snapshot.value))
      const [dirty, setDirty] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [message, setMessage] = React.useState('')
      const [catalog, setCatalog] = React.useState(null)
      const [catalogError, setCatalogError] = React.useState('')

      React.useEffect(() => {
        if (!form || typeof form.subscribe !== 'function' || typeof form.getSnapshot !== 'function') return undefined
        const sync = () => {
          const next = form.getSnapshot()
          setSnapshot(next)
          if (!dirty) setDraft(readSettingsDraft(next.value))
        }
        sync()
        return form.subscribe(sync)
      }, [form, dirty])

      React.useEffect(() => {
        if (typeof props.loadCatalog !== 'function') return undefined
        let cancelled = false
        Promise.resolve()
          .then(() => props.loadCatalog())
          .then((response) => {
            if (cancelled) return
            if (response && response.ok) {
              setCatalog(response.value)
              setCatalogError('')
            } else {
              setCatalogError(response && response.error && response.error.message ? response.error.message : '模型目录不可用')
            }
          })
          .catch((error) => {
            if (!cancelled) setCatalogError(error instanceof Error ? error.message : String(error))
          })
        return () => { cancelled = true }
      }, [props.loadCatalog])

      if (!form) return null

      const update = (path, value) => {
        setDraft((prev) => {
          const next = { ...prev, worker: { ...prev.worker }, reviewer: { ...prev.reviewer }, parallel: { ...prev.parallel }, humanReview: { ...prev.humanReview }, workspaceScan: { ...prev.workspaceScan } }
          if (path.length === 1) next[path[0]] = value
          else next[path[0]][path[1]] = value
          if (path.length === 2 && path[0] === 'workspaceScan' && path[1] === 'enabled' && value !== true) {
            next.parallel.enabled = false
          }
          return next
        })
        setDirty(true)
        if (message) setMessage('')
      }

      const updateRole = (role, patch) => {
        setDraft((prev) => ({ ...prev, [role]: { ...prev[role], ...patch } }))
        setDirty(true)
        if (message) setMessage('')
      }

      const changeProvider = (role, provider) => {
        const group = catalogGroups(catalog).find((item) => item.id === provider)
        const models = group && Array.isArray(group.models) ? group.models : []
        const patch = { provider }
        if (models.length > 0 && !models.some((item) => item.id === draft[role].model)) {
          patch.model = models[0].id
          patch.reasoningEffort = models[0].reasoning?.defaultEffort ?? ''
        }
        updateRole(role, patch)
      }

      const changeModel = (role, model) => {
        const group = catalogGroups(catalog).find((item) => item.id === draft[role].provider)
        const entry = group && Array.isArray(group.models) ? group.models.find((item) => item.id === model) : undefined
        updateRole(role, { model, reasoningEffort: entry?.reasoning?.defaultEffort ?? '' })
      }

      const save = async () => {
        if (busy || !dirty) return
        const initial = readSettingsDraft(snapshot.value)
        const { ops, problems } = buildSettingsOps(draft, initial)
        if (problems.length > 0) {
          setMessage(problems.join('；'))
          return
        }
        if (ops.length === 0) {
          setMessage('没有需要保存的修改')
          setDirty(false)
          return
        }
        setBusy(true)
        setMessage('')
        try {
          const accepted = await form.mutate(ops, snapshot.revision)
          if (accepted) {
            setDirty(false)
            setMessage('已保存，下一次任务生效')
          } else {
            setMessage('保存未生效：请检查页面错误提示后重试')
          }
        } catch (error) {
          setMessage(`保存失败：${error instanceof Error ? error.message : String(error)}`)
        } finally {
          setBusy(false)
        }
      }

      const disabled = busy || snapshot.writable === false || snapshot.status !== 'ready'
      const input = (value, onChange, type) => h('input', {
        type: type || 'text',
        value,
        disabled,
        onChange: (event) => onChange(event.target.value),
        style: settingsInputStyle,
      })

      return h(
        'div',
        { style: { color: C.text, fontSize: 13, padding: '4px 0 12px 0', maxWidth: 920 } },
        snapshot.status === 'unavailable'
          ? h('div', { style: { color: C.muted } }, '当前浏览器无法读取 relay 的配置。')
          : snapshot.status === 'loading' || !snapshot.value
            ? h('div', { style: { color: C.muted } }, '正在加载设置…')
            : h(React.Fragment, null,
              h(SettingsSection, { title: '默认模型路由' },
                catalogError ? h('div', { style: { gridColumn: '1 / -1', color: C.bad, fontSize: 12 } }, `模型列表加载失败：${catalogError}；仍可保存当前值`) : null,
                h(SettingsRow, { label: '默认执行者 provider', hint: '从当前可用 provider 选择' },
                  h(SettingsSelect, { label: '默认执行者 provider', value: draft.worker.provider, options: providerOptions(catalog, draft.worker.provider), disabled, onChange: (v) => changeProvider('worker', v) }),
                ),
                h(SettingsRow, { label: '默认执行者 model', hint: '跟随 provider 显示可选模型' },
                  h(SettingsSelect, { label: '默认执行者 model', value: draft.worker.model, options: modelOptions(catalog, draft.worker.provider, draft.worker.model), disabled, onChange: (v) => changeModel('worker', v) }),
                ),
                h(SettingsRow, { label: '执行者思考强度', hint: '模型支持时可选；默认使用模型默认值' },
                  h(SettingsSelect, { label: '执行者思考强度', value: draft.worker.reasoningEffort, options: reasoningOptions(catalog, draft.worker.provider, draft.worker.model, draft.worker.reasoningEffort), disabled, onChange: (v) => updateRole('worker', { reasoningEffort: v }) }),
                ),
                h(SettingsRow, { label: '默认审核者 provider', hint: '从当前可用 provider 选择' },
                  h(SettingsSelect, { label: '默认审核者 provider', value: draft.reviewer.provider, options: providerOptions(catalog, draft.reviewer.provider), disabled, onChange: (v) => changeProvider('reviewer', v) }),
                ),
                h(SettingsRow, { label: '默认审核者 model', hint: '跟随 provider 显示可选模型' },
                  h(SettingsSelect, { label: '默认审核者 model', value: draft.reviewer.model, options: modelOptions(catalog, draft.reviewer.provider, draft.reviewer.model), disabled, onChange: (v) => changeModel('reviewer', v) }),
                ),
                h(SettingsRow, { label: '审核者思考强度', hint: '模型支持时可选；默认使用模型默认值' },
                  h(SettingsSelect, { label: '审核者思考强度', value: draft.reviewer.reasoningEffort, options: reasoningOptions(catalog, draft.reviewer.provider, draft.reviewer.model, draft.reviewer.reasoningEffort), disabled, onChange: (v) => updateRole('reviewer', { reasoningEffort: v }) }),
                ),
              ),
              h(SettingsSection, { title: '执行与并行' },
                h(SettingsRow, { label: '最大执行轮次', hint: '单个任务最多执行/返修几轮，范围 1–6' }, input(draft.maxRounds, (v) => update(['maxRounds'], v), 'number')),
                h(SettingsRow, { label: '允许并行分片', hint: '需先启用工作区指纹比对；未开启时显式分片按顺序执行' },
                  h(RelaySwitch, { checked: draft.parallel.enabled === true, disabled: disabled || (draft.workspaceScan.enabled !== true && draft.parallel.enabled !== true), label: '允许并行分片', onChange: (v) => update(['parallel', 'enabled'], v) }),
                ),
                h(SettingsRow, { label: '最大并行 worker 数', hint: '允许并行时最多同时运行几个 worker，范围 1–4' }, input(draft.parallel.maxWorkers, (v) => update(['parallel', 'maxWorkers'], v), 'number')),
              ),
              h(SettingsSection, { title: '人工确认' },
                h(SettingsRow, { label: '派发前确认', hint: '主模型派活前先展示确认清单' },
                  h(RelaySwitch, { checked: draft.humanReview.confirmBeforeStart === true, disabled, label: '派发前确认', onChange: (v) => update(['humanReview', 'confirmBeforeStart'], v) }),
                ),
                h(SettingsRow, { label: '询问模型路由', hint: '未指定 worker / reviewer 时询问用户选择默认或自定义路由' },
                  h(RelaySwitch, { checked: draft.humanReview.confirmRoute === true, disabled, label: '询问模型路由', onChange: (v) => update(['humanReview', 'confirmRoute'], v) }),
                ),
                h(SettingsRow, { label: '先询问是否使用 relay', hint: '派发前先询问是否真的需要 relay' },
                  h(RelaySwitch, { checked: draft.humanReview.confirmRelay === true, disabled, label: '先询问是否使用 relay', onChange: (v) => update(['humanReview', 'confirmRelay'], v) }),
                ),
                h(SettingsRow, { label: '升级拍板阈值', hint: '连续驳回多少轮后请人决定；0 表示关闭，范围 0–6' }, input(draft.humanReview.escalateAfter, (v) => update(['humanReview', 'escalateAfter'], v), 'number')),
              ),
              h(SettingsSection, { title: '工作区扫描' },
                h(SettingsRow, { label: '启用指纹比对', hint: '比较每轮改动文件，用于审核证据' },
                  h(RelaySwitch, { checked: draft.workspaceScan.enabled === true, disabled, label: '启用指纹比对', onChange: (v) => update(['workspaceScan', 'enabled'], v) }),
                ),
                h(SettingsRow, { label: '最大扫描文件数', hint: '单次扫描最多文件数，范围 200–20000' }, input(draft.workspaceScan.maxFiles, (v) => update(['workspaceScan', 'maxFiles'], v), 'number')),
                h(SettingsRow, { label: '最大扫描深度', hint: '文件夹扫描深度，范围 1–24' }, input(draft.workspaceScan.maxDepth, (v) => update(['workspaceScan', 'maxDepth'], v), 'number')),
              ),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, paddingTop: 4 } },
                h('button', {
                  type: 'button',
                  disabled: disabled || !dirty,
                  onClick: save,
                  style: {
                    padding: '6px 16px',
                    borderRadius: 6,
                    border: `1px solid ${C.border}`,
                    background: 'var(--dsw-alias-bg-layer-2)',
                    color: C.text,
                    font: 'inherit',
                    fontSize: 12.5,
                    cursor: disabled || !dirty ? 'default' : 'pointer',
                    opacity: disabled || !dirty ? 0.5 : 1,
                  },
                }, busy ? '保存中…' : '保存'),
                message.length > 0 ? h('span', { role: 'status', style: { color: message.startsWith('保存') || message.startsWith('已保存') || message === '没有需要保存的修改' ? C.muted : C.bad, fontSize: 12 } }, message) : null,
              ),
            ),
      )
    }

    return {
      inject: ['slots', 'sessions'],
      // 供冒烟测试直接验证内部组件；不进入任何 slot，不影响运行时。
      __components: { SubagentRun, RoundRow, HumanBlock, WorkflowView, RelayView, RelaySettingsView, readSettingsDraft, buildSettingsOps, providerOptions, modelOptions, reasoningOptions },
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
          inject: (sessionId) => ({
            loadWorkflowHistory: async () => {
              const binding = ctx.sessions.binding(sessionId)
              if (!binding) throw new Error('会话尚未加载')
              await binding.session.loadThrough(0)
            },
          }),
        }, WorkflowView))
        // 设置页：0.4.0-rc.1 的插件详情页会渲染 plugins.bundle.config 槽位。
        // 用可选 inject 避免旧版客户端没有 configForms 时影响工具卡片。
        if (typeof ctx.inject === 'function') {
          ctx.inject(['configForms', 'remote', 'remote:models'], (settingsCtx) => {
            if (!settingsCtx || !settingsCtx.configForms || typeof settingsCtx.configForms.get !== 'function') return
            const form = settingsCtx.configForms.get('relay')
            if (!form) return
            const remote = settingsCtx.remote
            const loadCatalog = remote && remote.models && typeof remote.models.catalog === 'function'
              ? () => remote.models.catalog()
              : undefined
            settingsCtx.slots.inject('plugins.bundle.config', () => {
              // 本地 link 常用别名 dsh-relay；npm 安装时 bundle 名称是包名 dsh-subagent-relay。
              const disposeAlias = settingsCtx.slots.register({
                name: 'plugins.bundle.config',
                key: 'dsh-relay',
                inject: () => ({ form, loadCatalog }),
              }, RelaySettingsView)
              const disposePackage = settingsCtx.slots.register({
                name: 'plugins.bundle.config',
                key: 'dsh-subagent-relay',
                inject: () => ({ form, loadCatalog }),
              }, RelaySettingsView)
              return () => {
                disposeAlias?.()
                disposePackage?.()
              }
            })
          })
        }
      },
    }
  },
})
