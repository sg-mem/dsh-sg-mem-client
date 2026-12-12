/**
 * @module lib/proxy
 *
 * 后端 `sg-mem` 服务的 REST 客户端（契约见服务端 `docs/client-api.md`，0.6.0）。
 *
 * 鉴权与空间：
 * - `Authorization: Bearer <API key>`（`sgm_...`，后台「我的密钥」创建）；
 * - `X-SG-MEM-Space: <space id>`（多空间密钥必填；单空间可省略）；
 * - 两者都可被工作区 `.ag-mem/config.json` 覆盖（调用方传 `overrides`）。
 *
 * 响应：成功 `{ok:true,...}`，失败 `{ok:false,error,message}`；业务拒绝也可能是 400 + 只有
 * `message`。这里把状态码与 `error` 翻成可读错误，工具侧直接把 message 交给模型。
 *
 * 空间断言：显式指定了空间时，响应里的 `spaceId` 必须一致（服务端只信密钥 grants，
 * 这里防的是配置写错落错库）。
 */
const DEFAULT_TIMEOUT_MS = 15000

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

  /**
   * 当前服务地址（每次现读，面板改完即生效）。
   * @param overrides - 工作区覆盖 `{ baseURL? }`。
   * @returns 去尾斜杠的 URL。
   */
  function baseURL(overrides = {}) {
    const raw = typeof overrides.baseURL === 'string' && overrides.baseURL !== ''
      ? overrides.baseURL
      : config.serverURL?.get?.() ?? DEFAULT_SERVER_URL
    const text = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : DEFAULT_SERVER_URL
    return text.replace(/\/+$/u, '')
  }

  /**
   * 当前 API 密钥。
   * @param overrides - 工作区覆盖 `{ apiKey? }`。
   * @returns 密钥文本（可能为空）。
   */
  function apiKey(overrides = {}) {
    const raw = typeof overrides.apiKey === 'string' && overrides.apiKey !== ''
      ? overrides.apiKey
      : config.apiKey?.get?.() ?? ''
    return typeof raw === 'string' ? raw.trim() : ''
  }

  /**
   * 当前空间 ID。
   * @param overrides - 工作区覆盖 `{ spaceId? }`。
   * @returns 空间 ID（可能为空，交给服务端按唯一授权推导）。
   */
  function spaceId(overrides = {}) {
    const raw = typeof overrides.spaceId === 'string' && overrides.spaceId !== ''
      ? overrides.spaceId
      : config.spaceId?.get?.() ?? ''
    return typeof raw === 'string' ? raw.trim() : ''
  }

  /**
   * 发一个请求。
   * @param path - 相对路径（如 `/api/v1/memory/search`）。
   * @param body - JSON 对象（GET 时为 undefined）。
   * @param requestOptions - `method`、`timeoutMs`、`baseURL`、`apiKey`、`spaceId`。
   * @returns 解析后的 JSON。
   * @throws {Error} 网络、鉴权、空间与业务错误，message 可直接给模型看。
   */
  async function request(path, body, requestOptions = {}) {
    const base = baseURL(requestOptions)
    const headers = { 'content-type': 'application/json' }
    const key = apiKey(requestOptions)
    const space = spaceId(requestOptions)
    if (key !== '') headers.authorization = `Bearer ${key}`
    if (space !== '') headers['x-sg-mem-space'] = space

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), requestOptions.timeoutMs ?? timeoutMs)
    let response
    try {
      response = await fetch(`${base}${path}`, {
        method: requestOptions.method ?? 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      })
    } catch (error) {
      const timeout = error instanceof Error && error.name === 'AbortError'
      throw new Error(`记忆服务不可达（${base}）：先启动 sg-mem 服务。${timeout ? '（请求超时）' : ''}`)
    } finally {
      clearTimeout(timer)
    }

    let parsed = null
    try {
      parsed = await response.json()
    } catch {
      throw new Error(`记忆服务返回非 JSON（HTTP ${response.status}）。`)
    }

    if (!response.ok || parsed?.ok === false) {
      // `ok:false` 的业务拒绝有时是 HTTP 200（例如 /api/v1/spaces 之外的自检），统一按失败处理。
      throw new Error(errorMessageOf(response.status, parsed))
    }
    if (space !== '' && typeof parsed?.spaceId === 'string' && parsed.spaceId !== '') {
      if (parsed.spaceId !== space) {
        throw new Error(`空间不符：请求指定 ${space}，服务端实际落在 ${parsed.spaceId}；请核对空间 ID 与密钥授权。`)
      }
    }
    return parsed
  }

  /**
   * `GET /health`（公开，不读凭证）。
   * @returns `{ok,version}`。
   */
  function health(overrides = {}) {
    return request('/health', undefined, { method: 'GET', timeoutMs: 5000, ...overrides })
  }

  /**
   * `GET /api/v1/spaces`：当前密钥可访问的空间。
   * @returns `{ok, spaces:[{id,name,permission,role,memoryAccess,isCurrent}]}`。
   */
  function spaces(overrides = {}) {
    return request('/api/v1/spaces', undefined, { method: 'GET', ...overrides })
  }

  /**
   * `GET /api/v1/space`：当前解析到的空间。
   * @returns `{ok, space, spaceId}`。
   */
  function space(overrides = {}) {
    return request('/api/v1/space', undefined, { method: 'GET', ...overrides })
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
    return `这个 API 密钥关联了多个空间，需要指定空间 ID：${message === '' ? '' : `${message}；`}请在「设置 → 简单记忆」或 .ag-mem/config.json 的 server.space 里填。`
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

