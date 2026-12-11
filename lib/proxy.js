/**
 * @module lib/proxy
 *
 * 后端 `sg-mem` 服务的 REST 客户端：JSON in/out、超时、可选 Bearer、错误映射。
 *
 * 身份：`Authorization: Bearer <user_token>` + `X-SG-MEM-User-Id: <user_id>`（成对，
 * 后端校验是否匹配）。工作区 `.ag-mem/config.json` 可覆盖地址与身份。
 *
 * 错误三类（工具侧据此给可读提示）：
 * - 连接失败/超时 → 「记忆服务不可达（<url>），先启动 sg-mem 服务」
 * - 401 → 「记忆服务拒绝访问：核对设置里的令牌与后端 token」
 * - 其他非 2xx → 透传后端 `message`/`error`
 */
const DEFAULT_TIMEOUT_MS = 15000

/**
 * 创建代理。
 * @param options - `config`（volatile 配置快照）。
 * @returns `{ request, health, baseURL }`。
 */
export function createProxy(options) {
  const config = options.config
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  /**
   * 当前服务地址（每次现读，面板改完即生效）。
   * @returns 去尾斜杠的 URL；未配置时抛错。
   */
  function baseURL() {
    const raw = config.serverURL?.get?.() ?? config.memoryServerURL?.get?.()
    const text = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : 'http://127.0.0.1:31799'
    return text.replace(/\/+$/u, '')
  }

  /**
   * 当前身份：`{ userId, userToken }`（每次现读，面板改完即生效）。
   * 兼容旧字段名 `memoryServerToken`。
   * @returns 身份。
   */
  function identity() {
    const userId = config.userId?.get?.() ?? config.memoryServerUserId?.get?.() ?? ''
    const userToken = config.userToken?.get?.() ?? config.memoryServerToken?.get?.() ?? ''
    return {
      userId: typeof userId === 'string' ? userId.trim() : '',
      userToken: typeof userToken === 'string' ? userToken.trim() : ''
    }
  }

  /**
   * 发一个 JSON 请求。
   * @param path - 相对路径（如 `/api/memory/search`）。
   * @param body - JSON 对象（GET 时为 undefined）。
   * @param requestOptions - `method`、`timeoutMs`。
   * @returns 解析后的 JSON。
   */
  async function request(path, body, requestOptions = {}) {
    // 工作区 `.ag-mem/config.json` 的 server.url/token 优先（requestOptions 里显式给值）；
    // 没给就走插件设置，再退默认地址。
    const base = typeof requestOptions.baseURL === 'string' && requestOptions.baseURL !== ''
      ? requestOptions.baseURL.replace(/\/+$/u, '')
      : baseURL()
    const headers = { 'content-type': 'application/json' }
    const current = identity()
    const userId = typeof requestOptions.userId === 'string' && requestOptions.userId !== '' ? requestOptions.userId.trim() : current.userId
    const token = typeof requestOptions.token === 'string' && requestOptions.token !== '' ? requestOptions.token.trim() : current.userToken
    if (typeof token === 'string' && token !== '') headers.authorization = `Bearer ${token}`
    if (typeof userId === 'string' && userId !== '') headers['x-sg-mem-user-id'] = userId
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
      throw new Error(`记忆服务不可达（${base}）：先启动 sg-mem 服务（README 有启动命令）。${error instanceof Error && error.name === 'AbortError' ? '（请求超时）' : ''}`)
    } finally {
      clearTimeout(timer)
    }
    if (response.status === 401) {
      throw new Error('记忆服务拒绝访问（401）：核对「设置 → 简单记忆」里的 user_id / user_token。')
    }
    if (response.status === 403) {
      throw new Error('记忆服务拒绝访问（403）：user_id 与 user_token 不匹配，或没有该操作的权限。')
    }
    let parsed = null
    try {
      parsed = await response.json()
    } catch {
      throw new Error(`记忆服务返回非 JSON（HTTP ${response.status}）。`)
    }
    if (!response.ok) {
      const message = parsed?.message ?? parsed?.error ?? `HTTP ${response.status}`
      throw new Error(`记忆服务返回错误：${message}`)
    }
    return parsed
  }

  /**
   * `GET /health`（设置页测试连接、捕获前的探活）。
   * @returns 健康信息。
   */
  function health(overrides = {}) {
    return request('/health', undefined, { method: 'GET', timeoutMs: 5000, ...overrides })
  }

  return { request, health, baseURL, identity }
}
