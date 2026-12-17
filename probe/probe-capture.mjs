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
const event = (type, data, time = base + 1, seq) => ({
  type, data, time, ...(seq === undefined ? {} : { seq })
})
const session = (id, cwd = '/tmp/project', header = {}) => ({
  id,
  header: { cwd, title: '标题', ...header }
})

/** 触发一轮并等上报完成。 */
async function turn(sessionValue, turnNumber = 1, extra = []) {
  handler(sessionValue, event('turn/start', { turn: turnNumber }, base + 1))
  for (const item of extra) handler(sessionValue, item)
  handler(sessionValue, event('turn/end', {
    turn: turnNumber,
    reason: { kind: 'completed' }
  }, base + 100))
  await new Promise((resolve) => setTimeout(resolve, 30))
}

// #region 1. 正常轮次 + 元数据（agent/turn/client/模型/usage）
{
  const lead = session('s1', '/tmp/project', {
    createdAt: base - 1000, agentPreset: 'lead', origin: 'subagent',
    parentSession: 'parent-1', delegationDepth: 1
  })
  await turn(lead, 1, [
    event('step/start', { turn: 1, step: 1 }, base + 2, 10),
    event('step/start', { turn: 1, step: 2 }, base + 3, 11),
    event('user/message', {
      id: 'msg-user-1', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }]
    }, base + 4, 12),
    event('assistant/message', {
      step: 1, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      message: {
        id: 'msg-assistant-1', content: [{ type: 'text', text: '在的' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }
      }
    }, base + 50, 13),
    event('assistant/message', {
      step: 2, interrupted: true, usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
      message: {
        id: 'msg-assistant-2', content: [{ type: 'text', text: '还有' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }
      }
    }, base + 60, 14)
  ])
  const first = reports.at(-1)
  check(first?.path === '/api/v1/capture', '1a 打到 /api/v1/capture', first?.path)
  check(first?.body?.sessionId === 's1' && first?.body?.turn === 1, '1b 会话/轮次正确', JSON.stringify(first?.body?.sessionId))
  check(first?.body?.messages?.length === 3, '1c 提取三条消息', JSON.stringify(first?.body?.messages))
  check(first?.body?.messages?.[0]?.role === 'user' && first?.body?.messages?.[0]?.content === '你好', '1d user 正文')
  check(first?.body?.messages?.[0]?.id === 'msg-user-1' && first?.body?.messages?.[0]?.seq === 12, '1e 消息 id/seq')
  check(first?.body?.messages?.[1]?.role === 'assistant' && first?.body?.messages?.[1]?.content === '在的', '1f assistant 正文')
  check(first?.body?.messages?.[1]?.id === 'msg-assistant-1' && first?.body?.messages?.[1]?.seq === 13, '1g assistant 消息 id/seq')
  check(first?.body?.cwd === '/tmp/project' && first?.body?.title === '标题', '1h cwd/title 透传')
  check(first?.body?.source === 'dsh', '1i source 标记 dsh')
  check(first?.body?.agent?.id === 's1' && first?.body?.agent?.name === 'lead'
    && first?.body?.agent?.preset === 'lead' && first?.body?.agent?.kind === 'subagent'
    && first?.body?.agent?.origin === 'subagent' && first?.body?.agent?.parentSessionId === 'parent-1'
    && first?.body?.agent?.delegationDepth === 1 && first?.body?.agent?.source === 'dsh',
  '1j agent 元数据（preset/origin/lineage）', JSON.stringify(first?.body?.agent))
  check(first?.body?.client?.name === '@dongasai/dsh-sg-mem-client'
    && first?.body?.client?.version === '0.7.0' && first?.body?.client?.host === 'dsh'
    && first?.body?.client?.platform === process.platform,
  '1k client 元数据', JSON.stringify(first?.body?.client))
  check(first?.body?.sessionCreatedAt === base - 1000, '1l sessionCreatedAt 透传')
  check(typeof first?.body?.occurredAt === 'string' && first.body.occurredAt === new Date(base + 1).toISOString(),
    '1m occurredAt 为 turn/start 时间', String(first?.body?.occurredAt))
  check(first?.body?.turnMeta?.startedAt === new Date(base + 1).toISOString()
    && first?.body?.turnMeta?.endedAt === new Date(base + 100).toISOString(),
  '1n turnMeta 起止时间', JSON.stringify(first?.body?.turnMeta))
  check(first?.body?.turnMeta?.durationMs === 99, '1o turnMeta 耗时', String(first?.body?.turnMeta?.durationMs))
  check(first?.body?.turnMeta?.steps === 2, '1p turnMeta 步数', String(first?.body?.turnMeta?.steps))
  check(first?.body?.turnMeta?.reason === 'completed', '1q turnMeta 结束原因', String(first?.body?.turnMeta?.reason))
  check(first?.body?.turnMeta?.interrupted === true, '1r turnMeta 中断标记')
  check(first?.body?.turnMeta?.usage?.inputTokens === 150
    && first?.body?.turnMeta?.usage?.outputTokens === 30
    && first?.body?.turnMeta?.usage?.totalTokens === 180,
  '1s turnMeta 汇总 usage', JSON.stringify(first?.body?.turnMeta?.usage))
  check(first?.body?.model?.provider === 'deepseek' && first?.body?.model?.model === 'deepseek-chat',
    '1t 模型元数据', JSON.stringify(first?.body?.model))
}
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
  await writeFile(join(off, '.ag-mem', 'config.json'), JSON.stringify({ capture: { enabled: false } }), 'utf8')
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
  await writeFile(join(project, '.ag-mem', 'config.local.json'), JSON.stringify({
    server: { url: 'http://127.0.0.1:31795', api_key: 'sgm_ws', space: 'sp_ws' }
  }), 'utf8')
  clearWorkspaceConfigCache()
  await turn(session('ws', project), 1, [event('user/message', { source: { kind: 'user' }, content: 'x' })])
  const hit = reports.filter((item) => item.body?.sessionId === 'ws').at(-1)
  const connection = hit?.overrides?.connection
  check(connection?.baseURL === 'http://127.0.0.1:31795', '6a 工作区整组地址覆盖', JSON.stringify(hit?.overrides))
  check(connection?.apiKey === 'sgm_ws' && connection?.spaceId === 'sp_ws', '6b 密钥/空间在同一连接组', JSON.stringify(hit?.overrides))
  check(connection?.source === 'local', '6c 连接组来源可追溯', JSON.stringify(connection))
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
