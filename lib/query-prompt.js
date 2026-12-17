/**
 * @module lib/query-prompt
 *
 * 召回检索词模板（决策 D7）：`recall.query_prompt` 渲染成服务端 `recall` 的 `query`。
 *
 * 服务端 `recall` 有两个种子字段：`query`（检索词）与 `context`（种子文本）。客户端原先
 * 只发 `context`（会话标题），**本轮用户的具体问题根本没参与检索**（W13）。这里补上。
 *
 * 规则：
 * - 只认四个变量：`{title}`（120 字）、`{cwd}`（200 字）、`{project_id}`、`{user}`（200 字）；
 * - 未知的 `{name}`（小写变量名）**原样保留**并写 `note`；
 * - **不展开 `${VAR}`**（不读进程环境，与"客户端零 env"同源）——大写变量名不在替换范围内；
 * - 渲染后 trim、折叠连续空白/换行；总长上限 500 字符，超出截断并写 `note`；
 * - 渲染结果为空 ⇒ 调用方不发 `query`，服务端继续用 `context`（与今天行为一致）。
 */

/** 检索词总长上限。 */
export const QUERY_MAX_CHARS = 500

/** 变量 -> 截断长度（`undefined` = 不截断）。 */
const VARIABLES = {
  title: 120,
  cwd: 200,
  project_id: undefined,
  user: 200
}

/**
 * 截断一个变量值（不截断则不处理）。
 * @param value - 原文。
 * @param limit - 上限字符数。
 * @returns 截断后的值。
 */
function clip(value, limit) {
  const text = typeof value === 'string' ? value : ''
  if (limit === undefined) return text
  return text.length > limit ? text.slice(0, limit) : text
}

/**
 * 渲染检索词模板。
 * @param template - `recall.query_prompt` 原文。
 * @param variables - `{ title, cwd, project_id, user }`。
 * @returns `{ query, notes }`；`query` 为空表示不发 `query`。
 */
export function renderQueryPrompt(template, variables = {}) {
  const notes = []
  const source = typeof template === 'string' ? template : ''
  if (source.trim() === '') return { query: '', notes }
  const unknown = new Set()
  const rendered = source.replace(/\{([a-z_]+)\}/gu, (raw, name) => {
    if (!Object.hasOwn(VARIABLES, name)) {
      unknown.add(name)
      return raw
    }
    return clip(variables[name], VARIABLES[name])
  })
  if (unknown.size > 0) {
    notes.push(`recall.query_prompt 里有未知变量：${[...unknown].map((name) => `{${name}}`).join('、')}（已原样保留）。`)
  }
  let query = rendered.replace(/\s+/gu, ' ').trim()
  if (query.length > QUERY_MAX_CHARS) {
    query = query.slice(0, QUERY_MAX_CHARS)
    notes.push(`recall.query_prompt 渲染结果超过 ${QUERY_MAX_CHARS} 字符，已截断。`)
  }
  return { query, notes }
}
