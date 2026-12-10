/**
 * @module lib/library
 *
 * **记忆库骨架与记忆条目存储。**
 *
 * 目录布局（对齐 OpenViking 的分类思路，落到普通 Markdown）：
 *
 * ```
 * <记忆库>/
 *   MEMORY.md                总览（插件按扫描结果重建，人读）
 *   AGENTS.md                记忆员作业规范（会话进入该目录时自动注入）
 *   memories/preferences/    偏好
 *   memories/entities/       实体事实（人 / 项目 / 工具）
 *   memories/events/         事件与进展
 *   memories/experiences/    经验教训
 *   resources/               工作产出与资料
 *   decisions/               决策记录（插件写）
 *   .state/                  会话登记 / 向量缓存 / 旧 INDEX 归档
 * ```
 *
 * 一条记忆 = 一个带 front-matter 的 Markdown 文件。front-matter 字段：
 * `id`、`type`、`title`、`tags`、`created`、`updated`、`source`、`confidence`、`links`。
 * 决策记录的 front-matter 另带 `question`、`options`、`answer`。
 *
 * **只补缺，不覆盖用户资产**：AGENTS.md 缺失才写；MEMORY.md 是生成物，每次变更后重建。
 */
import { createHash } from 'node:crypto'
import { access, mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'

/** 记忆类型 → 目录（相对记忆库根）。 */
export const TYPE_DIRS = {
  preference: 'memories/preferences',
  entity: 'memories/entities',
  event: 'memories/events',
  experience: 'memories/experiences',
  note: 'resources',
  resource: 'resources',
  decision: 'decisions'
}

/** 允许用 `memory_write` 写入的类型（decision 只由插件写）。 */
export const WRITABLE_TYPES = ['preference', 'entity', 'event', 'experience', 'note', 'resource']

/** 所有条目类型（含插件写的 decision）。 */
export const MEMORY_TYPES = [...WRITABLE_TYPES, 'decision']

/** MEMORY.md 的固定头部。 */
export const MEMORY_MD_HEADER = `# 记忆库 MEMORY

> 长期事实、偏好、事件、经验与决策都落在本库；正文按类型分目录，\`MEMORY.md\` 只是总览。
> 想找东西：让 Agent 调 \`memory_search\` / \`memory_list\`，或直接打开对应目录。

`

/** 记忆员作业规范（首次建库时写入，之后由人自行维护）。 */
export const AGENTS_MD = `# 记忆库 · 记忆员 / 决策员作业规范

你在**记忆库**会话里。这里的记忆既是资料也是证据：提问的 Agent 在另一条会话里等结论，
你只能通过 \`decision_answer\` 把结论交回去；记忆由插件落盘，**不要自己写任何文件**。

## 决策流程

1. 先查记忆：读 \`MEMORY.md\`，再用 \`memory_search\` 按问题里的关键词搜相关条目
   （偏好、实体事实、事件、经验、历史决策）。相关度高的条目优先读原文。
2. 再看问题：\`question\`、\`type\`（text / single / multi）、\`options\`、\`context\`（已知信息）、
   \`constraints\`（约束）。\`option\` 的 \`label\` 是唯一合法答案。
3. 记忆与本次 \`context\` 冲突时，**以本次 context 为准**，并在 \`rationale\` 里说明冲突。
4. 信息不够就明确说缺什么：\`status = "need_info"\`，把缺的项写进 \`missing\`。不要为交差猜。
5. 分析完**必须**调用 \`decision_answer\`（status = "decided"），一次问题只有一次交付机会。

## 结论质量标准

- \`selected\` 必须逐字等于 \`options\` 里的 \`label\`（single 恰好 1 个，multi ≥ 1 个）。
- \`rationale\` 写清楚取舍：用了哪些记忆、哪些是推测、为什么放弃其它选项。
- \`rejected\` 逐项给出被否选项的真实理由，不要写「不合适」这种空话。
- \`confidence\` 取 0–1，表示结论经得起复核的程度。
- 用户可能在侧边栏插话；插话给出明确决定时**以用户为准**，并在 \`rationale\` 里注明。

## 边界

- 不要调用 \`decision_ask\`（记忆库会话里它不可见，递归提问会被挡住）。
- 不要自己创建 / 修改 \`decisions/\`、\`memories/\`、\`MEMORY.md\`：记忆与记录由插件按工具调用落盘。
- 不要反问用户（记忆库会话的打开者可能不在）；缺料走 \`need_info\`。
`

/** `.state/.gitignore`：会话登记与向量缓存是本机私有状态。 */
export const STATE_GITIGNORE = `*
!.gitignore
`

/**
 * 保证骨架存在（只补缺）。
 * @param dir - 记忆库 canonical 路径。
 * @returns `{ dir, created }`，`created` 是本次新建的相对路径。
 */
export async function ensureLibrary(dir) {
  for (const sub of ['memories/preferences', 'memories/entities', 'memories/events', 'memories/experiences', 'resources', 'decisions', '.state']) {
    await mkdir(join(dir, ...sub.split('/')), { recursive: true })
  }
  const created = []
  for (const [name, content] of [
    ['AGENTS.md', AGENTS_MD],
    ['.state/.gitignore', STATE_GITIGNORE]
  ]) {
    const file = join(dir, name)
    if (await exists(file)) continue
    try {
      // `wx`：并发 ensure 时后到的一个会拿到 EEXIST，不算失败。
      await writeFile(file, content, { encoding: 'utf8', flag: 'wx' })
      created.push(name)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }

  // 旧「决策库」迁移：INDEX.md 的内容由 MEMORY.md 的决策区重建一次，原文件归档到 .state。
  const indexFile = join(dir, 'INDEX.md')
  if (await exists(indexFile)) {
    await rename(indexFile, join(dir, '.state', 'legacy-INDEX.md')).catch(() => undefined)
  }

  if (!(await exists(join(dir, 'MEMORY.md'))) || created.length > 0) {
    await renderMemoryOverview(dir)
  }
  return { dir, created }
}

/**
 * 单条决策记录的落盘路径。
 * @param dir - 记忆库路径。
 * @param id - 决策 id。
 * @returns 绝对路径。
 */
export function recordPathOf(dir, id) {
  return join(dir, 'decisions', `${id}.md`)
}

/**
 * 状态文件路径。
 * @param dir - 记忆库路径。
 * @returns 绝对路径。
 */
export function statePathOf(dir) {
  return join(dir, '.state', 'state.json')
}

/** 向量缓存路径。 */
export function vectorsPathOf(dir) {
  return join(dir, '.state', 'vectors.json')
}

/**
 * 扫描全库条目（记忆 + 资源 + 决策）。
 * @param dir - 记忆库路径。
 * @returns 条目数组（按 `updated` 倒序）；目录不存在时返回空数组。
 */
export async function scanEntries(dir) {
  const roots = [
    'memories/preferences', 'memories/entities', 'memories/events', 'memories/experiences',
    'resources', 'decisions'
  ]
  const entries = []
  for (const sub of roots) {
    const list = await listMarkdown(join(dir, ...sub.split('/')))
    for (const file of list) {
      const uri = toUri(dir, file)
      if (uri === null) continue
      const entry = await readEntryFile(dir, file, uri)
      if (entry !== null) entries.push(entry)
    }
  }
  entries.sort((left, right) => right.updatedAt - left.updatedAt)
  return entries
}

/**
 * 读取一条记忆（按 uri）。
 * @param dir - 记忆库路径。
 * @param uri - 相对路径（如 `memories/preferences/<id>.md`），也接受绝对路径（须在库内）。
 * @returns 条目；不存在返回 null。
 */
export async function readEntry(dir, uri) {
  const file = resolveUri(dir, uri)
  if (file === null) throw new Error(`不是记忆库内合法的 .md 路径：${uri}`)
  if (!(await exists(file))) return null
  return readEntryFile(dir, file, toUri(dir, file))
}

/**
 * 写入一条记忆（新建或覆盖）。
 * @param dir - 记忆库路径。
 * @param input - `type`、`title`、`content`、`tags`、`links`、`confidence`、`id`、`overwrite`、`source`。
 * @returns `{ ok:true, uri, path, created, overwritten }` 或 `{ ok:false, message, uri }`。
 */
export async function writeEntry(dir, input) {
  const type = String(input.type ?? 'note')
  if (!WRITABLE_TYPES.includes(type)) {
    return { ok: false, message: `type 只接受 ${WRITABLE_TYPES.join(' / ')}（decision 由插件写，不用 memory_write）。` }
  }
  const title = String(input.title ?? '').trim()
  if (title === '') return { ok: false, message: 'title 不能为空。' }
  const content = String(input.content ?? '').replace(/\r\n/gu, '\n').trim()
  const tags = Array.isArray(input.tags) ? input.tags.map((tag) => String(tag).trim()).filter(Boolean) : []
  const links = Array.isArray(input.links) ? input.links.map((link) => String(link).trim()).filter(Boolean) : []
  const source = input.source === undefined ? undefined : String(input.source).trim()
  const confidence = input.confidence === undefined ? undefined : Number(input.confidence)
  const now = new Date()

  const id = input.id === undefined || String(input.id).trim() === ''
    ? slugId(title, now)
    : safeId(String(input.id).trim())
  if (id === null) return { ok: false, message: 'id 只能包含字母、数字、点、下划线、连字符。' }

  const sub = TYPE_DIRS[type]
  let file = join(dir, ...sub.split('/'), `${id}.md`)
  let existing = null
  if (await exists(file)) {
    if (input.overwrite !== true) {
      return {
        ok: false,
        uri: toUri(dir, file),
        message: `同名记忆已存在（${toUri(dir, file)}）；要更新就在参数里加 overwrite: true，或用 memory_edit 局部修改。`
      }
    }
    existing = await readEntryFile(dir, file, toUri(dir, file))
  }

  const created = existing?.created ?? isoTime(now)
  const meta = {
    id,
    type,
    title,
    tags,
    created,
    updated: isoTime(now),
    ...source === undefined ? {} : { source },
    ...Number.isFinite(confidence) ? { confidence } : {},
    ...links.length === 0 ? {} : { links }
  }
  const body = content === '' ? '' : content.startsWith('#') ? content : `# ${title}\n\n${content}`
  const text = `${renderFrontmatter(meta, body)}`
  await writeAtomic(file, text)
  await renderMemoryOverview(dir)
  return { ok: true, uri: toUri(dir, file), path: file, created: existing === null, overwritten: existing !== null }
}

/**
 * 局部修改一条记忆：精确字符串替换。
 * @param dir - 记忆库路径。
 * @param uri - 目标记忆。
 * @param oldText - 原文（必须出现）。
 * @param newText - 替换文本。
 * @param replaceAll - 是否替换全部（默认只替换第一处）。
 * @returns `{ ok:true, uri, replacements }` 或 `{ ok:false, message }`。
 */
export async function editEntry(dir, uri, oldText, newText, replaceAll = false) {
  const file = resolveUri(dir, uri)
  if (file === null) return { ok: false, message: `不是记忆库内合法的 .md 路径：${uri}` }
  if (!(await exists(file))) return { ok: false, message: `记忆不存在：${uri}` }
  if (typeof oldText !== 'string' || oldText === '') return { ok: false, message: 'old 不能为空。' }
  const raw = await readFile(file, 'utf8')
  const count = raw.split(oldText).length - 1
  if (count === 0) return { ok: false, message: `old 在 ${uri} 里没有出现；请先 memory_read 看原文。` }
  if (count > 1 && replaceAll !== true) {
    return { ok: false, message: `old 在 ${uri} 里出现了 ${count} 次；确认要全部替换就传 replaceAll: true。` }
  }
  let next = replaceAll === true ? raw.split(oldText).join(newText) : raw.replace(oldText, newText)
  next = bumpUpdated(next, isoTime(new Date()))
  await writeAtomic(file, next)
  await renderMemoryOverview(dir)
  return { ok: true, uri, replacements: replaceAll === true ? count : 1 }
}

/**
 * 删除一条记忆（需要 `confirm: true`）。
 * @param dir - 记忆库路径。
 * @param uri - 目标记忆。
 * @returns `{ ok:true, uri }` 或 `{ ok:false, message }`。
 */
export async function forgetEntry(dir, uri) {
  const file = resolveUri(dir, uri)
  if (file === null) return { ok: false, message: `不是记忆库内合法的 .md 路径：${uri}` }
  if (!(await exists(file))) return { ok: false, message: `记忆不存在：${uri}` }
  const info = await readEntryFile(dir, file, toUri(dir, file))
  if (info?.type === 'decision') {
    return { ok: false, message: '决策记录不通过 memory_forget 删除（它是审计证据）；确实要删请人手动处理。' }
  }
  const { unlink } = await import('node:fs/promises')
  await unlink(file)
  await renderMemoryOverview(dir)
  return { ok: true, uri }
}

/**
 * 按扫描结果重建 MEMORY.md。
 * @param dir - 记忆库路径。
 * @returns 写盘结果。
 */
export function renderMemoryOverview(dir) {
  const previous = overviewChains.get(dir) ?? Promise.resolve()
  const next = previous.then(() => writeOverview(dir), () => writeOverview(dir))
  overviewChains.set(dir, next.then(() => undefined, () => undefined))
  return next
}

/** 每条记忆库路径上的总览写链（避免并发写互相覆盖）。 */
const overviewChains = new Map()

/**
 * 真正重建 MEMORY.md。
 * @param dir - 记忆库路径。
 * @returns `{ ok:true, path }`。
 */
async function writeOverview(dir) {
  const entries = await scanEntries(dir)
  const counts = new Map()
  for (const entry of entries) counts.set(entry.type, (counts.get(entry.type) ?? 0) + 1)
  const memoryEntries = entries.filter((entry) => entry.type !== 'decision')
  const decisions = entries.filter((entry) => entry.type === 'decision')
  const lines = [MEMORY_MD_HEADER]

  const summary = []
  summary.push(`- 记忆条目：${memoryEntries.length} 条`)
  const perType = [...counts.entries()].filter(([type]) => type !== 'decision')
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([type, count]) => `${type} ${count}`)
  if (perType.length > 0) summary.push(`- 分类：${perType.join(' / ')}`)
  summary.push(`- 决策记录：${decisions.length} 条`)
  summary.push(`- 更新：${isoTime(new Date())}`)
  lines.push('## 概况', '', summary.join('\n'), '')

  lines.push('## 决策', '', '<!-- decisions -->')
  if (decisions.length === 0) {
    lines.push('', '（还没有决策记录）')
  } else {
    lines.push('')
    for (const decision of decisions) {
      lines.push(renderDecisionLine(decision))
    }
  }
  lines.push('')

  lines.push('## 记忆', '', '<!-- memories -->')
  if (memoryEntries.length === 0) {
    lines.push('', '（还没有记忆条目）')
  } else {
    lines.push('')
    const shown = memoryEntries.slice(0, 50)
    for (const entry of shown) lines.push(renderMemoryLine(entry))
    if (memoryEntries.length > shown.length) lines.push(`- …（另有 ${memoryEntries.length - shown.length} 条，用 memory_list 查看）`)
  }
  lines.push('')

  await writeAtomic(join(dir, 'MEMORY.md'), lines.join('\n'))
  return { ok: true, path: join(dir, 'MEMORY.md') }
}

/**
 * 渲染 MEMORY.md 的一条记忆行。
 * @param entry - 扫描条目。
 * @returns Markdown 行。
 */
export function renderMemoryLine(entry) {
  const date = shortDate(entry.created)
  const tags = entry.tags.length === 0 ? '' : ` · #${entry.tags.join(' #')}`
  return `- ${date} · [${entry.title}](${entry.uri}) · ${entry.type}${tags}`
}

/**
 * 渲染 MEMORY.md 的一条决策行。
 * @param entry - 扫描到的决策条目。
 * @returns Markdown 行。
 */
export function renderDecisionLine(entry) {
  const date = shortDate(entry.created)
  const answer = entry.answer !== undefined && entry.answer.length > 0 ? entry.answer.join(' + ') : '（文本结论）'
  const confidence = typeof entry.confidence === 'number' ? `，置信度 ${entry.confidence}` : ''
  return `- ${date} · [${entry.title}](${entry.uri}) → ${answer}${confidence}`
}

/**
 * 生成记忆 id：`YYYY-MM-DD-<ascii slug>`；中文标题退化成 `q` + 6 位十六进制。
 * @param title - 标题。
 * @param now - 当前时间。
 * @returns id。
 */
export function slugId(title, now = new Date()) {
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const ascii = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 6)
    .join('-')
    .slice(0, 48)
  const tail = ascii !== '' ? ascii.replace(/^-+|-+$/gu, '') : `q${createHash('sha1').update(String(title ?? '')).digest('hex').slice(0, 6)}`
  return `${date}-${tail}`
}

/**
 * 只允许安全 id（字母数字点下划线连字符）。
 * @param value - 原始 id。
 * @returns 合法 id 或 null。
 */
export function safeId(value) {
  const text = String(value ?? '').trim()
  return /^[A-Za-z0-9._-]+$/u.test(text) ? text : null
}

/**
 * 把绝对路径换成记忆库内的相对 uri（posix 分隔符）。
 * @param dir - 记忆库路径。
 * @param file - 绝对路径。
 * @returns uri 或 null（不在库内）。
 */
export function toUri(dir, file) {
  try {
    const rel = relative(dir, file)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
    return rel.split(sep).join('/')
  } catch {
    return null
  }
}

/**
 * 把 uri 解析成库内绝对路径（拒绝越界、非 .md）。
 * @param dir - 记忆库路径。
 * @param uri - 相对路径。
 * @returns 绝对路径或 null。
 */
export function resolveUri(dir, uri) {
  if (typeof uri !== 'string' || uri.trim() === '') return null
  const text = uri.trim().split('\\').join('/')
  if (text.startsWith('/') || isAbsolute(text)) return null
  const cleaned = normalize(text)
  if (cleaned.startsWith('..') || cleaned.split('/').includes('..')) return null
  if (!cleaned.endsWith('.md')) return null
  const root = normalize(dir)
  const full = normalize(join(root, cleaned))
  if (full !== root && !full.startsWith(`${root}${sep}`)) return null
  return full
}

/**
 * 解析一条 Markdown 记忆文件。
 * @param dir - 记忆库路径。
 * @param file - 绝对路径。
 * @param uri - 相对 uri。
 * @returns 条目或 null。
 */
async function readEntryFile(dir, file, uri) {
  try {
    const raw = await readFile(file, 'utf8')
    const { meta, body } = parseFrontmatter(raw)
    const info = await stat(file)
    const type = normalizeType(meta.type, uri)
    if (type === null) return null
    const title = typeof meta.title === 'string' && meta.title.trim() !== ''
      ? meta.title.trim()
      : firstHeading(body) ?? basename(file, '.md')
    return {
      uri,
      path: file,
      id: typeof meta.id === 'string' ? meta.id : basename(file, '.md'),
      type,
      title,
      tags: Array.isArray(meta.tags) ? meta.tags.map((tag) => String(tag)) : [],
      created: typeof meta.created === 'string' ? meta.created : isoTime(info.mtime),
      updated: typeof meta.updated === 'string' ? meta.updated : isoTime(info.mtime),
      updatedAt: typeof meta.updated === 'string' ? Date.parse(meta.updated) || info.mtimeMs : info.mtimeMs,
      source: typeof meta.source === 'string' ? meta.source : undefined,
      confidence: typeof meta.confidence === 'number' ? meta.confidence : undefined,
      links: Array.isArray(meta.links) ? meta.links.map((link) => String(link)) : [],
      question: typeof meta.question === 'string' ? meta.question : undefined,
      answer: Array.isArray(meta.answer) ? meta.answer.map((item) => String(item)) : undefined,
      body,
      size: info.size
    }
  } catch {
    return null
  }
}

/**
 * 从 uri 或 front-matter 推断类型；未知目录返回 null。
 * @param type - front-matter 的 type。
 * @param uri - 相对 uri。
 * @returns 类型或 null。
 */
function normalizeType(type, uri) {
  if (typeof type === 'string' && MEMORY_TYPES.includes(type)) return type
  const sub = uri.split('/').slice(0, 2).join('/')
  const hit = Object.entries(TYPE_DIRS).find(([, dir]) => dir === sub)
  return hit === undefined ? null : hit[0]
}

/**
 * 解析 front-matter（容忍人工手写的未加引号 YAML 标量）。
 * @param text - 文件全文。
 * @returns `{ meta, body }`。
 */
export function parseFrontmatter(text) {
  const source = String(text ?? '')
  if (!source.startsWith('---\n')) return { meta: {}, body: source }
  const end = source.indexOf('\n---\n', 4)
  if (end === -1) return { meta: {}, body: source }
  const metaText = source.slice(4, end)
  const body = source.slice(end + 5)
  const meta = {}
  for (const line of metaText.split('\n')) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/u.exec(line)
    if (match === null) continue
    meta[match[1]] = parseScalar(match[2])
  }
  return { meta, body }
}

/**
 * 解析一个标量值。
 * @param raw - 冒号后面的原文。
 * @returns 解析后的值。
 */
function parseScalar(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed === 'object' || typeof parsed === 'number' || typeof parsed === 'boolean' || typeof parsed === 'string') return parsed
  } catch {
    /* 不是 JSON：按 YAML 子集处理 */
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1)
    if (inner.trim() === '') return []
    return inner.split(',').map((item) => item.trim().replace(/^["']|["']$/gu, '')).filter(Boolean)
  }
  return text.replace(/^["']|["']$/gu, '')
}

/**
 * 渲染 front-matter + 正文。
 * @param meta - 字段。
 * @param body - 正文。
 * @returns 文件全文。
 */
export function renderFrontmatter(meta, body) {
  const fields = []
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) fields.push(`${key}: [${value.map((item) => JSON.stringify(String(item))).join(', ')}]`)
    else if (typeof value === 'number' || typeof value === 'boolean') fields.push(`${key}: ${value}`)
    else fields.push(`${key}: ${JSON.stringify(String(value))}`)
  }
  return `---\n${fields.join('\n')}\n---\n${body === '' ? '\n' : `\n${body}`}`
}

/**
 * 在 front-matter 里把 updated 改成新时间（没有就不加）。
 * @param raw - 文件原文。
 * @param updated - 新时间串。
 * @returns 新原文。
 */
function bumpUpdated(raw, updated) {
  if (!raw.startsWith('---\n')) return raw
  const end = raw.indexOf('\n---\n', 4)
  if (end === -1) return raw
  const head = raw.slice(0, end)
  const line = /^(updated:)\s*(.*)$/mu
  if (line.test(head)) return raw.replace(line, `updated: ${JSON.stringify(updated)}`)
  const withUpdated = `${head}\nupdated: ${JSON.stringify(updated)}${raw.slice(end)}`
  return withUpdated
}

/**
 * 列出目录下的 .md 文件（递归，跳过隐藏目录）。
 * @param dir - 目录。
 * @returns 绝对路径数组。
 */
async function listMarkdown(dir) {
  let list
  try {
    list = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const files = []
  for (const item of list) {
    if (item.name.startsWith('.')) continue
    const full = join(dir, item.name)
    if (item.isDirectory()) {
      files.push(...await listMarkdown(full))
    } else if (item.isFile() && item.name.endsWith('.md')) {
      files.push(full)
    }
  }
  return files
}

/**
 * 原子写文件（同目录临时文件 + rename）。
 * @param file - 目标。
 * @param text - 内容。
 */
async function writeAtomic(file, text) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  await writeFile(temporary, text, 'utf8')
  await rename(temporary, file)
}

/**
 * 文件是否存在。
 * @param file - 绝对路径。
 * @returns 是否存在。
 */
async function exists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

/**
 * 正文里第一个 `#` 标题。
 * @param body - 正文。
 * @returns 标题或 undefined。
 */
function firstHeading(body) {
  const match = /^#\s+(.+)$/mu.exec(String(body ?? ''))
  return match === null ? undefined : match[1].trim()
}

/**
 * 本地 ISO 时间串。
 * @param value - Date。
 * @returns 文本。
 */
export function isoTime(value) {
  const date = value instanceof Date ? value : new Date(value)
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/**
 * 短日期：`YYYY-MM-DD`。
 * @param iso - 时间串。
 * @returns 文本。
 */
export function shortDate(iso) {
  return String(iso ?? '').slice(0, 10)
}

/**
 * 补零。
 * @param value - 数字。
 * @returns 两位文本。
 */
function pad(value) {
  return String(value).padStart(2, '0')
}

/**
 * 取 basename（不带扩展名）。
 * @param file - 路径。
 * @param ext - 扩展名。
 * @returns 名称。
 */
function basename(file, ext) {
  const name = file.split(sep).pop() ?? ''
  return ext !== undefined && name.endsWith(ext) ? name.slice(0, -ext.length) : name
}

/** 真实路径（用于判定两个目录是否同一处；失败返回规范化路径）。 */
export async function canonicalDir(path) {
  try {
    return normalize(await realpath(path))
  } catch {
    return normalize(path)
  }
}
