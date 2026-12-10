/**
 * @module lib/state
 *
 * 决策库私有的会话登记表（`<库>/.state/state.json`）。
 *
 * 落盘两条硬规矩（照 `gitea_task_issues/lib/store.js` 的做法）：
 * 1. **原子替换**：先写同目录临时文件再 `rename`，进程被杀不会留下半个 JSON。
 * 2. **串行写入**：所有变更走一条 Promise 链，读-改-写不会互相覆盖。
 *
 * 文件内容只影响「复用哪条会话」，丢了就丢登记，不丢已有决策（决策文件在 `decisions/`）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 状态文件结构版本；加字段不改它，改语义才动。 */
export const STATE_VERSION = 1

/**
 * 空状态。
 * @returns 全新的状态对象。
 */
export function emptyState() {
  return { version: STATE_VERSION, sessions: {}, lastQuestion: null }
}

/**
 * 读状态文件：不存在、坏 JSON、形状不对都退回空状态并把原因放进 `error`。
 * @param file - `state.json` 绝对路径。
 * @returns `{ state, error }`。
 */
export async function readState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { state: emptyState(), error: 'state.json 不是一个对象，已按空状态处理' }
    }
    const sessions = parsed.sessions !== null && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)
      ? parsed.sessions
      : {}
    for (const [key, entry] of Object.entries(sessions)) {
      if (entry === null || typeof entry !== 'object' || typeof entry.sessionId !== 'string') delete sessions[key]
    }
    return {
      state: {
        version: STATE_VERSION,
        sessions,
        lastQuestion: parsed.lastQuestion !== null && typeof parsed.lastQuestion === 'object' ? parsed.lastQuestion : null
      },
      error: null
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: emptyState(), error: null }
    return { state: emptyState(), error: `state.json 读取失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 创建串行的状态存储。
 * @param file - `state.json` 绝对路径。
 * @returns `{ file, read(), update(mutator) }`。
 */
export function createStateStore(file) {
  let tail = Promise.resolve()
  let cache = null

  /**
   * 读状态；首次读会落缓存，`update` 之后缓存同步更新。
   * @returns `{ state, error }`（返回的是**副本**，调用方随便改）。
   */
  async function read() {
    if (cache !== null) return { state: structuredClone(cache), error: null }
    const loaded = await readState(file)
    cache = loaded.state
    return { state: structuredClone(loaded.state), error: loaded.error }
  }

  /**
   * 读-改-写一次。`mutator` 直接改传入的状态对象（或返回新对象）。
   * 写失败不抛，返回 `{ ok:false, message }`，调用方决定怎么报。
   * @param mutator - 变更函数。
   * @returns `{ ok:true, state }` 或 `{ ok:false, message }`。
   */
  function update(mutator) {
    const task = tail.then(async () => {
      const loaded = await readState(file)
      const draft = loaded.state
      const result = mutator(draft)
      const next = result !== null && typeof result === 'object' ? result : draft
      try {
        await mkdir(dirname(file), { recursive: true })
        const temporary = `${file}.tmp`
        await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
        await rename(temporary, file)
        cache = next
        return { ok: true, state: structuredClone(next) }
      } catch (error) {
        return { ok: false, message: `state.json 写入失败：${error instanceof Error ? error.message : String(error)}` }
      }
    })
    tail = task.then(() => undefined, () => undefined)
    return task
  }

  return { file, read, update }
}
