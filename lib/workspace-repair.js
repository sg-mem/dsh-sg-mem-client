/**
 * @module lib/workspace-repair
 *
 * **显式修复**当前工作区 `.ag-mem` 配置（右栏面板「一键修复」按钮）。
 *
 * 只做「按规格能确定该怎么改」的清理，不猜用户意图：
 * - 废弃/未知键（`version`、`memory`、`server.token` 等）删除；能等价搬迁的顺手迁：
 *   `server.token` / `user_token` / `apiKey` → `server.api_key`，
 *   `server.space_id` / `spaceId` → `server.space`，`recall.project_id` → `project.id`；
 * - 可提交文件 `.ag-mem/config.json` 里的 `server.*` 一律删除；本地层还没有连接组时，
 *   把整组迁移到 `.ag-mem/config.local.json`（本地层已有 `server.url` 时保留本地连接，不覆盖）；
 * - 类型/范围不合法的已知字段删除（回落到默认值），让读路径的告警消失；
 * - `.ag-mem/.gitignore` 不存在或不是白名单时写入白名单；
 * - 非法 JSON、顶层不是对象、`.ag-mem` 不存在时**拒绝**并报错，不覆盖文件。
 *
 * 边界：
 * - 与 `lib/workspace-config.js` 的 `normalizeConfig` 规则保持同一份规格（零兼容 D5、
 *   可提交文件不决定连接 W1、连接整组 D10）；它报警告，这里把能修的修掉；
 * - 只在用户显式点「一键修复」时写盘，运行期不自动写；
 * - 只处理当前工作区的两层文件，不碰全局配置、不碰服务端记忆数据；
 * - 不把密钥回给调用方：只回「改了什么」，不回键值。
 */
import {
  chmodSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

import { GITIGNORE_TEXT, isWhitelist } from './init.js'
import { LOCAL_FILE, SCOPE_MODES, WORKSPACE_FILE } from './workspace-config.js'
import { MAX_WRITE_BYTES, resolveWriteTarget } from './workspace-write.js'

/** 会被丢掉的危险键（原型污染防护）。 */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 层标签（与 workspace-config 的告警文案一致）。 */
const CONFIG_LABEL = '.ag-mem/config.json'
const LOCAL_LABEL = '.ag-mem/config.local.json'

/**
 * 是否是普通 JSON 对象。
 * @param value - 任意值。
 * @returns 是否对象（非 null、非数组）。
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把嵌套段落的清理结果放进输出（空段落不写）。
 * @param out - 输出对象。
 * @param section - 段落名。
 * @param value - 清理后的段落（可能有键）。
 */
function putSection(out, section, value) {
  if (isObject(value) && Object.keys(value).length > 0) out[section] = value
}

/**
 * 清理 `project` 段。
 * @param value - 原值。
 * @param log - 变更记录器。
 * @returns 清理后的段落（没有有效键返回 `undefined`）。
 */
function cleanProject(value, log) {
  if (value === null) return undefined
  if (!isObject(value)) {
    log('删除 project（应为对象）')
    return undefined
  }
  const out = {}
  for (const [key, raw] of Object.entries(value)) {
    if (PROTOTYPE_KEYS.has(key)) {
      log(`删除危险键 project.${key}`)
    } else if (key === 'id') {
      if (typeof raw === 'string') out.id = raw
      else if (raw !== null) log('删除 project.id（应为 string）')
    } else if (key === 'source') {
      log('删除 project.source（已移到服务端，客户端只发 project_hint）')
    } else {
      log(`删除未知键 project.${key}`)
    }
  }
  return out
}

/**
 * 清理 `machine` 段。
 * @param value - 原值。
 * @param log - 变更记录器。
 * @returns 清理后的段落。
 */
function cleanMachine(value, log) {
  if (value === null) return undefined
  if (!isObject(value)) {
    log('删除 machine（应为对象）')
    return undefined
  }
  const out = {}
  for (const [key, raw] of Object.entries(value)) {
    if (PROTOTYPE_KEYS.has(key)) {
      log(`删除危险键 machine.${key}`)
    } else if (key === 'id') {
      if (typeof raw === 'string') out.id = raw
      else if (raw !== null) log('删除 machine.id（应为 string）')
    } else {
      log(`删除未知键 machine.${key}`)
    }
  }
  return out
}

/**
 * 清理只有 `enabled` 的段落（capture）。
 * @param section - 段落名（文案用）。
 * @param value - 原值。
 * @param log - 变更记录器。
 * @returns 清理后的段落。
 */
function cleanSwitchSection(section, value, log) {
  if (value === null) return undefined
  if (!isObject(value)) {
    log(`删除 ${section}（应为对象）`)
    return undefined
  }
  const out = {}
  for (const [key, raw] of Object.entries(value)) {
    if (PROTOTYPE_KEYS.has(key)) {
      log(`删除危险键 ${section}.${key}`)
    } else if (key === 'enabled') {
      if (typeof raw === 'boolean') out.enabled = raw
      else log(`删除 ${section}.enabled（应为 boolean）`)
    } else {
      log(`删除未知键 ${section}.${key}`)
    }
  }
  return out
}

/**
 * 清理 `recall` 段，并取出可迁移的旧 `project_id`。
 * @param value - 原值。
 * @param log - 变更记录器。
 * @returns `{ section, legacyProjectId }`。
 */
function cleanRecall(value, log) {
  if (value === null) return { section: undefined, legacyProjectId: '' }
  if (!isObject(value)) {
    log('删除 recall（应为对象）')
    return { section: undefined, legacyProjectId: '' }
  }
  const out = {}
  let legacyProjectId = ''
  for (const [key, raw] of Object.entries(value)) {
    if (PROTOTYPE_KEYS.has(key)) {
      log(`删除危险键 recall.${key}`)
    } else if (key === 'enabled') {
      if (typeof raw === 'boolean') out.enabled = raw
      else log('删除 recall.enabled（应为 boolean）')
    } else if (key === 'query_prompt') {
      if (typeof raw === 'string') out.query_prompt = raw
      else if (raw !== null) log('删除 recall.query_prompt（应为 string）')
    } else if (key === 'scope_mode') {
      if (typeof raw === 'string') {
        if (SCOPE_MODES.includes(raw)) out.scope_mode = raw
        else log(`删除 recall.scope_mode（只能是 ${SCOPE_MODES.join(' / ')}）`)
      } else if (raw !== null) {
        log(`删除 recall.scope_mode（只能是 ${SCOPE_MODES.join(' / ')}）`)
      }
    } else if (key === 'project_id' || key === 'projectId') {
      if (typeof raw === 'string' && raw.trim() !== '' && legacyProjectId === '') legacyProjectId = raw
      log(`删除 recall.${key}（项目作用域改到顶层 project.id）`)
    } else if (key === 'strict') {
      log('删除 recall.strict（已由 recall.scope_mode 三档取代）')
    } else {
      log(`删除未知键 recall.${key}`)
    }
  }
  return { section: out, legacyProjectId }
}

/**
 * 清理 `soul` 段。
 * @param value - 原值。
 * @param log - 变更记录器。
 * @returns 清理后的段落。
 */
function cleanSoul(value, log) {
  if (value === null) return undefined
  if (!isObject(value)) {
    log('删除 soul（应为对象）')
    return undefined
  }
  const out = {}
  for (const [key, raw] of Object.entries(value)) {
    if (PROTOTYPE_KEYS.has(key)) {
      log(`删除危险键 soul.${key}`)
    } else if (key === 'enabled') {
      if (typeof raw === 'boolean') out.enabled = raw
      else log('删除 soul.enabled（应为 boolean）')
    } else if (key === 'layer') {
      if (raw === 'self' || raw === 'space') out.layer = raw
      else log('删除 soul.layer（应为 self 或 space）')
    } else {
      log(`删除未知键 soul.${key}`)
    }
  }
  return out
}

/**
 * 清理 `skills` 段。
 * @param value - 原值。
 * @param log - 变更记录器。
 * @returns 清理后的段落。
 */
function cleanSkills(value, log) {
  if (value === null) return undefined
  if (!isObject(value)) {
    log('删除 skills（应为对象）')
    return undefined
  }
  const out = {}
  for (const [key, raw] of Object.entries(value)) {
    if (PROTOTYPE_KEYS.has(key)) {
      log(`删除危险键 skills.${key}`)
    } else if (key === 'enabled') {
      if (typeof raw === 'boolean') out.enabled = raw
      else log('删除 skills.enabled（应为 boolean）')
    } else if (key === 'limit' || key === 'budget_chars') {
      const min = key === 'limit' ? 1 : 100
      const max = key === 'limit' ? 10 : 2000
      if (typeof raw === 'number' && Number.isInteger(raw) && raw >= min && raw <= max) out[key] = raw
      else log(`删除 skills.${key}（应为 ${min}–${max} 的整数）`)
    } else {
      log(`删除未知键 skills.${key}`)
    }
  }
  return out
}

/**
 * 清理非连接字段（`config.json` 与 `config.local.json` 共用）。
 *
 * `server` 不在这里处理：可提交文件整段剥离/迁移，私有层按连接字段清理。
 *
 * @param raw - 解析后的 JSON 对象。
 * @param label - 文件标签（变更文案用）。
 * @param changes - 变更收集器。
 * @returns 清理后的对象（不含 `server`）。
 */
function cleanBehavior(raw, label, changes) {
  const log = (text) => changes.push(`${label}：${text}`)
  const out = {}
  let legacyProjectId = ''
  for (const [key, value] of Object.entries(raw)) {
    if (PROTOTYPE_KEYS.has(key)) {
      log(`删除危险键 ${key}`)
    } else if (key === 'server') {
      // 连接字段单独处理。
    } else if (key === 'version' || key === 'memory') {
      log(`删除废弃键 ${key}`)
    } else if (key === 'enabled') {
      if (typeof value === 'boolean') out.enabled = value
      else log('删除 enabled（应为 boolean）')
    } else if (key === 'labels' || key === 'notes') {
      out[key] = value
    } else if (key === 'project') {
      putSection(out, 'project', cleanProject(value, log))
    } else if (key === 'machine') {
      putSection(out, 'machine', cleanMachine(value, log))
    } else if (key === 'capture') {
      putSection(out, 'capture', cleanSwitchSection('capture', value, log))
    } else if (key === 'recall') {
      const result = cleanRecall(value, log)
      legacyProjectId = result.legacyProjectId
      putSection(out, 'recall', result.section)
    } else if (key === 'soul') {
      putSection(out, 'soul', cleanSoul(value, log))
    } else if (key === 'skills') {
      putSection(out, 'skills', cleanSkills(value, log))
    } else {
      log(`删除未知键 ${key}`)
    }
  }
  if (legacyProjectId !== '') {
    const currentId = typeof out.project?.id === 'string' ? out.project.id.trim() : ''
    if (currentId === '') {
      out.project = { ...(out.project ?? {}), id: legacyProjectId }
      log('project.id 由 recall.project_id 迁移而来')
    }
  }
  return out
}

/**
 * 清理私有层的 `server` 段（旧字段名迁到新名，空值/未知键删除）。
 * @param value - 原值。
 * @param label - 文件标签。
 * @param changes - 变更收集器。
 * @returns 清理后的 `server` 对象（没有有效值返回 `undefined`）。
 */
function cleanLocalServer(value, label, changes) {
  if (value === undefined || value === null) return undefined
  if (!isObject(value)) {
    changes.push(`${label}：删除 server（应为对象）`)
    return undefined
  }
  const log = (text) => changes.push(`${label}：${text}`)
  const out = {}
  /** 旧键 -> 新键。 */
  const aliases = {
    token: 'api_key',
    user_token: 'api_key',
    apiKey: 'api_key',
    space_id: 'space',
    spaceId: 'space'
  }
  const fill = (canonical, raw) => {
    if (typeof raw !== 'string') {
      if (raw !== null) log(`删除 server.${canonical}（应为 string）`)
      return
    }
    if (out[canonical] === undefined || out[canonical] === '') out[canonical] = raw
  }
  for (const [key, raw] of Object.entries(value)) {
    if (PROTOTYPE_KEYS.has(key)) {
      log(`删除危险键 server.${key}`)
    } else if (key === 'url' || key === 'api_key' || key === 'space') {
      fill(key, raw)
    } else if (aliases[key] !== undefined) {
      if (typeof raw === 'string' && raw !== '' && (out[aliases[key]] === undefined || out[aliases[key]] === '')) {
        out[aliases[key]] = raw
        log(`server.${key} 改名为 server.${aliases[key]}`)
      } else if (typeof raw !== 'string' && raw !== null) {
        log(`删除 server.${key}（应为 string）`)
      }
    } else if (key === 'user_id' || key === 'userId') {
      log(`删除废弃键 server.${key}`)
    } else {
      log(`删除未知键 server.${key}`)
    }
  }
  for (const key of Object.keys(out)) {
    if (out[key] === '') delete out[key]
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 取出可提交文件里的连接字段（只取值用于迁移，随后整段删除）。
 * @param value - `config.json` 的 `server` 段。
 * @param label - 文件标签。
 * @param changes - 变更收集器。
 * @returns 迁移用的连接字段（可能为空对象）。
 */
function extractWorkspaceServer(value, label, changes) {
  if (value === undefined || value === null) return undefined
  if (!isObject(value)) {
    changes.push(`${label}：删除 server（应为对象）`)
    return undefined
  }
  const keys = Object.keys(value)
  if (keys.length > 0) {
    changes.push(`${label}：删除可提交文件里的 server.*（${keys.join(', ')}），连接只能放 .ag-mem/config.local.json`)
  }
  const pick = (...names) => {
    for (const name of names) {
      const raw = value[name]
      if (typeof raw === 'string' && raw.trim() !== '') return raw
    }
    return undefined
  }
  const out = {}
  const url = pick('url')
  const apiKey = pick('api_key', 'token', 'user_token', 'apiKey')
  const space = pick('space', 'space_id', 'spaceId')
  if (url !== undefined) out.url = url
  if (apiKey !== undefined) out.api_key = apiKey
  if (space !== undefined) out.space = space
  return out
}

/**
 * 把可提交文件里取出的连接组迁到私有层。
 *
 * 本地层已有 `server.url` 时保留本地连接（不把旧层的密钥拼到新地址上，D10）；
 * 本地层只有半套时补齐缺失的字段。
 *
 * @param localServer - 私有层清理后的 `server` 对象（原地修改）。
 * @param migrated - 从 `config.json` 取出的连接字段。
 * @param changes - 变更收集器。
 */
function mergeMigratedConnection(localServer, migrated, changes) {
  if (migrated === undefined || Object.keys(migrated).length === 0) return
  const existingUrl = typeof localServer.url === 'string' ? localServer.url.trim() : ''
  if (existingUrl !== '') {
    changes.push(`${CONFIG_LABEL}：本地层已有连接组（${LOCAL_LABEL} 的 server.url），未迁移、未覆盖`)
    return
  }
  const url = typeof migrated.url === 'string' ? migrated.url.trim() : ''
  if (url === '') {
    changes.push(`${CONFIG_LABEL}：server.* 缺少可用的 server.url，未迁移`)
    return
  }
  if (!/^https?:\/\//u.test(url)) {
    changes.push(`${CONFIG_LABEL}：server.url 不是 http/https，未迁移`)
    return
  }
  localServer.url = url
  for (const key of ['api_key', 'space']) {
    const current = localServer[key]
    if ((typeof current !== 'string' || current === '') && typeof migrated[key] === 'string' && migrated[key] !== '') {
      localServer[key] = migrated[key]
    }
  }
  changes.push(`${CONFIG_LABEL}：连接组迁移到 ${LOCAL_LABEL}（server.url / server.api_key / server.space）`)
}

/**
 * 原子写文件（同目录临时文件 + rename）。
 * @param file - 目标文件。
 * @param text - 内容。
 * @param mode - 文件权限（JSON 配置用 0o644，私有层用 0o600）。
 */
function writeTextAtomic(file, text, mode) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, { encoding: 'utf8', mode })
  renameSync(tmp, file)
  if (mode === 0o600) {
    try {
      chmodSync(file, 0o600)
    } catch {
      /* 某些文件系统不支持，忽略 */
    }
  }
}

/**
 * 读一份配置（不存在返回 `null`；坏内容直接报错，不猜）。
 * @param file - 文件路径。
 * @param label - 文件标签。
 * @returns 解析后的对象或 `null`。
 * @throws {Error} 超过体积上限 / 不是合法 JSON / 顶层不是对象。
 */
function readConfigFile(file, label) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) {
    throw new Error(`${label} 超过 ${MAX_WRITE_BYTES} 字节，无法自动修复。`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${label} 不是合法 JSON，无法自动修复；请手动修好或删除后重新初始化。`)
  }
  if (!isObject(parsed)) throw new Error(`${label} 顶层不是 JSON 对象，无法自动修复。`)
  return parsed
}

/**
 * 修复当前工作区的 `.ag-mem` 配置。
 *
 * @param options - `root`（工作区根）。
 * @returns `{ ok: true, changes, files }`：`changes` 是给人看的变更列表（不含密钥值），
 *   `files` 是实际改写的文件路径。
 * @throws {Error} `.ag-mem` 不存在 / 文件不是合法 JSON / 顶层不是对象 / 超过体积上限。
 */
export function repairWorkspaceConfig(options = {}) {
  const root = options.root ?? process.cwd()
  const target = resolveWriteTarget(root)
  const changes = []
  const files = []
  const configPath = join(target.dir, WORKSPACE_FILE)
  const localPath = join(target.dir, LOCAL_FILE)
  const gitignorePath = join(target.dir, '.gitignore')

  const configRaw = readConfigFile(configPath, CONFIG_LABEL)
  const localRaw = readConfigFile(localPath, LOCAL_LABEL)
  if (configRaw === null && localRaw === null) {
    throw new Error('没有找到 .ag-mem/config.json 或 .ag-mem/config.local.json；先初始化本项目。')
  }

  let configNext
  let migratedServer
  if (configRaw !== null) {
    configNext = cleanBehavior(configRaw, CONFIG_LABEL, changes)
    migratedServer = extractWorkspaceServer(configRaw.server, CONFIG_LABEL, changes)
  }

  let localNext
  let localServer
  if (localRaw !== null) {
    localNext = cleanBehavior(localRaw, LOCAL_LABEL, changes)
    localServer = cleanLocalServer(localRaw.server, LOCAL_LABEL, changes) ?? {}
  } else {
    localNext = {}
    localServer = {}
  }

  if (migratedServer !== undefined) mergeMigratedConnection(localServer, migratedServer, changes)
  for (const key of Object.keys(localServer)) {
    if (localServer[key] === '') delete localServer[key]
  }
  if (Object.keys(localServer).length > 0) localNext.server = localServer

  const writeIfChanged = (file, before, after, mode, label) => {
    if (before !== null && JSON.stringify(before) === JSON.stringify(after)) return
    if (before === null && (!isObject(after) || Object.keys(after).length === 0)) return
    const body = `${JSON.stringify(after, null, 2)}\n`
    if (Buffer.byteLength(body, 'utf8') > MAX_WRITE_BYTES) {
      throw new Error(`${label} 写入后超过 ${MAX_WRITE_BYTES} 字节，无法自动修复。`)
    }
    writeTextAtomic(file, body, mode)
    files.push(file)
  }
  if (configRaw !== null) writeIfChanged(configPath, configRaw, configNext, 0o644, CONFIG_LABEL)
  writeIfChanged(localPath, localRaw, localNext, 0o600, LOCAL_LABEL)

  let gitignoreText = null
  try {
    gitignoreText = readFileSync(gitignorePath, 'utf8')
  } catch {
    gitignoreText = null
  }
  if (gitignoreText === null) {
    writeTextAtomic(gitignorePath, GITIGNORE_TEXT, 0o644)
    files.push(gitignorePath)
    changes.push('.ag-mem/.gitignore：写入白名单（原文件不存在）')
  } else if (!isWhitelist(gitignoreText)) {
    writeTextAtomic(gitignorePath, GITIGNORE_TEXT, 0o644)
    files.push(gitignorePath)
    changes.push('.ag-mem/.gitignore：改写为白名单（原来不是 "*" + "!config.json"）')
  }

  return { ok: true, changes, files }
}
