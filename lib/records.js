/**
 * @module lib/records
 *
 * 决策记录的**兜底**落盘：只在 `dsh_decision_answer` 调 `POST /api/decisions` 失败
 * （记忆服务不可达/报错）时使用。正常路径由后端服务写 `decisions/<id>.md` 并重建
 * `MEMORY.md`。
 *
 * 这是唯一允许插件写记忆库的地方（AGENTS.md 硬约束 4）；格式与后端写的一致，
 * 服务恢复后扫描即可见（同一 id 覆盖，不会重复）。
 */
import { access, mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { recordPathOf } from './library.js'

/**
 * 生成决策 id：`YYYY-MM-DD-<ascii 片段或随机后缀>`。
 * 中文问题落不出 slug，退化成 `q` + 6 位随机十六进制。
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
 * @param dir - 记忆库路径。
 * @param record - 结构化记录（`lib/tools.js` 组装）。
 * @returns `{ ok:true, path, existed }` 或 `{ ok:false, message }`。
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
 * 渲染单条决策文件的全文（与后端 `memory_store.write_decision` 的正文结构一致）。
 * @param record - 结构化记录。
 * @returns Markdown 文本。
 */
export function renderRecord(record) {
  // 选项可能是 `{ label, description }` 对象（提问时的结构），也接受纯字符串。
  const options = (record.options ?? []).map((option) => (typeof option === 'string' ? { label: option } : option))
  const quote = (value) => JSON.stringify(String(value ?? ''))
  const front = [
    '---',
    `id: ${record.id}`,
    `type: decision`,
    `title: ${quote(shortQuestion(record.question))}`,
    `created: ${isoString(record.createdAt)}`,
    `updated: ${isoString(record.createdAt)}`,
    `question: ${quote(record.question)}`,
    `options: [${options.map((option) => quote(option?.label)).join(', ')}]`,
    `selected: [${record.answer.selected.map(quote).join(', ')}]`,
    `answer: [${(record.answer.text === undefined || record.answer.text === '' ? [] : [record.answer.text]).map(quote).join(', ')}]`,
    `status: decided`,
    `confidence: ${Number.isFinite(record.confidence) ? record.confidence : 0}`,
    `source: ${quote(record.sessionId)}`,
    '---',
    ''
  ]
  const body = [
    `# ${String(record.question ?? '').trim()}`,
    '',
    '## 结论',
    '',
    record.answer.selected.length > 0 ? `- ${record.answer.selected.join(' / ')}` : `- ${record.answer.text ?? '（无）'}`,
    '',
    '## 理由',
    '',
    (record.rationale ?? '').trim() === '' ? '（未提供）' : record.rationale.trim(),
    '',
    '## 被否选项',
    '',
    (record.rejected ?? []).length === 0
      ? '（未记录）'
      : record.rejected.map((item) => `- \`${item.option}\`：${item.reason}`).join('\n'),
    ''
  ]
  return `${front.join('\n')}\n${body.join('\n')}`.replace(/\n{3,}/gu, '\n\n')
}

/**
 * 问题摘要（front-matter title）。
 * @param question - 问题。
 * @returns 80 字以内的单行。
 */
function shortQuestion(question) {
  return String(question ?? '').replace(/\s+/gu, ' ').trim().slice(0, 80)
}

/**
 * 文件是否存在。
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
export function isoString(value) {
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
