/**
 * @module lib/workspace-config
 *
 * 工作配置目录：从会话 cwd 向上找最近的 `.ag-mem/config.json`（像 `.git` 一样按目录生效，
 * 子目录覆盖上层）。插件与 CLI MCP 读同一份文件，字段：
 *
 * ```json
 * {
 *   "version": 1,
 *   "server": { "url": "http://127.0.0.1:31799", "token": "" },
 *   "memory": { "path": "/data/ai/dsh/decision_library" },
 *   "capture": { "enabled": true }
 * }
 * ```
 *
 * 优先级：工作区配置 > 插件设置（`memoryServerURL` / `memoryServerToken` / `memoryPath`）。
 * 读失败/坏 JSON 不抛，返回 `note` 并按「没有工作区配置」降级。
 */
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** 控制目录名。 */
export const WORKSPACE_DIR = '.ag-mem'

/** 配置文件名。 */
export const WORKSPACE_FILE = 'config.json'

/** 最多向上找几层（防异常 cwd）。 */
const MAX_DEPTH = 24

/** path+mtime 缓存（配置是少量小文件，每次 stat 一次即可）。 */
const cache = new Map()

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
 * @returns `{ version, serverURL?, serverToken?, memoryPath?, captureEnabled? }`。
 */
export function normalizeWorkspaceConfig(raw) {
  const config = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return config
  if (Number.isInteger(raw.version) && raw.version > 0) config.version = raw.version
  const server = raw.server
  if (server && typeof server === 'object') {
    if (typeof server.url === 'string' && server.url.trim() !== '') config.serverURL = server.url.trim().replace(/\/+$/u, '')
    if (typeof server.token === 'string' && server.token.trim() !== '') config.serverToken = server.token.trim()
  }
  const memory = raw.memory
  if (memory && typeof memory === 'object' && typeof memory.path === 'string' && memory.path.trim() !== '') {
    config.memoryPath = memory.path.trim()
  }
  const capture = raw.capture
  if (capture && typeof capture === 'object' && typeof capture.enabled === 'boolean') {
    config.captureEnabled = capture.enabled
  }
  return config
}

/**
 * 读取工作区的记忆配置。
 * @param cwd - 会话工作目录。
 * @returns `{ ok, path, config, note? }`；没有配置时 `{ ok:false, path:null, config:{} }`。
 */
export function loadWorkspaceConfig(cwd) {
  const found = findWorkspaceConfig(cwd)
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
 * 清缓存（探针用）。
 */
export function clearWorkspaceConfigCache() {
  cache.clear()
}
