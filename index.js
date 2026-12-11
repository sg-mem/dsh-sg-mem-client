/**
 * @module @dongasai/dsh-sg-mem-client
 *
 * **Host 半边：7 个记忆工具 + 2 个决策工具 + 对话自动捕获。**
 *
 * 形态（一句话）：记忆的读写全部代理给独立服务 `sg-mem`（`lib/proxy.js`）；
 * 决策 = 宿主 Agent 调 `dsh_decision_ask` → 插件在记忆库目录里开/复用一条普通会话 →
 * 那条会话用 `dsh_decision_answer` 把结论交回 → 插件落回工具结果。
 *
 * 为什么决策会话是普通会话：subagent 会话在列表里看得见但打不开（路由拒绝 subagent
 * 归属的会话），而这里要求用户能打开、能插话、能打断。
 *
 * 可见性（`when`，声明期判定）：
 * - `memory_*`：全部可见（决策会话也要检索记忆）；
 * - `dsh_decision_ask`：调用方 cwd 落在记忆库时不可见（递归护栏）；
 * - `dsh_decision_answer`：只有记忆库里的会话可见。
 *
 * 软依赖（`settings` / `sessionTitle` / `permissionPresets` / `sandboxPolicy`）一律
 * `ctx.get()` / `ctx.inject` 探测 + 降级，**不写进 `inject`**。
 */
import z from '@deepseek-ai/schemastery'

import { sameDirectory } from './lib/config.js'
import { registerCapture } from './lib/capture.js'
import { statePathOf } from './lib/library.js'
import { readCachedLibraryDir, resolveLibraryDir, syncLibraryDir } from './lib/library-dir.js'
import { createMemoryTools } from './lib/memory-tools.js'
import { createPendingTable } from './lib/pending.js'
import { createProxy } from './lib/proxy.js'
import { createSessionManager } from './lib/session.js'
import { createStateStore } from './lib/state.js'
import { createTools } from './lib/tools.js'

/** Cordis 行 id（必须保持 `decision`：浏览器侧 `configForms.get('decision')` 逐字依赖）。 */
export const name = 'decision'

/** 配置：全部 `volatile()`，面板改完即时生效。 */
export const Config = z.object({
  /** sg-mem 服务地址（全局；工作区 `.ag-mem/config.json` 可覆盖）。 */
  serverURL: z.string().default('http://127.0.0.1:31799').volatile(),
  /** 用户 ID（全局；与 userToken 成对，后端校验是否匹配）。 */
  userId: z.string().default('').volatile(),
  /** 用户令牌（全局；多用户模式必填）。 */
  userToken: z.string().default('').volatile(),
  /** 是否自动捕获对话（turn/end 上报 /api/capture；工作区可覆盖）。 */
  captureEnabled: z.boolean().default(true).volatile(),
  sessionTtlHours: z.number().default(12).volatile(),
  defaultTimeoutSeconds: z.number().default(600).volatile(),
  maxPending: z.number().default(8).volatile(),
  maxQuestionBytes: z.number().default(32768).volatile()
})

export const inject = ['tools', 'agents', 'workspaceRegistry']

/**
 * 工具可见性谓词（导出供探针直接测）。
 * **不抛**：谓词抛错会让整步准备失败，一律降级成 false。
 * @param config - volatile 配置快照。
 * @returns `{ ask, answer, inLibrary }`。
 */
export function makeVisibilityPredicates(config) {
  const inLibrary = (agent) => {
    try {
      const libDir = syncLibraryDir()
      if (libDir === null) return false
      const cwd = agent?.session?.header?.cwd
      return typeof cwd === 'string' && sameDirectory(cwd, libDir)
    } catch {
      return false
    }
  }
  return {
    /** 提问：所有会话可见，记忆库里的会话除外（递归护栏）。 */
    ask: (activation) => !inLibrary(activation?.agent),
    /** 回答：只有记忆库里的会话可见。 */
    answer: (activation) => inLibrary(activation?.agent),
    /** 判定本体（探针断言用）。 */
    inLibrary
  }
}

/**
 * 装配。
 * @param ctx - 插件根上下文。
 * @param config - volatile 配置快照。
 */
export function apply(ctx, config) {
  const proxy = createProxy({ config })
  const pending = createPendingTable()
  /** 记忆库路径 → 会话管理器（路径可能被面板改，按路径各一份状态）。 */
  const managers = new Map()

  /**
   * 取某个记忆库路径上的会话管理器。
   * @param dir - 记忆库 canonical 路径。
   * @returns 管理器。
   */
  function managerFor(dir) {
    let manager = managers.get(dir)
    if (manager === undefined) {
      manager = createSessionManager({
        ctx,
        store: createStateStore(statePathOf(dir)),
        config
      })
      managers.set(dir, manager)
    }
    return manager
  }

  const tools = createTools({
    config,
    pending,
    proxy,
    sessions: {
      acquire: (key, libDir, callerCwd, route) => managerFor(libDir).acquire(key, libDir, callerCwd, route)
    }
  })

  const visible = makeVisibilityPredicates(config)

  // 7 个记忆工具：全部会话可见（决策会话也要检索记忆）。
  for (const tool of createMemoryTools({ config, proxy })) {
    ctx.effect(() => ctx.tools.register(tool), `decision: tool ${tool.name}`)
  }
  // 提问：所有会话可见，但记忆库会话自己看不见（递归护栏）。
  ctx.effect(
    () => ctx.tools.register(tools.ask, { when: (activation) => visible.ask(activation) }),
    'decision: tool dsh_decision_ask'
  )
  // 回答：只有记忆库里的会话（含用户手动开的记忆库会话）能看见。
  ctx.effect(
    () => ctx.tools.register(tools.answer, { when: (activation) => visible.answer(activation) }),
    'decision: tool dsh_decision_answer'
  )

  // 对话自动捕获：turn/end 上报 /api/capture（服务端脱敏 + 落 JSONL）。
  ctx.effect(() => {
    const flush = registerCapture({ ctx, config, proxy, logger: console })
    return () => {
      void flush()
    }
  }, 'decision: conversation capture')

  // 记忆库目录由服务端决定：先用上次的磁盘缓存让谓词立即可用，再异步刷新一次。
  readCachedLibraryDir()
  void resolveLibraryDir({ proxy }).then((lib) => {
    if (lib.ok !== true) console.warn(`[decision] 记忆库目录未解析：${lib.message}`)
  })

  // 浏览器半边自绘「设置 → 简单记忆」页：声明期关掉本插件的自动表单。
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'decision: custom settings page')
  })

  // 插件卸载：撤销沙箱写根；决策会话刻意不 dispose（留在侧边栏，下次 acquire 会 resume）。
  ctx.effect(() => () => {
    for (const manager of managers.values()) {
      try {
        manager.dispose()
      } catch {
        /* 已随会话销毁：无需处理 */
      }
    }
    managers.clear()
  }, 'decision: session managers')
}
