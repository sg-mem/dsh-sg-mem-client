/**
 * 探针：工具名注册链（ask / memory_reflect / 中文名历史探针）。
 *
 * 起一条真 Cordis Context，挂 dsh-system-prompt + dsh-tools，
 * 验证 register / schemas 两条路径对 CJK 名字的态度。
 */
const BASE = '/home/dongasai/.npm/_npx/b86ed90107c62dab/node_modules/@deepseek-ai'
const { ToolsService, defineTool } = await import(`${BASE}/dsh-tools/lib/index.js`)
const { Context } = await import(`${BASE}/cordis/lib/index.js`)
const { SystemPrompt } = await import(`${BASE}/dsh-system-prompt/lib/index.js`)

const ctx = new Context()
// SystemPrompt 需要 storage 吗？先直接构造。
const prompt = new SystemPrompt(ctx, {})
const tools = new ToolsService(ctx, {})

const results = []
for (const name of ['ask', 'memory_reflect', 'memory_recall', 'memory_overview', '提问']) {
  try {
    const def = defineTool({
      name,
      description: `probe ${name}`,
      parameters: { x: { type: 'string' } },
      output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'ok' }] },
      async execute() { return {} },
    })
    tools.register(def)
    const schemas = tools.schemas(undefined)
    const found = schemas.find((s) => s.name === name)
    results.push({ name, registered: true, inSchemas: found !== undefined })
  } catch (error) {
    results.push({ name, registered: false, error: `${error.name}: ${error.message}` })
  }
}
console.log(JSON.stringify(results, null, 1))
