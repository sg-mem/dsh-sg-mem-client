/**
 * 探针：`lib/recall.js`（会话开始召回 + 人物画像注入）。
 *
 * 覆盖：
 *   1. `recallBodyOf` 作用域（project_id > pwd > server）与预算字段；
 *   2. `recallMessagesOf` 把记忆片段与画像拆成两条消息，空内容不产生消息；
 *   3. `registerRecallInjection`：第一轮第一步注入一次，之后（同会话后续轮次/步骤）不再请求；
 *   4. 子代理会话、空轮次、被拒绝的步骤不注入；
 *   5. 工作区 `recall.enabled=false`、插件 `recallEnabled=false` 都不请求；
 *   6. 召回失败只 warn、不抛，本轮照常进入。
 *
 * 跑法：node probe/probe-recall.mjs
 */
import { hostname } from 'node:os'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  machineName,
  recallBodyOf,
  recallMessagesOf,
  registerRecallInjection,
  RECALL_LIMIT,
  RECALL_MAX_CHARS,
  RECALL_SOURCE,
  SOUL_SOURCE
} from '../lib/recall.js'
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

const work = await mkdtemp(join(tmpdir(), 'sg-mem-recall-'))

// #region 1. 请求体
{
  const body = recallBodyOf({
    cwd: '/data/ai/sg-mem',
    title: '部署排障',
    workspaceConfig: { projectId: 'ws-project', soulLayer: 'space' },
    pluginConfig: { projectId: 'plugin-project', soulEnabled: true, soulLayer: 'self' }
  })
  check(body.project_id === 'ws-project', '1a 工作区 project_id 优先于插件', JSON.stringify(body))
  check(body.pwd === '/data/ai/sg-mem', '1b 带 pwd', JSON.stringify(body))
  check(body.context === '部署排障', '1c 会话标题作为检索种子', JSON.stringify(body))
  check(body.limit === RECALL_LIMIT && body.maxChars === RECALL_MAX_CHARS, '1d 预算字段', JSON.stringify(body))
  check(body.soulLayer === 'space', '1e soulLayer 工作区优先', JSON.stringify(body))
  check(body.includeSoul === true, '1f includeSoul 默认开', JSON.stringify(body))
  check(body.server === machineName(), '1g server 取本机名', JSON.stringify(body))
  check(machineName() === hostname().trim(), '1h machineName 与 hostname 一致')

  const bare = recallBodyOf({ pluginConfig: {} })
  check(bare.project_id === undefined, '1i 没配项目标识时不带 project_id', JSON.stringify(bare))
  check(bare.pwd === undefined && bare.context === undefined, '1j 没有 cwd/标题时不带空字段', JSON.stringify(bare))
  check(bare.soulLayer === 'self', '1k soulLayer 默认 self', JSON.stringify(bare))

  const noSoul = recallBodyOf({ workspaceConfig: { soulEnabled: false } })
  check(noSoul.includeSoul === false, '1l 工作区关闭画像', JSON.stringify(noSoul))
}
// #endregion

// #region 2. 消息
{
  const messages = recallMessagesOf({
    text: '## 记忆召回（1 条）\n- [回复用中文](user/u/x.md)',
    soul: { exists: true, layer: 'self', content: '# 人物画像\n\n语气直接。' }
  })
  check(messages.length === 2, '2a 记忆片段与画像各一条消息', String(messages.length))
  check(messages[0]?.source?.kind === RECALL_SOURCE && messages[0]?.source?.form === 'recall', '2b 记忆片段来源标记', JSON.stringify(messages[0]?.source))
  check(messages[0]?.role === 'user' && messages[0]?.content?.[0]?.text.includes('记忆召回'), '2c 记忆片段正文', messages[0]?.content?.[0]?.text?.slice(0, 40))
  check(messages[1]?.source?.kind === SOUL_SOURCE && messages[1]?.source?.form === 'instructions', '2d 画像来源标记', JSON.stringify(messages[1]?.source))
  check(messages[1]?.content?.[0]?.text.includes('人物画像'), '2e 画像单独一条、不混记忆条目', messages[1]?.content?.[0]?.text?.slice(0, 40))
  check(typeof messages[0]?.id === 'string' && messages[0].id !== '', '2f 消息带稳定 id')

  check(recallMessagesOf({ text: '', soul: { exists: false, content: '' } }).length === 0, '2g 空召回不产生消息')
  check(recallMessagesOf({}).length === 0, '2h 空响应不产生消息')
  check(recallMessagesOf({ soul: { exists: true, content: '   ' } }).length === 0, '2i 空白画像不产生消息')
  check(recallMessagesOf({ text: 'x' }).length === 1, '2j 没有画像时只发记忆片段')
}
// #endregion

// #region 3. 注入时机
{
  const requests = []
  const proxy = {
    async request(path, body, overrides) {
      requests.push({ path, body, overrides })
      return { ok: true, text: '## 记忆召回（1 条）\n- [偏好](user/u/x.md)', soul: { exists: true, layer: 'self', content: '语气直接。' } }
    }
  }
  const handlers = new Map()
  const ctx = { on(event, handler) { handlers.set(event, handler) } }
  const config = fakeConfig({ recallEnabled: true, projectId: 'sg-mem' })
  registerRecallInjection({ ctx, config, proxy, logger: { warn: () => {} } })
  const handler = handlers.get('agent/pre-step')
  check(typeof handler === 'function', '3a 订阅 agent/pre-step')

  const session = { id: 'sess-1', header: { cwd: work, title: '测试' } }
  const next = async () => ({ kind: 'enter', messages: [{ id: 'm1' }] })
  const decision = await handler({ agent: { session }, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, next)

  check(requests.length === 1, '3b 第一轮第一步请求一次', String(requests.length))
  check(requests[0]?.path === '/api/v1/memory/recall', '3c 打到 /api/v1/memory/recall', requests[0]?.path)
  check(requests[0]?.body?.project_id === 'sg-mem' && requests[0]?.body?.pwd === work, '3d 带作用域', JSON.stringify(requests[0]?.body))
  check(decision.kind === 'enter' && decision.messages.length === 3, '3e 注入两条上下文消息（追加在用户输入之后）', JSON.stringify(decision.messages.map((item) => item.id)))
  check(decision.messages[0]?.id === 'm1', '3f 原消息顺序不变', JSON.stringify(decision.messages.map((item) => item.id)))
  check(decision.messages[1]?.source?.kind === RECALL_SOURCE && decision.messages[2]?.source?.kind === SOUL_SOURCE, '3g 记忆在前、画像在后')
  check(decision.messages[1]?.id !== decision.messages[2]?.id, '3h 两条消息 id 不同')

  await handler({ agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, next)
  check(requests.length === 1, '3i 同轮后续步骤不重复请求', String(requests.length))

  await handler({ agent: { session }, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, next)
  check(requests.length === 1, '3j 同会话后续轮次不重复请求', String(requests.length))

  const other = { id: 'sess-2', header: { cwd: work } }
  await handler({ agent: { session: other }, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, next)
  check(requests.length === 2, '3k 另一个会话重新注入', String(requests.length))
}
// #endregion

// #region 4. 跳过场景
{
  const requests = []
  const handlers = new Map()
  const proxy = {
    async request() {
      requests.push(1)
      return { ok: true, text: 'x' }
    }
  }
  registerRecallInjection({
    ctx: { on(event, handler) { handlers.set(event, handler) } },
    config: fakeConfig({ recallEnabled: true }),
    proxy,
    logger: { warn: () => {} }
  })
  const handler = handlers.get('agent/pre-step')
  const enter = async () => ({ kind: 'enter', messages: [{ id: 'm1' }] })

  const sub = { id: 'sub-1', header: { cwd: work, origin: 'subagent' } }
  await handler({ agent: { session: sub }, messages: [], turn: 1, step: 1 }, enter)
  check(requests.length === 0, '4a 子代理会话不注入')

  await handler({ agent: { session: { id: 's-empty', header: { cwd: work } } }, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  check(requests.length === 0, '4b 空轮次不注入')

  const rejected = await handler({ agent: { session: { id: 's-reject', header: { cwd: work } } }, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'reject' }))
  check(rejected.kind === 'reject' && requests.length === 0, '4c 被拒绝的步骤原样返回')

  const noSession = await handler({ agent: {}, messages: [], turn: 1, step: 1 }, enter)
  check(noSession.kind === 'enter' && requests.length === 0, '4d 没有会话时不注入')
}
// #endregion

// #region 5. 关闭开关
{
  let subscribed = false
  const off = registerRecallInjection({
    ctx: { on() { subscribed = true } },
    config: fakeConfig({ recallEnabled: false }),
    proxy: { async request() { throw new Error('不应请求') } }
  })
  check(subscribed === false && typeof off === 'function', '5a recallEnabled=false 时不订阅')

  const project = join(work, 'project-off')
  await mkdir(join(project, '.ag-mem'), { recursive: true })
  await writeFile(join(project, '.ag-mem', 'config.json'), JSON.stringify({ version: 2, recall: { enabled: false } }), 'utf8')
  clearWorkspaceConfigCache()
  let requested = 0
  const handlers = new Map()
  registerRecallInjection({
    ctx: { on(event, handler) { handlers.set(event, handler) } },
    config: fakeConfig({ recallEnabled: true }),
    proxy: { async request() { requested += 1; return { ok: true, text: 'x' } } },
    logger: { warn: () => {} }
  })
  const handler = handlers.get('agent/pre-step')
  const decision = await handler({
    agent: { session: { id: 'ws-off', header: { cwd: project } } },
    messages: [], turn: 1, step: 1
  }, async () => ({ kind: 'enter', messages: [{ id: 'm1' }] }))
  check(requested === 0, '5b 工作区 recall.enabled=false 时不请求', String(requested))
  check(decision.messages.length === 1, '5c 不注入时决策原样返回', JSON.stringify(decision.messages.length))
}
// #endregion

// #region 6. 失败降级
{
  const handlers = new Map()
  let warned = 0
  registerRecallInjection({
    ctx: { on(event, handler) { handlers.set(event, handler) } },
    config: fakeConfig({ recallEnabled: true }),
    proxy: { async request() { throw new Error('记忆服务不可达') } },
    logger: { warn() { warned += 1 } },
    clock: () => 1
  })
  const handler = handlers.get('agent/pre-step')
  let threw = false
  let decision = null
  try {
    decision = await handler({ agent: { session: { id: 's-fail', header: { cwd: work } } }, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [{ id: 'm1' }] }))
  } catch {
    threw = true
  }
  check(threw === false, '6a 召回失败不抛')
  check(decision?.kind === 'enter' && decision.messages.length === 1, '6b 失败时本轮照常进入', JSON.stringify(decision?.messages?.length))
  check(warned === 1, '6c 失败 warn 一次', String(warned))
}
// #endregion

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
