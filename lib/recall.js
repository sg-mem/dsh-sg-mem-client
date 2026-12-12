/**
 * @module lib/recall
 *
 * 会话开始自动召回：在每个会话（顶层会话，不含 subagent）的**第一轮第一步**，
 * 调一次 `POST /api/v1/memory/recall`，把返回的可注入 Markdown 与人物画像
 * 作为两条 user 上下文消息插到本轮用户输入之后。
 *
 * 契约（服务端 `docs/client-api.md` §3.9 / §3.10）：
 * - `text` 是记忆片段，`soul` 是**独立的人物画像**，两者不能混在一条消息里；
 * - 作用域按 `project_id > pwd > server > 全局` 匹配，所以这里带上 `pwd`（会话 cwd）、
 *   `server`（本机 hostname）、`project_id`（工作区配置里显式指定时才带）；
 * - 召回不调 LLM，失败只 warn（60s 节流），不阻断本轮；
 * - 每个会话只注入一次（进程内按会话 id 去重，重启/resume 后重新注入一次）。
 *
 * 注入点选 `agent/pre-step` 而不是系统提示：
 * - 系统提示在每次装配时同步求值，拿不到异步召回结果；
 * - `agent/pre-step` 是 await 型 waterfall，插入的 user 消息会随本轮一起落进会话日志，
 *   刷新/续跑后模型仍能看到。
 *
 * 消息来源标记（`source.kind`）是本插件自己的命名空间，DSH 的 `MessageSourceMap` 是
 * merge-extensible 的，未知 kind 由消费方按 opaque 内容呈现：
 * - `sg-mem-recall` + `form: 'recall'`：记忆召回片段；
 * - `sg-mem-soul` + `form: 'instructions'`：人物画像（语气/价值观/默认行为偏好）。
 */
import { hostname } from 'node:os'

import { createUserMessage } from '@deepseek-ai/dsh-llm'

import { loadClientConfig, proxyOverridesOf } from './workspace-config.js'

/** 召回片段的来源 kind。 */
export const RECALL_SOURCE = 'sg-mem-recall'

/** 人物画像的来源 kind。 */
export const SOUL_SOURCE = 'sg-mem-soul'

/** 默认召回条数（服务端 1–30）。 */
export const RECALL_LIMIT = 8

/** 默认 text 预算字符数（服务端 200–10000）。 */
export const RECALL_MAX_CHARS = 3000

/** 召回失败告警节流（毫秒）。 */
const WARN_INTERVAL = 60000

/** 召回正文的前缀（告诉模型这段上下文从哪来、怎么要更多）。 */
const RECALL_PREFIX = '以下是从 sg-mem 记忆空间自动召回的相关记忆（本次会话开始时注入一次；'
  + '需要更多细节时再调用 memory_recall / memory_search，冲突时以我当前说的为准）：'

/** 人物画像的前缀（画像只放性格/语气/偏好，不混记忆条目）。 */
const SOUL_PREFIX = '## 人物画像（sg-mem）\n\n以下是长期稳定的人物画像（性格、语气、默认行为偏好），'
  + '请在不违背我当前明确要求的前提下遵循：\n\n'

/**
 * 取本机标识（`server` 作用域用）。
 * @returns hostname；取不到时返回 `''`。
 */
export function machineName() {
  try {
    const value = hostname()
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

/**
 * 组装召回请求体（纯函数，探针直接断言）。
 * @param options - `cwd`、`title`、`workspaceConfig`（`.ag-mem` 覆盖）、`pluginConfig`（配置快照）。
 * @returns `POST /api/v1/memory/recall` 的请求体。
 */
export function recallBodyOf(options = {}) {
  const workspace = options.workspaceConfig ?? {}
  const plugin = options.pluginConfig ?? {}
  const body = {
    limit: RECALL_LIMIT,
    maxChars: RECALL_MAX_CHARS,
    includeSoul: workspace.soulEnabled ?? plugin.soulEnabled ?? true,
    soulLayer: workspace.soulLayer ?? plugin.soulLayer ?? 'self'
  }
  const projectId = workspace.projectId ?? plugin.projectId ?? ''
  if (typeof projectId === 'string' && projectId.trim() !== '') body.project_id = projectId.trim()
  const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : ''
  if (cwd !== '') body.pwd = cwd
  const server = machineName()
  if (server !== '') body.server = server
  const title = typeof options.title === 'string' ? options.title.trim() : ''
  if (title !== '') body.context = title
  return body
}

/**
 * 把召回响应转成两条上下文消息（空内容不产生消息）。
 * @param result - `/api/v1/memory/recall` 的响应。
 * @returns user 消息数组（可能为空）。
 */
export function recallMessagesOf(result) {
  const messages = []
  const text = typeof result?.text === 'string' ? result.text.trim() : ''
  if (text !== '') {
    messages.push(createUserMessage({
      content: [{ type: 'text', text: `${RECALL_PREFIX}\n\n${text}` }],
      source: { kind: RECALL_SOURCE, form: 'recall' }
    }))
  }
  const soul = result?.soul
  const content = soul && soul.exists !== false && typeof soul.content === 'string' ? soul.content.trim() : ''
  if (content !== '') {
    messages.push(createUserMessage({
      content: [{ type: 'text', text: `${SOUL_PREFIX}${content}` }],
      source: { kind: SOUL_SOURCE, form: 'instructions' }
    }))
  }
  return messages
}

/**
 * 注册会话开始召回注入。
 * @param options - `ctx`、`config`（volatile 快照）、`proxy`、`logger`、`clock`。
 * @returns 卸载函数（清空已注入会话集合）。
 */
export function registerRecallInjection(options) {
  const { ctx, config, proxy, logger = console } = options
  const clock = options.clock ?? (() => Date.now())
  if (typeof ctx?.on !== 'function') return () => {}
  if (config?.recallEnabled?.get?.() === false) return () => {}
  if (typeof proxy?.request !== 'function') return () => {}
  const injected = new Set()
  let lastWarn = Number.NEGATIVE_INFINITY

  /**
   * 失败告警（首次必报，之后 60s 内只报一次，避免每轮刷屏）。
   * @param text - 告警正文。
   */
  const warn = (text) => {
    const now = clock()
    if (now - lastWarn <= WARN_INTERVAL) return
    lastWarn = now
    logger.warn?.(`[sg-mem] ${text}`)
  }

  /**
   * 为一个会话取召回消息。
   * @param session - DSH 会话。
   * @returns 上下文消息数组（可能为空）。
   */
  const messagesFor = async (session) => {
    const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : ''
    const workspace = loadClientConfig(cwd)
    if ((workspace.config.recallEnabled ?? config?.recallEnabled?.get?.() ?? true) === false) return []
    const body = recallBodyOf({
      cwd,
      title: session?.header?.title,
      workspaceConfig: workspace.config,
      pluginConfig: {
        projectId: config?.projectId?.get?.(),
        soulEnabled: true,
        soulLayer: 'self'
      }
    })
    const result = await proxy.request('/api/v1/memory/recall', body, proxyOverridesOf(workspace.config))
    return recallMessagesOf(result)
  }

  /**
   * `agent/pre-step` 处理器：第一轮第一步插到本轮用户输入之后。
   * @param payload - `{ agent, messages, turn, step, signal }`。
   * @param next - waterfall 下一步。
   * @returns 决策（原样或带上下文消息）。
   */
  const onPreStep = async (payload, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter' || payload?.step !== 1) return decision
      // 空轮次（没有进入任何消息）不注入，避免把上下文变成一个独立请求。
      if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision
      const session = payload?.agent?.session
      if (session === undefined || session === null) return decision
      // 子代理会话不注入：省一次请求，也避免污染委派上下文。
      if (session.header?.origin === 'subagent') return decision
      const id = String(session.id ?? '')
      if (id === '' || injected.has(id)) return decision
      injected.add(id)
      if (payload.signal?.aborted === true) return decision
      const messages = await messagesFor(session)
      if (messages.length === 0) return decision
      return { ...decision, messages: [...decision.messages, ...messages] }
    } catch (error) {
      warn(`会话开始召回失败（不影响本轮）：${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  }

  ctx.on('agent/pre-step', onPreStep)
  return () => {
    injected.clear()
  }
}
