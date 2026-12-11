/**
 * @module lib/session
 *
 * 决策会话的获取：**按「调用方会话的工作目录」各一条**普通会话，空闲超过
 * `sessionTtlHours` 后新开一条，旧会话留在侧边栏可查（不删、不归档）。
 *
 * 为什么是普通会话而不是 subagent：subagent 会话在列表里看得见但**打不开**
 * （路由会拒绝 `origin === 'subagent'` 的会话），用户没法插话、没法续跑，
 * 与「决策会话要能被人打开」直接冲突。
 *
 * 三条路径（同一把钥匙串行执行，第二个提问排队，不会并发开两条）：
 *   1. `agents.get(id)` 还活着 → 直接用；
 *   2. 没活但没超时 → `agents.resume`；resume 失败（持久化被清理/损坏）→ 新建；
 *   3. 超时、或登记的会话 cwd 与当前决策库不一致（面板改过路径）→ 新建。
 */
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'

import { SessionId } from '@deepseek-ai/dsh-session'

import { messageOf } from './config.js'

/** 决策会话的显示标题前缀。 */
const TITLE_PREFIX = '决策'

/**
 * 创建会话管理器（插件单例）。
 * @param options - `ctx`（插件根上下文）、`store`（状态存储）、`config`（volatile 配置）、
 *   `hms`（把毫秒数换成人类可读时长的函数，日志/错误文本用）。
 * @returns `{ acquire, list }`。
 */
export function createSessionManager(options) {
  const { ctx, store, config, hms = defaultHms } = options
  /** callerKey → 该钥匙上的 Promise 尾巴（同一钥匙串行）。 */
  const tails = new Map()
  /** 本插件创建的 sandbox 写根 disposer，插件卸载时统一撤销。 */
  const writableRoots = []

  /**
   * 取（或开）一条属于该调用方目录的决策会话。
   * @param key - 调用方 cwd 的 canonical 路径。
   * @param libDir - 当前决策库 canonical 路径。
   * @param callerCwd - 调用方 cwd（只用于生成标题）。
   * @param route - 调用方当前的模型路由（`provider` / `model` / `reasoningEffort`）。
   *   新会话必须以 `agentOptions` 带上它：DSH 的 `agents.create` / `agents.resume` 不会
   *   自己挑模型，缺了它第一回合就报 `has no provider/model`（2026-12-10 真机实测）。
   * @returns `{ ok:true, agent, sessionId, reused, reason }` 或 `{ ok:false, message }`。
   */
  function acquire(key, libDir, callerCwd, route = {}) {
    const previous = tails.get(key) ?? Promise.resolve()
    const task = previous.then(() => runAcquire(key, libDir, callerCwd, route))
    tails.set(key, task.then(() => undefined, () => undefined))
    return task
  }

  /**
   * 串行段内的实际获取逻辑。
   * @param key - 调用方钥匙。
   * @param libDir - 决策库路径。
   * @param callerCwd - 调用方 cwd。
   * @param route - 调用方模型路由（新建/恢复决策会话时透传）。
   * @returns 获取结果。
   */
  async function runAcquire(key, libDir, callerCwd, route) {
    await declareWorkspace(libDir)

    const loaded = await store.read()
    const entry = loaded.state.sessions[key]
    const ttlMs = ttlOf(config)
    const now = Date.now()

    if (entry !== undefined) {
      const live = getLive(entry.sessionId)
      if (live !== undefined) {
        // 面板改过库路径：旧会话的 cwd 已经不是当前库，不能复用它的可见性判定。
        if (!sameCwd(live, libDir)) {
          return createFresh(key, libDir, callerCwd, 'library-changed', route)
        }
        await touch(key, loaded.state)
        return { ok: true, agent: live, sessionId: live.session.id, reused: 'live', reason: 'live' }
      }
      if (now - Number(entry.lastUsedAt ?? 0) < ttlMs) {
        const resumed = await tryResume(entry.sessionId, libDir, route)
        if (resumed !== undefined) {
          if (!sameCwd(resumed, libDir)) return createFresh(key, libDir, callerCwd, 'library-changed', route)
          await touch(key, loaded.state)
          return { ok: true, agent: resumed, sessionId: resumed.session.id, reused: 'resumed', reason: 'resumed' }
        }
        // resume 失败：按新会话走（旧 id 留在 state 里会被下一次覆盖）。
        return createFresh(key, libDir, callerCwd, 'resume-failed', route)
      }
      return createFresh(key, libDir, callerCwd, `expired-after-${hms(now - Number(entry.lastUsedAt ?? 0))}`, route)
    }
    return createFresh(key, libDir, callerCwd, 'first-use', route)
  }

  /**
   * 取活着的 agent。
   * @param sessionIdText - 登记的会话 id。
   * @returns Agent 或 undefined。
   */
  function getLive(sessionIdText) {
    try {
      return typeof ctx.agents?.get === 'function' ? ctx.agents.get(SessionId(sessionIdText)) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * resume 一条持久化会话；失败返回 undefined，不抛。
   * @param sessionIdText - 会话 id。
   * @param libDir - 决策库路径（setup 里要登记写权限）。
   * @param route - 调用方模型路由（恢复后的模型选择兜底）。
   * @returns Agent 或 undefined。
   */
  async function tryResume(sessionIdText, libDir, route) {
    try {
      const handle = await ctx.agents.resume({
        resumeSessionId: SessionId(sessionIdText),
        agentOptions: route,
        setup: (agentCtx, agent) => provision(agent, libDir)
      })
      return handle.agent
    } catch {
      return undefined
    }
  }

  /**
   * 新建一条决策会话并登记。
   * @param key - 调用方钥匙。
   * @param libDir - 决策库路径。
   * @param callerCwd - 调用方 cwd（标题用）。
   * @param reason - 为什么新开（日志与工具结果里带着）。
   * @param route - 调用方模型路由（必须带 provider/model）。
   * @returns 获取结果。
   */
  async function createFresh(key, libDir, callerCwd, reason, route) {
    if (typeof route?.provider !== 'string' || typeof route?.model !== 'string'
      || route.provider === '' || route.model === '') {
      return {
        ok: false,
        message: '调用方会话没有可用的模型路由（provider/model）：DSH 不会替新会话挑模型，'
          + '请先在当前会话里选好模型（或让它发出过一次请求）后再调 dsh_decision_ask。'
      }
    }
    try {
      const handle = await ctx.agents.create({
        sessionId: SessionId(randomUUID()),
        meta: { cwd: libDir, agentPreset: 'standard' },
        agentOptions: route,
        setup: (agentCtx, agent) => provision(agent, libDir)
      })
      const agent = handle.agent
      renameTitle(agent, callerCwd)
      await touch(key, (await store.read()).state, agent.session.id)
      return { ok: true, agent, sessionId: agent.session.id, reused: 'created', reason }
    } catch (error) {
      return {
        ok: false,
        message: `决策会话创建失败（${reason}）：${messageOf(error)}。请检查当前 agent 预设是否可用，或稍后重试。`
      }
    }
  }

  /**
   * 新会话的权限与写根：`workspace-write` + 决策库写根。
   * 决策库在宿主工作区外时这一步是必需的；在内部时也无害（重复登记同一目录是幂等的）。
   * @param agent - 刚创建/恢复的 agent。
   * @param libDir - 决策库路径。
   */
  function provision(agent, libDir) {
    try {
      const permissionPresets = ctx.get?.('permissionPresets')
      if (permissionPresets !== undefined && typeof permissionPresets.set === 'function') {
        permissionPresets.set(agent.session, 'workspace-write')
      }
    } catch {
      /* 权限预设服务不在：会话照旧，只是写权限由沙箱默认决定 */
    }
    try {
      const sandboxPolicy = ctx.get?.('sandboxPolicy')
      if (sandboxPolicy !== undefined && typeof sandboxPolicy.registerWritableRoot === 'function') {
        const dispose = sandboxPolicy.registerWritableRoot(agent.session, libDir)
        if (typeof dispose === 'function') writableRoots.push(dispose)
      }
    } catch {
      /* 决策库恰好在宿主工作区内时不需要额外写根；登记失败不阻断提问 */
    }
  }

  /**
   * 把会话标题改成「决策 · <来源目录名>」。
   * `sessionTitle.rename` 需要活会话，服务不在就保留默认标题（不猜）。
   * @param agent - 决策会话。
   * @param callerCwd - 调用方 cwd。
   */
  function renameTitle(agent, callerCwd) {
    try {
      const sessionTitle = ctx.get?.('sessionTitle')
      if (sessionTitle === undefined || typeof sessionTitle.rename !== 'function') return
      const source = basename(String(callerCwd ?? '').replace(/[\\/]+$/u, '')) || '未知来源'
      sessionTitle.rename(agent.session, `${TITLE_PREFIX} · ${source}`)
    } catch {
      /* 标题只是给人看的；重命名失败不影响决策 */
    }
  }

  /**
   * 登记一次使用：`lastUsedAt` 刷新、`turns` +1。
   * @param key - 调用方钥匙。
   * @param currentState - 当前状态（避免重复读）。
   * @param sessionId - 会话 id（新建时传入；复用时用登记里的 id）。
   * @returns 写入结果（失败只记日志，不阻断提问）。
   */
  async function touch(key, currentState, sessionId) {
    const now = Date.now()
    const existing = currentState.sessions[key]
    const id = sessionId ?? existing?.sessionId
    if (typeof id !== 'string') return
    const written = await store.update((state) => {
      const entry = state.sessions[key]
      state.sessions[key] = {
        sessionId: id,
        lastUsedAt: now,
        turns: (entry?.sessionId === id ? Number(entry.turns ?? 0) : 0) + 1
      }
      return state
    })
    if (written.ok !== true) {
      // 状态文件写不进去不影响本次决策，下一次 acquire 会重新建登记。
      console.warn?.(`[decision] ${written.message}`)
    }
  }

  /**
   * 保证决策库在侧边栏的工作区里（F2：带该 cwd 的会话自动成为成员）。
   * 失败不阻断提问（只是侧边栏少一个分组）。
   * @param libDir - 决策库路径。
   */
  async function declareWorkspace(libDir) {
    try {
      const registry = ctx.workspaceRegistry
      if (registry !== undefined && typeof registry.create === 'function') {
        await registry.create(libDir, '决策库')
      }
    } catch {
      /* 工作区服务不在或目录刚被删：下一次 acquire 会再试 */
    }
  }

  /**
   * 会话的 cwd 是否就是当前决策库。
   * @param agent - 会话。
   * @param libDir - 决策库路径。
   * @returns 是否一致。
   */
  function sameCwd(agent, libDir) {
    try {
      const cwd = agent?.session?.header?.cwd
      return typeof cwd === 'string' && cwd.replace(/[\\/]+$/u, '') === libDir.replace(/[\\/]+$/u, '')
    } catch {
      return false
    }
  }

  return {
    acquire,
    /** 插件卸载：撤销本插件登记的沙箱写根（会话本身刻意不 dispose，留在侧边栏）。 */
    dispose() {
      while (writableRoots.length > 0) {
        const dispose = writableRoots.pop()
        try {
          dispose()
        } catch {
          /* 已经随会话销毁：无需处理 */
        }
      }
    }
  }
}

/**
 * TTL 毫秒数；非正数按 12 小时兜底（面板填 0 不该让每条会话都立即过期）。
 * @param config - volatile 配置。
 * @returns 毫秒。
 */
export function ttlOf(config) {
  const raw = Number(config.sessionTtlHours.get())
  const hours = Number.isFinite(raw) && raw > 0 ? raw : 12
  return hours * 60 * 60 * 1000
}

/**
 * 把毫秒数写成「N 小时」这类人话。
 * @param ms - 毫秒。
 * @returns 文本。
 */
export function defaultHms(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000))
  if (minutes < 60) return `${minutes} 分钟`
  return `${Math.round(minutes / 60)} 小时`
}
