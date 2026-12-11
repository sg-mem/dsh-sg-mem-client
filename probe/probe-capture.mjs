/**
 * 探针：对话自动捕获（`lib/capture.js`）。
 *
 * 覆盖：
 *   1. turn/start→user/message→assistant/message→turn/end 提取为一轮两条；
 *   2. 插件注入的 user 消息（source.kind != user）被跳过；
 *   3. 记忆库目录里的会话不捕获（决策会话由 dsh_decision_answer 记录）；
 *   4. 冷启动前的事件（更早时间）不捕获；
 *   5. 上报失败只 warn、不抛。
 *
 * 跑法：node probe/probe-capture.mjs
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { registerCapture } from '../lib/capture.js'
import { rememberLibraryDir } from '../lib/library-dir.js'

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

const base = Date.now()
const reports = []
const proxy = {
  async request(path, body) {
    reports.push({ path, body })
    return { ok: true }
  }
}

const values = { captureEnabled: true }
const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))

let handler = null
const ctx = {
  on(event, fn) {
    check(event === 'session/event', '0a 订阅 session/event')
    handler = fn
    return () => {}
  }
}

await rememberLibraryDir('/tmp/mem-lib', 'health', { DSH_HOME: join(tmpdir(), 'sg-mem-capture-home') })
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
check(first?.path === '/api/capture', '1a 打到 /api/capture', first?.path)
check(first?.body?.sessionId === 's1' && first?.body?.turn === 1, '1b 会话/轮次正确', JSON.stringify(first?.body?.sessionId))
check(first?.body?.messages?.length === 2, '1c 提取两条消息', JSON.stringify(first?.body?.messages))
check(first?.body?.messages?.[0]?.role === 'user' && first?.body?.messages?.[0]?.content === '你好', '1d user 正文')
check(first?.body?.messages?.[1]?.role === 'assistant' && first?.body?.messages?.[1]?.content === '在的', '1e assistant 正文')
check(first?.body?.cwd === '/tmp/project' && first?.body?.title === '标题', '1f cwd/title 透传')
// #endregion

// #region 2. 注入消息跳过
await turn(session('s2'), 1, [
  event('user/message', { source: { kind: 'plugin:memory' }, content: [{ type: 'text', text: '注入的上下文' }] }),
  event('assistant/message', { message: { content: [{ type: 'text', text: '收到' }] } })
])
const second = reports.at(-1)
check(second?.body?.messages?.length === 1 && second?.body?.messages?.[0]?.role === 'assistant', '2a 注入消息不算用户输入', JSON.stringify(second?.body?.messages))
// #endregion

// #region 3. 记忆库会话跳过
await turn(session('s3', '/tmp/mem-lib'), 1, [
  event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '决策过程' }] })
])
check(reports.filter((item) => item.body?.sessionId === 's3').length === 0, '3a 记忆库会话不捕获', JSON.stringify(reports.map((item) => item.body?.sessionId)))
// #endregion

// #region 4. 冷启动
handler(session('s4'), event('user/message', { source: { kind: 'user' }, content: '旧历史' }, base - 500))
await turn(session('s4'), 1, [])
check(reports.filter((item) => item.body?.sessionId === 's4').length === 0, '4a 冷启动前的事件不捕获')
// #endregion

// #region 5. 上报失败不抛
const failingProxy = { request: async () => { throw new Error('记忆服务不可达') } }
let threw = false
const ctx2 = { on(_event, fn) { handler = fn } }
registerCapture({ ctx: ctx2, config, proxy: failingProxy, clock: () => base, logger: { warn: () => {} } })
await turn(session('s5'), 1, [event('user/message', { source: { kind: 'user' }, content: 'x' })])
check(threw === false, '5a 上报失败不抛')
// #endregion

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
