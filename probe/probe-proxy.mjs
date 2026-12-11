/**
 * 探针：`lib/memory-tools.js`（7 个记忆工具代理）+ `dsh_decision_answer` 的服务/兜底两条路径。
 *
 * 用真实 node:http 桩服务，验证：
 *   1. 每个工具打到正确的 REST 路径与入参；
 *   2. 工具输出可 JSON 序列化（无 undefined）；
 *   3. 决策落盘走 `/api/decisions`，服务不可达时本地兜底并带 note。
 *
 * 跑法：node probe/probe-proxy.mjs
 */
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureLibrary } from '../lib/library.js'
import { createMemoryTools } from '../lib/memory-tools.js'
import { createPendingTable } from '../lib/pending.js'
import { createProxy } from '../lib/proxy.js'
import { createTools } from '../lib/tools.js'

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
function fakeConfig(url) {
  const values = {
    memoryPath: '/tmp/mem-probe', libraryPath: '/tmp/mem-probe',
    memoryServerURL: url, memoryServerToken: 'tkn',
    captureEnabled: true,
    sessionTtlHours: 12, defaultTimeoutSeconds: 600, maxPending: 8, maxQuestionBytes: 32768
  }
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
}

const seen = []
const work = await mkdtemp(join(tmpdir(), 'sg-mem-proxy-'))

/** 桩服务：记录请求，返回固定结构。 */
const server = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const payload = body === '' ? null : JSON.parse(body)
  seen.push({ path: req.url, auth: req.headers.authorization, body: payload })
  const send = (value, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(value))
  }
  if (req.url === '/api/memory/list') return send({ ok: true, entries: [], total: 0 })
  if (req.url === '/api/decisions') return send({ ok: true, id: payload?.id ?? 'x', uri: 'decisions/x.md', path: '/tmp/mem-probe/decisions/x.md' })
  if (req.url === '/health') return send({ ok: true, counts: { note: 1 } })
  return send({ ok: true, echoed: payload })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const config = fakeConfig(`http://127.0.0.1:${port}`)
const proxy = createProxy({ config })
const tools = createMemoryTools({ config, proxy })

// #region 1. 7 个工具路径
const calls = [
  ['memory_write', { type: 'note', title: '标题', content: '正文' }, '/api/memory/write'],
  ['memory_read', { uri: 'memories/notes/x.md' }, '/api/memory/read'],
  ['memory_edit', { uri: 'memories/notes/x.md', old: 'a', new: 'b' }, '/api/memory/edit'],
  ['memory_search', { query: '关键词' }, '/api/memory/search'],
  ['memory_list', { limit: 5 }, '/api/memory/list'],
  ['memory_forget', { uri: 'memories/notes/x.md', confirm: true }, '/api/memory/forget'],
  ['memory_query', { question: '以前怎么定的' }, '/api/memory/query']
]
for (const [name, args, path] of calls) {
  const tool = tools.find((item) => item.name === name)
  check(tool !== undefined && typeof tool.execute === 'function', `1a ${name} 已注册`)
  const result = await tool.execute(args)
  check(result?.ok === true, `1b ${name} 返回 ok`, JSON.stringify(result).slice(0, 120))
  const hit = seen.find((item) => item.path === path)
  check(hit !== undefined && hit.body !== null, `1c ${name} 打到 ${path}`, JSON.stringify(seen.map((item) => item.path)))
  check(hit?.auth === 'Bearer tkn', `1d ${name} 带 Bearer`, hit?.auth)
  check(JSON.stringify(result) !== undefined && !JSON.stringify(result).includes('undefined'), `1e ${name} 输出无损`)
}
// #endregion

// #region 2. 决策落盘：服务成功路径
{
  const pending = createPendingTable()
  const dir = join(work, 'lib')
  await ensureLibrary(dir)
  const agent = { session: { id: 'sess-1', header: { cwd: dir } } }
  const decisionTools = createTools({
    config,
    pending,
    proxy,
    sessions: { acquire: async () => ({ ok: false, message: 'probe' }) }
  })
  const registration = pending.add({
    callId: 'call-1',
    questionId: 'q-1',
    decisionSessionId: 'sess-1',
    question: '用哪个方案？',
    request: { type: 'single', options: [{ label: 'A' }, { label: 'B' }], decisionId: 'd-1', callerCwd: '/tmp/proj' }
  })
  check(registration.ok === true, '2a 待答登记成功')
  const answer = await decisionTools.answer.execute({
    status: 'decided',
    answer: { selected: ['A'] },
    rationale: 'A 更省事',
    confidence: 0.8,
    questionId: 'q-1'
  }, { agent })
  check(answer.status === 'decided' && answer.recordPath === '/tmp/mem-probe/decisions/x.md', '2b 服务落盘并回传 path', JSON.stringify(answer))
  const hit = seen.find((item) => item.path === '/api/decisions')
  check(hit?.body?.selected?.[0] === 'A' && hit?.body?.options?.length === 2, '2c 决策载荷逐字正确', JSON.stringify(hit?.body))
}

// #region 3. 决策落盘：服务不可达 → 本地兜底
{
  const pending = createPendingTable()
  const dir = join(work, 'offline')
  await ensureLibrary(dir)
  const agent = { session: { id: 'sess-2', header: { cwd: dir } } }
  const deadConfig = fakeConfig('http://127.0.0.1:9')
  const deadProxy = createProxy({ config: deadConfig, timeoutMs: 2000 })
  const decisionTools = createTools({
    config: deadConfig,
    pending,
    proxy: deadProxy,
    sessions: { acquire: async () => ({ ok: false, message: 'probe' }) }
  })
  pending.add({
    callId: 'call-2',
    questionId: 'q-2',
    decisionSessionId: 'sess-2',
    question: '离线决策',
    request: { type: 'text', options: [], decisionId: '2026-12-10-offline', callerCwd: '/tmp/proj' }
  })
  const answer = await decisionTools.answer.execute({
    status: 'decided',
    answer: { text: '照办' },
    rationale: '离线也要留记录',
    confidence: 0.5,
    questionId: 'q-2'
  }, { agent })
  check(answer.status === 'decided', '3a 离线仍返回 decided', JSON.stringify(answer))
  check(String(answer.note ?? '').includes('服务不可达'), '3b 兜底带 note', answer.note)
  const text = await readFile(join(dir, 'decisions', '2026-12-10-offline.md'), 'utf8')
  check(text.includes('离线决策') && text.includes('照办'), '3c 本地记录内容完整')
}
// #endregion

server.close()
await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
