/**
 * @module lib/recall
 *
 * 会话开始自动召回：在每个会话（顶层会话，不含 subagent）的**第一轮第一步**，
 * 分别、独立地拉取三块上下文，任何一块失败都不影响另外两块：
 *
 * - **记忆**：`POST /api/v1/memory/recall`（只取记忆，`includeSoul/includeSkills` 固定 false），
 *   注入为 `sg-mem-recall` 消息；
 * - **人物画像**：`POST /api/v1/memory/soul`（读 SOUL.md），注入为 `sg-mem-soul` 消息；
 * - **技能摘要**：有检索词走 `POST /api/v1/skills/search`，否则 `POST /api/v1/skills/list`，
 *   客户端按 `skills.limit` / `skills.budget_chars` 拼成摘要块，注入为 `sg-mem-skill` 消息。
 *
 * 三块各由独立开关控制（工作区层优先，插件层兜底），都在调用时现读：
 * `recall.enabled`（记忆）/ `soul.enabled`（画像）/ `skills.enabled`（技能摘要）；
 * 总开关 `enabled:false` 时三块一起跳过（工具仍可用）。
 *
 * 契约（服务端 `docs/client-api.md` §3.9 / §3.10 / §3.11）：
 * - **每个 recall 都必须有可解析的 `project_id`**：显式 `project.id` 直接传；
 *   无显式 id 但在项目根（`.ag-mem` 或 git）内时传 `pwd + project_hint`，由服务端推导（D6）；
 *   确认不在任何工作区时传 `project_id="global"`（不发裸 server-only recall）；
 * - `pwd` 是**项目根**（优先 `.ag-mem` 根，其次 git 根）；`server` 是本机标识（`machine.id`，G7）；
 * - 检索词 `query` 由 `recall.query_prompt` 渲染（D7，见 `lib/query-prompt.js`），
 *   同时作为技能检索的检索词（为空时技能按最近更新列表取）；
 * - 召回不调 LLM，失败只 warn（60s 节流），不阻断本轮；
 * - 每个会话只注入一次（进程内按会话 id 去重，重启/resume 后重新注入一次）。
 *
 * 注入点选 `agent/pre-step` 而不是系统提示：
 * - 系统提示在每次装配时同步求值，拿不到异步召回结果；
 * - `agent/pre-step` 是 await 型 waterfall，插入的 user 消息会随本轮一起落进会话日志，
 *   刷新/续跑后模型仍能看到。
 *
 * 消息来源标记（`source.kind`）是本插件自己的命名空间，DSH 的 `MessageSourceMap` 是
 * merge-extensible 的，未知 kind 由消费方按 opaque 内容呈现：
 * - `sg-mem-recall` + `form: 'recall'`：记忆召回片段；
 * - `sg-mem-soul` + `form: 'instructions'`：人物画像（语气/价值观/默认行为偏好）；
 * - `sg-mem-skill` + `form: 'instructions'`：已发布技能摘要（正文按需用 `skill_read` 读取）。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'

import { renderQueryPrompt } from './query-prompt.js'
import {
  DEFAULT_SCOPE_MODE,
  detectProjectRoot,
  loadClientConfig,
  requestOptionsOf,
  resolveWorkspaceContext
} from './workspace-config.js'

/** 召回片段的来源 kind。 */
export const RECALL_SOURCE = 'sg-mem-recall'

/** 人物画像的来源 kind。 */
export const SOUL_SOURCE = 'sg-mem-soul'

/** 可用技能摘要的来源 kind。 */
export const SKILL_SOURCE = 'sg-mem-skill'

/** 默认召回条数（服务端 1–30）。 */
export const RECALL_LIMIT = 8

/** 默认 text 预算字符数（服务端 200–10000）。 */
export const RECALL_MAX_CHARS = 3000

/** 默认技能摘要条数（服务端 1–10）。 */
export const DEFAULT_SKILLS_LIMIT = 3

/** 默认技能摘要块预算字符数（服务端 100–2000）。 */
export const DEFAULT_SKILLS_BUDGET = 800

/** 召回失败告警节流（毫秒）。 */
const WARN_INTERVAL = 60000

/** 召回正文的前缀（告诉模型这段上下文从哪来、怎么要更多）。 */
const RECALL_PREFIX = '以下是从 sg-mem 记忆空间自动召回的相关记忆（本次会话开始时注入一次；'
  + '需要更多细节时再调用 memory_recall / memory_search，冲突时以我当前说的为准）：'

/** 整理召回内容的前缀（服务端 agent 按工作区整理；仍不是强制指令）。 */
const CURATED_RECALL_PREFIX = '以下是由 sg-mem 服务器 agent 根据当前工作区的记忆整理出的召回内容（本次会话开始时注入一次；'
  + '整理可能不完整或含旧信息，来源见引用；需要细节时用 memory_read / memory_search 查证，冲突时以我当前说的为准）：'

/** 人物画像的前缀（画像只放性格/语气/偏好，不混记忆条目）。 */
const SOUL_PREFIX = '## 人物画像（sg-mem）\n\n以下是长期稳定的人物画像（性格、语气、默认行为偏好），'
  + '请在不违背我当前明确要求的前提下遵循：\n\n'

/** 技能摘要的前缀（只给名称/用途，正文按需读取）。 */
const SKILL_PREFIX = '以下是 sg-mem 技能库里已发布的可用技能摘要（本次会话开始时注入一次；'
  + '需要正文时调用 skill_read，找更多技能用 skill_search / skill_list）：\n\n'

/**
 * 取一个在范围内的整数（非数值或越界时回落默认/边界）。
 * @param value - 原始值。
 * @param fallback - 默认值。
 * @param minimum - 最小值。
 * @param maximum - 最大值。
 * @returns 整数。
 */
function boundedInt(value, fallback, minimum, maximum) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)))
}

/**
 * 提取一条消息的纯文本。
 * @param content - 消息内容（字符串或 block 数组）。
 * @returns 纯文本。
 */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
  }
  return texts.join('\n')
}

/**
 * 取本轮用户输入的纯文本（最后一条真实 user 消息）。
 * @param messages - 本轮进入的消息数组。
 * @returns 纯文本（取不到为空串）。
 */
export function userTextOf(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object') continue
    if (message.source?.kind !== 'user') continue
    const text = textOfContent(message.content).trim()
    if (text !== '') return text
  }
  return ''
}

/**
 * 组装**记忆**召回请求体（纯函数，探针直接断言）。
 *
 * 只召回记忆：`includeSoul` / `includeSkills` 固定 `false`，画像与技能走各自的独立请求。
 *
 * 硬规则：每个 recall 都必须有可解析的 `project_id`。
 * - 显式 `project.id`：直接带 `project_id`；
 * - 在项目根（`.ag-mem` 或 git）内但无显式 id：带 `pwd + project_hint`，由服务端推导 `project_id`；
 * - 确认不在任何工作区：带 `project_id="global"`。
 *
 * @param options - `root`、`cwd`、`title`、`userText`（同时作为 `session_user_prompt` 全文）、`config`、`pluginConfig`、`notes`。
 * @returns `POST /api/v1/memory/recall` 的请求体。
 */
export function recallBodyOf(options = {}) {
  const config = options.config ?? {}
  const plugin = options.pluginConfig ?? {}
  const notes = Array.isArray(options.notes) ? options.notes : []
  const scope = resolveWorkspaceContext({
    cwd: options.cwd,
    root: options.root,
    config,
    pluginConfig: plugin
  })
  const body = {
    limit: RECALL_LIMIT,
    maxChars: RECALL_MAX_CHARS,
    // 画像与技能各自独立请求（/memory/soul、/skills/*），这里只要记忆。
    includeSoul: false,
    includeSkills: false,
    // 三档：workspace 只本工作区 / mixed 本工作区优先（默认）/ full 整个空间。
    scopeMode: config.recallScopeMode ?? plugin.recallScopeMode ?? DEFAULT_SCOPE_MODE
  }
  if (scope.projectId !== '') {
    body.project_id = scope.projectId
  } else if (Object.keys(scope.projectHint).length > 0) {
    body.project_hint = scope.projectHint
  }
  if (scope.pwd !== '') body.pwd = scope.pwd
  if (scope.server !== '') body.server = scope.server
  const title = typeof options.title === 'string' ? options.title.trim() : ''
  if (title !== '') body.context = title
  const prompt = config.recallQueryPrompt ?? plugin.recallQueryPrompt ?? ''
  const rendered = renderQueryPrompt(prompt, {
    title,
    cwd: scope.pwd !== ''
      ? scope.pwd
      : (typeof options.cwd === 'string' ? options.cwd.trim() : ''),
    project_id: scope.projectId,
    user: typeof options.userText === 'string' ? options.userText.trim() : ''
  })
  notes.push(...rendered.notes)
  if (rendered.query !== '') body.query = rendered.query
  // 会话相关召回分层用：本轮用户消息全文（不截断）；由服务端 agent 按需整理。
  const userText = typeof options.userText === 'string' ? options.userText.trim() : ''
  if (userText !== '') body.session_user_prompt = userText
  return body
}

/**
 * 组装**人物画像**请求体（纯函数）。
 * @param options - `config`（合并后的配置）、`pluginConfig`。
 * @returns `POST /api/v1/memory/soul` 的请求体。
 */
export function soulBodyOf(options = {}) {
  const config = options.config ?? {}
  const plugin = options.pluginConfig ?? {}
  const layer = config.soulLayer ?? plugin.soulLayer
  return { layer: layer === 'space' ? 'space' : 'self' }
}

/**
 * 技能摘要的条数与预算（纯函数）。
 * @param options - `config`、`pluginConfig`。
 * @returns `{ limit, budgetChars }`（都夹在服务端允许的范围内）。
 */
export function skillsOptionsOf(options = {}) {
  const config = options.config ?? {}
  const plugin = options.pluginConfig ?? {}
  return {
    limit: boundedInt(config.skillsLimit ?? plugin.skillsLimit, DEFAULT_SKILLS_LIMIT, 1, 10),
    budgetChars: boundedInt(config.skillsBudgetChars ?? plugin.skillsBudgetChars, DEFAULT_SKILLS_BUDGET, 100, 2000)
  }
}

/**
 * 组装**技能摘要**的列表/检索请求（纯函数）。
 * @param options - `query`（为空时按最近更新列表取）、`config`、`pluginConfig`。
 * @returns `{ path, body }`。
 */
export function skillRequestOf(options = {}) {
  const query = typeof options.query === 'string' ? options.query.trim() : ''
  const { limit } = skillsOptionsOf(options)
  // 多取一点再按同名 self 优先去重，避免去重后不够条数。
  const fetchLimit = Math.min(50, Math.max(10, limit * 2))
  if (query !== '') {
    return { path: '/api/v1/skills/search', body: { query, layer: 'all', limit: fetchLimit } }
  }
  return { path: '/api/v1/skills/list', body: { layer: 'all', limit: fetchLimit } }
}

/**
 * 同名技能 self 优先去重后取前 `limit` 条（纯函数）。
 * @param rows - 已发布技能摘要数组。
 * @param limit - 条数。
 * @returns 选中的技能摘要。
 */
export function pickSkillRows(rows, limit = DEFAULT_SKILLS_LIMIT) {
  const list = Array.isArray(rows) ? rows.filter((row) => row !== null && typeof row === 'object') : []
  const selfNames = new Set()
  for (const row of list) {
    if (row.layer === 'self' && typeof row.name === 'string') selfNames.add(row.name)
  }
  const seen = new Set()
  const picked = []
  for (const row of list) {
    const name = typeof row.name === 'string' ? row.name : ''
    if (row.layer === 'space' && name !== '' && selfNames.has(name)) continue
    const key = `${typeof row.layer === 'string' ? row.layer : ''}\u0000${name}`
    if (seen.has(key)) continue
    seen.add(key)
    picked.push(row)
    if (picked.length >= limit) break
  }
  return picked
}

/**
 * 把技能摘要拼成可注入的 Markdown（纯函数，带预算截断）。
 * @param rows - 技能摘要数组（`title/layer/name/description`）。
 * @param options - `budgetChars`。
 * @returns `{ text, truncated, count }`；没有可用行时 `text` 为空串。
 */
export function skillSummaryOf(rows, options = {}) {
  const budget = boundedInt(options.budgetChars, DEFAULT_SKILLS_BUDGET, 100, 2000)
  const list = Array.isArray(rows) ? rows : []
  const lines = []
  let used = 0
  let truncated = false
  for (const row of list) {
    if (row === null || typeof row !== 'object') continue
    const title = typeof row.title === 'string' && row.title.trim() !== ''
      ? row.title.trim()
      : String(row.name ?? '')
    const layer = typeof row.layer === 'string' ? row.layer : ''
    const name = typeof row.name === 'string' ? row.name : ''
    const description = typeof row.description === 'string' ? row.description.trim() : ''
    const line = `- ${title}（${layer}/${name}）：${description}`.replace(/\s*\n\s*/gu, ' ')
    if (used + line.length + 1 > budget) {
      truncated = true
      break
    }
    lines.push(line)
    used += line.length + 1
  }
  if (lines.length === 0) return { text: '', truncated: false, count: 0 }
  const header = `## 可用技能（${lines.length} 个；需要时用 skill_read 读取正文）`
  return { text: `${header}\n${lines.join('\n')}`, truncated, count: lines.length }
}

/**
 * 调技能接口并拼出摘要文本。
 * @param options - `request`（`(path, body) => Promise`）、`body`（记忆召回体，取 query/context）、
 *   `config`、`pluginConfig`。
 * @returns 摘要文本（空串表示没有技能）。
 */
async function skillTextOf(options) {
  const request = options.request
  const planned = skillRequestOf({
    query: options.body?.query ?? options.body?.context ?? '',
    config: options.config,
    pluginConfig: options.pluginConfig
  })
  const result = await request(planned.path, planned.body)
  const rows = planned.path.endsWith('/search')
    ? (Array.isArray(result?.results) ? result.results : [])
    : (Array.isArray(result?.skills) ? result.skills : [])
  const settings = skillsOptionsOf({ config: options.config, pluginConfig: options.pluginConfig })
  const summary = skillSummaryOf(pickSkillRows(rows, settings.limit), {
    budgetChars: settings.budgetChars
  })
  return summary.text
}

/**
 * 造一条上下文 user 消息。
 * @param text - 正文。
 * @param kind - `source.kind`。
 * @param form - `source.form`。
 * @returns user 消息。
 */
function contextMessageOf(text, kind, form) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind, form }
  })
}

/**
 * 把单条 recall entry 渲染成一行 Markdown。
 * @param {object} row - recall entry。
 * @returns {string} 单行文本。
 */
function recallLineOf(row) {
  const title = typeof row?.title === 'string' && row.title.trim() !== '' ? row.title.trim() : '(无标题)'
  const uri = typeof row?.uri === 'string' ? row.uri : ''
  const type = typeof row?.type === 'string' && row.type !== '' ? row.type : 'note'
  const mark = row?.layer === 'space' ? '共享' : '个人'
  const snippet = typeof row?.snippet === 'string' ? row.snippet.trim() : ''
  const head = uri !== '' ? `- [${title}](${uri})` : `- ${title}`
  return `${head} · ${type} · ${mark}${snippet !== '' ? ` · ${snippet}` : ''}`
}

/**
 * 按 sections（三层）组装 recall 文本。
 * @param {Array} sections - 服务端返回的 sections。
 * @returns {string} Markdown 文本；无内容时返回空串。
 */
export function renderRecallSections(sections) {
  if (!Array.isArray(sections)) return ''
  const blocks = []
  let total = 0
  for (const section of sections) {
    const items = Array.isArray(section?.items) ? section.items : []
    if (items.length === 0) continue
    const title = typeof section?.title === 'string' && section.title.trim() !== ''
      ? section.title.trim()
      : String(section?.key ?? '记忆')
    const lines = items.map(recallLineOf)
    blocks.push([`### ${title}（${items.length} 条）`, ...lines].join('\n'))
    total += items.length
  }
  if (total === 0) return ''
  return [`## 记忆召回（${total} 条）`, '', ...blocks].join('\n\n')
}

/**
 * 记忆召回响应 → 记忆消息（空内容返回 null）。
 * 优先按 sections（三层）组装；回退服务端 text；再回退平铺 entries。
 * @param result - `POST /api/v1/memory/recall` 的响应。
 * @returns user 消息或 null。
 */
export function recallMessageOf(result) {
  const curated = result?.mode === 'curated'
  const sectionText = curated ? '' : renderRecallSections(result?.sections)
  const text = sectionText !== ''
    ? sectionText
    : (typeof result?.text === 'string' ? result.text.trim() : '')
  if (text === '') return null
  const prefix = curated ? CURATED_RECALL_PREFIX : RECALL_PREFIX
  return contextMessageOf(`${prefix}\n\n${text}`, RECALL_SOURCE, 'recall')
}

/**
 * 人物画像响应 → 画像消息（空白/不存在返回 null）。
 * @param result - `POST /api/v1/memory/soul` 的响应。
 * @returns user 消息或 null。
 */
export function soulMessageOf(result) {
  const soul = result?.soul
  const content = soul && soul.exists !== false && typeof soul.content === 'string' ? soul.content.trim() : ''
  if (content === '') return null
  return contextMessageOf(`${SOUL_PREFIX}${content}`, SOUL_SOURCE, 'instructions')
}

/**
 * 技能摘要文本 → 技能消息（空白返回 null）。
 * @param skillText - 摘要 Markdown。
 * @returns user 消息或 null。
 */
export function skillMessageOf(skillText) {
  const text = typeof skillText === 'string' ? skillText.trim() : ''
  if (text === '') return null
  return contextMessageOf(`${SKILL_PREFIX}\n\n${text}`, SKILL_SOURCE, 'instructions')
}

/**
 * 错误转可读文本。
 * @param error - 异常。
 * @returns 文本。
 */
function errorTextOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 注册会话开始召回注入。
 * @param options - `ctx`、`config`（volatile 快照）、`proxy`、`logger`、`clock`、
 *   `onDiagnostics`（可选：每次召回尝试上报 `{ sessionId, at, skipped, switches, requests }`，
 *   只进宿主内存，供浏览器「召回信息」视图查看开关与 API 请求/返回）。
 * @returns 卸载函数（清空已注入会话集合）。
 */
export function registerRecallInjection(options) {
  const { ctx, config, proxy, logger = console } = options
  const clock = options.clock ?? (() => Date.now())
  if (typeof ctx?.on !== 'function') return () => {}
  if (typeof proxy?.request !== 'function') return () => {}
  const injected = new Set()
  const reported = new Set()
  let lastWarn = Number.NEGATIVE_INFINITY

  /** 取插件层配置值（volatile 快照每次现读）。 */
  const pluginValue = (key) => config?.[key]?.get?.()

  /**
   * 失败告警（首次必报，之后 60s 内只报一次，避免每轮刷屏）。
   * @param text - 告警正文。
   */
  const warn = (text) => {
    const now = clock()
    if (now - lastWarn <= WARN_INTERVAL) return
    lastWarn = now
    logger.warn?.(`[sg-mem] ${text}`)
  }

  /**
   * 为一个会话取三块上下文消息（三个开关在这里现读，关→开不用重启）。
   * @param session - DSH 会话。
   * @param messages - 本轮进入的消息（取用户输入当检索词）。
   * @returns 上下文消息数组（可能为空，顺序固定为记忆/画像/技能）。
   */
  const messagesFor = async (session, messages) => {
    const sessionId = String(session?.id ?? '')
    const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : ''
    const loaded = loadClientConfig(cwd)
    const configOf = loaded.config
    const pluginConfig = {
      projectId: pluginValue('projectId'),
      machineId: pluginValue('machineId'),
      recallScopeMode: pluginValue('recallScopeMode'),
      recallQueryPrompt: pluginValue('recallQueryPrompt'),
      recallEnabled: pluginValue('recallEnabled'),
      soulEnabled: pluginValue('soulEnabled'),
      soulLayer: 'self',
      skillsEnabled: pluginValue('skillsEnabled'),
      skillsLimit: pluginValue('skillsLimit'),
      skillsBudgetChars: pluginValue('skillsBudgetChars')
    }
    /** 工作区层优先、插件层兜底、缺省开。 */
    const enabledOf = (workspaceValue, pluginKey, fallback = true) =>
      (workspaceValue ?? pluginConfig[pluginKey] ?? fallback) !== false
    const memoryEnabled = enabledOf(configOf.recallEnabled, 'recallEnabled')
    const soulEnabled = enabledOf(configOf.soulEnabled, 'soulEnabled')
    const skillsEnabled = enabledOf(configOf.skillsEnabled, 'skillsEnabled')
    const skillsSettings = skillsOptionsOf({ config: configOf, pluginConfig })
    // 总开关（D2）：整目录退出记忆，工具仍可用。为了「召回信息」能显示开关，先算出来再判断。
    const masterEnabled = configOf.enabled !== false
    const switches = {
      enabled: masterEnabled,
      recallEnabled: memoryEnabled,
      soulEnabled,
      skillsEnabled,
      /** 本会话实际生效的块（总开关关掉时三块都未生效）。 */
      applied: {
        memory: masterEnabled && memoryEnabled,
        soul: masterEnabled && soulEnabled,
        skills: masterEnabled && skillsEnabled
      },
      recallScopeMode: configOf.recallScopeMode ?? pluginConfig.recallScopeMode ?? DEFAULT_SCOPE_MODE,
      recallQueryPrompt: configOf.recallQueryPrompt ?? pluginConfig.recallQueryPrompt ?? '',
      soulLayer: configOf.soulLayer ?? pluginConfig.soulLayer ?? 'self',
      skillsLimit: skillsSettings.limit,
      skillsBudgetChars: skillsSettings.budgetChars,
      cwd,
      projectRoot: detectProjectRoot(cwd, loaded.root),
      projectId: configOf.projectId ?? pluginConfig.projectId ?? '',
      machineId: configOf.machineId ?? pluginConfig.machineId ?? '',
      configSources: Array.isArray(loaded.sources) ? loaded.sources : [],
      warnings: Array.isArray(loaded.notes) ? loaded.notes : []
    }
    const requests = []
    const skipped = !masterEnabled
      ? 'master-off'
      : (!memoryEnabled && !soulEnabled && !skillsEnabled ? 'all-blocks-off' : null)
    /** 上报最近一次召回尝试的诊断（宿主内存；记录失败只 warn，不影响会话）。 */
    const report = () => {
      if (typeof options.onDiagnostics !== 'function') return
      try {
        options.onDiagnostics({ sessionId, at: clock(), skipped, switches, requests })
      } catch (error) {
        warn(`召回信息记录失败（不影响会话）：${errorTextOf(error)}`)
      }
    }
    if (!masterEnabled) {
      report()
      return []
    }
    // 配置层告警（未知键/剥离/缺 .gitignore）每个会话报一次，别静默。
    if (loaded.notes.length > 0 && !reported.has(sessionId)) {
      reported.add(sessionId)
      warn(loaded.notes.join('；'))
    }
    if (!memoryEnabled && !soulEnabled && !skillsEnabled) {
      report()
      return []
    }

    // 记忆与技能共用检索词：技能有 query 走检索、没有就按最近更新列表取。
    const notes = []
    let memoryBody = null
    if (memoryEnabled || skillsEnabled) {
      memoryBody = recallBodyOf({
        cwd,
        root: loaded.root,
        title: session?.header?.title,
        userText: userTextOf(messages),
        config: configOf,
        pluginConfig,
        notes
      })
      if (notes.length > 0) {
        warn(notes.join('；'))
        switches.warnings = [...switches.warnings, ...notes]
      }
    }
    const requestOptions = requestOptionsOf(loaded)
    /**
     * 带诊断的请求：每个块只记录自己的主请求（不含 proxy 内部的空间名解析请求）。
     * @param kind - `memory` / `soul` / `skills`。
     * @returns 请求函数。
     */
    const requestFor = (kind) => (path, body) => proxy.request(path, body, {
      ...requestOptions,
      trace: (record) => {
        requests.push({ kind, ...record })
      }
    })
    const memoryRequest = requestFor('memory')
    const soulRequest = requestFor('soul')
    const skillsRequest = requestFor('skills')

    const memoryTask = (async () => {
      if (!memoryEnabled) return null
      try {
        return recallMessageOf(await memoryRequest('/api/v1/memory/recall', memoryBody))
      } catch (error) {
        warn(`记忆召回失败（不影响本轮）：${errorTextOf(error)}`)
        return null
      }
    })()
    const soulTask = (async () => {
      if (!soulEnabled) return null
      try {
        return soulMessageOf(await soulRequest('/api/v1/memory/soul', soulBodyOf({
          config: configOf,
          pluginConfig
        })))
      } catch (error) {
        warn(`人物画像注入失败（不影响本轮）：${errorTextOf(error)}`)
        return null
      }
    })()
    const skillTask = (async () => {
      if (!skillsEnabled) return null
      try {
        return skillMessageOf(await skillTextOf({
          request: skillsRequest,
          body: memoryBody,
          config: configOf,
          pluginConfig
        }))
      } catch (error) {
        warn(`技能摘要注入失败（不影响本轮）：${errorTextOf(error)}`)
        return null
      }
    })()

    // 三块并行请求、各自降级；顺序固定为记忆 / 画像 / 技能。
    const [memoryMessage, soulMessage, skillMessage] = await Promise.all([memoryTask, soulTask, skillTask])
    report()
    return [memoryMessage, soulMessage, skillMessage].filter((message) => message !== null)
  }

  /**
   * `agent/pre-step` 处理器：第一轮第一步插到本轮用户输入之后。
   * @param payload - `{ agent, messages, turn, step, signal }`。
   * @param next - waterfall 下一步。
   * @returns 决策（原样或带上下文消息）。
   */
  const onPreStep = async (payload, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter' || payload?.step !== 1) return decision
      // 空轮次（没有进入任何消息）不注入，避免把上下文变成一个独立请求。
      if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision
      const session = payload?.agent?.session
      if (session === undefined || session === null) return decision
      // 子代理会话不注入：省一次请求，也避免污染委派上下文。
      if (session.header?.origin === 'subagent') return decision
      const id = String(session.id ?? '')
      if (id === '' || injected.has(id)) return decision
      injected.add(id)
      if (payload.signal?.aborted === true) return decision
      const messages = await messagesFor(session, decision.messages)
      if (messages.length === 0) return decision
      return { ...decision, messages: [...decision.messages, ...messages] }
    } catch (error) {
      warn(`会话开始召回失败（不影响本轮）：${errorTextOf(error)}`)
      return decision
    }
  }

  ctx.on('agent/pre-step', onPreStep)
  return () => {
    injected.clear()
    reported.clear()
  }
}
