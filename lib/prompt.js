/**
 * @module lib/prompt
 *
 * 投进决策会话的那条普通用户消息的正文。
 *
 * 刻意写成「可执行的工单」而不是一句自然语言：决策会话只看这一条消息，
 * 它需要知道问题、选项、已知信息、约束，以及**必须用 dsh_decision_answer 交付**。
 */
import { randomUUID } from 'node:crypto'

/**
 * 生成提问消息正文。
 * @param input - `question`、`type`、`options`、`context`、`constraints`、`questionId`、`decisionId`。
 * @returns 正文（Markdown）。
 */
export function buildAskPrompt(input) {
  const typeLabel = input.type === 'single' ? '单选（single）' : input.type === 'multi' ? '多选（multi）' : '文本（text）'
  const lines = [
    `【决策请求 ${input.questionId}】`,
    '',
    '## 问题',
    '',
    input.question,
    '',
    `## 类型`,
    '',
    typeLabel,
    ''
  ]
  if (input.options.length > 0) {
    lines.push('## 选项', '')
    for (const option of input.options) {
      lines.push(`- \`${option.label}\`${option.description === undefined ? '' : ` —— ${option.description}`}`)
    }
    lines.push('')
  }
  lines.push('## 已知信息', '', input.context === undefined || input.context.trim() === '' ? '（发起方没有提供；如果缺少关键事实，不要猜，走 need_info）' : input.context.trim(), '')
  lines.push('## 约束', '', input.constraints.length === 0 ? '（未提供）' : input.constraints.map((item) => `- ${item}`).join('\n'), '')
  lines.push(
    '## 交付要求',
    '',
    '1. **先查记忆**：读 `MEMORY.md`，再用 `memory_search` 按问题里的关键词检索相关记忆（偏好/实体/事件/经验/历史决策）；相关条目用 `memory_read` 读原文。记忆与本次 context 冲突时以 context 为准，并在 rationale 里说明。',
    '2. 分析完成后**必须**调用 `dsh_decision_answer`，它会把结论交回发起提问的 Agent；调用时把下面这串 `questionId` 一并传入（同一会话可能同时有一条已超时的旧问题，靠它精确配对）。',
    '3. `status = "decided"`：`selected` 逐字等于上面的选项标签（single 恰好 1 个；multi ≥1 个；text 型问题填 `answer.text`）。',
    '4. `status = "need_info"`：把缺的事实逐条写进 `missing`，发起方会补充后重问。',
    `5. questionId = \`${input.questionId}\`；决策 id = \`${input.decisionId}\`。记录由插件/服务落盘，**不要自己写文件**。`,
    ''
  )
  return lines.join('\n')
}

/**
 * 一次提问的稳定 id（用于待答登记与日志）。
 * @returns UUID 文本。
 */
export function newQuestionId() {
  return randomUUID()
}
