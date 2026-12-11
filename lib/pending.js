/**
 * @module lib/pending
 *
 * 待答问题登记表：`callId → { questionId, decisionSessionId, resolver, expired }`。
 *
 * 三件事靠它：
 * 1. 宿主工具等回答 —— 等的是这里的一个 Promise；
 * 2. `dsh_decision_answer` 认领「这条回答是给哪个提问的」—— 优先按回答里回带的 `questionId`，
 *    没带才退回「本会话恰好一条」；
 * 3. 并发护栏 —— 表满（`maxPending`）或同一会话已有**未超时**的待答时不接新问题。
 *
 * **超时的条目不会立刻删**：只标记 `expired` 并给一段宽限（`LATE_GRACE_MS`）。这样决策员
 * 迟到的回答仍然能落盘（`delivered=false`），而不会因为「登记没了」把结论丢掉。
 * 宽限期内如果同一会话又来了新问题，两条登记会同时存在 —— 此时**必须**用 `questionId`
 * 区分，回答里没带 id 就拒绝（宁可让决策员重答，也不能把旧结论记到新问题上）。
 */
import { randomUUID } from 'node:crypto'

/** 超时条目保留多久（毫秒）：决策员收尾慢一点也能把结论落盘。 */
export const LATE_GRACE_MS = 30 * 60 * 1000

/**
 * 创建登记表（插件单例）。
 * @param options - `graceMs`（迟到回答宽限，探针可缩短）、`now`（取时函数）。
 * @returns 登记表。
 */
export function createPendingTable(options = {}) {
  const graceMs = options.graceMs ?? LATE_GRACE_MS
  const now = options.now ?? (() => Date.now())
  /** callId → entry */
  const entries = new Map()

  /**
   * 清掉超过宽限期的超时条目（它们已经不可能再被落到任何地方）。
   * @returns 清掉的条数。
   */
  function sweep() {
    let removed = 0
    for (const [callId, entry] of entries) {
      if (entry.expired === true && entry.expiresAt !== undefined && now() > entry.expiresAt) {
        entries.delete(callId)
        removed += 1
      }
    }
    return removed
  }

  /**
   * 新增一条登记。
   * @param input - `callId`、`decisionSessionId`、`question`、`request`、`questionId`（可省略）。
   * @returns `{ ok:true, entry }` 或 `{ ok:false, message, kind, waiting }`。
   */
  function add(input) {
    sweep()
    // 只有**未超时**的待答才算「会话忙」：超时的那条已经不会交付给宿主了。
    const busy = [...entries.values()]
      .filter((entry) => entry.decisionSessionId === input.decisionSessionId && entry.expired !== true)
    if (busy.length >= 1) {
      return {
        ok: false,
        kind: 'session-busy',
        message: `这条决策会话已有 ${busy.length} 个待答问题（${busy.map((entry) => entry.questionId).join('、')}），请等它先回答完再提问。`,
        waiting: busy
      }
    }
    const entry = {
      callId: input.callId,
      questionId: input.questionId ?? randomUUID(),
      decisionSessionId: input.decisionSessionId,
      question: input.question,
      request: input.request,
      createdAt: now(),
      expired: false,
      expiresAt: undefined,
      ...Promise.withResolvers()
    }
    entries.set(entry.callId, entry)
    return { ok: true, entry }
  }

  /**
   * 按 callId 取登记。
   * @param callId - 工具调用 id。
   * @returns entry 或 undefined。
   */
  function of(callId) {
    return entries.get(callId)
  }

  /**
   * 某个决策会话当前的登记（含宽限期内的超时条目）。
   * @param decisionSessionId - 会话 id。
   * @returns 条目数组（按创建时间正序）。
   */
  function ofSession(decisionSessionId) {
    sweep()
    return [...entries.values()]
      .filter((entry) => entry.decisionSessionId === decisionSessionId)
      .sort((left, right) => left.createdAt - right.createdAt)
  }

  /**
   * 交付回答：解析 Promise 并移除。
   * @param callId - 工具调用 id。
   * @param value - 回答值。
   * @returns 是否有对应的登记。
   */
  function settle(callId, value) {
    const entry = entries.get(callId)
    if (entry === undefined) return false
    entries.delete(callId)
    entry.resolve(value)
    return true
  }

  /**
   * 标记超时：保留登记（供迟到的回答落盘），不解析 Promise。
   * @param callId - 工具调用 id。
   * @returns 是否有对应的登记。
   */
  function expire(callId) {
    const entry = entries.get(callId)
    if (entry === undefined) return false
    entry.expired = true
    entry.expiresAt = now() + graceMs
    return true
  }

  /**
   * 丢弃一条登记（取消、异常路径无条件调用，避免泄漏）。
   * @param callId - 工具调用 id。
   * @returns 是否有对应的登记。
   */
  function drop(callId) {
    return entries.delete(callId)
  }

  return {
    add,
    of,
    ofSession,
    settle,
    expire,
    drop,
    sweep,
    /** 当前登记条数（含宽限期内的超时条目）。 */
    size() {
      return entries.size
    },
    /** 全部登记（诊断用）。 */
    list() {
      return [...entries.values()].map((entry) => ({
        callId: entry.callId,
        questionId: entry.questionId,
        decisionSessionId: entry.decisionSessionId,
        question: entry.question,
        createdAt: entry.createdAt,
        expired: entry.expired
      }))
    }
  }
}
