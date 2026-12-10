/**
 * @module lib/config
 *
 * 决策库路径的解析：**每次现读配置**（不缓存路径字符串），因为「设置 → 决策库」
 * 面板改完 `libraryPath` 后要立刻生效（volatile 字段由 loader 提交进运行中的引用）。
 *
 * 两条入口：
 * - `resolveLibraryPath()`：异步，`mkdir -p` + `realpath`，给真正要开会话 / 写文件的
 *   地方用 —— 拿到的 canonical 路径就是决策会话的 `meta.cwd`。
 * - `expandLibraryPath()` / `sameDirectory()`：纯同步，给工具可见性谓词 `when` 用。
 *   谓词是声明期判定，不能 await；它需要的是「和会话 cwd 比是不是同一个目录」，
 *   不需要真的把目录建出来。
 *
 * 展开顺序：`$DSH_HOME` / `${DSH_HOME}` → `~` → 相对路径按 `process.cwd()` 解析。
 */
import { mkdir, realpath } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** 配置缺省值：`$DSH_HOME/decision-library`（沿用旧名，实际就是记忆库目录）。 */
export const DEFAULT_LIBRARY_PATH = '$DSH_HOME/decision-library'

/**
 * 当前生效的记忆库路径原始值：优先新字段 `memoryPath`，其次兼容旧字段 `libraryPath`。
 * @param config - volatile 配置。
 * @returns 原始路径字符串。
 */
export function configuredLibraryPath(config) {
  const memoryPath = config?.memoryPath?.get?.()
  if (typeof memoryPath === 'string' && memoryPath.trim() !== '') return memoryPath.trim()
  const legacy = config?.libraryPath?.get?.()
  if (typeof legacy === 'string' && legacy.trim() !== '') return legacy.trim()
  return DEFAULT_LIBRARY_PATH
}

/**
 * 同步展开记忆库路径（`when` 谓词用；失败返回 null）。
 * @param config - volatile 配置。
 * @returns 绝对路径或 null。
 */
export function syncLibraryPath(config) {
  try {
    return expandLibraryPath(configuredLibraryPath(config))
  } catch {
    return null
  }
}

/**
 * DSH 数据根：显式 `$DSH_HOME` 优先，空白视作没有，否则 `~/.dsh`。
 * 与 `@deepseek-ai/dsh-home-paths` 的解析规则一致（本包不 import 它，见 README 的依赖说明）。
 * @param env - 环境变量表（探针注入用）。
 * @returns 数据根绝对路径。
 */
export function dshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dsh')
}

/**
 * 把用户写的路径展开成绝对路径（只做字符串处理，不碰文件系统）。
 * @param raw - 配置值或面板输入值。
 * @param env - 环境变量表。
 * @param cwd - 相对路径的基准目录。
 * @returns 绝对路径（可能带尾分隔符，交给 {@link normalizeDir}）。
 */
export function expandLibraryPath(raw, env = process.env, cwd = process.cwd()) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('配置项 memoryPath/libraryPath 为空：请在「设置 → 简单记忆」里填写记忆库目录')
  }
  let text = raw.trim()
  const home = dshHome(env)
  text = text.replace(/\$\{DSH_HOME\}/gu, home).replace(/\$DSH_HOME/gu, home)
  if (text === '~') text = homedir()
  else if (text.startsWith('~/')) text = join(homedir(), text.slice(2))
  return isAbsolute(text) ? normalizeDir(resolve(text)) : normalizeDir(resolve(cwd, text))
}

/**
 * 去掉尾部分隔符；`/` 本身保留。
 * @param path - 路径。
 * @returns 规范化后的路径。
 */
export function normalizeDir(path) {
  if (typeof path !== 'string') return ''
  const trimmed = path.trim().replace(/[\\/]+$/u, '')
  return trimmed === '' ? '/' : trimmed
}

/**
 * 两个路径是否指同一个目录。先按字符串比，不同再尝试 `realpath`（符号链接、`..`
 * 之后仍算同一个目录）；`realpath` 失败（目录还不存在）就只认字符串结果。
 * @param a - 左路径（通常是会话 `header.cwd`）。
 * @param b - 右路径（通常是配置里的决策库路径）。
 * @returns 是否同一目录。
 */
export function sameDirectory(a, b) {
  const left = normalizeDir(typeof a === 'string' ? a : '')
  const right = normalizeDir(typeof b === 'string' ? b : '')
  if (left === '' || right === '') return false
  if (left === right) return true
  try {
    return normalizeDir(realpathSync(left)) === normalizeDir(realpathSync(right))
  } catch {
    return false
  }
}

/**
 * 解析决策库路径并保证目录存在（`mkdir -p` 之后取 canonical 路径）。
 * 失败**不抛**，返回 `{ ok:false, message }`，调用方据此把原因原样回给宿主 Agent ——
 * 绝不在一个不可用的目录里开决策会话。
 * @param raw - 配置值。
 * @param options - `env` / `cwd` 注入（探针用）。
 * @returns `{ ok:true, path }` 或 `{ ok:false, message }`。
 */
export async function resolveLibraryPath(raw, options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  let expanded
  try {
    expanded = expandLibraryPath(raw, env, cwd)
  } catch (error) {
    return { ok: false, message: messageOf(error) }
  }
  try {
    await mkdir(expanded, { recursive: true })
    return { ok: true, path: normalizeDir(await realpath(expanded)) }
  } catch (error) {
    return {
      ok: false,
      message: `记忆库目录不可用：${expanded}（${messageOf(error)}）。可在「设置 → 简单记忆」里换一个路径。`
    }
  }
}

/**
 * 调用方会话的钥匙：`header.cwd` 的 canonical 形式。
 * `cwd` 缺失时返回 null（调用方据此拒绝提问，而不是落到一个默认目录里）。
 * @param cwd - `agent.session.header.cwd`。
 * @returns 规范化绝对路径，或 null。
 */
export async function callerKeyOf(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return null
  const normalized = normalizeDir(cwd)
  try {
    return normalizeDir(await realpath(normalized))
  } catch {
    return normalized
  }
}

/**
 * 错误对象转一行文本。
 * @param error - 任意抛出的值。
 * @returns 文本。
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
