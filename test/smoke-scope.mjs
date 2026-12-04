// 场景 4：指纹比对的「范围限定」。
//
// 复现真实踩过的坑：工作目录被多个会话共用，派活期间别的会话在写文件，
// 全量指纹会把这些改动算到 worker 头上，审核方据此误判「只做这一件事」被违反。
// 限定 scope 之后，范围外的改动不应该出现在证据里。
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')

const dir = await mkdtemp(join(tmpdir(), 'relay-smoke3-'))
await mkdir(join(dir, 'target'), { recursive: true })
await mkdir(join(dir, 'noise'), { recursive: true })
await writeFile(join(dir, 'noise', 'foreign.txt'), 'other session')

const registered = []
let capturedPayload = ''

const ctx = {
  logger: () => ({ warn() {}, info() {}, debug() {} }),
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { registered.push(def); return () => {} } },
  systemPrompt: { section: () => () => {}, getSectionOrder: () => 2800, getContextOrder: () => 120 },
  llm: {
    async resolveCallConfig(c) { return c },
    listProviders: () => [],
    async *stream(options) {
      // 记下审核方拿到的证据材料，这是本场景的断言对象。
      const messages = options?.messages ?? []
      for (const message of messages) {
        for (const block of message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string') capturedPayload += block.text
        }
      }
      yield { type: 'text-delta', text: JSON.stringify({ passed: true, score: 100, summary: '通过', issues: [] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  },
  subagents: {
    async startActivation() {
      return {
        childId: 'c',
        name: 'w',
        result: (async () => {
          // worker 只写自己范围内的文件。
          await writeFile(join(dir, 'target', 'mine.txt'), 'done')
          // 与此同时，另一个「会话」在范围外写东西。
          await writeFile(join(dir, 'noise', 'foreign.txt'), 'other session wrote this')
          await writeFile(join(dir, 'noise', 'brand-new.txt'), 'also not mine')
          return { output: [{ type: 'text', text: '我只改了 target/mine.txt' }], stopReason: 'completed' }
        })(),
        dispose: async () => {},
      }
    },
  },
}

mod.apply(ctx, {})
const relay = registered.find((d) => d.name === 'relay')
const agent = { id: 's1', session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } }
const signal = new AbortController().signal

// --- 场景 4a：不限定范围 → 范围外改动会混进证据 ---
const wide = await relay.execute({ task: '写 target/mine.txt', max_rounds: 1 }, { signal, agent })
const wideEvidence = JSON.parse(capturedPayload.slice(capturedPayload.indexOf('{'))).workspace_evidence
console.log('4a 全量范围 changed/added:', wideEvidence.changed_files, wideEvidence.added_files)
const wideMentionsNoise = JSON.stringify(wideEvidence).includes('noise/')
if (!wideMentionsNoise) throw new Error('全量扫描本应看到 noise/ 下的外部改动（对照组失效）')

// --- 场景 4b：限定 scope=target → 范围外改动不得出现在证据里 ---
capturedPayload = ''
ctx.subagents.startActivation = async () => ({
  childId: 'c',
  name: 'w',
  result: (async () => {
    await writeFile(join(dir, 'target', 'second.txt'), 'done')
    await writeFile(join(dir, 'noise', 'foreign.txt'), 'another concurrent write')
    await writeFile(join(dir, 'noise', 'third.txt'), 'still not mine')
    return { output: [{ type: 'text', text: '我只改了 target/second.txt' }], stopReason: 'completed' }
  })(),
  dispose: async () => {},
})
const narrow = await relay.execute({ task: '写 target/second.txt', max_rounds: 1, scope: ['target'] }, { signal, agent })
const narrowEvidence = JSON.parse(capturedPayload.slice(capturedPayload.indexOf('{'))).workspace_evidence
console.log('4b 限定范围 changed/added:', narrowEvidence.changed_files, narrowEvidence.added_files, 'scope=', narrowEvidence.scope)
if (JSON.stringify(narrowEvidence).includes('noise/')) {
  throw new Error('限定 scope 后，范围外的 noise/ 改动仍然出现在证据里')
}
if (!narrowEvidence.added_files.includes('target/second.txt')) {
  throw new Error('限定 scope 后，范围内的新增 target/second.txt 应该被看到')
}
if (!narrow.passed) throw new Error('本场景审核方返回通过，relay 应判 passed')

// --- 场景 4c：范围目录尚不存在（worker 要新建整个目录）也要能检测到 ---
capturedPayload = ''
ctx.subagents.startActivation = async () => ({
  childId: 'c',
  name: 'w',
  result: (async () => {
    await mkdir(join(dir, 'fresh'), { recursive: true })
    await writeFile(join(dir, 'fresh', 'a.txt'), 'x')
    return { output: [{ type: 'text', text: '新建了 fresh/a.txt' }], stopReason: 'completed' }
  })(),
  dispose: async () => {},
})
await relay.execute({ task: '建 fresh/a.txt', max_rounds: 1, scope: ['fresh'] }, { signal, agent })
const freshEvidence = JSON.parse(capturedPayload.slice(capturedPayload.indexOf('{'))).workspace_evidence
console.log('4c 新建目录 added:', freshEvidence.added_files)
if (!freshEvidence.added_files.some((p) => p.startsWith('fresh/'))) {
  throw new Error('范围目录事先不存在时，新建的文件没有被检测到')
}

await rm(dir, { recursive: true, force: true })
console.log('SCENARIO4 OK')
