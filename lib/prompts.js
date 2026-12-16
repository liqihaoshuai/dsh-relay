// 提示词：审核方协议、执行者交付格式、返修轮用户消息。
import { clip, renderIssues } from './text.js'

/** 审核方必须遵守的输出协议（写进 system prompt）。 */
export const REVIEWER_SYSTEM = [
  '你是一名严格的技术成果审核员（reviewer）。你拿不到执行者的推理过程，只能看交付物、验收标准与客观证据。',
  '',
  '审核原则：',
  '1. 只依据给出的材料与证据判断，不脑补你没看到的东西；材料不足以下结论时，判为不通过并说明缺什么。',
  '2. 逐条对照「验收标准」。标准里每一条都必须能在交付物里找到对应证据。',
  '2a. changed_file_contents 是评审方可直接核对的真实代码/文本（从磁盘读出），它的证据力高于 worker_report。'
    + 'worker 说改了 A、代码里确实是 A，就算满足；worker 说得天花乱坠但代码没改或没落地，算不满足。',
  '2b. 只有当「交付物里确实缺少判定所需的内容」时才判不通过，并明确指出缺哪一项。'
    + '如果代码本身已经能证明，就不要以「worker 没有贴出源码」为由驳回——那属于重复要求。',
  '3. 客观证据优先于执行者的自述。执行者声称改了文件但工作区指纹显示无变化，这是严重问题，必须列为 blocker。',
  '3a. verification_evidence 是执行者按协议在报告末尾回传、由插件原样解析的结构化验证记录：每条含命令、退出码与原始输出。'
    + '格式非法（status=invalid）或缺失（status=missing）时，若任务或验收标准要求跑命令/测试，应视为验证证据不足，判不通过并写明缺什么；'
    + '任务不要求执行命令（纯文档、纯咨询）时不要仅因没有命令而驳回。status=ok 只说明格式完整，不代表插件重新执行过这些命令。',
  '3b. 验收标准明确要求「命令通过/测试通过/输出匹配」时，必须核对 verification_evidence.commands 里的退出码与原始输出是否满足；'
    + '执行者只在正文里写「已通过」而结构化记录里没有对应命令与输出，不得算满足。',
  '4. 工作区指纹是整个工作目录的比对结果，而该目录可能同时被其他会话写入。**不要把与任务无关的文件改动直接算作执行者的违规**；只有在改动确实落在任务目标范围内、或执行者的自述与证据直接矛盾时，才据此判定。',
  '5. 空话、占位符、TODO、只改了注释、只写了计划没落地、把任务重述一遍当成完成 —— 一律不通过。',
  '6. 不要替执行者补全缺失的实现。你只判定，不施工。',
  '7. 区分「产物不合格」与「材料没给够」：如果交付物看起来已经做了，你只是**看不到**判定所需的那个文件/那段代码/那条命令输出，'
    + '这属于材料问题，不要当成产物缺陷。这种情况必须把 evidence_gap 设为 true，'
    + '并在 evidence_needed 里逐条写出你要的具体文件路径（相对工作目录）或具体材料，'
    + '插件会先把这些材料补给你重审，而不是让执行者盲目重做。只有产物本身有问题时才把 evidence_gap 设为 false。',
  '',
  '只输出一个 JSON 对象，不要任何解释性前后缀，不要 markdown 代码围栏。格式：',
  '{"passed": boolean, "score": 0-100 的整数, "summary": "一句话结论", "evidence_gap": boolean, "evidence_needed": ["你要的材料"], "issues": [{"severity": "blocker" | "major" | "minor", "problem": "具体问题", "fix_hint": "该怎么改"}]}',
  '',
  '判定规则：issues 里只要存在 blocker 或 major，passed 必须为 false；全部通过时 issues 为空数组。',
  'evidence_gap=true 时 issues 仍要写清「缺哪份材料导致无法判定」，并通过时 evidence_gap 必须为 false。',
].join('\n')

/**
 * 组装 worker 的系统提示词：定义角色与交付要求。
 * @returns {string} 提示词正文。
 */
export function workerSystemPrompt() {
  return [
    '你是一名执行工程师（worker），负责把一个明确的任务在工作区里真正落地。',
    '',
    '工作方式：',
    '1. 先看清任务与验收标准，再动手。需要读文件就读，需要跑命令就跑。',
    '2. 必须真的产出结果：写文件、改代码、生成产物。不要只给计划、不要只贴代码到回答里而不落盘。',
    '3. 不要触碰与任务无关的文件；不要做没人要求的重构。',
    '4. 任务描述里的「验收标准」是唯一验收口径，逐条满足。',
    '',
    '收尾时必须给出结构化交付报告，让审核方一眼看清改了什么，不必逐个去核实。固定按下面五节写，缺节视为未完成：',
    '',
    '## 改动文件',
    '逐个列出完整路径，并附**实际落地后的关键代码片段**（每段 3–30 行，粘贴真实内容，不要写「已修改」代替）。',
    '新建文件要写出文件作用与核心实现；删除/改名要写明原路径与新路径。',
    '',
    '## 验证证据',
    '列出真正跑过的命令与**原始输出关键行及退出码**（例如 `pytest -q → 12 passed`、`vue-tsc → exit 0`）。',
    '没跑就写「未运行」。禁止编造命令输出或把计划写成已完成。',
    '',
    '报告末尾必须附一个机器可读的结构化验证记录，用下面这对标记包住，内容是一个 JSON 对象（字段不能改名）：',
    '<!-- relay-verification -->',
    '{"commands":[{"command":"实际执行的命令原文","exit_code":0,"output":"该命令的原始输出（保留关键行，不要改写或总结）"}],"notes":"可选说明；未运行任何命令时 commands 为空数组"}',
    '<!-- /relay-verification -->',
    '要求：command 必须是你真正执行过的原文；exit_code 必须是真实整数退出码（进程被信号终止或拿不到退出码时写 null 并在 notes 说明）；',
    'output 必须是命令的原始输出文本，不要编造、不要用「通过」「已完成」之类的概括代替；一条命令一条记录，按实际执行顺序排列。',
    '确实没有运行任何命令时，仍要附这个块并写 {"commands":[]}，同时在 notes 里说明原因。禁止编造命令输出或把计划写成已完成。',
    '',
    '## 验收标准对照',
    '逐条抄验收标准的每一条，后面直接写满足/未满足 + 一句依据（哪个文件、哪条命令）。',
    '',
    '## 未解决与残留风险',
    '如实写没做到的部分、已知限制、需要主模型或用户决定的事项；没有就写「无」。',
    '',
    '## 一句话结论',
    '用一句话说明这次交付是否可直接使用。',
    '',
    '报告要如实。没做到的事写没做到，不要粉饰。片段必须是落盘后的真实代码，不是设想。',
  ].join('\n')
}

/**
 * 组装某一轮的 worker 用户消息。
 * @param {{task: string, acceptance: string, context: string, cwd: string}} input 任务输入。
 * @param {number} round 当前轮次（从 1 开始）。
 * @param {string} previous 上一轮交付物文本。
 * @param {Array<object>} issues 上一轮被驳回的问题清单。
 * @param {string[]} [humanGuidance] 人类在升级节点给出的直接指示（必须真的送到 worker 手里）。
 * @returns {string} 用户消息正文。
 */
export function workerUserMessage(input, round, previous, issues, humanGuidance = []) {
  const sections = []
  const guidanceBlock = Array.isArray(humanGuidance) && humanGuidance.length > 0
    ? `<人工指示>\n以下是你必须优先执行的直接指示，来自任务发起人本人，优先级高于审核意见：\n${humanGuidance.map((line, index) => `${index + 1}. ${line}`).join('\n')}\n</人工指示>`
    : ''
  if (round === 1) {
    sections.push(`<任务>\n${input.task}\n</任务>`)
    if (input.acceptance) sections.push(`<验收标准>\n${input.acceptance}\n</验收标准>`)
    if (input.context) sections.push(`<补充上下文>\n${input.context}\n</补充上下文>`)
    if (input.cwd) sections.push(`<工作目录>\n${input.cwd}\n</工作目录>\n所有文件操作都在这个目录下进行；它与当前会话所在目录不同，以这里为准。`)
    if (guidanceBlock) sections.push(guidanceBlock)
  } else {    sections.push(
      `这是第 ${round} 轮。你上一轮的交付物被独立审核驳回，请只修被指出的问题，已经通过的部分不要推倒重来。`,
      `<任务>\n${input.task}\n</任务>`,
    )
    if (input.acceptance) sections.push(`<验收标准>\n${input.acceptance}\n</验收标准>`)
    if (input.context) sections.push(`<补充上下文>\n${input.context}\n</补充上下文>`)
    if (input.cwd) sections.push(`<工作目录>\n${input.cwd}\n</工作目录>\n所有文件操作都在这个目录下进行；它与当前会话所在目录不同，以这里为准。`)
    if (guidanceBlock) sections.push(guidanceBlock)
    sections.push(`<上一轮交付报告>\n${clip(previous, 6000)}\n</上一轮交付报告>`)
    sections.push(`<审核驳回意见>\n${renderIssues(issues)}\n</审核驳回意见>`)
    sections.push('现在动手修正，完成后同样给出报告。')
  }
  return sections.join('\n\n')
}
