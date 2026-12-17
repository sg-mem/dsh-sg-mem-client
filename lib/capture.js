/**
 * @module lib/capture
 *
 * 对话自动捕获：订阅 `session/event`，在 `turn/end` 把本轮真实 user/assistant 消息
 * 与元数据上报 `POST /api/v1/capture`（服务端脱敏 + 落
 * `captures/<server>/<YYYY>/<MM>/<DD>/<agent>/<session>.jsonl` + 可选蒸馏）。
 *
 * 纪律：
 * - **冷启动保护**：只捕获插件启动之后的事件，恢复会话时不倒灌历史。
 * - 只捕获 `source.kind === 'user'` 的 user 消息，跳过插件注入的上下文。
 * - 上报失败只 warn（60s 节流），不阻断会话；脱敏在服务端做。
 * - 每次上报现读工作区配置（地址 / 密钥 / 空间 / capture.enabled）。
 */
import { hostname } from 'node:os'

import { loadClientConfig, requestOptionsOf, resolveWorkspaceContext } from './workspace-config.js'

/** 需要缓冲的事件类型（流式 chunk 不入缓冲）。 */
const RELEVANT = new Set([
  'user/message', 'assistant/message', 'turn/start', 'turn/end', 'step/start', 'step/end'
])

/** 每个会话的缓冲上限。 */
const MAX_BUFFER = 200

/** 上报失败告警节流（毫秒）。 */
const WARN_INTERVAL = 60000

/** 插件的包名/版本；与 package.json 保持一致，用于捕获元数据。 */
const CLIENT_NAME = '@dongasai/dsh-sg-mem-client'
const CLIENT_VERSION = '0.7.0'

/** ms 时间戳 -> ISO 字符串（无效返回 undefined）。 */
const isoOf = (value) => (typeof value === 'number' && Number.isFinite(value)
  ? new Date(value).toISOString()
  : undefined)

/** 本机名，用于 server 元数据（失败返回空串）。 */
const hostnameOf = () => {
  try {
    return hostname().trim()
  } catch {
    return ''
  }
}

/**
 * 注册捕获订阅。
 * @param options - `ctx`、`config`、`proxy`、`clock`、`logger`。
 * @returns 冲刷函数（插件卸载时调用；当前实现清空缓冲）。
 */
export function registerCapture(options) {
  const { ctx, config, proxy, logger = console } = options
  const clock = options.clock ?? (() => Date.now())
  if (typeof ctx?.on !== 'function') return async () => {}
  const startFloor = clock()
  const buffers = new Map()
  let lastWarn = 0

  /**
   * 提取消息文本：content 可能是字符串或 block 数组，只取 text block。
   * @param content - 消息内容。
   * @returns 纯文本。
   */
  const blocksToText = (content) => {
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
   * 把一轮事件转成待上报消息（带 id/seq/time）。
   * @param events - 本轮事件。
   * @returns 消息数组。
   */
  const messagesOf = (events) => {
    const messages = []
    for (const event of events) {
      try {
        if (event.type === 'user/message') {
          const data = event.data ?? {}
          if (data.source?.kind !== 'user') continue
          const text = blocksToText(data.content).trim()
          if (text === '') continue
          const message = { role: 'user', content: text }
          if (typeof data.id === 'string' && data.id !== '') message.id = data.id
          if (event.time !== undefined) message.time = event.time
          if (event.seq !== undefined) message.seq = event.seq
          messages.push(message)
        } else if (event.type === 'assistant/message') {
          const data = event.data ?? {}
          const text = blocksToText(data.message?.content ?? data.content).trim()
          if (text === '') continue
          const message = { role: 'assistant', content: text }
          if (typeof data.message?.id === 'string' && data.message.id !== '') message.id = data.message.id
          if (event.time !== undefined) message.time = event.time
          if (event.seq !== undefined) message.seq = event.seq
          messages.push(message)
        }
      } catch {
        /* 单条消息解析失败：跳过，不拖垮整轮 */
      }
    }
    return messages
  }

  /**
   * 汇总轮次元数据：起止时间、耗时、步数、结束原因、中断、token 与模型。
   * @param events - 本轮事件。
   * @param startTime - turn/start 的时间。
   * @param endTime - turn/end 的时间。
   * @returns `{ turnMeta, occurredAt, model }`。
   */
  const turnMetaOf = (events, startTime, endTime) => {
    const turnMeta = {}
    const occurredAt = isoOf(startTime)
    if (occurredAt !== undefined) turnMeta.startedAt = isoOf(startTime)
    if (isoOf(endTime) !== undefined) turnMeta.endedAt = isoOf(endTime)
    if (typeof startTime === 'number' && typeof endTime === 'number'
      && Number.isFinite(startTime) && Number.isFinite(endTime) && endTime >= startTime) {
      turnMeta.durationMs = endTime - startTime
    }
    const stepIds = new Set()
    const usage = {}
    let reason
    let interrupted = false
    let model
    for (const event of events) {
      const data = event.data ?? {}
      try {
        if (event.type === 'step/start' && typeof data.step === 'number') stepIds.add(data.step)
        if (event.type === 'assistant/message' && typeof data.step === 'number') stepIds.add(data.step)
        if (event.type === 'assistant/message') {
          for (const [key, value] of Object.entries(data.usage ?? {})) {
            if (typeof value === 'number' && Number.isFinite(value)) {
              usage[key] = (usage[key] ?? 0) + value
            }
          }
          if (data.interrupted === true) interrupted = true
          const source = data.message?.source
          if (source && source.kind === 'model'
            && typeof source.provider === 'string' && typeof source.model === 'string') {
            model = { provider: source.provider, model: source.model }
          }
        }
        if (event.type === 'turn/end') {
          const raw = data.reason
          reason = typeof raw === 'string'
            ? raw
            : (raw && typeof raw === 'object' ? raw.kind ?? raw.reason : reason)
        }
      } catch {
        /* 元数据解析失败：跳过该事件 */
      }
    }
    if (stepIds.size > 0) turnMeta.steps = stepIds.size
    if (typeof reason === 'string' && reason !== '') turnMeta.reason = reason
    if (interrupted) turnMeta.interrupted = true
    if (Object.keys(usage).length > 0) turnMeta.usage = usage
    return { turnMeta, occurredAt, model }
  }

  /**
   * 取走某轮的事件（不含 turn/start），并带回 turn/start 的时间。
   * @param sessionId - 会话 id。
   * @param turn - 轮次。
   * @returns `{events, startTime}`。
   */
  const takeTurn = (sessionId, turn) => {
    const buffer = buffers.get(sessionId)
    if (buffer === undefined) return { events: [], startTime: undefined }
    let startIndex = -1
    for (let index = buffer.length - 1; index >= 0; index -= 1) {
      const event = buffer[index]
      if (event.type === 'turn/start' && event.data?.turn === turn) {
        startIndex = index
        break
      }
    }
    const events = startIndex === -1 ? buffer.slice() : buffer.slice(startIndex + 1)
    const startTime = startIndex === -1 ? undefined : buffer[startIndex].time
    if (startIndex === -1) {
      buffers.set(sessionId, [])
    } else {
      buffers.set(sessionId, buffer.slice(0, startIndex))
    }
    return { events, startTime }
  }

  /**
   * 会话 header -> agent 元数据（宿主是 DSH；拿不到团队显示名时用 preset/source 兜底）。
   * @param session - 会话。
   * @returns agent 对象。
   */
  const agentOf = (session) => {
    const header = session?.header ?? {}
    const preset = typeof header.agentPreset === 'string' ? header.agentPreset : ''
    const origin = typeof header.origin === 'string' ? header.origin : null
    return {
      id: String(session?.id ?? ''),
      name: preset !== '' ? preset : 'dsh',
      preset,
      kind: origin ?? 'primary',
      origin,
      parentSessionId: typeof header.parentSession === 'string' ? header.parentSession : null,
      delegationDepth: typeof header.delegationDepth === 'number' ? header.delegationDepth : 0,
      source: 'dsh'
    }
  }

  /**
   * 上报一轮。
   * @param session - 会话。
   * @param turn - 轮次。
   * @param messages - 消息。
   * @param meta - `{turnMeta, occurredAt, model}`。
   */
  const report = async (session, turn, messages, meta = {}) => {
    if (messages.length === 0) return
    try {
      const cwd = String(session?.header?.cwd ?? '')
      const loaded = loadClientConfig(cwd)
      const configOf = loaded.config
      // 开关在调用时判（D2）：关→开不用重启；总开关关 = 整目录退出记忆。
      if (configOf.enabled === false) return
      if ((configOf.captureEnabled ?? config?.captureEnabled?.get?.() ?? true) === false) return
      const requestOptions = requestOptionsOf(loaded)
      const header = session?.header ?? {}
      const body = {
        sessionId: String(session?.id ?? ''),
        turn,
        cwd,
        title: String(header.title ?? session?.title ?? ''),
        source: 'dsh',
        agent: agentOf(session),
        client: {
          name: CLIENT_NAME,
          version: CLIENT_VERSION,
          host: 'dsh',
          hostname: hostnameOf(),
          platform: process.platform
        },
        messages
      }
      if (typeof header.createdAt === 'number') body.sessionCreatedAt = header.createdAt
      if (meta.occurredAt !== undefined) body.occurredAt = meta.occurredAt
      if (meta.turnMeta !== undefined && Object.keys(meta.turnMeta).length > 0) {
        body.turnMeta = meta.turnMeta
      }
      if (meta.model !== undefined) body.model = meta.model
      // 作用域：每次捕获都必须有可解析的 project_id（显式 / hint 推导 / global）。
      const scope = resolveWorkspaceContext({
        cwd,
        root: loaded.root,
        config: configOf,
        pluginConfig: {
          projectId: config?.projectId?.get?.(),
          machineId: config?.machineId?.get?.()
        }
      })
      if (scope.projectId !== '') body.project_id = scope.projectId
      else if (Object.keys(scope.projectHint).length > 0) body.project_hint = scope.projectHint
      if (scope.pwd !== '') body.pwd = scope.pwd
      if (scope.server !== '') body.server = scope.server
      await proxy.request('/api/v1/capture', body, requestOptions)
    } catch (error) {
      const now = clock()
      if (now - lastWarn > WARN_INTERVAL) {
        lastWarn = now
        logger.warn?.(`[sg-mem] 对话捕获上报失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * 事件处理。
   * @param session - 会话。
   * @param event - 事件。
   */
  const onEvent = (session, event) => {
    try {
      if (event?.type === undefined || !RELEVANT.has(event.type)) return
      if (typeof event.time === 'number' && event.time < startFloor) return
      const sessionId = String(session?.id ?? session ?? '')
      if (sessionId === '') return
      let buffer = buffers.get(sessionId)
      if (buffer === undefined) {
        buffer = []
        buffers.set(sessionId, buffer)
      }
      buffer.push(event)
      if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER)
      if (event.type === 'turn/end') {
        const turn = event.data?.turn
        const { events, startTime } = takeTurn(sessionId, turn)
        const messages = messagesOf(events)
        const meta = turnMetaOf(events, startTime, event.time)
        void report(session, turn, messages, meta)
      }
    } catch (error) {
      logger.warn?.(`[sg-mem] 捕获处理失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  ctx.on('session/event', onEvent)
  return async () => {
    buffers.clear()
  }
}
