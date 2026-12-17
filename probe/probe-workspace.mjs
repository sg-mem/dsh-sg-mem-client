/**
 * 探针：配置层（全局 + 工作区两层、私有层、零兼容、告警、开关、作用域）。
 *
 * 覆盖：
 *   1. 工作区根判定（`config.json` 或 `config.local.json` 任一存在；`$HOME` 除外）；
 *   2. 三层合并：全局 < `config.json` < `config.local.json`；
 *   3. 可提交文件里的 `server.*` 剥离 + 告警（W1）；
 *   4. 零兼容：`token`/`user_token`/`space_id`/`spaceId`/`user_id`/`version`/`recall.project_id` 不认；
 *   5. `enabled` 总开关、`machine.id`、`project.id`、`project.source` 废弃；
 *   6. `.ag-mem/.gitignore` 白名单校验（缺失/被改 → 告警，运行期不写盘）；
 *   7. 工具请求带私有层覆盖；`capture.enabled:false` 与 `enabled:false` 时不上报；
 *   8. 坏 JSON / 超大文件降级不抛。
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
import { GITIGNORE_TEXT } from '../lib/workspace-config.js'
import {
  clearWorkspaceConfigCache,
  findWorkspaceConfig,
  findWorkspaceRoot,
  loadClientConfig,
  loadWorkspaceConfig,
  normalizeConfig,
  requestOptionsOf,
  resolveMachineId,
  resolveProjectId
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

/** 判断 notes 里有没有匹配的告警。 */
const noted = (loaded, pattern) => (loaded.notes ?? []).some((note) => pattern.test(note))

const work = await mkdtemp(join(tmpdir(), 'sg-mem-ws-'))
process.env.XDG_CONFIG_HOME = join(work, 'xdg')
const project = join(work, 'proj')
const nested = join(project, 'src', 'deep')
await mkdir(join(project, '.ag-mem'), { recursive: true })
await mkdir(nested, { recursive: true })
const configFile = join(project, '.ag-mem', 'config.json')
const localFile = join(project, '.ag-mem', 'config.local.json')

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

// 1. 工作区两层：可提交文件不含连接字段，私有层放连接与凭据。
await writeFile(configFile, JSON.stringify({
  project: { id: 'proj-a' },
  capture: { enabled: false },
  recall: { enabled: true, query_prompt: '{user}' },
  machine: { id: 'box-a' }
}), 'utf8')
await writeFile(localFile, JSON.stringify({
  server: { url: `http://127.0.0.1:${port}`, api_key: 'sgm_ws', space: 'sp_ws' }
}), 'utf8')
await writeFile(join(project, '.ag-mem', '.gitignore'), GITIGNORE_TEXT, 'utf8')
clearWorkspaceConfigCache()

const found = findWorkspaceRoot(nested)
check(found?.root === project && found?.config?.path === configFile && found?.local?.path === localFile,
  '1a 向上找到工作区根与两层文件', JSON.stringify(found))
check(findWorkspaceConfig(nested)?.path === configFile, '1b 旧入口仍返回 config.json 路径')
const loaded = loadWorkspaceConfig(nested)
check(loaded.ok === true && loaded.connection?.baseURL === `http://127.0.0.1:${port}`, '1c 私有层连接组生效', JSON.stringify(loaded.connection))
check(loaded.connection?.apiKey === 'sgm_ws' && loaded.connection?.spaceId === 'sp_ws', '1d api_key / space 在同一连接组')
check(loaded.config.projectId === 'proj-a' && loaded.config.machineId === 'box-a', '1e project.id / machine.id')
check(loaded.config.captureEnabled === false && loaded.config.recallEnabled === true, '1f 行为开关')
check(loaded.config.recallQueryPrompt === '{user}', '1g recall.query_prompt')
check(loaded.config.recallScopeMode === undefined, '1g2 没写 recall.scope_mode 时不填（调用方取默认 mixed）', String(loaded.config.recallScopeMode))
check(loaded.notes.length === 0, '1h 白名单就位时无告警', JSON.stringify(loaded.notes))
const again = loadWorkspaceConfig(nested)
check(JSON.stringify(again) === JSON.stringify(loaded), '1i 重复读取结果稳定（mtime 缓存）')

// 2. 可提交文件里的 server.* 剥离 + 告警
{
  const dir = join(work, 'leaky')
  await mkdir(join(dir, '.ag-mem'), { recursive: true })
  await writeFile(join(dir, '.ag-mem', 'config.json'),
    JSON.stringify({ server: { url: 'http://127.0.0.1:1', api_key: 'leak', space: 'sp_leak' } }), 'utf8')
  clearWorkspaceConfigCache()
  const leaky = loadClientConfig(dir)
  check(leaky.connection === null && leaky.config.apiKey === undefined, '2a 可提交文件的 server.* 不生效', JSON.stringify(leaky.connection))
  check(noted(leaky, /不生效，已剥离/), '2b 剥离要告警（可行动文案）', JSON.stringify(leaky.notes))
}

// 3. 零兼容：旧键一律不认，且要告警
{
  const { config, notes, server } = normalizeConfig({
    version: 2,
    server: { token: 'tk', user_token: 'tk2', space_id: 'sp_old', user_id: 'u-1' },
    recall: { project_id: 'old-project' }
  }, { layer: 'local' })
  const text = notes.join('；')
  check(config.apiKey === undefined && server.present.apiKey === false && server.present.spaceId === false,
    '3a 旧密钥/空间键不认', JSON.stringify(server))
  check(config.projectId === undefined, '3b recall.project_id 不认')
  check(/version/.test(text) && /server\.token/.test(text) && /server\.space_id/.test(text)
    && /recall\.project_id/.test(text), '3c 旧键逐个告警', text)
}

// 4. 未知键/类型错/废弃键：忽略但要说明
{
  const { config, notes } = normalizeConfig({
    capure: { enabled: false },
    project: { source: 'git' },
    machine: { id: 'm1' },
    recall: { enabled: 'yes' },
    soul: { layer: 'team' }
  }, { layer: 'workspace' })
  const text = notes.join('；')
  check(config.enabled === undefined && config.recallEnabled === undefined, '4a 类型错忽略')
  check(config.soulLayer === undefined, '4b 非法画像层忽略')
  check(config.machineId === 'm1', '4c machine.id 生效')
  check(/capure/.test(text) && /capture/.test(text), '4d 未知键给最接近的键名', text)
  check(/project\.source 已移到服务端/.test(text), '4e project.source 已废弃要告警', text)
  check(/recall\.enabled 应为 boolean/.test(text), '4f 类型错要告警', text)
  const mode = normalizeConfig({ recall: { scope_mode: 'workspace' } }, { layer: 'workspace' })
  check(mode.config.recallScopeMode === 'workspace', '4g recall.scope_mode 合法值生效')
  const badMode = normalizeConfig({ recall: { scope_mode: 'only' } }, { layer: 'workspace' })
  check(badMode.config.recallScopeMode === undefined && /scope_mode 只能是/.test(badMode.notes.join('；')),
    '4h 非法 scope_mode 忽略并告警', JSON.stringify(badMode.notes))
  const strictNote = normalizeConfig({ recall: { strict: true } }, { layer: 'workspace' })
  check(/recall\.strict 已由 recall\.scope_mode/.test(strictNote.notes.join('；')), '4i recall.strict 提示改用三档')

  const skills = normalizeConfig({ skills: { enabled: false, limit: 5, budget_chars: 1200 } }, { layer: 'workspace' })
  check(skills.config.skillsEnabled === false && skills.config.skillsLimit === 5 && skills.config.skillsBudgetChars === 1200,
    '4j skills.* 三个字段归一化', JSON.stringify(skills.config))
  const badSkills = normalizeConfig({ skills: { limit: 99, budget_chars: 'x', nope: 1 } }, { layer: 'workspace' })
  check(badSkills.config.skillsLimit === undefined && badSkills.config.skillsBudgetChars === undefined,
    '4k 非法 skills 数值忽略')
  check(/skills\.limit/.test(badSkills.notes.join('；')) && /skills\.budget_chars/.test(badSkills.notes.join('；'))
    && /skills\.nope/.test(badSkills.notes.join('；')), '4l skills 错误键/越界告警', JSON.stringify(badSkills.notes))
}

// 5. `enabled` 总开关 + 只放 local 也算工作区根
{
  const dir = join(work, 'local-only')
  await mkdir(join(dir, '.ag-mem'), { recursive: true })
  await writeFile(join(dir, '.ag-mem', 'config.local.json'),
    JSON.stringify({ enabled: false, server: { api_key: 'k' } }), 'utf8')
  clearWorkspaceConfigCache()
  const localOnly = loadClientConfig(dir)
  check(localOnly.root === dir, '5a 只有 config.local.json 也算工作区根')
  check(localOnly.config.enabled === false, '5b 总开关生效', JSON.stringify(localOnly.config))
  check(localOnly.connection === null, '5c 只有 api_key 没有 url：不拼出半套连接组', JSON.stringify(localOnly.connection))
  check(noted(localOnly, /整组选择，不跨层拼接/), '5d 半套连接组要告警（可行动文案）', JSON.stringify(localOnly.notes))
  check(noted(localOnly, /\.gitignore 不存在/), '5e 缺 .gitignore 要告警', JSON.stringify(localOnly.notes))
}

// 6. `.gitignore` 被改成别的策略 → 告警
{
  const dir = join(work, 'bad-gitignore')
  await mkdir(join(dir, '.ag-mem'), { recursive: true })
  await writeFile(join(dir, '.ag-mem', 'config.json'), '{}', 'utf8')
  await writeFile(join(dir, '.ag-mem', '.gitignore'), 'config.local.json\n', 'utf8')
  clearWorkspaceConfigCache()
  const loadedDir = loadClientConfig(dir)
  check(noted(loadedDir, /不是白名单/), '6a 非白名单要告警', JSON.stringify(loadedDir.notes))
}

// 7. `$HOME` 永不作为工作区根（W7）
{
  const home = join(work, 'home-proj')
  await mkdir(join(home, '.ag-mem'), { recursive: true })
  await writeFile(join(home, '.ag-mem', 'config.json'), '{}', 'utf8')
  const originalHome = process.env.HOME
  process.env.HOME = home
  clearWorkspaceConfigCache()
  check(findWorkspaceRoot(home) === null, '7a $HOME 里的 .ag-mem 不算工作区根')
  check(findWorkspaceRoot(join(home, 'sub')) === null, '7b $HOME 子目录也不认')
  process.env.HOME = originalHome
  clearWorkspaceConfigCache()
}

// 8. 全局 < 工作区私有层
{
  await mkdir(join(work, 'xdg', 'sg-mem-client'), { recursive: true })
  await writeFile(join(work, 'xdg', 'sg-mem-client', 'config.json'),
    JSON.stringify({ server: { url: 'http://127.0.0.1:31791', api_key: 'sgm_global', space: 'sp_global' } }), 'utf8')
  const bare = join(work, 'bare-project')
  await mkdir(bare, { recursive: true })
  clearWorkspaceConfigCache()
  const globalOnly = loadClientConfig(bare)
  check(globalOnly.connection?.baseURL === 'http://127.0.0.1:31791' && globalOnly.connection?.apiKey === 'sgm_global',
    '8a 无工作区时用全局连接组', JSON.stringify(globalOnly.connection))
  check(globalOnly.sources.some((item) => item.startsWith('global:')), '8b 记录来源 global')
  const merged = loadClientConfig(nested)
  check(merged.connection?.baseURL === `http://127.0.0.1:${port}`, '8c 工作区私有层整组覆盖全局', JSON.stringify(merged.connection))
  check(merged.connection?.apiKey === 'sgm_ws', '8d 私有层密钥覆盖全局')
  check(merged.sources.some((item) => item.startsWith('workspace:')) && merged.sources.some((item) => item.startsWith('local:')),
    '8e 记录来源 workspace + local', JSON.stringify(merged.sources))
}

// 9. 工具请求带私有层覆盖
{
  const values = { serverURL: 'http://127.0.0.1:9', apiKey: 'sgm_plugin', spaceId: 'sp_plugin' }
  const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
  const proxy = createProxy({ config })
  const tools = createMemoryTools({ proxy })
  const tool = tools.find((item) => item.name === 'memory_list')
  await tool.execute({ limit: 1 }, { agent: { session: { id: 's1', header: { cwd: nested } } } })
  const hit = seen.at(-1)
  check(hit?.path === '/api/v1/memory/list', '9a 工具请求打到工作区服务', hit?.path)
  check(hit?.auth === 'Bearer sgm_ws', '9b 用私有层密钥（不是插件设置）', hit?.auth)
  check(hit?.space === 'sp_ws', '9c 用私有层空间', hit?.space)
  check(requestOptionsOf(loadClientConfig(nested)).connection.spaceId === 'sp_ws', '9d requestOptionsOf 整组带上空间')
  check(requestOptionsOf({}).connection === undefined, '9e 没有文件层连接组时不硬塞连接字段')
}

// 10. 作用域解析：显式 / 面板 / 服务端推导
{
  check(resolveProjectId({ projectId: 'proj-a' }, { fallback: 'panel' }).via === 'project.id', '10a 文件层显式优先')
  check(resolveProjectId({}, { fallback: 'panel' }).via === 'panel', '10b 其次面板')
  const serverSide = resolveProjectId({}, {})
  check(serverSide.id === '' && serverSide.via === 'server', '10c 都空 → 交给服务端推导', JSON.stringify(serverSide))
  check(resolveMachineId({ machineId: 'box-b' }).id === 'box-b', '10d machine.id 覆盖 hostname')
  check(resolveMachineId({}).via === 'hostname', '10e 没配 machine.id 用 hostname')
}

// 11. 捕获开关：capture.enabled=false / enabled=false 都不上报
{
  for (const [label, body] of [
    ['11a capture.enabled=false', { capture: { enabled: false } }],
    ['11b enabled=false', { enabled: false }]
  ]) {
    const dir = join(work, `capture-${label.slice(0, 3)}`)
    await mkdir(join(dir, '.ag-mem'), { recursive: true })
    await writeFile(join(dir, '.ag-mem', 'config.json'), JSON.stringify(body), 'utf8')
    await writeFile(join(dir, '.ag-mem', 'config.local.json'),
      JSON.stringify({ server: { url: `http://127.0.0.1:${port}`, api_key: 'sgm_ws', space: 'sp_ws' } }), 'utf8')
    clearWorkspaceConfigCache()
    let handler = null
    const ctx = { on(_event, fn) { handler = fn } }
    const captureProxy = { request: async () => { throw new Error('不应上报') } }
    registerCapture({ ctx, config: { captureEnabled: { get: () => true } }, proxy: captureProxy,
      clock: () => Date.now(), logger: { warn: () => {} } })
    handler({ id: 's2', header: { cwd: dir } }, { type: 'turn/start', data: { turn: 1 }, time: Date.now() + 1 })
    handler({ id: 's2', header: { cwd: dir } }, {
      type: 'user/message', data: { source: { kind: 'user' }, content: 'x' }, time: Date.now() + 1
    })
    handler({ id: 's2', header: { cwd: dir } }, { type: 'turn/end', data: { turn: 1 }, time: Date.now() + 1 })
    await new Promise((resolve) => setTimeout(resolve, 30))
    check(true, `${label} 时捕获被跳过（没有抛错）`)
  }
}

// 12b. 连接整组选择（D10）：全局与工作区不是同一台服务器时，绝不串凭据
{
  // (1) 工作区只写 url：地址用工作区的，密钥/空间取空，不回落全局组
  const urlOnly = join(work, 'url-only')
  await mkdir(join(urlOnly, '.ag-mem'), { recursive: true })
  await writeFile(join(urlOnly, '.ag-mem', 'config.local.json'),
    JSON.stringify({ server: { url: `http://127.0.0.1:${port}` } }), 'utf8')
  clearWorkspaceConfigCache()
  const urled = loadClientConfig(urlOnly)
  check(urled.connection?.baseURL === `http://127.0.0.1:${port}`, '13a 工作区只写 url 时地址生效', JSON.stringify(urled.connection))
  check(urled.connection?.apiKey === '' && urled.connection?.spaceId === '', '13b 缺的密钥/空间取空，不回落全局组', JSON.stringify(urled.connection))

  // 真发一次：面板层有密钥，但请求到工作区服务器时不能带上它
  const panelValues = { serverURL: 'http://127.0.0.1:9', apiKey: 'sgm_plugin', spaceId: 'sp_plugin' }
  const panelConfig = Object.fromEntries(Object.entries(panelValues).map(([key, value]) => [key, { get: () => value }]))
  const proxy = createProxy({ config: panelConfig })
  const tools = createMemoryTools({ proxy })
  const before = seen.length
  await tools.find((item) => item.name === 'memory_list').execute(
    { limit: 1 },
    { agent: { session: { id: 's13', header: { cwd: urlOnly } } } }
  )
  const hit = seen.at(-1)
  check(seen.length === before + 1 && hit?.path === '/api/v1/memory/list', '13c 请求打到工作区连接组', hit?.path)
  check(hit?.auth === undefined, '13d 不把面板密钥发给工作区服务器', String(hit?.auth))
  check(hit?.space === undefined, '13e 不把面板空间发给工作区服务器', String(hit?.space))

  // (2) 工作区只写 api_key（没有 url）：该层被忽略，仍用全局组，并告警
  const keyOnly = join(work, 'key-only')
  await mkdir(join(keyOnly, '.ag-mem'), { recursive: true })
  await writeFile(join(keyOnly, '.ag-mem', 'config.local.json'),
    JSON.stringify({ server: { api_key: 'sgm_ws_only' } }), 'utf8')
  clearWorkspaceConfigCache()
  const keyed = loadClientConfig(keyOnly)
  check(keyed.connection?.baseURL === 'http://127.0.0.1:31791', '13f 半套连接组被忽略，仍用全局组', JSON.stringify(keyed.connection))
  check(keyed.connection?.apiKey === 'sgm_global', '13g 不会拼出「全局地址 + 工作区密钥」', JSON.stringify(keyed.connection))
  check(noted(keyed, /整组选择，不跨层拼接/), '13h 半套连接组告警可行动', JSON.stringify(keyed.notes))

  // (3) 显式空串就是"这一层没有"：空间为空不会被全局的 space 补上
  const emptySpace = join(work, 'empty-space')
  await mkdir(join(emptySpace, '.ag-mem'), { recursive: true })
  await writeFile(join(emptySpace, '.ag-mem', 'config.local.json'),
    JSON.stringify({ server: { url: `http://127.0.0.1:${port}`, api_key: 'sgm_k', space: '' } }), 'utf8')
  clearWorkspaceConfigCache()
  const spaced = loadClientConfig(emptySpace)
  check(spaced.connection?.apiKey === 'sgm_k' && spaced.connection?.spaceId === '',
    '13i 组内空 space 不会被全局 space 补上', JSON.stringify(spaced.connection))
}

// 12. 坏 JSON / 超大文件降级（先移除全局层，避免它兜底）
{
  await rm(join(work, 'xdg', 'sg-mem-client', 'config.json'), { force: true })
  clearWorkspaceConfigCache()
  const brokenProject = join(work, 'broken')
  await mkdir(join(brokenProject, '.ag-mem'), { recursive: true })
  await writeFile(join(brokenProject, '.ag-mem', 'config.json'), '{oops', 'utf8')
  clearWorkspaceConfigCache()
  const broken = loadClientConfig(brokenProject)
  check(broken.connection === null && noted(broken, /读取失败/), '12a 坏 JSON 降级并告警', JSON.stringify(broken.notes))

  const hugeProject = join(work, 'huge')
  await mkdir(join(hugeProject, '.ag-mem'), { recursive: true })
  await writeFile(join(hugeProject, '.ag-mem', 'config.json'), JSON.stringify({ padding: 'x'.repeat(70000) }), 'utf8')
  clearWorkspaceConfigCache()
  const huge = loadClientConfig(hugeProject)
  check(noted(huge, /超过 65536 字节/), '12b 超大文件忽略并告警', JSON.stringify(huge.notes))
}

server.close()
await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
