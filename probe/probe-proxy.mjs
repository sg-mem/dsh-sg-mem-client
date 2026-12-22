/**
 * 探针：`lib/memory-tools.js`（12 个记忆工具）与 `lib/proxy.js` 的错误映射。
 *
 * 用真实 node:http 桩服务，验证：
 *   1. 每个工具打到 `/api/v1/...` 的正确路径与入参；
 *   2. 请求头带 `Authorization: Bearer <apiKey>` 与 `X-SG-MEM-Space`；
 *   3. 工作区 `.ag-mem/config.json` 覆盖地址/密钥/空间；
 *   4. 401 / space_required / 409 / 空间不符 / 401 业务失败都能翻成可读错误；
 *   5. 工具输出可 JSON 序列化（无 undefined）。
 *
 * 跑法：node probe/probe-proxy.mjs
 */
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryTools } from '../lib/memory-tools.js'
import { createSkillTools } from '../lib/skill-tools.js'
import { createProxy } from '../lib/proxy.js'
import { clearWorkspaceConfigCache } from '../lib/workspace-config.js'

let passed = 0
const failures = []

/**
 * 断言。
 * @param {boolean} condition - 是否成立。
 * @param {string} name - 断言名。
 * @param {string} [detail] - 细节。
 */
function check(condition, name, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push({ name, detail })
  console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** volatile 配置假件。 */
function fakeConfig(values) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
}

const seen = []
const work = await mkdtemp(join(tmpdir(), 'sg-mem-proxy-'))

/** 桩服务：记录请求，按路径返回契约结构。 */
const server = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const payload = body === '' ? null : JSON.parse(body)
  seen.push({
    path: req.url,
    auth: req.headers.authorization,
    space: req.headers['x-sg-mem-space'],
    body: payload
  })
  const send = (value, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(value))
  }
  const spaceId = 'sp_probe'
  if (req.url === '/api/v1/memory/list') return send({ ok: true, total: 0, entries: [], counts: {}, spaceId })
  if (req.url === '/api/v1/memory/overview') return send({ ok: true, content: '# 总览', spaceId })
  if (req.url === '/api/v1/memory/share') return send({ ok: true, uri: 'public/resources/notes/x-shared.md', spaceId })
  if (req.url === '/api/v1/memory/recall') return send({ ok: true, mode: 'keyword', entries: [], text: '', total: 0, soul: null, spaceId, skills: [], skillText: '' })
  if (req.url === '/api/v1/skills/search') return send({ ok: true, mode: 'keyword', total: 1, results: [{ name: 'release-check', layer: 'space', title: '发布前检查', score: 0.9 }], spaceId })
  if (req.url === '/api/v1/skills/read') return send({ ok: true, skill: { name: 'release-check', layer: 'space', title: '发布前检查', content: '## 何时使用\n发布前' }, spaceId })
  if (req.url === '/api/v1/skills/list') return send({ ok: true, skills: [{ name: 'release-check', layer: 'space', title: '发布前检查' }], total: 1, spaceId })
  if (req.url === '/api/v1/spaces') return send({ ok: true, spaces: [{ id: spaceId, name: '演示空间', isCurrent: true }] })
  if (req.url === '/api/v1/memory/soul') return send({ ok: true, soul: { exists: false, layer: 'self', content: '', charCount: 0 }, spaceId })
  if (req.url === '/api/v1/memory/soul/write') {
    return send({ ok: true, merged: true, exists: true, layer: 'self', charCount: 12, model: 'stub', spaceId })
  }
  if (req.url === '/api/v1/decision/solve') {
    return send({ ok: true, id: 'd-1', uri: 'users/u/decisions/d-1.md', selected: 'A', rationale: 'r', spaceId })
  }
  if (req.url === '/health') return send({ ok: true, version: '0.6.0' })
  if (req.url === '/api/v1/space') return send({ ok: true, spaceId, space: { spaceId, name: '空间' } })
  if (req.url === '/api/v1/space-list') return send({ ok: true, spaces: [{ id: spaceId }] })
  if (req.url === '/api/v1/trace-fail') return send({ ok: false, message: '诊断失败示例' }, 400)
  return send({ ok: true, spaceId, echoed: payload })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseURL = `http://127.0.0.1:${port}`

const config = fakeConfig({
  serverURL: baseURL,
  apiKey: 'sgm_probe_key',
  spaceId: 'sp_probe',
  captureEnabled: true
})
const proxy = createProxy({ config })
const tools = createMemoryTools({ proxy })
const skillTools = createSkillTools({ proxy })

// #region 1. 12 个工具路径 / 请求头 / 入参
const calls = [
  ['memory_write', { type: 'note', title: '标题', content: '正文', layer: 'space' }, '/api/v1/memory/write'],
  ['memory_read', { uri: 'users/u/resources/notes/x.md' }, '/api/v1/memory/read'],
  ['memory_edit', { uri: 'users/u/resources/notes/x.md', old: 'a', new: 'b' }, '/api/v1/memory/edit'],
  ['memory_search', { query: '关键词' }, '/api/v1/memory/search'],
  ['memory_list', { limit: 5 }, '/api/v1/memory/list'],
  ['memory_forget', { uri: 'users/u/resources/notes/x.md', confirm: true }, '/api/v1/memory/forget'],
  ['memory_overview', {}, '/api/v1/memory/overview'],
  ['memory_share', { uri: 'users/u/resources/notes/x.md' }, '/api/v1/memory/share'],
  ['memory_recall', { query: '部署' }, '/api/v1/memory/recall'],
  ['memory_reflect', { question: '以前怎么定的' }, '/api/v1/memory/reflect'],
  ['memory_soul', { layer: 'self' }, '/api/v1/memory/soul'],
  ['memory_soul_write', { content: '语气直接', layer: 'self' }, '/api/v1/memory/soul/write']
]
for (const [name, args, path] of calls) {
  const tool = tools.find((item) => item.name === name)
  check(tool !== undefined && typeof tool.execute === 'function', `1a ${name} 已注册`)
  const result = await tool.execute(args)
  check(result?.ok === true, `1b ${name} 返回 ok`, JSON.stringify(result).slice(0, 120))
  const hit = seen.find((item) => item.path === path)
  check(hit !== undefined && hit.body !== null, `1c ${name} 打到 ${path}`, JSON.stringify(seen.map((item) => item.path)))
  check(hit?.auth === 'Bearer sgm_probe_key', `1d ${name} 带 Bearer API key`, hit?.auth)
  check(hit?.space === 'sp_probe', `1e ${name} 带 X-SG-MEM-Space`, hit?.space)
  check(!JSON.stringify(result).includes('undefined'), `1f ${name} 输出无损`)
}
check(
  seen.find((item) => item.path === '/api/v1/memory/overview')?.body?.layer === undefined,
  '1g overview 不带多余字段'
)

// 1h 写入作用域字段原样透传（服务端落 front-matter，供 recall 作用域匹配）
{
  const tool = tools.find((item) => item.name === 'memory_write')
  const before = seen.length
  await tool.execute({ type: 'note', title: '带作用域', server: 'linux-dev', pwd: '/data/ai/sg-mem', project_id: 'sg-mem' })
  check(seen.length === before + 1, '1h 写作用域条目不额外发请求')
  const body = seen.at(-1)?.body ?? {}
  check(body.server === 'linux-dev' && body.pwd === '/data/ai/sg-mem' && body.project_id === 'sg-mem',
    '1h 写作用域 server/pwd/project_id 透传', JSON.stringify(body))
}

// 1i recall 自动补 server（本机名），并接受显式 pwd
{
  const tool = tools.find((item) => item.name === 'memory_recall')
  await tool.execute({ query: '部署' }, { agent: { session: { header: { cwd: '/tmp/other-project' } } } })
  const body = seen.at(-1)?.body ?? {}
  check(typeof body.server === 'string' && body.server !== '', '1i recall 自动补 server', JSON.stringify(body))
  check(body.project_id === 'global', '1j 不在任何工作区时自动补 project_id=global', JSON.stringify(body))
  check(body.pwd === undefined, '1j2 global 场景不发 pwd', JSON.stringify(body))
  await tool.execute({ query: '部署', pwd: '/explicit', server: 'other' })
  const explicit = seen.at(-1)?.body ?? {}
  check(explicit.pwd === '/explicit' && explicit.server === 'other', '1i 显式作用域不被覆盖', JSON.stringify(explicit))
  // memory_recall 只召回记忆：即使调用方传了画像/技能开关，也强制关掉。
  await tool.execute({ query: '部署', includeSoul: true, includeSkills: true }, { agent: { session: { header: { cwd: '/tmp/other-project' } } } })
  const forced = seen.at(-1)?.body ?? {}
  check(forced.includeSoul === false && forced.includeSkills === false,
    '1j2 memory_recall 强制不带画像与技能摘要', JSON.stringify({ includeSoul: forced.includeSoul, includeSkills: forced.includeSkills }))
}
// #endregion

// #region 2. 工作区配置覆盖
{
  const project = join(work, 'proj')
  await mkdir(join(project, '.ag-mem'), { recursive: true })
  await writeFile(join(project, '.ag-mem', 'config.json'), JSON.stringify({
    project: { id: 'ws-project' },
    capture: { enabled: true }
  }), 'utf8')
  // 连接与凭据只能放私有层（可提交文件里的 server.* 会被剥离，W1/D3）。
  await writeFile(join(project, '.ag-mem', 'config.local.json'), JSON.stringify({
    server: { url: baseURL, api_key: 'sgm_workspace', space: 'sp_ws' }
  }), 'utf8')
  clearWorkspaceConfigCache()
  const tool = tools.find((item) => item.name === 'memory_search')
  const before = seen.length
  const exec = { agent: { session: { header: { cwd: project } } } }
  await tool.execute({ query: 'x' }, exec)
  const hit = seen.at(-1)
  check(seen.length === before + 1, '2a 工作区会话发起一次请求')
  check(hit?.auth === 'Bearer sgm_workspace', '2b 工作区密钥覆盖插件设置', hit?.auth)
  check(hit?.space === 'sp_ws', '2c 工作区空间覆盖插件设置', hit?.space)

  await tools.find((item) => item.name === 'memory_write').execute({ type: 'note', title: 'x' }, exec)
  check(seen.at(-1)?.body?.project_id === 'ws-project', '2d 写入自动补工作区 project_id', JSON.stringify(seen.at(-1)?.body))

  await tools.find((item) => item.name === 'memory_recall').execute({ query: 'x' }, exec)
  const recallBody = seen.at(-1)?.body ?? {}
  check(recallBody.project_id === 'ws-project', '2e 召回自动补工作区 project_id', JSON.stringify(recallBody))
  const recallTool = tools.find((item) => item.name === 'memory_recall')
  const recallParams = recallTool.parameters.properties
  check(recallParams.scopeMode?.enum?.join(',') === 'workspace,mixed,full',
    '2e2 memory_recall 有三档 scopeMode', JSON.stringify(recallParams.scopeMode))
  check(recallParams.includeSoul === undefined && recallParams.includeSkills === undefined
    && recallParams.skillsLimit === undefined && recallParams.skillsBudgetChars === undefined
    && recallParams.soulLayer === undefined,
    '2e4 memory_recall 不再有画像/技能参数', Object.keys(recallParams).join(','))
  check(recallBody.includeSoul === false && recallBody.includeSkills === false,
    '2e5 memory_recall 固定不带画像与技能摘要', JSON.stringify({ includeSoul: recallBody.includeSoul, includeSkills: recallBody.includeSkills }))
  check(recallParams.strict === undefined, '2e3 strict 参数已由 scopeMode 取代')
  check(recallBody.pwd === project, '2f 召回 pwd 用工作区根', JSON.stringify(recallBody))

  await tools.find((item) => item.name === 'memory_write').execute({ type: 'note', title: 'x', project_id: 'explicit' }, exec)
  check(seen.at(-1)?.body?.project_id === 'explicit', '2g 显式 project_id 不被覆盖', JSON.stringify(seen.at(-1)?.body))
}
// #endregion

// #region 2b. 技能工具（3 个）
{
  const calls = [
    ['skill_search', { query: '发布', layer: 'all', tags: ['release'], limit: 5 }, '/api/v1/skills/search'],
    ['skill_read', { name: 'release-check', layer: 'space' }, '/api/v1/skills/read'],
    ['skill_list', { layer: 'self', limit: 10, offset: 1, tag: 'release' }, '/api/v1/skills/list']
  ]
  for (const [name, args, path] of calls) {
    const tool = skillTools.find((item) => item.name === name)
    check(tool !== undefined && typeof tool.execute === 'function', `2b1 ${name} 已注册`)
    const result = await tool.execute(args)
    check(result?.ok === true, `2b2 ${name} 返回 ok`, JSON.stringify(result).slice(0, 120))
    const hit = seen.at(-1)
    check(hit?.path === path, `2b3 ${name} 打到 ${path}`, hit?.path)
    check(hit?.auth === 'Bearer sgm_probe_key' && hit?.space === 'sp_probe', `2b4 ${name} 带鉴权与空间头`)
    check(!JSON.stringify(result).includes('undefined'), `2b5 ${name} 输出无损`)
  }
  const find = skillTools.find((item) => item.name === 'skill_search')
  check(Array.isArray(find.parameters.required) && find.parameters.required.includes('query'), '2b6 skill_search 的 query 必填')
}

// #region 2c. 空间名解析（先查 /api/v1/spaces，再发解析后的空间 ID）
{
  const before = seen.length
  const nameProxy = createProxy({ config: fakeConfig({ serverURL: baseURL, apiKey: 'sgm_probe_key', spaceId: '演示空间' }) })
  const result = await nameProxy.request('/api/v1/memory/list', {})
  check(result?.ok === true, '2c1 空间名也能正常请求', JSON.stringify(result).slice(0, 120))
  const calls = seen.slice(before)
  check(calls[0]?.path === '/api/v1/spaces' && calls[0]?.space === undefined,
    '2c2 先查 /api/v1/spaces，且不带空间头', JSON.stringify(calls.map((item) => [item.path, item.space])))
  check(calls[0]?.auth === 'Bearer sgm_probe_key', '2c3 解析请求带同一个 key', calls[0]?.auth)
  check(calls.at(-1)?.path === '/api/v1/memory/list' && calls.at(-1)?.space === 'sp_probe',
    '2c4 实际请求带解析后的空间 ID', JSON.stringify(calls.at(-1)))

  const missingProxy = createProxy({ config: fakeConfig({ serverURL: baseURL, apiKey: 'sgm_probe_key', spaceId: '不存在' }) })
  let missingMessage = ''
  try { await missingProxy.request('/api/v1/memory/list', {}) } catch (error) { missingMessage = String(error.message) }
  check(missingMessage.includes('找不到空间') && missingMessage.includes('演示空间'),
    '2c5 空间名不存在时列出可用名称', missingMessage)
}

// #region 3. 错误映射
{
  const bodies = {
    '/api/v1/memory/list': { ok: false, error: 'unauthorized', message: '缺少 Authorization: Bearer <API key>' }
  }
  const server2 = createServer((req, res) => {
    const body = bodies[req.url]
    if (body === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'not_found', message: '未知路由' }))
      return
    }
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve))
  const badProxy = createProxy({ config: fakeConfig({ serverURL: `http://127.0.0.1:${server2.address().port}`, apiKey: 'bad', spaceId: 'sp_probe' }) })
  try {
    await badProxy.request('/api/v1/memory/list', {})
    check(false, '3a 401 应当抛错')
  } catch (error) {
    check(String(error.message).includes('401') && String(error.message).includes('API 密钥'), '3a 401 翻成可读错误', error.message)
  }
  try {
    await badProxy.request('/api/v1/unknown', {})
    check(false, '3b 404 应当抛错')
  } catch (error) {
    check(String(error.message).includes('404'), '3b 未知路由报 404', error.message)
  }
  server2.close()

  const server3 = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'space_required', message: '该密钥关联多个空间' }))
  })
  await new Promise((resolve) => server3.listen(0, '127.0.0.1', resolve))
  const multiProxy = createProxy({ config: fakeConfig({ serverURL: `http://127.0.0.1:${server3.address().port}`, apiKey: 'k', spaceId: '' }) })
  try {
    await multiProxy.request('/api/v1/memory/list', {})
    check(false, '3c space_required 应当抛错')
  } catch (error) {
    check(String(error.message).includes('多个空间') && /空间（名称或 ID）|空间 ID/.test(error.message), '3c space_required 提示填空间', error.message)
  }
  server3.close()

  const server4 = createServer((req, res) => {
    res.writeHead(409, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'space_not_writable', message: '空间归档中' }))
  })
  await new Promise((resolve) => server4.listen(0, '127.0.0.1', resolve))
  const archivedProxy = createProxy({ config: fakeConfig({ serverURL: `http://127.0.0.1:${server4.address().port}`, apiKey: 'k', spaceId: 'sp' }) })
  try {
    await archivedProxy.request('/api/v1/memory/list', {})
    check(false, '3d 409 应当抛错')
  } catch (error) {
    check(String(error.message).includes('409') && String(error.message).includes('不可写'), '3d 409 翻成空间不可写', error.message)
  }
  server4.close()

  const server5 = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, spaceId: 'sp_other' }))
  })
  await new Promise((resolve) => server5.listen(0, '127.0.0.1', resolve))
  const mismatchProxy = createProxy({ config: fakeConfig({ serverURL: `http://127.0.0.1:${server5.address().port}`, apiKey: 'k', spaceId: 'sp_expected' }) })
  try {
    await mismatchProxy.request('/api/v1/memory/list', {})
    check(false, '3e 空间不符应当抛错')
  } catch (error) {
    check(String(error.message).includes('空间不符'), '3e 断言响应 spaceId 与配置一致', error.message)
  }
  server5.close()
}
// #endregion

// #region 4. 工具侧把异常变成 ok:false
{
  const deadTools = createMemoryTools({
    proxy: createProxy({ config: fakeConfig({ serverURL: 'http://127.0.0.1:9', apiKey: 'k', spaceId: '' }), timeoutMs: 1500 })
  })
  const result = await deadTools.find((item) => item.name === 'memory_search').execute({ query: 'x' })
  check(result?.ok === false && String(result.message).includes('不可达'), '4a 不可达转成 ok:false + 可读原因', JSON.stringify(result))
}
// #endregion

// #region 5. 请求诊断 trace（会话「召回信息」视图的 API 请求/返回来源）
{
  const records = []
  const result = await proxy.request('/api/v1/memory/list', { probe: true }, {
    trace: (record) => records.push(record)
  })
  const record = records[0]
  check(records.length === 1, '5a trace 成功时回调一次', String(records.length))
  check(record?.path === '/api/v1/memory/list' && record?.method === 'POST' && record?.requestBody?.probe === true,
    '5b trace 带路径/方法/请求体', JSON.stringify(record))
  check(record?.ok === true && record?.status === 200 && record?.response?.ok === true && record?.error === null,
    '5c trace 带状态码/响应体/成功标记', JSON.stringify(record))
  check(typeof record?.durationMs === 'number' && record.durationMs >= 0 && typeof record?.at === 'number',
    '5d trace 带耗时与开始时间', JSON.stringify(record))
  check(result?.ok === true, '5e trace 不影响返回值')

  const failed = []
  let failedThrew = false
  try {
    await proxy.request('/api/v1/trace-fail', { x: 1 }, { trace: (entry) => failed.push(entry) })
  } catch {
    failedThrew = true
  }
  check(failedThrew === true, '5f 业务失败仍抛错')
  check(failed.length === 1 && failed[0].ok === false && failed[0].status === 400
    && failed[0].response?.message === '诊断失败示例' && typeof failed[0].error === 'string',
    '5g 失败也带状态码/响应体/错误', JSON.stringify(failed[0]))

  const noTrace = await proxy.request('/api/v1/memory/list', {})
  check(noTrace?.ok === true, '5h 不传 trace 行为不变')
  const boom = await proxy.request('/api/v1/memory/list', {}, {
    trace: () => { throw new Error('trace boom') }
  })
  check(boom?.ok === true, '5i trace 回调抛错不影响请求结果')
}
// #endregion

server.close()
await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
