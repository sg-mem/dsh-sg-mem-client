/**
 * @module lib/library-dir
 *
 * **记忆库目录由服务端决定**（`--data-dir`；多用户模式下是 `users/<id>/`），客户端不配置
 * 也配置不了。客户端需要这个路径只为一件事：决策会话的 cwd（要在侧边栏打开、能插话）。
 *
 * 三层取值：
 * 1. 内存（本进程解析过）；
 * 2. 磁盘缓存 `<DSH_HOME>/state/sg-mem/library-dir.json`：重启后谓词立即可用；
 * 3. `GET /health` → `dataDir`（异步，每次提问前刷新一次即可）。
 *
 * 拿到的路径会本地 `mkdir -p`：客户端与服务端不同机时，这个目录只当会话 cwd 用，
 * 真正的记忆读写全部走 REST。
 */
import { readFileSync } from 'node:fs'
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { dshHome, messageOf, normalizeDir, resolveLibraryPath } from './config.js'

/** 服务端没报告目录时的本地兜底（仅当服务端路径在本机建不出来时使用）。 */
export const FALLBACK_DIR = '$DSH_HOME/decision-library'

/** 缓存文件版本。 */
export const CACHE_VERSION = 1

/** 进程内当前值：`{ path, source, at }` 或 null。 */
let current = null

/** 磁盘缓存是否已经读过（避免每次调用都读盘）。 */
let diskLoaded = false

/**
 * 磁盘缓存路径。
 * @param env - 环境变量表。
 * @returns 绝对路径。
 */
export function cachePath(env = process.env) {
  return join(dshHome(env), 'state', 'sg-mem', 'library-dir.json')
}

/**
 * 读磁盘缓存（同步、只读一次）。
 * @param env - 环境变量表。
 * @returns 缓存的目录或 null。
 */
export function readCachedLibraryDir(env = process.env) {
  if (diskLoaded && current !== null) return current.path
  diskLoaded = true
  if (current !== null) return current.path
  try {
    const parsed = JSON.parse(readFileSync(cachePath(env), 'utf8'))
    const path = typeof parsed?.path === 'string' && parsed.path !== '' ? parsed.path : null
    if (path !== null) current = { path, source: 'cache', at: Number(parsed?.at) || 0 }
    return path
  } catch {
    return null
  }
}

/**
 * 同步取当前记忆库目录（谓词 / 捕获判断用；没有就 null）。
 * @param env - 环境变量表。
 * @returns 目录或 null。
 */
export function syncLibraryDir(env = process.env) {
  if (current !== null) return current.path
  return readCachedLibraryDir(env)
}

/**
 * 记下解析结果（内存 + 磁盘缓存，磁盘写失败不影响功能）。
 * @param path - 目录绝对路径。
 * @param source - `health` / `fallback` / `cache`。
 * @param env - 环境变量表。
 */
export async function rememberLibraryDir(path, source = 'health', env = process.env) {
  const normalized = normalizeDir(path)
  current = { path: normalized, source, at: Date.now() }
  try {
    const file = cachePath(env)
    await mkdir(dirname(file), { recursive: true })
    const temporary = `${file}.tmp`
    await writeFile(temporary, `${JSON.stringify({ version: CACHE_VERSION, path: normalized, source, at: current.at }, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
  } catch {
    /* 缓存写不进去只是慢一点：下次仍会走 /health */
  }
  return normalized
}

/**
 * 清空进程内状态（探针用）。
 */
export function resetLibraryDirCache() {
  current = null
  diskLoaded = false
}

/**
 * 解析记忆库目录：`/health.dataDir` → 本地建目录；失败再退回本地兜底目录。
 * 失败**不抛**，返回 `{ ok:false, message }`，调用方原样回给宿主 Agent。
 * @param options - `proxy`、`overrides`（工作区的服务地址/身份）、`env`。
 * @returns `{ ok:true, path, source }` 或 `{ ok:false, message }`。
 */
export async function resolveLibraryDir(options) {
  const proxy = options.proxy
  const overrides = options.overrides ?? {}
  const env = options.env ?? process.env
  let reported = null
  let reason = ''
  if (proxy !== undefined) {
    try {
      const info = await proxy.health(overrides)
      if (typeof info?.dataDir === 'string' && info.dataDir.trim() !== '') reported = info.dataDir.trim()
      else reason = '服务端 /health 没有返回 dataDir'
    } catch (error) {
      reason = messageOf(error)
    }
  } else {
    reason = '没有可用的服务代理'
  }
  if (reported !== null) {
    const local = await resolveLibraryPath(reported, { env, cwd: '/' })
    if (local.ok) {
      const path = await rememberLibraryDir(local.path, 'health', env)
      return { ok: true, path, source: 'health', serverDir: reported }
    }
    reason = `${local.message}（服务端目录 ${reported} 在本机不可用）`
  }
  const fallback = await resolveLibraryPath(FALLBACK_DIR, { env })
  if (fallback.ok) {
    const path = await rememberLibraryDir(fallback.path, 'fallback', env)
    return { ok: true, path, source: 'fallback', note: reason === '' ? undefined : `已退回本地目录：${reason}` }
  }
  return { ok: false, message: `无法确定记忆库目录：${reason}；本地兜底也不可用：${fallback.message}` }
}

/**
 * 读服务端回报的记忆库目录（只读，不建目录；设置页展示用）。
 * @param proxy - 代理。
 * @param overrides - 覆盖。
 * @returns 目录字符串或 null。
 */
export async function peekServerLibraryDir(proxy, overrides = {}) {
  try {
    const info = await proxy.health(overrides)
    return typeof info?.dataDir === 'string' && info.dataDir.trim() !== '' ? info.dataDir.trim() : null
  } catch {
    return null
  }
}

/**
 * 读磁盘缓存里的原始记录（探针用）。
 * @param env - 环境变量表。
 * @returns 解析后的 JSON 或 null。
 */
export async function readCacheFile(env = process.env) {
  try {
    return JSON.parse(await readFile(cachePath(env), 'utf8'))
  } catch {
    return null
  }
}
