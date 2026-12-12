/**
 * 探针：对话自动捕获（`lib/capture.js`）。
 *
 * 覆盖：
 *   1. turn/start→user/message→assistant/message→turn/end 提取为一轮两条；
 *   2. 插件注入的 user 消息（source.kind != user）被跳过；
 *   3. 冷启动前的事件（更早时间）不捕获；
 *   4. 上报打到 `/api/v1/capture`，带工作区覆盖（密钥/空间）；
 *   5. 工作区 `capture.enabled:false` 时不上报；
 *   6. 上报失败只 warn、不抛。
 *
 * 跑法：node probe/probe-capture.mjs
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { registerCapture } from '../lib/capture.js'
import { clearWorkspaceConfigCache } from '../lib/workspace-config.js'

let passed = 0
const failures = []

function check(condition, name, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push({ name, detail })
  console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const work = await mkdtemp(join(tmpdir(), 'sg-mem-capture-'))
const base = Date.now()
const reports = []
const proxy = {
  async request(path, body, overrides) {
    reports.push({ path, body, overrides })
    return { ok: true }
  }
}

const values = { serverURL: 'http://127.0.0.1:31799', apiKey: 'sgm_cap', spaceId: 'sp_cap', captureEnabled: true }
const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))

let handler = null
const ctx = {
  on(event, fn) {
    check(event === 'session/event', '0a 订阅 session/event')
    handler = fn
    return () => {}
  }
}

registerCapture({ ctx, config, proxy, clock: () => base })
check(typeof handler === 'function', '0b 注册了处理器')

/** 造事件。 */
const event = (type, data, time = base + 1) => ({ type, data, time })
const session = (id, cwd = '/tmp/project') => ({ id, header: { cwd, title: '标题' } })

/** 触发一轮并等上报完成。 */
async function turn(sessionValue, turnNumber = 1, extra = []) {
  handler(sessionValue, event('turn/start', { turn: turnNumber }))
  for (const item of extra) handler(sessionValue, item)
  handler(sessionValue, event('turn/end', { turn: turnNumber }))
  await new Promise((resolve) => setTimeout(resolve, 30))
}

// #region 1. 正常轮次
await turn(session('s1'), 1, [
  event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }),
  event('assistant/message', { message: { content: [{ type: 'text', text: '在的' }] } })
])
const first = reports.at(-1)
check(first?.path === '/api/v1/capture', '1a 打到 /api/v1/capture', first?.path)
check(first?.body?.sessionId === 's1' && first?.body?.turn === 1, '1b 会话/轮次正确', JSON.stringify(first?.body?.sessionId))
check(first?.body?.messages?.length === 2, '1c 提取两条消息', JSON.stringify(first?.body?.messages))
check(first?.body?.messages?.[0]?.role === 'user' && first?.body?.messages?.[0]?.content === '你好', '1d user 正文')
check(first?.body?.messages?.[1]?.role === 'assistant' && first?.body?.messages?.[1]?.content === '在的', '1e assistant 正文')
check(first?.body?.cwd === '/tmp/project' && first?.body?.title === '标题', '1f cwd/title 透传')
check(first?.body?.source === 'dsh', '1g source 标记 dsh')
// #endregion

// #region 2. 注入消息跳过
await turn(session('s2'), 1, [
  event('user/message', { source: { kind: 'plugin:memory' }, content: [{ type: 'text', text: '注入的上下文' }] }),
  event('assistant/message', { message: { content: [{ type: 'text', text: '收到' }] } })
])
const second = reports.at(-1)
check(second?.body?.messages?.length === 1 && second?.body?.messages?.[0]?.role === 'assistant', '2a 注入消息不算用户输入', JSON.stringify(second?.body?.messages))
// #endregion

// #region 3. 冷启动
handler(session('s4'), event('user/message', { source: { kind: 'user' }, content: '旧历史' }, base - 500))
await turn(session('s4'), 1, [])
check(reports.filter((item) => item.body?.sessionId === 's4').length === 0, '3a 冷启动前的事件不捕获')
// #endregion

// #region 4. 不上报空轮次
await turn(session('s5'), 1, [])
check(reports.filter((item) => item.body?.sessionId === 's5').length === 0, '4a 空轮次不上报')
// #endregion

// #region 5. 工作区关闭捕获
{
  const off = join(work, 'project-off')
  await mkdir(join(off, '.ag-mem'), { recursive: true })
  await writeFile(join(off, '.ag-mem', 'config.json'), JSON.stringify({ version: 2, capture: { enabled: false } }), 'utf8')
  clearWorkspaceConfigCache()
  let called = false
  const offProxy = { request: async () => { called = true; return { ok: true } } }
  registerCapture({ ctx, config, proxy: offProxy, clock: () => base, logger: { warn: () => {} } })
  await turn(session('off', off), 1, [event('user/message', { source: { kind: 'user' }, content: 'x' })])
  check(called === false, '5a 工作区 capture.enabled=false 时不上报')
  // 恢复默认处理器
  registerCapture({ ctx, config, proxy, clock: () => base, logger: { warn: () => {} } })
}
// #endregion

// #region 6. 工作区覆盖地址/密钥/空间
{
  const project = join(work, 'project-ws')
  await mkdir(join(project, '.ag-mem'), { recursive: true })
  await writeFile(join(project, '.ag-mem', 'config.json'), JSON.stringify({
    version: 2,
    server: { url: 'http://127.0.0.1:31795', api_key: 'sgm_ws', space: 'sp_ws' }
  }), 'utf8')
  clearWorkspaceConfigCache()
  await turn(session('ws', project), 1, [event('user/message', { source: { kind: 'user' }, content: 'x' })])
  const hit = reports.filter((item) => item.body?.sessionId === 'ws').at(-1)
  check(hit?.overrides?.baseURL === 'http://127.0.0.1:31795', '6a 工作区地址覆盖', JSON.stringify(hit?.overrides))
  check(hit?.overrides?.apiKey === 'sgm_ws' && hit?.overrides?.spaceId === 'sp_ws', '6b 工作区密钥/空间覆盖', JSON.stringify(hit?.overrides))
}
// #endregion

// #region 7. 上报失败不抛
{
  const failingProxy = { request: async () => { throw new Error('记忆服务不可达') } }
  let warned = 0
  registerCapture({ ctx, config, proxy: failingProxy, clock: () => base, logger: { warn: () => { warned += 1 } } })
  let threw = false
  try {
    await turn(session('s6'), 1, [event('user/message', { source: { kind: 'user' }, content: 'x' })])
  } catch {
    threw = true
  }
  check(threw === false, '7a 上报失败不抛')
  check(warned === 1, '7b 失败只 warn 一次（节流窗口内）', String(warned))
}
// #endregion

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
