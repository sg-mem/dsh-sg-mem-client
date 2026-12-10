/**
 * @module lib/embedding
 *
 * **可选的语义向量层。**
 *
 * 默认关闭（配置 `embeddingEnabled = false`）。打开后：
 * - 写入 / 编辑记忆时按 `title + tags + 正文（截断 4000 字）` 算向量，缓存在
 *   `.state/vectors.json`（key = uri，hash 变了才重算）；
 * - 检索时算 query 向量，与缓存余弦相似度合并进排序。
 *
 * 端点只认 OpenAI 兼容的 `POST {baseURL}/embeddings`（body `{ model, input }`）。
 * API key 走 DSH 的 credentials 服务按「引用名」解析（如 `NEWAPI_WENDING_API_KEY`），
 * 不落明文、不缓存跨操作（配置改完下一次检索即生效）。
 *
 * 任何失败都**不阻断**记忆读写与检索：降级成纯关键词，并把原因写进 `note`。
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { vectorsPathOf } from './library.js'

/** 一次请求最多送多少条文本。 */
const BATCH = 64

/** 向量缓存版本。 */
const STORE_VERSION = 1

/**
 * 从 volatile 配置里读 embedding 设置。
 * @param config - Config 快照。
 * @returns `{ enabled, baseURL, model, apiKeyEnv }`。
 */
export function readEmbeddingConfig(config) {
  const enabled = read(config, 'embeddingEnabled') === true
  const baseURL = String(read(config, 'embeddingBaseURL') ?? '').trim()
  const model = String(read(config, 'embeddingModel') ?? '').trim()
  const apiKeyEnv = String(read(config, 'embeddingApiKeyEnv') ?? '').trim()
  return { enabled, baseURL, model, apiKeyEnv }
}

/**
 * 读一个 volatile 配置字段（容错：缺字段返回 undefined）。
 * @param config - 配置。
 * @param key - 字段。
 * @returns 值。
 */
function read(config, key) {
  try {
    return config?.[key]?.get?.()
  } catch {
    return undefined
  }
}

/**
 * 判断向量层是否真的可用。
 * @param embedding - {@link readEmbeddingConfig} 的结果。
 * @returns `{ ok:true }` 或 `{ ok:false, reason }`。
 */
export function embeddingReady(embedding) {
  if (embedding.enabled !== true) return { ok: false, reason: '向量检索未开启（设置 → 记忆库）' }
  if (embedding.baseURL === '') return { ok: false, reason: '向量检索缺少 baseURL' }
  if (embedding.model === '') return { ok: false, reason: '向量检索缺少 model' }
  return { ok: true }
}

/**
 * 解析 API key（引用名 → 明文）。
 * @param ctx - 插件上下文（可能有 credentials 服务）。
 * @param ref - 凭据引用名（空表示端点不需要鉴权）。
 * @returns key 或 undefined。
 */
export async function resolveApiKey(ctx, ref) {
  if (typeof ref !== 'string' || ref.trim() === '') return undefined
  try {
    const credentials = ctx?.get?.('credentials')
    if (credentials === undefined || typeof credentials.resolve !== 'function') return undefined
    const resolved = await credentials.resolve(ref)
    return typeof resolved?.value === 'string' && resolved.value !== '' ? resolved.value : undefined
  } catch {
    return undefined
  }
}

/**
 * 调一次 embedding 接口。
 * @param options - `baseURL`、`model`、`apiKey`、`texts`、`fetchImpl`、`timeoutMs`。
 * @returns 向量数组（与 texts 等长）。
 */
export async function embedTexts(options) {
  const texts = Array.isArray(options.texts) ? options.texts : []
  if (texts.length === 0) return []
  const url = `${String(options.baseURL).replace(/\/+$/u, '')}/embeddings`
  const headers = { 'content-type': 'application/json' }
  if (typeof options.apiKey === 'string' && options.apiKey !== '') headers.authorization = `Bearer ${options.apiKey}`
  const fetchImpl = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20000)
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: options.model, input: texts }),
      signal: controller.signal
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`embedding 接口 ${response.status}${text === '' ? '' : `：${text.slice(0, 200)}`}`)
    }
    const json = await response.json()
    const data = Array.isArray(json?.data) ? json.data : []
    const vectors = data.map((item) => Array.isArray(item?.embedding) ? item.embedding.map(Number) : null)
    if (vectors.length !== texts.length || vectors.some((vector) => vector === null)) {
      throw new Error('embedding 返回条数或形状不对')
    }
    return vectors
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 余弦相似度。
 * @param a - 向量。
 * @param b - 向量。
 * @returns 相似度（-1..1）；维度不一致返回 0。
 */
export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let left = 0
  let right = 0
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index]
    left += a[index] * a[index]
    right += b[index] * b[index]
  }
  if (left === 0 || right === 0) return 0
  return dot / Math.sqrt(left * right)
}

/**
 * 条目内容的指纹（标题 / 标签 / 正文决定向量是否需要重算）。
 * @param entry - 扫描条目。
 * @returns hash。
 */
export function entryHash(entry) {
  return createHash('sha1')
    .update(`${entry.title}\n${entry.tags.join(',')}\n${String(entry.body ?? '').slice(0, 4000)}`)
    .digest('hex')
}

/**
 * 读向量缓存。
 * @param dir - 记忆库路径。
 * @returns 缓存对象。
 */
export async function loadVectors(dir) {
  try {
    const parsed = JSON.parse(await readFile(vectorsPathOf(dir), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== STORE_VERSION) return { version: STORE_VERSION, model: '', entries: {} }
    const entries = parsed.entries !== null && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries) ? parsed.entries : {}
    return { version: STORE_VERSION, model: typeof parsed.model === 'string' ? parsed.model : '', entries }
  } catch {
    return { version: STORE_VERSION, model: '', entries: {} }
  }
}

/**
 * 保证这些条目都有当前模型的向量。
 * @param options - `dir`、`entries`、`embedding`、`apiKey`、`fetchImpl`。
 * @returns `{ vectors: Map<uri, number[]>, model, note? }`。
 */
export async function ensureVectors(options) {
  const { dir, entries, embedding } = options
  const store = await loadVectors(dir)
  if (store.model !== '' && store.model !== embedding.model) store.entries = {}
  store.model = embedding.model
  const vectors = new Map()
  const missing = []
  for (const entry of entries) {
    const hash = entryHash(entry)
    const cached = store.entries[entry.uri]
    if (cached !== undefined && cached.hash === hash && Array.isArray(cached.vector)) {
      vectors.set(entry.uri, cached.vector)
    } else {
      missing.push({ entry, hash })
    }
  }
  let note
  for (let offset = 0; offset < missing.length; offset += BATCH) {
    const batch = missing.slice(offset, offset + BATCH)
    try {
      const computed = await embedTexts({
        baseURL: embedding.baseURL,
        model: embedding.model,
        apiKey: options.apiKey,
        texts: batch.map(({ entry }) => `${entry.title}\n${entry.tags.join(' ')}\n${String(entry.body ?? '').slice(0, 4000)}`),
        fetchImpl: options.fetchImpl
      })
      for (const [index, { entry, hash }] of batch.entries()) {
        const vector = computed[index]
        if (!Array.isArray(vector)) continue
        vectors.set(entry.uri, vector)
        store.entries[entry.uri] = { hash, vector }
      }
    } catch (error) {
      note = `向量层降级为关键词：${error instanceof Error ? error.message : String(error)}`
      break
    }
  }
  // 丢掉已不存在的条目，控制缓存体积。
  const live = new Set(entries.map((entry) => entry.uri))
  for (const uri of Object.keys(store.entries)) if (!live.has(uri)) delete store.entries[uri]
  await saveVectors(dir, store).catch(() => undefined)
  return { vectors, model: embedding.model, note }
}

/**
 * 写向量缓存（原子写）。
 * @param dir - 记忆库路径。
 * @param store - 缓存对象。
 */
export async function saveVectors(dir, store) {
  const { writeFile, rename } = await import('node:fs/promises')
  const file = vectorsPathOf(dir)
  const temporary = `${file}.tmp`
  await writeFile(temporary, JSON.stringify(store), 'utf8')
  await rename(temporary, file)
}
