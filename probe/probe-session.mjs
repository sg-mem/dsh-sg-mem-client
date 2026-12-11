/**
 * 探针：决策会话的创建/恢复参数（2026-12-10 真机故障的回归探针）。
 *
 * 真机故障：`dsh_decision_ask` 等 600 秒返回 pending，决策会话第一回合直接报
 * `agent "..." has no provider/model: set AgentOptions.provider and AgentOptions.model
 * or record a model selection`。原因是 `ctx.agents.create` / `ctx.agents.resume` 没带
 * `agentOptions`。旧探针把 agents 全换成假实现，所以没测到这条。
 *
 * 覆盖：
 *   1. `modelRouteOf` 的路由取值（记录的选择优先，AgentOptions 兜底）
 *   2. 首次提问：`agents.create` 必须拿到 provider/model（假实现缺了就抛真机同款错误）
 *   3. 复用活会话：不再 create
 *   4. 没有可用的路由：明确拒绝，不带着空路由去 create
 *   5. 过期重建 / resume 成功 / resume 失败重建：都带着路由
 *   6. 改库路径：旧会话 cwd 不匹配 → 新建，并带路由
 *   7. `dsh_decision_ask` 把调用方的路由透传给会话管理器
 *
 * 跑法：node probe/probe-session.mjs
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureLibrary, statePathOf } from '../lib/library.js'
import { createPendingTable } from '../lib/pending.js'
import { createSessionManager } from '../lib/session.js'
import { createStateStore } from '../lib/state.js'
import { createTools, modelRouteOf } from '../lib/tools.js'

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

/**
 * volatile 配置假件。
 * @param {object} values - 各字段的值。
 * @returns 只有 `get()` 的配置对象。
 */
function fakeConfig(values) {
  const base = { sessionTtlHours: 12, defaultTimeoutSeconds: 600, maxPending: 8, maxQuestionBytes: 32768, ...values }
  return Object.fromEntries(Object.entries(base).map(([key, value]) => [key, { get: () => value }]))
}

/**
 * 造一条假 agent。
 * @param {string} id - 会话 id。
 * @param {string} cwd - 会话工作目录。
 * @returns 假 agent。
 */
function agentOf(id, cwd) {
  return {
    id,
    session: { id, header: { cwd }, requestHeader: () => undefined },
    followup() {},
    cancel() {}
  }
}

/**
 * 造决策会话管理器用的假 ctx（`agents` 模拟真机契约：没有 provider/model 就抛）。
 * @param {object} options - `live`（活的会话表）、`resumeBehavior`（`ok` / `fail`）。
 * @returns `{ ctx, calls }`。
 */
function makeCtx(options = {}) {
  const live = options.live ?? new Map()
  const calls = { create: [], resume: [], get: [] }
  let createdCount = 0
  const ctx = {
    get() {
      return undefined
    },
    effect(fn) {
      const dispose = typeof fn === 'function' ? fn() : undefined
      return typeof dispose === 'function' ? dispose : () => {}
    },
    workspaceRegistry: { create: async () => undefined },
    agents: {
      get(id) {
        calls.get.push(String(id))
        return live.get(String(id))
      },
      async create(createOptions) {
        calls.create.push(createOptions)
        const route = createOptions.agentOptions ?? {}
        if (typeof route.provider !== 'string' || typeof route.model !== 'string') {
          // 与真机 @deepseek-ai/dsh-agent-loop 的报错同款：缺 route 就在第一回合炸。
          throw new Error(`agent "${createOptions.sessionId}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`)
        }
        createdCount += 1
        const id = `created-${createdCount}`
        const agent = agentOf(id, createOptions.meta?.cwd ?? '')
        live.set(id, agent)
        return { agent }
      },
      async resume(resumeOptions) {
        calls.resume.push(resumeOptions)
        if (options.resumeBehavior === 'fail') throw new Error('resume failed')
        const agent = agentOf(String(resumeOptions.resumeSessionId), options.resumeCwd ?? '')
        live.set(String(resumeOptions.resumeSessionId), agent)
        return { agent }
      }
    }
  }
  return { ctx, calls, live }
}

const work = await mkdtemp(join(tmpdir(), 'dsh-decision-session-'))
const library = join(work, 'library')
await ensureLibrary(library)
const otherLibrary = join(work, 'library-2')
await ensureLibrary(otherLibrary)

// 1. modelRouteOf：记录的选择优先，AgentOptions 兜底 ------------------------------
check(
  JSON.stringify(modelRouteOf({ model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) } }))
    === JSON.stringify({ provider: 'p', model: 'm', reasoningEffort: 'high' }),
  '1a 用会话记录的模型选择（含 reasoningEffort）'
)
check(
  JSON.stringify(modelRouteOf({ model: { current: () => { throw new Error('no model service') } }, options: { provider: 'p2', model: 'm2' } }))
    === JSON.stringify({ provider: 'p2', model: 'm2' }),
  '1b model.current 抛错时回退 AgentOptions'
)
check(
  JSON.stringify(modelRouteOf({ options: {} })) === '{}',
  '1c 两边都没有路由时返回空对象（交给会话管理器拒绝）'
)
check(modelRouteOf(undefined) !== undefined, '1d 没有 agent 时不抛')

// 2. 首次提问：create 必须带 agentOptions -----------------------------------------
const route = { provider: 'deepseek', model: 'v4' }
{
  const { ctx, calls } = makeCtx()
  const store = createStateStore(statePathOf(library))
  const manager = createSessionManager({ ctx, store, config: fakeConfig({ libraryPath: library }) })
  const acquired = await manager.acquire(work, library, work, route)
  check(acquired.ok === true, '2a 首次获取成功', acquired.message)
  check(calls.create.length === 1, '2b 首次调用一次 agents.create', String(calls.create.length))
  check(calls.create[0]?.agentOptions?.provider === 'deepseek', '2c create 带上 provider')
  check(calls.create[0]?.agentOptions?.model === 'v4', '2d create 带上 model')
  check(calls.create[0]?.meta?.cwd === library, '2e create 的 cwd 是决策库')
  check(calls.create[0]?.meta?.agentPreset === 'standard', '2f create 用 standard 预设')
  check(acquired.reused === 'created' && acquired.reason === 'first-use', '2g 首次标记为 created/first-use', JSON.stringify([acquired.reused, acquired.reason]))

  // 3. 复用活会话：不再 create
  const second = await manager.acquire(work, library, work, route)
  check(second.ok === true && second.reused === 'live', '3a 第二次复用活会话', JSON.stringify([second.reused, second.reason]))
  check(calls.create.length === 1, '3b 复用时不重复 create', String(calls.create.length))

  // 4. 没有路由：明确拒绝（错误文案要让人知道去选模型）
  const empty = await manager.acquire(join(work, 'no-route'), library, work, {})
  check(empty.ok === false, '4a 没有模型路由时拒绝开决策会话')
  check(
    typeof empty.message === 'string' && empty.message.includes('模型路由') && empty.message.includes('provider/model'),
    '4b 拒绝文案说清缺 provider/model',
    empty.message
  )
  check(calls.create.length === 1, '4c 拒绝时不带空路由去 create', String(calls.create.length))
  manager.dispose()
}

// 5. 过期重建 / resume 成功 / resume 失败重建 -------------------------------------
{
  const { ctx, calls, live } = makeCtx({ resumeBehavior: 'ok', resumeCwd: library })
  const store = createStateStore(statePathOf(library))
  const manager = createSessionManager({ ctx, store, config: fakeConfig({ libraryPath: library, sessionTtlHours: 12 }) })
  const key = join(work, 'resume-caller')

  // 登记一条「一分钟前用过」的会话，并把活会话清掉 → 走 resume 分支
  await store.update((state) => {
    state.sessions[key] = { sessionId: 'old-session', lastUsedAt: Date.now() - 60 * 1000, turns: 1 }
    return state
  })
  live.delete('old-session')
  const resumed = await manager.acquire(key, library, key, route)
  check(resumed.ok === true && resumed.reused === 'resumed', '5a 未过期时 resume 成功', JSON.stringify([resumed.reused, resumed.reason]))
  check(calls.resume.length === 1, '5b 调用了一次 agents.resume', String(calls.resume.length))
  check(calls.resume[0]?.agentOptions?.provider === 'deepseek', '5c resume 带上 provider（真机少这个是同一类故障）')
  check(calls.resume[0]?.agentOptions?.model === 'v4', '5d resume 带上 model')
  manager.dispose()
}
{
  const { ctx, calls } = makeCtx({ resumeBehavior: 'fail' })
  const store = createStateStore(statePathOf(library))
  const manager = createSessionManager({ ctx, store, config: fakeConfig({ libraryPath: library, sessionTtlHours: 1 }) })
  const key = join(work, 'resume-failed-caller')
  await store.update((state) => {
    state.sessions[key] = { sessionId: 'missing-session', lastUsedAt: Date.now() - 60 * 1000, turns: 1 }
    return state
  })
  const acquired = await manager.acquire(key, library, key, route)
  check(acquired.ok === true && acquired.reused === 'created', '5e resume 失败时新建会话', JSON.stringify([acquired.reused, acquired.reason]))
  check(acquired.reason === 'resume-failed', '5f 失败原因记录为 resume-failed', String(acquired.reason))
  check(calls.create[0]?.agentOptions?.model === 'v4', '5g 重建时也带上 model')
  manager.dispose()
}

// 5h. 过了 TTL：直接新建（不 resume）
{
  const { ctx } = makeCtx({ resumeBehavior: 'fail' })
  const store = createStateStore(statePathOf(library))
  const manager = createSessionManager({ ctx, store, config: fakeConfig({ libraryPath: library, sessionTtlHours: 1 }) })
  const key = join(work, 'expired-caller')
  await store.update((state) => {
    state.sessions[key] = { sessionId: 'expired-session', lastUsedAt: Date.now() - 2 * 60 * 60 * 1000, turns: 1 }
    return state
  })
  const acquired = await manager.acquire(key, library, key, route)
  check(
    acquired.reason?.startsWith('expired-after-') === true,
    '5h 过期后新建会话（不 resume）',
    String(acquired.reason)
  )
  manager.dispose()
}

// 6. 改库路径：旧会话 cwd 不匹配 → 新建 -------------------------------------------
{
  const { ctx, calls, live } = makeCtx()
  const store = createStateStore(statePathOf(library))
  const manager = createSessionManager({ ctx, store, config: fakeConfig({ libraryPath: library }) })
  const key = join(work, 'changed-caller')
  await store.update((state) => {
    state.sessions[key] = { sessionId: 'old-library-session', lastUsedAt: Date.now(), turns: 1 }
    return state
  })
  live.set('old-library-session', agentOf('old-library-session', otherLibrary))
  const acquired = await manager.acquire(key, library, key, route)
  check(acquired.ok === true && acquired.reused === 'created', '6a 库路径变了就新建会话', JSON.stringify([acquired.reused, acquired.reason]))
  check(acquired.reason === 'library-changed', '6b 原因记录为 library-changed', String(acquired.reason))
  check(calls.create.length === 1 && calls.create[0]?.agentOptions?.provider === 'deepseek', '6c 新建带着路由')
  manager.dispose()
}

// 7. dsh_decision_ask 把路由透传给会话管理器 ------------------------------------------
{
  const askLibrary = join(work, 'ask-library')
  await ensureLibrary(askLibrary)
  const forwarded = []
  const followups = []
  const sessions = {
    async acquire(key, libDir, callerCwd, received) {
      forwarded.push({ key, libDir, callerCwd, received })
      return {
        ok: true,
        agent: { session: { id: 'decision-session' }, followup: (message) => followups.push(message), cancel() {} }
      }
    }
  }
  const tools = createTools({
    config: fakeConfig({ libraryPath: askLibrary, defaultTimeoutSeconds: 0.05 }),
    pending: createPendingTable(),
    sessions,
    clock: () => new Date('2026-12-10T12:00:00Z')
  })
  const caller = {
    session: { id: 'caller', header: { cwd: work }, requestHeader: () => undefined },
    model: { current: () => ({ provider: 'deepseek', model: 'v4', reasoningEffort: 'high' }) }
  }
  // dsh_decision_ask 的等待计时器是 unref 的：探针里加一个 ref 计时器，别让进程先退出。
  const keepAlive = setTimeout(() => {}, 500)
  const result = await tools.ask.execute(
    { question: '自测：路由透传成功吗？', type: 'text', timeout: 0.05 },
    { agent: caller, callId: 'call-1', signal: new AbortController().signal }
  )
  check(forwarded.length === 1, '7a 调了一次会话管理器', String(forwarded.length))
  check(forwarded[0]?.received?.provider === 'deepseek', '7b 透传 provider')
  check(forwarded[0]?.received?.model === 'v4', '7c 透传 model')
  check(forwarded[0]?.received?.reasoningEffort === 'high', '7d 透传 reasoningEffort')
  check(followups.length === 1, '7e 决策会话收到提问消息', String(followups.length))
  clearTimeout(keepAlive)
  check(result.status === 'pending', '7f 到点返回 pending（不抛）', String(result.status))
}

// 8. 决策交付路径：工具输出必须是无损 JSON（真机 value is not lossless JSON 回归）----
{
  const askLibrary = join(work, 'ask-library-2')
  await ensureLibrary(askLibrary)
  const pending = createPendingTable()
  const sessions = {
    async acquire() {
      return { ok: true, agent: { session: { id: 'decision-session-2' }, followup() {}, cancel() {} } }
    }
  }
  const tools = createTools({
    config: fakeConfig({ libraryPath: askLibrary, defaultTimeoutSeconds: 5 }),
    pending,
    sessions,
    clock: () => new Date('2026-12-10T12:00:00Z')
  })
  const caller = {
    session: { id: 'caller', header: { cwd: work }, requestHeader: () => undefined },
    model: { current: () => ({ provider: 'deepseek', model: 'v4' }) }
  }
  const execution = tools.ask.execute(
    { question: '自测：交付路径的输出是无损 JSON 吗？', type: 'single', options: [{ label: '通过' }], timeout: 5 },
    { agent: caller, callId: 'call-2', signal: new AbortController().signal }
  )
  // 等登记挂上再交回一条结论（模拟决策员调用 dsh_decision_answer 后的 settle）。
  await new Promise((resolve) => setTimeout(resolve, 20))
  const settled = pending.settle('call-2', {
    status: 'decided',
    decisionId: 'decision-2',
    recordPath: join(askLibrary, 'decisions', 'decision-2.md'),
    selected: ['通过'],
    text: '',
    rationale: '自测交付路径',
    confidence: 0.5,
    rejected: []
  })
  check(settled === true, '8a 待答登记能按 callId 结算', String(settled))
  const result = await execution
  check(result.status === 'decided', '8b 交付路径返回 decided', String(result.status))
  check(result.selected?.[0] === '通过', '8c 选定项原样返回')
  check(
    !hasUndefined(result),
    '8d 输出里没有 undefined 属性（宿主会以 value is not lossless JSON 拒收）',
    JSON.stringify(result)
  )
}

// 递归检查：对象/数组里不能有 undefined 属性（JSON 无法表示，宿主会拒收）。
function hasUndefined(value) {
  if (Array.isArray(value)) return value.some((item) => hasUndefined(item))
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some((item) => item === undefined || hasUndefined(item))
  }
  return value === undefined
}

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
