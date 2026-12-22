/**
 * @module lib/recall-projection
 *
 * 会话「召回信息」投影：把本插件在会话第一轮注入的三类上下文 user 消息
 * （`source.kind` 为 `sg-mem-recall` / `sg-mem-soul` / `sg-mem-skill`）
 * 从已提交的会话日志里折成一份只读快照，供浏览器侧「召回信息」会话视图
 * （`conversation.view`）展示。
 *
 * 只从会话事件推导：不写会话日志、不额外请求 sg-mem 服务端、不改消息本身。
 * 内容跟随日志（含 fork 继承的历史与后续重新注入），因此刷新/换机器后看到的一致。
 *
 * 不引入 zod：投影注册表对 `stateSchema` / `viewSchema` 只调用 `parse`，
 * 这里提供恒等 `{ parse }`（状态完全由本模块的 `init` / `apply` 产出，不解析用户输入）。
 * `wire.summary: false`：召回正文可能很长，不进会话列表的 summary 块，只随会话打开下发。
 */
import { RECALL_SOURCE, SKILL_SOURCE, SOUL_SOURCE } from './recall.js'

/** 投影 key（客户端 `useProjection('sgMemRecall')` 必须逐字一致）。 */
export const RECALL_INFO_PROJECTION_KEY = 'sgMemRecall'

/** 三类召回上下文，顺序固定为记忆 / 人物画像 / 技能摘要。 */
export const RECALL_INFO_KINDS = [RECALL_SOURCE, SOUL_SOURCE, SKILL_SOURCE]

/**
 * 取消息内容里的纯文本（字符串或 block 数组）。
 * @param content - 消息内容。
 * @returns 纯文本。
 */
export function recallTextOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
  }
  return texts.join('\n')
}

/**
 * 从一条会话事件里取出召回信息条目（不是本插件的召回消息返回 null）。
 * @param event - 已提交的会话事件。
 * @returns `{ kind, seq, time, text }` 或 null。
 */
export function recallInfoItemOfEvent(event) {
  if (event === null || typeof event !== 'object') return null
  if (event.type !== 'user/message') return null
  const data = event.data
  if (data === null || typeof data !== 'object') return null
  const kind = data.source?.kind
  if (!RECALL_INFO_KINDS.includes(kind)) return null
  const text = recallTextOfContent(data.content)
  if (text.trim() === '') return null
  return {
    kind,
    seq: typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : 0,
    time: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : 0,
    text
  }
}

/** 恒等 schema：满足投影注册表的 `parse` 调用，不引入 zod 依赖。 */
const identitySchema = { parse: (value) => value }

/**
 * 构造召回信息投影定义（纯对象，测试可直接喂事件断言）。
 * @returns 投影定义。
 */
export function createRecallInfoProjection() {
  return {
    key: RECALL_INFO_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: identitySchema,
    wire: {
      viewSchema: identitySchema,
      view: (state) => state,
      summary: false
    },
    init: (header) => ({
      sessionId: typeof header?.id === 'string' ? header.id : '',
      items: []
    }),
    apply: (state, event) => {
      const item = recallInfoItemOfEvent(event)
      if (item === null) return state
      return { ...state, items: [...state.items, item] }
    }
  }
}

/**
 * 在宿主插件里注册投影（`sessionProjections` 是软依赖：没有它就不注册，
 * 浏览器侧视图显示「宿主尚未提供」；注册失败只告警，不影响会话与其它功能）。
 * @param options - `ctx`（插件根上下文）、`logger`。
 * @returns 无。
 */
export function registerRecallInfoProjection(options) {
  const { ctx, logger = console } = options ?? {}
  if (typeof ctx?.inject !== 'function') return
  try {
    ctx.inject(['sessionProjections'], async (child) => {
      if (typeof child?.sessionProjections?.register !== 'function') return undefined
      try {
        const handle = await child.sessionProjections.register(createRecallInfoProjection())
        return () => {
          void handle?.dispose?.()
        }
      } catch (error) {
        logger.warn?.(`[sg-mem] 召回信息投影注册失败（不影响会话）：${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    })
  } catch (error) {
    logger.warn?.(`[sg-mem] 召回信息投影不可用（不影响会话）：${error instanceof Error ? error.message : String(error)}`)
  }
}
