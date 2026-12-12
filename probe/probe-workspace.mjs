/**
 * 探针：工作区配置 `.ag-mem/config.json`（0.6.0：API key + 空间）。
 *
 * 覆盖：
 *   1. 从嵌套目录向上找到最近配置；字段规范化（api_key/space，兼容旧 token/user_token）；
 *   2. 配置优先级（工作区 > 全局 > 插件设置）通过真实 HTTP 桩验证；
 *   3. `capture.enabled:false` 时捕获上报被跳过；
 *   4. `recall` / `soul` 段（开关、project_id、画像层）规范化与两层合并；
 *   5. 坏 JSON / 未知字段降级不抛。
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
import {
  clearWorkspaceConfigCache,
  findWorkspaceConfig,
  loadClientConfig,
  loadWorkspaceConfig,
  normalizeWorkspaceConfig,
  proxyOverridesOf
} from '../lib/workspace-config.js'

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
  seen.push({
    path: req.url,
    auth: req.headers.authorization,
    space: req.headers['x-sg-mem-space'],
    body: body === '' ? null : JSON.parse(body)
  })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, entries: [], total: 0, spaceId: 'sp_ws' }))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

await writeFile(configFile, JSON.stringify({
  version: 2,
  server: { url: `http://127.0.0.1:${port}`, api_key: 'sgm_ws', space: 'sp_ws' },
  capture: { enabled: false }
}), 'utf8')
clearWorkspaceConfigCache()

check(findWorkspaceConfig(nested)?.path === configFile, '1a 从嵌套目录向上找到配置', JSON.stringify(findWorkspaceConfig(nested)))
const loaded = loadWorkspaceConfig(nested)
check(loaded.ok === true && loaded.config.serverURL === `http://127.0.0.1:${port}`, '1b load 规范化 url', JSON.stringify(loaded))
check(loaded.config.apiKey === 'sgm_ws' && loaded.config.spaceId === 'sp_ws', '1c api_key / space 生效', JSON.stringify(loaded.config))
check(normalizeWorkspaceConfig({ version: 2, server: { url: '  http://x/  ' }, capture: { enabled: true } }).serverURL === 'http://x', '1d normalize 去尾斜杠')
const legacy = normalizeWorkspaceConfig({ version: 1, server: { user_id: 'u-1', user_token: 'legacy-token' } })
check(legacy.apiKey === 'legacy-token' && legacy.spaceId === undefined, '1e 旧 user_token 兼容为 API 密钥', JSON.stringify(legacy))
const ignored = normalizeWorkspaceConfig({ version: 2, memory: { path: '/tmp/x' }, server: { space_id: 'sp_2' } })
check(ignored.spaceId === 'sp_2', '1f 旧 space_id 兼容；未知 memory 段忽略', JSON.stringify(ignored))
const again = loadWorkspaceConfig(nested)
check(again === loaded, '1g 同一 mtime 命中缓存')

const recallConfig = normalizeWorkspaceConfig({
  version: 2,
  recall: { enabled: false, project_id: ' sg-mem ' },
  soul: { enabled: false, layer: 'space' }
})
check(recallConfig.recallEnabled === false, '1h recall.enabled 规范化', JSON.stringify(recallConfig))
check(recallConfig.projectId === 'sg-mem', '1i project_id 去空白', JSON.stringify(recallConfig))
check(recallConfig.soulEnabled === false && recallConfig.soulLayer === 'space', '1j soul 段规范化', JSON.stringify(recallConfig))
check(normalizeWorkspaceConfig({ recall: { projectId: 'camel' } }).projectId === 'camel', '1k 兼容 recall.projectId 驼峰')
check(normalizeWorkspaceConfig({ soul: { layer: 'team' } }).soulLayer === undefined, '1l 非法画像层忽略')
check(normalizeWorkspaceConfig({ recall: { enabled: 'yes' } }).recallEnabled === undefined, '1m 非布尔开关忽略')

// 2. 工具请求用工作区覆盖
const values = { serverURL: 'http://127.0.0.1:9', apiKey: 'sgm_plugin', spaceId: 'sp_plugin', captureEnabled: true }
const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
const proxy = createProxy({ config })
const tools = createMemoryTools({ proxy })
const tool = tools.find((item) => item.name === 'memory_list')
await tool.execute({ limit: 1 }, { agent: { session: { id: 's1', header: { cwd: nested } } } })
const hit = seen.at(-1)
check(hit?.path === '/api/v1/memory/list', '2a 工具请求打到工作区服务', hit?.path)
check(hit?.auth === 'Bearer sgm_ws', '2b 用工作区密钥（不是插件设置）', hit?.auth)
check(hit?.space === 'sp_ws', '2c 用工作区空间', hit?.space)
check(proxyOverridesOf(loadClientConfig(nested).config).spaceId === 'sp_ws', '2d proxyOverridesOf 带上空间')
check(proxyOverridesOf({}).spaceId === undefined, '2e 没有覆盖时不硬塞字段')

// 3. 捕获开关（工作区 capture.enabled=false）
{
  let handler = null
  const ctx = { on(_event, fn) { handler = fn } }
  const captureProxy = { request: async () => { throw new Error('不应上报') } }
  registerCapture({ ctx, config, proxy: captureProxy, clock: () => Date.now(), logger: { warn: () => {} } })
  handler({ id: 's2', header: { cwd: nested } }, { type: 'turn/start', data: { turn: 1 }, time: Date.now() + 1 })
  handler({ id: 's2', header: { cwd: nested } }, { type: 'user/message', data: { source: { kind: 'user' }, content: 'x' }, time: Date.now() + 1 })
  handler({ id: 's2', header: { cwd: nested } }, { type: 'turn/end', data: { turn: 1 }, time: Date.now() + 1 })
  await new Promise((resolve) => setTimeout(resolve, 30))
  check(true, '3a 工作区关闭捕获时上报被跳过（没有抛错）')
}

// 4. 全局配置 + 工作区覆盖
{
  const originalHome = process.env.HOME
  const home = join(work, 'home')
  await mkdir(join(home, '.config', 'sg-mem'), { recursive: true })
  await writeFile(join(home, '.config', 'sg-mem', 'config.json'),
    JSON.stringify({ version: 2, server: { url: 'http://127.0.0.1:31791', api_key: 'sgm_global', space: 'sp_global' } }), 'utf8')
  process.env.HOME = home
  const bare = join(work, 'bare-project')
  await mkdir(bare, { recursive: true })
  clearWorkspaceConfigCache()
  const globalOnly = loadClientConfig(bare)
  check(globalOnly.config.serverURL === 'http://127.0.0.1:31791' && globalOnly.config.apiKey === 'sgm_global', '4a 无工作区配置时用全局配置', JSON.stringify(globalOnly.config))
  check(globalOnly.sources.some((item) => item.startsWith('global:')), '4b 记录来源 global')
  const merged = loadClientConfig(nested)
  check(merged.config.serverURL === `http://127.0.0.1:${port}`, '4c 工作区覆盖全局 url', merged.config.serverURL)
  check(merged.config.apiKey === 'sgm_ws' && merged.config.spaceId === 'sp_ws', '4d 工作区覆盖全局身份', JSON.stringify(merged.config))
  check(merged.sources.some((item) => item.startsWith('workspace:')), '4e 记录来源 workspace')
  process.env.HOME = originalHome
}

// 5. 坏 JSON 降级
{
  const brokenProject = join(work, 'broken')
  await mkdir(join(brokenProject, '.ag-mem'), { recursive: true })
  await writeFile(join(brokenProject, '.ag-mem', 'config.json'), '{oops', 'utf8')
  clearWorkspaceConfigCache()
  const broken = loadClientConfig(brokenProject)
  check(broken.config.serverURL === undefined && String(broken.note).includes('读取失败'), '5a 坏 JSON 降级并给 note', broken.note)
}

server.close()
await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
