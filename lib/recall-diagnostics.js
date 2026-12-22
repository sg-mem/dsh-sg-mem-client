/**
 * @module lib/recall-diagnostics
 *
 * 会话召回诊断：宿主内存里按会话保存「最近一次召回尝试」的开关快照、API 请求/返回与结果摘要，
 * 供浏览器「召回信息」视图通过同源路由 `POST /api/sg-mem/recall-info` 只读查看。
 *
 * 边界：
 * - **只在内存**：宿主重启或旧会话没有记录；不落盘（避免把记忆响应原文复制到客户端本地），
 *   不写会话日志（不新增事件类型）。旧会话仍可在视图里看到会话日志中的组装结果；
 * - 路由只注册在 `connection.fetch`（owner peer 可达），请求带 `sessionId`；
 * - 任意数量会话按 LRU 保留最近若干份（默认 50），防止进程内 map 无限增长；
 * - 诊断失败不能影响召回/会话（记录与回包都只做只读查询）。
 */
export const RECALL_INFO_ROUTE = '/api/sg-mem/recall-info'

/** 进程内最多保留多少会话的最近诊断。 */
export const DEFAULT_MAX_DIAGNOSTIC_SESSIONS = 50

/**
 * 构造会话诊断存储（按 sessionId 保存最近一次，LRU 淘汰）。
 * @param options - `maxSessions`（默认 50）。
 * @returns `{ set, get, delete, clear, size }`。
 */
export function createRecallDiagnosticsStore(options = {}) {
  const max = Number.isInteger(options.maxSessions) && options.maxSessions > 0
    ? options.maxSessions
    : DEFAULT_MAX_DIAGNOSTIC_SESSIONS
  /** @type {Map<string, object>} */
  const entries = new Map()
  return {
    /**
     * 保存一个会话的诊断；同一会话再次注入时覆盖上一次。
     * @param diagnostic - `{ sessionId, ... }`。
     * @returns 是否保存成功（缺 sessionId 返回 false）。
     */
    set(diagnostic) {
      const sessionId = typeof diagnostic?.sessionId === 'string' ? diagnostic.sessionId.trim() : ''
      if (sessionId === '') return false
      entries.delete(sessionId)
      entries.set(sessionId, { ...diagnostic, sessionId, storedAt: Date.now() })
      while (entries.size > max) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      return true
    },
    /**
     * 读取一个会话的诊断。
     * @param sessionId - 会话 id。
     * @returns 诊断对象或 null。
     */
    get(sessionId) {
      const id = typeof sessionId === 'string' ? sessionId.trim() : ''
      return id === '' ? null : (entries.get(id) ?? null)
    },
    delete(sessionId) {
      entries.delete(typeof sessionId === 'string' ? sessionId.trim() : '')
    },
    clear() {
      entries.clear()
    },
    size() {
      return entries.size
    }
  }
}

/**
 * 生成宿主路由处理器。
 * @param options - `store`（{@link createRecallDiagnosticsStore} 的返回值）。
 * @returns `(request: Request) => Promise<Response>`。
 */
export function createRecallInfoHandler(options = {}) {
  const store = options.store
  const send = (payload, status = 200) => new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
  return async function handleRecallInfoRequest(request) {
    let body = {}
    try {
      const parsed = await request.json()
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
    } catch {
      body = {}
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    if (sessionId === '') return send({ ok: false, message: '缺少 sessionId' }, 400)
    const diagnostics = typeof store?.get === 'function' ? store.get(sessionId) : null
    return send({ ok: true, sessionId, diagnostics: diagnostics ?? null })
  }
}
