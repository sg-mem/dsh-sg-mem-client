/**
 * @module lib/workspace-write
 *
 * **显式写入**工作区配置（`.ag-mem/config.json` / `.ag-mem/config.local.json`）。
 *
 * 边界（与 AGENTS.md 第 3 条一致）：
 * - **记忆数据只有服务端写**；这里写的是**客户端自己的配置**；
 * - 只在用户点「保存」/「初始化本项目」时写，运行期不自动写盘；
 * - 半套连接组（只写 `server.api_key` / `server.space` 却没有 `server.url`）允许落盘，
 *   但**读路径会忽略并告警**（D10），这里同时把告警回给调用方，别让人以为配好了；
 * - 可提交文件（`config.json`）**拒绝**写 `server.*`，连接与凭据只能进 `config.local.json`。
 *
 * 安全：
 * - `.ag-mem` 必须是 `<root>` 内的真实目录（realpath 校验，挡住符号链接逃逸）；
 * - 单文件 ≤ 64 KiB；原子写（同目录临时文件 + rename）；`config.local.json` 写 0o600；
 * - 只认识白名单里的键，其余直接报错（不悄悄写进未知字段）。
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { LOCAL_FILE, normalizeConfig, SCOPE_MODES, WORKSPACE_DIR, WORKSPACE_FILE } from './workspace-config.js'

/** 单份配置体积上限（与读路径一致）。 */
export const MAX_WRITE_BYTES = 64 * 1024

/** 写入目标：可提交文件。 */
export const TARGET_CONFIG = 'config'

/** 写入目标：私有层。 */
export const TARGET_LOCAL = 'local'

/**
 * 写入目标：行为/作用域字段自动选层。设置/清空会照顾 `.ag-mem/config.local.json`
 * 里已有的覆盖，避免「改了 config.json 但生效值被 local 顶住」。
 */
export const TARGET_AUTO = 'auto'

/** 行为/作用域字段（两个目标都能写）。 */
const COMMON_FIELDS = {
  enabled: 'boolean',
  'project.id': 'string',
  'machine.id': 'string',
  'capture.enabled': 'boolean',
  'recall.enabled': 'boolean',
  'recall.scope_mode': 'enum',
  'recall.query_prompt': 'string',
  'soul.enabled': 'boolean',
  'soul.layer': 'enum',
  'skills.enabled': 'boolean',
  'skills.limit': 'number',
  'skills.budget_chars': 'number'
}

/** 连接字段（只允许写私有层）。 */
const CONNECTION_FIELDS = {
  'server.url': 'url',
  'server.api_key': 'secret',
  'server.space': 'string'
}

/**
 * 某目标允许的字段表。
 * @param target - `config` | `local` | `auto`。
 * @returns 字段 -> 类型。
 */
function fieldsOf(target) {
  return target === TARGET_LOCAL ? { ...COMMON_FIELDS, ...CONNECTION_FIELDS } : COMMON_FIELDS
}

/**
 * 读一份 `.ag-mem` JSON（不存在/非法 JSON/顶层非对象 与现有写入器保持一致）。
 * @param file - 文件路径。
 * @returns 顶层对象（不存在时 `{}`）。
 * @throws {Error} 超过体积上限或不是合法 JSON 时。
 */
function readRawObject(file) {
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    text = ''
  }
  if (text === '') return {}
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) {
    throw new Error(`${file} 超过 ${MAX_WRITE_BYTES} 字节，拒绝改写。`)
  }
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    throw new Error(`${file} 不是合法 JSON；先修好或删掉再保存。`)
  }
}

/**
 * 某个点分键是否存在于原始对象里。
 * @param raw - 顶层对象。
 * @param path - 路径数组。
 * @returns 是否存在。
 */
function hasPath(raw, path) {
  let cursor = raw
  for (const key of path) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object' || Array.isArray(cursor)) return false
    if (!Object.hasOwn(cursor, key)) return false
    cursor = cursor[key]
  }
  return true
}

/**
 * 校验单个值。
 * @param key - 点分键。
 * @param kind - 类型。
 * @param value - 值。
 * @returns 归一化后的值。
 * @throws {Error} 类型/枚举/URL 不合法时。
 */
function checkValue(key, kind, value) {
  if (kind === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`${key} 应为 boolean。`)
    return value
  }
  if (kind === 'enum') {
    const allowed = key === 'recall.scope_mode' ? SCOPE_MODES : ['self', 'space']
    if (typeof value !== 'string' || !allowed.includes(value)) {
      throw new Error(`${key} 只能是 ${allowed.join(' / ')}。`)
    }
    return value
  }
  if (kind === 'number') {
    const range = key === 'skills.limit' ? [1, 10] : key === 'skills.budget_chars' ? [100, 2000] : [0, Number.MAX_SAFE_INTEGER]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < range[0] || value > range[1]) {
      throw new Error(`${key} 应为 ${range[0]}–${range[1]} 的整数。`)
    }
    return value
  }
  if (typeof value !== 'string') throw new Error(`${key} 应为 string。`)
  const text = value.trim()
  if (kind === 'url' && text !== '' && !/^https?:\/\//u.test(text)) {
    throw new Error(`${key} 必须以 http:// 或 https:// 开头。`)
  }
  return text
}

/**
 * 把点分键转成嵌套对象路径。
 * @param key - 点分键（`capture.enabled`）。
 * @returns 路径数组。
 */
function splitKey(key) {
  return key.split('.')
}

/**
 * 在原始 JSON 上设值（不覆盖同层其它键）。
 * @param raw - 原始对象。
 * @param path - 路径数组。
 * @param value - 值。
 */
function setPath(raw, path, value) {
  let cursor = raw
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index]
    if (cursor[key] === undefined || cursor[key] === null || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) {
      cursor[key] = {}
    }
    cursor = cursor[key]
  }
  cursor[path.at(-1)] = value
}

/**
 * 删除点分键（父对象空了也删掉，保持文件干净）。
 * @param raw - 原始对象。
 * @param path - 路径数组。
 */
function unsetPath(raw, path) {
  const stack = []
  let cursor = raw
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index]
    if (cursor[key] === undefined || cursor[key] === null || typeof cursor[key] !== 'object') return
    stack.push([cursor, key])
    cursor = cursor[key]
  }
  delete cursor[path.at(-1)]
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const [parent, key] = stack[index]
    if (Object.keys(parent[key]).length === 0) delete parent[key]
  }
}

/**
 * 校验并解析目标目录。
 * @param root - 工作区根。
 * @returns `{ root, dir, file, target }`。
 * @throws {Error} 目录不存在 / `.ag-mem` 不存在 / 符号链接逃逸时。
 */
export function resolveWriteTarget(root) {
  const absolute = resolve(root)
  let info
  try {
    info = statSync(absolute)
  } catch {
    throw new Error(`工作区目录不存在：${absolute}`)
  }
  if (!info.isDirectory()) throw new Error(`不是目录：${absolute}`)
  const dir = join(absolute, WORKSPACE_DIR)
  let realDir
  try {
    realDir = realpathSync(dir)
  } catch {
    throw new Error(`${absolute} 还没有 .ag-mem：先「初始化本项目」（或 sg-mem init）。`)
  }
  const realRoot = realpathSync(absolute)
  if (realDir !== realRoot && !realDir.startsWith(`${realRoot}/`)) {
    throw new Error(`${dir} 指向工作区之外（${realDir}），拒绝写入。`)
  }
  if (!statSync(realDir).isDirectory()) throw new Error(`${dir} 不是目录。`)
  return { root: realRoot, dir: realDir }
}

/**
 * 清除私有层（`.ag-mem/config.local.json`）的连接配置（整个 `server` 段）。
 *
 * 只动 `server`：行为开关/作用域等其它字段原样保留；文件里只剩 `server` 时直接删掉这个
 * 空文件，避免留下 `{}` 让「生效层」里多出一条空来源。文件不存在视为已清理（幂等）。
 *
 * @param options - `root`（工作区根）。
 * @returns `{ ok: true, file, cleared, deleted }`：`cleared` 表示确实删掉了 `server` 段，
 *   `deleted` 表示连文件一起删了。
 * @throws {Error} 目录/JSON 不合法，或文件超限。
 */
export function clearWorkspaceConnection(options = {}) {
  const target = resolveWriteTarget(options.root)
  const file = join(target.dir, LOCAL_FILE)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { ok: true, file, cleared: false, deleted: false }
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) {
    throw new Error(`${file} 超过 ${MAX_WRITE_BYTES} 字节，拒绝改写。`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${file} 不是合法 JSON；先修好或删掉再清理连接配置。`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} 顶层不是 JSON 对象；先修好或删掉再清理连接配置。`)
  }
  const cleared = Object.hasOwn(parsed, 'server')
  if (!cleared) return { ok: true, file, cleared: false, deleted: false }
  const next = { ...parsed }
  delete next.server
  if (Object.keys(next).length === 0) {
    unlinkSync(file)
    return { ok: true, file, cleared: true, deleted: true }
  }
  const body = `${JSON.stringify(next, null, 2)}\n`
  if (Buffer.byteLength(body, 'utf8') > MAX_WRITE_BYTES) {
    throw new Error(`写入后超过 ${MAX_WRITE_BYTES} 字节，拒绝改写。`)
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
  try {
    chmodSync(file, 0o600)
  } catch {
    /* 某些文件系统不支持，忽略 */
  }
  return { ok: true, file, cleared: true, deleted: false }
}

/**
 * 写一份工作区配置（原子写、保留未知键、写入前校验）。
 *
 * @param options - `root`（工作区根）、`target`（`config` | `local` | `auto`）、
 *   `values`（点分键 -> 值）、`unset`（点分键数组）、`create`（`.ag-mem` 不存在时是否创建）。
 *   `auto` 只用于行为/作用域字段：值写到所有已包含该键的 workspace 层（都没有则写
 *   `config.json`），空字符串与 `unset` 从 `config.json` / `config.local.json` 两层删除。
 * @returns `{ ok, file, files?, target, wrote, removed, warnings }`。
 * @throws {Error} 目录/键/值不合法，或文件超限。
 */
export function writeWorkspaceConfig(options = {}) {
  const target = options.target === TARGET_LOCAL ? TARGET_LOCAL
    : options.target === TARGET_CONFIG ? TARGET_CONFIG
      : options.target === TARGET_AUTO ? TARGET_AUTO
        : null
  if (target === null) throw new Error(`未知写入目标：${String(options.target)}（只能是 config / local / auto）。`)
  const values = options.values !== null && typeof options.values === 'object' && !Array.isArray(options.values)
    ? options.values
    : {}
  const unset = Array.isArray(options.unset) ? options.unset.filter((key) => typeof key === 'string') : []
  const fields = fieldsOf(target)
  const warnings = []
  const normalizedValues = {}
  for (const [key, value] of Object.entries(values)) {
    const kind = fields[key]
    if (kind === undefined) {
      if (Object.hasOwn(CONNECTION_FIELDS, key)) {
        throw new Error(`${key} 不能写进 .ag-mem/${WORKSPACE_FILE}（可提交文件不允许连接与凭据）；请写 .ag-mem/${LOCAL_FILE}。`)
      }
      throw new Error(`不支持写 ${key}（可写：${Object.keys(fields).join(' / ')}）。`)
    }
    normalizedValues[key] = checkValue(key, kind, value)
  }
  for (const key of unset) {
    if (fields[key] === undefined) throw new Error(`不支持删除 ${key}。`)
  }

  const target0 = resolveWriteTarget(options.root)

  // 行为/作用域字段自动选层：更新所有已经写了该键的 workspace 层；没有就写 config.json。
  // 清空（空字符串或 unset）则从两层都删掉，避免 local 里的旧覆盖让「清空」看起来失效。
  if (target === TARGET_AUTO) {
    const configFile = join(target0.dir, WORKSPACE_FILE)
    const localFile = join(target0.dir, LOCAL_FILE)
    const configRaw = readRawObject(configFile)
    const localRaw = readRawObject(localFile)
    const before = {
      config: JSON.stringify(configRaw),
      local: JSON.stringify(localRaw)
    }
    const pendingUnset = new Set(unset)
    const pendingSet = []
    for (const [key, value] of Object.entries(normalizedValues)) {
      if (pendingUnset.has(key)) continue
      if (typeof value === 'string' && value === '') {
        pendingUnset.add(key)
        continue
      }
      pendingSet.push([key, value])
    }
    const wrote = []
    const removed = []
    for (const [key, value] of pendingSet) {
      const path = splitKey(key)
      const inConfig = hasPath(configRaw, path)
      const inLocal = hasPath(localRaw, path)
      if (inLocal) {
        setPath(localRaw, path, value)
        wrote.push(key)
      }
      if (inConfig) {
        setPath(configRaw, path, value)
        wrote.push(key)
      }
      if (!inConfig && !inLocal) {
        setPath(configRaw, path, value)
        wrote.push(key)
      }
    }
    for (const key of pendingUnset) {
      const path = splitKey(key)
      const inConfig = hasPath(configRaw, path)
      const inLocal = hasPath(localRaw, path)
      if (inConfig) unsetPath(configRaw, path)
      if (inLocal) unsetPath(localRaw, path)
      if (inConfig || inLocal) removed.push(key)
    }
    const outputs = [
      { file: configFile, raw: configRaw, before: before.config, mode: 0o644, layer: 'workspace' },
      { file: localFile, raw: localRaw, before: before.local, mode: 0o600, layer: 'local' }
    ]
    const pendingWrites = []
    for (const output of outputs) {
      if (JSON.stringify(output.raw) === output.before) continue
      const body = `${JSON.stringify(output.raw, null, 2)}\n`
      if (Buffer.byteLength(body, 'utf8') > MAX_WRITE_BYTES) {
        throw new Error(`写入后超过 ${MAX_WRITE_BYTES} 字节，拒绝写入。`)
      }
      pendingWrites.push({ ...output, body })
    }
    const files = []
    for (const write of pendingWrites) {
      const tmp = `${write.file}.tmp-${process.pid}-${Date.now()}`
      writeFileSync(tmp, write.body, { encoding: 'utf8', mode: write.mode })
      renameSync(tmp, write.file)
      if (write.mode === 0o600) {
        try {
          chmodSync(write.file, 0o600)
        } catch {
          /* 某些文件系统不支持，忽略 */
        }
      }
      files.push(write.file)
      warnings.push(...normalizeConfig(write.raw, { layer: write.layer }).notes)
    }
    return {
      ok: true,
      target: TARGET_AUTO,
      file: files[0] ?? configFile,
      files,
      wrote: [...new Set(wrote)],
      removed: [...new Set(removed)],
      warnings
    }
  }

  const file = join(target0.dir, target === TARGET_LOCAL ? LOCAL_FILE : WORKSPACE_FILE)
  let raw = {}
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    text = ''
  }
  if (text !== '') {
    if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) throw new Error(`${file} 超过 ${MAX_WRITE_BYTES} 字节，拒绝改写。`)
    try {
      const parsed = JSON.parse(text)
      raw = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      throw new Error(`${file} 不是合法 JSON；先修好或删掉再保存。`)
    }
  }

  for (const [key, value] of Object.entries(normalizedValues)) setPath(raw, splitKey(key), value)
  for (const key of unset) unsetPath(raw, splitKey(key))

  // 写入前用同一套归一化跑一遍：让"半套连接组"之类的问题当场变成可读告警。
  const normalized = normalizeConfig(raw, { layer: target === TARGET_LOCAL ? 'local' : 'workspace' })
  warnings.push(...normalized.notes)
  if (target === TARGET_LOCAL) {
    const hasUrl = normalized.server.present.url === true
    const hasKey = normalized.server.present.apiKey === true
    const hasSpace = normalized.server.present.spaceId === true
    if ((hasKey || hasSpace) && !hasUrl) {
      warnings.push(
        '这层写了 server.api_key / server.space 却没有 server.url：读取时整组会被忽略（不会拿别层的地址拼）。'
        + '请把 server.url 一起写上，或删掉这两个键。'
      )
    } else if (hasUrl && !hasKey) {
      warnings.push('这层有 server.url 但没有 server.api_key：请求会不带鉴权（401）。如果这是另一台服务器，请一并填密钥。')
    }
  }

  const body = `${JSON.stringify(raw, null, 2)}\n`
  if (Buffer.byteLength(body, 'utf8') > MAX_WRITE_BYTES) throw new Error(`写入后超过 ${MAX_WRITE_BYTES} 字节，拒绝写入。`)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(tmp, body, { encoding: 'utf8', mode: target === TARGET_LOCAL ? 0o600 : 0o644 })
  renameSync(tmp, file)
  if (target === TARGET_LOCAL) {
    try {
      chmodSync(file, 0o600)
    } catch {
      /* 某些文件系统不支持，忽略 */
    }
  }
  return {
    ok: true,
    file,
    target,
    wrote: Object.keys(normalizedValues),
    removed: unset,
    warnings
  }
}
