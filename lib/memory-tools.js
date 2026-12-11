/**
 * @module lib/memory-tools
 *
 * 7 个常规记忆工具：`memory_write / read / edit / search / list / forget / query`。
 * 每个都是后端 REST 的薄代理（入参/出参与 `sg-mem/docs/design.md` §5 逐字一致），
 * 不做本地解析、不缓存结果；错误统一转成 `{ok:false, message}` 或抛出可读错误。
 *
 * 这些工具**不做**可见性限制：决策会话也要用它们检索记忆。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

import { compact } from './util.js'
import { loadClientConfig } from './workspace-config.js'

/** 输出契约：后端返回什么就透传什么（schema 宽松，但保证不是 undefined）。 */
const OUTPUT = { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' } } }

/**
 * 生成一个代理工具。
 * @param options - `name`、`description`、`parameters`、`path`、`proxy`。
 * @returns 工具定义。
 */
function proxyTool(options) {
  return defineTool({
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }]
    },
    async execute(args, exec) {
      try {
        const cwd = exec?.agent?.session?.header?.cwd
        const workspace = typeof cwd === 'string' ? loadClientConfig(cwd) : { config: {} }
        const overrides = {}
        if (workspace?.config?.serverURL !== undefined) overrides.baseURL = workspace.config.serverURL
        if (workspace?.config?.userId !== undefined) overrides.userId = workspace.config.userId
        if (workspace?.config?.userToken !== undefined) overrides.token = workspace.config.userToken
        const result = await options.proxy.request(options.path, compact(args), overrides)
        return compact(result ?? { ok: true })
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    }
  })
}

/**
 * 创建 7 个记忆工具。
 * @param options - `config`、`proxy`。
 * @returns 工具定义数组。
 */
export function createMemoryTools(options) {
  const proxy = options.proxy
  const tool = (spec) => proxyTool({ ...spec, proxy })
  return [
    tool({
      name: 'memory_write',
      description:
        '写一条记忆到记忆库（偏好/实体事实/事件/经验/笔记/资料）。已存在同名条目时默认拒绝，' +
        '要更新必须显式 overwrite:true；局部修改优先用 memory_edit。',
      path: '/api/memory/write',
      parameters: {
        type: { type: 'string', enum: ['preference', 'entity', 'event', 'experience', 'note', 'resource'], required: true, description: '记忆类型：preference 偏好 / entity 实体事实 / event 事件 / experience 经验 / note 笔记 / resource 资料。' },
        title: { type: 'string', required: true, description: '一句话标题（具体到能被检索命中）。' },
        content: { type: 'string', required: true, description: '自包含正文：背景、结论、理由。' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签（可选）。' },
        links: { type: 'array', items: { type: 'string' }, description: '相关 uri/链接（可选）。' },
        confidence: { type: 'number', description: '0-1 置信度（可选）。' },
        id: { type: 'string', description: '自定义 id（可选，默认由标题+日期生成）。' },
        overwrite: { type: 'boolean', description: '同名条目已存在时是否覆盖（默认 false）。' }
      }
    }),
    tool({
      name: 'memory_read',
      description: '按 uri 读取一条记忆的正文与元信息（uri 形如 memories/preferences/<id>.md 或 resources/<id>.md）。',
      path: '/api/memory/read',
      parameters: {
        uri: { type: 'string', required: true, description: '记忆的库内相对路径。' }
      }
    }),
    tool({
      name: 'memory_edit',
      description: '对一条记忆做精确字符串替换（old 必须在原文出现；多处出现时需 replaceAll:true）。',
      path: '/api/memory/edit',
      parameters: {
        uri: { type: 'string', required: true, description: '记忆的库内相对路径。' },
        old: { type: 'string', required: true, description: '原文片段。' },
        new: { type: 'string', required: true, description: '替换文本。' },
        replaceAll: { type: 'boolean', description: '是否替换全部出现（默认只替换第一处）。' }
      }
    }),
    tool({
      name: 'memory_search',
      description: '检索记忆库：按关键词（中英文）打分，向量层开启时融合语义相似度。返回 uri/title/snippet/score。',
      path: '/api/memory/search',
      parameters: {
        query: { type: 'string', required: true, description: '检索词/自然语言问题。' },
        type: { type: 'string', description: '按类型过滤（preference/entity/event/experience/note/resource/decision）。' },
        tags: { type: 'array', items: { type: 'string' }, description: '按标签过滤（命中任一）。' },
        limit: { type: 'number', description: '返回条数（默认 8，最大 50）。' }
      }
    }),
    tool({
      name: 'memory_list',
      description: '列出记忆条目（按更新时间倒序，不含正文），返回类型统计与总览路径。',
      path: '/api/memory/list',
      parameters: {
        type: { type: 'string', description: '按类型过滤。' },
        limit: { type: 'number', description: '条数（默认 20，最大 100）。' },
        offset: { type: 'number', description: '偏移（默认 0）。' }
      }
    }),
    tool({
      name: 'memory_forget',
      description: '删除一条记忆（必须显式 confirm:true；决策记录不允许删除）。',
      path: '/api/memory/forget',
      parameters: {
        uri: { type: 'string', required: true, description: '记忆的库内相对路径。' },
        confirm: { type: 'boolean', required: true, description: '必须为 true 才执行删除。' }
      }
    }),
    tool({
      name: 'memory_query',
      description:
        '服务器端记忆 agent 召回：先检索记忆证据，再由服务器配置的 LLM 综合回答并给出依据。' +
        '服务器未启用 agent 或 LLM 不可用时降级为纯检索结果（mode=retrieval，附 note）；' +
        '适合「总结这个库怎么规定的」「以前有没有相关决策」这类跨条目问题。',
      path: '/api/memory/query',
      parameters: {
        question: { type: 'string', required: true, description: '问题/任务，例如「总结部署偏好」「有没有关于端口的决策」。' },
        limit: { type: 'number', description: '最多取多少条证据（默认 6，最大 12）。' },
        type: { type: 'string', description: '只在某类型里检索（可选）。' }
      }
    })
  ]
}
