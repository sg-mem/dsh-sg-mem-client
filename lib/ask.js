/**
 * @module lib/ask
 *
 * 通用工具 `ask`：把需要判断的问题交给 **sg-mem 服务端 agent**，由它检索当前空间记忆、
 * 从候选选项里选一个，并把结论写成决策记录（服务端 `POST /api/v1/decision/solve`）。
 *
 * 为什么不再有本地决策会话：决策能力在服务层（服务器 agent + 检索 + LLM + 落库），
 * 客户端只做一次代理；不会再开子会话、等回答、兜底写盘。
 *
 * 约定：
 * - `options` 可省略：省略时是自由提问，模型只给结论；给了选项时结论会逐字落在某个标签上；
 * - 服务端 agent 未启用 / 没配 LLM → 返回 `{ok:false, message}`（附 note），不抛；
 * - 每次调用现读工作区配置（地址 / 密钥 / 空间），不缓存。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

import { compact } from './util.js'
import { loadClientConfig, requestOptionsOf } from './workspace-config.js'

/** 通用工具名（用户口径：ask 作为通用工具，不再带 dsh_ 前缀）。 */
export const ASK_TOOL = 'ask'

/** 输出契约：服务器决策结果 + 客户端补充的 status。 */
const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    status: { type: 'string', enum: ['decided', 'undecided'] },
    question: { type: 'string' },
    selected: { type: 'string' },
    answer: { type: 'string' },
    rationale: { type: 'string' },
    confidence: { type: 'number' },
    evidence: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          uri: { type: 'string' },
          type: { type: 'string' },
          title: { type: 'string' }
        }
      }
    },
    model: { type: 'string' },
    searchMode: { type: 'string' },
    spaceId: { type: 'string' },
    message: { type: 'string' },
    note: { type: 'string' }
  }
}

/**
 * 选项归一化：接受字符串或 `{label|text|value}` 对象，返回标签数组（逐字用于落库）。
 * @param raw - 模型给的 options。
 * @returns 标签数组。
 * @throws {Error} 选项为空标签或重复时。
 */
export function normalizeOptions(raw) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('options 必须是数组（字符串或 {label} 对象）。')
  const labels = []
  for (const [index, item] of raw.entries()) {
    let label = ''
    if (typeof item === 'string') label = item.trim()
    else if (item !== null && typeof item === 'object') {
      label = String(item.label ?? item.text ?? item.value ?? '').trim()
    }
    if (label === '') throw new Error(`第 ${index + 1} 个选项缺少标签。`)
    if (labels.includes(label)) throw new Error(`选项标签重复：「${label}」；选项必须互不相同。`)
    labels.push(label)
  }
  return labels
}

/**
 * 创建 `ask` 工具。
 * @param options - `proxy`（后端 REST 客户端）。
 * @returns 工具定义。
 */
export function createAskTool(options) {
  const { proxy } = options
  return defineTool({
    name: ASK_TOOL,
    description:
      '把一个需要判断的问题交给 sg-mem 服务端决策代理：它先检索当前空间的记忆证据，再由 LLM 给出结论。' +
      '只返回结论，不写决策档案（需要留档走后台决策）。' +
      '给 options 时结论会逐字落在某个标签上（适合二选一/多选一）；不给 options 时是自由提问，得到一段结论。' +
      '服务端未启用 agent/LLM 时返回 ok:false 与原因（不是本工具的故障）。' +
      'status=decided 表示选中了某个选项；status=undecided 表示模型认为证据不足或没给出合法选项，' +
      '此时 answer 里是它的说明。',
    parameters: {
      question: { type: 'string', required: true, description: '要决策的问题，一句话说清（不要只说「怎么办」）。' },
      options: {
        type: 'array',
        description: '候选选项（可选）：字符串数组，或 {label, description} 对象数组；label 是唯一合法答案，必须互不相同。'
      },
      context: { type: 'string', description: '已知信息全文：事实、约束、试过的方案。决策代理只会看到这些 + 记忆检索结果。' },
      timeout: { type: 'number', description: '服务端 LLM 超时秒数（可选，默认用服务器 agent 配置，通常 60）。' }
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }]
    },
    async execute(args, exec) {
      const question = typeof args?.question === 'string' ? args.question.trim() : ''
      if (question === '') return { ok: false, message: 'question 不能为空。' }
      let labels
      try {
        labels = normalizeOptions(args?.options)
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
      const cwd = exec?.agent?.session?.header?.cwd
      const requestOptions = typeof cwd === 'string' ? requestOptionsOf(loadClientConfig(cwd)) : {}
      const body = {
        question,
        ...(labels.length > 0 ? { options: labels } : {}),
        ...(typeof args?.context === 'string' && args.context.trim() !== '' ? { context: args.context.trim() } : {}),
        ...(typeof args?.timeout === 'number' && Number.isFinite(args.timeout) ? { timeout: args.timeout } : {}),
        ...(typeof cwd === 'string' ? { callerCwd: cwd } : {})
      }
      try {
        const result = await proxy.request('/api/v1/decision/solve', body, requestOptions)
        if (result?.ok === false) {
          return compact({
            ok: false,
            question,
            message: result.message ?? '服务器没有给出决策结论。',
            note: result.note
          })
        }
        return compact({
          ok: true,
          status: typeof result.selected === 'string' && result.selected !== '' ? 'decided' : 'undecided',
          question: result.question ?? question,
          selected: typeof result.selected === 'string' && result.selected !== '' ? result.selected : undefined,
          answer: typeof result.answer === 'string' && result.answer !== '' ? result.answer : undefined,
          rationale: typeof result.rationale === 'string' && result.rationale !== '' ? result.rationale : undefined,
          confidence: typeof result.confidence === 'number' ? result.confidence : undefined,
          evidence: Array.isArray(result.evidence) ? result.evidence : undefined,
          model: result.model,
          searchMode: result.searchMode,
          spaceId: result.spaceId
        })
      } catch (error) {
        return { ok: false, question, message: error instanceof Error ? error.message : String(error) }
      }
    }
  })
}
