/**
 * @module lib/capture
 *
 * 对话自动捕获：订阅 `session/event`，在 `turn/end` 把本轮真实 user/assistant 消息
 * 上报 `POST /api/capture`（服务端脱敏 + 落 JSONL + 可选蒸馏）。
 *
 * 纪律：
 * - **冷启动保护**：只捕获插件启动之后的事件，恢复会话时不倒灌历史。
 * - **跳过记忆库会话**：决策会话的产出由 `dsh_decision_answer` 记录，不再当对话捕获。
 * - 上报失败只 warn（带节流），不阻断会话；脱敏在服务端做（`server/redact.py`）。
 * - 只捕获 `source.kind === 'user'` 的 user 消息，跳过插件注入的上下文。
 */
import { sameDirectory } from './config.js'
import { syncLibraryDir } from './library-dir.js'
import { loadClientConfig } from './workspace-config.js'

/** 需要缓冲的事件类型（流式 chunk 不入缓冲）。 */
const RELEVANT = new Set(['user/message', 'assistant/message', 'turn/start', 'turn/end'])

/** 每个会话的缓冲上限。 */
const MAX_BUFFER = 200

/** 上报失败告警节流（毫秒）。 */
const WARN_INTERVAL = 60000

/**
 * 注册捕获订阅。
 * @param options - `ctx`、`config`、`proxy`、`clock`、`logger`。
 * @returns 冲刷函数（插件卸载时调用；当前实现无事可做）。
 */
export function registerCapture(options) {
  const { ctx, config, proxy, logger = console } = options
  const clock = options.clock ?? (() => Date.now())
  if (config?.captureEnabled?.get?.() === false) return async () => {}
  if (typeof ctx?.on !== 'function') return async () => {}
  const startFloor = clock()
  const buffers = new Map()
  let lastWarn = 0

  /**
   * 该会话是否在记忆库目录（决策会话不参与捕获）。
   * @param session - 会话。
   * @returns 是否跳过。
   */
  const isMemoryLibrarySession = (session) => {
    try {
      const libDir = syncLibraryDir()
      if (libDir === null) return false
      const cwd = session?.header?.cwd
      return typeof cwd === 'string' && sameDirectory(cwd, libDir)
    } catch {
      return false
    }
  }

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
   * 把一轮事件转成待上报消息。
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
          messages.push({ role: 'user', content: text, time: event.time })
        } else if (event.type === 'assistant/message') {
          const data = event.data ?? {}
          const text = blocksToText(data.message?.content ?? data.content).trim()
          if (text === '') continue
          messages.push({ role: 'assistant', content: text, time: event.time })
        }
      } catch {
        /* 单条消息解析失败：跳过，不拖垮整轮 */
      }
    }
    return messages
  }

  /**
   * 取走某轮的事件（不含 turn/start）。
   * @param sessionId - 会话 id。
   * @param turn - 轮次。
   * @returns 事件数组。
   */
  const takeTurn = (sessionId, turn) => {
    const buffer = buffers.get(sessionId)
    if (buffer === undefined) return []
    let startIndex = -1
    for (let index = buffer.length - 1; index >= 0; index -= 1) {
      const event = buffer[index]
      if (event.type === 'turn/start' && event.data?.turn === turn) {
        startIndex = index
        break
      }
    }
    const events = startIndex === -1 ? buffer.slice() : buffer.slice(startIndex + 1)
    if (startIndex === -1) {
      buffers.set(sessionId, [])
    } else {
      buffers.set(sessionId, buffer.slice(0, startIndex))
    }
    return events
  }

  /**
   * 上报一轮。
   * @param session - 会话。
   * @param turn - 轮次。
   * @param messages - 消息。
   */
  const report = async (session, turn, messages) => {
    if (messages.length === 0 || isMemoryLibrarySession(session)) return
    try {
      const workspace = loadClientConfig(String(session?.header?.cwd ?? ''))
      if (workspace.config.captureEnabled === false) return
      const overrides = {}
      if (workspace.config.serverURL !== undefined) overrides.baseURL = workspace.config.serverURL
      if (workspace.config.userId !== undefined) overrides.userId = workspace.config.userId
      if (workspace.config.userToken !== undefined) overrides.token = workspace.config.userToken
      await proxy.request('/api/capture', {
        sessionId: String(session?.id ?? ''),
        turn,
        cwd: String(session?.header?.cwd ?? ''),
        title: String(session?.header?.title ?? session?.title ?? ''),
        source: 'dsh',
        messages
      }, overrides)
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
        const events = takeTurn(sessionId, turn)
        void report(session, turn, messagesOf(events))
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
