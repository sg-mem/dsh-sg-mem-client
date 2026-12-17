/**
 * 探针：通用工具 `ask`（`lib/ask.js`）。
 *
 * 覆盖：
 *   1. 选项归一化矩阵（字符串 / {label} / 重复 / 空标签 / 非数组）；
 *   2. 成功响应映射（decided / undecided，decisionId/uri/evidence 透传）；
 *   3. 服务端 ok:false（agent 未启用）与不可达都变成 ok:false + message，不抛；
 *   4. 请求体：question/options/context/timeout/layer/callerCwd；
 *   5. 工作区 `.ag-mem/config.json` 覆盖地址/密钥/空间。
 *
 * 跑法：node probe/probe-ask.mjs
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAskTool, normalizeOptions } from '../lib/ask.js'
import { createProxy } from '../lib/proxy.js'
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

function checkThrows(fn, name, contains) {
  try {
    fn()
    check(false, name, '没有抛错')
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    check(text.includes(contains), name, text)
  }
}

const work = await mkdtemp(join(tmpdir(), 'sg-mem-ask-'))

// #region 1. 选项归一化
check(JSON.stringify(normalizeOptions(['A', 'B'])) === '["A","B"]', '1a 字符串数组')
check(JSON.stringify(normalizeOptions([{ label: 'A' }, { text: 'B' }, { value: 'C' }])) === '["A","B","C"]', '1b 对象取 label/text/value')
check(normalizeOptions(undefined).length === 0, '1c 省略 options 为自由提问')
checkThrows(() => normalizeOptions(['A', 'A']), '1d 重复标签被拒', '重复')
checkThrows(() => normalizeOptions(['A', { label: '  ' }]), '1e 空标签被拒', '缺少标签')
checkThrows(() => normalizeOptions('A'), '1f 非数组被拒', '必须是数组')
// #endregion

// #region 2. 成功映射
{
  const calls = []
  const fakeProxy = {
    async request(path, body, overrides) {
      calls.push({ path, body, overrides })
      return {
        ok: true,
        id: 'd-1',
        uri: 'users/u/decisions/d-1.md',
        selected: 'A',
        answer: '选 A',
        rationale: '证据支持 A',
        confidence: 0.8,
        evidence: [{ uri: 'users/u/x.md', type: 'preference', title: '偏好', score: 1 }],
        model: 'stub',
        searchMode: 'keyword',
        spaceId: 'sp_probe'
      }
    }
  }
  const tool = createAskTool({ proxy: fakeProxy })
  check(tool.name === 'ask', '2a 工具名是 ask', tool.name)
  check(tool.isConcurrencySafe === undefined, '2b 不声明并发安全')
  const project = join(work, 'proj-a')
  await mkdir(project, { recursive: true })
  const result = await tool.execute(
    { question: '用哪个？', options: [{ label: 'A' }, { label: 'B' }], context: '单机', timeout: 30 },
    { agent: { session: { header: { cwd: project } } } }
  )
  check(result.ok === true && result.status === 'decided', '2c decided 映射', JSON.stringify(result))
  check(result.decisionId === undefined && result.uri === undefined, '2d 不透传 id/uri（solve 只回结论）')
  check(result.selected === 'A' && result.confidence === 0.8, '2e selected/confidence 透传')
  check(Array.isArray(result.evidence) && result.evidence.length === 1, '2f evidence 透传')
  const call = calls.at(-1)
  check(call.path === '/api/v1/decision/solve', '2g 打到 /api/v1/decision/solve', call.path)
  check(JSON.stringify(call.body.options) === '["A","B"]', '2h options 传标签数组', JSON.stringify(call.body))
  check(call.body.context === '单机' && call.body.timeout === 30 && call.body.layer === undefined, '2i context/timeout 透传，不带 layer')
  check(call.body.callerCwd === project, '2j callerCwd 用会话 cwd')
  check(result.spaceId === 'sp_probe', '2k spaceId 透传')

  // undecided：服务器模型没选中合法选项
  fakeProxy.request = async (path, body, overrides) => {
    calls.push({ path, body, overrides })
    return { ok: true, id: 'd-2', uri: 'users/u/decisions/d-2.md', selected: '', answer: '证据不足', spaceId: 'sp' }
  }
  const undecided = await createAskTool({ proxy: fakeProxy }).execute({ question: '随便问' })
  check(undecided.ok === true && undecided.status === 'undecided', '2l 没选中时有 undecided', JSON.stringify(undecided))
  check(undecided.selected === undefined && !JSON.stringify(undecided).includes('undefined'), '2m undecided 不带 undefined 字段')
  check(calls.at(-1)?.body?.options === undefined, '2n 自由提问不带 options')
}
// #endregion

// #region 3. 失败路径
{
  const disabled = createAskTool({
    proxy: { request: async () => ({ ok: false, message: '服务器 agent 未启用', note: '先在服务配置里启用 agent' }) }
  })
  const result = await disabled.execute({ question: 'q' })
  check(result.ok === false && String(result.message).includes('未启用'), '3a 服务端 ok:false 原样转述', JSON.stringify(result))
  check(result.question === 'q' && String(result.note).includes('启用'), '3b 带 note 帮助排查')

  const empty = await disabled.execute({ question: '   ' })
  check(empty.ok === false && String(empty.message).includes('不能为空'), '3c 空问题本地拒绝')

  const dead = createAskTool({
    proxy: createProxy({ config: { serverURL: { get: () => 'http://127.0.0.1:9' }, apiKey: { get: () => 'k' }, spaceId: { get: () => '' } }, timeoutMs: 1500 })
  })
  const unreachable = await dead.execute({ question: 'q' })
  check(unreachable.ok === false && String(unreachable.message).includes('不可达'), '3d 不可达变成 ok:false', JSON.stringify(unreachable))
}
// #endregion

// #region 4. 工作区覆盖
{
  const project = join(work, 'proj-b')
  await mkdir(join(project, '.ag-mem'), { recursive: true })
  await writeFile(join(project, '.ag-mem', 'config.local.json'), JSON.stringify({
    server: { url: 'http://127.0.0.1:31791', api_key: 'sgm_ws', space: 'sp_ws' }
  }), 'utf8')
  clearWorkspaceConfigCache()
  let captured = null
  const tool = createAskTool({
    proxy: {
      async request(path, body, overrides) {
        captured = { path, body, overrides }
        return { ok: true, id: 'd-3', selected: 'A', spaceId: 'sp_ws' }
      }
    }
  })
  await tool.execute({ question: 'q', options: ['A'] }, { agent: { session: { header: { cwd: project } } } })
  const connection = captured?.overrides?.connection
  check(connection?.baseURL === 'http://127.0.0.1:31791', '4a 工作区整组地址覆盖', JSON.stringify(captured?.overrides))
  check(connection?.apiKey === 'sgm_ws' && connection?.spaceId === 'sp_ws', '4b 密钥/空间在同一连接组', JSON.stringify(captured?.overrides))
  check(connection?.source === 'local', '4c 连接组来源可追溯', JSON.stringify(connection))
}
// #endregion

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
