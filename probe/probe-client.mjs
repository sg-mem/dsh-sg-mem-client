/**
 * 探针：浏览器半边（假 `window` + 迷你 React 驱动 client.js，不需要真浏览器）。
 *
 * 覆盖：
 *   1. 模块 id/包名、inject 三项、apply 注册设置页与图标；
 *   2. 六行控件（服务地址 / API 密钥 / 空间 ID / 项目标识 / 捕获开关 / 召回开关）
 *      读 `configForms.get('decision')` 快照；
 *   3. 保存走 `configForm.set(字段, 值)`，两个开关直接发布尔值；
 *   4. 测试连接：GET /health + GET /api/v1/space，带密钥与空间头，显示空间/身份；
 *   5. 测试连接失败（401 / space_required）给出可读原因；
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
  projectId: 'sg-mem'
}
let formStatus = 'ready'
let formWritable = true
const setCalls = []
const fetchCalls = []
let spaceResponse = {
  ok: true,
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
let spaceStatus = 200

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
    bind: (ns) => (key) => (dictionaries[ns]?.zh ?? {})[key] ?? key,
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

globalThis.fetch = async (url, options) => {
  fetchCalls.push({ url, headers: options?.headers ?? {}, method: options?.method })
  if (String(url).endsWith('/health')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, version: '0.6.0' }) }
  }
  if (String(url).endsWith('/api/v1/space')) {
    return { ok: spaceStatus < 400, status: spaceStatus, json: async () => spaceResponse }
  }
  throw new Error(`probe: 未预期的 fetch ${url}`)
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
check(dictionaries.decision?.zh !== undefined && dictionaries.decision?.en !== undefined, '2g 中英文字典都注册了')
check(registrations.length === 2, '2h 只注册这两个槽位', String(registrations.length))

// #region 渲染：正常态
react.reset()
const t = (key) => dictionaries.decision.zh[key] ?? key
let tree = render(sectionEntry.component, { t })
const inputs = findAll(tree, (node) => node.type === 'input')
check(inputs.length === 6, '3a 六个输入控件（地址/密钥/空间/项目/捕获/召回）', String(inputs.length))
check(inputs[0].props.value === 'http://127.0.0.1:31799', '3b 服务地址初值来自快照', String(inputs[0].props.value))
check(inputs[1].props.type === 'password' && inputs[1].props.value === 'sgm_abc', '3c 密钥是密码框且初值来自快照')
check(inputs[2].props.value === 'sp_abc', '3d 空间 ID 初值来自快照')
check(inputs[3].props.value === 'sg-mem', '3d2 项目标识初值来自快照', String(inputs[3].props.value))
check(inputs[4].props.type === 'checkbox' && inputs[4].props.checked === true, '3e 捕获开关初值来自快照')
check(inputs[5].props.type === 'checkbox' && inputs[5].props.checked === true, '3e2 召回开关初值来自快照')
const buttons = findAll(tree, (node) => node.type === 'button')
check(buttons.length === 5, '3f 五个按钮（四个保存 + 测试连接）', String(buttons.length))
const text = textOf(tree)
check(text.includes('服务地址（全局）') && text.includes('API 密钥（全局）') && text.includes('空间 ID（全局）')
  && text.includes('默认项目标识') && text.includes('会话开始自动召回') && text.includes('对话自动捕获'), '3g 行标签都在')
check(text.includes('测试连接'), '3h 有测试连接按钮')
check(findAll(tree, (node) => node.type === 'h2').some((node) => textOf(node) === '简单记忆'), '3i 页标题是简单记忆')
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
findAll(tree, (node) => node.type === 'input')[4].props.onChange({ currentTarget: { checked: false } })
await new Promise((resolve) => setTimeout(resolve, 10))
check(setCalls.some(([field, value]) => field === 'captureEnabled' && value === false), '5a 捕获开关保存布尔值', JSON.stringify(setCalls))

tree = render(sectionEntry.component, { t })
findAll(tree, (node) => node.type === 'input')[5].props.onChange({ currentTarget: { checked: false } })
await new Promise((resolve) => setTimeout(resolve, 10))
check(setCalls.some(([field, value]) => field === 'recallEnabled' && value === false), '5b 召回开关保存布尔值', JSON.stringify(setCalls))

tree = render(sectionEntry.component, { t })
const projectInput = findAll(tree, (node) => node.type === 'input')[3]
projectInput.props.onChange({ currentTarget: { value: 'other-project' } })
tree = render(sectionEntry.component, { t })
await findAll(tree, (node) => node.type === 'button').filter((node) => textOf(node) === '保存')[3].props.onClick()
check(setCalls.some(([field, value]) => field === 'projectId' && value === 'other-project'), '5c 项目标识保存走 configForm.set(projectId)', JSON.stringify(setCalls))
// #endregion

// #region 交互：测试连接
{
  fetchCalls.length = 0
  spaceStatus = 200
  formValue = { ...formValue, serverURL: 'http://127.0.0.1:31799', apiKey: 'sgm_abc', spaceId: 'sp_abc' }
  react.reset()
  tree = render(sectionEntry.component, { t })
  const testButton = findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '测试连接')
  await testButton.props.onClick()
  tree = render(sectionEntry.component, { t })
  const spaceCall = fetchCalls.find((call) => call.url.endsWith('/api/v1/space'))
  check(spaceCall?.headers?.authorization === 'Bearer sgm_abc', '6a 测试连接带 Bearer 密钥', JSON.stringify(spaceCall?.headers))
  check(spaceCall?.headers?.['x-sg-mem-space'] === 'sp_abc', '6b 测试连接带空间头', JSON.stringify(spaceCall?.headers))
  const feedback = textOf(tree)
  check(feedback.includes('连接成功') && feedback.includes('默认空间') && feedback.includes('writer'), '6c 显示空间/角色', feedback)
}
// #endregion

// #region 交互：测试连接失败
{
  spaceStatus = 401
  spaceResponse = { ok: false, error: 'unauthorized', message: '缺少 Authorization: Bearer <API key>' }
  react.reset()
  tree = render(sectionEntry.component, { t })
  const testButton = findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '测试连接')
  await testButton.props.onClick()
  tree = render(sectionEntry.component, { t })
  check(textOf(tree).includes('连接成功') && textOf(tree).includes('API key'), '7a 401 时说明原因（附版本）', textOf(tree))

  spaceStatus = 400
  spaceResponse = { ok: false, error: 'space_required', message: '该密钥关联多个空间' }
  react.reset()
  tree = render(sectionEntry.component, { t })
  await findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '测试连接').props.onClick()
  tree = render(sectionEntry.component, { t })
  check(textOf(tree).includes('多个空间'), '7b space_required 原样展示', textOf(tree))
}
// #endregion

// #region 降级
spaceStatus = 200
spaceResponse = { ok: true, spaceId: 'sp_abc', space: { name: 'n', spaceId: 'sp_abc', spaceName: 's', role: 'writer', memoryAccess: 'self' } }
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

// 图标
react.reset()
const icon = render(iconEntry.component, { size: 18 })
check(icon.type === 'svg' && icon.props.width === 18, '9a 图标按 size 渲染 svg')
check(findAll(icon, (node) => node.type === 'circle').length === 3, '9b 图标三个节点（记忆网络）')
// #endregion

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
