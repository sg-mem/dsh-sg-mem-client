/**
 * @module @dongasai/dsh-sg-mem-client
 *
 * **Host 半边：12 个记忆工具 + 通用 ask 工具 + 会话开始召回 + 对话自动捕获。**
 *
 * 形态（一句话）：客户端是 `sg-mem` 服务（0.6.0，API key + 空间）的薄代理。
 *
 * - `memory_*`：`/api/v1/memory/*` 一一映射（含人物画像 `memory_soul` / `memory_soul_write`），
 *   不解析、不存储；
 * - `ask`：`POST /api/v1/decision/solve`，由服务器 agent 检索记忆 + LLM 出结论（只回结论，
 *   不落决策档案）；不再有本地决策会话 / 待答表 / 兜底写盘；
 * - 会话开始召回：每个顶层会话第一轮调一次 `POST /api/v1/memory/recall`，把记忆片段与
 *   人物画像作为两条上下文消息注入（`agent/pre-step`）；
 * - 对话自动捕获：`turn/end` 上报 `POST /api/v1/capture`。
 *
 * 鉴权：`Authorization: Bearer <API key>` + `X-SG-MEM-Space: <空间 ID>`（多空间密钥必填）。
 * 配置字段全部 `volatile()`，面板改完即时生效；工作区 `.ag-mem/config.json` 可覆盖。
 *
 * 软依赖（`settings`）一律 `ctx.get()` / `ctx.inject` 探测 + 降级，**不写进 `inject`**。
 */
import z from '@deepseek-ai/schemastery'

import { ASK_TOOL, createAskTool } from './lib/ask.js'
import { registerCapture } from './lib/capture.js'
import { createMemoryTools } from './lib/memory-tools.js'
import { createProxy, DEFAULT_SERVER_URL } from './lib/proxy.js'
import { registerRecallInjection } from './lib/recall.js'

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
  /** 是否在会话开始时自动召回并注入记忆与人物画像（工作区 recall.enabled 可覆盖）。 */
  recallEnabled: z.boolean().default(true).volatile(),
  /** 默认项目标识（写作用域/召回用；工作区 recall.project_id 优先；留空 = 不按项目匹配）。 */
  projectId: z.string().default('').volatile()
})

export const inject = ['tools']

/**
 * 装配。
 * @param ctx - 插件根上下文。
 * @param config - volatile 配置快照。
 */
export function apply(ctx, config) {
  const proxy = createProxy({ config })

  // 12 个记忆工具 + 1 个通用 ask：全部会话可见（服务端按密钥 grants 判可见范围）。
  for (const tool of [...createMemoryTools({ proxy, config }), createAskTool({ proxy })]) {
    ctx.effect(() => ctx.tools.register(tool), `decision: tool ${tool.name}`)
  }

  // 会话开始召回：第一轮第一步注入记忆片段 + 人物画像（失败只 warn，不阻断）。
  ctx.effect(() => registerRecallInjection({ ctx, config, proxy, logger: console }), 'decision: recall injection')

  // 对话自动捕获：turn/end 上报 /api/v1/capture（服务端脱敏 + 落 JSONL）。
  ctx.effect(() => {
    const flush = registerCapture({ ctx, config, proxy, logger: console })
    return () => {
      void flush()
    }
  }, 'decision: conversation capture')

  // 浏览器半边自绘「设置 → 简单记忆」页：声明期关掉本插件的自动表单。
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'decision: custom settings page')
  })
}

/** 工具名清单（探针与文档断言用；注册逻辑见 {@link apply}）。 */
export const TOOL_NAMES = [
  'memory_write', 'memory_read', 'memory_edit', 'memory_search', 'memory_list',
  'memory_forget', 'memory_overview', 'memory_share', 'memory_recall', 'memory_reflect',
  'memory_soul', 'memory_soul_write', ASK_TOOL
]
