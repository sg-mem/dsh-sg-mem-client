/**
 * 探针：对着**真实 sg-mem 服务**跑一遍客户端工具（0.6.0 契约）。
 *
 * 不自己起服务：由 `probe/live-server.py` 起临时实例并注入环境变量。
 *
 * 跑法：
 *   node probe/live-server.py        # 起桩服务 + 跑本探针 + 关掉
 * 或手动：
 *   SG_MEM_BASE=http://127.0.0.1:31799 SG_MEM_KEY=sgm_... SG_MEM_SPACE=sp_... node probe/probe-live.mjs
 *
 * 覆盖：health / space / write(self) / read / search / overview / list / share /
 *       write(space) / forget / ask(decision solve) / memory_reflect / capture /
 *       鉴权失败映射。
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
  const written = await tool('memory_write').execute({ type: 'note', title, content: '探针正文', tags: ['probe'] }, exec)
  check(written.ok === true && String(written.uri).startsWith('user/'), '2a write 落个人层', JSON.stringify(written))
  check(written.spaceId === spaceId, '2b write 响应带 spaceId')
  selfNote = written

  const read = await tool('memory_read').execute({ uri: written.uri }, exec)
  check(read.ok === true && String(read.content).includes('探针正文'), '2c read 读回正文', JSON.stringify(read).slice(0, 160))
  check(read.layer === 'self', '2d read 标明个人层')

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

// #region 5b. memory_reflect（服务端召回）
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
