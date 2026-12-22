/**
 * @module lib/memory-tools
 *
 * 12 个记忆工具，全部是 `sg-mem` 客户端 API（`/api/v1/memory/*`）的薄代理：
 *
 * `memory_write / read / edit / search / list / forget / overview / share / recall / reflect`
 * 外加人物画像 `memory_soul`（读）与 `memory_soul_write`（提交合并）。
 *
 * - 入参/出参与服务端 `docs/client-api.md` 一致，不在插件里改名或加工语义；
 * - 每次调用现读工作区配置（`.ag-mem/config.json`），覆盖地址 / API 密钥 / 空间；
 * - 错误统一转成 `{ok:false, message}` 交给模型，不抛；
 * - `memory_reflect` 是服务器端 agent 召回（检索 + LLM 综合回答，未启用时降级为检索）；
 * - 人物画像是静态性格/语气/偏好，不是记忆条目：不参与检索，也不能用 search/list 找到；
 * - `memory_recall` 只召回记忆（`includeSoul/includeSkills` 固定 false）：人物画像用
 *   `memory_soul`，技能用 `skill_search / skill_read / skill_list`；模型没给作用域时自动补
 *   `project_id`/`project_hint`、`pwd`（项目根）与 `server`（本机名）；不在任何工作区时补
 *   `project_id="global"`（每个 recall 都必须有可解析的 project_id）。
 * - `memory_write` 在模型没给 `project_id` 时补配置里的项目标识/项目根 hint；
 *   不在任何工作区时补 `project_id="global"`。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

import { compact } from './util.js'
import {
  loadClientConfig,
  requestOptionsOf,
  resolveMachineId,
  resolveWorkspaceContext
} from './workspace-config.js'

/** 输出契约：后端返回什么就透传什么（schema 宽松，但保证不是 undefined）。 */
const OUTPUT = { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' } } }

/**
 * 生成一个代理工具。
 * @param options - `name`、`description`、`parameters`、`path`、`proxy`、`extend`、`pluginConfig`。
 * @returns 工具定义。
 */
export function proxyTool(options) {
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
        const loaded = typeof cwd === 'string' ? loadClientConfig(cwd) : { config: {}, root: null }
        const extra = typeof options.extend === 'function'
          ? options.extend(args ?? {}, exec, { workspace: loaded.config, root: loaded.root, cwd })
          : {}
        const result = await options.proxy.request(
          options.path,
          compact({ ...(args ?? {}), ...extra }),
          requestOptionsOf(loaded)
        )
        return compact(result ?? { ok: true })
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    }
  })
}

/**
 * 创建 12 个记忆工具。
 * @param options - `proxy`（后端 REST 客户端）。
 * @returns 工具定义数组。
 */
export function createMemoryTools(options) {
  const proxy = options.proxy
  const pluginProjectId = () => {
    const value = options.config?.projectId?.get?.()
    return typeof value === 'string' ? value.trim() : ''
  }
  const pluginMachineId = () => {
    const value = options.config?.machineId?.get?.()
    return typeof value === 'string' ? value.trim() : ''
  }
  /**
   * 解析工作区作用域（显式 project.id > 项目根 hint 推导 > global）。
   * @param {object} context - `{ workspace, root, cwd }`。
   * @returns {object} 作用域上下文。
   */
  const workspaceScopeOf = (context) => resolveWorkspaceContext({
    cwd: context?.cwd,
    root: context?.root,
    config: context?.workspace ?? {},
    pluginConfig: { projectId: pluginProjectId(), machineId: pluginMachineId() }
  })

  /**
   * 写入类工具的作用域补全：模型没给 project_id 时自动补全。
   * 不在任何工作区时发 `project_id="global"`；在项目内发 project_id 或 hint(+pwd)。
   * @param {object} args - 工具入参。
   * @param {object} context - `{ workspace, root, cwd }`。
   * @returns 要补进请求体的字段。
   */
  const projectScopeOf = (args, context) => {
    if (args.project_id !== undefined) return {}
    const scope = workspaceScopeOf(context)
    if (scope.projectId !== '') return { project_id: scope.projectId }
    if (Object.keys(scope.projectHint).length > 0) {
      const extra = { project_hint: scope.projectHint }
      if (scope.pwd !== '') extra.pwd = scope.pwd
      return extra
    }
    return { project_id: 'global' }
  }
  const tool = (spec) => proxyTool({ ...spec, proxy })
  return [
    tool({
      name: 'memory_write',
      description:
        '写一条记忆到当前空间（偏好/实体事实/事件/经验/笔记/资料/wiki）。' +
        '默认写个人层（layer=self）；写空间公共层用 layer=space（需要 writer 以上权限）。' +
        '显式同名条目默认拒绝，要更新必须显式 overwrite:true；缺省由标题生成文件名，重名自动加后缀；局部修改优先用 memory_edit。',
      path: '/api/v1/memory/write',
      parameters: {
        type: {
          type: 'string',
          enum: ['preference', 'entity', 'event', 'experience', 'note', 'resource', 'wiki'],
          required: true,
          description: '记忆类型：preference 偏好 / entity 实体事实 / event 事件 / experience 经验 / note 笔记 / resource 资料 / wiki 百科。'
        },
        title: { type: 'string', required: true, description: '一句话标题（具体到能被检索命中）。' },
        content: { type: 'string', description: '自包含正文：背景、结论、理由；非空时服务端会自动加「# 标题」头。' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签（可选）。' },
        links: { type: 'array', items: { type: 'string' }, description: '相关 uri/链接（可选）。' },
        source: { type: 'string', description: '来源标记（可选，例如会话 id）。' },
        confidence: { type: 'number', description: '0-1 置信度（可选）。' },
        id: { type: 'string', description: '自定义文件名（可选；可中文/空格，不能含路径分隔符等；缺省由标题生成）。' },
        overwrite: { type: 'boolean', description: '同名条目已存在时是否覆盖（默认 false）。' },
        layer: { type: 'string', enum: ['self', 'space'], description: '写个人层（默认）还是空间公共层。' },
        server: {
          type: 'string',
          description: '作用域：来源机器/实例标识（可选）。带上后才能被同 server 的 memory_recall 精确召回。'
        },
        pwd: {
          type: 'string',
          description: '作用域：工作目录（可选，建议填当前项目根目录）。不带 = 全局记忆，只在召回兜底时出现。'
        },
        project_id: {
          type: 'string',
          description: '作用域：项目标识（可选，优先级最高）。不带 = 用配置里的默认项目标识；仍未配置则为全局记忆。'
        }
      },
      extend(args, _exec, context) {
        return projectScopeOf(args, context)
      }
    }),
    tool({
      name: 'memory_read',
      description:
        '按 uri 读取一条记忆的正文与元信息（uri 形如 users/<uid>/memories/preferences/<id>.md 或 public/resources/notes/<id>.md）。',
      path: '/api/v1/memory/read',
      parameters: {
        uri: { type: 'string', required: true, description: '记忆的库内相对路径（含 users/ 或 public/ 前缀）。' }
      }
    }),
    tool({
      name: 'memory_edit',
      description: '对一条记忆做精确字符串替换（old 必须在原文出现；多处出现时需 replaceAll:true）。',
      path: '/api/v1/memory/edit',
      parameters: {
        uri: { type: 'string', required: true, description: '记忆的库内相对路径。' },
        old: { type: 'string', required: true, description: '原文片段。' },
        new: { type: 'string', required: true, description: '替换文本。' },
        replaceAll: { type: 'boolean', description: '是否替换全部出现（默认只替换第一处）。' }
      }
    }),
    tool({
      name: 'memory_search',
      description:
        '检索当前空间里可见的记忆：关键词打分，向量开启时融合语义相似度。返回 uri/title/snippet/score 与层级/作者。',
      path: '/api/v1/memory/search',
      parameters: {
        query: { type: 'string', required: true, description: '检索词/自然语言问题。' },
        type: { type: 'string', description: '按类型过滤（preference/entity/event/experience/note/resource/wiki/decision）。' },
        tags: { type: 'array', items: { type: 'string' }, description: '按标签过滤（命中任一）。' },
        limit: { type: 'number', description: '返回条数（默认 8，最大 50）。' }
      }
    }),
    tool({
      name: 'memory_list',
      description: '列出当前空间里可见的记忆（按更新时间倒序，不含正文），返回类型统计。',
      path: '/api/v1/memory/list',
      parameters: {
        type: { type: 'string', description: '按类型过滤。' },
        layer: { type: 'string', enum: ['self', 'space'], description: '只看个人层（self）或空间公共层（space）。' },
        author: { type: 'string', description: '按作者用户 ID 过滤（memoryAccess=all 时有用）。' },
        limit: { type: 'number', description: '条数（默认 20，最大 100）。' },
        offset: { type: 'number', description: '偏移（默认 0）。' }
      }
    }),
    tool({
      name: 'memory_forget',
      description:
        '删除一条记忆（必须显式 confirm:true；决策记录不允许删除）。' +
        '密钥不能代删他人的个人层记忆；目标不存在或不可见返回 404。',
      path: '/api/v1/memory/forget',
      parameters: {
        uri: { type: 'string', required: true, description: '记忆的库内相对路径。' },
        confirm: { type: 'boolean', required: true, description: '必须为 true 才执行删除。' }
      }
    }),
    tool({
      name: 'memory_overview',
      description:
        '按当前可见范围合成记忆总览（记忆条数、最近条目、决策列表）。' +
        '适合「这个库/空间里都有什么」这类先摸清家底的问题；不读服务端 MEMORY.md 文件。',
      path: '/api/v1/memory/overview',
      parameters: {}
    }),
    tool({
      name: 'memory_share',
      description:
        '把一条个人层（self）记忆**复制**到空间公共层（public），副本是快照，原条目与 uri 不变。' +
        '只有作者本人或空间 owner/admin 可以共享；public 条目与决策记录不能共享。',
      path: '/api/v1/memory/share',
      parameters: {
        uri: { type: 'string', required: true, description: '要共享的个人层记忆 uri（必须以 users/ 开头）。' }
      }
    }),
    tool({
      name: 'memory_recall',
      description:
        '会话开始时召回一包可直接注入上下文的记忆（不调 LLM）：有 query 走检索，' +
        '没有 query 时按「类型优先级 + 最近更新」取。只返回 entries 与可拼进提示词的 text；' +
        '人物画像用 memory_soul，技能用 skill_search / skill_list（本工具固定不带画像与技能摘要）。' +
        '每次 recall 都必须有可解析的 project_id：没给 project_id 时自动补显式项目 id、或项目根 hint（服务端推导）、或 global（不在工作区）。' +
        '没给 pwd/server 时自动补项目根与 machine.id。scopeMode 控制组织策略三档：' +
        'workspace 只本工作区 / mixed 本工作区+少量本机与用户级（默认）/ full 三层取满。' +
        '适合新会话开场、或需要一次性把相关偏好/事实/经验带进上下文时使用。',
      path: '/api/v1/memory/recall',
      parameters: {
        query: { type: 'string', description: '检索词（可选；为空时用 context 当检索词）' },
        context: { type: 'string', description: '会话标题 / cwd 等种子文本（query 为空时使用）' },
        server: { type: 'string', description: '作用域过滤：来源机器/实例标识（可选；缺省补本机名）' },
        pwd: { type: 'string', description: '作用域过滤：工作目录（可选；缺省补工作区根，归一后匹配）' },
        project_id: { type: 'string', description: '作用域过滤：项目标识（可选，优先级最高）' },
        scopeMode: {
          type: 'string',
          enum: ['workspace', 'mixed', 'full'],
          description: '找回组织策略：workspace 只本工作区 / mixed 本工作区+少量本机与用户级（默认）/ full 三层取满。'
        },
        limit: { type: 'number', description: '条数（默认 8，最大 30）。' },
        maxChars: { type: 'number', description: 'text 预算字符数（默认 3000，范围 200–10000）。' },
        type: { type: 'string', description: '按类型过滤（可选）。' },
        layer: { type: 'string', enum: ['self', 'space'], description: '只看个人层或空间公共层（可选）。' }
      },
      extend(args, _exec, context) {
        const extra = { includeSoul: false, includeSkills: false }
        const scope = workspaceScopeOf(context)

        if (args.project_id === undefined) {
          if (scope.projectId !== '') extra.project_id = scope.projectId
          else if (Object.keys(scope.projectHint).length > 0) extra.project_hint = scope.projectHint
          else extra.project_id = 'global'
        }

        if (args.pwd === undefined && scope.pwd !== '' && extra.project_id !== 'global') {
          extra.pwd = scope.pwd
        }
        if (args.server === undefined && scope.server !== '') extra.server = scope.server
        return extra
      }
    }),
    tool({
      name: 'memory_reflect',
      description:
        '服务器端记忆召回：先检索当前空间里的记忆证据，再由服务器配置的 LLM 综合回答并给出依据。' +
        '服务器未启用 agent 或 LLM 不可用时降级为纯检索（mode=retrieval，附 note），不算错误；' +
        '适合「总结这个库怎么规定的」「以前有没有相关决策」这类跨条目问题。',
      path: '/api/v1/memory/reflect',
      parameters: {
        question: { type: 'string', required: true, description: '问题/任务，例如「总结部署偏好」「有没有关于端口的决策」。' },
        limit: { type: 'number', description: '最多取多少条证据（默认 6，最大 12）。' },
        type: { type: 'string', description: '只在某类型里检索（可选）。' }
      }
    }),
    tool({
      name: 'memory_soul',
      description:
        '读取人物画像（SOUL.md）：长期稳定的性格、价值观、语气和默认行为偏好。' +
        '画像不是记忆条目，不参与检索，也不出现在 search/list/overview 里；' +
        '拿它来调整沟通风格与默认行为，而不是当成事实证据。',
      path: '/api/v1/memory/soul',
      parameters: {
        layer: { type: 'string', enum: ['self', 'space'], description: '读个人画像（默认 self）或团队画像（space）。' }
      }
    }),
    tool({
      name: 'memory_soul_write',
      description:
        '提交一条人物画像的补充信息，由服务器 agent 合并进当前 SOUL.md（一次请求完成，无待处理队列）。' +
        '只写长期稳定的性格/语气/偏好，不要写项目事实或一次性事件（那些用 memory_write）。' +
        '需要服务器已启用 agent；LLM 失败或返回空内容时不会写脏画像。',
      path: '/api/v1/memory/soul/write',
      parameters: {
        content: { type: 'string', required: true, description: '要补充进画像的内容（例如「语气直接，先给结论」）。' },
        layer: { type: 'string', enum: ['self', 'space'], description: '写个人画像（默认 self）还是团队画像（space，需 writer 以上）。' }
      }
    })
  ]
}
