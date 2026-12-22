/**
 * @module @dongasai/dsh-sg-mem-client
 *
 * **Host 半边：12 个记忆工具 + 3 个技能工具 + 通用 ask 工具 + 会话开始召回 + 对话自动捕获。**
 *
 * 形态（一句话）：客户端是 `sg-mem` 服务（0.6.0，API key + 空间）的薄代理。
 *
 * - `memory_*`：`/api/v1/memory/*` 一一映射（含人物画像 `memory_soul` / `memory_soul_write`），
 *   不解析、不存储；
 * - `skill_*`：`/api/v1/skills/search|read|list`，只读已发布技能（团队 + 本人个人技能）；
 * - `ask`：`POST /api/v1/decision/solve`，由服务器 agent 检索记忆 + LLM 出结论（只回结论，
 *   不落决策档案）；不再有本地决策会话 / 待答表 / 兜底写盘；
 * - 会话开始召回：每个顶层会话第一轮分别独立地调 `POST /api/v1/memory/recall`（记忆）、
 *   `POST /api/v1/memory/soul`（人物画像）与 `/api/v1/skills/*`（技能摘要），
 *   把三块内容作为独立上下文消息注入（`agent/pre-step`）；三块各有独立开关、失败互不影响；
 * - 会话「召回信息」视图：宿主投影 `sgMemRecall` 从会话日志折出三类注入消息，
 *   浏览器在会话视图 tab 里只读展示（`conversation.view`）；
 * - 对话自动捕获：`turn/end` 上报 `POST /api/v1/capture`。
 *
 * 鉴权：`Authorization: Bearer <API key>` + `X-SG-MEM-Space: <空间 ID>`（多空间密钥必填）。
 * 配置字段全部 `volatile()`，面板改完即时生效；工作区 `.ag-mem/config.json`（可提交）与
 * `.ag-mem/config.local.json`（私有，连接/凭据）可覆盖。
 *
 * 软依赖（`settings`）一律 `ctx.get()` / `ctx.inject` 探测 + 降级，**不写进 `inject`**。
 */
import z from '@deepseek-ai/schemastery'

import { ASK_TOOL, createAskTool } from './lib/ask.js'
import { registerCapture } from './lib/capture.js'
import { createMemoryTools } from './lib/memory-tools.js'
import { createProxy, DEFAULT_SERVER_URL } from './lib/proxy.js'
import { createSkillTools } from './lib/skill-tools.js'
import { registerRecallInjection } from './lib/recall.js'
import {
  RECALL_INFO_ROUTE,
  createRecallDiagnosticsStore,
  createRecallInfoHandler
} from './lib/recall-diagnostics.js'
import { registerRecallInfoProjection } from './lib/recall-projection.js'
import { createWorkspaceHandler, WORKSPACE_ROUTE } from './lib/workspace-api.js'

/** Cordis 行 id（必须保持 `decision`：浏览器侧 `configForms.get('decision')` 逐字依赖）。 */
export const name = 'decision'

/** 配置：全部 `volatile()`，面板改完即时生效。 */
export const Config = z.object({
  /** sg-mem 服务地址（全局；工作区 `.ag-mem/config.json` 可覆盖）。 */
  serverURL: z.string().default(DEFAULT_SERVER_URL).volatile(),
  /** API 密钥（`sgm_...`；后台「我的密钥」创建，创建时已授权空间）。 */
  apiKey: z.string().default('').volatile(),
  /** 空间 ID（`sp_...`）：多空间密钥必填，单空间密钥可留空。 */
  spaceId: z.string().default('').volatile(),
  /** 是否自动捕获对话（turn/end 上报 /api/v1/capture；工作区可覆盖）。 */
  captureEnabled: z.boolean().default(true).volatile(),
  /** 是否在会话开始时自动召回并注入记忆（工作区 recall.enabled 可覆盖）。 */
  recallEnabled: z.boolean().default(true).volatile(),
  /** 是否在会话开始时单独注入人物画像（工作区 soul.enabled 可覆盖）。 */
  soulEnabled: z.boolean().default(true).volatile(),
  /** 默认项目标识（作用域，write/recall/search/capture 共用；工作区 project.id 优先）。 */
  projectId: z.string().default('').volatile(),
  /** 本机标识（作用域 server；工作区 machine.id 优先；留空 = os.hostname()）。 */
  machineId: z.string().default('').volatile(),
  /** 召回组织策略：workspace 只本工作区 / mixed 本工作区+少量本机与用户级（默认）/ full 三层取满。 */
  recallScopeMode: z.string().default('mixed').volatile(),
  /** 是否在会话开始时单独注入已发布技能摘要（工作区 skills.enabled 可覆盖）。 */
  skillsEnabled: z.boolean().default(true).volatile()
})

export const inject = ['tools']

/**
 * 装配。
 * @param ctx - 插件根上下文。
 * @param config - volatile 配置快照。
 */
export function apply(ctx, config) {
  const proxy = createProxy({ config })
  // 会话「召回信息」诊断：最近一次注入尝试的开关/API 请求与返回（只存宿主内存，不落盘）。
  const recallDiagnostics = createRecallDiagnosticsStore()

  // 12 个记忆工具 + 3 个技能工具 + 1 个通用 ask：全部会话可见（服务端按密钥 grants 判可见范围）。
  for (const tool of [
    ...createMemoryTools({ proxy, config }),
    ...createSkillTools({ proxy }),
    createAskTool({ proxy })
  ]) {
    ctx.effect(() => ctx.tools.register(tool), `decision: tool ${tool.name}`)
  }

  // 会话开始召回：第一轮第一步分别注入记忆 / 人物画像 / 技能摘要（各自失败只 warn，不阻断）。
  ctx.effect(() => registerRecallInjection({
    ctx,
    config,
    proxy,
    logger: console,
    onDiagnostics: (diagnostic) => {
      recallDiagnostics.set(diagnostic)
    }
  }), 'decision: recall injection')

  // 会话「召回信息」视图的数据来源：把注入的三类上下文消息从会话日志折成只读投影。
  registerRecallInfoProjection({ ctx, logger: console })

  // 对话自动捕获：turn/end 上报 /api/v1/capture（服务端脱敏 + 落 JSONL）。
  ctx.effect(() => {
    const flush = registerCapture({ ctx, config, proxy, logger: console })
    return () => {
      void flush()
    }
  }, 'decision: conversation capture')

  // 工作区配置接口（浏览器 → 宿主）：设置页读「生效来源/作用域解析结果」与「初始化本项目」。
  // 只注册一条精确路由，浏览器侧同源 fetch；`.ag-mem/*` 是**客户端自己的配置**，
  // 与"记忆数据只有服务端写"不冲突（那是 spaces/ 与 captures/）。
  ctx.inject(['connection'], (child) => {
    if (typeof child?.connection?.fetch?.register !== 'function') return
    const handler = createWorkspaceHandler({ proxy, ctx: child })
    child.effect(() => child.connection.fetch.register({
      path: WORKSPACE_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler
    }), 'decision: workspace config route')
    // 会话「召回信息」视图读取宿主内存里的开关/API 请求与返回明细（只读）。
    const recallInfoHandler = createRecallInfoHandler({ store: recallDiagnostics })
    child.effect(() => child.connection.fetch.register({
      path: RECALL_INFO_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: recallInfoHandler
    }), 'decision: recall info route')
  })

  // 浏览器半边自绘「设置 → 简单记忆」页：声明期关掉本插件的自动表单。
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'decision: custom settings page')
  })
}

/** 工具名清单（探针与文档断言用；注册逻辑见 {@link apply}）。 */
export const TOOL_NAMES = [
  'memory_write', 'memory_read', 'memory_edit', 'memory_search', 'memory_list',
  'memory_forget', 'memory_overview', 'memory_share', 'memory_recall', 'memory_reflect',
  'memory_soul', 'memory_soul_write', 'skill_search', 'skill_read', 'skill_list', ASK_TOOL
]
