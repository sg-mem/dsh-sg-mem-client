/**
 * 探针：对着**真实 sg-mem 服务**跑一遍客户端工具（0.6.0 契约）。
 *
 * 不自己起服务：由 `probe/live-server.py` 起临时实例并注入环境变量。
 *
 * 跑法：
 *   python3 probe/live-server.py     # 起桩服务 + 跑本探针 + 关掉（用服务端 venv 的 python3）
 * 或手动：
 *   SG_MEM_BASE=http://127.0.0.1:31799 SG_MEM_KEY=sgm_... SG_MEM_SPACE=sp_... node probe/probe-live.mjs
 *
 * 覆盖：health / space / write(self) / read / search / overview / list / share /
 *       write(space) / forget / ask(decision solve) / recall(作用域+画像) / reflect /
 *       人物画像 soul 读写 / capture / 鉴权失败映射。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAskTool } from '../lib/ask.js'
import { createMemoryTools } from '../lib/memory-tools.js'
import { createProxy } from '../lib/proxy.js'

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

const baseURL = process.env.SG_MEM_BASE
const apiKey = process.env.SG_MEM_KEY
const spaceId = process.env.SG_MEM_SPACE ?? ''
if (!baseURL || !apiKey) {
  console.error('缺少 SG_MEM_BASE / SG_MEM_KEY 环境变量')
  process.exit(2)
}

const config = Object.fromEntries(Object.entries({
  serverURL: baseURL,
  apiKey,
  spaceId,
  captureEnabled: true
}).map(([key, value]) => [key, { get: () => value }]))

const proxy = createProxy({ config })
const memory = createMemoryTools({ proxy })
const tool = (name) => memory.find((item) => item.name === name)
const ask = createAskTool({ proxy })
const work = await mkdtemp(join(tmpdir(), 'sg-mem-live-'))
const exec = { agent: { session: { id: 'sess-live', header: { cwd: work } } } }

// #region 1. 连接与空间
{
  const health = await proxy.health()
  check(health.ok === true && String(health.version).startsWith('0.6'), '1a health 版本 0.6.x', JSON.stringify(health))
  const current = await proxy.space()
  check(current.ok === true && current.spaceId === spaceId, '1b 当前空间与配置一致', JSON.stringify(current))
  const spaces = await proxy.spaces()
  check(spaces.ok === true && spaces.spaces.some((item) => item.id === spaceId), '1c 空间列表包含该空间')
}
// #endregion

// #region 2. 写入 / 读取 / 检索 / 总览 / 列表
let selfNote = null
{
  const title = `探针记忆 ${Date.now()}`
  const written = await tool('memory_write').execute({
    type: 'note', title, content: '探针正文', tags: ['probe'],
    server: 'probe-host', pwd: work, project_id: 'probe-project'
  }, exec)
  check(written.ok === true && String(written.uri).startsWith('users/'), '2a write 落个人层', JSON.stringify(written))
  check(written.spaceId === spaceId, '2b write 响应带 spaceId')
  selfNote = written

  const read = await tool('memory_read').execute({ uri: written.uri }, exec)
  check(read.ok === true && String(read.content).includes('探针正文'), '2c read 读回正文', JSON.stringify(read).slice(0, 160))
  check(read.layer === 'self', '2d read 标明个人层')
  check(read.server === 'probe-host' && read.pwd === work && read.projectId === 'probe-project',
    '2d2 写作用域 server/pwd/projectId 落 front-matter 并回显',
    JSON.stringify({ server: read.server, pwd: read.pwd, projectId: read.projectId }))

  const search = await tool('memory_search').execute({ query: '探针正文', limit: 5 }, exec)
  check(search.ok === true && search.results.some((item) => item.uri === written.uri), '2e search 命中刚写的条目', JSON.stringify(search).slice(0, 160))
  check(search.mode === 'keyword' || search.mode === 'hybrid', '2f search 返回检索模式', search.mode)

  const overview = await tool('memory_overview').execute({}, exec)
  check(overview.ok === true && String(overview.content).length > 0, '2g overview 有内容')

  const list = await tool('memory_list').execute({ limit: 10 }, exec)
  check(list.ok === true && list.entries.some((item) => item.uri === written.uri), '2h list 含该条目')
  check(typeof list.counts === 'object' && list.overview === 'MEMORY.md', '2i list 带 counts/overview')
}
// #endregion

// #region 3. 空间层写入与共享
let shared = null
{
  const title = `空间记忆 ${Date.now()}`
  const written = await tool('memory_write').execute({ type: 'note', title, content: '空间层正文', layer: 'space' }, exec)
  check(written.ok === true && String(written.uri).startsWith('public/'), '3a layer=space 落公共层', JSON.stringify(written))
  check(written.layer === 'space', '3b layer 回显 space')

  const copy = await tool('memory_share').execute({ uri: selfNote.uri }, exec)
  check(copy.ok === true && String(copy.uri).startsWith('public/'), '3c share 复制到公共层', JSON.stringify(copy))
  shared = copy
  const read = await tool('memory_read').execute({ uri: copy.uri }, exec)
  check(read.ok === true && read.layer === 'space' && read.copiedFrom === selfNote.uri, '3d 共享副本带 copiedFrom', JSON.stringify({ layer: read.layer, copiedFrom: read.copiedFrom }))

  const forgotten = await tool('memory_forget').execute({ uri: copy.uri, confirm: true }, exec)
  check(forgotten.ok === true, '3e forget 删除共享副本', JSON.stringify(forgotten))
}
// #endregion

// #region 4. ask（服务端决策）
{
  const result = await ask.execute({
    question: '探针该选哪个方案？',
    options: ['方案 A', '方案 B'],
    context: '这是探针，选哪个都行，但必须逐字命中选项。'
  }, exec)
  check(result.ok === true, '4a ask 返回 ok', JSON.stringify(result).slice(0, 200))
  check(result.status === 'decided' && result.selected === '方案 B', '4b 服务器选定方案 B（桩 LLM）', JSON.stringify({ status: result.status, selected: result.selected }))
  check(result.decisionId === undefined && result.uri === undefined, '4c solve 只回结论，不产生决策记录')
  check(Array.isArray(result.evidence), '4d 返回检索证据')
  check(result.spaceId === spaceId, '4e 决策在当前空间')
}
// #endregion

// #region 5. memory_recall + memory_reflect（服务器端召回）
{
  const recalled = await tool('memory_recall').execute({ query: '探针正文', limit: 5 }, exec)
  check(recalled.ok === true, '5a recall 返回 ok', JSON.stringify(recalled).slice(0, 200))
  check(['keyword', 'hybrid', 'recent'].includes(recalled.mode), '5b recall 带模式', recalled.mode)
  check(Array.isArray(recalled.entries) && typeof recalled.text === 'string', '5c recall 返回 entries + text')
}
// #endregion

// #region 5b. 人物画像 soul（读写）
{
  const empty = await tool('memory_soul').execute({ layer: 'self' }, exec)
  check(empty.ok === true && empty.soul !== undefined, '5g soul 读返回结构', JSON.stringify(empty).slice(0, 200))
  check(empty.soul.exists === false || typeof empty.soul.content === 'string', '5h 初次画像为空或已有内容')
  check(empty.spaceId === spaceId, '5i soul 响应带 spaceId')

  const merged = await tool('memory_soul_write').execute({ content: '语气直接，先给结论。', layer: 'self' }, exec)
  check(merged.ok === true && merged.merged === true, '5j soul 提交由服务器 agent 合并', JSON.stringify(merged).slice(0, 240))
  check(merged.spaceId === spaceId && Number(merged.charCount) > 0, '5k 合并后返回字符数', JSON.stringify(merged))

  const after = await tool('memory_soul').execute({ layer: 'self' }, exec)
  check(after.soul?.exists === true && String(after.soul.content).trim() !== '', '5l 画像已落盘', JSON.stringify(after.soul).slice(0, 160))
}
// #endregion

// #region 5c. recall 作用域 + 画像
{
  const scoped = await tool('memory_recall').execute({ pwd: work, project_id: 'probe-project', limit: 5 }, exec)
  check(scoped.ok === true && Array.isArray(scoped.entries), '5m 带作用域召回', JSON.stringify(scoped).slice(0, 160))
  check(['project_id', 'pwd', 'server', 'global'].includes(scoped.scope?.source), '5n 返回作用域来源', JSON.stringify(scoped.scope))
  check(scoped.soul === null, '5o memory_recall 不返回人物画像（soul:null）', JSON.stringify(scoped.soul))
  check(scoped.skills === undefined && scoped.skillText === undefined,
    '5o2 memory_recall 不返回技能摘要', JSON.stringify({ skills: scoped.skills, skillText: scoped.skillText }))

  const forced = await tool('memory_recall').execute({ query: '探针正文', includeSoul: true, includeSkills: true, limit: 3 }, exec)
  check(forced.ok === true && forced.soul === null && forced.skills === undefined && forced.skillText === undefined,
    '5p 即使显式传开关也强制不带画像/技能', JSON.stringify({ soul: forced.soul, skills: forced.skills, skillText: forced.skillText }))
}
// #endregion

// #region 5d. memory_reflect（服务端召回）
{
  const result = await tool('memory_reflect').execute({ question: '探针正文说了什么？', limit: 4 }, exec)
  check(result.ok === true, '5d reflect 返回 ok', JSON.stringify(result).slice(0, 300))
  check(result.mode === 'agent' && typeof result.answer === 'string' && result.answer !== '', '5e 服务器 agent 综合回答', JSON.stringify({ mode: result.mode, answer: result.answer }))
  check(Array.isArray(result.evidence) && result.evidence.length > 0, '5f 带检索证据')
}
// #endregion

// #region 6. capture
{
  const result = await proxy.request('/api/v1/capture', {
    sessionId: 'sess-live',
    turn: 1,
    cwd: work,
    title: '探针会话',
    source: 'dsh',
    messages: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '在的' }
    ]
  })
  check(result.ok === true && Number(result.stored) >= 1, '6a capture 落盘', JSON.stringify(result))
  check(result.spaceId === spaceId, '6b capture 落在当前空间')
}
// #endregion

// #region 7. 鉴权失败映射
{
  const bad = createProxy({ config: Object.fromEntries(Object.entries({ serverURL: baseURL, apiKey: 'sgm_bad_bad', spaceId }).map(([key, value]) => [key, { get: () => value }])) })
  try {
    await bad.request('/api/v1/memory/list', {})
    check(false, '7a 错误密钥应当失败')
  } catch (error) {
    check(String(error.message).includes('401'), '7a 错误密钥翻成 401 提示', error.message)
  }
}
// #endregion

// 清理：删掉探针写的个人层条目
if (selfNote !== null) {
  const cleanup = await tool('memory_forget').execute({ uri: selfNote.uri, confirm: true }, exec)
  check(cleanup.ok === true, '8a 清理探针记忆', JSON.stringify(cleanup))
}

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
