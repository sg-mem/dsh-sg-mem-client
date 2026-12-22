/**
 * 探针：`lib/recall.js`（会话开始的三块独立注入：记忆 / 人物画像 / 技能摘要）。
 *
 * 覆盖：
 *   1. 纯函数请求体：记忆（作用域/预算/检索词模板，固定不带画像与技能）、画像请求体、
 *      技能参数/条数预算/请求路径（有检索词 search、没有 list）、同名 self 优先去重、摘要拼装与截断；
 *   2. 三块消息各自生成、来源标记正确、不互相混入；空内容不产生消息；
 *   3. `registerRecallInjection`：第一轮第一步三块并行独立请求一次，顺序固定，同会话后续不再请求；
 *   4. 子代理会话、空轮次、被拒绝的步骤不注入；
 *   5. 三个开关分别双向生效（插件 / 工作区 / 总开关），关掉一块不影响另外两块；
 *   6. 三块失败各自隔离：只 warn、不抛，其余块照常注入，本轮照常进入；配置层告警每个会话报一次。
 *
 * 跑法：node probe/probe-recall.mjs
 */
import { hostname } from 'node:os'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { renderQueryPrompt } from '../lib/query-prompt.js'
import {
  DEFAULT_SKILLS_BUDGET,
  DEFAULT_SKILLS_LIMIT,
  RECALL_LIMIT,
  RECALL_MAX_CHARS,
  RECALL_SOURCE,
  SKILL_SOURCE,
  SOUL_SOURCE,
  pickSkillRows,
  recallBodyOf,
  recallMessageOf,
  registerRecallInjection,
  skillMessageOf,
  skillRequestOf,
  skillSummaryOf,
  skillsOptionsOf,
  soulBodyOf,
  soulMessageOf,
  userTextOf
} from '../lib/recall.js'
import {
  RECALL_INFO_ROUTE,
  createRecallDiagnosticsStore,
  createRecallInfoHandler
} from '../lib/recall-diagnostics.js'
import {
  RECALL_INFO_KINDS,
  RECALL_INFO_PROJECTION_KEY,
  createRecallInfoProjection,
  recallInfoItemOfEvent,
  registerRecallInfoProjection
} from '../lib/recall-projection.js'
import { clearWorkspaceConfigCache } from '../lib/workspace-config.js'

let passed = 0
const failures = []

/**
 * 断言。
 * @param {boolean} condition - 是否成立。
 * @param {string} name - 断言名。
 * @param {string} [detail] - 细节。
 */
function check(condition, name, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push({ name, detail })
  console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** volatile 配置假件。 */
function fakeConfig(values) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
}

/** 假代理：按路径回三块各自的响应，记录每次请求。 */
function recordingProxy(requests, overrides = {}) {
  return {
    async request(path, body, options) {
      requests.push({ path, body, options })
      if (Object.prototype.hasOwnProperty.call(overrides, path)) {
        const answer = overrides[path]
        if (answer instanceof Error) throw answer
        if (typeof answer === 'function') return answer()
        return answer
      }
      if (path === '/api/v1/memory/recall') return { ok: true, text: '## 记忆召回（1 条）\n- 记忆正文' }
      if (path === '/api/v1/memory/soul') return { ok: true, soul: { exists: true, content: '语气直接。' } }
      if (path === '/api/v1/skills/search' || path === '/api/v1/skills/list') {
        return {
          ok: true,
          results: [{ name: 'release-check', layer: 'space', title: '发布前检查', description: '发布前用' }],
          skills: [{ name: 'release-check', layer: 'space', title: '发布前检查', description: '发布前用' }]
        }
      }
      return { ok: true }
    }
  }
}

const work = await mkdtemp(join(tmpdir(), 'sg-mem-recall-'))
process.env.XDG_CONFIG_HOME = join(work, 'xdg')
const workspace = join(work, 'proj')
await mkdir(join(workspace, '.ag-mem'), { recursive: true })
await writeFile(join(workspace, '.ag-mem', 'config.json'), '{}\n', 'utf8')
await writeFile(join(workspace, '.ag-mem', '.gitignore'), '*\n!config.json\n!.gitignore\n', 'utf8')
await mkdir(join(workspace, '.git'), { recursive: true })
await writeFile(join(workspace, '.git', 'config'),
  '[remote "origin"]\n\turl = git@github.com:sg-mem/dsh-sg-mem-client.git\n', 'utf8')

// #region 1. 纯函数：请求体与摘要
{
  const body = recallBodyOf({
    cwd: join(workspace, 'src'),
    root: workspace,
    title: '部署排障',
    config: { projectId: 'ws-project', soulLayer: 'space', recallScopeMode: 'workspace' },
    pluginConfig: { projectId: 'plugin-project', soulEnabled: true, soulLayer: 'self' }
  })
  check(body.project_id === 'ws-project', '1a 工作区 project.id 优先于插件', JSON.stringify(body))
  check(body.pwd === workspace, '1b pwd 是工作区根（不是会话 cwd）', JSON.stringify(body))
  check(body.context === '部署排障', '1c 会话标题作为 context 种子', JSON.stringify(body))
  check(body.limit === RECALL_LIMIT && body.maxChars === RECALL_MAX_CHARS, '1d 预算字段', JSON.stringify(body))
  check(body.scopeMode === 'workspace', '1e2 工作区 recall.scope_mode 生效', JSON.stringify(body.scopeMode))
  check(body.includeSoul === false, '1f 记忆请求固定不带画像', JSON.stringify(body.includeSoul))
  check(body.includeSkills === false, '1f2 记忆请求固定不带技能摘要', JSON.stringify(body.includeSkills))
  check(body.soulLayer === undefined && body.skillsLimit === undefined && body.skillsBudgetChars === undefined,
    '1f3 记忆请求不再有画像/技能参数', JSON.stringify(Object.keys(body)))
  check(body.server === hostname().trim(), '1g server 默认取本机名', JSON.stringify(body))
  check(body.project_hint === undefined, '1h 有显式 project.id 就不发 hint', JSON.stringify(body.project_hint))

  const byPlugin = recallBodyOf({ root: workspace, config: {}, pluginConfig: { projectId: 'plugin-project' } })
  check(byPlugin.project_id === 'plugin-project', '1i 面板 projectId 次之', JSON.stringify(byPlugin))

  // 留空 → 只发 git 身份原文，服务端推导（D6 修订）。
  const derived = recallBodyOf({ root: workspace, config: {} })
  check(derived.project_id === undefined && derived.project_hint?.git_remote === 'git@github.com:sg-mem/dsh-sg-mem-client.git',
    '1j 留空时发 project_hint（git 原文，不归一化）', JSON.stringify(derived.project_hint))
  check(derived.project_hint?.git_dir === 'proj', '1k hint 带工作区目录名', JSON.stringify(derived.project_hint))

  // 没有 .ag-mem 但在 git 仓库里：仍应走项目根 + hint（不能退化成 global）。
  const gitOnly = join(work, 'git-only-repo')
  await mkdir(join(gitOnly, '.git'), { recursive: true })
  await writeFile(join(gitOnly, '.git', 'config'),
    '[remote "origin"]\n\turl = git@github.com:sg-mem/sg-mem-server.git\n', 'utf8')
  const nestedGit = join(gitOnly, 'src')
  await mkdir(nestedGit, { recursive: true })
  const gitOnlyBody = recallBodyOf({ cwd: nestedGit, root: null, config: {} })
  check(gitOnlyBody.project_id === undefined
    && gitOnlyBody.project_hint?.git_remote === 'git@github.com:sg-mem/sg-mem-server.git',
    '1k2 无 .ag-mem 但在 git 仓库时发 hint（服务端推导）', JSON.stringify(gitOnlyBody))
  check(gitOnlyBody.pwd === gitOnly, '1k3 无 .ag-mem 时 pwd 取 git 根', JSON.stringify(gitOnlyBody.pwd))

  // 无 git、无 .ag-mem：确认不在任何工作区 => global。
  const plain = join(work, 'plain-dir')
  await mkdir(plain, { recursive: true })
  const plainBody = recallBodyOf({ cwd: plain, root: null, config: {} })
  check(plainBody.project_id === 'global' && plainBody.project_hint === undefined,
    '1k4 无 git/无 .ag-mem 时发 project_id=global', JSON.stringify(plainBody))

  const bare = recallBodyOf({ pluginConfig: {} })
  check(bare.project_id === 'global' && bare.project_hint === undefined,
    '1l 不在任何工作区时发 project_id=global（不发裸 server-only）', JSON.stringify(bare))
  check(bare.pwd === undefined && bare.context === undefined,
    '1m global 场景不带 pwd/context 空字段', JSON.stringify(bare))
  check(bare.scopeMode === 'mixed', '1n scopeMode 默认 mixed', JSON.stringify(bare.scopeMode))

  const pluginMode = recallBodyOf({ config: {}, pluginConfig: { recallScopeMode: 'full' } })
  check(pluginMode.scopeMode === 'full', '1o3 面板 recallScopeMode 次之', JSON.stringify(pluginMode.scopeMode))

  const machine = recallBodyOf({ config: { machineId: 'box-a' } })
  check(machine.server === 'box-a', '1o machine.id 覆盖 hostname', JSON.stringify(machine.server))

  // D7：query_prompt 渲染成 query
  const withPrompt = recallBodyOf({
    root: workspace,
    title: '部署',
    userText: '为什么 502',
    config: { projectId: 'proj-a', recallQueryPrompt: '{user} 项目：{project_id}' }
  })
  check(withPrompt.query === '为什么 502 项目：proj-a', '1q query 由模板渲染', JSON.stringify(withPrompt.query))
  check(withPrompt.context === '部署', '1r context 仍保留标题', JSON.stringify(withPrompt.context))

  const notes = []
  const unknown = recallBodyOf({ userText: 'x', config: { recallQueryPrompt: '{user} {nope}' }, notes })
  check(unknown.query === 'x {nope}' && notes.some((note) => /未知变量/.test(note)), '1s 未知变量原样保留并告警', JSON.stringify(notes))
  check(recallBodyOf({ config: { recallQueryPrompt: '{title}' }, title: 't', notes: [] }).query === 't', '1t title 变量')
  check(recallBodyOf({ config: {} }).query === undefined, '1u 没有模板时不发 query（行为与今天一致）')
  const fullPrompt = recallBodyOf({ userText: '  完整消息\n第二行  ', config: {} })
  check(fullPrompt.session_user_prompt === '完整消息\n第二行', '1u1 session_user_prompt 发全文不截断', JSON.stringify(fullPrompt.session_user_prompt))
  check(recallBodyOf({ config: {} }).session_user_prompt === undefined, '1u2 无用户消息时不发 session_user_prompt')
}

// 模板渲染细节（纯函数）
{
  check(renderQueryPrompt('${HOME}', {}).query === '${HOME}', '1v 不展开 ${VAR}')
  check(renderQueryPrompt('a'.repeat(600), {}).query.length === 500, '1w 总长上限 500')
  const clipped = renderQueryPrompt('{user}', { user: 'x'.repeat(300) })
  check(clipped.query.length === 200, '1x user 截断 200')
  check(renderQueryPrompt('  {title}\n\n  x  ', { title: ' a  b ' }).query === 'a b x', '1y 折叠空白')
  check(userTextOf([
    { source: { kind: 'recall' }, content: [{ type: 'text', text: '注入的' }] },
    { source: { kind: 'user' }, content: [{ type: 'text', text: '真正的问题' }] }
  ]) === '真正的问题', '1z userTextOf 只取真实用户消息')
}

// 画像请求体
{
  check(soulBodyOf({ config: {}, pluginConfig: {} }).layer === 'self', '1A 画像层默认 self')
  check(soulBodyOf({ config: { soulLayer: 'space' }, pluginConfig: { soulLayer: 'self' } }).layer === 'space',
    '1A2 工作区 soul.layer 覆盖插件')
  check(soulBodyOf({ config: {}, pluginConfig: { soulLayer: 'space' } }).layer === 'space',
    '1A3 插件 soulLayer 兜底')
  check(soulBodyOf({ config: { soulLayer: 'weird' }, pluginConfig: {} }).layer === 'self',
    '1A4 非法画像层回落 self')
}

// 技能参数 / 请求 / 去重 / 摘要
{
  const defaults = skillsOptionsOf({ config: {}, pluginConfig: {} })
  check(defaults.limit === DEFAULT_SKILLS_LIMIT && defaults.budgetChars === DEFAULT_SKILLS_BUDGET,
    '1B 技能条数/预算默认 3/800', JSON.stringify(defaults))
  const workspaceSkill = skillsOptionsOf({
    config: { skillsLimit: 5, skillsBudgetChars: 1200 },
    pluginConfig: { skillsLimit: 2, skillsBudgetChars: 500 }
  })
  check(workspaceSkill.limit === 5 && workspaceSkill.budgetChars === 1200, '1B2 工作区 skills.* 优先', JSON.stringify(workspaceSkill))
  const pluginSkill = skillsOptionsOf({ config: {}, pluginConfig: { skillsLimit: 4, skillsBudgetChars: 600 } })
  check(pluginSkill.limit === 4 && pluginSkill.budgetChars === 600, '1B3 插件兜底', JSON.stringify(pluginSkill))
  const clamped = skillsOptionsOf({ config: { skillsLimit: 99, skillsBudgetChars: 99999 } })
  check(clamped.limit === 10 && clamped.budgetChars === 2000, '1B4 越界夹到 10/2000', JSON.stringify(clamped))

  const search = skillRequestOf({ query: '发布 回滚', config: {}, pluginConfig: {} })
  check(search.path === '/api/v1/skills/search', '1C 有检索词走 search', search.path)
  check(search.body.query === '发布 回滚' && search.body.layer === 'all' && search.body.limit === 10,
    '1C2 search 请求体（多取到 10 条待去重）', JSON.stringify(search.body))
  const listed = skillRequestOf({ query: '  ', config: {}, pluginConfig: {} })
  check(listed.path === '/api/v1/skills/list', '1C3 没有检索词走 list', listed.path)
  check(listed.body.layer === 'all' && listed.body.limit === 10, '1C4 list 请求体', JSON.stringify(listed.body))
  const big = skillRequestOf({ query: 'x', config: { skillsLimit: 10 } })
  check(big.body.limit === 20, '1C5 条数 10 时多取 20 条', JSON.stringify(big.body.limit))

  const picked = pickSkillRows([
    { name: 'a', layer: 'space' },
    { name: 'a', layer: 'self' },
    { name: 'b', layer: 'space' },
    { name: 'c', layer: 'space' }
  ], 2)
  check(picked.length === 2 && picked[0].name === 'a' && picked[0].layer === 'self'
    && picked[1].name === 'b' && picked[1].layer === 'space', '1D 同名 self 优先、保留顺序、限制条数', JSON.stringify(picked))

  const summary = skillSummaryOf([
    { name: 'release-check', layer: 'space', title: '发布前检查', description: '发布前用' }
  ])
  check(summary.count === 1 && summary.truncated === false, '1E 摘要计数', JSON.stringify(summary))
  check(summary.text.startsWith('## 可用技能（1 个；需要时用 skill_read 读取正文）'),
    '1E2 摘要标题', summary.text.slice(0, 60))
  check(summary.text.includes('- 发布前检查（space/release-check）：发布前用'), '1E3 摘要行含标题/层/名称/用途', summary.text)
  check(skillSummaryOf([], {}).text === '', '1E4 没有技能返回空串')

  const truncated = skillSummaryOf([
    { name: 'a', layer: 'space', title: '技能甲', description: '甲'.repeat(60) },
    { name: 'b', layer: 'space', title: '技能乙', description: '乙'.repeat(60) }
  ], { budgetChars: 100 })
  check(truncated.count === 1 && truncated.truncated === true, '1F 预算不足时截断并标记', JSON.stringify(truncated))
}
// #endregion

// #region 2. 三块消息各自生成
{
  const recall = recallMessageOf({
    text: '## 记忆召回（1 条）\n- [回复用中文](users/u/x.md)',
    soul: { exists: true, content: '不应被记忆消息带出' },
    skillText: '不应被记忆消息带出'
  })
  check(recall !== null && recall.source?.kind === RECALL_SOURCE && recall.source?.form === 'recall',
    '2a 记忆消息来源标记', JSON.stringify(recall?.source))
  check(recall?.role === 'user' && recall?.content?.[0]?.text.includes('记忆召回'), '2b 记忆消息正文',
    recall?.content?.[0]?.text?.slice(0, 40))
  check(!recall?.content?.[0]?.text.includes('不应被记忆消息带出'), '2b2 记忆消息不混画像/技能')
  check(typeof recall?.id === 'string' && recall.id !== '', '2c 消息带稳定 id')
  check(recallMessageOf({ text: '  ' }) === null && recallMessageOf({}) === null, '2d 空记忆不产生消息')

  // 三层 sections：客户端按项目/本机/用户记忆组装（顺序固定，空层省略）。
  const sectioned = recallMessageOf({
    sections: [
      { key: 'workspace', title: '本工作区/本项目记忆', count: 1, items: [
        { uri: 'users/u/memories/notes/a.md', type: 'note', title: '项目规则', layer: 'self', snippet: '先看现状' }
      ] },
      { key: 'machine', title: '本机记忆', count: 0, items: [] },
      { key: 'user', title: '用户记忆（非本项目的）', count: 1, items: [
        { uri: 'users/u/memories/preferences/b.md', type: 'preference', title: '回复用中文', layer: 'self', snippet: '' }
      ] }
    ]
  })
  const sectionText = sectioned?.content?.[0]?.text ?? ''
  check(sectionText.includes('## 记忆召回（2 条）'), '2d1 sections 总标题', sectionText.slice(0, 60))
  check(sectionText.includes('### 本工作区/本项目记忆（1 条）'), '2d2 含项目章节', sectionText)
  check(sectionText.includes('### 用户记忆（非本项目的）（1 条）'), '2d3 含用户记忆章节', sectionText)
  check(!sectionText.includes('### 本机记忆'), '2d4 空章节省略', sectionText)
  check(sectionText.indexOf('### 本工作区/本项目记忆（1 条）') < sectionText.indexOf('### 用户记忆（非本项目的）（1 条）'),
    '2d5 章节顺序：项目在前、用户在后', sectionText)
  check(sectionText.includes('[项目规则](users/u/memories/notes/a.md) · note · 个人 · 先看现状'),
    '2d6 条目行格式', sectionText)

  // 无 sections 时回退服务端 text（兼容旧响应）。
  const legacy = recallMessageOf({ text: '## 记忆召回（1 条）\n- 旧格式' })
  check(legacy?.content?.[0]?.text.includes('旧格式'), '2d7 无 sections 时回退 text', legacy?.content?.[0]?.text)

  // 服务器 agent 整理的工作区召回内容：mode=curated，无 sections，使用 text。
  const curated = recallMessageOf({
    mode: 'curated',
    text: '## 工作区召回内容（agent 整理）\n\n### 共享工作区知识\n- 要点（来源：[偏好](public/memories/preferences/a.md)）',
    curated: { buckets: [{ bucket: 'space', version: 1 }], sources: ['public/memories/preferences/a.md'] }
  })
  const curatedText = curated?.content?.[0]?.text ?? ''
  check(curated !== null && curated.source?.kind === RECALL_SOURCE && curated.source?.form === 'recall',
    '2d8 curated 仍为记忆消息', JSON.stringify(curated?.source))
  check(curatedText.includes('服务器 agent') && curatedText.includes('工作区召回内容'),
    '2d9 curated 使用整理前缀/正文', curatedText.slice(0, 80))
  check(!curatedText.includes('以下是从 sg-mem 记忆空间自动召回的相关记忆'), '2d10 curated 不复用旧前缀')

  const soul = soulMessageOf({ soul: { exists: true, layer: 'self', content: '# 人物画像\n\n语气直接。' } })
  check(soul !== null && soul.source?.kind === SOUL_SOURCE && soul.source?.form === 'instructions',
    '2e 画像消息来源标记', JSON.stringify(soul?.source))
  check(soul?.content?.[0]?.text.includes('人物画像') && soul?.content?.[0]?.text.includes('语气直接'),
    '2f 画像单独一条、不混记忆条目', soul?.content?.[0]?.text?.slice(0, 40))
  check(soulMessageOf({ soul: { exists: false, content: 'x' } }) === null, '2g 不存在的画像不产生消息')
  check(soulMessageOf({ soul: { exists: true, content: '   ' } }) === null && soulMessageOf({}) === null,
    '2h 空白/缺失画像不产生消息')

  const skill = skillMessageOf('## 可用技能（1 个；需要时用 skill_read 读取正文）\n- 发布前检查（space/release-check）：发布前用')
  check(skill !== null && skill.source?.kind === SKILL_SOURCE && skill.source?.form === 'instructions',
    '2i 技能消息来源标记', JSON.stringify(skill?.source))
  check(skill?.content?.[0]?.text.includes('可用技能') && skill?.content?.[0]?.text.includes('发布前检查'),
    '2j 技能摘要正文', skill?.content?.[0]?.text?.slice(0, 40))
  check(skillMessageOf('  ') === null && skillMessageOf(undefined) === null, '2k 空技能摘要不产生消息')
}
// #endregion

// #region 3. 三块独立请求与注入时机
{
  const requests = []
  const handlers = new Map()
  const ctx = { on(event, handler) { handlers.set(event, handler) } }
  const config = fakeConfig({
    recallEnabled: true, soulEnabled: true, skillsEnabled: true, projectId: 'sg-mem'
  })
  registerRecallInjection({ ctx, config, proxy: recordingProxy(requests), logger: { warn: () => {} } })
  const handler = handlers.get('agent/pre-step')
  check(typeof handler === 'function', '3a 订阅 agent/pre-step')

  const session = { id: 'sess-1', header: { cwd: workspace, title: '测试' } }
  const userMessage = { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '为什么 502' }] }
  const next = async () => ({ kind: 'enter', messages: [userMessage] })
  const decision = await handler({ agent: { session }, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, next)

  const paths = requests.map((item) => item.path).sort()
  check(paths.join(',') === ['/api/v1/memory/recall', '/api/v1/memory/soul', '/api/v1/skills/search'].sort().join(','),
    '3b 第一轮第一步分别请求记忆/画像/技能三块', paths.join(','))
  const recallRequest = requests.find((item) => item.path === '/api/v1/memory/recall')
  const soulRequest = requests.find((item) => item.path === '/api/v1/memory/soul')
  const skillRequest = requests.find((item) => item.path === '/api/v1/skills/search')
  check(recallRequest?.body?.includeSoul === false && recallRequest?.body?.includeSkills === false,
    '3c 记忆请求固定不带画像/技能', JSON.stringify(recallRequest?.body))
  check(recallRequest?.body?.project_id === 'sg-mem' && recallRequest?.body?.pwd === workspace,
    '3d 记忆请求带作用域（pwd=工作区根）', JSON.stringify(recallRequest?.body))
  check(soulRequest?.body?.layer === 'self', '3e 画像请求体只有 layer', JSON.stringify(soulRequest?.body))
  check(skillRequest?.body?.query === '测试' && skillRequest?.body?.layer === 'all',
    '3f 技能请求用会话标题作检索词', JSON.stringify(skillRequest?.body))
  check(decision.kind === 'enter' && decision.messages.length === 4,
    '3g 注入三条上下文消息（追加在用户输入之后）', JSON.stringify(decision.messages.map((item) => item.id)))
  check(decision.messages[0]?.id === 'm1', '3h 原消息顺序不变', JSON.stringify(decision.messages.map((item) => item.id)))
  check(decision.messages[1]?.source?.kind === RECALL_SOURCE && decision.messages[2]?.source?.kind === SOUL_SOURCE
    && decision.messages[3]?.source?.kind === SKILL_SOURCE, '3i 顺序固定为记忆/画像/技能')
  check(decision.messages[3]?.content?.[0]?.text.includes('发布前检查'), '3i2 技能消息来自技能请求结果')

  await handler({ agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, next)
  check(requests.length === 3, '3j 同轮后续步骤不重复请求', String(requests.length))

  await handler({ agent: { session }, messages: [], turn: 2, step: 1, signal: new AbortController().signal }, next)
  check(requests.length === 3, '3k 同会话后续轮次不重复请求', String(requests.length))

  const other = { id: 'sess-2', header: { cwd: workspace, title: '另一个会话' } }
  await handler({ agent: { session: other }, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, next)
  check(requests.length === 6, '3l 另一个会话重新注入（再发三块请求）', String(requests.length))
}
// #endregion

// #region 4. 跳过场景
{
  const requests = []
  const handlers = new Map()
  registerRecallInjection({
    ctx: { on(event, handler) { handlers.set(event, handler) } },
    config: fakeConfig({ recallEnabled: true, soulEnabled: true, skillsEnabled: true }),
    proxy: recordingProxy(requests),
    logger: { warn: () => {} }
  })
  const handler = handlers.get('agent/pre-step')
  const enter = async () => ({ kind: 'enter', messages: [{ id: 'm1', source: { kind: 'user' }, content: 'x' }] })

  const sub = { id: 'sub-1', header: { cwd: workspace, origin: 'subagent' } }
  await handler({ agent: { session: sub }, messages: [], turn: 1, step: 1 }, enter)
  check(requests.length === 0, '4a 子代理会话不注入')

  await handler({ agent: { session: { id: 's-empty', header: { cwd: workspace } } }, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  check(requests.length === 0, '4b 空轮次不注入')

  const rejected = await handler({ agent: { session: { id: 's-reject', header: { cwd: workspace } } }, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'reject' }))
  check(rejected.kind === 'reject' && requests.length === 0, '4c 被拒绝的步骤原样返回')

  const noSession = await handler({ agent: {}, messages: [], turn: 1, step: 1 }, enter)
  check(noSession.kind === 'enter' && requests.length === 0, '4d 没有会话时不注入')
}
// #endregion

// #region 5. 三个开关分别双向生效（不需要重启）
{
  const state = { recallEnabled: true, soulEnabled: true, skillsEnabled: true }
  const requests = []
  const handlers = new Map()
  registerRecallInjection({
    ctx: { on(event, handler) { handlers.set(event, handler) } },
    config: {
      recallEnabled: { get: () => state.recallEnabled },
      soulEnabled: { get: () => state.soulEnabled },
      skillsEnabled: { get: () => state.skillsEnabled }
    },
    proxy: recordingProxy(requests),
    logger: { warn: () => {} }
  })
  const handler = handlers.get('agent/pre-step')
  const call = (id) => handler({
    agent: { session: { id, header: { cwd: workspace, title: '切换测试' } } },
    messages: [], turn: 1, step: 1
  }, async () => ({ kind: 'enter', messages: [{ id: 'm1', source: { kind: 'user' }, content: 'x' }] }))

  await call('all-on')
  check(requests.length === 3, '5a 三个开关全开时三块都请求', String(requests.length))

  requests.length = 0
  state.recallEnabled = false
  await call('no-memory')
  check(requests.length === 2 && !requests.some((item) => item.path === '/api/v1/memory/recall'),
    '5b 只关记忆：画像+技能照常请求', JSON.stringify(requests.map((item) => item.path)))

  requests.length = 0
  state.recallEnabled = true
  state.soulEnabled = false
  await call('no-soul')
  check(requests.length === 2 && !requests.some((item) => item.path === '/api/v1/memory/soul'),
    '5c 只关画像：记忆+技能照常请求', JSON.stringify(requests.map((item) => item.path)))

  requests.length = 0
  state.soulEnabled = true
  state.skillsEnabled = false
  await call('no-skills')
  check(requests.length === 2 && !requests.some((item) => item.path.startsWith('/api/v1/skills/')),
    '5d 只关技能：记忆+画像照常请求', JSON.stringify(requests.map((item) => item.path)))

  requests.length = 0
  state.skillsEnabled = true
  await call('on-again')
  check(requests.length === 3, '5e 同一个进程内打开即时生效（不用重启）', String(requests.length))

  requests.length = 0
  state.recallEnabled = false
  state.soulEnabled = false
  state.skillsEnabled = false
  const decision = await call('all-off')
  check(requests.length === 0 && decision.messages.length === 1, '5f 三个开关全关时不请求、决策原样返回',
    JSON.stringify({ count: requests.length, messages: decision.messages.length }))
}

// 工作区三个开关 + 总开关（插件全开时）
{
  for (const [name, body, expected] of [
    ['recall.enabled=false', { recall: { enabled: false } }, ['/api/v1/memory/soul', '/api/v1/skills/search']],
    ['soul.enabled=false', { soul: { enabled: false } }, ['/api/v1/memory/recall', '/api/v1/skills/search']],
    ['skills.enabled=false', { skills: { enabled: false } }, ['/api/v1/memory/recall', '/api/v1/memory/soul']],
    ['enabled=false', { enabled: false }, []]
  ]) {
    const project = join(work, `project-${name.replace(/[^a-z]/gu, '')}`)
    await mkdir(join(project, '.ag-mem'), { recursive: true })
    await writeFile(join(project, '.ag-mem', 'config.json'), JSON.stringify(body), 'utf8')
    clearWorkspaceConfigCache()
    const requests = []
    const handlers = new Map()
    registerRecallInjection({
      ctx: { on(event, handler) { handlers.set(event, handler) } },
      config: fakeConfig({ recallEnabled: true, soulEnabled: true, skillsEnabled: true }),
      proxy: recordingProxy(requests),
      logger: { warn: () => {} }
    })
    const decision = await handlers.get('agent/pre-step')({
      agent: { session: { id: `ws-${name}`, header: { cwd: project, title: '工作区测试' } } },
      messages: [], turn: 1, step: 1
    }, async () => ({ kind: 'enter', messages: [{ id: 'm1' }] }))
    const paths = requests.map((item) => item.path).sort()
    check(paths.join(',') === expected.slice().sort().join(','),
      `5g ${name} 时只跳过对应块`, paths.join(','))
    check(decision.messages.length === expected.length + 1,
      `5g ${name} 时决策按预期注入`, String(decision.messages.length))
  }
}
// #endregion

// #region 6. 失败隔离 + 配置告警
{
  const requests = []
  const warnings = []
  const handlers = new Map()
  registerRecallInjection({
    ctx: { on(event, handler) { handlers.set(event, handler) } },
    config: fakeConfig({ recallEnabled: true, soulEnabled: true, skillsEnabled: true }),
    proxy: recordingProxy(requests, {
      '/api/v1/memory/recall': new Error('记忆服务不可达')
    }),
    logger: { warn(text) { warnings.push(text) } },
    clock: () => 1
  })
  const handler = handlers.get('agent/pre-step')
  let threw = false
  let decision = null
  try {
    decision = await handler({ agent: { session: { id: 's-memory-fail', header: { cwd: workspace } } }, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [{ id: 'm1' }] }))
  } catch {
    threw = true
  }
  check(threw === false, '6a 记忆失败不抛')
  check(decision?.kind === 'enter' && decision.messages.length === 3
    && decision.messages[1]?.source?.kind === SOUL_SOURCE && decision.messages[2]?.source?.kind === SKILL_SOURCE,
    '6b 记忆失败时画像+技能照常注入', JSON.stringify(decision?.messages?.map((item) => item.source?.kind)))
  check(warnings.filter((text) => /记忆召回失败/.test(text)).length === 1, '6c 记忆失败 warn 一次', JSON.stringify(warnings))
}

// 画像 / 技能各自失败也只影响自己
{
  for (const [name, failingPath, expectedKinds, warnText] of [
    ['soul-fail', '/api/v1/memory/soul', [RECALL_SOURCE, SKILL_SOURCE], '人物画像注入失败'],
    ['skills-fail', '/api/v1/skills/search', [RECALL_SOURCE, SOUL_SOURCE], '技能摘要注入失败']
  ]) {
    const requests = []
    const warnings = []
    const handlers = new Map()
    registerRecallInjection({
      ctx: { on(event, handler) { handlers.set(event, handler) } },
      config: fakeConfig({ recallEnabled: true, soulEnabled: true, skillsEnabled: true }),
      proxy: recordingProxy(requests, { [failingPath]: new Error('不可达') }),
      logger: { warn(text) { warnings.push(text) } },
      clock: () => 1
    })
    const decision = await handlers.get('agent/pre-step')({
      agent: { session: { id: name, header: { cwd: workspace, title: '失败隔离' } } },
      messages: [], turn: 1, step: 1
    }, async () => ({ kind: 'enter', messages: [{ id: 'm1' }] }))
    const kinds = decision.messages.slice(1).map((item) => item.source?.kind)
    check(kinds.join(',') === expectedKinds.join(','), `6d ${name} 其余块照常注入`, kinds.join(','))
    check(warnings.some((text) => text.includes(warnText)), `6e ${name} 有对应 warn`, JSON.stringify(warnings))
  }
}

// 三块全失败：三条告警各一次（时钟推进以绕过节流），本轮不抛。
{
  const warnings = []
  const handlers = new Map()
  registerRecallInjection({
    ctx: { on(event, handler) { handlers.set(event, handler) } },
    config: fakeConfig({ recallEnabled: true, soulEnabled: true, skillsEnabled: true }),
    proxy: {
      async request() {
        throw new Error('服务不可达')
      }
    },
    logger: { warn(text) { warnings.push(text) } },
    clock: (() => {
      let tick = 0
      return () => {
        tick += 60001
        return tick
      }
    })()
  })
  let threw = false
  let decision = null
  try {
    decision = await handlers.get('agent/pre-step')({
      agent: { session: { id: 's-all-fail', header: { cwd: workspace, title: '全失败' } } },
      messages: [], turn: 1, step: 1
    }, async () => ({ kind: 'enter', messages: [{ id: 'm1' }] }))
  } catch {
    threw = true
  }
  check(threw === false, '6f 三块全失败不抛')
  check(decision?.kind === 'enter' && decision.messages.length === 1, '6g 三块全失败时本轮照常进入', JSON.stringify(decision?.messages?.length))
  check(['记忆召回失败', '人物画像注入失败', '技能摘要注入失败'].every((label) => warnings.some((text) => text.includes(label))),
    '6h 三块失败各有独立告警文案', JSON.stringify(warnings))
}

// 配置层告警（未知键/剥离/缺白名单）每个会话报一次，别静默。
{
  const noisy = join(work, 'noisy')
  await mkdir(join(noisy, '.ag-mem'), { recursive: true })
  await writeFile(join(noisy, '.ag-mem', 'config.json'), JSON.stringify({ oops: 1 }), 'utf8')
  clearWorkspaceConfigCache()
  const warned = []
  const handlers2 = new Map()
  registerRecallInjection({
    ctx: { on(event, handler) { handlers2.set(event, handler) } },
    config: fakeConfig({ recallEnabled: true, soulEnabled: true, skillsEnabled: true }),
    proxy: recordingProxy([]),
    logger: { warn(text) { warned.push(text) } },
    clock: () => 1
  })
  await handlers2.get('agent/pre-step')({
    agent: { session: { id: 's-noisy', header: { cwd: noisy } } },
    messages: [], turn: 1, step: 1
  }, async () => ({ kind: 'enter', messages: [{ id: 'm1' }] }))
  check(warned.some((text) => /未知键/.test(text)), '6i 配置层告警会报出来', JSON.stringify(warned))
}
// #endregion

// #region 7. 会话「召回信息」投影（宿主 → 浏览器只读视图的数据来源）
{
  const projection = createRecallInfoProjection()
  check(projection.key === RECALL_INFO_PROJECTION_KEY && projection.key === 'sgMemRecall', '7a 投影 key 与客户端一致（sgMemRecall）')
  check(projection.wire?.summary === false, '7b 进不了会话列表 summary（内容可能很长）')
  const initial = projection.init({ id: 's-proj' }, 0)
  check(projection.stateSchema.parse({ ok: 1 }).ok === 1 && projection.wire.viewSchema.parse(initial) === initial,
    '7c schema 恒等解析（免 zod）')
  check(initial.sessionId === 's-proj' && Array.isArray(initial.items) && initial.items.length === 0, '7d init 带 sessionId 与空 items', JSON.stringify(initial))
  check(projection.wire.view(initial) === initial, '7e view 直接返回状态引用')

  const other = { type: 'assistant/message', seq: 1, time: 1, data: { message: { role: 'assistant', content: [] } } }
  check(projection.apply(initial, other) === initial, '7f 无关事件返回同一引用')
  const human = {
    type: 'user/message', seq: 2, time: 2,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }
  }
  check(projection.apply(initial, human) === initial, '7g 普通用户消息不进投影')
  const recallEvent = {
    type: 'user/message', seq: 3, time: 10,
    data: { role: 'user', source: { kind: 'sg-mem-recall', form: 'recall' }, content: [{ type: 'text', text: '## 记忆召回（1 条）\n- 记忆正文' }] }
  }
  const soulEvent = {
    type: 'user/message', seq: 4, time: 11,
    data: { role: 'user', source: { kind: 'sg-mem-soul', form: 'instructions' }, content: [{ type: 'text', text: '## 人物画像（sg-mem）\n语气直接。' }] }
  }
  const skillEvent = {
    type: 'user/message', seq: 5, time: 12,
    data: { role: 'user', source: { kind: 'sg-mem-skill', form: 'instructions' }, content: [{ type: 'text', text: '## 可用技能（1 个）' }] }
  }
  let state = projection.apply(initial, recallEvent)
  state = projection.apply(state, soulEvent)
  state = projection.apply(state, skillEvent)
  check(state.items.length === 3, '7h 三类消息都进 items', JSON.stringify(state.items.map((item) => item.kind)))
  check(state.items.map((item) => item.kind).join(',') === RECALL_INFO_KINDS.join(','), '7h1 顺序固定为记忆/画像/技能', state.items.map((item) => item.kind).join(','))
  check(state.items[0].seq === 3 && state.items[0].time === 10 && state.items[0].text === '## 记忆召回（1 条）\n- 记忆正文',
    '7i 条目保留 seq/time/原文', JSON.stringify(state.items[0]))
  check(initial.items.length === 0, '7j 原状态不被原地修改')
  check(recallInfoItemOfEvent({ type: 'user/message', seq: 9, time: 90, data: { source: { kind: 'sg-mem-skill' }, content: '纯文本' } })?.text === '纯文本',
    '7k content 是字符串也支持')
  check(recallInfoItemOfEvent({ type: 'user/message', seq: 10, time: 100, data: { source: { kind: 'sg-mem-soul' }, content: [{ type: 'text', text: '   ' }] } }) === null,
    '7l 空内容不产出条目')
  check(recallInfoItemOfEvent({ type: 'user/message', seq: 11, time: 110, data: { source: { kind: 'other' }, content: '外部消息' } }) === null,
    '7m 其他来源不进投影')

  // 软依赖：没有 sessionProjections 服务时不注册、不抛；有则注册一次并可卸载。
  let threw = false
  try {
    registerRecallInfoProjection({ ctx: { inject() {} }, logger: { warn() {} } })
  } catch {
    threw = true
  }
  check(threw === false, '7n 没有 inject 时安全降级')
  const seen = { deps: null, definition: null, disposed: 0 }
  registerRecallInfoProjection({
    ctx: {
      inject(deps, callback) {
        seen.deps = deps
        return callback({
          sessionProjections: {
            async register(definition) {
              seen.definition = definition
              return { dispose: async () => { seen.disposed += 1 } }
            }
          }
        })
      }
    },
    logger: { warn() {} }
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  check(Array.isArray(seen.deps) && seen.deps.includes('sessionProjections'), '7o 通过软依赖注册投影', JSON.stringify(seen.deps))
  check(seen.definition?.key === RECALL_INFO_PROJECTION_KEY, '7p 注册的就是召回信息投影', String(seen.definition?.key))
}
// #endregion

// #region 8. 召回诊断（onDiagnostics：开关快照 + API 请求/返回）
{
  /** 假代理：复用 recordingProxy 的响应，并按真实 proxy 的契约回调 trace。 */
  const tracedProxy = (requests) => {
    const inner = recordingProxy(requests)
    return {
      async request(path, body, options = {}) {
        try {
          const result = await inner.request(path, body, options)
          options.trace?.({
            path, method: options.method ?? 'POST',
            requestBody: body === undefined ? null : body,
            ok: true, status: 200, response: result, error: null,
            at: 1, durationMs: 2
          })
          return result
        } catch (error) {
          options.trace?.({
            path, method: options.method ?? 'POST',
            requestBody: body === undefined ? null : body,
            ok: false, status: 400, response: null,
            error: error instanceof Error ? error.message : String(error),
            at: 1, durationMs: 2
          })
          throw error
        }
      }
    }
  }
  const drive = async ({ sessionId, cwd, config, proxy }) => {
    const diagnostics = []
    const handlers = new Map()
    registerRecallInjection({
      ctx: { on(event, handler) { handlers.set(event, handler) } },
      config: fakeConfig(config ?? { recallEnabled: true, soulEnabled: true, skillsEnabled: true }),
      proxy,
      logger: { warn() {} },
      clock: () => 123,
      onDiagnostics: (diagnostic) => diagnostics.push(diagnostic)
    })
    const decision = await handlers.get('agent/pre-step')({
      agent: { session: { id: sessionId, header: { cwd, title: '诊断' } } },
      messages: [], turn: 1, step: 1
    }, async () => ({ kind: 'enter', messages: [{ id: 'm1' }] }))
    return { diagnostics, decision }
  }

  // 正常：三块请求的 body/返回都进诊断，开关快照是本会话判定后的值。
  const requests = []
  const { diagnostics, decision } = await drive({
    sessionId: 'diag-ok', cwd: workspace, proxy: tracedProxy(requests)
  })
  const diag = diagnostics[0]
  check(diagnostics.length === 1, '8a 每次召回尝试上报一次诊断', String(diagnostics.length))
  check(diag?.sessionId === 'diag-ok' && diag?.skipped === null, '8b 诊断带会话 id 且未跳过',
    JSON.stringify({ sessionId: diag?.sessionId, skipped: diag?.skipped }))
  check(diag?.switches?.enabled === true && diag?.switches?.recallEnabled === true
    && diag?.switches?.applied?.memory === true && diag?.switches?.applied?.soul === true
    && diag?.switches?.applied?.skills === true, '8c 开关快照含总开关/三块/生效值', JSON.stringify(diag?.switches))
  check(diag?.switches?.recallScopeMode === 'mixed' && diag?.switches?.soulLayer === 'self'
    && diag?.switches?.skillsLimit === DEFAULT_SKILLS_LIMIT
    && diag?.switches?.skillsBudgetChars === DEFAULT_SKILLS_BUDGET,
  '8d 开关快照含策略/画像层/技能预算', JSON.stringify(diag?.switches))
  check(diag?.switches?.projectRoot === workspace && Array.isArray(diag?.switches?.configSources)
    && diag.switches.configSources.length > 0, '8e 开关快照含项目根与配置来源',
  JSON.stringify({ root: diag?.switches?.projectRoot, sources: diag?.switches?.configSources }))
  check(Array.isArray(diag?.requests) && diag.requests.length === 3, '8f 三块请求都进诊断', String(diag?.requests?.length))
  const mem = diag.requests.find((item) => item.kind === 'memory')
  check(mem?.path === '/api/v1/memory/recall' && mem?.requestBody?.includeSoul === false
    && mem?.requestBody?.includeSkills === false && mem?.requestBody?.project_hint?.git_remote !== undefined
    && mem?.ok === true && mem?.status === 200 && mem?.response?.ok === true && mem?.error === null,
  '8g 记忆请求/返回完整（含作用域 body 与响应）', JSON.stringify(mem))
  const soul = diag.requests.find((item) => item.kind === 'soul')
  check(soul?.path === '/api/v1/memory/soul' && soul?.requestBody?.layer === 'self' && soul?.ok === true,
    '8h 画像请求/返回完整', JSON.stringify(soul))
  const skillsReq = diag.requests.find((item) => item.kind === 'skills')
  check((skillsReq?.path === '/api/v1/skills/search' || skillsReq?.path === '/api/v1/skills/list')
    && skillsReq?.requestBody?.layer === 'all' && skillsReq?.ok === true,
  '8i 技能请求/返回完整', JSON.stringify(skillsReq))
  check(decision?.messages?.length === 4, '8j 诊断不影响注入消息', String(decision?.messages?.length))

  // 总开关关闭：也上报开关快照 + 跳过原因，且不发请求（三块配置仍显示为开）。
  const offDir = join(work, 'diag-off')
  await mkdir(join(offDir, '.ag-mem'), { recursive: true })
  await writeFile(join(offDir, '.ag-mem', 'config.json'), JSON.stringify({ enabled: false }), 'utf8')
  const offRequests = []
  const off = await drive({ sessionId: 'diag-off', cwd: offDir, proxy: tracedProxy(offRequests) })
  const offDiag = off.diagnostics[0]
  check(off.diagnostics.length === 1 && offDiag?.skipped === 'master-off', '8k 总开关关闭也上报诊断', JSON.stringify(offDiag?.skipped))
  check(offDiag?.switches?.enabled === false && offDiag?.switches?.recallEnabled === true
    && offDiag?.switches?.applied?.memory === false && offDiag?.switches?.applied?.soul === false
    && offDiag?.switches?.applied?.skills === false, '8l 总开关关闭时三块 applied=false', JSON.stringify(offDiag?.switches))
  check(offRequests.length === 0 && offDiag?.requests?.length === 0, '8m 总开关关闭不发请求', JSON.stringify(offDiag?.requests))
  check(off.decision?.messages?.length === 1, '8n 总开关关闭不注入', String(off.decision?.messages?.length))

  // 三块都关：上报 all-blocks-off，不发请求。
  const allOffDir = join(work, 'diag-all-off')
  await mkdir(join(allOffDir, '.ag-mem'), { recursive: true })
  await writeFile(join(allOffDir, '.ag-mem', 'config.json'),
    JSON.stringify({ recall: { enabled: false }, soul: { enabled: false }, skills: { enabled: false } }), 'utf8')
  const allOffRequests = []
  const allOff = await drive({
    sessionId: 'diag-all-off',
    cwd: allOffDir,
    config: { recallEnabled: true, soulEnabled: true, skillsEnabled: true },
    proxy: tracedProxy(allOffRequests)
  })
  check(allOff.diagnostics[0]?.skipped === 'all-blocks-off' && allOffRequests.length === 0,
    '8o 三块全关上报 all-blocks-off 且不发请求',
    JSON.stringify({ skipped: allOff.diagnostics[0]?.skipped, requests: allOffRequests.length }))
  check(allOff.diagnostics[0]?.switches?.applied?.memory === false, '8p 三块全关 applied 全 false',
    JSON.stringify(allOff.diagnostics[0]?.switches?.applied))
}
// #endregion

// #region 9. 诊断存储与宿主路由
{
  const store = createRecallDiagnosticsStore({ maxSessions: 2 })
  store.set({ sessionId: 'a', switches: { enabled: true } })
  store.set({ sessionId: 'b' })
  store.set({ sessionId: 'c' })
  check(store.size() === 2, '9a 诊断存储按 maxSessions 淘汰', String(store.size()))
  check(store.get('a') === null && store.get('c') !== null, '9b LRU 淘汰最旧会话', JSON.stringify(store.get('a')))
  check(store.set({ sessionId: '   ' }) === false && store.get('') === null, '9c 缺 sessionId 不保存')
  const handler = createRecallInfoHandler({ store })
  const call = async (body) => {
    const request = { json: async () => body }
    const response = await handler(request)
    return { status: response.status, json: await response.json() }
  }
  const found = await call({ sessionId: 'c' })
  check(found.status === 200 && found.json.ok === true && found.json.diagnostics?.sessionId === 'c',
    '9d 路由按 sessionId 回诊断', JSON.stringify(found.json).slice(0, 120))
  const missing = await call({ sessionId: 'nope' })
  check(missing.status === 200 && missing.json.ok === true && missing.json.diagnostics === null,
    '9e 没有诊断回 null', JSON.stringify(missing.json))
  const noId = await call({})
  check(noId.status === 400 && noId.json.ok === false, '9f 缺 sessionId 回 400', JSON.stringify(noId))
  const badJson = await handler({ json: async () => { throw new Error('bad') } })
  check(badJson.status === 400, '9g 坏 JSON 安全处理', String(badJson.status))
  check(RECALL_INFO_ROUTE === '/api/sg-mem/recall-info', '9h 路由路径固定')
}
// #endregion

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
