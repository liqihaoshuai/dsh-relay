// 人在环上：派发前确认清单（含模型路由选择）、连续驳回后的升级拍板。
import { clip, parseRouteSelection, parseRouteSwitch, renderIssues } from './text.js'

// ─────────────────────────────────────────────────────────── 人在环上
//
// 两处人工节点，都走 `userQuestions` 服务（不是 ctx.tools，所以与工具注册无关）：
//   · 派发前的确认清单 —— 把这次派活的全部参数摊开，人点「开始」才动手；
//   · 连续驳回后的升级 —— 人决定「再跑一轮 / 调整方案 / 照此接收」。
//
// 三条硬约束，决定了下面每个函数都要有兜底而不是抛错：
//   1. `ask()` 只接受「确实是存活根代理」的调用方；从 worker 里再问人会被
//      拒为 DELEGATED_CALLER。relay 本身可以被嵌套调用，所以这里的心理准备
//      是「问不到人」属于正常路径，不是异常路径。
//   2. 用户可能整批跳过：答案项的 selected 为空且无 custom。跳过 != 同意。
//   3. 插件不得因为 UI 缺失而崩：没有 userQuestions 服务时全套静默降级。

/** 人在环上的首选动作。升级时作为第一项，选它就默认继续。 */
const CONTINUE_LABEL = '继续（Recommended）'

/**
 * 读取能问人的 `userQuestions` 服务。
 *
 * 注意：Cordis 的 ctx 是代理，读取未在 inject 中声明的属性会直接抛
 * `cannot get property "userQuestions" without inject`。所以这里只走
 * `ctx.get()`，并把任何异常都兜成「问不到人」—— 绝不让问人这件事
 * 反过来把整次派活搞挂。
 * @param {object} ctx cordis 上下文。
 * @returns {object|undefined} 服务实例。
 */
export function resolveUserQuestions(ctx) {
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get('userQuestions')
      if (service !== undefined && service !== null && typeof service.ask === 'function') return service
    }
  } catch {
    // 服务不存在、未注入、或上下文不活跃：一律按「问不到人」处理。
  }
  return undefined
}

/**
 * 判断当前调用方是不是子代理（子代理问不到人，没有必要发请求）。
 * 只看持久化在 Session header 上的委派深度，不看运行时 options —— 后者在
 * 根会话里也可能是 0，分不出层级。
 * @param {object} parent 父代理。
 * @returns {boolean} true 表示处在子代理层级。
 */
export function isDelegatedCaller(parent) {
  const depth = parent?.session?.header?.delegationDepth
  return parent?.session?.header?.origin === 'subagent' || (Number.isSafeInteger(depth) && depth > 0)
}

/**
 * 把一次请求的人机问答包成「绝不抛错」的一层。
 *
 * 技术实现上的坑：`askUserQuestion` 的 schema 要模型给 questions，
 * 而我们这边是插件自己问，所以直接调服务、不经过工具。服务抛的错码
 * （ASK_ABORTED / CALLER_NOT_LIVE / DELEGATED_CALLER / NO_PROVIDER…）
 * 在「问不到」这条线上是等价的，全部折算成一个 outcome 返回。
 * @param {object} params 参数集合。
 * @returns {Promise<{status: string, answers: Array<object>, message: string}>}
 *   status 取值：answered / skipped / unavailable / aborted / failed。
 */
export async function askHuman(params) {
  const { service, request, parent, signal } = params
  if (service === undefined) {
    return { status: 'unavailable', answers: [], message: '当前运行环境没有用户交互服务（userQuestions），无法取得确认。' }
  }
  if (isDelegatedCaller(parent)) {
    return { status: 'unavailable', answers: [], message: 'relay 正在子代理里被调用，子代理不能向人类发问。' }
  }
  if (signal?.aborted === true) {
    return { status: 'aborted', answers: [], message: '这次派活已经被取消，问题没有发出。' }
  }
  try {
    const answer = await service.ask({
      questions: request.questions,
      agent: parent,
      ...signal === undefined ? {} : { signal },
    })
    const answers = Array.isArray(answer?.answers) ? answer.answers : []
    return { status: 'answered', answers, message: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = typeof error?.code === 'string' ? error.code : ''
    if (code === 'ASK_ABORTED' || signal?.aborted === true) {
      return { status: 'aborted', answers: [], message }
    }
    // CONTINUED 之后才能回答、没有人接水管…：都属于「问不到人」，不是派活失败。
    return { status: 'unavailable', answers: [], message }
  }
}

/**
 * 从一批答案里取某个问题的作答。
 * @param {Array<object>} answers 服务回传的答案项。
 * @param {string} id 问题 id。
 * @returns {{selected: string[], custom: string, skipped: boolean}}
 */
export function answerOf(answers, id) {
  const hit = Array.isArray(answers)
    ? answers.find((item) => item !== null && typeof item === 'object' && item?.id === id)
    : undefined
  const selected = Array.isArray(hit?.selected) ? hit.selected.filter((item) => typeof item === 'string') : []
  const custom = typeof hit?.custom === 'string' ? hit.custom : ''
  return { selected, custom, skipped: selected.length === 0 && custom.trim().length === 0 }
}

/**
 * 把「派发前的确认清单」摊给人类看。
 *
 * 设计意图来自实际踩过的坑：写错一个 routing id，模型不会告诉你——
 * 它会直接跑起来，跑完才发现派错了人。所以清单里除了任务内容，还必须
 * 把人一眼能挑出错的东西（模型、轮次、指纹范围、要不要问人）都写出来。
 * @param {object} params 参数集合。
 * @returns {Promise<{outcome: string, note: string, role: string}>}
 *   outcome 取值：started / stopped / unavailable / aborted。
 */
export async function confirmBeforeStart(params) {
  const {
    service, task, acceptance, context, workerRoute, reviewerRoute, maxRounds, scanScope, parent, signal,
    askRoute = false, workerSpecified = false, reviewerSpecified = false, checklist = true, askRelay = true, threshold,
  } = params
  // 宿主一次提交整批答案，必须等首问结束后再构造后续问卷。
  if (askRelay) {
    const question = {
      id: 'relay-use',
      header: '是否使用 relay',
      question: '这次任务是否使用 relay 插件？',
      detail: '主模型协调任务并汇总结果，执行者（worker）动手，审核者（reviewer）独立复核。适合复杂任务，会增加模型调用和等待时间。',
      options: [
        { label: '使用 relay', description: '继续选择默认或自定义的 worker / reviewer，然后开始派发。' },
        { label: '不使用 relay', description: '不启动 relay 的子模型，把任务交回主模型直接完成。' },
      ],
    }
    const choice = await askHuman({ service, request: { questions: [question] }, parent, signal })
    if (choice.status === 'aborted') return { outcome: 'aborted', note: '派活已取消。' }
    if (choice.status !== 'answered') return { outcome: 'unavailable', note: choice.message }
    const answer = answerOf(choice.answers, question.id)
    if (answer.selected.length !== 1 || answer.selected[0] !== question.options[0].label) {
      return { outcome: 'relay-declined', note: '本次不使用 relay，由主模型直接处理。' }
    }
  }
  if (!askRoute && !checklist) return { outcome: 'started', note: '' }
  const questions = []
  if (askRoute) {
    const missing = []
    if (!workerSpecified) missing.push('执行者（worker）')
    if (!reviewerSpecified) missing.push('审核者（reviewer）')
    const missingText = missing.length === 2 ? '执行者（worker）和审核者（reviewer）' : missing.join('')
    questions.push({
      id: 'relay-route',
      header: '模型路由',
      question: `这次没有指定${missingText}，要直接用默认路由，还是你自己选？`,
      detail: [
        '【当前路由】\n'
          + `worker（执行）${workerSpecified ? '（你已指定）' : '（默认）'}：${workerRoute}\n`
          + `reviewer（审核）${reviewerSpecified ? '（你已指定）' : '（默认）'}：${reviewerRoute}`,
        '【自定义路由】\n在本问题的输入框里写，例如：\nworker=provider/model，reviewer=provider/model\n'
          + '也可以只写其中一个，另一个继续用当前路由；直接写两个 provider/model（用逗号或空格隔开）时，按顺序分别当作 worker、reviewer。',
      ].join('\n\n'),
      options: [
        { label: '使用默认路由', description: '按上面的当前路由执行。' },
        { label: '自定义路由', description: '在本问题的输入框里写 worker=provider/model、reviewer=provider/model；没写到的那个用当前路由。' },
      ],
    })
  }
  const request = {
    questions: [
      ...questions,
      ...checklist ? [
        {
          id: 'relay-dispatch',
          header: '确认清单',
          question: `即将派第 1 轮：worker=${workerRoute} reviewer=${reviewerRoute}，最多 ${maxRounds} 轮。现在开始吗？`,
          detail: [
            `【任务】\n${clip(task, 1200)}`,
            `【验收标准】\n${acceptance.length > 0 ? clip(acceptance, 800) : '（未填写 —— 审核方只能凭任务本身判断，容易放水）'}`,
            context.length > 0 ? `【补充上下文】\n${clip(context, 2000)}` : '',
            `【指纹范围】${scanScope.length > 0 ? scanScope.join('、') : '整个工作目录'}`,
            askRoute ? '【模型路由】若你在「模型路由」里选择了自定义路由，实际生效以那里为准。' : '',
          ].filter((line) => line.length > 0).join('\n\n'),
          options: [
            { label: '开始执行', description: '派给 worker 动手，每轮产出后由 reviewer 判定。' },
            { label: '先别动手', description: '这次不派活，把上面的清单再返给我调整。' },
          ],
        },
        {
          id: 'relay-human',
          header: '人机节点',
          question: '跑到一半被连续驳回时，要不要停下来问你的意见？',
          options: [
            { label: '要，被驳回就问我', description: '推荐。每次审核驳回后都征求你的意见，避免继续替错误方向干活。' },
            ...threshold > 1 ? [{ label: '只在连续驳回时问', description: `连续驳回 ${threshold} 轮后再询问。` }] : [],
            { label: '不用问，一路跑到通过或轮次用尽', description: '最省事，也最容易在错误方向上连跑满轮次。' },
          ],
        },
        {
          id: 'relay-acceptance',
          header: '验收标准',
          question: acceptance.length > 0
            ? '下面是这次交给审核方的验收标准。要改吗？'
            : '你还没写验收标准。要么现在补，要么承认审核方只能凭任务本身判断。',
          detail: acceptance.length > 0 ? clip(acceptance, 800) : '（空）',
          options: [
            { label: '就这么办', description: '按上面的内容交给审核方。' },
            { label: '我来改', description: '用自由文本写下真正的验收标准，它会覆盖这次的 acceptance。' },
          ],
        },
      ] : [],
    ],
  }
  const result = await askHuman({ service, request, parent, signal })
  if (result.status === 'aborted') return { outcome: 'aborted', note: '派活已取消，没有发出确认请求。' }
  if (result.status !== 'answered') return { outcome: 'unavailable', note: '未收到派发确认。' }

  const dispatch = answerOf(result.answers, 'relay-dispatch')
  const human = answerOf(result.answers, 'relay-human')
  const acceptanceAnswer = answerOf(result.answers, 'relay-acceptance')
  const routeAnswer = askRoute ? answerOf(result.answers, 'relay-route') : undefined

  // 模型路由：没指定时问用户用默认还是自己填。
  // 填了合法路由就采用；只写了一个就只覆盖那个，另一个继续用默认；
  // 选了「自定义路由」却什么都没写 / 写了看不懂的内容 → 退回默认并在 notes 里说明，不中断派活。
  let workerRouteOverride
  let reviewerRouteOverride
  let routeChoice = ''
  const notes = []
  if (askRoute) {
    const customText = routeAnswer.custom.trim()
    if (customText.length > 0) {
      const picked = parseRouteSelection(customText)
      const gotWorker = picked.worker !== undefined
      const gotReviewer = picked.reviewer !== undefined
      if (gotWorker || gotReviewer) {
        workerRouteOverride = picked.worker
        reviewerRouteOverride = picked.reviewer
        routeChoice = 'custom'
        const parts = []
        if (gotWorker) parts.push(`worker=${picked.worker.provider}/${picked.worker.model}`)
        if (gotReviewer) parts.push(`reviewer=${picked.reviewer.provider}/${picked.reviewer.model}`)
        notes.push(`你自定义了模型路由：${parts.join('，')}${gotWorker && gotReviewer ? '' : '（没写到的角色继续用默认路由）。'}`)
      } else {
        routeChoice = 'default'
        notes.push('你填写了自定义路由，但没有识别出「provider/model」格式的写法，已改用默认路由。')
      }
    } else if (routeAnswer.selected.length > 0 && routeAnswer.selected[0].startsWith('自定义')) {
      routeChoice = 'default'
      notes.push('你选了自定义路由但输入框是空的，已改用默认路由。')
    } else if (routeAnswer.skipped) {
      routeChoice = 'default'
      notes.push('你没有作答模型路由，已使用默认路由。')
    } else {
      routeChoice = 'default'
      notes.push('你选择了使用默认路由。')
    }
  }

  if (checklist) {
    if (dispatch.skipped || dispatch.selected.length !== 1 || dispatch.selected[0] !== '开始执行') {
      return { outcome: 'stopped', note: '你在确认清单上选择了「先别动手」，这次没有派活。', role: '' }
    }
  }

  // 默认与配置同义：没作答就按「只在连续驳回时才打断我」。
  let mode = 'threshold'
  if (checklist) {
    if (!human.skipped && human.selected.length > 0) {
      const picked = human.selected[0]
      if (picked.startsWith('要，被驳回就问我')) mode = 'always'
      else if (picked.startsWith('不用问')) mode = 'off'
    }
    if (human.skipped) notes.push('人机节点你没有作答，按「连续驳回才问」处理。')
  }

  let acceptanceOverride = ''
  if (checklist && !acceptanceAnswer.skipped) {
    if (acceptanceAnswer.custom.trim().length > 0) {
      acceptanceOverride = acceptanceAnswer.custom.trim()
      notes.push('你改写了验收标准，改后的内容将作为唯一验收口径。')
    } else if (acceptanceAnswer.selected.length > 0 && acceptanceAnswer.selected[0] !== '就这么办') {
      return { outcome: 'stopped', note: '你选择了要改验收标准但没有给出内容，这次没有派活。', role: '' }
    }
  }
  return {
    outcome: 'started',
    note: notes.join(' '),
    mode,
    acceptanceOverride,
    ...workerRouteOverride === undefined ? {} : { workerRoute: workerRouteOverride },
    ...reviewerRouteOverride === undefined ? {} : { reviewerRoute: reviewerRouteOverride },
    routeChoice,
  }
}

/**
 * 连续驳回到阈值之后，把决定权交回人类。
 * @param {object} params 参数集合。
 * @returns {Promise<{outcome: string, note: string, guidance: string}>}
 *   outcome 取值：continue / accept / stop / unavailable / aborted。
 */
export async function escalateToHuman(params) {
  const { service, task, history, canContinue, parent, signal, workerRouteLabel = '', rejected = history.length } = params
  const last = Array.isArray(history) && history.length > 0 ? history[history.length - 1] : undefined
  const issues = Array.isArray(last?.issues) ? last.issues : []
  const options = []
  if (canContinue) {
    options.push({ label: CONTINUE_LABEL, description: '带着下面这轮的驳回意见再跑一轮。' })
  }
  options.push(
    { label: '我都改好了，照此接收', description: '不再请审核方判定，直接把当前产物当成品交上来，并标注经过你本人确认。' },
    { label: '别跑了，到此为止', description: '停下来，把已产出的内容和未解决的问题原样交给我。' },
  )
  if (canContinue) {
    options.push({
      label: '换一个执行者再跑',
      description: '在本问题的自由输入里写 provider/model（如 yg/gpt-6.1-sol），我用新路由接着重做；不写就仍用当前执行者。',
    })
  }
  // 主模型自己接手：不再消耗 relay 轮次，把报告与未解决问题交回调用方。
  options.push({
    label: '主模型自己修改自己测试',
    description: 'relay 到此停止，把执行者报告和未解决的问题交回主模型，由它直接修改并验证。',
  })
  const request = {
    questions: [
      {
        id: 'relay-escalate',
        header: '需要你拍板',
        question: `已连续驳回 ${rejected} 轮，最后一轮的结论是：${last?.summary || '（无）'}。接下来怎么办？`,
        detail: [
          `【任务】\n${clip(task, 900)}`,
          `【最后一轮的问题】\n${issues.length > 0 ? clip(renderIssues(issues), 1400) : '（审核方没有列出问题）'}`,
          `【当前执行者】${workerRouteLabel.length > 0 ? workerRouteLabel : '（未知）'}。要换人就把 provider/model 写进本问题的自由输入，例如 yg/gpt-6.1-sol。`,
        ].join('\n\n'),
        options,
      },
    ],
  }
  const result = await askHuman({ service, request, parent, signal })
  if (result.status === 'aborted') return { outcome: 'aborted', note: '这次派活被取消了。', guidance: '' }
  if (result.status !== 'answered') return { outcome: 'unavailable', note: result.message === '' ? '没有答话' : result.message, guidance: '' }

  const item = answerOf(result.answers, 'relay-escalate')
  if (item.skipped) return { outcome: 'unavailable', note: '你跳过了这次升级询问', guidance: '' }
  const choice = item.selected[0] ?? ''
  if (choice.startsWith('我都改好了')) return { outcome: 'accept', note: '你本人确认接收当前产物。', guidance: '' }
  if (choice.startsWith('别跑了')) return { outcome: 'stop', note: '你选择了到此为止。', guidance: '' }
  if (choice.startsWith('主模型')) {
    return { outcome: 'handoff', note: '你让主模型接手修改与测试，relay 到此停止。', guidance: '' }
  }
  if (!canContinue) return { outcome: 'stop', note: '轮次已用尽，未继续派发。', guidance: '' }
  const custom = item.custom.trim()
  if (custom) {
    const bare = choice.startsWith('换一个执行者') && /^[\w.-]+\/[\w.:@-]+$/.test(custom)
    const route = parseRouteSwitch(bare ? `换成 ${custom}` : custom)
    return { outcome: 'continue', note: '你补充了意见。', guidance: bare ? '' : custom, route }
  }
  if (choice.startsWith('换一个执行者')) {
    // 自由输入为空时这里必然拿不到路由（有输入就已在上面的分支返回）：
    // 不说换成谁就不要把任务停掉，留在原执行者继续并说明没换。
    return {
      outcome: 'continue',
      note: '你选了换执行者，但没写 provider/model，仍用当前执行者重做。',
      guidance: '',
    }
  }
  if (choice.startsWith('继续')) {
    return { outcome: 'continue', note: '你选择了继续重做。', guidance: '' }
  }
  return { outcome: 'stop', note: '不认识的选择，按停止处理。', guidance: '' }
}
