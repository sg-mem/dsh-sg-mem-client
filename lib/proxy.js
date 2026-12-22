/**
 * @module lib/proxy
 *
 * 后端 `sg-mem` 服务的 REST 客户端（契约见服务端 `docs/client-api.md`，0.6.0）。
 *
 * 鉴权与空间：
 * - `Authorization: Bearer <API key>`（`sgm_...`，后台「我的密钥」创建）；
 * - `X-SG-MEM-Space: <space id>`（多空间密钥必填；单空间可省略）；
 * - 连接是**整组**的（D10）：调用方要么不传（用面板配置），要么传
 *   `{ connection: { baseURL, apiKey, spaceId } }` —— 三个值一起生效，**不逐字段回落**。
 *   这样不会出现"工作区只改了地址、却把面板的密钥发给新地址"的串台。
 *
 * 响应：成功 `{ok:true,...}`，失败 `{ok:false,error,message}`；业务拒绝也可能是 400 + 只有
 * `message`。这里把状态码与 `error` 翻成可读错误，业务侧直接把 message 交给模型。
 *
 * 空间：可写空间名或 `sp_...` ID：名称先用 `/api/v1/spaces` 解析成 ID（按 url+key+名称缓存）；
 * 之后显式空间断言响应 `spaceId`，防止配置写错落错库。
 */
const DEFAULT_TIMEOUT_MS = 15000
const SPACE_ID_RE = /^sp_/u

/** 默认服务地址（与服务端默认端口一致）。 */
export const DEFAULT_SERVER_URL = 'http://127.0.0.1:31799'

/**
 * 创建代理。
 * @param options - `config`（volatile 配置快照）、`timeoutMs`（默认 15s）。
 * @returns `{ request, health, spaces, space, baseURL, apiKey, spaceId }`。
 */
export function createProxy(options) {
  const config = options.config
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  /** 空间名 -> ID 缓存（key 含 url + apiKey + 名称）。 */
  const spaceCache = new Map()

  /**
   * 归一化地址（去空白、去尾斜杠、空串回默认）。
   * @param raw - 原始值。
   * @returns 可用地址。
   */
  function urlOf(raw) {
    const text = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : DEFAULT_SERVER_URL
    return text.replace(/\/+$/u, '')
  }

  /**
   * 归一化字符串（非字符串当空）。
   * @param raw - 原始值。
   * @returns trim 后的字符串。
   */
  function textOf(raw) {
    return typeof raw === 'string' ? raw.trim() : ''
  }

  /**
   * 面板配置里的连接组（文件层没有连接组时的兜底；三个值一起用）。
   * @returns `{ baseURL, apiKey, spaceId }`。
   */
  function panelConnection() {
    return {
      baseURL: urlOf(config.serverURL?.get?.()),
      apiKey: textOf(config.apiKey?.get?.()),
      spaceId: textOf(config.spaceId?.get?.())
    }
  }

  /**
   * 本次请求实际使用的连接组。
   *
   * **整组选择（D10）**：调用方给了 `connection` 就整组用它，空值也照样生效
   * （表示"这一层没配"），绝不逐字段回落到面板；没给才用面板配置。
   *
   * @param requestOptions - `request` 的第三参。
   * @returns `{ baseURL, apiKey, spaceId }`。
   */
  function connectionOf(requestOptions = {}) {
    const explicit = requestOptions.connection
    if (explicit !== undefined && explicit !== null && typeof explicit === 'object') {
      return {
        baseURL: urlOf(explicit.baseURL),
        apiKey: textOf(explicit.apiKey),
        spaceId: textOf(explicit.spaceId)
      }
    }
    return panelConnection()
  }

  /**
   * 面板层服务地址（调试/探针用；不是"请求实际地址"）。
   * @returns URL。
   */
  function baseURL() {
    return panelConnection().baseURL
  }

  /**
   * 面板层 API 密钥（调试/探针用）。
   * @returns 密钥文本（可能为空）。
   */
  function apiKey() {
    return panelConnection().apiKey
  }

  /**
   * 面板层空间 ID（调试/探针用）。
   * @returns 空间 ID（可能为空）。
   */
  function spaceId() {
    return panelConnection().spaceId
  }

  /**
   * 把空间名/标题解析成空间 ID（`sp_...` 与空串原样返回）。
   * @param connection - 本次请求的连接组。
   * @returns 空间 ID（空串 = 让服务端按密钥唯一授权推导）。
   */
  async function resolveSpaceId(connection) {
    const raw = textOf(connection.spaceId)
    if (raw === '' || SPACE_ID_RE.test(raw)) return raw
    const cacheKey = `${connection.baseURL}\u0000${connection.apiKey}\u0000${raw}`
    if (spaceCache.has(cacheKey)) return spaceCache.get(cacheKey)
    // spaceId 置空再请求，避免在解析阶段递归解析。
    const listing = await request('/api/v1/spaces', undefined, {
      method: 'GET',
      connection: { baseURL: connection.baseURL, apiKey: connection.apiKey, spaceId: '' }
    })
    const spaces = Array.isArray(listing?.spaces) ? listing.spaces : []
    const matches = spaces.filter((item) => item !== null && typeof item === 'object'
      && (item.id === raw || item.name === raw || item.title === raw))
    if (matches.length === 0) {
      const names = spaces.map((item) => item?.title || item?.name)
        .filter((name) => typeof name === 'string' && name !== '')
      throw new Error(`找不到空间“${raw}”：当前密钥没有授权这个空间`
        + `${names.length > 0 ? `（可用：${names.join(' / ')}）` : ''}；核对空间名/ID 与密钥授权。`)
    }
    if (matches.length > 1) {
      throw new Error(`空间名“${raw}”对应多个空间（${matches.map((item) => item.id).join(', ')}），请改用空间 ID。`)
    }
    const id = textOf(matches[0].id)
    if (id === '') throw new Error(`空间“${raw}”缺少 ID，无法用作请求空间。`)
    spaceCache.set(cacheKey, id)
    return id
  }

  /**
   * 发一个请求。
   * @param path - 相对路径（如 `/api/v1/memory/search`）。
   * @param body - JSON 对象（GET 时为 undefined）。
   * @param requestOptions - `method`、`timeoutMs`、`connection`（整组连接，见上）、
   *   `trace`（可选诊断回调：`(record) => void`，收到请求体、状态码、响应或错误、耗时；不影响请求结果）。
   * @returns 解析后的 JSON。
   * @throws {Error} 网络、鉴权、空间与业务错误，message 可直接给模型看。
   */
  async function request(path, body, requestOptions = {}) {
    const startedAt = Date.now()
    const method = requestOptions.method ?? 'POST'
    let traced = false
    /**
     * 诊断回调只报告一次；回调抛错不能影响请求本身。
     * @param record - 状态码/响应体/错误/耗时。
     */
    const trace = (record) => {
      if (traced) return
      traced = true
      if (typeof requestOptions.trace !== 'function') return
      try {
        requestOptions.trace({
          path,
          method,
          requestBody: body === undefined ? null : body,
          at: startedAt,
          durationMs: Date.now() - startedAt,
          ...record
        })
      } catch {
        // 诊断失败不影响请求结果。
      }
    }
    try {
      const connection = connectionOf(requestOptions)
      const base = connection.baseURL
      const headers = { 'content-type': 'application/json' }
      const key = connection.apiKey
      const space = await resolveSpaceId(connection)
      if (key !== '') headers.authorization = `Bearer ${key}`
      if (space !== '') headers['x-sg-mem-space'] = space

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), requestOptions.timeoutMs ?? timeoutMs)
      let response
      try {
        response = await fetch(`${base}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal
        })
      } catch (error) {
        const timeout = error instanceof Error && error.name === 'AbortError'
        const message = `记忆服务不可达（${base}）：先启动 sg-mem 服务。${timeout ? '（请求超时）' : ''}`
        trace({ ok: false, status: null, response: null, error: message })
        throw new Error(message)
      } finally {
        clearTimeout(timer)
      }

      let rawText = ''
      try {
        rawText = await response.text()
      } catch {
        rawText = ''
      }
      let parsed = null
      let nonJson = true
      if (rawText !== '') {
        try {
          parsed = JSON.parse(rawText)
          nonJson = false
        } catch {
          nonJson = true
        }
      }
      if (nonJson) {
        const message = `记忆服务返回非 JSON（HTTP ${response.status}）。`
        trace({
          ok: false,
          status: response.status,
          response: null,
          responseText: rawText.slice(0, 4000),
          error: message
        })
        throw new Error(message)
      }

      if (!response.ok || parsed?.ok === false) {
        // `ok:false` 的业务拒绝有时是 HTTP 200（例如 /api/v1/spaces 之外的自检），统一按失败处理。
        const message = errorMessageOf(response.status, parsed)
        trace({ ok: false, status: response.status, response: parsed, error: message })
        throw new Error(message)
      }
      if (space !== '' && typeof parsed?.spaceId === 'string' && parsed.spaceId !== '') {
        if (parsed.spaceId !== space) {
          const message = `空间不符：请求指定 ${space}，服务端实际落在 ${parsed.spaceId}；请核对空间名/ID 与密钥授权。`
          trace({ ok: false, status: response.status, response: parsed, error: message })
          throw new Error(message)
        }
      }
      trace({ ok: true, status: response.status, response: parsed, error: null })
      return parsed
    } catch (error) {
      // 预检失败（如空间名解析）或别处抛错：只要还没报告过，就把错误补进诊断。
      trace({ ok: false, status: null, response: null, error: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }

  /**
   * `GET /health`（公开，不读凭证）。
   * @param requestOptions - `{ connection? }`（整组连接，见 {@link createProxy}）。
   * @returns `{ok,version}`。
   */
  function health(requestOptions = {}) {
    return request('/health', undefined, { method: 'GET', timeoutMs: 5000, ...requestOptions })
  }

  /**
   * `GET /api/v1/spaces`：当前密钥可访问的空间。
   * @param requestOptions - `{ connection? }`。
   * @returns `{ok, spaces:[{id,name,permission,role,memoryAccess,isCurrent}]}`。
   */
  function spaces(requestOptions = {}) {
    return request('/api/v1/spaces', undefined, { method: 'GET', ...requestOptions })
  }

  /**
   * `GET /api/v1/space`：当前解析到的空间。
   * @param requestOptions - `{ connection? }`。
   * @returns `{ok, space, spaceId}`。
   */
  function space(requestOptions = {}) {
    return request('/api/v1/space', undefined, { method: 'GET', ...requestOptions })
  }

  return { request, health, spaces, space, baseURL, apiKey, spaceId }
}

/**
 * 把失败响应翻成可读错误文本。
 * @param status - HTTP 状态码。
 * @param parsed - 响应 JSON（可能为 null）。
 * @returns 错误文本。
 */
export function errorMessageOf(status, parsed) {
  const code = typeof parsed?.error === 'string' ? parsed.error : ''
  const message = typeof parsed?.message === 'string' && parsed.message.trim() !== '' ? parsed.message.trim() : ''
  if (status === 401) {
    return `记忆服务拒绝访问（401）：API 密钥缺失、无效、过期或已撤销${message === '' ? '' : `（${message}）`}。`
  }
  if (code === 'space_required') {
    return `这个 API 密钥关联了多个空间，需要指定空间（名称或 ID）：${message === '' ? '' : `${message}；`}请在「设置 → 简单记忆」或 .ag-mem/config.local.json 的 server.space 里填。`
  }
  if (code === 'space_not_found') {
    return `空间不可用（404）：${message === '' ? '空间不存在、密钥没有授权或已进回收站' : message}。`
  }
  if (code === 'space_not_writable' || status === 409) {
    return `空间当前不可写（409）：${message === '' ? '空间归档/迁移中，换一个空间或等它恢复' : message}。`
  }
  if (status === 403) {
    return `记忆服务拒绝访问（403）：${message === '' ? '当前密钥没有这个操作的权限' : message}`
  }
  if (status === 404) {
    return `记忆服务找不到目标（404）：${message === '' ? '条目不存在或不可见' : message}`
  }
  if (status === 400) {
    return `记忆服务拒绝请求：${message === '' ? code || '参数不合法' : message}`
  }
  const detail = message !== '' ? message : code !== '' ? code : '未知错误'
  return `记忆服务返回错误（HTTP ${status}）：${detail}`
}

