/**
 * @module lib/search
 *
 * **记忆检索：关键词打分 + 可选向量融合。**
 *
 * 纯本地实现：扫描 `memories/`、`resources/`、`decisions/` 的 Markdown，按
 * 标题 / 标签 / 正文 / uri 命中打分（中文按二元组切词，英文按单词）。
 * 向量层打开时（见 `lib/embedding.js`），余弦相似度加权进排序；任何向量失败都退化成
 * 纯关键词，并在结果里带 `note`。
 *
 * 不建倒排索引：记忆库通常只有几百条，直接扫 + 打分是毫秒级，且不会出现「索引过期」。
 */
import { ensureVectors, entryHash, cosine, embeddingReady, readEmbeddingConfig, resolveApiKey } from './embedding.js'
import { scanEntries } from './library.js'

/** 关键词与向量的默认权重。 */
const KEYWORD_WEIGHT = 0.6
/** 向量权重。 */
const VECTOR_WEIGHT = 0.4

/**
 * 把查询切成关键词。
 * @param query - 原始查询。
 * @returns `{ tokens, phrase }`。
 */
export function tokenize(query) {
  const text = String(query ?? '').toLowerCase().trim()
  const tokens = new Set()
  for (const word of text.match(/[a-z0-9_]+/gu) ?? []) {
    if (word.length >= 2) tokens.add(word)
  }
  for (const run of text.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    if (run.length === 1) tokens.add(run)
    for (let index = 0; index + 1 < run.length; index += 1) tokens.add(run.slice(index, index + 2))
    if (run.length <= 8) tokens.add(run)
  }
  return { tokens: [...tokens], phrase: text }
}

/**
 * 一条条目的关键词得分。
 * @param entry - 扫描条目。
 * @param terms - {@link tokenize} 的结果。
 * @returns 分数。
 */
export function keywordScore(entry, terms) {
  const title = String(entry.title ?? '').toLowerCase()
  const tags = entry.tags.map((tag) => tag.toLowerCase())
  const body = String(entry.body ?? '').toLowerCase()
  const uri = String(entry.uri ?? '').toLowerCase()
  let score = 0
  for (const token of terms.tokens) {
    if (title.includes(token)) score += 6
    if (tags.some((tag) => tag.includes(token))) score += 4
    if (body.includes(token)) score += 1
    if (uri.includes(token)) score += 2
  }
  if (terms.phrase !== '') {
    if (title.includes(terms.phrase)) score += 8
    if (body.includes(terms.phrase)) score += 3
  }
  // 轻微的时间偏好：越新越靠前，但不压过内容命中。
  const days = Math.max(0, (Date.now() - Number(entry.updatedAt ?? 0)) / 86400000)
  score += Math.max(0, 1 - days / 180) * 1.5
  return score
}

/**
 * 在正文里截一段包含命中词的摘要。
 * @param entry - 条目。
 * @param terms - 关键词。
 * @returns 摘要文本。
 */
export function snippetOf(entry, terms) {
  const text = String(entry.body ?? '').replace(/\s+/gu, ' ').trim()
  if (text === '') return ''
  const candidates = [...terms.tokens, terms.phrase].filter((token) => token !== '')
  let at = -1
  for (const token of candidates) {
    const index = text.toLowerCase().indexOf(token)
    if (index !== -1 && (at === -1 || index < at)) at = index
  }
  const start = Math.max(0, at === -1 ? 0 : at - 60)
  const slice = text.slice(start, start + 200)
  return `${start === 0 ? '' : '…'}${slice}${start + 200 < text.length ? '…' : ''}`
}

/**
 * 检索记忆库。
 * @param options - `dir`、`query`、`type`、`tags`、`limit`、`ctx`、`config`、`fetchImpl`。
 * @returns `{ results, mode, note?, total }`。
 */
export async function searchMemory(options) {
  const query = String(options.query ?? '').trim()
  if (query === '') return { results: [], mode: 'keyword', note: 'query 不能为空。', total: 0 }
  const terms = tokenize(query)
  const all = await scanEntries(options.dir)
  let entries = all
  if (typeof options.type === 'string' && options.type !== '') {
    entries = entries.filter((entry) => entry.type === options.type)
  }
  if (Array.isArray(options.tags) && options.tags.length > 0) {
    const wanted = options.tags.map((tag) => String(tag).toLowerCase())
    entries = entries.filter((entry) => entry.tags.some((tag) => wanted.includes(tag.toLowerCase())))
  }
  if (entries.length === 0) return { results: [], mode: 'keyword', total: 0 }

  const scored = entries.map((entry) => ({ entry, keyword: keywordScore(entry, terms) }))
  const maxKeyword = Math.max(...scored.map((item) => item.keyword), 0)
  let mode = 'keyword'
  let note
  const embedding = readEmbeddingConfig(options.config)
  const ready = embeddingReady(embedding)
  if (ready.ok === true) {
    try {
      const apiKey = await resolveApiKey(options.ctx, embedding.apiKeyEnv)
      const { vectors, note: vectorNote } = await ensureVectors({
        dir: options.dir,
        entries,
        embedding,
        apiKey,
        fetchImpl: options.fetchImpl
      })
      note = vectorNote
      if (vectors.size > 0) {
        const { embedQuery } = await import('./embedding.js')
        const queryVector = await embedQuery({
          baseURL: embedding.baseURL,
          model: embedding.model,
          apiKey,
          text: query,
          fetchImpl: options.fetchImpl
        })
        mode = 'hybrid'
        for (const item of scored) {
          const vector = vectors.get(item.entry.uri)
          item.vector = Array.isArray(vector) ? (cosine(queryVector, vector) + 1) / 2 : 0
        }
      }
    } catch (error) {
      note = `向量检索降级为关键词：${error instanceof Error ? error.message : String(error)}`
    }
  } else {
    note = ready.reason
  }

  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.min(50, Number(options.limit)) : 8
  const scoredSorted = scored.sort((left, right) => combinedScore(right) - combinedScore(left))
  const results = scoredSorted.slice(0, limit).map(({ entry, keyword, vector }) => compact({
    uri: entry.uri,
    type: entry.type,
    title: entry.title,
    tags: entry.tags,
    score: Number(combinedScore({ keyword, vector, maxKeyword }).toFixed(3)),
    keywordScore: Number((maxKeyword === 0 ? 0 : keyword / maxKeyword).toFixed(3)),
    vectorScore: typeof vector === 'number' ? Number(vector.toFixed(3)) : undefined,
    updated: entry.updated,
    snippet: snippetOf(entry, terms)
  }))
  return { results, mode, note, total: entries.length }
}

/**
 * 合并分：关键词归一化后与向量加权。
 * @param item - `keyword`、`vector?`、`maxKeyword`。
 * @returns 分数（0..1 左右）。
 */
function combinedScore(item) {
  const keyword = item.maxKeyword === undefined
    ? item.keyword
    : item.maxKeyword === 0 ? 0 : item.keyword / item.maxKeyword
  if (typeof item.vector !== 'number') return keyword
  return keyword * KEYWORD_WEIGHT + item.vector * VECTOR_WEIGHT
}

/**
 * 去掉 undefined 字段（工具输出必须是无损 JSON）。
 * @param object - 对象。
 * @returns 清理后的对象。
 */
export function compact(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined))
}

export { entryHash }
