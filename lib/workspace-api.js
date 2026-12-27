/**
 * @module lib/workspace-api
 *
 * 宿主侧工作区配置接口：给设置页提供「读取生效配置 / 解析作用域 / 初始化本项目」。
 *
 * 为什么需要宿主侧：浏览器只有同源 `fetch`，读写本地 `.ag-mem/*` 必须由宿主进程做。
 * 用 DSH 的通用 Connection 精确路由（`ctx.connection.fetch.register`），
 * 客户端侧 `fetch('/api/sg-mem/workspace', ...)` 即可（同源、带浏览器会话；只放行 owner peer）。
 *
 * 写入边界（这一条曾经被写错）：**记忆数据只有服务端写**；`.ag-mem/config.json` /
 * `.gitignore` 是**客户端自己的配置**，由客户端在用户显式点「初始化本项目」时写。
 *
 * 端点：`POST /api/sg-mem/workspace`
 *
 * ```json
 * {"action":"status","root":"/data/ai/sg-mem/dsh-sg-mem-client"}
 * {"action":"init","root":"...","withLocal":false,"force":false}
 * {"action":"repair","root":"..."}   → { ok, repair:{changes,files}, status }（一键修复配置）
 * {"action":"clear-connection","root":"..."}
 *   → { ok, clear:{file,cleared,deleted}, status }（清掉 config.local.json 的 server.*，空文件删除）
 * {"action":"write","root":"...","target":"config|local","values":{"capture.enabled":false},"unset":[]}
 * {"action":"workspaces"}
 * {"action":"reveal","root":"..."}   → { ok, apiKey, source }（显式点小眼睛才回明文）
 * {"action":"test","url":"...","apiKey":"...","space":"..."}
 *   → { ok, version?, space?, spaceId?, step, message? }（连接测试由宿主发起，见 probeConnection）
 * ```
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { initWorkspace, isWhitelist } from './init.js'
import { createProxy } from './proxy.js'
import { repairWorkspaceConfig } from './workspace-repair.js'
import { clearWorkspaceConnection, writeWorkspaceConfig } from './workspace-write.js'
import {
  clearWorkspaceConfigCache,
  detectProjectRoot,
  loadClientConfig,
  requestOptionsOf,
  resolveWorkspaceContext
} from './workspace-config.js'

/** 路由路径（含 `/api` 前缀，与 `dsh-plugin-market` 的用法一致）。 */
export const WORKSPACE_ROUTE = '/api/sg-mem/workspace'

/** 「测试连接」缺省的服务地址（与面板默认值一致）。 */
const DEFAULT_TEST_URL = 'http://127.0.0.1:31799'
/** 测试连接单次请求的超时（毫秒）。 */
const TEST_TIMEOUT_MS = 8000

/**
 * 宿主侧「测试连接」：GET /health 拿版本，GET /api/v1/space 探当前空间。
 *
 * 为什么必须在宿主做：面板页面可能是 https（例如经反向代理访问），浏览器直连
 * `http://<内网IP>:31799` 会被混合内容策略直接掐掉（Firefox 报 `NetworkError when
 * attempting to fetch resource.`），请求根本到不了服务端。
 *
 * 空间名先经 `/api/v1/spaces` 解析成空间 ID 再发 `X-SG-MEM-Space`（服务端只认 ID；
 * 直接把名字当头发会得到「空间不存在或无权访问」）。解析、断言与错误文案全部复用
 * {@link createProxy}，与正式工具走同一条代码路径。
 *
 * @param body - 面板传来的 `{ url, apiKey, space }`（未保存的当前输入；空用默认）。
 * @returns `{ ok, step, version?, space?, spaceId?, message? }`。
 */
async function probeConnection(body) {
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : ''
  const base = (rawUrl === '' ? DEFAULT_TEST_URL : rawUrl).replace(/\/+$/u, '')
  let parsed
  try {
    parsed = new URL(base)
  } catch {
    return { ok: false, step: 'url', message: `服务地址不合法：${base}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, step: 'url', message: `服务地址只支持 http/https：${base}` }
  }
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
  const space = typeof body.space === 'string' ? body.space.trim() : ''
  const proxy = createProxy({
    config: {
      serverURL: { get: () => base },
      apiKey: { get: () => apiKey },
      spaceId: { get: () => space }
    },
    timeoutMs: TEST_TIMEOUT_MS
  })
  const reasonOf = (error) => (error instanceof Error ? error.message : String(error))

  let version = '?'
  try {
    // 健康检查是公开接口：空间置空，避免密钥/空间配错时把「服务不可达」误报成空间错误。
    const health = await proxy.health({ connection: { baseURL: base, apiKey, spaceId: '' } })
    if (typeof health?.version === 'string') version = health.version
  } catch (error) {
    return { ok: false, step: 'health', message: reasonOf(error) }
  }

  let spaceBody
  try {
    spaceBody = await proxy.space({ connection: { baseURL: base, apiKey, spaceId: space } })
  } catch (error) {
    return { ok: false, step: 'space', version, message: reasonOf(error) }
  }
  return {
    ok: true,
    step: 'done',
    version,
    space: spaceBody?.space ?? {},
    spaceId: spaceBody?.spaceId
  }
}

/**
 * `.ag-mem/.gitignore` 状态。
 * @param root - 工作区根（没有工作区传 null）。
 * @returns `'ok' | 'missing' | 'custom' | 'none'`。
 */
function gitignoreState(root) {
  if (root === null) return 'none'
  try {
    return isWhitelist(readFileSync(join(root, '.ag-mem', '.gitignore'), 'utf8')) ? 'ok' : 'custom'
  } catch {
    return 'missing'
  }
}

/**
 * 把密钥打码（只给面板看，不把明文密钥回给浏览器）。
 * @param key - 密钥原文。
 * @returns 打码文本；没有密钥返回空串。
 */
function maskApiKey(key) {
  if (typeof key !== 'string' || key.trim() === '') return ''
  const text = key.trim()
  if (text.length <= 8) return '***'
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

/**
 * 组装一份状态快照（本层配置 + 连接组 + 作用域 + 服务端解析结果）。
 * @param root - 请求的工作区路径。
 * @param proxy - REST 代理（可选；有就顺带解析作用域）。
 * @returns 状态对象。
 */
async function statusOf(root, proxy) {
  const requested = resolve(root)
  const loaded = loadClientConfig(requested)
  const scopeCtx = resolveWorkspaceContext({
    cwd: requested,
    root: loaded.root,
    config: loaded.config,
    pluginConfig: {}
  })
  const projectRoot = detectProjectRoot(requested, loaded.root)
  const status = {
    requestedRoot: requested,
    root: loaded.root,
    projectRoot,
    found: loaded.root !== null,
    paths: loaded.paths,
    sources: loaded.sources,
    notes: loaded.notes,
    gitignore: gitignoreState(loaded.root),
    // 合并后的非连接字段（右栏面板用来回填表单；不含任何密钥）。
    values: loaded.config,
    // 连接是整组选择的（D10）：面板要能说清"这次到底连谁、密钥有没有"。
    connection: loaded.connection === null || loaded.connection === undefined
      ? null
      : {
          source: loaded.connection.source,
          path: loaded.connection.path,
          baseURL: loaded.connection.baseURL,
          hasApiKey: loaded.connection.apiKey !== '',
          apiKey: maskApiKey(loaded.connection.apiKey),
          spaceId: loaded.connection.spaceId
        },
    // 私有层有没有真正的连接值（供面板决定：无连接配置时不展示输入框，只展示生效配置）。
    localServer: loaded.localServer ?? { configured: false, hasApiKey: false },
    scope: {
      projectId: scopeCtx.projectId,
      via: scopeCtx.projectId !== ''
        ? (scopeCtx.projectId === 'global' ? 'global' : 'project.id')
        : 'server',
      machineId: scopeCtx.server,
      machineVia: loaded.config.machineId ? 'machine.id' : 'hostname',
      hint: scopeCtx.projectHint
    }
  }
  if (typeof proxy?.request === 'function') {
    const body = {}
    if (scopeCtx.projectId !== '') body.project_id = scopeCtx.projectId
    else if (Object.keys(scopeCtx.projectHint).length > 0) body.project_hint = scopeCtx.projectHint
    if (scopeCtx.pwd !== '') body.pwd = scopeCtx.pwd
    if (scopeCtx.server !== '') body.server = scopeCtx.server
    try {
      const resolved = await proxy.request('/api/v1/scope', body, requestOptionsOf(loaded))
      status.serverScope = resolved?.scope ?? null
    } catch (error) {
      status.serverScopeError = error instanceof Error ? error.message : String(error)
    }
  }
  return status
}

/**
 * 生成路由处理器。
 * @param options - `proxy`（REST 代理，可选）、`cwd`（默认根）。
 * @returns `(request: Request) => Promise<Response>`。
 */
export function createWorkspaceHandler(options = {}) {
  const proxy = options.proxy
  const ctx = options.ctx
  const fallbackRoot = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : process.cwd()

  /**
   * 列已注册工作区（右栏面板的下拉；宿主没有注册表时给空列表 + 提示）。
   * @returns `{ ok, workspaces, note? }`。
   */
  function listWorkspaces() {
    const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    if (typeof registry?.list !== 'function') {
      return { ok: true, workspaces: [], note: '宿主没有 workspaceRegistry，只能手填目录。' }
    }
    try {
      const workspaces = registry.list().map((workspace) => {
        let dir = typeof workspace.path === 'string' ? workspace.path : ''
        if (dir === '') {
          try {
            const environments = registry.environments
            const environmentId = workspace.defaultEnvironmentId
            if (environmentId !== undefined && typeof environments?.mainDirectory === 'function') {
              const resolved = environments.mainDirectory(environmentId)
              if (typeof resolved === 'string') dir = resolved
            }
          } catch {
            /* DSH 0.3.x 没有 environments，或记录缺环境时按空路径处理。 */
          }
        }
        return {
          id: String(workspace.id ?? workspace.workspaceId ?? dir),
          path: String(dir),
          title: String(workspace.title ?? dir)
        }
      })
      return { ok: true, workspaces }
    } catch (error) {
      return { ok: true, workspaces: [], note: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 用会话 id 找它的工作目录（右栏面板能直接定位当前会话的工作区）。
   * @param sessionId - DSH 会话 id。
   * @returns cwd（拿不到为空串）。
   */
  function cwdOfSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return ''
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    try {
      const agent = agents?.get?.(sessionId)
      const cwd = agent?.session?.header?.cwd
      return typeof cwd === 'string' ? cwd.trim() : ''
    } catch {
      return ''
    }
  }

  /**
   * @param request - Fetch 请求。
   * @returns Fetch 响应。
   */
  return async function handleWorkspaceRequest(request) {
    let body = {}
    try {
      const parsed = await request.json()
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
    } catch {
      body = {}
    }
    // root 显式优先；其次会话 cwd（右栏面板）；最后进程 cwd。
    const explicitRoot = typeof body.root === 'string' && body.root.trim() !== '' ? body.root.trim() : ''
    const sessionRoot = explicitRoot === '' ? cwdOfSession(body.sessionId) : ''
    const root = explicitRoot !== '' ? explicitRoot : (sessionRoot !== '' ? sessionRoot : fallbackRoot)
    const action = typeof body.action === 'string' ? body.action : 'status'
    const send = (payload, status = 200) => new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' }
    })
    // 明确指定了会话却定位不到 cwd：不能悄悄回落到进程目录（会读/写错项目）。
    const sessionRequested = typeof body.sessionId === 'string' && body.sessionId.trim() !== ''
    const knownAction = action === 'status' || action === 'init' || action === 'write' || action === 'repair'
      || action === 'clear-connection'
    if (knownAction && sessionRequested && explicitRoot === '' && sessionRoot === '') {
      return send({
        ok: false,
        action,
        message: '无法定位会话工作区（会话未运行或没有 cwd）；请从工作区下拉里选一个，或手填目录。'
      }, 400)
    }
    try {
      if (action === 'workspaces') {
        return send({ ok: true, action, ...listWorkspaces() })
      }
      if (action === 'test') {
        // 连接测试由宿主发起（页面是 https 时浏览器直连 http 内网服务会被拦）。
        return send({ action, ...(await probeConnection(body)) })
      }
      if (action === 'write') {
        let result
        try {
          result = writeWorkspaceConfig({
            root,
            target: body.target,
            values: body.values,
            unset: body.unset
          })
        } catch (error) {
          return send({ ok: false, action, message: error instanceof Error ? error.message : String(error) }, 400)
        }
        return send({
          ok: true,
          action,
          write: result,
          status: await statusOf(root, proxy)
        })
      }
      if (action === 'reveal') {
        // 显式点「小眼睛」才回明文密钥；只回本工作区文件层的连接组。
        const loaded = loadClientConfig(root)
        if (loaded.connection === null || loaded.connection === undefined) {
          return send({ ok: false, action, message: '这个工作区没有文件层连接组（密钥来自面板配置）。' }, 400)
        }
        return send({
          ok: true,
          action,
          apiKey: loaded.connection.apiKey,
          source: loaded.connection.source
        })
      }
      if (action === 'clear-connection') {
        // 清掉私有层的 server.*（url/密钥/空间）；只留连接字段时连 config.local.json 一起删。
        let clear
        try {
          clear = clearWorkspaceConnection({ root })
        } catch (error) {
          return send({ ok: false, action, message: error instanceof Error ? error.message : String(error) }, 400)
        }
        clearWorkspaceConfigCache()
        return send({
          ok: true,
          action,
          clear,
          status: await statusOf(root, proxy)
        })
      }
      if (action === 'repair') {
        // 一键修复：清理废弃/未知键、迁移连接组到私有层、补齐 .gitignore 白名单。
        // 只改当前工作区的 .ag-mem 两层；全局配置不动。修完清读缓存，让 status 立刻反映。
        let repair
        try {
          repair = repairWorkspaceConfig({ root })
        } catch (error) {
          clearWorkspaceConfigCache()
          return send({ ok: false, action, message: error instanceof Error ? error.message : String(error) }, 400)
        }
        clearWorkspaceConfigCache()
        return send({
          ok: true,
          action,
          repair,
          status: await statusOf(root, proxy)
        })
      }
      if (action === 'init') {
        const result = initWorkspace({
          root,
          withLocal: body.withLocal === true,
          force: body.force === true
        })
        return send({
          ok: result.exitCode === 0,
          action,
          root: resolve(root),
          init: result,
          status: await statusOf(root, proxy)
        })
      }
      if (action !== 'status') return send({ ok: false, message: `未知 action：${action}` }, 400)
      return send({ ok: true, action, ...(await statusOf(root, proxy)) })
    } catch (error) {
      return send({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  }
}
