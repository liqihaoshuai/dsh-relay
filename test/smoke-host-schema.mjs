// 宿主 schema 子集回归：DSH 0.3.0-rc.2 的 dsh-tools 在注册工具时会用
// assertSupportedJsonSchema(output.schema) 校验；它的受支持子集明确不支持
// type 数组（"type arrays are not supported"），oneOf 可用来表达可空整数。
// 本测试镜像该子集的检查规则，确保 relay / relay_routes 的 schema 能通过宿主注册校验。
import assert from 'node:assert/strict'

const mod = await import('../index.js')

const CONSTRAINT_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples'])
const SCHEMA_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
const ONE_OF_SIBLING_KEYWORDS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isPlainArray = (value) => Array.isArray(value)

/** 镜像 DSH dsh-tools 的 checkSchemaNode（子集校验部分）。 */
function checkSchemaNode(root, rootPath, violations) {
  const tasks = [{ node: root, path: rootPath }]
  const seen = new Set()
  while (tasks.length > 0) {
    const task = tasks.pop()
    const { node, path } = task
    if (!isRecord(node)) { violations.push(`${path} must be a schema object`); continue }
    if (seen.has(node)) { violations.push(`${path} is circular`); continue }
    seen.add(node)
    for (const key of Object.keys(node)) {
      if (CONSTRAINT_KEYWORDS.has(key)) continue
      if (ANNOTATION_KEYWORDS.has(key)) continue
      violations.push(`${path}.${key} is not a supported keyword`)
    }
    if (Object.hasOwn(node, 'description') && typeof node.description !== 'string') violations.push(`${path}.description must be a string`)
    if (Object.hasOwn(node, 'title') && typeof node.title !== 'string') violations.push(`${path}.title must be a string`)
    const hasType = Object.hasOwn(node, 'type')
    const hasOneOf = Object.hasOwn(node, 'oneOf')
    if (hasType && hasOneOf) { violations.push(`${path} cannot declare both type and oneOf`); continue }
    if (!hasType && !hasOneOf) {
      for (const key of ONE_OF_SIBLING_KEYWORDS) if (Object.hasOwn(node, key)) violations.push(`${path}.${key} requires type or oneOf`)
      continue
    }
    if (hasOneOf) {
      for (const key of ONE_OF_SIBLING_KEYWORDS) if (Object.hasOwn(node, key)) violations.push(`${path}.${key} is not supported beside oneOf`)
      const oneOf = node.oneOf
      if (!isPlainArray(oneOf) || oneOf.length < 2) violations.push(`${path}.oneOf must be an array of at least two schemas`)
      else oneOf.forEach((child, index) => tasks.push({ node: child, path: `${path}.oneOf[${index}]` }))
      continue
    }
    const type = node.type
    if (typeof type !== 'string' || !SCHEMA_TYPES.includes(type)) {
      violations.push(Array.isArray(type) ? `${path}.type must be a single type string (type arrays are not supported)` : `${path}.type must be one of ${SCHEMA_TYPES.join('/')}`)
      continue
    }
    if (Object.hasOwn(node, 'properties')) {
      if (type !== 'object') violations.push(`${path}.properties is not supported on type "${type}"`)
      else if (!isRecord(node.properties)) violations.push(`${path}.properties must be an object of schemas`)
      else for (const [key, child] of Object.entries(node.properties)) tasks.push({ node: child, path: `${path}.properties.${key}` })
    }
    if (Object.hasOwn(node, 'required')) {
      if (type !== 'object') violations.push(`${path}.required is not supported on type "${type}"`)
      else if (!isPlainArray(node.required) || !node.required.every((item) => typeof item === 'string')) violations.push(`${path}.required must be an array of strings`)
    }
    if (Object.hasOwn(node, 'additionalProperties')) {
      if (type !== 'object') violations.push(`${path}.additionalProperties is not supported on type "${type}"`)
      else if (typeof node.additionalProperties !== 'boolean') violations.push(`${path}.additionalProperties must be a boolean`)
    }
    if (Object.hasOwn(node, 'items')) {
      if (type !== 'array') violations.push(`${path}.items is not supported on type "${type}"`)
      else tasks.push({ node: node.items, path: `${path}.items` })
    }
  }
}

function assertHostSchema(schema, label) {
  const violations = []
  checkSchemaNode(schema, label, violations)
  assert.equal(violations.length, 0, `${label} 不符合 DSH 宿主 schema 子集：\n${violations.join('\n')}`)
}

// 先证明检查器能抓住 1.0.0 曾经的回归：type 数组必须被拒绝。
{
  const violations = []
  checkSchemaNode({ type: 'object', properties: { exit_code: { type: ['integer', 'null'] } } }, 'schema', violations)
  assert.ok(violations.some((line) => line.includes('type arrays are not supported')), '检查器必须能识别 type 数组')
}

const registered = []
const ctx = {
  logger: () => ({ warn() {}, info() {}, debug() {} }),
  effect: (fn) => { fn(); return () => {} },
  get: () => undefined,
  tools: { register(def) { registered.push(def); return () => {} } },
  systemPrompt: { section() {}, getSectionOrder() { return 1 }, getContextOrder() { return 1 } },
  llm: { async resolveCallConfig(c) { return c }, listProviders: async () => [], listModels: async () => [], async *stream() {} },
  subagents: { async startActivation() { throw new Error('unused') } },
}
mod.apply(ctx, {})
assert.equal(registered.length, 2, '应注册 relay 与 relay_routes 两个工具')

for (const def of registered) {
  // 宿主 assertToolDefinition 的形状要求
  assert.equal(typeof def.name, 'string')
  assert.equal(typeof def.output, 'object')
  assert.equal(typeof def.output.schema, 'object')
  assert.equal(typeof def.output.render, 'function')
  if (def.output.presentationMeta !== undefined) assert.equal(typeof def.output.presentationMeta, 'function')
  assertHostSchema(def.parameters, `${def.name}.parameters`)
  assertHostSchema(def.output.schema, `${def.name}.output.schema`)
  // 额外：输出 schema 里不允许出现 type 数组（已由上面检查覆盖，这里再明确断言一次）
  const stack = [def.output.schema]
  while (stack.length > 0) {
    const node = stack.pop()
    if (!isRecord(node)) continue
    assert.ok(typeof node.type !== 'object' || node.type === null, `${def.name} 的 schema 不应有 type 数组`)
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) stack.push(...child)
      else if (isRecord(child)) stack.push(child)
    }
  }
  console.log(`${def.name}: schema OK`)
}

console.log('\nHOST SCHEMA OK')
