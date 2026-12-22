/**
 * 探针：浏览器半边（假 `window` + 迷你 React 驱动 client.js，不需要真浏览器）。
 *
 * 覆盖：
 *   1. 模块 id/包名、inject 三项、apply 注册设置页与图标；
 *   2. 六行控件（服务地址 / API 密钥 / 空间 ID / 项目标识 / 捕获开关 / 召回开关）
 *      读 `configForms.get('decision')` 快照；
 *   3. 保存走 `configForm.set(字段, 值)`，两个开关直接发布尔值；
 *   4. 测试连接：浏览器只 POST 同源 /api/sg-mem/workspace，带 action=test 与当前输入；
 *      浏览器不直接请求 /health 或 /api/v1/space（https 页面直连 http 内网服务会被混合内容拦掉）；
 *   5. 测试连接失败（401 / space_required / 宿主侧网络错误）给出可读原因：
 *      服务可达但空间没解析出来时，用「服务可达（vX），但空间没有解析成功：…」而不是笼统的失败；
 *   6. 只读 profile / 配置不可用 / 加载中三种降级。
 *
 * 跑法：node probe/probe-client.mjs
 */
import { readFile } from 'node:fs/promises'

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

/** 挂载两次：模拟真实 React「首次渲染 → 跑 effect → 再渲染」的可见结果。 */
function render(component, props) {
  react.mount(component, props)
  return react.mount(component, props)
}

// #region 假浏览器环境
let factory = null
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      factory = entry.factory
    }
  }
}

/** 迷你 React：createElement + 钩子；一次「挂载」内保留 hook 槽位以支持重渲染。 */
function makeReact() {
  let instance = null
  return {
    createElement(type, props, ...children) {
      const own = props ?? {}
      return { type, props: { ...own, children: children.length > 0 ? children : own.children }, key: own.key }
    },
    useState(initial) {
      const slot = instance.index++
      if (!(slot in instance.hooks)) instance.hooks[slot] = typeof initial === 'function' ? initial() : initial
      return [instance.hooks[slot], (value) => {
        instance.hooks[slot] = typeof value === 'function' ? value(instance.hooks[slot]) : value
      }]
    },
    useEffect(effect) {
      instance.effects.push(effect)
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
    useCallback(fn) {
      return fn
    },
    mount(component, props) {
      if (instance === null) instance = { hooks: {}, effects: [], index: 0 }
      instance.index = 0
      instance.effects = []
      const tree = component(props)
      const effects = instance.effects
      instance.effects = []
      for (const effect of effects) effect()
      return tree
    },
    reset() {
      instance = null
    }
  }
}

const react = makeReact()
const requireStub = (name) => {
  if (name === 'react') return react
  throw new Error(`probe: 未预期的 import ${name}`)
}

/** 收集树里满足条件的节点。 */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  findAll(node.props?.children, predicate, out)
  return out
}

/** 一个节点的纯文本（含子节点）。 */
function textOf(node) {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (node === null || node === undefined) return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.type === 'style') return ''
  return textOf(node.props?.children)
}
// #endregion

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
new Function('window', 'require', source)(globalThis.window, requireStub)

check(typeof factory === 'function', '1a factory 已注册到 __ModuleLoader__')
const client = factory(requireStub)
check(Array.isArray(client.inject), '1b inject 是数组', JSON.stringify(client.inject))
for (const name of ['slots', 'locale', 'configForms']) check(client.inject.includes(name), `1c inject 含 ${name}`)
check(!client.inject.includes('remote.directoryPicker'), '1d 不再需要目录选择器')
check(typeof client.apply === 'function', '1e apply 是函数')

// #region 假 ctx
const registrations = []
const dictionaries = {}
let formValue = {
  serverURL: 'http://127.0.0.1:31799',
  apiKey: 'sgm_abc',
  spaceId: 'sp_abc',
  captureEnabled: true,
  recallEnabled: true,
  soulEnabled: true,
  skillsEnabled: true,
  projectId: 'sg-mem',
  machineId: 'box-a',
  recallScopeMode: 'workspace'
}
let formStatus = 'ready'
let formWritable = true
const setCalls = []
const fetchCalls = []
let testResponse = {
  ok: true,
  action: 'test',
  step: 'done',
  version: '0.6.0',
  spaceId: 'sp_abc',
  space: {
    userId: 'u-1',
    name: '董永赛',
    spaceId: 'sp_abc',
    spaceName: '默认空间',
    role: 'writer',
    memoryAccess: 'self'
  }
}

const form = {
  getSnapshot: () => ({ status: formStatus, value: formStatus === 'ready' ? { ...formValue } : undefined, writable: formWritable, revision: 1 }),
  subscribe: () => () => {},
  set: async (field, value) => {
    setCalls.push([field, value])
    if (!formWritable) return false
    formValue = { ...formValue, [field]: value }
    return true
  }
}

const ctx = {
  effect: (fn) => {
    const dispose = typeof fn === 'function' ? fn() : undefined
    return typeof dispose === 'function' ? dispose : () => {}
  },
  locale: {
    bind: (ns) => (key, params) => {
      const template = (dictionaries[ns]?.zh ?? {})[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match)
    },
    register: (ns, dict) => {
      dictionaries[ns] = dict
      return () => {}
    }
  },
  slots: {
    inject: (_name, register) => register(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    }
  },
  configForms: {
    get: (id) => {
      check(id === 'decision', '2a configForms 的 ns 逐字等于行 id（decision）', id)
      return form
    }
  }
}

const workspaceCalls = []
const recallInfoCalls = []
let recallInfoBySession = {}
let workspaceInitOk = true
/** 模拟「本地层没有连接配置」：路径与连接组都为空。 */
let workspaceLocalMissing = false
globalThis.fetch = async (url, options) => {
  fetchCalls.push({ url, headers: options?.headers ?? {}, method: options?.method })
  if (String(url) === '/api/sg-mem/recall-info') {
    const body = JSON.parse(options?.body ?? '{}')
    recallInfoCalls.push(body.sessionId)
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, sessionId: body.sessionId, diagnostics: recallInfoBySession[body.sessionId] ?? null })
    }
  }
  if (String(url) === '/api/sg-mem/workspace') {
    const body = JSON.parse(options?.body ?? '{}')
    workspaceCalls.push(body)
    const status = {
      requestedRoot: '/data/ai/sg-mem/dsh-sg-mem-client',
      root: '/data/ai/sg-mem/dsh-sg-mem-client',
      found: true,
      paths: {
        global: null,
        workspace: '/x/.ag-mem/config.json',
        local: workspaceLocalMissing ? null : '/x/.ag-mem/config.local.json'
      },
      sources: ['workspace:/x/.ag-mem/config.json'],
      notes: ['全局配置：未知键 "oops" 已忽略。'],
      gitignore: 'ok',
      values: { projectId: 'sg-mem', machineId: 'box-a', captureEnabled: true, recallEnabled: true, soulEnabled: true, skillsEnabled: true, recallScopeMode: 'mixed' },
      connection: workspaceLocalMissing
        ? null
        : {
            source: 'local',
            path: '/x/.ag-mem/config.local.json',
            baseURL: 'http://127.0.0.1:31799',
            hasApiKey: true,
            apiKey: 'sgm_…abc',
            spaceId: 'sp_abc'
          },
      localServer: workspaceLocalMissing
        ? { configured: false, hasApiKey: false }
        : { configured: true, hasApiKey: true },
      scope: {
        projectId: '',
        via: 'server',
        machineId: boxMachineId(),
        machineVia: 'machine.id',
        hint: { git_remote: 'git@github.com:sg-mem/dsh-sg-mem-client.git', git_dir: 'dsh-sg-mem-client' }
      },
      serverScope: { projectId: 'github.com-sg-mem-dsh-sg-mem-client', projectVia: 'hint:git_remote', server: 'box-a' }
    }
    if (body.action === 'test') {
      return { ok: testResponse.ok !== false, status: 200, json: async () => ({ ...testResponse, action: 'test' }) }
    }
    if (body.action === 'reveal') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, action: 'reveal', apiKey: 'sgm_hidden', source: 'local' })
      }
    }
    if (body.action === 'workspaces') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          action: 'workspaces',
          workspaces: [{ id: 'ws1', path: '/data/ai/sg-mem/dsh-sg-mem-client', title: 'dsh-sg-mem-client' }]
        })
      }
    }
    if (body.action === 'write') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          action: 'write',
          write: { target: body.target, wrote: Object.keys(body.values ?? {}), removed: body.unset ?? [], warnings: [] },
          status
        })
      }
    }
    if (body.action === 'init') {
      return {
        ok: workspaceInitOk,
        status: 200,
        json: async () => ({
          ok: workspaceInitOk,
          action: 'init',
          root: status.root,
          init: { entries: [{ file: '/x/.ag-mem/config.json', action: 'write' }], exitCode: 0 },
          status
        })
      }
    }
    if (body.action === 'clear-connection') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          action: 'clear-connection',
          clear: { file: '/x/.ag-mem/config.local.json', cleared: true, deleted: false },
          status: {
            ...status,
            paths: { ...status.paths, local: null },
            connection: null,
            localServer: { configured: false, hasApiKey: false }
          }
        })
      }
    }
    if (body.action === 'repair') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          action: 'repair',
          repair: { changes: ['.ag-mem/config.json：删除废弃键 version'], files: ['/x/.ag-mem/config.json'] },
          status: { ...status, notes: [], gitignore: 'ok' }
        })
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, action: 'status', ...status }) }
  }
  throw new Error(`probe: 未预期的 fetch ${url}`)
}

/** 这是探针自己的机器标识兜底（页面里读的是 config 快照的 machineId）。 */
function boxMachineId() {
  return formValue.machineId ?? ''
}

client.apply(ctx)
// #endregion

const sectionEntry = registrations.find((item) => item.options.name === 'settings.section')
const iconEntry = registrations.find((item) => item.options.name === 'settings.section.icon')
check(sectionEntry !== undefined, '2b 注册了 settings.section 一页')
check(sectionEntry?.options.id === 'decision-library', '2c 页 id 是 decision-library')
check(sectionEntry?.options.order === 50, '2d 页 order 是 50')
check(sectionEntry?.options.label?.() === '简单记忆', '2e 页标签走 locale（简单记忆）', String(sectionEntry?.options.label?.()))
check(iconEntry !== undefined && iconEntry.options.id === 'decision-library', '2f 注册了同 id 的导航图标')
const mainEntry = registrations.find((item) => item.options.name === 'main')
const listEntry = registrations.find((item) => item.options.name === 'sidebar.panellist')
check(mainEntry?.options.key === 'sg-mem', '2h 注册全局面板到 main（key=sg-mem）', JSON.stringify(mainEntry?.options))
check(listEntry?.options.id === 'sg-mem' && listEntry?.options.order === 70, '2i 侧栏图标 id 与主面板一致', JSON.stringify(listEntry?.options))
check(listEntry?.options.label?.() === '简单记忆', '2j 侧栏标签走 locale')
check(dictionaries.decision?.zh !== undefined && dictionaries.decision?.en !== undefined, '2k 中英文字典都注册了')
check(registrations.length === 5, '2l 注册五个槽位（设置页/图标/主面板/侧栏图标/会话视图）', String(registrations.length))

// 会话视图「召回信息」：conversation.view tab + 宿主投影 sgMemRecall 渲染。
const recallEntry = registrations.find((item) => item.options.name === 'conversation.view')
check(recallEntry?.options.id === 'sg-mem-recall', '2m 注册会话视图 tab（id=sg-mem-recall）', JSON.stringify(recallEntry?.options))
check(recallEntry?.options.order === 50, '2m1 会话视图排在已有 tab 之后', String(recallEntry?.options.order))
check(recallEntry?.options.label?.() === '召回信息', '2m2 会话视图标签走 locale', String(recallEntry?.options.label?.()))
{
  const projected = {
    sessionId: 's1',
    items: [
      { kind: 'sg-mem-recall', seq: 3, time: 1760000000000, text: '## 记忆召回（1 条）\n- 记忆正文' },
      { kind: 'sg-mem-soul', seq: 4, time: 1760000001000, text: '## 人物画像（sg-mem）\n语气直接。' }
    ]
  }
  react.reset()
  const recallTree = render(recallEntry.component, {
    useProjection: (key) => key === 'sgMemRecall' ? projected : undefined
  })
  const recallText = textOf(recallTree)
  check(recallText.includes('会话召回信息'), '2n 召回信息页标题', recallText.slice(0, 80))
  check(recallText.includes('记忆召回') && recallText.includes('记忆正文'), '2n1 显示记忆召回原文', recallText.slice(0, 200))
  check(recallText.includes('人物画像') && recallText.includes('语气直接。'), '2n2 显示人物画像原文', recallText.slice(0, 200))
  check(recallText.includes('技能摘要') && recallText.includes('未注入'), '2n3 未注入的块单独列出')
  check(recallText.includes('2 块已注入'), '2n4 汇总注入块数', recallText.slice(0, 160))
  const metaText = textOf(findAll(recallTree, (node) => node.props?.className === 'sgm-recall-item-meta')[0])
  check(metaText.includes('日志 #3') && metaText.includes('注入时间'), '2n5 显示注入时间与日志序号', metaText)

  react.reset()
  const emptyRecalls = render(recallEntry.component, {
    useProjection: () => ({ sessionId: 's1', items: [] })
  })
  check(textOf(emptyRecalls).includes('本会话还没有召回信息'), '2o 没有注入时有空态说明')

  react.reset()
  const waitingRecalls = render(recallEntry.component, { useProjection: () => undefined })
  check(textOf(waitingRecalls).includes('等待宿主提供召回信息'), '2p 投影未就绪时提示重启宿主', textOf(waitingRecalls).slice(0, 120))
}

// 会话视图「召回信息」：生效开关 + API 请求/返回（宿主诊断接口）+ 组装结果。
{
  const projected = {
    sessionId: 's1',
    items: [{ kind: 'sg-mem-recall', seq: 3, time: 1760000000000, text: '## 记忆召回（1 条）\n- 记忆正文' }]
  }
  recallInfoBySession = {
    s1: {
      sessionId: 's1',
      at: 1760000002000,
      skipped: null,
      switches: {
        enabled: true,
        recallEnabled: true,
        soulEnabled: false,
        skillsEnabled: true,
        applied: { memory: true, soul: false, skills: true },
        recallScopeMode: 'mixed',
        recallQueryPrompt: '项目 {project_id}',
        soulLayer: 'self',
        skillsLimit: 3,
        skillsBudgetChars: 800,
        cwd: '/data/proj',
        projectRoot: '/data/proj',
        projectId: 'demo',
        machineId: 'box-a',
        configSources: ['workspace:/data/proj/.ag-mem/config.json'],
        warnings: ['配置告警示例']
      },
      requests: [
        {
          kind: 'memory', path: '/api/v1/memory/recall', method: 'POST',
          requestBody: { project_id: 'demo', includeSoul: false }, ok: true, status: 200,
          response: { ok: true, text: '服务端记忆原文' }, error: null, durationMs: 12
        },
        {
          kind: 'skills', path: '/api/v1/skills/list', method: 'POST',
          requestBody: { layer: 'all', limit: 6 }, ok: true, status: 200,
          response: { ok: true, skills: [] }, error: null, durationMs: 5
        }
      ]
    }
  }
  react.reset()
  react.mount(recallEntry.component, { useProjection: () => projected, sessionId: 's1' })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const diagTree = react.mount(recallEntry.component, { useProjection: () => projected, sessionId: 's1' })
  const diagText = textOf(diagTree)
  check(recallInfoCalls.includes('s1'), '2q 视图按 sessionId 读取宿主诊断', JSON.stringify(recallInfoCalls))
  check(diagText.includes('生效开关（本会话）') && diagText.includes('API 请求与返回')
    && diagText.includes('组装结果（实际注入）'), '2q1 三段标题齐全', diagText.slice(0, 160))
  check(diagText.includes('总开关') && diagText.includes('召回策略')
    && diagText.includes('本工作区 + 少量本机/用户级（默认）') && diagText.includes('技能条数 / 预算')
    && diagText.includes('/data/proj') && diagText.includes('配置告警示例'), '2q2 展示生效开关与参数', diagText.slice(0, 420))
  check(diagText.includes('/api/v1/memory/recall') && diagText.includes('HTTP 200')
    && diagText.includes('服务端记忆原文') && diagText.includes('/api/v1/skills/list'), '2q3 展示 API 请求与返回', diagText.slice(0, 500))
  const apiKinds = findAll(diagTree, (node) => node.props?.className === 'sgm-api-kind').map(textOf)
  check(apiKinds.join(',') === '记忆召回,技能摘要', '2q4 请求按记忆/画像/技能排序', apiKinds.join(','))
  check(diagText.includes('日志 #3'), '2q5 组装结果仍来自会话日志投影')

  // 总开关关闭：显示开关快照与“未发起请求”，不影响卡片渲染。
  recallInfoBySession = {
    s2: {
      sessionId: 's2',
      skipped: 'master-off',
      switches: {
        enabled: false,
        recallEnabled: true,
        soulEnabled: true,
        skillsEnabled: true,
        applied: { memory: false, soul: false, skills: false },
        recallScopeMode: 'mixed',
        soulLayer: 'self',
        skillsLimit: 3,
        skillsBudgetChars: 800,
        cwd: '/data/proj',
        projectRoot: '/data/proj',
        configSources: [],
        warnings: []
      },
      requests: []
    }
  }
  react.reset()
  react.mount(recallEntry.component, { useProjection: () => ({ sessionId: 's2', items: [] }), sessionId: 's2' })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const offTree = react.mount(recallEntry.component, { useProjection: () => ({ sessionId: 's2', items: [] }), sessionId: 's2' })
  const offText = textOf(offTree)
  check(offText.includes('总开关已关闭，本会话没有注入任何上下文。'), '2r 总开关关闭有说明', offText.slice(0, 200))
  check(offText.includes('总开关关闭，未发起任何请求。'), '2r1 总开关关闭不展示 API 卡片', offText.slice(0, 300))

  // 宿主没有诊断（旧会话/宿主重启）：给出缺失提示，但仍显示组装结果。
  recallInfoBySession = {}
  react.reset()
  react.mount(recallEntry.component, { useProjection: () => projected, sessionId: 's3' })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const missingTree = react.mount(recallEntry.component, { useProjection: () => projected, sessionId: 's3' })
  const missingText = textOf(missingTree)
  check(missingText.includes('宿主没有本会话的开关/请求明细'), '2s 旧会话/宿主重启给出诊断缺失提示', missingText.slice(0, 200))
  check(missingText.includes('组装结果（实际注入）') && missingText.includes('日志 #3'),
    '2s1 诊断缺失时仍显示组装结果', missingText.slice(0, 240))
}

// #region 渲染：正常态
react.reset()
const t = (key) => dictionaries.decision.zh[key] ?? key
let tree = render(sectionEntry.component, { t })
const inputs = findAll(tree, (node) => node.type === 'input')
check(inputs.length === 9, '3a 九个输入控件（地址/密钥/空间/项目/本机/捕获/召回/画像/技能摘要）', String(inputs.length))
check(inputs[0].props.value === 'http://127.0.0.1:31799', '3b 服务地址初值来自快照', String(inputs[0].props.value))
check(inputs[1].props.type === 'password' && inputs[1].props.value === 'sgm_abc', '3c 密钥是密码框且初值来自快照')
check(inputs[2].props.value === 'sp_abc', '3d 空间 ID 初值来自快照')
check(inputs[3].props.value === 'sg-mem', '3d2 项目标识初值来自快照', String(inputs[3].props.value))
check(inputs[4].props.value === 'box-a', '3d3 本机标识初值来自快照', String(inputs[4].props.value))
check(inputs[5].props.type === 'checkbox' && inputs[5].props.checked === true, '3e 捕获开关初值来自快照')
check(inputs[6].props.type === 'checkbox' && inputs[6].props.checked === true, '3e2 召回开关初值来自快照')
check(inputs[7].props.type === 'checkbox' && inputs[7].props.checked === true, '3e3 画像开关初值来自快照')
check(inputs[8].props.type === 'checkbox' && inputs[8].props.checked === true, '3e4 技能摘要开关初值来自快照')
const buttons = findAll(tree, (node) => node.type === 'button')
check(buttons.length === 7, '3f 七个按钮（五个保存 + 测试连接 + 密钥眼睛）', String(buttons.length))
const selects = findAll(tree, (node) => node.type === 'select')
check(selects.length === 1, '3g0 有召回组织策略下拉', String(selects.length))
check(selects[0]?.props.value === 'workspace', '3g1 下拉初值来自快照', String(selects[0]?.props.value))
check((selects[0]?.props.children ?? []).length === 3, '3g2 三档选项', String((selects[0]?.props.children ?? []).length))
const text = textOf(tree)
check(text.includes('服务地址（全局）') && text.includes('API 密钥（全局）') && text.includes('空间名/标题（全局）')
  && text.includes('默认项目标识') && text.includes('本机标识') && text.includes('会话开始自动召回记忆')
  && text.includes('会话开始注入人物画像') && text.includes('会话开始注入可用技能摘要')
  && text.includes('对话自动捕获'), '3g 行标签都在')
check(text.includes('测试连接'), '3h 有测试连接按钮')
check(findAll(tree, (node) => node.type === 'h2').some((node) => textOf(node) === '简单记忆'), '3i 页标题是简单记忆')
// #endregion

// #region 交互：密钥小眼睛（明文/密文切换）
{
  react.reset()
  let view = render(sectionEntry.component, { t })
  const keyInput = () => findAll(view, (node) => node.type === 'input')[1]
  check(keyInput().props.type === 'password', '3j 密钥默认密文', keyInput().props.type)
  const eye = () => findAll(view, (node) => node.type === 'button' && node.props['aria-label'] === '显示密钥')[0]
  check(eye() !== undefined, '3k 有「显示密钥」按钮')
  eye().props.onClick()
  view = render(sectionEntry.component, { t })
  check(keyInput().props.type === 'text', '3l 点眼睛后变明文', keyInput().props.type)
  const hide = findAll(view, (node) => node.type === 'button' && node.props['aria-label'] === '隐藏密钥')[0]
  check(hide !== undefined, '3m 按钮变成「隐藏密钥」')
  hide.props.onClick()
  view = render(sectionEntry.component, { t })
  check(keyInput().props.type === 'password', '3n 再点回密文', keyInput().props.type)
  react.reset()
  tree = render(sectionEntry.component, { t })
}
// #endregion

// #region 交互：改空间 → 保存
inputs[2].props.onChange({ currentTarget: { value: 'sp_new' } })
tree = render(sectionEntry.component, { t })
const spaceSave = findAll(tree, (node) => node.type === 'button').filter((node) => textOf(node) === '保存')[2]
await spaceSave.props.onClick()
check(setCalls.some(([field, value]) => field === 'spaceId' && value === 'sp_new'), '4a 保存走 configForm.set(spaceId)', JSON.stringify(setCalls))
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('已保存，立即生效。'), '4b 保存成功有回执')
// #endregion

// #region 交互：捕获开关直接落布尔值
findAll(tree, (node) => node.type === 'input')[5].props.onChange({ currentTarget: { checked: false } })
await new Promise((resolve) => setTimeout(resolve, 10))
check(setCalls.some(([field, value]) => field === 'captureEnabled' && value === false), '5a 捕获开关保存布尔值', JSON.stringify(setCalls))

tree = render(sectionEntry.component, { t })
findAll(tree, (node) => node.type === 'input')[6].props.onChange({ currentTarget: { checked: false } })
await new Promise((resolve) => setTimeout(resolve, 10))
check(setCalls.some(([field, value]) => field === 'recallEnabled' && value === false), '5b 召回开关保存布尔值', JSON.stringify(setCalls))

tree = render(sectionEntry.component, { t })
findAll(tree, (node) => node.type === 'input')[7].props.onChange({ currentTarget: { checked: false } })
await new Promise((resolve) => setTimeout(resolve, 10))
check(setCalls.some(([field, value]) => field === 'soulEnabled' && value === false), '5b3 画像开关保存布尔值', JSON.stringify(setCalls))

tree = render(sectionEntry.component, { t })
findAll(tree, (node) => node.type === 'input')[8].props.onChange({ currentTarget: { checked: false } })
await new Promise((resolve) => setTimeout(resolve, 10))
check(setCalls.some(([field, value]) => field === 'skillsEnabled' && value === false), '5b4 技能摘要开关保存布尔值', JSON.stringify(setCalls))

tree = render(sectionEntry.component, { t })
// 召回组织策略下拉：改档即保存
findAll(tree, (node) => node.type === 'select')[0].props.onChange({ currentTarget: { value: 'full' } })
await new Promise((resolve) => setTimeout(resolve, 10))
check(setCalls.some(([field, value]) => field === 'recallScopeMode' && value === 'full'),
  '5b2 组织策略保存走 configForm.set(recallScopeMode)', JSON.stringify(setCalls))

tree = render(sectionEntry.component, { t })
const projectInput = findAll(tree, (node) => node.type === 'input')[3]
projectInput.props.onChange({ currentTarget: { value: 'other-project' } })
tree = render(sectionEntry.component, { t })
await findAll(tree, (node) => node.type === 'button').filter((node) => textOf(node) === '保存')[3].props.onClick()
check(setCalls.some(([field, value]) => field === 'projectId' && value === 'other-project'), '5c 项目标识保存走 configForm.set(projectId)', JSON.stringify(setCalls))
// #endregion

// #region 交互：测试连接（走宿主路由）
{
  fetchCalls.length = 0
  workspaceCalls.length = 0
  testResponse = {
    ok: true,
    action: 'test',
    step: 'done',
    version: '0.6.0',
    spaceId: 'sp_abc',
    space: {
      userId: 'u-1',
      name: '董永赛',
      spaceId: 'sp_abc',
      spaceName: '默认空间',
      role: 'writer',
      memoryAccess: 'self'
    }
  }
  formValue = { ...formValue, serverURL: 'http://127.0.0.1:31799', apiKey: 'sgm_abc', spaceId: 'sp_abc' }
  react.reset()
  tree = render(sectionEntry.component, { t })
  const testButton = findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '测试连接')
  await testButton.props.onClick()
  tree = render(sectionEntry.component, { t })
  const testCall = workspaceCalls.find((call) => call.action === 'test')
  check(testCall?.url === 'http://127.0.0.1:31799', '6a 把当前输入的服务地址交给宿主', JSON.stringify(testCall))
  check(testCall?.apiKey === 'sgm_abc', '6b 把当前输入的密钥交给宿主', JSON.stringify(testCall?.apiKey))
  check(testCall?.space === 'sp_abc', '6b2 把当前输入的空间交给宿主', JSON.stringify(testCall?.space))
  check(fetchCalls.every((call) => call.url === '/api/sg-mem/workspace'),
    '6b3 浏览器只请求同源路由，不直连记忆服务', JSON.stringify(fetchCalls.map((call) => call.url)))
  const feedback = textOf(tree)
  check(feedback.includes('连接成功') && feedback.includes('默认空间') && feedback.includes('writer'), '6c 显示空间/角色', feedback)
}
// #endregion

// #region 交互：测试连接失败
{
  testResponse = {
    ok: false,
    action: 'test',
    step: 'space',
    version: '0.6.0',
    message: '缺少 Authorization: Bearer <API key>'
  }
  react.reset()
  tree = render(sectionEntry.component, { t })
  const testButton = findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '测试连接')
  await testButton.props.onClick()
  tree = render(sectionEntry.component, { t })
  check(textOf(tree).includes('服务可达') && textOf(tree).includes('API key'), '7a 401 时说明原因（附版本）', textOf(tree))

  testResponse = { ok: false, action: 'test', step: 'space', version: '0.6.0', message: '该密钥关联多个空间' }
  react.reset()
  tree = render(sectionEntry.component, { t })
  await findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '测试连接').props.onClick()
  tree = render(sectionEntry.component, { t })
  check(textOf(tree).includes('多个空间'), '7b space_required 原样展示', textOf(tree))

  testResponse = { ok: false, action: 'test', step: 'health', message: 'fetch failed（ECONNREFUSED）' }
  react.reset()
  tree = render(sectionEntry.component, { t })
  await findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '测试连接').props.onClick()
  tree = render(sectionEntry.component, { t })
  check(textOf(tree).includes('连接失败') && textOf(tree).includes('ECONNREFUSED'),
    '7c 宿主侧连不上服务时给出可读原因', textOf(tree))
}
// #endregion

// #region 降级
setCalls.length = 0
formWritable = false
react.reset()
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('不允许改配置'), '8a 只读 profile 给出说明')
check(findAll(tree, (node) => node.type === 'input').every((node) => node.props.disabled === true), '8b 只读时输入框禁用')
check(findAll(tree, (node) => node.type === 'button').every((node) => node.props.disabled === true), '8c 只读时按钮禁用')

formWritable = true
formStatus = 'unavailable'
react.reset()
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('不可用'), '8d 配置不可用时显示原因')
check(findAll(tree, (node) => node.type === 'input').length === 0, '8e 不可用时不画表单')

formStatus = 'loading'
react.reset()
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('正在读取配置'), '8f 加载中显示提示')

// #region 全局面板不再管理项目配置（已移到右栏工作区面板）
{
  formStatus = 'ready'
  formWritable = true
  workspaceCalls.length = 0
  react.reset()
  tree = render(sectionEntry.component, { t })
  await new Promise((resolve) => setTimeout(resolve, 10))
  check(workspaceCalls.length === 0, '10a 全局面板不再自动读工作区状态', JSON.stringify(workspaceCalls))
  const panelText = textOf(tree)
  check(!panelText.includes('项目配置（工作区）'), '10b 页面里没有项目配置区（已移到工作区面板）')
  check(panelText.includes('服务地址（全局）') && panelText.includes('API 密钥（全局）'), '10c 仍保留全局连接字段')
}
// #endregion

// #endregion

// 图标
react.reset()
const icon = render(iconEntry.component, { size: 18 })
check(icon.type === 'svg' && icon.props.width === 18, '9a 图标按 size 渲染 svg')
check(findAll(icon, (node) => node.type === 'circle').length === 3, '9b 图标三个节点（记忆网络）')
// #endregion

// #region 11. 右栏工作区面板
{
  const tabRegistrations = []
  const tabTypes = []
  const ctxBoth = {
    effect: (fn) => {
      const dispose = typeof fn === 'function' ? fn() : undefined
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: ctx.locale,
    slots: {
      inject: (_name, register) => register(),
      register: (options, component) => {
        tabRegistrations.push({ options, component })
        return () => {}
      }
    },
    configForms: ctx.configForms,
    sidebarRightTabs: {
      register: (definition) => {
        tabTypes.push(definition)
        return () => {}
      }
    }
  }
  client.apply(ctxBoth)
  check(tabTypes.length === 1 && tabTypes[0].kind === 'sg-mem-workspace', '11a 注册右栏 tab 类型', JSON.stringify(tabTypes.map((item) => item.kind)))
  check(tabTypes[0]?.id === '@dongasai/dsh-sg-mem-client/workspace-panel', '11b tab id 是包内唯一 id')
  check(tabTypes[0]?.guide?.[0]?.title?.() === '简单记忆 · 工作区', '11c guide 入口走 locale', String(tabTypes[0]?.guide?.[0]?.title?.()))
  const body = tabRegistrations.find((item) => item.options.name === 'sidebar.right.pane.tab')
  check(body?.options.key === '@dongasai/dsh-sg-mem-client/workspace-panel', '11d body 注册在 tab id 上', JSON.stringify(body?.options))
  react.reset()
  react.mount(body.component, { sessionId: 's1' })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const tree = react.mount(body.component, { sessionId: 's1' })
  const text = textOf(tree)
  check(text.includes('简单记忆 · 工作区'), '11e 面板有标题', text.slice(0, 80))
  check(text.includes('行为开关') && text.includes('连接'), '11f 面板分行为/连接两组', text.slice(0, 160))
  check(text.includes('连接组：') && text.includes('.ag-mem/config.local.json'), '11g 显示连接组来源', text.slice(0, 240))
  check(text.includes('当前工作区：'), '11g1 显示当前工作区（没有选择器）', text.slice(0, 160))
  check(!text.includes('自定义目录') && !text.includes('选择工作区'), '11g2 没有工作区选择/手填目录')
  check(workspaceCalls.some((call) => call.action === 'status' && call.sessionId === 's1'),
    '11g3 用 sessionId 定位当前工作区', JSON.stringify(workspaceCalls.at(-1)))
  check(!workspaceCalls.some((call) => call.action === 'workspaces'), '11g4 不再列工作区列表')
  check(findAll(tree, (node) => node.type === 'input').length >= 4, '11h 有可编辑输入', String(findAll(tree, (node) => node.type === 'input').length))
  check(findAll(tree, (node) => node.type === 'select').length >= 2, '11i 有工作区/策略下拉')
  // 密钥小眼睛：点开 → 向宿主 reveal → 变明文
  const eye = findAll(tree, (node) => node.type === 'button' && node.props['aria-label'] === '显示密钥')[0]
  check(eye !== undefined, '11j 工作区面板也有「显示密钥」')
  eye.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const view = react.mount(body.component, { sessionId: 's1' })
  const pw = findAll(view, (node) => node.type === 'input' && node.props['aria-label'] === 'API 密钥（只写私有层）')[0]
  check(pw?.props.type === 'text', '11k 点眼睛后变明文', String(pw?.props.type))
  check(pw?.props.value === 'sgm_hidden', '11l reveal 回的密钥填进输入框', String(pw?.props.value))
  // 一键修复：有告警/白名单缺失时显示按钮；点击调 action=repair，用回带的状态刷新面板
  const repairButton = findAll(tree, (node) => node.type === 'button' && textOf(node) === '一键修复')[0]
  check(repairButton !== undefined, '11m 有告警时显示「一键修复」按钮')
  repairButton?.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  check(workspaceCalls.some((call) => call.action === 'repair' && call.root === '/data/ai/sg-mem/dsh-sg-mem-client'),
    '11n 一键修复调用 action=repair 并带当前工作区', JSON.stringify(workspaceCalls.at(-1)))
  const repaired = react.mount(body.component, { sessionId: 's1' })
  check(textOf(repaired).includes('已修复'), '11o 修复后显示变更结果', textOf(repaired).slice(0, 160))
  check(!textOf(repaired).includes('一键修复'), '11p 修复后无告警则按钮隐藏')

  // 有本地连接配置：出现「清理连接配置」；点击后清掉本地连接，输入框收起并展示生效的全局配置
  const cleanButton = findAll(repaired, (node) => node.type === 'button' && textOf(node) === '清理连接配置')[0]
  check(cleanButton !== undefined, '11p1 有本地连接时显示「清理连接配置」按钮')
  cleanButton?.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  check(workspaceCalls.some((call) => call.action === 'clear-connection' && call.root === '/data/ai/sg-mem/dsh-sg-mem-client'),
    '11p2 清理连接调用 action=clear-connection', JSON.stringify(workspaceCalls.at(-1)))
  const clearedTree = react.mount(body.component, { sessionId: 's1' })
  check(textOf(clearedTree).includes('已清理本地连接配置'), '11p3 清理后显示结果', textOf(clearedTree).slice(0, 160))
  const clearedConnectionInputs = findAll(clearedTree, (node) => node.type === 'input'
    && ['服务地址（覆盖全局）', 'API 密钥（只写私有层）', '空间名/标题'].includes(node.props['aria-label']))
  check(clearedConnectionInputs.length === 0, '11p4 清理后连接输入框收起',
    clearedConnectionInputs.map((node) => node.props['aria-label']).join(','))
  check(textOf(clearedTree).includes('全局面板') && textOf(clearedTree).includes('生效密钥'),
    '11p5 清理后展示生效的全局配置', textOf(clearedTree).slice(0, 240))
  check(findAll(clearedTree, (node) => node.type === 'button' && textOf(node) === '清理连接配置').length === 0,
    '11p6 清理后隐藏「清理连接配置」按钮')
  check(textOf(clearedTree).includes('新建本地连接'), '11p7 清理后提供「新建本地连接」入口')

  // 本地层没有连接数据：不展示连接输入框，只给「新建本地连接」入口；点了才展开
  workspaceLocalMissing = true
  react.reset()
  react.mount(body.component, { sessionId: 's1' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const noLocalTree = react.mount(body.component, { sessionId: 's1' })
  check(textOf(noLocalTree).includes('连接（.ag-mem/config.local.json）'), '11q 没有本地连接时仍显示连接区标题')
  const connectionLabels = ['服务地址（覆盖全局）', 'API 密钥（只写私有层）', '空间名/标题']
  const connectionInputs = findAll(noLocalTree, (node) => node.type === 'input'
    && connectionLabels.includes(node.props['aria-label']))
  check(connectionInputs.length === 0, '11r 没有本地连接数据时不展示连接输入框',
    connectionInputs.map((node) => node.props['aria-label']).join(','))
  check(textOf(noLocalTree).includes('新建本地连接'), '11s 提供「新建本地连接」入口')
  check(textOf(noLocalTree).includes('全局面板') && textOf(noLocalTree).includes('生效密钥'),
    '11s2 无本地连接时展示生效的全局面板配置', textOf(noLocalTree).slice(0, 220))
  check(findAll(noLocalTree, (node) => node.type === 'button' && textOf(node) === '清理连接配置').length === 0,
    '11s3 无本地连接时不显示「清理连接配置」按钮')
  const addButton = findAll(noLocalTree, (node) => node.type === 'button' && textOf(node) === '新建本地连接')[0]
  addButton?.props.onClick()
  const formTree = react.mount(body.component, { sessionId: 's1' })
  const shownInputs = findAll(formTree, (node) => node.type === 'input'
    && connectionLabels.includes(node.props['aria-label']))
  check(shownInputs.length === 3, '11t 点「新建本地连接」后展开三个输入框',
    shownInputs.map((node) => node.props['aria-label']).join(','))
  workspaceLocalMissing = false

  // 行为字段保存走 target=auto；清空走 unset（两层都删，避免 local 覆盖把值顶回来）。
  const fieldByLabel = (rootNode, label) => findAll(rootNode, (node) =>
    node.props?.className === 'sgm-field'
    && findAll(node.props?.children, (child) => child !== null && typeof child === 'object'
      && child.props?.['aria-label'] === label).length > 0)[0]
  react.reset()
  react.mount(body.component, { sessionId: 's1' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const editTree = react.mount(body.component, { sessionId: 's1' })
  const machineField = fieldByLabel(editTree, '本机标识（作用域）')
  const machineInput = findAll(machineField, (node) => node.type === 'input')[0]
  check(machineInput?.props.value === 'box-a', '11u 本机标识初值来自生效配置', String(machineInput?.props.value))
  machineInput?.props.onChange({ currentTarget: { value: '' } })
  const editedTree = react.mount(body.component, { sessionId: 's1' })
  const editedField = fieldByLabel(editedTree, '本机标识（作用域）')
  const editedInput = findAll(editedField, (node) => node.type === 'input')[0]
  check(editedInput?.props.value === '', '11u1 清空后输入框为空', String(editedInput?.props.value))
  const machineSave = findAll(editedField, (node) => node.type === 'button')[0]
  machineSave?.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const autoClear = workspaceCalls.filter((call) => call.action === 'write' && call.target === 'auto').at(-1)
  check(autoClear !== undefined && autoClear.values !== null && typeof autoClear.values === 'object'
    && Object.keys(autoClear.values).length === 0 && Array.isArray(autoClear.unset)
    && autoClear.unset.includes('machine.id'), '11u2 清空行为字段保存为 target=auto + unset',
  JSON.stringify(autoClear))
}
// #endregion

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
