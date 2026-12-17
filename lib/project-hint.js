/**
 * @module lib/project-hint
 *
 * 项目作用域的"料"（决策 D6，2026-12-13 修订：**推导在服务端**）。
 *
 * 客户端只做两件不需要判断的事：
 * 1. 读 `<root>/.git/config` 里 `[remote "origin"] url` 的**原文**；
 * 2. 取工作区根的目录名。
 *
 * 归一化（小写、非 `[a-z0-9]` 换 `-`、折叠、去首尾）、优先级链（`git_remote` >
 * `git_dir`）、以及"什么时候不推导"，**全部由服务端做**（`server/scope.py`）：
 *
 * - 一份算法，dsh / CLI / MCP / 以后的客户端都不会漂移；
 * - 归一化与服务端 `canonical_pwd` 同源，不会出现"客户端算出的 id 与服务端 scope
 *   归一方式不一致"；
 * - 客户端不发明第二套身份（"薄"的反向判据）。
 *
 * 客户端只在 `project.id` 为空时随请求发 `project_hint`，服务端推导结果通过响应里的
 * `scope` 回显（这就是"推导结果可见"）。
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

/** `.git/config` 解析缓存（按 config 路径 + mtime）。 */
const cache = new Map()

/**
 * 是否是 `$HOME` 或文件系统根（这两处永不作为工作区根、永不推导项目）。
 * @param dir - 绝对路径。
 * @returns 是则 true。
 */
export function isHomeOrRoot(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return true
  const resolved = resolve(dir.trim())
  if (resolved === '/') return true
  if (/^[a-z]:[\\/]$/iu.test(resolved)) return true
  try {
    return resolved === resolve(homedir())
  } catch {
    return false
  }
}

/**
 * 定位 `.git`（兼容 worktree：`.git` 是文件、指向 `worktrees/<name>`）。
 * @param root - 工作区根。
 * @returns `{ configPath, commonDir }` 或 null。
 */
export function gitPaths(root) {
  if (typeof root !== 'string' || root === '') return null
  const dotGit = join(root, '.git')
  let info
  try {
    info = statSync(dotGit)
  } catch {
    return null
  }
  if (info.isDirectory()) return { configPath: join(dotGit, 'config'), commonDir: dotGit }
  try {
    const match = /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, 'utf8'))
    if (match === null) return null
    const gitdir = resolve(root, match[1].trim())
    let commonDir = gitdir
    try {
      const common = readFileSync(join(gitdir, 'commondir'), 'utf8').trim()
      if (common !== '') commonDir = resolve(gitdir, common)
    } catch {
      /* 普通仓库没有 commondir */
    }
    return { configPath: join(commonDir, 'config'), commonDir }
  } catch {
    return null
  }
}

/**
 * 从 `.git/config` 文本里取 `origin` 的 url（原文，不归一化）。
 * @param text - 配置文件全文。
 * @returns url（没有则 `''`）。
 */
export function parseOriginUrl(text) {
  let inOrigin = false
  for (const rawLine of String(text).split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.startsWith('[')) {
      inOrigin = /^\[remote\s+"origin"\]$/iu.test(line)
      continue
    }
    if (!inOrigin) continue
    const match = /^url\s*=\s*(.+)$/iu.exec(line)
    if (match) return match[1].trim()
  }
  return ''
}

/**
 * 组装请求体里的 `project_hint`（只给料，不判断）。
 * @param root - 工作区根（`.ag-mem` 所在目录）。
 * @returns `{ git_remote?, git_dir? }`；不在工作区/没有 git 时返回 `{}`。
 */
export function projectHintOf(root) {
  if (typeof root !== 'string' || root.trim() === '') return {}
  const resolved = resolve(root.trim())
  // $HOME / 根目录永不推导（W7/D6 同一原则）。
  if (isHomeOrRoot(resolved)) return {}
  const hint = { git_dir: basename(resolved) }
  const paths = gitPaths(resolved)
  if (paths !== null) {
    let mtimeMs = 0
    try {
      mtimeMs = statSync(paths.configPath).mtimeMs
    } catch {
      /* 没有 config：只发 git_dir */
    }
    const key = `${paths.configPath}:${mtimeMs}`
    let url = cache.get(key)
    if (url === undefined) {
      try {
        url = parseOriginUrl(readFileSync(paths.configPath, 'utf8'))
      } catch {
        url = ''
      }
      cache.set(key, url)
    }
    if (url !== '') hint.git_remote = url
  }
  return hint
}

/**
 * 向上找最近的 git 工作区根（含 `.git` 目录或 worktree 文件）。
 * @param cwd - 起始目录。
 * @returns 绝对路径或 null。
 */
export function findGitRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return null
  let dir = resolve(cwd.trim())
  for (let depth = 0; depth < 24; depth += 1) {
    if (isHomeOrRoot(dir)) return null
    try {
      const info = statSync(join(dir, '.git'))
      if (info.isDirectory() || info.isFile()) return dir
    } catch {
      /* 这一层没有 .git，继续向上 */
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}

/**
 * 清缓存（探针用）。
 */
export function clearProjectHintCache() {
  cache.clear()
}
