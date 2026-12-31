// relay 插件主体：注册工具、运行「派活 → 独立审核 → 打回重做」状态机。
import { stat } from 'node:fs/promises'
import {
  clampInt, isAbsolutePath, normalizeConfig, normalizeIncludes,
} from './config.js'
import { diffSnapshots, snapshotWorkspace } from './fingerprint.js'
import {
  EVIDENCE_PER_FILE_EXPANDED, EVIDENCE_RETRY_LIMIT, EVIDENCE_TOTAL_EXPANDED,
  collectFileEvidence, evidenceTargets, extractVerificationEvidence, resolveReferencedPaths,
  reviewerPayload, stripVerificationBlock,
} from './evidence.js'
import { REVIEWER_SYSTEM, workerSystemPrompt, workerUserMessage } from './prompts.js'
import { confirmBeforeStart, escalateToHuman, isDelegatedCaller, resolveUserQuestions } from './human.js'
import { childDepthCap, createRouteHelpers, resolveCwd, resolveRoute } from './route.js'
import { createIsolatedWorkspace, mergeIsolatedChanges } from './isolation.js'
import { fileInScopes, filterDeltaByScopes, scopeWithin, validateSubtasks } from './subtasks.js'
import { blocksToText, clip, extractJson, normalizeVerdict, parseRouteSwitch } from './text.js'

export const name = 'relay'
export const inject = ['tools', 'subagents', 'llm', 'systemPrompt']

/**
 * 插件主体：注册 relay 工具与 relay_routes 辅助工具。
 * @param {object} ctx cordis 上下文。
 * @param {unknown} rawConfig 插件配置。
 */
export function apply(ctx, rawConfig) {
  let config = normalizeConfig(rawConfig)
  const log = typeof ctx.logger === 'function' ? ctx.logger('relay') : undefined


  const { assertRoute } = createRouteHelpers(ctx)

  /**
   * 生成 worker 子代理的显示标签。
   *
   * `startActivation` 的 `label` 是自由文本（子代理面板上显示的就是它），
   * `name` 才是机读短名且受 `/^[a-z][a-z0-9-]{0,31}$/` 约束 —— 装不下
   * `provider/model` 这种带斜杠和大写的路由，所以显示模型名只能走 label。
   * @param {object} route 已解析的路由。
   * @param {number} round 第几轮。
   * @param {string} [subtaskId] 分片 id；显式分片使用带分片 id 的唯一标签。
   * @returns {string} 形如 `<模型名> · relay 第1轮` 或 `<模型名> · relay 分片backend 第1轮` 的标签。
   */
  function workerLabel(route, round, subtaskId) {
    const head = route.provider && route.model ? route.model : 'worker'
    return subtaskId
      ? `${head} · relay 分片${subtaskId} 第${round}轮`
      : `${head} · relay 第${round}轮`
  }

  /**
   * 跑一个 worker 子代理并把它的成品拿回来。
   * delivery:'caller' 让结果只在工具内部 settle，不往父会话注入完成通知。
   * @param {object} params 参数集合。
   * @returns {Promise<{text: string, stopReason: string, diagnostic: string, childId: string}>} 交付物。
   */
  async function runWorker(params) {
    const { prompt, route, parent, signal, round, cwd, subtaskId = '' } = params
    const agentOptions = {
      provider: route.provider,
      model: route.model,
      ...route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {},
    }
    let activation
    try {
      activation = await ctx.subagents.startActivation({
        provider: config.subagentProvider,
        // label 是自由文本（子代理面板上显示的就是它），所以这里直接写模型名；
        // name 受 /^[a-z][a-z0-9-]{0,31}$/ 约束，装不下 "provider/model"，故不传 name。
        label: workerLabel(route, round, subtaskId),
        prompt: [{ type: 'text', text: prompt }],
        parent,
        agentOptions,
        // 子代理的工作目录必须显式传给 startActivation：不传时官方实现会退回
        // `workingDirectory.ensure(parent)`，即沿用会话目录 —— 于是任务要改的
        // 项目在别的目录时，worker 在会话目录里干活，而指纹比对与证据读取都看
        // workspace，两边对不上，审核方只看到「零改动」。
        // 官方 SubagentStartRequest 支持 cwd?:string，绝对路径直接生效。
        ...cwd ? { cwd } : {},
        // 执行者不再往下派活：审核环是工具自己的职责，不是子代理的。
        maxDepth: childDepthCap(parent),
        signal,
        delivery: 'caller',
      })
    } catch (error) {
      throw new Error(`relay: 无法启动 worker 子代理：${error instanceof Error ? error.message : String(error)}`)
    }
    let settled
    try {
      settled = await activation.result
    } finally {
      try {
        await activation.dispose()
      } catch (error) {
        log?.warn?.(`relay: worker 子代理清理失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return {
      text: blocksToText(settled?.output),
      stopReason: typeof settled?.stopReason === 'string' ? settled.stopReason : 'error',
      diagnostic: typeof settled?.diagnostic === 'string' ? settled.diagnostic : '',
      childId: String(activation.childId ?? ''),
    }
  }

  /**
   * 用 llm 直接发起一次无工具的审核调用：审核方碰不到文件系统，不可能改坏东西。
   * @param {object} params 参数集合。
   * @returns {Promise<{verdict: object, raw: string}>} 判定结果。
   */
  async function runReviewer(params) {
    try {
      const result = await runReviewerActive(params)
      if (!result.verdict.invalid) return result
      params.signal?.throwIfAborted?.()
      return await runReviewerActive(params)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      // 热停用后旧调用仍可能等到 worker 返回；不能丢掉交付报告或继续派活。
      if (!/cannot get (?:required service|property).*inactive context/i.test(detail)) throw error
      return {
        raw: '',
        verdict: {
          passed: false,
          score: null,
          interrupted: true,
          summary: '插件重载导致审核未执行或未完成；已保留执行者报告，未获得有效独立审核结论。',
          issues: [{
            severity: 'blocker',
            problem: '插件被停用或重载，旧调用上下文失效，不能继续调用审核服务。',
            fix_hint: '不要重做已完成的工作；待插件稳定后，依据保留的执行者报告与现有文件单独复核。',
          }],
        },
      }
    }
  }

  async function runReviewerActive(params) {
    const { payload, route, signal } = params
    const options = {
      provider: route.provider,
      model: route.model,
      ...route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {},
      system: REVIEWER_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: payload }] }],
      ...config.reviewer.temperature === undefined ? {} : { temperature: config.reviewer.temperature },
      signal,
    }
    let text = ''
    let failure = ''
    for await (const chunk of ctx.llm.stream(options)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
        failure = chunk.reason.failure?.message ?? 'unknown error'
      }
    }
    if (failure) throw new Error(`relay: 审核调用失败：${failure}`)
    return { verdict: normalizeVerdict(extractJson(text), text), raw: text }
  }

  /**
   * 分片执行：每个显式分片使用独立临时工作副本（并行开关只控制是否并发），完成后只合并 scope 内改动；
   * 单分片通过后直接返回，多分片全部通过后做最终集成审核（只审核材料，不重跑命令）。
   */
  async function runSubtasksFlow(params) {
    const {
      task, acceptanceFinal, contextText, cwd, maxRounds, subtasks,
      workerRoute, reviewerRoute, parent, signal, runConfig, routeChoiceFinal, warning, humanBase, scanScope = [],
    } = params
    const workerRouteLabel = `${workerRoute.provider}/${workerRoute.model}`
    const reviewerRouteLabel = `${reviewerRoute.provider}/${reviewerRoute.model}`
    const concurrency = runConfig.parallel.enabled
      ? Math.max(1, Math.min(runConfig.parallel.maxWorkers, subtasks.length))
      : 1
    const human = {
      ...humanBase,
      roadmap: [...(humanBase.roadmap ?? [])],
      notes: [...(humanBase.notes ?? [])],
    }
    human.roadmap.push(`并行分片：${subtasks.length} 个分片，${concurrency > 1 ? `最多 ${concurrency} 个 worker 并发` : '串行执行'}${runConfig.parallel.enabled ? '' : '（设置中未开启并行）'}`)
    human.roadmap.push(subtasks.length === 1
      ? '单个分片通过自身审核后直接返回，不重复集成审核'
      : '每个分片独立审核通过后，再做最终集成审核')
    human.notes.push('分片模式：每个分片在独立临时工作副本中返修与审核，不插入人工拍板；最终结果交回主模型。')

    const globalScopes = Array.isArray(scanScope) ? scanScope : []
    if (globalScopes.length > 0) {
      for (const subtask of subtasks) {
        for (const scope of subtask.scope) {
          const withinGlobal = globalScopes.some((outer) => scopeWithin(scope, outer))
          if (!withinGlobal) {
            throw new Error(`relay: 分片 ${subtask.id} 的 scope "${scope}" 不在本次全局 scope（${globalScopes.join('、')}）内`)
          }
        }
      }
    }
    const fullScanOptions = { ...runConfig.workspaceScan, include: globalScopes }
    let initialBaseline
    try {
      initialBaseline = await snapshotWorkspace(cwd, fullScanOptions, signal)
    } catch (error) {
      throw new Error(`relay: 并行分片建立基准指纹失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (initialBaseline.truncated) {
      throw new Error('relay: 并行分片需要完整的工作区指纹，但扫描被截断；请提高设置中的最大扫描文件数/深度后重试。')
    }

    /** 收集一次审核所需的证据并让 reviewer 判定（含证据不足补读重审）。 */
    async function reviewArtifact(paramsReview) {
      const { input, attempt, reportText, delta, truncated, previousIssues, referencedPaths, history, verification, scanScope, artifactCwd = cwd } = paramsReview
      const targetsFor = (requested) => evidenceTargets({ delta, history, referenced: referencedPaths, requested })
      let evidenceRound = 0
      let fileEvidence = artifactCwd
        ? await collectFileEvidence(artifactCwd, delta, signal, { targets: targetsFor([]) })
        : []
      const payloadFor = () => reviewerPayload({
        input,
        round: attempt,
        attempt: clip(reportText, 12000),
        delta,
        scanEnabled: true,
        truncated,
        previousIssues,
        scanScope,
        fileEvidence,
        evidenceRound,
        verification,
      })
      let verdictDraft = (await runReviewer({ payload: payloadFor(), route: reviewerRoute, signal })).verdict
      while (!verdictDraft.passed && verdictDraft.evidenceGap && evidenceRound < EVIDENCE_RETRY_LIMIT) {
        const wanted = await resolveReferencedPaths(artifactCwd, verdictDraft.evidenceNeeded, runConfig.workspaceScan.ignore, signal, 12)
        const wantedList = wanted.length > 0 ? wanted : verdictDraft.evidenceNeeded
        const expanded = artifactCwd
          ? await collectFileEvidence(artifactCwd, delta, signal, {
            targets: targetsFor(wantedList),
            perFile: EVIDENCE_PER_FILE_EXPANDED,
            total: EVIDENCE_TOTAL_EXPANDED,
          })
          : []
        const gained = expanded.filter((item) => item.status === 'ok'
          && !fileEvidence.some((old) => old.status === 'ok' && old.path === item.path))
        const deepened = expanded.filter((item) => {
          if (item.status !== 'ok') return false
          const old = fileEvidence.find((entry) => entry.path === item.path && entry.status === 'ok')
          return old !== undefined && (item.content?.length ?? 0) > (old.content?.length ?? 0)
        })
        if (gained.length === 0 && deepened.length === 0) break
        evidenceRound += 1
        fileEvidence = expanded
        verdictDraft = (await runReviewer({ payload: payloadFor(), route: reviewerRoute, signal })).verdict
      }
      if (!verdictDraft.passed && verdictDraft.evidenceGap) {
        const missing = verdictDraft.evidenceNeeded.length > 0
          ? verdictDraft.evidenceNeeded.join('、')
          : '审核方未列出具体材料'
        verdictDraft = {
          ...verdictDraft,
          issues: [...verdictDraft.issues, {
            severity: 'major',
            problem: `审核方要的材料不在工作区里，或插件读不到：${missing}`,
            fix_hint: '把缺失文件的内容、或对应命令与原始输出直接贴进交付报告，并给出它相对工作目录的确切路径。',
          }],
        }
      }
      verdictDraft.evidenceRound = evidenceRound
      return verdictDraft
    }

    function failedResult(subtask, summary, stoppedReason) {
      return {
        id: subtask.id,
        task: subtask.task,
        acceptance: subtask.acceptance,
        scope: subtask.scope,
        passed: false,
        rounds: 0,
        stopped_reason: stoppedReason,
        summary,
        answer: '',
        worker_route: workerRouteLabel,
        reviewer_route: reviewerRouteLabel,
        history: [],
        lastVerification: { status: 'missing', commands: [], notes: '', error: '分片未产生验证记录' },
      }
    }

    async function runOneSubtask(subtask, workspace) {
      const workDir = workspace.dir
      const subtaskContext = [
        `【总体目标】${task}`,
        contextText,
        subtask.context,
        `【允许修改范围】只允许修改以下工作区相对路径：${subtask.scope.join('、')}。禁止修改范围外的任何文件，也不要执行会生成共享产物的命令。`,
        '【隔离工作副本】你正在本次分片的独立工作副本中工作；完成后插件只合并允许范围内的改动。',
      ].filter((line) => typeof line === 'string' && line.trim().length > 0).join('\n\n')
      const input = { task: subtask.task, acceptance: subtask.acceptance, context: subtaskContext, cwd: workDir }
      let referencedPaths = []
      try {
        referencedPaths = await resolveReferencedPaths(
          workDir,
          [subtask.task, subtask.acceptance, subtaskContext],
          runConfig.workspaceScan.ignore,
          signal,
        )
      } catch {
        referencedPaths = []
      }
      const history = []
      let passed = false
      let stoppedReason = 'max-rounds'
      let summary = ''
      let answer = ''
      let previousAttempt = ''
      let previousIssues = []
      let previousUnchanged = false
      let lastVerification = { status: 'missing', commands: [], notes: '', error: '本分片没有可解析的验证记录' }
      const scanOptions = { ...runConfig.workspaceScan, include: [] }
      const initialWorkSnapshot = await snapshotWorkspace(workDir, scanOptions, signal)
      let beforeSnapshot = initialWorkSnapshot

      for (let attempt = 1; attempt <= maxRounds; attempt += 1) {
        signal?.throwIfAborted?.()
        const before = beforeSnapshot
        const prompt = `${workerSystemPrompt()}\n\n${workerUserMessage(input, attempt, previousAttempt, previousIssues, [])}`
        let worker
        try {
          worker = await runWorker({ prompt, route: workerRoute, parent, signal, round: attempt, cwd: workDir, subtaskId: subtask.id })
        } catch (error) {
          worker = {
            text: '',
            stopReason: 'error',
            diagnostic: error instanceof Error ? error.message : String(error),
            childId: '',
          }
        }
        const after = await snapshotWorkspace(workDir, scanOptions, signal)
        const rawDelta = diffSnapshots(before, after)
        const delta = filterDeltaByScopes(rawDelta, subtask.scope)
        const outside = [...rawDelta.added, ...rawDelta.changed, ...rawDelta.removed]
          .filter((path) => !fileInScopes(path, subtask.scope))
        const truncated = before.truncated || after.truncated
        beforeSnapshot = after
        let reportForDisplay = worker.text || ''
        let verification = {
          status: 'missing',
          commands: [],
          notes: '',
          error: worker.stopReason !== 'completed' ? '执行者未正常结束，没有结构化验证记录' : '执行者没有留下任何交付说明',
        }
        let verdict
        if (signal?.aborted) {
          verdict = {
            passed: false,
            score: null,
            summary: '任务已取消。',
            issues: [],
          }
          stoppedReason = 'aborted'
        } else if (worker.stopReason !== 'completed') {
          verdict = {
            passed: false,
            score: null,
            summary: `worker 本轮未正常结束（${worker.stopReason}）${worker.diagnostic ? `：${clip(worker.diagnostic, 400)}` : ''}`,
            issues: [{
              severity: 'blocker',
              problem: `执行者异常终止：${worker.stopReason}`,
              fix_hint: worker.diagnostic ? clip(worker.diagnostic, 400) : '重新执行任务，避免超时或崩溃',
            }],
          }
        } else if (!worker.text) {
          verdict = {
            passed: false,
            score: null,
            summary: 'worker 没有留下任何交付说明',
            issues: [{ severity: 'blocker', problem: '执行者没有产出可审核的报告', fix_hint: '完成任务并给出改动与验证说明' }],
          }
        } else {
          verification = extractVerificationEvidence(worker.text)
          reportForDisplay = stripVerificationBlock(worker.text)
          if (truncated) {
            verdict = {
              passed: false,
              score: null,
              summary: '工作区指纹扫描被截断，无法验证该分片是否只修改了允许范围',
              issues: [{ severity: 'blocker', problem: '该分片范围的指纹扫描不完整', fix_hint: '提高工作区扫描上限后重试' }],
            }
          } else if (outside.length > 0) {
            verdict = {
              passed: false,
              score: null,
              scopeViolation: true,
              summary: `worker 修改了允许范围外的文件：${clip(outside.slice(0, 12).join('、'), 400)}`,
              issues: [{
                severity: 'blocker',
                problem: `检测到分片 ${subtask.id} 的范围外改动：${clip(outside.slice(0, 20).join('、'), 600)}`,
                fix_hint: '只修改该分片 scope 内的文件；范围外改动不会被合并。',
              }],
            }
          } else {
            verdict = await reviewArtifact({
              input,
              artifactCwd: workDir,
              attempt,
              reportText: reportForDisplay,
              delta,
              truncated,
              previousIssues,
              referencedPaths,
              history,
              verification,
              scanScope: subtask.scope,
            })
          }
        }
        const row = {
          round: attempt,
          subtask_id: subtask.id,
          worker_stop: worker.stopReason,
          passed: verdict.passed === true,
          ...(typeof verdict.score === 'number' ? { score: verdict.score } : {}),
          summary: typeof verdict.summary === 'string' ? verdict.summary : '',
          issues: Array.isArray(verdict.issues) ? verdict.issues : [],
          changed_files: delta.changed,
          added_files: delta.added,
          removed_files: delta.removed,
          change_count: delta.total,
          scan_status: truncated ? 'partial' : 'complete',
          worker_route: workerRouteLabel,
          reviewer_route: reviewerRouteLabel,
          worker_report: clip(reportForDisplay, 4000),
          verification: {
            status: verification.status,
            commands: verification.commands,
            ...(verification.notes ? { notes: verification.notes } : {}),
            ...(verification.error ? { error: verification.error } : {}),
          },
          ...(verdict.evidenceRound ? { evidence_round: verdict.evidenceRound } : {}),
        }
        history.push(row)
        previousAttempt = reportForDisplay
        previousIssues = Array.isArray(verdict.issues) ? verdict.issues : []
        summary = row.summary
        answer = reportForDisplay
        lastVerification = verification

        if (verdict.scopeViolation) {
          stoppedReason = 'scope-violation'
          break
        }
        if (verdict.invalid) {
          stoppedReason = 'invalid-review'
          break
        }
        if (verdict.interrupted) {
          stoppedReason = 'plugin-reloaded'
          break
        }
        if (verdict.passed === true) {
          passed = true
          stoppedReason = 'approved'
          break
        }
        if (stoppedReason === 'aborted') break
        const unchanged = delta.total === 0
        const stalled = previousUnchanged && unchanged
        previousUnchanged = unchanged
        if (stalled) {
          stoppedReason = 'no-progress'
          summary = `${summary}（连续两轮该分片范围零变化，提前终止）`
          break
        }
        if (attempt >= maxRounds) {
          stoppedReason = 'max-rounds'
          break
        }
        if (signal?.aborted) {
          stoppedReason = 'aborted'
          break
        }
      }

      if (passed) {
        const finalWork = beforeSnapshot
        const cumulativeRaw = diffSnapshots(initialWorkSnapshot, finalWork)
        const cumulativeOutside = [...cumulativeRaw.added, ...cumulativeRaw.changed, ...cumulativeRaw.removed]
          .filter((path) => !fileInScopes(path, subtask.scope))
        if (finalWork.truncated) {
          passed = false
          stoppedReason = 'scope-violation'
          summary = '最终隔离副本指纹扫描被截断，无法确认改动范围，未合并'
        } else if (cumulativeOutside.length > 0) {
          passed = false
          stoppedReason = 'scope-violation'
          summary = `worker 修改了允许范围外的文件，未合并：${clip(cumulativeOutside.slice(0, 12).join('、'), 400)}`
        } else {
          const cumulative = filterDeltaByScopes(cumulativeRaw, subtask.scope)
          await mergeIsolatedChanges(workDir, cwd, cumulative)
        }
      }

      return {
        id: subtask.id,
        task: subtask.task,
        acceptance: subtask.acceptance,
        scope: subtask.scope,
        passed,
        rounds: history.length,
        stopped_reason: stoppedReason,
        summary,
        answer,
        worker_route: workerRouteLabel,
        reviewer_route: reviewerRouteLabel,
        history,
        lastVerification,
      }
    }

    const results = new Array(subtasks.length)
    let nextIndex = 0
    async function workerPool() {
      while (true) {
        if (signal?.aborted) return
        const index = nextIndex
        nextIndex += 1
        if (index >= subtasks.length) return
        const subtask = subtasks[index]
        let workspace
        try {
          workspace = await createIsolatedWorkspace(cwd)
        } catch (error) {
          results[index] = failedResult(
            subtask,
            `无法为分片创建隔离工作副本：${error instanceof Error ? error.message : String(error)}`,
            signal?.aborted ? 'aborted' : 'subtask-error',
          )
          continue
        }
        try {
          results[index] = await runOneSubtask(subtask, workspace)
        } catch (error) {
          results[index] = failedResult(subtask, `分片执行异常：${error instanceof Error ? error.message : String(error)}`, signal?.aborted ? 'aborted' : 'subtask-error')
        } finally {
          if (workspace) await workspace.cleanup().catch(() => {})
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, subtasks.length) }, () => workerPool()))
    for (let index = 0; index < subtasks.length; index += 1) {
      if (!results[index]) results[index] = failedResult(subtasks[index], '任务已取消，分片未执行。', signal?.aborted ? 'aborted' : 'subtask-error')
    }

    const subtaskResults = results
    const flatHistory = subtaskResults.flatMap((item) => item.history)
    const failed = subtaskResults.filter((item) => !item.passed)
    const publicSubtasks = subtaskResults.map(({ lastVerification, ...rest }) => rest)
    const combinedReports = subtaskResults.map((item) => `## ${item.id}\n${item.answer}`).join('\n\n')
    const parallelInfo = {
      enabled: runConfig.parallel.enabled === true,
      concurrency,
      maxWorkers: runConfig.parallel.maxWorkers,
    }

    if (failed.length > 0) {
      const summary = subtasks.length === 1
        ? `分片 ${failed[0].id} 未通过：${failed[0].summary}`
        : `并行分片未全部通过：${failed.map((item) => `${item.id}（${item.stopped_reason}：${clip(item.summary, 160)}）`).join('；')}`
      const stoppedReason = signal?.aborted
        ? 'aborted'
        : subtasks.length === 1
          ? failed[0].stopped_reason
          : failed.some((item) => item.stopped_reason === 'scope-violation')
            ? 'scope-violation'
            : 'subtask-failed'
      return {
        passed: false,
        rounds: flatHistory.length,
        worker_route: workerRouteLabel,
        reviewer_route: reviewerRouteLabel,
        summary,
        answer: clip(combinedReports, 16000),
        history: flatHistory,
        stopped_reason: stoppedReason,
        route_choice: routeChoiceFinal,
        ...(warning ? { warning } : {}),
        subtasks: publicSubtasks,
        parallel: parallelInfo,
        human: {
          ...human,
          decisions: 0,
          acceptanceFinal,
        },
      }
    }

    const finalSnapshot = await snapshotWorkspace(cwd, fullScanOptions, signal)
    const globalDelta = diffSnapshots(initialBaseline, finalSnapshot)
    const allScopes = subtasks.flatMap((item) => item.scope)
    const unowned = [
      ...globalDelta.added,
      ...globalDelta.changed,
      ...globalDelta.removed,
    ].filter((path) => !fileInScopes(path, allScopes))
    if (finalSnapshot.truncated || unowned.length > 0) {
      const problems = []
      if (finalSnapshot.truncated) problems.push('最终工作区指纹扫描被截断，无法确认所有改动都属于分片范围')
      if (unowned.length > 0) problems.push(`检测到分片范围之外的改动：${clip(unowned.slice(0, 30).join('、'), 1000)}${unowned.length > 30 ? ` 等 ${unowned.length} 个文件` : ''}`)
      const summary = `并行分片存在范围问题：${problems.join('；')}`
      const issues = [
        ...(finalSnapshot.truncated ? [{ severity: 'blocker', problem: '最终工作区指纹扫描不完整', fix_hint: '提高扫描上限后重试' }] : []),
        ...(unowned.length > 0 ? [{ severity: 'blocker', problem: `检测到未归属任何分片的改动：${clip(unowned.slice(0, 20).join('、'), 600)}`, fix_hint: '主模型检查这些文件，将其归入对应分片或恢复；并行分片只能修改各自 scope 内的文件。' }] : []),
      ]
      return {
        passed: false,
        rounds: flatHistory.length,
        worker_route: workerRouteLabel,
        reviewer_route: reviewerRouteLabel,
        summary,
        answer: subtasks.length === 1 ? failed[0].answer : clip(combinedReports, 16000),
        history: flatHistory,
        stopped_reason: 'scope-violation',
        route_choice: routeChoiceFinal,
        ...(warning ? { warning } : {}),
        subtasks: publicSubtasks,
        ...(subtasks.length > 1 ? {
          integration: {
            passed: false,
            rounds: 0,
            stopped_reason: 'scope-violation',
            summary,
            answer: '',
            issues,
            history: [],
          },
        } : {}),
        parallel: parallelInfo,
        human: {
          ...human,
          decisions: 0,
          acceptanceFinal,
        },
      }
    }

    // 单个分片已经通过它自己的独立审核，且全局指纹没有额外改动，不需要再做一次空壳集成审核。
    if (subtasks.length === 1) {
      const only = subtaskResults[0]
      return {
        passed: true,
        rounds: only.rounds,
        worker_route: workerRouteLabel,
        reviewer_route: reviewerRouteLabel,
        summary: only.summary,
        answer: only.answer,
        history: only.history,
        stopped_reason: only.stopped_reason,
        route_choice: routeChoiceFinal,
        ...(warning ? { warning } : {}),
        subtasks: publicSubtasks,
        parallel: parallelInfo,
        human: {
          ...human,
          decisions: 0,
          acceptanceFinal,
        },
      }
    }

    const integrationInput = { task, acceptance: acceptanceFinal, context: contextText, cwd }
    let integrationReferenced = []
    try {
      integrationReferenced = await resolveReferencedPaths(cwd, [task, acceptanceFinal, contextText], runConfig.workspaceScan.ignore, signal)
    } catch {
      integrationReferenced = []
    }
    const integrationReport = [
      '并行分片均已通过各自独立审核。请对最终集成结果做整体复核，检查分片合并后的接口衔接、整体验收标准和回归风险。',
      '注意：插件在最终集成阶段只审核现有材料，没有启动新的集成 worker，也没有重新执行任何命令或测试。各分片的验证记录见下文与各自 history，不能替代合并后的集成验证；如果总体验收要求运行构建/测试/命令，请按证据不足处理。',
      `【总体目标】\n${task}`,
      acceptanceFinal.length > 0 ? `【总体验收标准】\n${acceptanceFinal}` : '',
      contextText.length > 0 ? `【补充上下文】\n${contextText}` : '',
      '【各分片结果】',
      ...subtaskResults.map((item) => {
        const verification = item.lastVerification
        const commandCount = Array.isArray(verification.commands) ? verification.commands.length : 0
        return `### ${item.id}（${item.scope.join('、')}，${item.rounds} 轮通过）\n分片验证记录：${verification.status}，${commandCount} 条命令（插件未在集成阶段重新执行）\n${clip(item.summary, 300)}\n${clip(item.answer, 1000)}`
      }),
    ].filter((line) => line.length > 0).join('\n\n')
    const integrationVerification = {
      status: 'missing',
      commands: [],
      notes: '最终集成审核阶段没有执行任何新命令；各分片验证记录见各自 history，不能替代合并后的集成验证。',
    }
    const integrationVerdict = await reviewArtifact({
      input: integrationInput,
      attempt: 1,
      reportText: integrationReport,
      delta: globalDelta,
      truncated: false,
      previousIssues: [],
      referencedPaths: integrationReferenced,
      history: flatHistory,
      verification: integrationVerification,
      scanScope: [],
    })
    const integrationRow = {
      round: 1,
      subtask_id: 'integration',
      worker_stop: 'completed',
      passed: integrationVerdict.passed === true,
      ...(typeof integrationVerdict.score === 'number' ? { score: integrationVerdict.score } : {}),
      summary: typeof integrationVerdict.summary === 'string' ? integrationVerdict.summary : '',
      issues: Array.isArray(integrationVerdict.issues) ? integrationVerdict.issues : [],
      changed_files: globalDelta.changed,
      added_files: globalDelta.added,
      removed_files: globalDelta.removed,
      change_count: globalDelta.total,
      scan_status: 'complete',
      worker_route: workerRouteLabel,
      reviewer_route: reviewerRouteLabel,
      worker_report: clip(integrationReport, 4000),
      verification: {
        status: integrationVerification.status,
        commands: integrationVerification.commands,
        notes: integrationVerification.notes,
      },
      ...(integrationVerdict.evidenceRound ? { evidence_round: integrationVerdict.evidenceRound } : {}),
    }
    const integrationPassed = integrationVerdict.passed === true && !integrationVerdict.invalid && !integrationVerdict.interrupted
    const integrationStopped = integrationVerdict.invalid
      ? 'invalid-review'
      : integrationVerdict.interrupted
        ? 'plugin-reloaded'
        : integrationPassed ? 'approved' : 'integration-rejected'
    const integration = {
      passed: integrationPassed,
      rounds: 1,
      stopped_reason: integrationStopped,
      summary: integrationRow.summary,
      answer: integrationReport,
      ...(integrationRow.issues.length > 0 ? { issues: integrationRow.issues } : {}),
      history: [integrationRow],
    }
    const history = [...flatHistory, integrationRow]
    return {
      passed: integrationPassed,
      rounds: history.length,
      worker_route: workerRouteLabel,
      reviewer_route: reviewerRouteLabel,
      summary: integrationRow.summary || (integrationPassed ? '并行分片与最终集成审核均通过' : '最终集成审核未通过'),
      answer: clip(combinedReports, 16000),
      history,
      stopped_reason: integrationStopped,
      route_choice: routeChoiceFinal,
      ...(warning ? { warning } : {}),
      subtasks: publicSubtasks,
      integration,
      parallel: parallelInfo,
      human: {
        ...human,
        decisions: 0,
        acceptanceFinal,
      },
    }
  }

  // ---------------------------------------------------------------- relay 工具

  const relayParameters = {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: '要做的事。写清楚目标与范围，worker 拿到的就是这段话。',
      },
      acceptance: {
        type: 'string',
        description: '验收标准。逐条列出可检查的条件（文件存在、命令通过、输出匹配、数值正确等）。不写就会让审核方凭任务本身判断，容易放水。',
      },
      context: {
        type: 'string',
        description: '可选补充上下文：相关文件路径、既有约定、已知坑、不能动的范围。',
      },
      subtasks: {
        type: 'array',
        description: '可选：主模型显式拆分的独立分片子任务。每个分片必须给出 task、acceptance 和 scope（允许修改的工作区相对路径）；各分片 scope 互不重叠，且需位于调用方的全局 scope 内。每个显式分片始终使用独立临时工作副本；设置页开启“允许并行分片”时并发执行，关闭时按顺序执行。不传 subtasks 时保持原有单 worker 串行行为。',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '可选分片 id，必须唯一；省略自动生成 subtask-1、subtask-2…' },
            task: { type: 'string', description: '分片任务内容。' },
            acceptance: { type: 'string', description: '该分片独立的验收标准。' },
            context: { type: 'string', description: '该分片补充上下文，可选。' },
            scope: {
              type: 'array',
              items: { type: 'string' },
              description: '只允许该 worker 修改的工作区相对文件/目录路径，例如 ["src/server"]。不能是绝对路径、.. 或通配符，且不能与其他分片重叠。',
            },
          },
          required: ['task', 'acceptance', 'scope'],
          additionalProperties: false,
        },
      },
      worker: {
        type: 'object',
        description: `执行者（worker）的模型路由。可省略：省略时若你在界面里选择了自定义路由就用你选的，否则用默认路由（${config.worker.provider}/${config.worker.model}）。只有需要为这一次任务指定执行者时才传。`,
        properties: {
          provider: { type: 'string', description: 'LLM provider id。' },
          model: { type: 'string', description: '模型 id。' },
          reasoning_effort: { type: 'string', description: '推理强度，省略则用模型默认。' },
        },
        additionalProperties: false,
      },
      reviewer: {
        type: 'object',
        description: `审核者（reviewer）的模型路由。可省略：省略时若你在界面里选择了自定义路由就用你选的，否则用默认路由（${config.reviewer.provider}/${config.reviewer.model}）。只有需要为这一次任务指定审核者时才传。`,
        properties: {
          provider: { type: 'string', description: 'LLM provider id。' },
          model: { type: 'string', description: '模型 id。' },
          reasoning_effort: { type: 'string', description: '推理强度，省略则用模型默认。' },
        },
        additionalProperties: false,
      },
      max_rounds: {
        type: 'integer',
        description: '最多几轮（含首轮），1-6，默认 3。',
      },
      verify_workspace: {
        type: 'boolean',
        description: '是否对工作目录做改动指纹比对，默认开启。纯咨询类、或只核对既有文件的任务可以关掉；'
          + '关掉只是没有「哪些文件变了」的清单，审核方仍会收到任务里点名文件的实际内容。',
      },
      scope: {
        type: 'array',
        description: '限定指纹比对的子路径，例如 ["src/api"]。可以是相对当前工作目录的路径，'
          + '也可以是绝对路径（项目在别的盘/目录时必须用绝对路径，否则扫不到）。'
          + '省略则比对整个工作目录。工作目录被多个会话共用时强烈建议指定，'
          + '否则别的会话写的文件会被算到执行者头上。',
        items: { type: 'string' },
      },
      workspace: {
        type: 'string',
        description: '实际被修改的项目根目录（绝对路径）。当前会话的工作目录与要改的项目不在同一处时必填——'
          + '例如会话在 D:\\workspace，而任务要改 D:\\webgis\\some-project。'
          + '指定后，指纹比对、改动文件内容读取、以及执行者的工作目录都会以它为准。'
          + '省略则使用当前会话的工作目录。',
      },
    },
    required: ['task'],
    additionalProperties: false,
  }

  const historyItemSchema = {
    type: 'object',
    properties: {
      round: { type: 'integer' },
      worker_stop: { type: 'string' },
      passed: { type: 'boolean' },
      score: { type: 'number' },
      summary: { type: 'string' },
      issues: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            severity: { type: 'string' },
            problem: { type: 'string' },
            fix_hint: { type: 'string' },
          },
          required: ['severity', 'problem', 'fix_hint'],
          additionalProperties: false,
        },
      },
      changed_files: { type: 'array', items: { type: 'string' } },
      added_files: { type: 'array', items: { type: 'string' } },
      removed_files: { type: 'array', items: { type: 'string' } },
      change_count: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
      scan_status: { type: 'string' },
      worker_route: { type: 'string', description: '本轮执行者路由 provider/model。' },
      reviewer_route: { type: 'string', description: '本轮审核方路由 provider/model。' },
      worker_report: { type: 'string', description: '本轮执行者交回的完整报告。' },
      verification: {
        type: 'object',
        description: '本轮执行者在报告末尾按协议回传的结构化验证记录（命令、退出码、原始输出）；插件只校验格式并原样呈现，未重新执行命令。',
        properties: {
          status: { type: 'string', description: 'ok=格式完整；missing=报告里没有该块；invalid=有块但格式非法。' },
          commands: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                command: { type: 'string' },
                exit_code: {
                  description: '命令退出码；无法取得时（例如被信号终止）为 null。',
                  oneOf: [{ type: 'integer' }, { type: 'null' }],
                },
                output: { type: 'string' },
              },
              required: ['command', 'exit_code', 'output'],
              additionalProperties: false,
            },
          },
          notes: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['status', 'commands'],
        additionalProperties: false,
      },
      evidence_round: {
        type: 'integer',
        description: '审核方说材料不够后，插件补材料重审了几次（不消耗执行轮次）。0 表示一次补审都没有。',
      },
      subtask_id: { type: 'string', description: '并行分片 id；integration 表示最终集成审核。普通单 worker 任务省略。' },
    },
    required: ['round', 'worker_stop', 'passed', 'summary', 'issues', 'change_count', 'scan_status'],
    additionalProperties: false,
  }
  const cloneHistoryItemSchema = () => JSON.parse(JSON.stringify(historyItemSchema))

  const relayOutputSchema = {
    type: 'object',
    properties: {
      passed: { type: 'boolean', description: '最终是否通过审核。' },
      rounds: { type: 'integer', description: '实际用掉的轮数。' },
      worker_route: { type: 'string', description: '执行者路由 provider/model。' },
      reviewer_route: { type: 'string', description: '审核方路由 provider/model。' },
      summary: { type: 'string', description: '最终审核结论。' },
      answer: { type: 'string', description: '最后一轮执行者的交付报告。' },
      history: {
        type: 'array',
        description: '每轮的审核结果与工作区变更。',
        items: cloneHistoryItemSchema(),
      },
      subtasks: {
        type: 'array',
        description: '并行分片模式下，每个分片的任务、范围、路由、轮次与审核结论。',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            task: { type: 'string' },
            acceptance: { type: 'string' },
            scope: { type: 'array', items: { type: 'string' } },
            passed: { type: 'boolean' },
            rounds: { type: 'integer' },
            stopped_reason: { type: 'string' },
            summary: { type: 'string' },
            answer: { type: 'string' },
            worker_route: { type: 'string' },
            reviewer_route: { type: 'string' },
            history: { type: 'array', items: cloneHistoryItemSchema() },
          },
          required: ['id', 'task', 'acceptance', 'scope', 'passed', 'rounds', 'stopped_reason', 'summary', 'answer', 'worker_route', 'reviewer_route', 'history'],
          additionalProperties: false,
        },
      },
      integration: {
        type: 'object',
        description: '并行分片都通过后的最终集成审核结果。',
        properties: {
          passed: { type: 'boolean' },
          rounds: { type: 'integer' },
          stopped_reason: { type: 'string' },
          summary: { type: 'string' },
          answer: { type: 'string' },
          issues: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                severity: { type: 'string' },
                problem: { type: 'string' },
                fix_hint: { type: 'string' },
              },
              required: ['severity', 'problem', 'fix_hint'],
              additionalProperties: false,
            },
          },
          history: { type: 'array', items: cloneHistoryItemSchema() },
        },
        required: ['passed', 'rounds', 'stopped_reason', 'summary', 'answer', 'history'],
        additionalProperties: false,
      },
      parallel: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          concurrency: { type: 'integer' },
          maxWorkers: { type: 'integer' },
        },
        required: ['enabled', 'concurrency', 'maxWorkers'],
        additionalProperties: false,
      },
      stopped_reason: { type: 'string', description: '为什么停下：approved / human-accepted / handoff-to-caller / human-stopped / declined / relay-not-used / invalid-review / confirmation-missing / max-rounds / no-progress / aborted / plugin-reloaded / subtask-failed / integration-rejected / scope-violation。' },
      route_choice: { type: 'string', description: '这次模型路由是怎么来的：default=用户选了默认路由或未作答，custom=用户自己选择了路由，caller=调用方已显式指定，unavailable=环境没有交互服务或问不到人而沿用当前路由。' },
      warning: { type: 'string', description: '需要提醒用户的地方，例如 worker 与 reviewer 用了同一个模型。' },
      human: {
        type: 'object',
        description: '人在环上的执行情况：谁在哪一步被问到、问了什么、答了什么。',
        properties: {
          available: { type: 'boolean', description: '当前环境能不能问到人。' },
          confirmed: { type: 'boolean', description: '派发前的确认清单是否真的过目了。' },
          mode: { type: 'string', description: '被驳回后何时征求人意见：always / threshold / off。' },
          decisions: { type: 'integer', description: '实际由人拍板的次数。' },
          roadmap: { type: 'array', items: { type: 'string' }, description: '两个人机节点分别走到哪了。' },
          notes: { type: 'array', items: { type: 'string' }, description: '人说过的话与选择。' },
          acceptanceFinal: { type: 'string', description: '最终交给审核方的验收标准（可能被你在确认清单里改写）。' },
          routeSwitches: {
            type: 'array',
            items: { type: 'string' },
            description: '升级时你要求换执行者的记录；每一项都表示真的切换了路由，而不是只记下来。',
          },
          guidance: {
            type: 'array',
            items: { type: 'string' },
            description: '你在升级节点给出的直接指示，已逐条注入下一轮执行者的提示词。',
          },
        },
      },
    },
    required: ['passed', 'rounds', 'worker_route', 'reviewer_route', 'summary', 'answer', 'history', 'stopped_reason'],
    additionalProperties: false,
  }

  // 给模型看的默认路由摘要：只在配置仍是默认值时描述为「默认路由」，不写具体模型 id，
  // 也不提任何配置文件；用户在对话里选择或调用时传参即可覆盖。
  const routeSummary = `当前默认路由：worker=${config.worker.provider}/${config.worker.model}，reviewer=${config.reviewer.provider}/${config.reviewer.model}。`

  const relayDefinition = {
    name: config.toolName,
    description: [
      '把一个任务派给独立子代理执行，再由另一个模型独立审核，不通过就带着驳回意见打回重做，直到通过或轮次用尽。',
      '',
      '可选工具：用户明确要求，或复杂、多文件、高风险任务确需独立审核时才调用。简单修改、问答和查询由主模型直接处理。',
      '',
      '工作方式：worker 是完整子代理，能读写文件和执行命令；reviewer 是一次无工具的模型调用，只判定不施工，因此不可能顺手改坏东西。',
      '每轮会对工作目录做内容哈希指纹比对（size + mtime + SHA-256），worker 声称完成但工作区零变化会被当作证据交给审核方。',
      '指纹比对是**整个工作目录**的，如果该目录同时被别的会话写入，务必用 scope 参数限定到本任务的子路径，否则会误判。',
      '两轮指纹完全相同时提前终止，不空转。',
      'worker 必须在报告末尾用 <!-- relay-verification --> 标记回传结构化验证记录（命令、退出码、原始输出）；插件解析后原样交给审核方核对，但不会重新执行这些命令。',
      '',
      '使用 relay 前会先问你是否要用这个插件：它适合复杂、多文件、高风险且需要独立审核的任务，会增加模型调用和等待时间。选择使用后，再问你使用默认路由还是自己选择 worker（执行者）和 reviewer（审核者）；用户也可以直接传 worker / reviewer 参数指定这一轮用的模型。',
      '并行分片：当多个独立模块可由不同 worker 同时修改时，可传 subtasks（每个分片含 task / acceptance / scope；scope 为允许修改的工作区相对路径，各分片互不重叠且需位于全局 scope 内）。每个显式分片始终使用独立临时工作副本，分片审核通过且改动全部在 scope 内时才合并回原工作区；设置页「允许并行分片」只决定并发还是串行执行。不传 subtasks 时保持原有单 worker 串行行为。单分片不重复集成审核；多分片通过后做一次只审核现有材料的最终集成审核，不会重新执行测试。',
      routeSummary,
      '',
      '人工节点（MonarchAgents 那套「确认清单 + 升级拍板」）：',
      '· 派发前先给用户一份确认清单（任务、验收标准、指纹范围、两条路由、轮次），可当场改验收标准、选择人机节点何时介入。',
      '· 人机节点有三种：每次驳回都问 / 连续驳回 N 轮才问 / 不问。',
      '· 被问到时可选择：继续重做、我都改好了照此接收（你的拍板权威高于审核方）、别跑了到此为止、换一个执行者、主模型自己修改自己测试。',
      '· 默认未确认不派发；用户拒绝后直接处理原任务，不得再次调用。选择先别动手时等待用户调整。',
    ].join('\n'),
    parameters: relayParameters,
    output: {
      schema: relayOutputSchema,
      render: (_args, value) => {
        if (value?.stopped_reason === 'relay-not-used') return [{ type: 'text', text: value.answer }]
        const lines = []
        const status = { approved: '✅ 审核通过', 'human-accepted': '人工接收', 'human-stopped': '已停止',
          'handoff-to-caller': '主模型接手', declined: '未派发', aborted: '已中断', 'invalid-review': '审核结果无效', 'confirmation-missing': '未获得确认',
          'max-rounds': '达到轮次上限', 'no-progress': '无进展，已停止', 'plugin-reloaded': '审核中断',
          'subtask-failed': '分片未全部通过', 'integration-rejected': '集成审核未通过', 'scope-violation': '存在范围外改动' }
        if (value?.stopped_reason === 'declined') return [{ type: 'text', text: value.summary }]
        lines.push(`${status[value?.stopped_reason] ?? '未获得审核结论'}（${value?.rounds ?? 0} 轮）`)
        lines.push(`worker: ${value?.worker_route ?? '?'}　reviewer: ${value?.reviewer_route ?? '?'}`)
        if (value?.warning) lines.push(`⚠️ ${value.warning}`)
        const human = value?.human
        if (human !== undefined && human !== null && typeof human === 'object') {
          lines.push('\n👤 人工节点')
          for (const step of Array.isArray(human.roadmap) ? human.roadmap : []) lines.push(`  · ${step}`)
          if (human.acceptanceFinal !== undefined && human.acceptanceFinal !== '') {
            lines.push(`  · 最终验收标准：${clip(human.acceptanceFinal, 300)}`)
          }
          for (const note of Array.isArray(human.notes) ? human.notes : []) lines.push(`  · ${note}`)
        }
        const history = Array.isArray(value?.history) ? value.history : []
        for (const entry of history) {
          const mark = entry.passed ? '通过' : '驳回'
          const score = typeof entry.score === 'number' ? ` ${entry.score}分` : ''
          const scan = entry.scan_status === 'disabled' || entry.change_count === null
            ? '未检查文件改动'
            : entry.scan_status === 'partial'
              ? '文件检查不完整'
              : `工作区变更 ${entry.change_count} 个文件`
          const stage = entry.subtask_id ? (entry.subtask_id === 'integration' ? '集成审核' : `分片 ${entry.subtask_id} · 第 ${entry.round} 轮`) : `第 ${entry.round} 轮`
          lines.push(`\n— ${stage}：${mark}${score}（${scan}）`)
          if (typeof entry.evidence_round === 'number' && entry.evidence_round > 0) {
            lines.push(`  补证重审：${entry.evidence_round} 次（审核方要材料，插件补完再判，未额外消耗执行轮次）`)
          }
          const verification = entry.verification
          if (verification !== undefined && verification !== null && typeof verification === 'object') {
            const commands = Array.isArray(verification.commands) ? verification.commands : []
            if (verification.status === 'ok') {
              lines.push(`  验证记录：${commands.length} 条命令（插件只校验格式并原样呈现，未重新执行）`)
              for (const command of commands.slice(0, 8)) {
                const exit = command.exit_code === null ? '无退出码' : `退出码 ${command.exit_code}`
                lines.push(`    · ${clip(String(command.command ?? ''), 120)} → ${exit}`)
              }
            } else if (verification.status === 'invalid') {
              lines.push(`  验证记录格式非法：${clip(String(verification.error ?? ''), 200)}`)
            } else {
              lines.push('  验证记录：执行者未按协议回传结构化验证记录')
            }
          }
          if (entry.summary) lines.push(`  结论：${entry.summary}`)
          if (Array.isArray(entry.issues) && entry.issues.length > 0) {
            for (const issue of entry.issues) {
              lines.push(`  · [${issue.severity}] ${issue.problem}`)
            }
          }
          const touched = [...(entry.changed_files ?? []), ...(entry.added_files ?? [])]
          if (touched.length > 0) lines.push(`  改动：${touched.slice(0, 12).join(', ')}${touched.length > 12 ? ` …共 ${touched.length} 个` : ''}`)
        }
        lines.push('\n——— 最终交付报告 ———')
        lines.push(typeof value?.answer === 'string' && value.answer.length > 0 ? value.answer : '（执行者没有留下报告）')
        return [{ type: 'text', text: lines.join('\n') }]
      },
      // 浏览器卡片读这份投影：必须是无损 JSON（不能有 undefined / Date / Map / 函数）。
      presentationMeta: (_args, value) => {
        const history = Array.isArray(value?.history) ? value.history : []
        return {
          kind: 'relay',
          passed: value?.passed === true,
          rounds: typeof value?.rounds === 'number' ? value.rounds : history.length,
          worker: typeof value?.worker_route === 'string' ? value.worker_route : '',
          reviewer: typeof value?.reviewer_route === 'string' ? value.reviewer_route : '',
          stopped: typeof value?.stopped_reason === 'string' ? value.stopped_reason : '',
          summary: clip(typeof value?.summary === 'string' ? value.summary : '', 400),
          summaryShort: clip((typeof value?.summary === 'string' ? value.summary : '').replace(/\s+/g, ' ').trim(), 80),
          answer: clip(typeof value?.answer === 'string' ? value.answer : '', 4000),
          warning: typeof value?.warning === 'string' ? clip(value.warning, 300) : '',
          human: (() => {
            const raw = value?.human
            if (raw === null || raw === undefined || typeof raw !== 'object') {
              return { available: false, confirmed: false, mode: '', decisions: 0, roadmap: [], notes: [] }
            }
            return {
              available: raw.available === true,
              confirmed: raw.confirmed === true,
              mode: typeof raw.mode === 'string' ? raw.mode : '',
              decisions: typeof raw.decisions === 'number' ? raw.decisions : 0,
              roadmap: (Array.isArray(raw.roadmap) ? raw.roadmap : []).slice(0, 6).map((step) => clip(String(step), 160)),
              notes: (Array.isArray(raw.notes) ? raw.notes : []).slice(-8).map((note) => clip(String(note), 200)),
            }
          })(),
          rounds_detail: history.slice(0, 12).map((entry) => {
            const issues = Array.isArray(entry?.issues) ? entry.issues : []
            const files = [
              ...(Array.isArray(entry?.changed_files) ? entry.changed_files : []),
              ...(Array.isArray(entry?.added_files) ? entry.added_files : []),
            ]
            return {
              round: typeof entry?.round === 'number' ? entry.round : 0,
              subtaskId: typeof entry?.subtask_id === 'string' ? entry.subtask_id : '',
              passed: entry?.passed === true,
              stopped: typeof entry?.stopped_reason === 'string' ? entry.stopped_reason : '',
              ...typeof entry?.score === 'number' ? { score: entry.score } : {},
              summary: clip(typeof entry?.summary === 'string' ? entry.summary : '', 300),
              changeCount: entry?.change_count ?? null,
              scanStatus: entry?.scan_status ?? 'legacy',
              issues: issues.slice(0, 8).map((issue) => ({
                severity: typeof issue?.severity === 'string' ? issue.severity : 'major',
                problem: clip(typeof issue?.problem === 'string' ? issue.problem : '', 240),
                hint: clip(typeof issue?.fix_hint === 'string' ? issue.fix_hint : '', 200),
              })),
              files: files.slice(0, 60),
              workerRoute: typeof entry?.worker_route === 'string' ? entry.worker_route : '',
              reviewerRoute: typeof entry?.reviewer_route === 'string' ? entry.reviewer_route : '',
              evidenceRound: typeof entry?.evidence_round === 'number' ? entry.evidence_round : 0,
              report: clip(typeof entry?.worker_report === 'string' ? entry.worker_report : '', 3000),
              verification: (() => {
                const raw = entry?.verification
                if (raw === null || raw === undefined || typeof raw !== 'object') {
                  return { status: 'missing', commands: [] }
                }
                return {
                  status: typeof raw.status === 'string' ? raw.status : 'missing',
                  commands: (Array.isArray(raw.commands) ? raw.commands : []).slice(0, 12).map((item) => ({
                    command: clip(typeof item?.command === 'string' ? item.command : '', 300),
                    exit_code: typeof item?.exit_code === 'number' && Number.isFinite(item.exit_code) ? item.exit_code : null,
                    output: clip(typeof item?.output === 'string' ? item.output : '', 2000),
                  })),
                  ...typeof raw.notes === 'string' && raw.notes.length > 0 ? { notes: clip(raw.notes, 300) } : {},
                  ...typeof raw.error === 'string' && raw.error.length > 0 ? { error: clip(raw.error, 300) } : {},
                }
              })(),
            }
          }),
          subtaskTasks: (() => {
            const raw = Array.isArray(value?.subtasks) ? value.subtasks : []
            const tasks = {}
            for (const item of raw) {
              if (item !== null && typeof item === 'object' && typeof item.id === 'string') {
                tasks[item.id] = clip(typeof item.task === 'string' ? item.task : '', 200)
              }
            }
            return tasks
          })(),
        }
      },
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `派活并审核：${clip(String(args?.task ?? ''), 60)}`,
      kind: 'other',
      rawInput: args?.task,
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError === true ? 'relay 执行失败' : 'relay 审核环结束',
    }),
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('relay: 需要在一个代理回合内调用（exec.agent 为空）')
      const signal = exec.signal
      signal?.throwIfAborted?.()
      // 设置页通过 volatile Config 热更新；每次执行都读取当前值。
      config = normalizeConfig(rawConfig)

      const task = typeof args?.task === 'string' ? args.task.trim() : ''
      if (task.length === 0) throw new Error('relay: task 不能为空')
      const subtasks = validateSubtasks(args?.subtasks)
      const acceptance = typeof args?.acceptance === 'string' ? args.acceptance.trim() : ''
      const contextText = typeof args?.context === 'string' ? args.context.trim() : ''
      const maxRounds = clampInt(args?.max_rounds, config.maxRounds, 1, 6)
      const scanEnabled = config.workspaceScan.enabled && args?.verify_workspace !== false
      if (subtasks.length > 0 && !scanEnabled) {
        throw new Error('relay: subtasks 分片模式需要启用工作区指纹比对（verify_workspace 不能为 false，且 workspaceScan.enabled 必须为 true）')
      }
      // 本次调用可以临时收窄指纹比对范围（相对工作目录的子路径）。
      const scanArgs = Array.isArray(args?.scope) ? args.scope : (typeof args?.scope === 'string' ? [args.scope] : [])
      const scanScope = normalizeIncludes(scanArgs.length > 0 ? scanArgs : config.workspaceScan.include)
      const scanOptions = { ...config.workspaceScan, include: scanScope }

      // worker 路由可以被人在「模型路由」问题或升级节点改掉（「换成 yg/gpt-6.1-sol」），所以用 let。
      // 调用方是否显式给了完整路由：只要 worker / reviewer 有一项没给全，就在派发前问用户
      // 用默认路由还是自己选。默认值仍然来自 config（DSH 账号自带模型）。
      const workerSpecified = typeof args?.worker === 'object' && args.worker !== null
        && typeof args.worker.provider === 'string' && args.worker.provider.trim().length > 0
        && typeof args.worker.model === 'string' && args.worker.model.trim().length > 0
      const reviewerSpecified = typeof args?.reviewer === 'object' && args.reviewer !== null
        && typeof args.reviewer.provider === 'string' && args.reviewer.provider.trim().length > 0
        && typeof args.reviewer.model === 'string' && args.reviewer.model.trim().length > 0
      let workerRoute = resolveRoute(args?.worker, config.worker, parent)
      let reviewerRoute = resolveRoute(args?.reviewer, config.reviewer, parent)
      // 只有明确关闭使用确认和派发确认，才允许无人值守运行。
      const humanService = resolveUserQuestions(ctx)
      const humanAvailable = humanService !== undefined && !isDelegatedCaller(parent)
      const confirmEnabled = config.humanReview.confirmBeforeStart && humanAvailable
      // 调用方没写全 worker/reviewer → 派发前询问用默认路由还是自己选。
      // 独立于 confirmBeforeStart：即使确认清单被关掉，只要问得到人且路由没写全就会问。
      const routeAskEnabled = config.humanReview.confirmRoute && humanAvailable && (!workerSpecified || !reviewerSpecified)
      const relayChoiceEnabled = config.humanReview.confirmRelay && humanAvailable
      const effectiveEscalateAfter = config.humanReview.escalateAfter > 0
        ? Math.max(1, Math.min(config.humanReview.escalateAfter, maxRounds))
        : 0
      let routeChoice = ''
      let humanNotes = []
      let humanMode = 'threshold'
      let acceptanceFinal = acceptance
      let confirmed = false
      const subtaskPreview = subtasks.length > 0
        ? [
            `【并行分片】共 ${subtasks.length} 个`,
            ...subtasks.map((s) => `· ${s.id}：${clip(s.task, 120)}；范围：${s.scope.join('、')}`),
          ].join('\n')
        : ''
      const confirmationContext = [contextText, subtaskPreview].filter(Boolean).join('\n\n')
      if (relayChoiceEnabled || confirmEnabled || routeAskEnabled) {
        const confirmedResult = await confirmBeforeStart({
          threshold: effectiveEscalateAfter,
          service: humanService,
          task,
          acceptance,
          context: confirmationContext,
          workerRoute: `${workerRoute.provider}/${workerRoute.model}`,
          reviewerRoute: `${reviewerRoute.provider}/${reviewerRoute.model}`,
          maxRounds,
          scanScope,
          parent,
          signal,
          askRoute: routeAskEnabled,
          askRelay: relayChoiceEnabled,
          workerSpecified,
          reviewerSpecified,
          checklist: confirmEnabled,
        })
        if (confirmedResult.outcome === 'relay-declined' || confirmedResult.outcome === 'unavailable') {
          const note = confirmedResult.outcome === 'unavailable' ? '无法取得用户确认，未派发。' : confirmedResult.note
          return {
            passed: false,
            rounds: 0,
            worker_route: `${workerRoute.provider}/${workerRoute.model}`,
            reviewer_route: `${reviewerRoute.provider}/${reviewerRoute.model}`,
            summary: note,
            answer: `${note} 请主模型直接处理原任务，不要再次调用 relay。`,
            history: [],
            stopped_reason: 'relay-not-used',
            route_choice: 'not-used',
            human: {
              available: humanAvailable,
              roadmap: ['本次不使用 relay', '不派发'],
              notes: [note],
              mode: '',
              confirmed: false,
              decisions: 0,
              acceptanceFinal: acceptance,
            },
          }
        }
        if (confirmedResult.outcome === 'aborted' || confirmedResult.outcome === 'stopped') {
          return {
            passed: false,
            rounds: 0,
            worker_route: `${workerRoute.provider}/${workerRoute.model}`,
            reviewer_route: `${reviewerRoute.provider}/${reviewerRoute.model}`,
            summary: confirmedResult.note,
            answer: '',
            history: [],
            stopped_reason: 'declined',
            human: {
              available: true,
              roadmap: ['确认清单：你选择了先别动手', '不派发'],
              notes: [confirmedResult.note],
              mode: '',
              confirmed: false,
              decisions: 0,
              acceptanceFinal: acceptance,
            },
          }
        }
        if (confirmedResult.outcome === 'started') {
          if (confirmEnabled) confirmed = true
          if (typeof confirmedResult.acceptanceOverride === 'string' && confirmedResult.acceptanceOverride.length > 0) {
            acceptanceFinal = confirmedResult.acceptanceOverride
          }
          if (typeof confirmedResult.mode === 'string' && confirmedResult.mode.length > 0) humanMode = confirmedResult.mode
          if (confirmedResult.note.length > 0) humanNotes = confirmedResult.note.split('\n').filter((line) => line.length > 0)
          if (typeof confirmedResult.routeChoice === 'string') routeChoice = confirmedResult.routeChoice
          // 用户在「模型路由」里自己选了路由：只覆盖写到的角色，另一个继续用当前路由。
          let overrideApplied = false
          let overrideFailed = false
          const applyOverride = async (role, override, currentRoute) => {
            if (override === undefined) return currentRoute
            const candidate = { provider: override.provider, model: override.model, reasoningEffort: '' }
            try {
              await assertRoute(candidate, signal, role)
              overrideApplied = true
              return candidate
            } catch (error) {
              overrideFailed = true
              const detail = error instanceof Error ? error.message : String(error)
              humanNotes.push(
                `你为 ${role} 指定的路由 ${override.provider}/${override.model} 不可用，仍用 ${currentRoute.provider}/${currentRoute.model}：${clip(detail, 200)}`,
              )
              return currentRoute
            }
          }
          workerRoute = await applyOverride('worker', confirmedResult.workerRoute, workerRoute)
          reviewerRoute = await applyOverride('reviewer', confirmedResult.reviewerRoute, reviewerRoute)
          // 一个自定义路由都没生效：如实记为使用默认路由（notes 里已说明原因）。
          if (routeChoice === 'custom' && overrideFailed && !overrideApplied) routeChoice = 'default'
        }
      }
      await assertRoute(workerRoute, signal, 'worker')
      await assertRoute(reviewerRoute, signal, 'reviewer')

      // workspace 覆盖会话的默认工作目录：任务要改的项目与会话所在目录不同时，
      // 指纹比对、改动文件读取、以及执行者看到的工作目录都必须指向真实项目，
      // 否则 worker 干了活、审核方按错误目录比对会判定「零改动」。
      const sessionCwd = resolveCwd(ctx, parent)
      const requestedWorkspace = typeof args?.workspace === 'string' ? args.workspace.trim() : ''
      const cwdOverrideNotes = []
      let cwd = sessionCwd
      if (requestedWorkspace.length > 0) {
        if (!isAbsolutePath(requestedWorkspace.replace(/\\/g, '/'))) {
          throw new Error(
            `relay: workspace 必须是绝对路径，收到 "${requestedWorkspace}"。`
            + '例如 "D:\\webgis\\some-project"。',
          )
        }
        try {
          const info = await stat(requestedWorkspace)
          if (!info.isDirectory()) {
            throw new Error(`relay: workspace 指向的不是目录："${requestedWorkspace}"。`)
          }
          cwd = requestedWorkspace
          if (sessionCwd.length > 0 && cwd !== sessionCwd) {
            cwdOverrideNotes.push(`本次派活以 "${cwd}" 为工作目录（会话默认是 "${sessionCwd}"）。`)
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          // 目录不存在时给出明确报错，而不是让它退化成「扫描不到任何文件」。
          throw new Error(`relay: workspace 不可用："${requestedWorkspace}"（${detail}）。`)
        }
      }

      const input = { task, acceptance: acceptanceFinal, context: contextText, cwd }
      let workerRouteLabel = `${workerRoute.provider}/${workerRoute.model}`
      const reviewerRouteLabel = `${reviewerRoute.provider}/${reviewerRoute.model}`
      // 换过人没有：结果里要如实反映最终生效的执行者，而不是出发时那个。
      const routeSwitches = []
      // 路由里 model 误带 provider 前缀时，resolveRoute 已自动剥掉；这里如实告诉用户改过。
      const prefixNotes = []
      if (workerRoute.modelPrefixFixed) {
        prefixNotes.push(`worker 的 model 原本写成 "${workerRoute.modelPrefixFixed}"，已去掉重复的 provider 前缀，按 model="${workerRoute.model}" 使用。`)
      }
      if (reviewerRoute.modelPrefixFixed) {
        prefixNotes.push(`reviewer 的 model 原本写成 "${reviewerRoute.modelPrefixFixed}"，已去掉重复的 provider 前缀，按 model="${reviewerRoute.model}" 使用。`)
      }
      const routeWarning = workerRouteLabel === reviewerRouteLabel
        ? `worker 与 reviewer 是同一个模型（${workerRouteLabel}），自我审核容易放过问题；建议给 reviewer 换一个厂商的模型。`
        : ''
      const warning = [routeWarning, ...prefixNotes, ...cwdOverrideNotes].filter((line) => line.length > 0).join(' ')


      const routeChoiceFinal = routeChoice.length > 0 ? routeChoice : (!workerSpecified || !reviewerSpecified ? 'unavailable' : 'caller')
      const human = {
        available: humanAvailable,
        roadmap: [
          confirmEnabled
            ? (confirmed ? '确认清单：已过目' : '确认清单：未通过，未派发')
            : `确认清单：${config.humanReview.confirmBeforeStart ? '问不到人，跳过' : '已关闭'}`,
          routeChoiceFinal === 'custom'
            ? `模型路由：你自定义了 worker=${workerRouteLabel}，reviewer=${reviewerRouteLabel}`
            : routeChoiceFinal === 'default'
              ? `模型路由：使用默认路由 worker=${workerRouteLabel}，reviewer=${reviewerRouteLabel}`
              : routeChoiceFinal === 'caller'
                ? `模型路由：调用方已指定 worker=${workerRouteLabel}，reviewer=${reviewerRouteLabel}`
                : `模型路由：问不到人，沿用当前路由 worker=${workerRouteLabel}，reviewer=${reviewerRouteLabel}`,
          '轮次派发与独立审核',
          humanMode === 'always' ? '每次驳回都请你拍板' : humanMode !== 'off' && effectiveEscalateAfter > 0 && humanAvailable
            ? (effectiveEscalateAfter === maxRounds && config.humanReview.escalateAfter > maxRounds
              // 配置值被收口时要说明，否则用户以为改配置没生效。
              ? `连续驳回 ${effectiveEscalateAfter} 轮后请你拍板（配置的 ${config.humanReview.escalateAfter} 轮超过轮次上限，按 ${effectiveEscalateAfter} 轮执行）`
              : `连续驳回 ${effectiveEscalateAfter} 轮后请你拍板`)
            : '驳回后自动重做，不打断你',
        ],
        notes: humanNotes,
        mode: humanMode,
        confirmed,
      }
      if (subtasks.length > 0) {
        return await runSubtasksFlow({
          task,
          acceptanceFinal,
          contextText,
          cwd,
          maxRounds,
          subtasks,
          workerRoute,
          reviewerRoute,
          parent,
          signal,
          runConfig: config,
          routeChoiceFinal,
          warning,
          humanBase: human,
          scanScope,
        })
      }
      let humanDecisions = 0
      // 人类在升级节点给出的直接指示必须真的进到下一轮 worker 提示词里：
      // 只写进 human.notes 是「显示了但没执行」，这正是之前踩过的坑。
      const humanGuidance = []
      // 任务/验收标准/上下文里点名的文件：指纹里看不到，但往往正是审核判定依据。
      const referencedPaths = await resolveReferencedPaths(
        cwd,
        [task, acceptanceFinal, contextText],
        config.workspaceScan.ignore,
        signal,
      )

      const baseline = scanEnabled && cwd
        ? await snapshotWorkspace(cwd, scanOptions, signal)
        : undefined

      const history = []
      let previousAttempt = ''
      let previousIssues = []
      let previousUnchanged = false
      let stoppedReason = 'max-rounds'
      let passed = false
      let finalSummary = ''
      let rejectedInARow = 0

      for (let round = 1; round <= maxRounds; round += 1) {
        signal?.throwIfAborted?.()

        const prompt = `${workerSystemPrompt()}\n\n${workerUserMessage(input, round, previousAttempt, previousIssues, humanGuidance)}`
        // 每轮都把解析后的 cwd 传下去：workspace 覆盖在轮次之间不能丢，
        // 否则第 2 轮（返修轮）worker 会退回会话目录，改动落到别处。
        const worker = await runWorker({ prompt, route: workerRoute, parent, signal, round, cwd })

        // 指纹比对用「上一轮结束」作为基准，只看本轮真实改动。
        let delta = { added: [], removed: [], changed: [], total: 0 }
        let truncated = false
        let nextBaseline
        if (baseline !== undefined) {
          nextBaseline = await snapshotWorkspace(cwd, scanOptions, signal)
          truncated = baseline.truncated || nextBaseline.truncated
          delta = diffSnapshots(baseline, nextBaseline)
        }

        let verdict
        // 报告正文（剥掉结构化验证块，避免同一份 JSON 在 worker_report 里再出现一次）。
        let reportForDisplay = worker.text
        // 本轮的结构化验证记录：异常结束 / 无报告时没有可解析的块，统一记为 missing。
        let verification = {
          status: 'missing',
          commands: [],
          notes: '',
          error: worker.stopReason !== 'completed' ? '执行者未正常结束，没有结构化验证记录' : '执行者没有留下任何交付说明',
        }
        if (worker.stopReason !== 'completed') {
          verdict = {
            passed: false,
            score: null,
            summary: `worker 本轮未正常结束（${worker.stopReason}）${worker.diagnostic ? `：${clip(worker.diagnostic, 400)}` : ''}`,
            issues: [{
              severity: 'blocker',
              problem: `执行者异常终止：${worker.stopReason}`,
              fix_hint: worker.diagnostic ? clip(worker.diagnostic, 400) : '重新执行任务，避免超时或崩溃',
            }],
          }
        } else if (!worker.text) {
          verdict = {
            passed: false,
            score: null,
            summary: 'worker 没有留下任何交付说明',
            issues: [{ severity: 'blocker', problem: '执行者没有产出可审核的报告', fix_hint: '完成任务并给出改动与验证说明' }],
          }
        } else {
          // 结构化验证记录：从报告末尾的标记块解析，原样交给审核方；不重新执行命令。
          verification = extractVerificationEvidence(worker.text)
          const reportWithoutVerification = stripVerificationBlock(worker.text)
          reportForDisplay = reportWithoutVerification
          if (verification.status === 'invalid') {
            log?.warn?.(`relay 第 ${round} 轮：执行者的结构化验证记录格式非法：${verification.error}`)
          }
          // 证据不再只取「本轮指纹变更」：任务点名的既有文件、前几轮产物同样要进来。
          // 否则关掉指纹比对（verify_workspace:false）或任务本来就不改文件时，
          // 审核方完全看不到正文，只能以「没提供源码」驳回——那是证据管道的问题，不是产物的问题。
          const targetsFor = (requested) => evidenceTargets({
            delta,
            history,
            referenced: referencedPaths,
            requested,
          })
          let evidenceRound = 0
          let fileEvidence = cwd
            ? await collectFileEvidence(cwd, delta, signal, { targets: targetsFor([]) })
            : []
          const payloadFor = () => reviewerPayload({
            input,
            round,
            attempt: clip(reportWithoutVerification, 12000),
            delta,
            scanEnabled: baseline !== undefined,
            truncated,
            previousIssues,
            scanScope,
            fileEvidence,
            evidenceRound,
            verification,
          })
          let verdictDraft = (await runReviewer({ payload: payloadFor(), route: reviewerRoute, signal })).verdict
          // 审核方说「材料没给够」时先把材料补给它重审，而不是直接让 worker 重做一轮。
          // 这是「证据不可见」与「产物不合格」的分流点，补证据不消耗 worker 轮次。
          while (!verdictDraft.passed && verdictDraft.evidenceGap && evidenceRound < EVIDENCE_RETRY_LIMIT) {
            const wanted = await resolveReferencedPaths(
              cwd,
              verdictDraft.evidenceNeeded,
              config.workspaceScan.ignore,
              signal,
              12,
            )
            const wantedList = wanted.length > 0 ? wanted : verdictDraft.evidenceNeeded
            const expanded = cwd
              ? await collectFileEvidence(cwd, delta, signal, {
                targets: targetsFor(wantedList),
                perFile: EVIDENCE_PER_FILE_EXPANDED,
                total: EVIDENCE_TOTAL_EXPANDED,
              })
              : []
            // 只有真的多拿到东西才值得再问一次审核方，否则就是空转。
            const gained = expanded.filter((item) => item.status === 'ok'
              && !fileEvidence.some((old) => old.status === 'ok' && old.path === item.path))
            const deepened = expanded.filter((item) => {
              if (item.status !== 'ok') return false
              const old = fileEvidence.find((entry) => entry.path === item.path && entry.status === 'ok')
              return old !== undefined && (item.content?.length ?? 0) > (old.content?.length ?? 0)
            })
            if (gained.length === 0 && deepened.length === 0) break
            evidenceRound += 1
            fileEvidence = expanded
            log?.info?.(`relay 第 ${round} 轮：按审核方要求补充 ${gained.length} 份材料后重审（第 ${evidenceRound} 次）`)
            verdictDraft = (await runReviewer({ payload: payloadFor(), route: reviewerRoute, signal })).verdict
          }
          // 补完材料仍然缺：把「读不到」如实变成给 worker 的具体要求，而不是含糊地让他重做。
          if (!verdictDraft.passed && verdictDraft.evidenceGap) {
            const missing = verdictDraft.evidenceNeeded.length > 0
              ? verdictDraft.evidenceNeeded.join('、')
              : '审核方未列出具体材料'
            verdictDraft = {
              ...verdictDraft,
              issues: [...verdictDraft.issues, {
                severity: 'major',
                problem: `审核方要的材料不在工作区里，或插件读不到：${missing}`,
                fix_hint: '下一轮把这份文件的内容、或对应的命令与原始输出直接贴进交付报告，并给出它相对工作目录的确切路径。',
              }],
            }
          }
          verdict = verdictDraft
          verdict.evidenceRound = evidenceRound
          verdict.evidenceFiles = fileEvidence.length
        }

        history.push({
          round,
          worker_stop: worker.stopReason,
          passed: verdict.passed,
          ...verdict.score === null ? {} : { score: verdict.score },
          summary: verdict.summary,
          issues: verdict.issues,
          changed_files: delta.changed,
          added_files: delta.added,
          removed_files: delta.removed,
          change_count: baseline ? delta.total : null,
          scan_status: !baseline ? 'disabled' : truncated ? 'partial' : 'complete',
          // 每轮的实际工作情况：谁跑的、交回了什么。工作流页展开时直接展示这些，
          // 不用再去会话里翻子代理报告。
          worker_route: workerRouteLabel,
          reviewer_route: reviewerRouteLabel,
          worker_report: clip(reportForDisplay, 4000),
          verification: {
            status: verification.status,
            commands: verification.commands,
            ...verification.notes ? { notes: verification.notes } : {},
            ...verification.error ? { error: verification.error } : {},
          },
          ...verdict.evidenceRound ? { evidence_round: verdict.evidenceRound } : {},
        })

        log?.info?.(`relay 第 ${round} 轮：${verdict.passed ? '通过' : '驳回'}，变更 ${delta.total} 个文件`)

        previousAttempt = reportForDisplay
        previousIssues = verdict.issues
        finalSummary = verdict.summary

        if (verdict.invalid) {
          stoppedReason = 'invalid-review'
          break
        }
        if (verdict.interrupted) {
          stoppedReason = 'plugin-reloaded'
          break
        }

        if (verdict.passed) {
          passed = true
          stoppedReason = 'approved'
          break
        }

        // 防空转：本轮与上轮指纹一致且上轮也没通过，说明 worker 没真正动手。
        //
        // 只在**启用了指纹比对**时才成立。关掉扫描（verify_workspace:false 或
        // workspaceScan.enabled:false）时 delta 恒为 0，拿它判断「没动手」会把
        // 每一轮都误判成零进展，第 2 轮就被掐掉——这是错误的证据。
        const unchanged = !!baseline && !truncated && delta.total === 0
        const stalled = previousUnchanged && unchanged
        previousUnchanged = unchanged
        if (baseline !== undefined && nextBaseline !== undefined) {
          baseline.files = nextBaseline.files
          baseline.truncated = nextBaseline.truncated
        }

        // ── 第二个人工节点：连续驳回达到阈值后请人拍板 ───────────────────
        rejectedInARow += 1
        // 阈值已在上面按轮次上限收口（effectiveEscalateAfter），这里直接用。
        const threshold = effectiveEscalateAfter
        const reached = threshold > 0 && rejectedInARow >= threshold
        // 「每次驳回都问」= 阈值 1；「只在连续才问」按配置；关掉的问不到也就没有。
        const shouldAsk = humanAvailable && humanMode !== 'off' && (humanMode === 'always' ? true : reached)
        if (!shouldAsk) {
          if (!stalled) continue
          stoppedReason = 'no-progress'
          finalSummary += '（连续两轮工作区零变化，提前终止）'
          break
        }

        const decision = await escalateToHuman({
          rejected: rejectedInARow,
          service: humanService,
          task,
          history,
          canContinue: round < maxRounds,
          parent,
          signal,
          workerRouteLabel,
        })
        humanDecisions += 1
        if (decision.note && decision.outcome !== 'continue') human.notes.push(decision.note)

        if (decision.outcome === 'accept') {
          passed = true
          stoppedReason = 'human-accepted'
          finalSummary = `${finalSummary}（由你本人确认接收，未经审核方通过）`
          rejectedInARow = 0
          break
        }
        // 主模型接手：不把这次算作通过，也不继续派活，把报告与问题交回调用方。
        if (decision.outcome === 'handoff') {
          stoppedReason = 'handoff-to-caller'
          finalSummary = `${finalSummary}（你选择由主模型接手修改与测试，relay 未完成独立审核）`
          break
        }
        if (decision.outcome === 'continue') {
          if (decision.guidance.length > 0) {
            human.notes = [...human.notes, `第 ${round} 轮驳回后你选择了继续：${clip(decision.guidance, 300)}`]
            // 指示必须真的进到下一轮 worker 手里，不能只显示在结果里。
            humanGuidance.push(decision.guidance)
          } else {
            human.notes.push(`第 ${round} 轮：${decision.route ? '你要求更换执行者。' : decision.note}`)
          }
          // 人也可能把「换执行者」写在意见里（「换成 yg/gpt-6.1-sol」）：
          // 解析出路由就真换，解析不出就明确说没换，不留「以为换了」的错觉。
          const switchTo = decision.route ?? parseRouteSwitch(decision.guidance)
          if (switchTo !== undefined) {
            const previousLabel = workerRouteLabel
            const candidate = { provider: switchTo.provider, model: switchTo.model, reasoningEffort: '' }
            try {
              await assertRoute(candidate, signal, 'worker')
              workerRoute = candidate
              workerRouteLabel = `${candidate.provider}/${candidate.model}`
              routeSwitches.push(`第 ${round} 轮被驳回后按你的指示把执行者从 ${previousLabel} 换成 ${workerRouteLabel}。`)
              human.notes = [...human.notes, routeSwitches[routeSwitches.length - 1]]
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error)
              human.notes = [...human.notes, `第 ${round} 轮你要求换到 ${switchTo.provider}/${switchTo.model}，但该路由不可用，仍用 ${previousLabel}：${clip(detail, 200)}`]
            }
          }
          human.notes = human.notes.slice(-8)
          rejectedInARow = 0
          continue
        }
        stoppedReason = decision.outcome === 'aborted' ? 'aborted' : decision.outcome === 'unavailable' ? 'confirmation-missing' : 'human-stopped'
        finalSummary = decision.note.length > 0 ? `${finalSummary}（${decision.note}）` : finalSummary
        break
      }

      if (signal?.aborted) stoppedReason = 'aborted'

      return {
        passed,
        rounds: history.length,
        worker_route: workerRouteLabel,
        reviewer_route: reviewerRouteLabel,
        summary: finalSummary,
        answer: previousAttempt,
        history,
        stopped_reason: stoppedReason,
        route_choice: routeChoiceFinal,
        ...warning ? { warning } : {},
        human: {
          ...human,
          decisions: humanDecisions,
          acceptanceFinal,
          ...routeSwitches.length > 0 ? { routeSwitches } : {},
          ...humanGuidance.length > 0 ? { guidance: humanGuidance.map((line) => clip(line, 300)) } : {},
        },
      }
    },
  }

  // tools.register 的效果挂在服务自己的 ctx 上，不会被插件卸载带走；
  // 套一层 ctx.effect 才能保证插件热重载/停用时工具一起消失。
  ctx.effect(() => ctx.tools.register(relayDefinition))

  // ------------------------------------------------------- relay_routes 工具

  /**
   * 列出当前可用的 LLM 路由，方便调用方填 worker/reviewer。
   * 只做只读查询，不改任何状态。
   */
  const routesDefinition = {
    name: 'relay_routes',
    description: '列出当前可用的 LLM provider 及其模型，用于给 relay 的 worker/reviewer 指定路由。只读查询。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          providers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                provider: { type: 'string' },
                models: { type: 'array', items: { type: 'string' } },
                error: { type: 'string' },
              },
              required: ['provider', 'models'],
              additionalProperties: false,
            },
          },
        },
        required: ['providers'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const providers = Array.isArray(value?.providers) ? value.providers : []
        if (providers.length === 0) return [{ type: 'text', text: '没有已注册的 LLM provider。' }]
        const lines = ['可用路由：']
        for (const entry of providers) {
          lines.push(`\n${entry.provider}`)
          if (entry.error) lines.push(`  ⚠️ ${entry.error}`)
          for (const model of entry.models ?? []) lines.push(`  · ${entry.provider}/${model}`)
        }
        lines.push('\n把 provider 与 model 分别填进 relay 的 worker / reviewer 参数即可。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall: () => ({ card: 'generic', title: '列出可用 LLM 路由', kind: 'search' }),
    async execute(_args, exec) {
      // listProviders() 在契约里是同步的，但不同版本/适配层可能返回 Promise，await 两者都吃得下。
      const infos = await ctx.llm.listProviders()
      const providers = []
      for (const info of infos) {
        const provider = typeof info?.id === 'string' ? info.id : String(info?.id ?? '')
        if (!provider) continue
        try {
          const models = await ctx.llm.listModels(provider)
          providers.push({ provider, models: models.map((model) => String(model.id)) })
        } catch (error) {
          providers.push({ provider, models: [], error: error instanceof Error ? error.message : String(error) })
        }
      }
      exec.signal?.throwIfAborted?.()
      return { providers }
    },
  }

  ctx.effect(() => ctx.tools.register(routesDefinition))

  // ------------------------------------------------------------ 系统提示词

  const promptService = ctx.systemPrompt
  if (promptService !== undefined && typeof promptService.section === 'function') {
    promptService.section({
      name: `tool:${config.toolName}`,
      order: promptService.getSectionOrder?.('TOOL_SUBAGENT') ?? 100,
      text: [
        `## ${config.toolName}（派活 + 独立审核 + 打回重做）`,
        '',
        `仅当用户明确要求，或复杂、多文件、高风险任务确需独立复核时，才使用 \`${config.toolName}\`。`,
        '简单修改、单文件小调整、问答、查询和代码解释由主模型直接完成。用户拒绝后不要重复询问或再次调用。',
        '',
        `调用时把验收标准写具体（\`acceptance\`），可检查的条件才防得住放水。`,
        `使用 relay 前会先询问是否真的要用这个插件：它适合复杂、多文件、高风险且需要独立审核的任务，会增加模型调用和等待时间；选择使用后，再询问默认路由或自定义执行者（worker）和审核者（reviewer）。用户也可以直接用 worker / reviewer 参数指定这一轮用的模型。`,
        `只有用户允许并行且任务能拆成互不依赖的分片时，才传 \`subtasks\`（每片有 task、acceptance、scope；scope 必须互不重叠）；不要为了显得并行而硬拆。未传 subtasks 时保持单 worker 串行。`,
        routeSummary,
      ].join('\n'),
    })
  }

  log?.info?.(`relay 已加载：工具 ${config.toolName} / relay_routes，子代理后端 ${config.subagentProvider}`)
}
