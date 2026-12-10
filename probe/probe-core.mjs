/**
 * 探针：决策插件的纯逻辑（不启动 Host、不开会话）。
 *
 * 覆盖：
 *   1. 路径展开（$DSH_HOME / ~ / 相对路径 / 空值）与 sameDirectory
 *   2. 决策库骨架（只补缺、重复 ensure 幂等）
 *   3. state.json 原子写 + 串行读改写 + 坏 JSON 降级
 *   4. 决策记录渲染、INDEX 插入（时间倒序）
 *   4b. 提问 / 回答参数校验矩阵
 *   5. 两个工具的 schema 能被 defineTool 编译（enum/required/嵌套对象）
 *   6. `when` 可见性谓词（决策库内外两个方向 + 配置坏掉时降级）
 *
 * 跑法：node probe/probe-core.mjs
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { expandLibraryPath, normalizeDir, resolveLibraryPath, sameDirectory } from '../lib/config.js'
import { ensureLibrary, INDEX_MD, recordPathOf, statePathOf } from '../lib/library.js'
import { createPendingTable } from '../lib/pending.js'
import { appendIndex, decisionIdOf, renderIndexLine, renderRecord, writeRecord } from '../lib/records.js'
import { createStateStore, emptyState, readState } from '../lib/state.js'
import { createTools, normalizeQuestion, pickEntry, validateAnswer } from '../lib/tools.js'
import { buildAskPrompt } from '../lib/prompt.js'
import { makeVisibilityPredicates } from '../index.js'

let passed = 0
const failures = []

/**
 * 断言。
 * @param {boolean} condition - 是否成立。
 * @param {string} name - 断言名。
 * @param {string} [detail] - 失败细节。
 */
function check(condition, name, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push({ name, detail: detail ?? '' })
  console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/**
 * 断言抛错。
 * @param {Function} fn - 被测函数。
 * @param {string} name - 断言名。
 * @param {string} [contains] - 错误文本应包含的片段。
 */
function checkThrows(fn, name, contains) {
  try {
    fn()
    check(false, name, '没有抛错')
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    check(contains === undefined || text.includes(contains), name, contains === undefined || text.includes(contains) ? undefined : `错误文本不含「${contains}」：${text}`)
  }
}

/** 造一个假 volatile 配置。 */
function fakeConfig(overrides = {}) {
  const values = {
    libraryPath: '$DSH_HOME/decision-library',
    sessionTtlHours: 12,
    defaultTimeoutSeconds: 600,
    maxPending: 8,
    maxQuestionBytes: 32768,
    ...overrides
  }
  return {
    libraryPath: { get: () => values.libraryPath },
    sessionTtlHours: { get: () => values.sessionTtlHours },
    defaultTimeoutSeconds: { get: () => values.defaultTimeoutSeconds },
    maxPending: { get: () => values.maxPending },
    maxQuestionBytes: { get: () => values.maxQuestionBytes }
  }
}

const work = await mkdtemp(join(tmpdir(), 'dsh-decision-probe-'))

// #region 1. 路径
check(expandLibraryPath('$DSH_HOME/decision-library', { DSH_HOME: '/tmp/dsh' }) === '/tmp/dsh/decision-library', '1a $DSH_HOME 展开')
check(expandLibraryPath('${DSH_HOME}/x', { DSH_HOME: '/tmp/dsh' }) === '/tmp/dsh/x', '1b ${DSH_HOME} 展开')
check(expandLibraryPath('~/lib', {}) === normalizeDir(join(homedir(), 'lib')), '1c ~ 展开')
check(expandLibraryPath('rel/lib', {}, '/tmp/base') === '/tmp/base/rel/lib', '1d 相对路径按 cwd 解析')
checkThrows(() => expandLibraryPath('', {}), '1e 空路径报错', 'libraryPath')
checkThrows(() => expandLibraryPath('   ', {}), '1f 空白路径报错', 'libraryPath')
check(sameDirectory('/tmp/x/', '/tmp/x') === true, '1g 尾斜杠不影响同一目录判定')
check(sameDirectory('/tmp/x', '/tmp/y') === false, '1h 不同目录判定为否')
check(sameDirectory(undefined, '/tmp/x') === false, '1i undefined 不算同一目录')
{
  const target = join(work, 'lib-a')
  const resolved = await resolveLibraryPath(target)
  check(resolved.ok === true && resolved.path === target, '1j resolveLibraryPath 建目录并 realpath', JSON.stringify(resolved))
  const bad = await resolveLibraryPath(join(work, 'file-not-dir', 'x'))
  check(bad.ok === true, '1k 深层目录自动创建')
}
// #endregion

// #region 2. 骨架
{
  const dir = join(work, 'lib-b')
  const first = await ensureLibrary(dir)
  check(first.created.includes('AGENTS.md'), '2a 首次创建 AGENTS.md', JSON.stringify(first.created))
  check(first.created.includes('INDEX.md'), '2b 首次创建 INDEX.md')
  const agents = await readFile(join(dir, 'AGENTS.md'), 'utf8')
  check(agents.includes('decision_answer'), '2c AGENTS.md 提到 decision_answer')
  const index = await readFile(join(dir, 'INDEX.md'), 'utf8')
  check(index.includes('<!-- entries -->'), '2d INDEX.md 带插入标记')
  const second = await ensureLibrary(dir)
  check(second.created.length === 0, '2e 重复 ensure 不重写已有文件', JSON.stringify(second.created))
  check(recordPathOf(dir, 'x') === join(dir, 'decisions', 'x.md'), '2f 记录路径')
  check(statePathOf(dir) === join(dir, '.state', 'state.json'), '2g 状态路径')
}
// #endregion

// #region 3. 状态文件
{
  const file = join(work, 'state', 'state.json')
  const store = createStateStore(file)
  const initial = await store.read()
  check(initial.state.version === 1 && Object.keys(initial.state.sessions).length === 0, '3a 空状态')
  const [w1, w2] = await Promise.all([
    store.update((state) => { state.sessions['/a'] = { sessionId: 's1', lastUsedAt: 1, turns: 1 }; return state }),
    store.update((state) => { state.sessions['/b'] = { sessionId: 's2', lastUsedAt: 2, turns: 1 }; return state })
  ])
  check(w1.ok === true && w2.ok === true, '3b 并发写入都成功', JSON.stringify([w1.ok, w2.ok]))
  const loaded = await readState(file)
  check(Object.keys(loaded.state.sessions).length === 2, '3c 串行写没有互相覆盖', JSON.stringify(loaded.state.sessions))
  check(Number.isInteger(loaded.state.sessions['/b'].lastUsedAt), '3d 写入内容完整')
  await writeFile(file, '{oops', 'utf8')
  const broken = await readState(file)
  check(broken.error !== null && broken.state.sessions !== undefined, '3e 坏 JSON 降级为空状态并报原因', broken.error)
}
// #endregion

// #region 4. 记录与 INDEX
{
  const dir = join(work, 'lib-c')
  await ensureLibrary(dir)
  const now = new Date(2026, 10, 25, 12, 0, 0)
  check(decisionIdOf('Session lifecycle?', now) === '2026-11-25-session-lifecycle', '4a ASCII slug 决策 id', decisionIdOf('Session lifecycle?', now))
  check(/^2026-11-25-q[0-9a-f]{6}$/u.test(decisionIdOf('会话该怎么复用？', now)), '4b 中文问题退化成随机后缀')
  const record = {
    id: '2026-11-25-session-lifecycle',
    createdAt: now,
    type: 'single',
    question: '决策会话该复用还是每次新建？',
    options: [{ label: '复用单会话', description: '上下文连续' }, { label: '每次新建' }],
    context: '宿主有多个项目',
    constraints: ['不引入新依赖'],
    answer: { selected: ['复用单会话'], text: '按项目各一条' },
    rationale: '上下文连续、成本可控',
    confidence: 0.72,
    rejected: [{ option: '每次新建', reason: '丢上文' }],
    missing: [],
    sessionId: 'sess-1',
    related: []
  }
  const written = await writeRecord(dir, record)
  check(written.ok === true, '4c 决策记录写入', written.message)
  const text = await readFile(written.path, 'utf8')
  check(text.startsWith('---\nid: 2026-11-25-session-lifecycle'), '4d front-matter 开头')
  check(text.includes('## 推理') && text.includes('## 被否决的选项'), '4e 正文章节存在')
  check(text.includes('复用单会话'), '4f 结论出现在正文')
  check(
    /options: \["复用单会话", "每次新建"\]/.test(text),
    '4f1 front-matter 的 options 渲染成标签（不是 [object Object]）',
    text.split('\n').find((line) => line.startsWith('options:'))
  )
  const rewritten = await writeRecord(dir, { ...record, rationale: '覆盖后的理由' })
  check(rewritten.ok === true && rewritten.existed === true, '4f2 同一 id 覆盖时 existed=true', JSON.stringify(rewritten))
  const line = renderIndexLine(record)
  check(line.includes('[决策会话该复用还是每次新建？](decisions/2026-11-25-session-lifecycle.md)'), '4g INDEX 行带相对链接', line)
  check(line.includes('置信度 0.72'), '4h INDEX 行带置信度')
  const appended = await appendIndex(dir, line)
  check(appended.ok === true, '4i INDEX 插入成功', appended.message)
  const second = await appendIndex(dir, renderIndexLine({ ...record, id: 'newer', question: '新问题', answer: { selected: ['x'] } }))
  check(second.ok === true, '4j INDEX 第二次插入')
  const indexText = await readFile(join(dir, 'INDEX.md'), 'utf8')
  const newerAt = indexText.indexOf('新问题')
  const olderAt = indexText.indexOf('决策会话该复用还是每次新建？')
  check(newerAt !== -1 && olderAt !== -1 && newerAt < olderAt, '4k 新条目插在旧条目之前（倒序）', `newer=${newerAt} older=${olderAt}`)
  check(indexText.startsWith(INDEX_MD.split('\n')[0]), '4l INDEX 头部保留')
}
// #endregion

// #region 4b. 参数校验矩阵
{
  check(normalizeQuestion({ question: 'q' }).type === 'text', '4b-1 type 缺省 text')
  checkThrows(() => normalizeQuestion({ question: 'q', type: 'text', options: [{ label: 'a' }] }), '4b-2 text 不接受 options', '不接受 options')
  checkThrows(() => normalizeQuestion({ question: 'q', type: 'single' }), '4b-3 single 必须有 options', 'options')
  checkThrows(() => normalizeQuestion({ question: 'q', type: 'multi', options: [{ label: 'a' }, { label: 'a' }] }), '4b-4 标签重复', '重复')
  checkThrows(() => normalizeQuestion({ question: '' }), '4b-5 空问题', '不能为空')
  checkThrows(() => normalizeQuestion({ question: 'q', type: 'weird' }), '4b-6 未知 type', '未知的 type')

  const request = { type: 'single', options: [{ label: 'A' }, { label: 'B' }], decisionId: 'd1' }
  check(validateAnswer({ status: 'decided', answer: { selected: ['A'] }, rationale: 'ok', confidence: 0.5 }, request).ok === true, '4b-7 合法单选取通过')
  check(validateAnswer({ status: 'decided', answer: { selected: ['A', 'B'] }, rationale: 'ok' }, request).ok === false, '4b-8 single 选两个被拒')
  check(validateAnswer({ status: 'decided', answer: { selected: ['C'] }, rationale: 'ok' }, request).ok === false, '4b-9 不在选项表被拒')
  check(validateAnswer({ status: 'decided', answer: { selected: ['A'] } }, request).ok === false, '4b-10 缺 rationale 被拒')
  check(validateAnswer({ status: 'decided', answer: { selected: ['A'] }, rationale: 'ok', confidence: 1.5 }, request).ok === false, '4b-11 confidence 越界被拒')
  check(validateAnswer({ status: 'decided', answer: { selected: ['A'] }, rationale: 'ok', rejected: [{ option: 'A', reason: 'x' }] }, request).ok === false, '4b-12 既选又否被拒')
  check(validateAnswer({ status: 'need_info', missing: ['数据'] }, request).ok === true, '4b-13 need_info 带 missing 通过')
  check(validateAnswer({ status: 'need_info' }, request).ok === false, '4b-14 need_info 缺 missing 被拒')
  check(validateAnswer({ status: 'other' }, request).ok === false, '4b-15 非法 status 被拒')
  const textRequest = { type: 'text', options: [], decisionId: 'd2' }
  check(validateAnswer({ status: 'decided', answer: { text: '结论' }, rationale: 'r' }, textRequest).ok === true, '4b-16 text 型用 text 通过')
  check(validateAnswer({ status: 'decided', answer: { selected: ['A'] }, rationale: 'r' }, textRequest).ok === false, '4b-17 text 型不接受 selected')
  check(validateAnswer({ status: 'decided', rationale: 'r' }, textRequest).ok === false, '4b-18 text 型缺结论被拒')
}
// #endregion

// #region 5. 工具 schema 编译
{
  const tools = createTools({
    config: fakeConfig(),
    pending: createPendingTable(),
    sessions: { acquire: async () => ({ ok: false, message: 'probe' }) }
  })
  check(typeof tools.ask.execute === 'function' && tools.ask.name === 'decision_ask', '5a 提问工具定义')
  check(typeof tools.answer.execute === 'function' && tools.answer.name === 'decision_answer', '5b 回答工具定义')
  check(tools.ask.parameters?.type === 'object', '5c 参数编译成对象根', JSON.stringify(tools.ask.parameters?.type))
  check(tools.ask.parameters?.properties?.options?.items !== undefined, '5d 嵌套数组参数编译通过')
  check(tools.ask.isConcurrencySafe === undefined, '5e 提问不声明并发安全')
  check(tools.answer.output?.schema?.properties?.status?.enum?.includes('need_info'), '5f 回答输出 schema 含 need_info')
}
// #endregion

// #region 6. 可见性谓词
{
  const config = fakeConfig({ libraryPath: '/srv/decision-library' })
  const visible = makeVisibilityPredicates(config)
  const inside = { agent: { session: { header: { cwd: '/srv/decision-library' } } } }
  const outside = { agent: { session: { header: { cwd: '/data/ai/dsh' } } } }
  const missing = { agent: { session: { header: {} } } }
  check(visible.ask(inside) === false, '6a 决策库内看不到提问（递归护栏）')
  check(visible.answer(inside) === true, '6b 决策库内看得到回答')
  check(visible.ask(outside) === true, '6c 库外看得到提问')
  check(visible.answer(outside) === false, '6d 库外看不到回答')
  check(visible.ask(missing) === true && visible.answer(missing) === false, '6e 没有 cwd 时按库外处理')
  const broken = makeVisibilityPredicates(fakeConfig({ libraryPath: '' }))
  check(broken.ask(outside) === true && broken.answer(outside) === false, '6f 配置坏掉时降级为库外')
  check(broken.ask(inside) === true, '6g 配置坏掉时不会把所有会话都当成决策库（不抛错）')
  const trailing = makeVisibilityPredicates(fakeConfig({ libraryPath: '/srv/decision-library/' }))
  check(trailing.answer(inside) === true, '6h 尾斜杠不影响可见性')
}
// #endregion

// #region 6b. 待答表：超时保留、宽限清理、questionId 配对
{
  let clock = 1000
  const table = createPendingTable({ graceMs: 1000, now: () => clock })
  const first = table.add({ callId: 'c1', questionId: 'qa', decisionSessionId: 's1', question: '旧问题', request: {} })
  check(first.ok === true, '6b-1 首条登记成功')
  const second = table.add({ callId: 'c2', questionId: 'qb', decisionSessionId: 's1', question: '新问题', request: {} })
  check(second.ok === false && second.kind === 'session-busy', '6b-2 未超时时同会话拒绝第二条', JSON.stringify(second))
  table.expire('c1')
  const third = table.add({ callId: 'c3', questionId: 'qc', decisionSessionId: 's1', question: '再问', request: {} })
  check(third.ok === true, '6b-3 超时后允许同会话再问', JSON.stringify(third))
  const entries = table.ofSession('s1')
  check(entries.length === 2, '6b-4 超时条目在宽限期内保留', String(entries.length))
  checkThrows(() => pickEntry(entries), '6b-5 无 questionId 且两条并存时拒绝配对', '无法判断')
  check(pickEntry(entries, 'qa').questionId === 'qa', '6b-6 按 questionId 精确回到旧问题')
  check(pickEntry(entries, 'qc').expired !== true, '6b-7 按 questionId 命中新问题')
  checkThrows(() => pickEntry(entries, 'nope'), '6b-8 未知 questionId 被拒', '不是本会话的待答问题')
  let resolved = false
  third.entry.promise.then(() => {
    resolved = true
  })
  check(table.settle('c3', { status: 'decided' }) === true, '6b-9 settle 命中登记')
  await Promise.resolve()
  check(resolved === true, '6b-10 settle 解析了等待中的 Promise')
  clock += 2000
  check(table.ofSession('s1').length === 0, '6b-11 超过宽限期后清掉超时条目（新问题已 settle）', String(table.ofSession('s1').length))
  check(table.list().every((entry) => entry.questionId !== 'qa'), '6b-12 清掉的正是超时那条')
}
// #endregion

// #region 7. 提示词
{
  const prompt = buildAskPrompt({
    question: '复用还是新建？',
    type: 'single',
    options: [{ label: '复用' }, { label: '新建', description: '干净但失忆' }],
    context: '已有 N 条会话',
    constraints: ['不要引入新依赖'],
    questionId: 'q1',
    decisionId: 'd1'
  })
  check(prompt.includes('decision_answer'), '7a 提示词要求用 decision_answer 交付')
  check(prompt.includes('复用') && prompt.includes('新建'), '7b 提示词列出选项')
  check(prompt.includes('不要自己写文件'), '7c 提示词禁止决策员写库')
  check(prompt.includes('q1') && prompt.includes('d1'), '7d 提示词带 questionId / decisionId')
  check(prompt.includes('questionId') && prompt.includes('精确配对'), '7e 提示词要求回带 questionId')
}
// #endregion

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
