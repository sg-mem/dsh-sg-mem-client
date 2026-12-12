/**
 * @module lib/workspace-config
 *
 * 客户端配置：两层
 *
 * 1. **全局**：`${XDG_CONFIG_HOME:-~/.config}/sg-mem/config.json` —— 本机默认值；
 * 2. **工作区**：从会话 cwd 向上找最近的 `.ag-mem/config.json`（像 `.git`，子目录覆盖上层）。
 *    插件、CLI、stdio MCP 读同一套文件。
 *
 * 字段（两层同构，0.6.0 契约：API key + 空间）：
 *
 * ```json
 * {
 *   "version": 2,
 *   "server": { "url": "http://127.0.0.1:31799", "api_key": "sgm_xxx", "space": "sp_xxx" },
 *   "capture": { "enabled": true },
 *   "recall": { "enabled": true, "project_id": "sg-mem" },
 *   "soul": { "enabled": true, "layer": "self" }
 * }
 * ```
 *
 * - `capture.enabled`：是否自动上报对话；
 * - `recall.enabled`：会话开始是否自动召回并注入；
 * - `recall.project_id`：写入/召回用的项目标识（显式配置后才带上，优先于 pwd/server）；
 * - `soul.enabled` / `soul.layer`：召回时是否带人物画像、取哪一层。
 *
 * 兼容旧写法：`server.token` / `server.user_token` 视为 `api_key`，`server.space_id` 视为
 * `space`。优先级：工作区配置 > 全局配置 > 插件设置。
 * 读失败/坏 JSON 不抛，返回 `note` 并按「没有这份配置」降级。
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** 控制目录名（工作区）。 */
export const WORKSPACE_DIR = '.ag-mem'

/** 全局配置目录名（XDG）。 */
export const GLOBAL_DIR = 'sg-mem'

/** 配置文件名。 */
export const WORKSPACE_FILE = 'config.json'

/** 最多向上找几层（防异常 cwd）。 */
const MAX_DEPTH = 24

/** path+mtime 缓存（配置是少量小文件，每次 stat 一次即可）。 */
const cache = new Map()

/**
 * 全局配置文件路径：`${XDG_CONFIG_HOME:-~/.config}/sg-mem/config.json`。
 * @returns 路径（不一定存在）。
 */
export function globalConfigPath() {
  const xdg = typeof process.env.XDG_CONFIG_HOME === 'string' && process.env.XDG_CONFIG_HOME.trim() !== ''
    ? process.env.XDG_CONFIG_HOME.trim()
    : join(homedir(), '.config')
  return join(xdg, GLOBAL_DIR, WORKSPACE_FILE)
}

/**
 * 找全局配置（存在才算）。
 * @returns `{ path, mtimeMs }` 或 null。
 */
export function findGlobalConfig() {
  const file = globalConfigPath()
  try {
    const info = statSync(file)
    if (info.isFile()) return { path: file, mtimeMs: info.mtimeMs }
  } catch {
    /* 没有全局配置 */
  }
  return null
}

/**
 * 找最近的 `.ag-mem/config.json`。
 * @param cwd - 会话工作目录。
 * @returns `{ path, mtimeMs }` 或 null。
 */
export function findWorkspaceConfig(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return null
  let dir = resolve(cwd.trim())
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const file = join(dir, WORKSPACE_DIR, WORKSPACE_FILE)
    try {
      const info = statSync(file)
      if (info.isFile()) return { path: file, mtimeMs: info.mtimeMs }
    } catch {
      /* 这一层没有，继续向上 */
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * 规范化配置值（只取认识的字段；未知字段忽略）。
 * @param raw - 解析后的 JSON。
 * @returns `{ serverURL?, apiKey?, spaceId?, captureEnabled?, recallEnabled?, projectId?, soulEnabled?, soulLayer? }`。
 */
export function normalizeWorkspaceConfig(raw) {
  const config = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return config
  if (Number.isInteger(raw.version) && raw.version > 0) config.version = raw.version
  const server = raw.server
  if (server && typeof server === 'object') {
    if (typeof server.url === 'string' && server.url.trim() !== '') config.serverURL = server.url.trim().replace(/\/+$/u, '')
    const apiKey = server.api_key ?? server.apiKey ?? server.token ?? server.user_token
    if (typeof apiKey === 'string' && apiKey.trim() !== '') config.apiKey = apiKey.trim()
    const spaceId = server.space ?? server.space_id ?? server.spaceId
    if (typeof spaceId === 'string' && spaceId.trim() !== '') config.spaceId = spaceId.trim()
  }
  const capture = raw.capture
  if (capture && typeof capture === 'object' && typeof capture.enabled === 'boolean') {
    config.captureEnabled = capture.enabled
  }
  const recall = raw.recall
  if (recall && typeof recall === 'object') {
    if (typeof recall.enabled === 'boolean') config.recallEnabled = recall.enabled
    const projectId = recall.project_id ?? recall.projectId
    if (typeof projectId === 'string' && projectId.trim() !== '') config.projectId = projectId.trim()
  }
  const soul = raw.soul
  if (soul && typeof soul === 'object') {
    if (typeof soul.enabled === 'boolean') config.soulEnabled = soul.enabled
    if (soul.layer === 'self' || soul.layer === 'space') config.soulLayer = soul.layer
  }
  return config
}

/**
 * 把合并后的配置转成代理覆盖项（只带出现的字段）。
 * @param config - `loadClientConfig().config`。
 * @returns `{ baseURL?, apiKey?, spaceId? }`。
 */
export function proxyOverridesOf(config) {
  const overrides = {}
  if (config?.serverURL !== undefined) overrides.baseURL = config.serverURL
  if (config?.apiKey !== undefined) overrides.apiKey = config.apiKey
  if (config?.spaceId !== undefined) overrides.spaceId = config.spaceId
  return overrides
}

/**
 * 读单个配置文件（带 mtime 缓存）。
 * @param found - `{ path, mtimeMs }` 或 null。
 * @returns `{ ok, path, config, note? }`。
 */
function readConfig(found) {
  if (found === null) return { ok: false, path: null, config: {} }
  const key = `${found.path}:${found.mtimeMs}`
  if (cache.has(key)) return cache.get(key)
  let result
  try {
    const raw = JSON.parse(readFileSync(found.path, 'utf8'))
    result = { ok: true, path: found.path, config: normalizeWorkspaceConfig(raw) }
  } catch (error) {
    result = {
      ok: false,
      path: found.path,
      config: {},
      note: `${found.path} 读取失败：${error instanceof Error ? error.message : String(error)}`
    }
  }
  cache.set(key, result)
  return result
}

/**
 * 读取工作区配置（只看 `.ag-mem/config.json`）。
 * @param cwd - 会话工作目录。
 * @returns `{ ok, path, config, note? }`。
 */
export function loadWorkspaceConfig(cwd) {
  return readConfig(findWorkspaceConfig(cwd))
}

/**
 * 读取**合并后**的客户端配置：全局 < 工作区（工作区优先）。
 * @param cwd - 会话工作目录。
 * @returns `{ ok, path, config, sources[], note? }`；`path` 是生效的工作区文件（可能为 null）。
 */
export function loadClientConfig(cwd) {
  const global = readConfig(findGlobalConfig())
  const workspace = readConfig(findWorkspaceConfig(cwd))
  const config = { ...global.config, ...workspace.config }
  const sources = []
  if (global.path) sources.push(`global:${global.path}`)
  if (workspace.path) sources.push(`workspace:${workspace.path}`)
  const note = [global.note, workspace.note].filter(Boolean).join('；')
  return {
    ok: global.ok || workspace.ok,
    path: workspace.path,
    globalPath: global.path,
    config,
    sources,
    note: note === '' ? undefined : note
  }
}

/**
 * 清缓存（探针用）。
 */
export function clearWorkspaceConfigCache() {
  cache.clear()
}
