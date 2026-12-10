/**
 * @module @dongasai/dsh-decision
 *
 * **Host 半边：两个全局工具 + 决策会话的生命周期。**
 *
 * 形态（一句话）：宿主 Agent 调 `decision_ask` → 插件在决策库目录里开/复用一条
 * **普通会话** → 那条会话里唯一多出来的工具 `decision_answer` 把结论交回插件 →
 * 插件把结论作为 `decision_ask` 的工具结果还给宿主 Agent，并按回答把决策记录落盘。
 *
 * 为什么是普通会话：subagent 会话在列表里看得见但打不开（路由拒绝 subagent 归属的会话），
 * 而这里要求用户能打开、能插话、能打断。详见 `docs/design.md`。
 *
 * 两条可见性规则都写在 `when` 里（声明期判定，不依赖 setup 那一刻的 agent）：
 * - `decision_ask`：调用方 cwd 落在决策库时**不可见**（递归护栏）；
 * - `decision_answer`：只有调用方 cwd 落在决策库时可见。
 * `when` 里**不缓存**路径：面板改完 `libraryPath` 要立刻生效。
 *
 * 软依赖（`settings` / `sessionTitle` / `permissionPresets` / `sandboxPolicy`）一律
 * `ctx.get()` / `ctx.inject` 探测 + 降级，**不写进 `inject`** —— 写进去会让没有这些服务的
 * 组合（如 headless）整插件加载失败。
 */
import z from '@deepseek-ai/schemastery'

import { resolveLibraryPath, sameDirectory } from './lib/config.js'
import { ensureLibrary, statePathOf } from './lib/library.js'
import { createPendingTable } from './lib/pending.js'
import { createSessionManager } from './lib/session.js'
import { createStateStore } from './lib/state.js'
import { createTools, syncLibraryPath } from './lib/tools.js'

export const name = 'decision'

/** 配置：全部 `volatile()`，面板改完即时生效（loader 把新值提交进运行中的引用）。 */
export const Config = z.object({
  libraryPath: z.string().default('$DSH_HOME/decision-library').volatile(),
  sessionTtlHours: z.number().default(12).volatile(),
  defaultTimeoutSeconds: z.number().default(600).volatile(),
  maxPending: z.number().default(8).volatile(),
  maxQuestionBytes: z.number().default(32768).volatile()
})

export const inject = ['tools', 'agents', 'workspaceRegistry']

/**
 * 工具可见性谓词（导出供探针直接测：不启动 Cordis 也能验证「哪些 cwd 看得到哪个工具」）。
 * 判定本体是「调用方会话的 cwd 是否就是当前决策库」；`when` 里不缓存路径，
 * 每次现读 `config.libraryPath.get()` —— 面板改完路径，可见性立刻跟着变。
 * **不抛**：谓词抛错会让整步准备失败，这里一律降级成 false。
 * @param config - volatile 配置快照。
 * @returns `{ ask, answer }` 两个谓词，参数都是 `{ agent }`。
 */
export function makeVisibilityPredicates(config) {
  const inLibrary = (agent) => {
    try {
      const libDir = syncLibraryPath(config)
      if (libDir === null) return false
      const cwd = agent?.session?.header?.cwd
      return typeof cwd === 'string' && sameDirectory(cwd, libDir)
    } catch {
      return false
    }
  }
  return {
    /** 提问：所有会话可见，决策库里的会话除外（递归护栏）。 */
    ask: (activation) => !inLibrary(activation?.agent),
    /** 回答：只有决策库里的会话可见。 */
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
  const pending = createPendingTable()
  /** 决策库路径 → 会话管理器（路径可能被面板改，按路径各一份状态）。 */
  const managers = new Map()

  /**
   * 取某个决策库路径上的会话管理器。
   * @param dir - 决策库 canonical 路径。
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
    sessions: {
      acquire: (key, libDir, callerCwd, route) => managerFor(libDir).acquire(key, libDir, callerCwd, route)
    }
  })

  /**
   * 可见性谓词：`when` 是**声明期**判定，一条全局注册就能覆盖「目录匹配」的所有会话
   * （包括用户自己手动打开的决策库会话），不需要 setup 里按 agent 注册。
   * @type {{ ask: (activation: { agent?: unknown }) => boolean, answer: (activation: { agent?: unknown }) => boolean }}
   */
  const visible = makeVisibilityPredicates(config)

  // 提问：所有会话可见，但决策会话自己看不见（递归护栏）。
  ctx.effect(
    () => ctx.tools.register(tools.ask, { when: (activation) => visible.ask(activation) }),
    'decision: tool decision_ask'
  )
  // 回答：只有决策库里的会话（含用户手动开的决策库会话）能看见。
  ctx.effect(
    () => ctx.tools.register(tools.answer, { when: (activation) => visible.answer(activation) }),
    'decision: tool decision_answer'
  )

  // 启动时把骨架补一次：目录被删/首次安装都能自愈；失败只记日志，等下一次提问再试。
  void resolveLibraryPath(config.libraryPath.get()).then(async (lib) => {
    if (lib.ok !== true) {
      console.warn(`[decision] ${lib.message}`)
      return
    }
    try {
      await ensureLibrary(lib.path)
    } catch (error) {
      console.warn(`[decision] 决策库骨架创建失败：${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // 浏览器半边自绘「设置 → 决策库」页：声明期关掉本插件的自动表单。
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
