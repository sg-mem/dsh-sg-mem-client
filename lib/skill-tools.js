/**
 * @module lib/skill-tools
 *
 * 3 个技能工具，代理 sg-mem 客户端技能 API（`/api/v1/skills/*`，契约 0.6.0）：
 *
 * `skill_search`（检索已发布技能）/ `skill_read`（读元信息与正文）/ `skill_list`（列表）。
 *
 * - 只返回已发布技能；`layer` 用 `all`（默认，本人 self + 空间 space）/ `self` / `space`；
 * - 与服务端 MCP-HTTP 的 `skill_*` 同名、同入参，不在插件里改名或加工语义；
 * - 每次调用现读工作区配置（地址 / API 密钥 / 空间），与记忆工具共用连接组；
 * - 错误统一转成 `{ok:false, message}`，输出前 `compactJson`。
 */
import { proxyTool } from './memory-tools.js'

/**
 * 创建 3 个技能工具。
 * @param options - `proxy`（后端 REST 客户端）。
 * @returns 工具定义数组。
 */
export function createSkillTools(options) {
  const proxy = options.proxy
  const tool = (spec) => proxyTool({ ...spec, proxy })
  return [
    tool({
      name: 'skill_search',
      description:
        '检索 sg-mem 里已发布的技能（团队层 + 本人个人层）：返回 name/layer/title/description/score 等摘要。' +
        '技能是可复用的操作流程（何时使用、步骤、验证），不是记忆条目；' +
        '找到后调用 skill_read 读取正文，再按其中的步骤执行。',
      path: '/api/v1/skills/search',
      parameters: {
        query: { type: 'string', required: true, description: '任务描述或检索词，例如「发布 回滚」' },
        layer: {
          type: 'string',
          enum: ['all', 'self', 'space'],
          description: 'all（默认，本人 + 团队）/ self（本人）/ space（团队）'
        },
        tags: { type: 'array', items: { type: 'string' }, description: '按标签过滤（可选）' },
        limit: { type: 'number', description: '返回条数（默认 8，最大 50）' }
      }
    }),
    tool({
      name: 'skill_read',
      description:
        '按技能名读取一条已发布技能的元信息与正文（Markdown 步骤、验证与注意事项）。' +
        '同名跨层允许；layer 省略时本人 self 优先，返回体带实际 layer。未发布或无权看返回 404。',
      path: '/api/v1/skills/read',
      parameters: {
        name: { type: 'string', required: true, description: '技能名（kebab-case，如 release-check）' },
        layer: {
          type: 'string',
          enum: ['all', 'self', 'space'],
          description: '指定层；省略时 self 优先，再找 space'
        }
      }
    }),
    tool({
      name: 'skill_list',
      description: '列出 sg-mem 里已发布的技能（按更新时间倒序，不含正文，可返回总数）。',
      path: '/api/v1/skills/list',
      parameters: {
        layer: {
          type: 'string',
          enum: ['all', 'self', 'space'],
          description: 'all（默认，本人 + 团队）/ self / space'
        },
        limit: { type: 'number', description: '条数（默认 20，最大 100）' },
        offset: { type: 'number', description: '偏移（默认 0）' },
        tag: { type: 'string', description: '按标签过滤（单个，可选）' }
      }
    })
  ]
}
