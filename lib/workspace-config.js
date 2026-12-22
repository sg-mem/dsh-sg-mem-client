/**
 * @module lib/workspace-config
 *
 * 客户端配置层（规格见 `AiWork/客户端全局配置.md`、`AiWork/客户端工作区配置.md`）。
 *
 * 三层文件，同 schema、逐层归一化后合并（后面的覆盖前面的）：
 *
 * 1. **全局**：`${XDG_CONFIG_HOME:-~/.config}/sg-mem-client/config.json` —— 本机默认值；
 * 2. **工作区**：从会话 cwd 向上找最近的 `.ag-mem/config.json` —— **可提交**，不含连接与凭据；
 * 3. **私有层**：同目录 `.ag-mem/config.local.json` —— **不提交**，允许连接字段与凭据（D3）。
 *
 * 字段（三层同构）：
 *
 * ```json
 * {
 *   "enabled": true,
 *   "server": { "url": "http://127.0.0.1:31799", "api_key": "sgm_xxx", "space": "sp_xxx" },
 *   "project": { "id": "", "source": "git" },
 *   "machine": { "id": "" },
 *   "capture": { "enabled": true },
 *   "recall": { "enabled": true, "query_prompt": "" },
 *   "soul": { "enabled": true, "layer": "self" },
 *   "skills": { "enabled": true, "limit": 3, "budget_chars": 800 }
 * }
 * ```
 *
 * 纪律：
 * - **零兼容**（D5）：旧键 `token`/`user_token`/`space_id`/`spaceId`/`recall.project_id`、
 *   `version` 一律不认，出现即当未知键告警；不读旧目录 `~/.config/sg-mem/`；
 * - **可提交文件不能决定"发去哪"**：`.ag-mem/config.json` 里的 `server.*` 剥离 + 告警（W1）；
 * - **连接三元组整组选择，不跨层拼接**（D10）：`server.url` / `server.api_key` / `server.space`
 *   属于同一个"连接组"，从**最具体的、含 `server.url` 的那一层**整组取；缺的键取默认
 *   （地址默认、密钥空、空间空），**绝不**用别层的同名字段补。这样不会出现"B 的地址 +
 *   A 的密钥"这种把凭据发错服务器的情况；只写 api_key/space 而不写 url 的层被忽略并告警。
 * - 类型错/枚举错/未知键**不静默**：汇总进 `notes`，由调用方决定怎么显示（W6）；
 * - 读失败/坏 JSON 不抛，降级成"没有这一层"，同样进 `notes`；
 * - 工作区根**永不**是 `$HOME`、`/`（W7），否则 `~/.ag-mem` 一建所有项目就变一个工作区。
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { findGitRoot, isHomeOrRoot, projectHintOf } from './project-hint.js'

/** 控制目录名（工作区）。 */
export const WORKSPACE_DIR = '.ag-mem'

/** 全局配置目录名（XDG；产品称谓 `sg-mem-client`）。 */
export const GLOBAL_DIR = 'sg-mem-client'

/** 可提交的工作区配置文件名。 */
export const WORKSPACE_FILE = 'config.json'

/** 私有层文件名（不提交）。 */
export const LOCAL_FILE = 'config.local.json'

/** 完整 `.gitignore` 白名单内容（D8；由 `sg-mem init` 生成，运行期只校验不写）。 */
export const GITIGNORE_TEXT = '# 本目录只提交 config.json；其余一律忽略（含 config.local.json、临时/缓存文件）\n*\n!config.json\n!.gitignore\n'

/** 最多向上找几层（防异常 cwd）。 */
const MAX_DEPTH = 24

/** 单份配置体积上限（W9）。 */
const MAX_BYTES = 64 * 1024

/** 会被丢掉的危险键（原型污染防护）。 */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 顶层认识的键（其余进 notes）。 */
const TOP_KEYS = ['enabled', 'server', 'project', 'machine', 'capture', 'recall', 'soul', 'skills', 'labels', 'notes']

/** `server` 下认识的键。 */
const SERVER_KEYS = ['url', 'api_key', 'space']

/** 旧写法 -> 新写法（出现即告警，不生效）。 */
const LEGACY_SERVER_KEYS = {
  token: 'server.api_key',
  user_token: 'server.api_key',
  apiKey: 'server.api_key',
  space_id: 'server.space',
  spaceId: 'server.space',
  user_id: '（已废弃：身份由 API key 的空间授权决定）',
  userId: '（已废弃：身份由 API key 的空间授权决定）'
}

/** 召回组织策略三档（与服务端 `scope.SCOPE_MODES` / `STRATEGIES` 一致）。 */
export const SCOPE_MODES = ['workspace', 'mixed', 'full']

/** 默认召回组织策略。 */
export const DEFAULT_SCOPE_MODE = 'mixed'

/** 层标签（告警文案用）。 */
const LAYER_LABEL = {
  global: '全局配置',
  workspace: '.ag-mem/config.json',
  local: '.ag-mem/config.local.json'
}

/** path+mtime+layer 缓存（配置是少量小文件，最多 stat 一次）。 */
const cache = new Map()

/**
 * 全局配置文件路径：`${XDG_CONFIG_HOME:-~/.config}/sg-mem-client/config.json`。
 * @returns 路径（不一定存在）。
 */
export function globalConfigPath() {
  const xdg = typeof process.env.XDG_CONFIG_HOME === 'string' && process.env.XDG_CONFIG_HOME.trim() !== ''
    ? process.env.XDG_CONFIG_HOME.trim()
    : join(homedir(), '.config')
  return join(xdg, GLOBAL_DIR, WORKSPACE_FILE)
}

/**
 * stat 一个文件（不存在/不是文件返回 null）。
 * @param file - 绝对路径。
 * @returns `{ path, mtimeMs, size }` 或 null。
 */
function statFile(file) {
  try {
    const info = statSync(file)
    if (info.isFile()) return { path: file, mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    /* 没有这一层 */
  }
  return null
}

/**
 * 找全局配置（存在才算）。
 * @returns `{ path, mtimeMs, size }` 或 null。
 */
export function findGlobalConfig() {
  return statFile(globalConfigPath())
}

/**
 * 找最近的工作区根（`.ag-mem/config.json` 或 `.ag-mem/config.local.json` 任一存在）。
 * @param cwd - 会话工作目录。
 * @returns `{ root, dir, config, local }` 或 null；`root` 是项目根、`dir` 是 `.ag-mem` 目录。
 */
export function findWorkspaceRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return null
  let dir = resolve(cwd.trim())
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    // $HOME 与文件系统根永不作为工作区根（W7）。
    if (isHomeOrRoot(dir)) return null
    const controlDir = join(dir, WORKSPACE_DIR)
    const config = statFile(join(controlDir, WORKSPACE_FILE))
    const local = statFile(join(controlDir, LOCAL_FILE))
    if (config !== null || local !== null) return { root: dir, dir: controlDir, config, local }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}

/**
 * 找最近的 `.ag-mem/config.json`（保留旧签名，探针与文档在用）。
 * @param cwd - 会话工作目录。
 * @returns `{ path, mtimeMs, size }` 或 null。
 */
export function findWorkspaceConfig(cwd) {
  const found = findWorkspaceRoot(cwd)
  return found?.config ?? null
}

/**
 * 取最接近的合法键名（未知键提示用）。
 * @param name - 用户写的键。
 * @param candidates - 合法键。
 * @returns 建议文本（没有相近的返回 `''`）。
 */
function nearestKey(name, candidates) {
  const text = String(name).toLowerCase()
  let best = ''
  let bestScore = Infinity
  for (const candidate of candidates) {
    const score = distance(text, candidate.toLowerCase())
    if (score < bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return bestScore <= 2 ? best : ''
}

/**
 * 编辑距离（只用于键名提示，短字符串）。
 * @param a - 字符串 a。
 * @param b - 字符串 b。
 * @returns 编辑距离。
 */
function distance(a, b) {
  const previous = Array.from({ length: b.length + 1 }, (_value, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    let last = previous[0]
    previous[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const current = previous[j]
      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        last + (a[i - 1] === b[j - 1] ? 0 : 1)
      )
      last = current
    }
  }
  return previous[b.length]
}

/**
 * 未知键告警文本。
 * @param label - 层标签。
 * @param key - 未知键。
 * @param candidates - 同层合法键。
 * @returns 文本。
 */
function unknownNote(label, key, candidates) {
  if (key === '' || key.endsWith('.')) {
    return `${label}：发现空键名 "${key}"（多半是键名漏写了）；请写成完整键名，例如 server.space / server.url。`
  }
  const suggestion = nearestKey(key, candidates)
  return `${label}：未知键 "${key}" 已忽略${suggestion === '' ? '' : `（是不是 "${suggestion}"？）`}。`
}

/**
 * 读一个布尔值（类型不对进 notes）。
 * @param value - 原始值。
 * @param label - 层标签。
 * @param path - 键路径（文案用）。
 * @param notes - 告警收集器。
 * @returns 布尔值或 undefined。
 */
function readBool(value, label, path, notes) {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  notes.push(`${label}：${path} 应为 boolean，已忽略。`)
  return undefined
}

/**
 * 读一个整数（范围外/非整数进 notes）。
 * @param value - 原始值。
 * @param label - 层标签。
 * @param path - 键路径（文案用）。
 * @param min - 最小值。
 * @param max - 最大值。
 * @param notes - 告警收集器。
 * @returns 整数或 undefined。
 */
function readInt(value, label, path, min, max, notes) {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) return value
  notes.push(`${label}：${path} 应为 ${min}–${max} 的整数，已忽略。`)
  return undefined
}

/**
 * 读一个字符串（空串视为"没配置"）。
 * @param value - 原始值。
 * @param label - 层标签。
 * @param path - 键路径（文案用）。
 * @param notes - 告警收集器。
 * @returns 字符串或 undefined。
 */
function readString(value, label, path, notes) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value.trim() === '' ? undefined : value.trim()
  notes.push(`${label}：${path} 应为 string，已忽略。`)
  return undefined
}

/**
 * 归一化一份原始 JSON（只取认识的键；不认识的进 notes）。
 *
 * 连接字段（`server.url` / `server.api_key` / `server.space`）**不写进 `config`**：
 * 它们单独放在 `server`（`present` 记录"写了哪些键"，哪怕值是空串），
 * 由调用方按整组选择（D10），避免逐字段跨层拼接。
 *
 * @param raw - 解析后的 JSON。
 * @param options - `layer`（`global` | `workspace` | `local`）。
 * @returns `{ config, notes, server }`。
 */
export function normalizeConfig(raw, options = {}) {
  const layer = options.layer ?? 'global'
  const label = LAYER_LABEL[layer] ?? '配置'
  const config = {}
  const notes = []
  /** 本层连接字段：`present` 表示"键出现过"（含空串），`value` 是归一化后的值。 */
  const server = { present: { url: false, apiKey: false, spaceId: false }, value: {} }
  if (raw === undefined) return { config, notes, server }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    notes.push(`${label}：顶层应为 JSON 对象，已忽略整份配置。`)
    return { config, notes, server }
  }
  for (const key of Object.keys(raw)) {
    if (PROTOTYPE_KEYS.has(key)) continue
    if (!TOP_KEYS.includes(key)) notes.push(unknownNote(label, key, TOP_KEYS))
  }
  if (Object.hasOwn(raw, 'version')) {
    notes.push(`${label}：version 键已删除（新项目不需要 schema 版本号），请删掉。`)
  }
  const enabled = readBool(raw.enabled, label, 'enabled', notes)
  if (enabled !== undefined) config.enabled = enabled

  const rawServer = raw.server
  if (rawServer !== undefined && rawServer !== null) {
    if (typeof rawServer !== 'object' || Array.isArray(rawServer)) {
      notes.push(`${label}：server 应为对象，已忽略。`)
    } else if (layer === 'workspace') {
      // 可提交文件永远决定不了"发去哪"：剥离 + 告警（W1）。
      const present = Object.keys(rawServer).filter((key) => !PROTOTYPE_KEYS.has(key))
      if (present.length > 0) {
        notes.push(
          `${label}：server.*（${present.join(', ')}）在可提交文件里不生效，已剥离；`
          + '请移到 .ag-mem/config.local.json 或全局配置（密钥不要进 git）。'
        )
      }
    } else {
      for (const key of Object.keys(rawServer)) {
        if (PROTOTYPE_KEYS.has(key)) continue
        if (LEGACY_SERVER_KEYS[key] !== undefined) {
          notes.push(`${label}：server.${key} 不再支持，请改用 ${LEGACY_SERVER_KEYS[key]}。`)
        } else if (!SERVER_KEYS.includes(key)) {
          notes.push(unknownNote(label, `server.${key}`, SERVER_KEYS))
        }
      }
      const has = (key) => Object.hasOwn(rawServer, key) && !PROTOTYPE_KEYS.has(key)
      if (has('url')) {
        server.present.url = true
        const url = readString(rawServer.url, label, 'server.url', notes)
        if (url !== undefined) server.value.serverURL = url.replace(/\/+$/u, '')
      }
      if (has('api_key')) {
        server.present.apiKey = true
        const apiKey = readString(rawServer.api_key, label, 'server.api_key', notes)
        if (apiKey !== undefined) server.value.apiKey = apiKey
      }
      if (has('space')) {
        server.present.spaceId = true
        const space = readString(rawServer.space, label, 'server.space', notes)
        if (space !== undefined) server.value.spaceId = space
      }
    }
  }

  const project = raw.project
  if (project !== undefined && project !== null) {
    if (typeof project !== 'object' || Array.isArray(project)) {
      notes.push(`${label}：project 应为对象（{ "id": "...", "source": "git" }），已忽略。`)
    } else {
      for (const key of Object.keys(project)) {
        if (PROTOTYPE_KEYS.has(key)) continue
        if (key !== 'id' && key !== 'source') notes.push(unknownNote(label, `project.${key}`, ['id', 'source']))
      }
      const id = readString(project.id, label, 'project.id', notes)
      if (id !== undefined) config.projectId = id
      if (project.source !== undefined) {
        // D6 修订（2026-12-13）：推导挪到服务端，客户端不再有 project.source。
        notes.push(`${label}：project.source 已移到服务端（客户端只发 project_hint），这一项不生效，请删掉。`)
      }
    }
  }

  const machine = raw.machine
  if (machine !== undefined && machine !== null) {
    if (typeof machine !== 'object' || Array.isArray(machine)) {
      notes.push(`${label}：machine 应为对象（{ "id": "..." }），已忽略。`)
    } else {
      for (const key of Object.keys(machine)) {
        if (PROTOTYPE_KEYS.has(key)) continue
        if (key !== 'id') notes.push(unknownNote(label, `machine.${key}`, ['id']))
      }
      const id = readString(machine.id, label, 'machine.id', notes)
      if (id !== undefined) config.machineId = id
    }
  }

  const capture = raw.capture
  if (capture !== undefined && capture !== null) {
    if (typeof capture !== 'object' || Array.isArray(capture)) {
      notes.push(`${label}：capture 应为对象（{ "enabled": true }），已忽略。`)
    } else {
      for (const key of Object.keys(capture)) {
        if (PROTOTYPE_KEYS.has(key)) continue
        if (key !== 'enabled') notes.push(unknownNote(label, `capture.${key}`, ['enabled']))
      }
      const value = readBool(capture.enabled, label, 'capture.enabled', notes)
      if (value !== undefined) config.captureEnabled = value
    }
  }

  const recall = raw.recall
  if (recall !== undefined && recall !== null) {
    if (typeof recall !== 'object' || Array.isArray(recall)) {
      notes.push(`${label}：recall 应为对象（{ "enabled": true, "query_prompt": "" }），已忽略。`)
    } else {
      for (const key of Object.keys(recall)) {
        if (PROTOTYPE_KEYS.has(key)) continue
        if (key === 'project_id' || key === 'projectId') {
          notes.push(`${label}：recall.${key} 不再支持，项目作用域改到顶层 project.id（D4）。`)
        } else if (key === 'strict') {
          notes.push(`${label}：recall.strict 已由 recall.scope_mode 三档取代（workspace/prefer/all）。`)
        } else if (key !== 'enabled' && key !== 'query_prompt' && key !== 'scope_mode') {
          notes.push(unknownNote(label, `recall.${key}`, ['enabled', 'query_prompt', 'scope_mode']))
        }
      }
      const value = readBool(recall.enabled, label, 'recall.enabled', notes)
      if (value !== undefined) config.recallEnabled = value
      const prompt = readString(recall.query_prompt, label, 'recall.query_prompt', notes)
      if (prompt !== undefined) config.recallQueryPrompt = prompt
      const scopeMode = readString(recall.scope_mode, label, 'recall.scope_mode', notes)
      if (scopeMode !== undefined) {
        if (SCOPE_MODES.includes(scopeMode)) config.recallScopeMode = scopeMode
        else notes.push(`${label}：recall.scope_mode 只能是 ${SCOPE_MODES.join(' / ')}，已忽略。`)
      }
    }
  }

  const soul = raw.soul
  if (soul !== undefined && soul !== null) {
    if (typeof soul !== 'object' || Array.isArray(soul)) {
      notes.push(`${label}：soul 应为对象（{ "enabled": true, "layer": "self" }），已忽略。`)
    } else {
      for (const key of Object.keys(soul)) {
        if (PROTOTYPE_KEYS.has(key)) continue
        if (key !== 'enabled' && key !== 'layer') notes.push(unknownNote(label, `soul.${key}`, ['enabled', 'layer']))
      }
      const enabledValue = readBool(soul.enabled, label, 'soul.enabled', notes)
      if (enabledValue !== undefined) config.soulEnabled = enabledValue
      if (soul.layer !== undefined) {
        if (soul.layer === 'self' || soul.layer === 'space') config.soulLayer = soul.layer
        else notes.push(`${label}：soul.layer 应为 self 或 space，已忽略。`)
      }
    }
  }

  const skills = raw.skills
  if (skills !== undefined && skills !== null) {
    if (typeof skills !== 'object' || Array.isArray(skills)) {
      notes.push(`${label}：skills 应为对象（{ "enabled": true, "limit": 3, "budget_chars": 800 }），已忽略。`)
    } else {
      for (const key of Object.keys(skills)) {
        if (PROTOTYPE_KEYS.has(key)) continue
        if (key !== 'enabled' && key !== 'limit' && key !== 'budget_chars') {
          notes.push(unknownNote(label, `skills.${key}`, ['enabled', 'limit', 'budget_chars']))
        }
      }
      const enabledValue = readBool(skills.enabled, label, 'skills.enabled', notes)
      if (enabledValue !== undefined) config.skillsEnabled = enabledValue
      const limit = readInt(skills.limit, label, 'skills.limit', 1, 10, notes)
      if (limit !== undefined) config.skillsLimit = limit
      const budget = readInt(skills.budget_chars, label, 'skills.budget_chars', 100, 2000, notes)
      if (budget !== undefined) config.skillsBudgetChars = budget
    }
  }
  return { config, notes, server }
}

/**
 * 从若干层里选出一个**完整连接组**（D10）。
 *
 * 规则（按 `layers` 给出的顺序，最具体在前）：
 * 1. 跳过没有 `.ag-mem` 文件的层、没有 `server.*` 的层；
 * 2. 有 `server.url` 的层整组生效：缺 `server.api_key` / `server.space` 取空串，
 *    **不向更宽的层回落**（否则会把 A 的密钥发给 B）；
 * 3. 只有 `server.api_key` / `server.space` 却没有 `server.url` 的层被忽略并告警
 *    —— 只写半个连接组是配置错误，不是"继承上一层"。
 *
 * @param layers - 读层结果数组（`{ layer, path, server }`）。
 * @param notes - 告警收集器。
 * @returns `{ baseURL, apiKey, spaceId, source, path }` 或 null（= 没有任何文件层连接，
 *   由面板配置兜底）。
 */
function resolveConnection(layers, notes) {
  for (const layer of layers) {
    if (layer.path === null) continue
    const present = layer.server?.present ?? {}
    const any = present.url === true || present.apiKey === true || present.spaceId === true
    if (!any) continue
    const label = LAYER_LABEL[layer.layer] ?? layer.layer
    if (present.url !== true) {
      notes.push(
        `${label}：连接字段必须与 server.url 写在同一层（整组选择，不跨层拼接）；`
        + `本层的 server.api_key / server.space 已忽略。要连另一台服务器，请把 server.url 一起写上。`
      )
      continue
    }
    const baseURL = layer.server?.value?.serverURL
    if (typeof baseURL !== 'string' || baseURL === '') {
      notes.push(`${label}：server.url 为空，不能作为连接组；本层连接字段已忽略。`)
      continue
    }
    return {
      baseURL,
      apiKey: typeof layer.server.value.apiKey === 'string' ? layer.server.value.apiKey : '',
      spaceId: typeof layer.server.value.spaceId === 'string' ? layer.server.value.spaceId : '',
      source: layer.layer,
      path: layer.path
    }
  }
  return null
}

/**
 * 把 `loadClientConfig()` 的结果转成代理请求选项：
 * 有文件层连接组就**整组**带上（密钥/空间为空也带着，表示"这一层没配、不要回落"），
 * 没有就让代理用面板配置。
 * @param loaded - `loadClientConfig()` / `loadWorkspaceConfig()` 的结果。
 * @returns `{ connection }` 或 `{}`。
 */
export function requestOptionsOf(loaded) {
  const connection = loaded?.connection
  if (connection === undefined || connection === null) return {}
  return { connection }
}

/**
 * 读一层配置（带 mtime 缓存）。
 * @param found - `{ path, mtimeMs, size }` 或 null。
 * @param layer - 层名。
 * @returns `{ layer, ok, path, config, notes, server }`。
 */
function readLayer(found, layer) {
  const empty = { present: { url: false, apiKey: false, spaceId: false }, value: {} }
  if (found === null) return { layer, ok: false, path: null, config: {}, notes: [], server: empty }
  const key = `${found.path}:${found.mtimeMs}:${layer}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  let result
  if (found.size > MAX_BYTES) {
    result = {
      layer,
      ok: false,
      path: found.path,
      config: {},
      notes: [`${LAYER_LABEL[layer]}：文件超过 ${MAX_BYTES} 字节（${found.size}），已忽略。`],
      server: empty
    }
  } else {
    try {
      const raw = JSON.parse(readFileSync(found.path, 'utf8'))
      const normalized = normalizeConfig(raw, { layer })
      result = {
        layer,
        ok: true,
        path: found.path,
        config: normalized.config,
        notes: normalized.notes,
        server: normalized.server
      }
    } catch (error) {
      result = {
        layer,
        ok: false,
        path: found.path,
        config: {},
        notes: [`${found.path} 读取失败：${error instanceof Error ? error.message : String(error)}`],
        server: empty
      }
    }
  }
  cache.set(key, result)
  return result
}

/**
 * 校验 `.ag-mem/.gitignore` 白名单（D8：运行期只检查、不写盘）。
 * @param dir - `.ag-mem` 目录。
 * @returns 告警数组（空 = 没问题）。
 */
function gitignoreNotes(dir) {
  const file = join(dir, '.gitignore')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return [`${dir}/.gitignore 不存在：缺少白名单，config.local.json 可能被提交。跑 sg-mem init 生成。`]
  }
  const hasStar = text.split(/\r?\n/u).some((line) => line.trim() === '*')
  const hasAllow = text.split(/\r?\n/u).some((line) => line.trim() === '!config.json')
  if (!hasStar || !hasAllow) {
    return [`${dir}/.gitignore 不是白名单（需要 "*" 与 "!config.json" 两行），config.local.json 可能被提交。跑 sg-mem init 或手工修正。`]
  }
  return []
}

/**
 * 读取**合并后**的客户端配置：全局 < `.ag-mem/config.json` < `.ag-mem/config.local.json`。
 *
 * 非连接字段逐键合并；连接字段（`server.*`）按 {@link resolveConnection} **整组**选择，
 * 结果单独放在 `connection` 里（`null` = 没有文件层连接，交给面板配置）。
 *
 * @param cwd - 会话工作目录。
 * @returns `{ ok, root, paths, config, connection, localServer, sources, notes }`。
 */
export function loadClientConfig(cwd) {
  const global = readLayer(findGlobalConfig(), 'global')
  const found = findWorkspaceRoot(cwd)
  const workspace = readLayer(found?.config ?? null, 'workspace')
  const local = readLayer(found?.local ?? null, 'local')
  const config = { ...global.config, ...workspace.config, ...local.config }
  const sources = []
  for (const layer of [global, workspace, local]) {
    if (layer.path !== null) sources.push(`${layer.layer}:${layer.path}`)
  }
  const notes = [...global.notes, ...workspace.notes, ...local.notes]
  if (found !== null) notes.push(...gitignoreNotes(found.dir))
  // 最具体在前：local > workspace > global（global 文件是全机默认）。
  const connection = resolveConnection([local, workspace, global], notes)
  // 私有层有没有真正的连接值（哪怕只有半套）：面板据此决定是否默认展示连接输入框。
  // 只看归一化后的值，空串/空白不算数据（`init --with-local` 的空骨架视为"没有连接配置"）。
  const localServerValues = local.server?.value ?? {}
  const localServer = {
    configured: Object.keys(localServerValues).length > 0,
    hasApiKey: typeof localServerValues.apiKey === 'string' && localServerValues.apiKey !== ''
  }
  return {
    ok: global.ok || workspace.ok || local.ok,
    root: found?.root ?? null,
    paths: { global: global.path, workspace: workspace.path, local: local.path },
    config,
    connection,
    localServer,
    sources,
    notes
  }
}

/**
 * 只读工作区那两层（不含全局）。探针与外部调试用；运行期一律用 {@link loadClientConfig}。
 * @param cwd - 会话工作目录。
 * @returns `{ ok, root, path, config, connection, notes }`。
 */
export function loadWorkspaceConfig(cwd) {
  const found = findWorkspaceRoot(cwd)
  const workspace = readLayer(found?.config ?? null, 'workspace')
  const local = readLayer(found?.local ?? null, 'local')
  const notes = [...workspace.notes, ...local.notes]
  if (found !== null) notes.push(...gitignoreNotes(found.dir))
  const connection = resolveConnection([local, workspace], notes)
  return {
    ok: workspace.ok || local.ok,
    root: found?.root ?? null,
    path: workspace.path ?? local.path,
    config: { ...workspace.config, ...local.config },
    connection,
    notes
  }
}

/**
 * 检测项目根：优先 `.ag-mem` 工作区根，其次向上找 `.git`。
 * @param {string} cwd - 会话 cwd。
 * @param {string|null|undefined} agMemRoot - `findWorkspaceRoot()` 返回的 `root`。
 * @returns {string|null} 项目根绝对路径。
 */
export function detectProjectRoot(cwd, agMemRoot) {
  if (typeof agMemRoot === 'string' && agMemRoot !== '') return agMemRoot
  return findGitRoot(cwd)
}

function safeCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return ''
  const resolved = resolve(cwd.trim())
  return isHomeOrRoot(resolved) ? '' : resolved
}

/**
 * 解析本次请求的工作区/项目作用域上下文（recall/capture 共用）。
 *
 * 硬规则：每次 recall/capture 都必须有可解析的 `project_id`。
 * - 显式 `project.id` 优先；
 * - 否则在项目根（`.ag-mem` 或 git）上发送 `pwd + project_hint`，由服务端推导 `project_id`；
 * - 确认不在任何工作区时，发送 `project_id="global"`。
 *
 * @param {object} options - `cwd`、`root`（.ag-mem 根）、`config`、`pluginConfig`。
 * @returns {{kind:'project'|'global',projectId:string,projectHint:object,pwd:string,server:string}}
 */
export function resolveWorkspaceContext(options = {}) {
  const config = options.config ?? {}
  const pluginConfig = options.pluginConfig ?? {}
  const cwd = typeof options.cwd === 'string' ? options.cwd : ''
  const agMemRoot = typeof options.root === 'string' && options.root !== '' ? options.root : null
  const machine = resolveMachineId(config, { fallback: pluginConfig.machineId })
  const explicit = resolveProjectId(config, { fallback: pluginConfig.projectId })
  const projectRoot = detectProjectRoot(cwd, agMemRoot)

  if (explicit.id !== '') {
    const pwd = projectRoot ?? safeCwd(cwd)
    return {
      kind: 'project',
      projectId: explicit.id,
      projectHint: {},
      pwd,
      server: machine.id
    }
  }

  if (projectRoot) {
    const hint = projectHintOf(projectRoot)
    return {
      kind: 'project',
      projectId: '',
      projectHint: hint,
      pwd: projectRoot,
      server: machine.id
    }
  }

  return {
    kind: 'global',
    projectId: 'global',
    projectHint: {},
    pwd: '',
    server: machine.id
  }
}

/**
 * 解析生效的 `project.id`：文件层显式值 > 面板 `projectId` > `''`（交给服务端推导）。
 *
 * **不做本地推导**（D6 修订）：留空时客户端只发 `project_hint`（git 身份原文），
 * 由服务端归一并决定最终 `project_id`，响应里的 `scope` 回显结果。
 *
 * @param config - 合并后的配置。
 * @param options - `fallback`（面板 `projectId`）。
 * @returns `{ id, via }`；`via` 是 `project.id`/`panel`/`server`。
 */
export function resolveProjectId(config, options = {}) {
  const explicit = typeof config?.projectId === 'string' ? config.projectId.trim() : ''
  if (explicit !== '') return { id: explicit, via: 'project.id' }
  const fallback = typeof options.fallback === 'string' ? options.fallback.trim() : ''
  if (fallback !== '') return { id: fallback, via: 'panel' }
  return { id: '', via: 'server' }
}

/**
 * 本机标识（`server` 作用域）：工作区 `machine.id` > 面板 > `os.hostname()`。
 * @param config - 合并后的配置。
 * @param options - `fallback`（面板 `machineId`）。
 * @returns `{ id, via }`。
 */
export function resolveMachineId(config, options = {}) {
  const explicit = typeof config?.machineId === 'string' ? config.machineId.trim() : ''
  if (explicit !== '') return { id: explicit, via: 'machine.id' }
  const fallback = typeof options.fallback === 'string' ? options.fallback.trim() : ''
  if (fallback !== '') return { id: fallback, via: 'panel' }
  try {
    const value = hostname()
    return { id: typeof value === 'string' ? value.trim() : '', via: 'hostname' }
  } catch {
    return { id: '', via: 'none' }
  }
}

/**
 * 清缓存（探针用）。
 */
export function clearWorkspaceConfigCache() {
  cache.clear()
}
