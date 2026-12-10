/**
 * 探针：工作区配置 `.ag-mem/config.json`。
 *
 * 覆盖：
 *   1. 从嵌套目录向上找到最近配置；字段规范化；
 *   2. 配置优先级（工作区 > 插件设置）通过真实 HTTP 桩验证；
 *   3. `capture.enabled:false` 时捕获上报被跳过。
 *
 * 跑法：node probe/probe-workspace.mjs
 */
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { registerCapture } from '../lib/capture.js'
import { createMemoryTools } from '../lib/memory-tools.js'
import { createProxy } from '../lib/proxy.js'
import { clearWorkspaceConfigCache, findWorkspaceConfig, loadClientConfig, loadWorkspaceConfig, normalizeWorkspaceConfig } from '../lib/workspace-config.js'

let passed = 0
const failures = []
function check(condition, name, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push({ name, detail })
  console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const work = await mkdtemp(join(tmpdir(), 'sg-mem-ws-'))
const project = join(work, 'proj')
const nested = join(project, 'src', 'deep')
await mkdir(join(project, '.ag-mem'), { recursive: true })
await mkdir(nested, { recursive: true })
const configFile = join(project, '.ag-mem', 'config.json')

const seen = []
const server = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  seen.push({ path: req.url, auth: req.headers.authorization, body: body === '' ? null : JSON.parse(body) })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, entries: [] }))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

await writeFile(configFile, JSON.stringify({
  version: 1,
  server: { url: `http://127.0.0.1:${port}`, token: 'ws-token' },
  memory: { path: '/tmp/ws-lib' },
  capture: { enabled: false }
}), 'utf8')
clearWorkspaceConfigCache()

check(findWorkspaceConfig(nested)?.path === configFile, '1a 从嵌套目录向上找到配置', JSON.stringify(findWorkspaceConfig(nested)))
const loaded = loadWorkspaceConfig(nested)
check(loaded.ok === true && loaded.config.serverURL === `http://127.0.0.1:${port}`, '1b load 规范化 url', JSON.stringify(loaded))
check(loaded.config.serverToken === 'ws-token' && loaded.config.memoryPath === '/tmp/ws-lib', '1c token/memoryPath 生效')
check(normalizeWorkspaceConfig({ version: 2, server: { url: '  http://x/  ' }, capture: { enabled: true } }).serverURL === 'http://x', '1d normalize 去尾斜杠')
const again = loadWorkspaceConfig(nested)
check(again === loaded, '1e 同一 mtime 命中缓存')

const values = { memoryPath: '/tmp/plugin-lib', memoryServerURL: 'http://127.0.0.1:9', memoryServerToken: 'plugin-token', captureEnabled: true }
const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
const proxy = createProxy({ config })
const tools = createMemoryTools({ config, proxy })
const tool = tools.find((item) => item.name === 'memory_list')
await tool.execute({ limit: 1 }, { agent: { session: { id: 's1', header: { cwd: nested } } } })
const hit = seen.at(-1)
check(hit?.path === '/api/memory/list', '2a 工具请求打到工作区服务', hit?.path)
check(hit?.auth === 'Bearer ws-token', '2b 用工作区 token（不是插件设置）', hit?.auth)

// 3. 捕获开关
let handler = null
const ctx = { on(_event, fn) { handler = fn } }
const captureProxy = { request: async () => { throw new Error('不应上报') } }
registerCapture({ ctx, config, proxy: captureProxy, clock: () => Date.now(), logger: { warn: () => {} } })
handler({ id: 's2', header: { cwd: nested } }, { type: 'turn/start', data: { turn: 1 }, time: Date.now() + 1 })
handler({ id: 's2', header: { cwd: nested } }, { type: 'user/message', data: { source: { kind: 'user' }, content: 'x' }, time: Date.now() + 1 })
handler({ id: 's2', header: { cwd: nested } }, { type: 'turn/end', data: { turn: 1 }, time: Date.now() + 1 })
await new Promise((resolve) => setTimeout(resolve, 30))

// #region 4. 全局配置 + 工作区覆盖
{
  const originalHome = process.env.HOME
  const home = join(work, 'home')
  await mkdir(join(home, '.config', 'sg-mem'), { recursive: true })
  await writeFile(join(home, '.config', 'sg-mem', 'config.json'),
    JSON.stringify({ version: 1, server: { url: 'http://127.0.0.1:31791', token: 'global-token' } }), 'utf8')
  process.env.HOME = home
  const bare = join(work, 'bare-project')
  await mkdir(bare, { recursive: true })
  clearWorkspaceConfigCache()
  const globalOnly = loadClientConfig(bare)
  check(globalOnly.config.serverURL === 'http://127.0.0.1:31791' && globalOnly.config.serverToken === 'global-token', '4a 无工作区配置时用全局配置', JSON.stringify(globalOnly.config))
  check(globalOnly.sources.some((item) => item.startsWith('global:')), '4b 记录来源 global')
  const merged = loadClientConfig(nested)
  check(merged.config.serverURL === `http://127.0.0.1:${port}`, '4c 工作区覆盖全局 url', merged.config.serverURL)
  check(merged.sources.some((item) => item.startsWith('workspace:')), '4d 记录来源 workspace')
  process.env.HOME = originalHome
}
// #endregion

server.close()
await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
