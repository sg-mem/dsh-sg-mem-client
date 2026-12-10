/**
 * @module lib/records
 *
 * 决策记录落盘：
 * - 一条决策一个文件 `decisions/<id>.md`（YAML front-matter + 人能直接读的正文）；
 * - `INDEX.md` 插一行「时间 · 问题 → 结论（置信度）」。
 *
 * **谁写**：插件写。决策会话只负责分析并调用 `decision_answer`（它的回答里已经有
 * 结论、理由、被否选项、置信度），插件据此落盘，避免「会话写一份、插件再写一份」
 * 的撞车（`AGENTS.md` 里明确禁止决策员自己写库）。
 *
 * 写盘一律「同目录临时文件 + rename」；INDEX.md 追加失败不阻断回答（记录文件才是主证据）。
 */
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { recordPathOf } from './library.js'

/**
 * 生成决策 id：`YYYY-MM-DD-<ascii 片段或随机后缀>`。
 * 中文问题落不出 slug，退化成 `q` + 6 位随机十六进制（可读性靠 INDEX 里的一行摘要）。
 * @param question - 问题原文。
 * @param now - 当前时间（可注入，探针用）。
 * @returns 决策 id。
 */
export function decisionIdOf(question, now = new Date()) {
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const ascii = String(question ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 5)
    .join('-')
    .slice(0, 40)
  const tail = ascii !== '' ? ascii.replace(/^-+|-+$/gu, '') : `q${randomSuffix()}`
  return `${date}-${tail}`
}

/**
 * 写一条决策记录（原子写）。
 * @param dir - 决策库路径。
 * @param record - 结构化记录（见 `lib/tools.js` 的调用处）。
 * @returns `{ ok:true, path }` 或 `{ ok:false, message }`。
 */
export async function writeRecord(dir, record) {
  const file = recordPathOf(dir, record.id)
  const existed = await fileExists(file)
  try {
    await mkdir(dirname(file), { recursive: true })
    const body = renderRecord(record)
    const temporary = `${file}.tmp`
    await writeFile(temporary, body, 'utf8')
    await rename(temporary, file)
    return { ok: true, path: file, existed }
  } catch (error) {
    return { ok: false, message: `决策记录写入失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 往 INDEX.md 插一行（时间倒序：插在 `<!-- entries -->` 标记之后）。
 * 标记缺失时退化为追加到末尾；文件不存在时创建。
 * @param dir - 决策库路径。
 * @param line - 已渲染好的一行（不含换行）。
 * @returns `{ ok, message? }`。
 */
export async function appendIndex(dir, line) {
  const file = join(dir, 'INDEX.md')
  try {
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      text = '# 决策库 INDEX\n\n<!-- entries -->\n'
    }
    const marker = '<!-- entries -->'
    const at = text.indexOf(marker)
    const next = at === -1
      ? `${text.replace(/\s+$/u, '')}\n\n${line}\n`
      : `${text.slice(0, at + marker.length)}\n\n${line}${text.slice(at + marker.length).replace(/^/, '\n')}`
    const temporary = `${file}.tmp`
    await writeFile(temporary, next, 'utf8')
    await rename(temporary, file)
    return { ok: true }
  } catch (error) {
    return { ok: false, message: `INDEX.md 更新失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 渲染 INDEX.md 的一行。
 * @param record - 与 {@link writeRecord} 相同的记录。
 * @returns 一行 Markdown。
 */
export function renderIndexLine(record) {
  const when = record.createdAt instanceof Date
    ? `${record.createdAt.getFullYear()}-${pad(record.createdAt.getMonth() + 1)}-${pad(record.createdAt.getDate())} ${pad(record.createdAt.getHours())}:${pad(record.createdAt.getMinutes())}`
    : String(record.createdAt)
  const question = String(record.question ?? '').replace(/\s+/gu, ' ').replace(/[[\]]/gu, '').trim()
  const answer = record.answer.selected.length > 0 ? record.answer.selected.join(' + ') : (record.answer.text ?? '（文本结论）')
  const confidence = Number.isFinite(record.confidence) ? `置信度 ${record.confidence}` : '置信度未给出'
  return `- ${when} · [${question}](decisions/${record.id}.md) → ${answer}（${confidence}）`
}

/**
 * 渲染单条决策文件的全文。
 * @param record - 结构化记录。
 * @returns Markdown 文本。
 */
export function renderRecord(record) {
  // 选项可能是 `{ label, description }` 对象（提问时的结构），也接受纯字符串。
  // 直接对对象做字符串化会把 front-matter 写成 `"[object Object]"`（2026-12-10 真机落盘发现）。
  const options = (record.options ?? []).map((option) => (typeof option === 'string' ? { label: option } : option))
  const quote = (value) => JSON.stringify(String(value ?? ''))
  const front = [
    '---',
    `id: ${record.id}`,
    `created: ${isoString(record.createdAt)}`,
    `type: ${record.type}`,
    `question: ${quote(record.question)}`,
    `options: [${options.map((option) => quote(option?.label)).join(', ')}]`,
    `answer: [${record.answer.selected.map(quote).join(', ')}]`,
    `confidence: ${Number.isFinite(record.confidence) ? record.confidence : 0}`,
    `session: ${quote(record.sessionId)}`,
    `related: [${(record.related ?? []).map(quote).join(', ')}]`,
    '---',
    ''
  ]
  const body = [
    '## 已知信息',
    '',
    (record.context ?? '').trim() === '' ? '（未提供）' : record.context.trim(),
    '',
    '## 约束',
    '',
    options.length === 0 && (record.constraints ?? []).length === 0
      ? '（未提供）'
      : [...options.map((option) => `- 选项「${option.label}」${option.description === undefined ? '' : `：${option.description}`}`),
          ...(record.constraints ?? []).map((item) => `- ${item}`)].join('\n'),
    '',
    '## 结论',
    '',
    `- **选项**：${record.answer.selected.length > 0 ? record.answer.selected.join(' / ') : '（文本结论，见下）'}`,
    record.answer.text !== undefined && record.answer.text.trim() !== '' ? `- **补充**：${record.answer.text.trim()}` : '',
    '',
    '## 推理',
    '',
    record.rationale.trim(),
    '',
    '## 被否决的选项',
    '',
    (record.rejected ?? []).length === 0
      ? '（未记录）'
      : record.rejected.map((item) => `- **${item.option}**：${item.reason}`).join('\n'),
    '',
    '## 待验证点',
    '',
    (record.missing ?? []).length === 0 ? '（未记录）' : record.missing.map((item) => `- ${item}`).join('\n'),
    ''
  ]
  return `${front.join('\n')}\n${body.join('\n')}`.replace(/\n{3,}/gu, '\n\n')
}

/**
 * 文件是否存在（不含目录判定）。
 * @param file - 绝对路径。
 * @returns 是否存在。
 */
async function fileExists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

/**
 * 时间戳补零。
 * @param value - 数字。
 * @returns 两位文本。
 */
function pad(value) {
  return String(value).padStart(2, '0')
}

/**
 * ISO 时间串（本地时区带偏移）。
 * @param value - Date。
 * @returns ISO 文本。
 */
function isoString(value) {
  const date = value instanceof Date ? value : new Date()
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/**
 * 6 位随机十六进制后缀。
 * @returns 文本。
 */
function randomSuffix() {
  return Math.random().toString(16).slice(2, 8)
}
