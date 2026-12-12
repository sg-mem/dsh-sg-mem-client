/**
 * 探针：`lib/memory-tools.js`（10 个记忆工具）与 `lib/proxy.js` 的错误映射。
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
  if (req.url === '/api/v1/memory/recall') return send({ ok: true, mode: 'keyword', entries: [], text: '', total: 0, spaceId })
  if (req.url === '/api/v1/decision/solve') {
    return send({ ok: true, id: 'd-1', uri: 'user/u/decisions/d-1.md', selected: 'A', rationale: 'r', spaceId })
  }
  if (req.url === '/health') return send({ ok: true, version: '0.6.0' })
  if (req.url === '/api/v1/space') return send({ ok: true, spaceId, space: { spaceId, name: '空间' } })
  if (req.url === '/api/v1/space-list') return send({ ok: true, spaces: [{ id: spaceId }] })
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

// #region 1. 10 个工具路径 / 请求头 / 入参
const calls = [
  ['memory_write', { type: 'note', title: '标题', content: '正文', layer: 'space' }, '/api/v1/memory/write'],
  ['memory_read', { uri: 'user/u/resources/notes/x.md' }, '/api/v1/memory/read'],
  ['memory_edit', { uri: 'user/u/resources/notes/x.md', old: 'a', new: 'b' }, '/api/v1/memory/edit'],
  ['memory_search', { query: '关键词' }, '/api/v1/memory/search'],
  ['memory_list', { limit: 5 }, '/api/v1/memory/list'],
  ['memory_forget', { uri: 'user/u/resources/notes/x.md', confirm: true }, '/api/v1/memory/forget'],
  ['memory_overview', {}, '/api/v1/memory/overview'],
  ['memory_share', { uri: 'user/u/resources/notes/x.md' }, '/api/v1/memory/share'],
  ['memory_recall', { query: '部署' }, '/api/v1/memory/recall'],
  ['memory_reflect', { question: '以前怎么定的' }, '/api/v1/memory/reflect']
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
// #endregion

// #region 2. 工作区配置覆盖
{
  const project = join(work, 'proj')
  await mkdir(join(project, '.ag-mem'), { recursive: true })
  await writeFile(join(project, '.ag-mem', 'config.json'), JSON.stringify({
    version: 2,
    server: { url: baseURL, api_key: 'sgm_workspace', space: 'sp_ws' }
  }), 'utf8')
  clearWorkspaceConfigCache()
  const tool = tools.find((item) => item.name === 'memory_search')
  const before = seen.length
  await tool.execute({ query: 'x' }, { agent: { session: { header: { cwd: project } } } })
  const hit = seen.at(-1)
  check(seen.length === before + 1, '2a 工作区会话发起一次请求')
  check(hit?.auth === 'Bearer sgm_workspace', '2b 工作区密钥覆盖插件设置', hit?.auth)
  check(hit?.space === 'sp_ws', '2c 工作区空间覆盖插件设置', hit?.space)
}
// #endregion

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
  const badProxy = createProxy({ config: fakeConfig({ serverURL: `http://127.0.0.1:${server2.address().port}`, apiKey: 'bad', spaceId: 'sp' }) })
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
    check(String(error.message).includes('多个空间') && String(error.message).includes('空间 ID'), '3c space_required 提示填空间', error.message)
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

server.close()
await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
