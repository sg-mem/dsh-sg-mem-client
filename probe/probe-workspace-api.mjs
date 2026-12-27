/**
 * 探针：宿主侧工作区配置接口（设置页的「读取配置 / 初始化本项目」）。
 *
 * 覆盖：
 *   1. 路由常量与处理器形态（`fetch` 路由：POST + buffered）；
 *   2. `status`：工作区根、三层路径、生效来源、告警、`.gitignore` 白名单状态、`project_hint`；
 *   3. `status`：不在工作区时 `found:false` + `gitignore:'none'`，不伪造作用域；
 *   4. 服务端作用域解析：成功回填 `serverScope`，失败只写 `serverScopeError`（不影响 ok）；
 *   5. `init`：写入两个文件 → 再次 init 幂等 → 内容不同只告警（退出码 1）→ `force` 覆盖；
 *   6. `write`：写行为开关 / 连接组（只 local）、unset、保留未知键、半套连接组告警、缺 .ag-mem 拒绝；
 *   7. `workspaces`：列出宿主注册的工作区（没有注册表时给空列表 + 提示）；
 *   8. 未知 action → 400；坏 body 不抛；
 *   9. `test`：宿主侧探测（成功带版本/空间、401/多空间原样回因、地址非法、连不上）。
 *
 * 跑法：node probe/probe-workspace-api.mjs
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GITIGNORE_TEXT, TEMPLATE_CONFIG } from '../lib/init.js'
import { createWorkspaceHandler, WORKSPACE_ROUTE } from '../lib/workspace-api.js'
import { clearWorkspaceConfigCache } from '../lib/workspace-config.js'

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

/**
 * 发一次请求给处理器。
 * @param handler - 处理器。
 * @param body - JSON 体。
 * @returns `{ status, json }`。
 */
async function call(handler, body) {
  const response = await handler(new Request('http://127.0.0.1/api/sg-mem/workspace', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }))
  return { status: response.status, json: await response.json() }
}

const work = await mkdtemp(join(tmpdir(), 'sg-mem-wsapi-'))
process.env.XDG_CONFIG_HOME = join(work, 'xdg')

// #region 1. 形态
{
  check(WORKSPACE_ROUTE === '/api/sg-mem/workspace', '1a 路由常量', WORKSPACE_ROUTE)
  const handler = createWorkspaceHandler({ cwd: work })
  check(typeof handler === 'function', '1b 返回 fetch 处理器')
  const { status, json } = await call(handler, {})
  check(status === 200 && json.action === 'status', '1c 默认 action=status', JSON.stringify(json).slice(0, 120))
  check(json.requestedRoot === work, '1d 没给 root 用 cwd', json.requestedRoot)
}
// #endregion

// #region 2. status：正常工作区
{
  const root = join(work, 'proj')
  await mkdir(join(root, '.ag-mem'), { recursive: true })
  await mkdir(join(root, '.git'), { recursive: true })
  await writeFile(join(root, '.ag-mem', 'config.json'), JSON.stringify({ project: { id: '' } }), 'utf8')
  await writeFile(join(root, '.ag-mem', 'config.local.json'),
    JSON.stringify({ server: { url: 'http://127.0.0.1:31799', api_key: 'sgm_x', space: 'sp_x' } }), 'utf8')
  await writeFile(join(root, '.ag-mem', '.gitignore'), GITIGNORE_TEXT, 'utf8')
  await writeFile(join(root, '.git', 'config'),
    '[remote "origin"]\n\turl = git@github.com:sg-mem/dsh-sg-mem-client.git\n', 'utf8')

  const calls = []
  const proxy = {
    async request(path, body, overrides) {
      calls.push({ path, body, overrides })
      return { ok: true, scope: { projectId: 'github.com-sg-mem-dsh-sg-mem-client', projectVia: 'hint:git_remote', server: 'box-a', source: 'project_id' } }
    }
  }
  const handler = createWorkspaceHandler({ proxy, cwd: work })
  const { json } = await call(handler, { root })
  check(json.found === true && json.root === root, '2a 找到工作区根', JSON.stringify(json.root))
  check(json.paths.workspace === join(root, '.ag-mem', 'config.json'), '2b 报出 config.json 路径', json.paths.workspace)
  check(json.paths.local === join(root, '.ag-mem', 'config.local.json'), '2c 报出私有层路径', json.paths.local)
  check(json.sources.length === 2, '2d 生效来源两层', JSON.stringify(json.sources))
  check(json.notes.length === 0, '2e 白名单就位时无告警', JSON.stringify(json.notes))
  check(json.gitignore === 'ok', '2f 白名单状态 ok', json.gitignore)
  check(json.scope.hint.git_remote === 'git@github.com:sg-mem/dsh-sg-mem-client.git', '2g 带上 project_hint 原文', JSON.stringify(json.scope.hint))
  check(json.scope.via === 'server' && json.scope.projectId === '', '2h 没配 project.id 时本地不臆造', JSON.stringify(json.scope))
  check(json.connection?.source === 'local' && json.connection?.baseURL === 'http://127.0.0.1:31799',
    '2h2 status 带整组连接信息（来源 local）', JSON.stringify(json.connection))
  check(json.connection?.hasApiKey === true && json.connection?.apiKey !== 'sgm_x',
    '2h3 密钥只回打码值', JSON.stringify(json.connection))
  check(json.localServer?.configured === true && json.localServer?.hasApiKey === true,
    '2h5 status 报出本地层有连接配置', JSON.stringify(json.localServer))
  check(calls[0]?.overrides?.connection?.baseURL === 'http://127.0.0.1:31799',
    '2h4 作用域解析用整组连接', JSON.stringify(calls[0]?.overrides))
  check(calls[0]?.path === '/api/v1/scope', '2i 向服务端 /api/v1/scope 解析作用域', calls[0]?.path)
  check(calls[0]?.body?.project_hint?.git_remote === 'git@github.com:sg-mem/dsh-sg-mem-client.git', '2j 请求体带 hint', JSON.stringify(calls[0]?.body))
  check(calls[0]?.body?.pwd === root && calls[0]?.body?.server === json.scope.machineId, '2k 请求体带 pwd/server', JSON.stringify(calls[0]?.body))
  check(json.serverScope.projectVia === 'hint:git_remote', '2l 回填服务端解析结果', JSON.stringify(json.serverScope))

  // 服务端不可达：只写 serverScopeError，不让整个 status 失败
  const failing = createWorkspaceHandler({
    proxy: { async request() { throw new Error('记忆服务不可达') } },
    cwd: work
  })
  const failed = await call(failing, { root })
  check(failed.json.ok === true && /不可达/.test(failed.json.serverScopeError), '2m 服务端解析失败不影响状态', JSON.stringify(failed.json.serverScopeError))
}
// #endregion

// #region 3. status：不在工作区
{
  const bare = join(work, 'bare')
  await mkdir(bare, { recursive: true })
  const handler = createWorkspaceHandler({ cwd: work })
  const { json } = await call(handler, { root: bare })
  check(json.found === false && json.root === null, '3a 没有 .ag-mem 时 found=false')
  check(json.gitignore === 'none', '3b gitignore 状态 none', json.gitignore)
  check(json.localServer?.configured === false && json.localServer?.hasApiKey === false,
    '3d 没有本地配置时报 localServer=false', JSON.stringify(json.localServer))
  check(Object.keys(json.scope.hint).length === 0, '3c 不发 project_hint', JSON.stringify(json.scope.hint))
}
// #endregion

// #region 4. init
{
  const root = join(work, 'fresh')
  await mkdir(root, { recursive: true })
  const handler = createWorkspaceHandler({ cwd: work })

  const first = await call(handler, { action: 'init', root })
  check(first.json.ok === true && first.json.init.exitCode === 0, '4a 首次 init 成功', JSON.stringify(first.json))
  check(first.json.init.entries.map((entry) => entry.action).join(',') === 'write,write', '4b 写两个文件', JSON.stringify(first.json.init.entries))
  check(JSON.stringify(JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))) === JSON.stringify(TEMPLATE_CONFIG), '4c config.json 是模板')
  check(await readFile(join(root, '.ag-mem', '.gitignore'), 'utf8') === GITIGNORE_TEXT, '4d .gitignore 是白名单')
  check(first.json.status.found === true, '4e init 后立刻回带状态', JSON.stringify(first.json.status.root))

  const second = await call(handler, { action: 'init', root })
  check(second.json.init.entries.map((entry) => entry.action).join(',') === 'skip,skip', '4f 幂等：已一致则 skip', JSON.stringify(second.json.init.entries))

  await writeFile(join(root, '.ag-mem', 'config.json'), JSON.stringify({ project: { id: 'mine' } }), 'utf8')
  const diff = await call(handler, { action: 'init', root })
  check(diff.json.ok === false && diff.json.init.exitCode === 1, '4g 内容不同：退出码 1', JSON.stringify(diff.json.init))
  check(/project\.id/.test(diff.json.init.entries[0].detail), '4h 逐键列差异', diff.json.init.entries[0].detail)
  check(JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8')).project.id === 'mine', '4i 不覆盖已有修改')

  const forced = await call(handler, { action: 'init', root, force: true })
  check(forced.json.ok === true, '4j force 覆盖', JSON.stringify(forced.json.init.entries))
  check(JSON.stringify(JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))) === JSON.stringify(TEMPLATE_CONFIG), '4k force 回到模板')

  const withLocal = await call(handler, { action: 'init', root, withLocal: true })
  check(withLocal.json.init.entries.at(-1).action === 'write', '4l --with-local 生成私有层骨架', JSON.stringify(withLocal.json.init.entries.at(-1)))
  const keepLocal = await call(handler, { action: 'init', root, withLocal: true, force: true })
  check(keepLocal.json.init.entries.at(-1).action === 'skip', '4m 私有层永不覆盖', JSON.stringify(keepLocal.json.init.entries.at(-1)))
}
// #endregion

// #region 4b. repair：一键修复
{
  const root = join(work, 'legacy')
  await mkdir(join(root, '.ag-mem'), { recursive: true })
  await writeFile(join(root, '.ag-mem', 'config.json'), JSON.stringify({
    version: 1,
    server: { url: 'http://127.0.0.1:31799', token: 'sgm_legacy', space: 'sp_legacy' },
    memory: { path: '/old/path' },
    project: { id: '', source: 'git' },
    recall: { enabled: true, project_id: 'old-proj', strict: true },
    capture: { enabled: false },
    labels: { team: 'a' },
    unknownKey: 1
  }), 'utf8')
  const handler = createWorkspaceHandler({ cwd: work })
  const before = await call(handler, { action: 'status', root })
  check(before.json.notes.length > 0 && before.json.gitignore === 'missing', '4b0 修复前有告警且缺白名单',
    JSON.stringify({ notes: before.json.notes, gitignore: before.json.gitignore }))

  const repaired = await call(handler, { action: 'repair', root })
  check(repaired.status === 200 && repaired.json.ok === true, '4b1 repair 成功', JSON.stringify(repaired.json.repair))
  const changesText = (repaired.json.repair?.changes ?? []).join('\n')
  check(/删除废弃键 version/.test(changesText) && /删除废弃键 memory/.test(changesText),
    '4b2 报告删除废弃键 version / memory', changesText)
  check(/删除可提交文件里的 server\.\*/.test(changesText), '4b3 报告剥离 server.*', changesText)

  const cfg = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  check(cfg.version === undefined && cfg.memory === undefined && cfg.server === undefined && cfg.unknownKey === undefined,
    '4b4 config.json 清掉废弃/未知键与 server.*', JSON.stringify(cfg))
  check(cfg.capture?.enabled === false && cfg.labels?.team === 'a', '4b5 保留合法字段与 labels', JSON.stringify(cfg))
  check(cfg.project?.id === 'old-proj' && cfg.project?.source === undefined
    && cfg.recall?.project_id === undefined && cfg.recall?.strict === undefined,
    '4b6 recall.project_id 迁到 project.id，废弃项删除', JSON.stringify(cfg))

  const localPath = join(root, '.ag-mem', 'config.local.json')
  const local = JSON.parse(await readFile(localPath, 'utf8'))
  check(local.server?.url === 'http://127.0.0.1:31799' && local.server?.api_key === 'sgm_legacy'
    && local.server?.space === 'sp_legacy', '4b7 连接组整组迁移到 config.local.json', JSON.stringify(local))
  const mode = (await stat(localPath)).mode & 0o777
  check(mode === 0o600, '4b8 私有层权限 0600', mode.toString(8))
  check(await readFile(join(root, '.ag-mem', '.gitignore'), 'utf8') === GITIGNORE_TEXT, '4b9 补齐 .gitignore 白名单')

  const after = await call(handler, { action: 'status', root })
  check(after.json.notes.length === 0 && after.json.gitignore === 'ok', '4b10 修复后无告警',
    JSON.stringify({ notes: after.json.notes, gitignore: after.json.gitignore }))
  check(after.json.connection?.source === 'local' && after.json.connection?.baseURL === 'http://127.0.0.1:31799',
    '4b11 修复后本地连接组生效', JSON.stringify(after.json.connection))

  const again = await call(handler, { action: 'repair', root })
  check(again.json.ok === true && again.json.repair?.changes?.length === 0, '4b12 幂等：再次修复无变化',
    JSON.stringify(again.json.repair))
}
{
  // 本地层已有连接组：不覆盖本地连接，只删除可提交文件里的 server.*
  const root = join(work, 'repair-conflict')
  await mkdir(join(root, '.ag-mem'), { recursive: true })
  await writeFile(join(root, '.ag-mem', 'config.json'),
    JSON.stringify({ server: { url: 'http://old.example:1', api_key: 'sgm_old' } }), 'utf8')
  await writeFile(join(root, '.ag-mem', 'config.local.json'),
    JSON.stringify({ server: { url: 'http://new.example:2', api_key: 'sgm_new', space: 'sp_new' } }), 'utf8')
  await writeFile(join(root, '.ag-mem', '.gitignore'), GITIGNORE_TEXT, 'utf8')
  const handler = createWorkspaceHandler({ cwd: work })
  const repaired = await call(handler, { action: 'repair', root })
  check(repaired.json.ok === true, '4b13 冲突场景 repair 成功', JSON.stringify(repaired.json.repair))
  const cfg = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  const local = JSON.parse(await readFile(join(root, '.ag-mem', 'config.local.json'), 'utf8'))
  check(cfg.server === undefined, '4b14 可提交文件的 server.* 仍然删除', JSON.stringify(cfg))
  check(local.server?.url === 'http://new.example:2' && local.server?.api_key === 'sgm_new'
    && local.server?.space === 'sp_new', '4b15 本地连接组不被覆盖', JSON.stringify(local))
  check((repaired.json.repair?.changes ?? []).some((line) => /未迁移/.test(line)), '4b16 提示未迁移',
    JSON.stringify(repaired.json.repair?.changes))
}
{
  // 私有层旧字段名：token/space_id → api_key/space；废弃 version 删除
  const root = join(work, 'repair-local-legacy')
  await mkdir(join(root, '.ag-mem'), { recursive: true })
  await writeFile(join(root, '.ag-mem', 'config.local.json'), JSON.stringify({
    version: 1,
    server: { url: 'http://127.0.0.1:31799', token: 'sgm_tok', space_id: 'sp_x' }
  }), 'utf8')
  const handler = createWorkspaceHandler({ cwd: work })
  const repaired = await call(handler, { action: 'repair', root })
  check(repaired.json.ok === true, '4b17 私有层 repair 成功', JSON.stringify(repaired.json.repair))
  const local = JSON.parse(await readFile(join(root, '.ag-mem', 'config.local.json'), 'utf8'))
  check(local.version === undefined && local.server?.api_key === 'sgm_tok' && local.server?.space === 'sp_x'
    && local.server?.token === undefined && local.server?.space_id === undefined,
    '4b18 私有层旧字段改名', JSON.stringify(local))
  check(await readFile(join(root, '.ag-mem', '.gitignore'), 'utf8') === GITIGNORE_TEXT, '4b19 只缺白名单也能补齐')
}
{
  // 坏 JSON 拒绝且不改文件；没有 .ag-mem 拒绝
  const root = join(work, 'repair-bad-json')
  await mkdir(join(root, '.ag-mem'), { recursive: true })
  await writeFile(join(root, '.ag-mem', 'config.json'), '{oops', 'utf8')
  const handler = createWorkspaceHandler({ cwd: work })
  const bad = await call(handler, { action: 'repair', root })
  check(bad.status === 400 && /不是合法 JSON/.test(bad.json.message), '4b20 坏 JSON 拒绝并给原因', JSON.stringify(bad.json))
  check(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8') === '{oops', '4b21 坏 JSON 文件不被改动')

  const bare = join(work, 'repair-no-agmem')
  await mkdir(bare, { recursive: true })
  const none = await call(handler, { action: 'repair', root: bare })
  check(none.status === 400 && /还没有 \.ag-mem/.test(none.json.message), '4b22 没有 .ag-mem 时拒绝',
    JSON.stringify(none.json))
}
// #endregion

// #region 4c. clear-connection：清理本地连接配置
{
  const root = join(work, 'clear-conn')
  await mkdir(join(root, '.ag-mem'), { recursive: true })
  await mkdir(join(root, '.git'), { recursive: true })
  await writeFile(join(root, '.ag-mem', 'config.json'),
    JSON.stringify({ project: { id: 'clear-proj' } }), 'utf8')
  await writeFile(join(root, '.ag-mem', 'config.local.json'), JSON.stringify({
    enabled: false,
    server: { url: 'http://127.0.0.1:31799', api_key: 'sgm_clear', space: 'sp_clear' }
  }), 'utf8')
  await writeFile(join(root, '.ag-mem', '.gitignore'), GITIGNORE_TEXT, 'utf8')
  const handler = createWorkspaceHandler({ cwd: work })

  const before = await call(handler, { action: 'status', root })
  check(before.json.localServer?.configured === true && before.json.localServer?.hasApiKey === true,
    '4c1 清理前 localServer 有值', JSON.stringify(before.json.localServer))

  const cleared = await call(handler, { action: 'clear-connection', root })
  check(cleared.status === 200 && cleared.json.ok === true && cleared.json.clear?.cleared === true
    && cleared.json.clear?.deleted === false, '4c2 清理成功且保留文件（还有行为字段）', JSON.stringify(cleared.json.clear))
  const local = JSON.parse(await readFile(join(root, '.ag-mem', 'config.local.json'), 'utf8'))
  check(local.server === undefined && local.enabled === false, '4c3 只删 server.*，行为字段保留', JSON.stringify(local))
  check(cleared.json.status.localServer?.configured === false && cleared.json.status.connection === null,
    '4c4 清理后 status 立刻反映无本地连接', JSON.stringify(cleared.json.status.localServer))
  check(cleared.json.status.notes.length === 0, '4c5 清理后无告警', JSON.stringify(cleared.json.status.notes))

  const again = await call(handler, { action: 'clear-connection', root })
  check(again.json.ok === true && again.json.clear?.cleared === false && again.json.clear?.deleted === false,
    '4c6 幂等：再清理无变化', JSON.stringify(again.json.clear))

  // 文件里只有 server：连 config.local.json 一起删，避免留下 {}
  const root2 = join(work, 'clear-conn-only-server')
  await mkdir(join(root2, '.ag-mem'), { recursive: true })
  await writeFile(join(root2, '.ag-mem', 'config.local.json'), JSON.stringify({
    server: { url: 'http://127.0.0.1:31799', api_key: 'sgm_only' }
  }), 'utf8')
  await writeFile(join(root2, '.ag-mem', '.gitignore'), GITIGNORE_TEXT, 'utf8')
  const handler2 = createWorkspaceHandler({ cwd: work })
  const cleared2 = await call(handler2, { action: 'clear-connection', root: root2 })
  check(cleared2.json.ok === true && cleared2.json.clear?.cleared === true && cleared2.json.clear?.deleted === true,
    '4c7 只剩连接字段时删除空文件', JSON.stringify(cleared2.json.clear))
  let local2Missing = false
  try {
    await readFile(join(root2, '.ag-mem', 'config.local.json'), 'utf8')
  } catch {
    local2Missing = true
  }
  check(local2Missing === true, '4c8 config.local.json 确实被删除')
  const status2 = await call(handler2, { action: 'status', root: root2 })
  check(status2.json.found === false && status2.json.localServer?.configured === false && status2.json.paths.local === null,
    '4c9 删掉本地文件后 status 一致', JSON.stringify({ found: status2.json.found, paths: status2.json.paths, localServer: status2.json.localServer }))

  // 坏 JSON 拒绝且不改文件
  const root3 = join(work, 'clear-conn-bad-json')
  await mkdir(join(root3, '.ag-mem'), { recursive: true })
  await writeFile(join(root3, '.ag-mem', 'config.local.json'), '{oops', 'utf8')
  const handler3 = createWorkspaceHandler({ cwd: work })
  const bad = await call(handler3, { action: 'clear-connection', root: root3 })
  check(bad.status === 400 && /不是合法 JSON/.test(bad.json.message), '4c10 坏 JSON 拒绝并给原因', JSON.stringify(bad.json))
  check(await readFile(join(root3, '.ag-mem', 'config.local.json'), 'utf8') === '{oops', '4c11 坏 JSON 文件不被改动')
}
// #endregion

// #region 6. write：显式写工作区配置
{
  const root = join(work, 'writable')
  await mkdir(root, { recursive: true })
  const handler = createWorkspaceHandler({ cwd: work })
  await call(handler, { action: 'init', root })

  // 6a 写行为开关（config.json）
  const behavior = await call(handler, {
    action: 'write',
    root,
    target: 'config',
    values: {
      'capture.enabled': false, 'project.id': 'proj-w', 'recall.scope_mode': 'workspace',
      'skills.enabled': false, 'skills.limit': 5, 'skills.budget_chars': 1200
    }
  })
  check(behavior.json.ok === true && behavior.json.write.target === 'config', '6a 写 config 成功', JSON.stringify(behavior.json.write))
  const written = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  check(written.capture.enabled === false && written.project.id === 'proj-w' && written.recall.scope_mode === 'workspace',
    '6b 值落盘且嵌套正确', JSON.stringify(written))
  check(written.skills?.enabled === false && written.skills?.limit === 5 && written.skills?.budget_chars === 1200,
    '6b2 skills.* 写入并嵌套正确', JSON.stringify(written.skills))
  check(behavior.json.status.connection === null, '6c 只有行为开关时没有连接组（用面板）', JSON.stringify(behavior.json.status.connection))

  // 6d 写连接组（只允许 local），status 立刻反映
  const connection = await call(handler, {
    action: 'write',
    root,
    target: 'local',
    values: { 'server.url': 'http://127.0.0.1:31791', 'server.api_key': 'sgm_w', 'server.space': 'sp_w' }
  })
  check(connection.json.ok === true, '6d 写 local 成功', JSON.stringify(connection.json.write))
  check(connection.json.status.connection?.baseURL === 'http://127.0.0.1:31791'
    && connection.json.status.connection?.spaceId === 'sp_w', '6e 写后连接组立即生效', JSON.stringify(connection.json.status.connection))
  const localText = await readFile(join(root, '.ag-mem', 'config.local.json'), 'utf8')
  check(localText.includes('sgm_w'), '6f 密钥写进 config.local.json', localText.slice(0, 80))

  // 6g 连接字段拒绝写进可提交文件
  const refused = await call(handler, {
    action: 'write', root, target: 'config', values: { 'server.url': 'http://127.0.0.1:1' }
  })
  check(refused.status === 400 && /config\.local\.json/.test(refused.json.message), '6g 可提交文件拒绝连接字段', JSON.stringify(refused.json.message))

  // 6h unset 删除键
  const removed = await call(handler, { action: 'write', root, target: 'config', values: {}, unset: ['project.id'] })
  check(removed.json.ok === true && removed.json.write.removed.includes('project.id'), '6h unset 生效', JSON.stringify(removed.json.write))
  const afterUnset = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  check(afterUnset.project === undefined, '6i 删空的父对象也删掉', JSON.stringify(afterUnset))

  // 6j 保留未知键（labels/notes 是合法元数据）
  await writeFile(join(root, '.ag-mem', 'config.json'),
    JSON.stringify({ labels: { team: 'a' }, notes: '手写注解', capture: { enabled: true } }), 'utf8')
  const kept = await call(handler, { action: 'write', root, target: 'config', values: { 'machine.id': 'box-w' } })
  check(kept.json.ok === true, '6j 写入成功')
  const keptRaw = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  check(keptRaw.labels?.team === 'a' && keptRaw.notes === '手写注解' && keptRaw.machine.id === 'box-w',
    '6k 保留未知键并追加新值', JSON.stringify(keptRaw))

  // 6l 没初始化时拒绝写（不偷偷建目录）
  const root2 = join(work, 'writable2')
  await mkdir(root2, { recursive: true })
  const half = await call(handler, { action: 'write', root: root2, target: 'local', values: { 'server.api_key': 'k' } })
  check(half.status === 400 && /还没有 \.ag-mem/.test(half.json.message), '6l 没初始化时拒绝写', JSON.stringify(half.json.message))
  await call(handler, { action: 'init', root: root2 })

  // 6m 半套连接组：允许写，但回告警
  const half2 = await call(handler, { action: 'write', root: root2, target: 'local', values: { 'server.api_key': 'k' } })
  check(half2.json.ok === true && half2.json.write.warnings.some((note) => /没有 server\.url/.test(note)),
    '6n 半套连接组回告警', JSON.stringify(half2.json.write.warnings))

  // 6n 非法值拒绝
  const bad = await call(handler, { action: 'write', root, target: 'config', values: { 'recall.scope_mode': 'only' } })
  check(bad.status === 400 && /workspace \/ mixed \/ full/.test(bad.json.message), '6o 非法枚举拒绝', JSON.stringify(bad.json.message))
  const badSkills = await call(handler, { action: 'write', root, target: 'config', values: { 'skills.limit': 99 } })
  check(badSkills.status === 400 && /1–10/.test(badSkills.json.message), '6p 技能限额越界拒绝', JSON.stringify(badSkills.json.message))
}
// #endregion

// #region 6a. write target=auto：行为字段跨层更新/清空（修复 local 覆盖导致无法清空）
{
  const root = join(work, 'auto-writable')
  await mkdir(root, { recursive: true })
  const handler = createWorkspaceHandler({ cwd: work })
  await call(handler, { action: 'init', root })
  await call(handler, { action: 'write', root, target: 'config', values: { 'project.id': 'proj-auto' } })
  await call(handler, { action: 'write', root, target: 'local', values: { 'machine.id': 'local-machine' } })

  // 改一个只在 local 层存在的字段：通过 auto 更新 local，立刻生效。
  const setViaAuto = await call(handler, {
    action: 'write', root, target: 'auto', values: { 'machine.id': 'updated-machine' }
  })
  check(setViaAuto.json.ok === true && setViaAuto.json.write.target === 'auto'
    && setViaAuto.json.write.wrote.includes('machine.id'), '6a1 auto 更新已存在的私有层覆盖',
  JSON.stringify(setViaAuto.json.write))
  let localRaw = JSON.parse(await readFile(join(root, '.ag-mem', 'config.local.json'), 'utf8'))
  let configRaw = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  check(localRaw.machine?.id === 'updated-machine' && configRaw.machine?.id === undefined,
    '6a2 只更新已有 local 层，不往 config 新建该键',
    JSON.stringify({ local: localRaw.machine, config: configRaw.machine }))
  check(setViaAuto.json.status.values.machineId === 'updated-machine', '6a3 status 立即反映新值',
    JSON.stringify(setViaAuto.json.status.values.machineId))

  // 清空（空字符串）→ 两层都删除，避免 local 旧值把字段顶回来。
  const cleared = await call(handler, {
    action: 'write', root, target: 'auto', values: { 'machine.id': '' }
  })
  check(cleared.json.ok === true && cleared.json.write.removed.includes('machine.id'),
    '6a4 空字符串清空生效', JSON.stringify(cleared.json.write))
  localRaw = JSON.parse(await readFile(join(root, '.ag-mem', 'config.local.json'), 'utf8'))
  configRaw = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  check(localRaw.machine === undefined && configRaw.machine === undefined,
    '6a5 清空会删除两层里的 machine.id',
    JSON.stringify({ local: localRaw.machine, config: configRaw.machine }))
  check(cleared.json.status.values.machineId === undefined,
    '6a6 清空后有效值不再出现（回退全局/主机名）', JSON.stringify(cleared.json.status.values.machineId))

  // unset 同样跨层删除。
  await call(handler, { action: 'write', root, target: 'local', values: { 'machine.id': 'local-again' } })
  const unset = await call(handler, {
    action: 'write', root, target: 'auto', values: {}, unset: ['machine.id']
  })
  check(unset.json.ok === true && unset.json.write.removed.includes('machine.id'),
    '6a7 auto unset 跨层删除', JSON.stringify(unset.json.write))
  const localAfterUnset = JSON.parse(await readFile(join(root, '.ag-mem', 'config.local.json'), 'utf8'))
  check(localAfterUnset.machine === undefined, '6a8 auto unset 删除 local 覆盖', JSON.stringify(localAfterUnset))

  // 两层都有同一个键：一起更新，避免下层留旧值。
  await call(handler, { action: 'write', root, target: 'config', values: { 'project.id': 'both-proj' } })
  await call(handler, { action: 'write', root, target: 'local', values: { 'project.id': 'both-local' } })
  const both = await call(handler, {
    action: 'write', root, target: 'auto', values: { 'project.id': 'both-new' }
  })
  check(both.json.ok === true, '6a9 两层同键 auto 写入成功', JSON.stringify(both.json.write))
  const configBoth = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  const localBoth = JSON.parse(await readFile(join(root, '.ag-mem', 'config.local.json'), 'utf8'))
  check(configBoth.project?.id === 'both-new' && localBoth.project?.id === 'both-new',
    '6a10 两层同键一起更新',
    JSON.stringify({ config: configBoth.project?.id, local: localBoth.project?.id }))

  // 不存在的键默认写 config.json。
  const fresh = await call(handler, {
    action: 'write', root, target: 'auto', values: { 'recall.query_prompt': '{title}' }
  })
  const configFresh = JSON.parse(await readFile(join(root, '.ag-mem', 'config.json'), 'utf8'))
  check(fresh.json.ok === true && configFresh.recall?.query_prompt === '{title}',
    '6a11 不存在的键默认写 config.json', JSON.stringify(configFresh.recall))

  // auto 不接受连接字段；没初始化时同样拒绝。
  const badAuto = await call(handler, {
    action: 'write', root, target: 'auto', values: { 'server.url': 'http://127.0.0.1:1' }
  })
  check(badAuto.status === 400, '6a12 auto 拒绝连接字段', JSON.stringify(badAuto.json.message))
  const bareRoot = join(work, 'auto-bare')
  await mkdir(bareRoot, { recursive: true })
  const bare = await call(handler, { action: 'write', root: bareRoot, target: 'auto', values: { 'machine.id': 'x' } })
  check(bare.status === 400 && /还没有 \.ag-mem/.test(bare.json.message), '6a13 没初始化时 auto 拒绝',
    JSON.stringify(bare.json.message))
}
// #endregion

// #region 6a2. reveal：显式取明文密钥（只回文件层连接组）
{
  const root = join(work, 'reveal')
  await mkdir(join(root, '.ag-mem'), { recursive: true })
  await writeFile(join(root, '.ag-mem', 'config.json'), JSON.stringify({ project: { id: 'r' } }), 'utf8')
  await writeFile(join(root, '.ag-mem', 'config.local.json'),
    JSON.stringify({ server: { url: 'http://127.0.0.1:31799', api_key: 'sgm_reveal_me', space: 'sp_r' } }), 'utf8')
  await writeFile(join(root, '.ag-mem', '.gitignore'), GITIGNORE_TEXT, 'utf8')
  clearWorkspaceConfigCache()
  const handler = createWorkspaceHandler({ cwd: work })
  const shown = await call(handler, { action: 'reveal', root })
  check(shown.json.ok === true && shown.json.apiKey === 'sgm_reveal_me' && shown.json.source === 'local',
    '6a2 reveal 回明文密钥与来源', JSON.stringify(shown.json))
  const bare = join(work, 'reveal-none')
  await mkdir(join(bare, '.ag-mem'), { recursive: true })
  await writeFile(join(bare, '.ag-mem', 'config.json'), JSON.stringify({ project: { id: 'n' } }), 'utf8')
  clearWorkspaceConfigCache()
  const none = await call(handler, { action: 'reveal', root: bare })
  check(none.status === 400 && /没有文件层连接组/.test(none.json.message), '6a3 没有连接组时拒绝 reveal', JSON.stringify(none.json.message))
}
// #endregion

// #region 6b. sessionId → 会话 cwd（右栏面板自动定位）
{
  const root = join(work, 'by-session')
  await mkdir(join(root, '.ag-mem'), { recursive: true })
  await writeFile(join(root, '.ag-mem', 'config.json'), JSON.stringify({ project: { id: 'sess-proj' } }), 'utf8')
  await writeFile(join(root, '.ag-mem', '.gitignore'), GITIGNORE_TEXT, 'utf8')
  const agents = {
    get: (id) => (id === 'sess-1' ? { session: { header: { cwd: join(root, 'src') } } } : undefined)
  }
  const handler = createWorkspaceHandler({
    cwd: work,
    ctx: { get: (name) => (name === 'agents' ? agents : undefined) }
  })
  const bySession = await call(handler, { action: 'status', sessionId: 'sess-1' })
  check(bySession.json.ok === true && bySession.json.root === root, '6p sessionId 解析到会话 cwd 的工作区', JSON.stringify(bySession.json.root))
  const explicit = await call(handler, { action: 'status', sessionId: 'sess-1', root: work })
  check(explicit.json.requestedRoot === work, '6q 显式 root 优先于 sessionId', JSON.stringify(explicit.json.requestedRoot))
  const unknown = await call(handler, { action: 'status', sessionId: 'missing' })
  check(unknown.status === 400 && /无法定位会话工作区/.test(unknown.json.message),
    '6r 会话定位失败时不悄悄回落进程目录', JSON.stringify(unknown.json.message))
}
// #endregion

// #region 7. workspaces：列宿主注册的工作区
{
  const registry = {
    list: () => [
      { id: 'ws1', path: '/data/ai/sg-mem/dsh-sg-mem-client', title: 'dsh-sg-mem-client' },
      { workspaceId: 'ws2', path: '/tmp/other', title: 'other' }
    ]
  }
  const handler = createWorkspaceHandler({ cwd: work, ctx: { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) } })
  const { json } = await call(handler, { action: 'workspaces' })
  check(json.ok === true && json.workspaces.length === 2, '7a 列出已注册工作区', JSON.stringify(json.workspaces))
  check(json.workspaces[0].id === 'ws1' && json.workspaces[1].id === 'ws2', '7b workspaceId/id 都兼容', JSON.stringify(json.workspaces))
  const noCtx = createWorkspaceHandler({ cwd: work })
  const empty = await call(noCtx, { action: 'workspaces' })
  check(empty.json.ok === true && empty.json.workspaces.length === 0 && typeof empty.json.note === 'string',
    '7c 没有注册表时给空列表 + 提示', JSON.stringify(empty.json))

  // DSH 0.4.0 起 Workspace 不再带 path；主目录改从默认 environment 读，旧版的 path 仍优先。
  const newerRegistry = {
    list: () => [
      { id: 'ws3', defaultEnvironmentId: 'env3', title: 'env3' },
      { workspaceId: 'ws4', defaultEnvironmentId: 'env4', title: 'env4' },
      { id: 'ws5', path: '/legacy/ws5', title: 'legacy' }
    ],
    environments: {
      mainDirectory: (id) => ({ env3: '/env/3', env4: '/env/4' }[id])
    }
  }
  const newerHandler = createWorkspaceHandler({ cwd: work, ctx: { get: (name) => (name === 'workspaceRegistry' ? newerRegistry : undefined) } })
  const newer = await call(newerHandler, { action: 'workspaces' })
  check(newer.json.ok === true && newer.json.workspaces.length === 3, '7d 新 API 仍列出全部工作区', JSON.stringify(newer.json))
  check(newer.json.workspaces[0].id === 'ws3' && newer.json.workspaces[1].id === 'ws4',
    '7e 新 API 的 id / workspaceId 兼容', JSON.stringify(newer.json))
  check(newer.json.workspaces[0].path === '/env/3' && newer.json.workspaces[1].path === '/env/4',
    '7f 没有 path 时从默认 environment 的主目录取路径', JSON.stringify(newer.json))
  check(newer.json.workspaces[2].path === '/legacy/ws5',
    '7g 旧版 Workspace 的 path 仍然优先', JSON.stringify(newer.json))
}
// #endregion

// #region 8b. test：宿主侧连接测试（浏览器只打同源路由）
{
  const seen = []
  const SPACES = [
    { id: 'sp_demo', name: '演示空间', permission: 'write', role: 'owner', memoryAccess: 'all', isCurrent: true },
    { id: 'sp_two', name: '第二个', permission: 'write', role: 'writer', memoryAccess: 'self', isCurrent: false }
  ]
  let healthBroken = false
  let multiSpace = false
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers })
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.url === '/health') {
      if (healthBroken) return json(500, { ok: false, error: 'boom' })
      return json(200, { ok: true, version: '0.6.0' })
    }
    if (req.headers.authorization === 'Bearer sgm_bad') {
      return json(401, { ok: false, error: 'unauthorized', message: '密钥无效' })
    }
    if (req.url === '/api/v1/spaces') {
      // 单空间密钥只授权一个空间；多空间密钥才是两个（用于 space_required）。
      const list = multiSpace ? SPACES : SPACES.slice(0, 1)
      return json(200, { ok: true, spaces: list })
    }
    if (req.url === '/api/v1/space') {
      const requested = req.headers['x-sg-mem-space']
      if (multiSpace && requested === undefined) {
        return json(400, { ok: false, error: 'space_required', message: '该密钥关联多个空间，请指定空间名或 ID' })
      }
      // 服务端只认空间 ID：拿名字当头必须报 space_not_found（复现用户踩过的坑）。
      const found = SPACES.find((item) => item.id === requested)
      if (requested === undefined) {
        const first = SPACES[0]
        return json(200, {
          ok: true,
          spaceId: first.id,
          space: { name: '董永赛', spaceId: first.id, spaceName: first.name, role: first.role, memoryAccess: first.memoryAccess }
        })
      }
      if (found === undefined) return json(404, { ok: false, error: 'space_not_found', message: '空间不存在或无权访问' })
      return json(200, {
        ok: true,
        spaceId: found.id,
        space: { name: '董永赛', spaceId: found.id, spaceName: found.name, role: found.role, memoryAccess: found.memoryAccess }
      })
    }
    json(404, { ok: false })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const handler = createWorkspaceHandler({ cwd: work })

  // 9a-9e：空间写 ID，成功
  const ok = await call(handler, { action: 'test', url: `${base}/`, apiKey: 'sgm_t', space: 'sp_demo' })
  check(ok.json.ok === true && ok.json.step === 'done' && ok.json.version === '0.6.0', '9a 宿主探测成功回版本', JSON.stringify(ok.json))
  check(ok.json.space?.spaceName === '演示空间' && ok.json.spaceId === 'sp_demo', '9b 回填空间与身份', JSON.stringify(ok.json.space))
  const spaceReq = seen.find((item) => item.url === '/api/v1/space')
  check(spaceReq?.headers?.authorization === 'Bearer sgm_t', '9c 宿主带上 Bearer 密钥', JSON.stringify(spaceReq?.headers))
  check(spaceReq?.headers?.['x-sg-mem-space'] === 'sp_demo', '9d 宿主带上空间 ID 头', JSON.stringify(spaceReq?.headers))
  check(ok.status === 200, '9e test 不需要 root/session', String(ok.status))

  // 9e2：空间写名字 → 先经 /api/v1/spaces 解析成 ID，再发头
  seen.length = 0
  const byName = await call(handler, { action: 'test', url: base, apiKey: 'sgm_t', space: '演示空间' })
  const namedReq = seen.find((item) => item.url === '/api/v1/space')
  check(byName.json.ok === true && byName.json.spaceId === 'sp_demo', '9e2 空间名解析成功', JSON.stringify(byName.json))
  check(namedReq?.headers?.['x-sg-mem-space'] === 'sp_demo', '9e3 请求头发的是解析后的空间 ID，不是名字',
    JSON.stringify(namedReq?.headers))
  check(seen.some((item) => item.url === '/api/v1/spaces'), '9e4 空间名先查 /api/v1/spaces')

  // 9e5：空间名写错（用户把用户名当空间名）→ 明确报找不到 + 可用清单
  const wrong = await call(handler, { action: 'test', url: base, apiKey: 'sgm_t', space: 'dongasai' })
  check(wrong.json.ok === false && wrong.json.step === 'space' && /找不到空间/.test(wrong.json.message)
    && /演示空间/.test(wrong.json.message), '9e5 空间写错时提示可用空间', JSON.stringify(wrong.json))

  // 9f：多空间未指定 → space_required 译成可读原因
  multiSpace = true
  const multi = await call(handler, { action: 'test', url: base, apiKey: 'sgm_t' })
  check(multi.json.ok === false && multi.json.step === 'space' && /需要指定空间/.test(multi.json.message),
    '9f 多空间未指定时给可操作提示', JSON.stringify(multi.json))
  multiSpace = false
  // 9f2：单空间不填空间 → 省略头，用密钥唯一授权
  const single = await call(handler, { action: 'test', url: base, apiKey: 'sgm_t' })
  check(single.json.ok === true && single.json.spaceId === 'sp_demo', '9f2 单空间可留空', JSON.stringify(single.json))

  // 9g：密钥无效 → 401 译成可读原因（仍带版本）
  const denied = await call(handler, { action: 'test', url: base, apiKey: 'sgm_bad', space: 'sp_demo' })
  check(denied.json.ok === false && denied.json.step === 'space' && /API 密钥/.test(denied.json.message)
    && denied.json.version === '0.6.0', '9g 401 给可读原因且保留版本', JSON.stringify(denied.json))

  // 9h：/health 非 2xx
  healthBroken = true
  const broken = await call(handler, { action: 'test', url: base })
  check(broken.json.ok === false && broken.json.step === 'health' && /HTTP 500/.test(broken.json.message),
    '9h /health 非 2xx 报 HTTP 状态', JSON.stringify(broken.json))
  healthBroken = false

  const invalid = await call(handler, { action: 'test', url: 'ftp://example.com' })
  check(invalid.json.ok === false && invalid.json.step === 'url', '9i 只接受 http/https', JSON.stringify(invalid.json))

  await new Promise((resolve) => server.close(resolve))
  const down = await call(handler, { action: 'test', url: base, apiKey: 'sgm_t' })
  check(down.json.ok === false && down.json.step === 'health' && /不可达/.test(down.json.message),
    '9j 连不上时给出可读原因', JSON.stringify(down.json))
}
// #endregion

// #region 5. 异常输入
{
  const handler = createWorkspaceHandler({ cwd: work })
  const unknown = await call(handler, { action: 'nope' })
  check(unknown.status === 400 && unknown.json.ok === false, '5a 未知 action → 400', String(unknown.status))

  const broken = await handler(new Request('http://127.0.0.1/api/sg-mem/workspace', { method: 'POST', body: '{oops' }))
  check(broken.status === 200, '5b 坏 JSON 当成空请求不抛', String(broken.status))
}
// #endregion

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
