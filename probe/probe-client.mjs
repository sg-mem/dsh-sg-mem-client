/**
 * 探针：浏览器半边（用假 `window` + 迷你 React 驱动 client.js，不需要真浏览器）。
 *
 * 覆盖：
 *   1. 客户端模块的 id 与包名一致；`inject` 四项齐全
 *   2. `apply` 注册「设置 → 决策库」一页（id/order/label）与同 id 的导航图标
 *   3. 三行都读 `configForms.get('decision')` 的**快照**（路径/过期/等待）
 *   4. 「选择目录」走 `remote.directoryPicker.pick()`，返回 `{ok:true,value}` 后写进输入框
 *   5. 「保存」走 `configForm.set(字段, 值)`；失败时给出可读提示
 *   6. 只读 profile / 配置不可用两种降级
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

/** 迷你 React：createElement + 三个钩子；一次「挂载」内保留 hook 槽位以支持重渲染。 */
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
    /** 挂载/重渲染：同一实例保留状态。 */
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
for (const name of ['slots', 'locale', 'remote', 'remote.directoryPicker', 'configForms']) {
  check(client.inject.includes(name), `1c inject 含 ${name}`)
}
check(typeof client.apply === 'function', '1d apply 是函数')

// #region 假 ctx
const registrations = []
const dictionaries = {}
let formValue = { memoryPath: '/data/ai/dsh/decision_library', libraryPath: '/data/ai/dsh/decision_library', memoryServerURL: 'http://127.0.0.1:31799', memoryServerToken: '', sessionTtlHours: 12, defaultTimeoutSeconds: 600 }
let formStatus = 'ready'
let formWritable = true
const setCalls = []
let pickResult = { ok: true, value: '/data/ai/dsh/决策库新路径' }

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
  configForms: { get: (id) => {
    check(id === 'decision', '2a configForms 的 ns 逐字等于行 id（decision）', id)
    return form
  } },
  remote: { directoryPicker: { pick: async () => pickResult } }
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
check(inputs.length === 5, '3a 五个输入框（路径/服务地址/令牌/过期/等待）', String(inputs.length))
check(inputs[0].props.value === '/data/ai/dsh/decision_library', '3b 路径输入框初值来自快照', String(inputs[0].props.value))
check(inputs[1].props.value === 'http://127.0.0.1:31799', '3c 服务地址初值来自快照', String(inputs[1].props.value))
check(inputs[2].props.value === '', '3d 令牌初值为空', String(inputs[2].props.value))
check(inputs[3].props.value === '12', '3e 过期小时初值来自快照', String(inputs[3].props.value))
check(inputs[4].props.value === '600', '3f 等待秒数初值来自快照', String(inputs[4].props.value))
const buttons = findAll(tree, (node) => node.type === 'button')
check(buttons.length === 7, '3g 七个按钮（选目录 + 五个保存 + 测试连接）', String(buttons.length))
check(textOf(tree).includes('记忆库路径') && textOf(tree).includes('服务地址') && textOf(tree).includes('会话过期（小时）') && textOf(tree).includes('默认等待（秒）'), '3h 行标签都在')
check(findAll(tree, (node) => node.type === 'h2').some((node) => textOf(node) === '简单记忆'), '3i 页标题是简单记忆')
// #endregion

// #region 交互：选目录 → 保存路径
const pickButton = buttons.find((node) => textOf(node) === '选择目录')
await pickButton.props.onClick()
tree = render(sectionEntry.component, { t })
check(findAll(tree, (node) => node.type === 'input')[0].props.value === '/data/ai/dsh/决策库新路径', '4a 选目录后路径输入框更新')
const pathSave = findAll(tree, (node) => node.type === 'button').filter((node) => textOf(node) === '保存')[0]
await pathSave.props.onClick()
check(setCalls.some(([field, value]) => field === 'memoryPath' && value === '/data/ai/dsh/决策库新路径'), '4b 保存走 configForm.set(memoryPath)', JSON.stringify(setCalls))
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('已保存，立即生效。'), '4c 保存成功有回执')
// #endregion

// #region 交互：过期与等待
findAll(tree, (node) => node.type === 'input')[3].props.onChange({ currentTarget: { value: '6' } })
tree = render(sectionEntry.component, { t })
const ttlSave = findAll(tree, (node) => node.type === 'button').filter((node) => textOf(node) === '保存')[3]
await ttlSave.props.onClick()
check(setCalls.some(([field, value]) => field === 'sessionTtlHours' && value === 6), '5a 保存会话过期（数字转换）', JSON.stringify(setCalls))
tree = render(sectionEntry.component, { t })
findAll(tree, (node) => node.type === 'input')[4].props.onChange({ currentTarget: { value: '-1' } })
tree = render(sectionEntry.component, { t })
const timeoutSave = findAll(tree, (node) => node.type === 'button').filter((node) => textOf(node) === '保存')[4]
await timeoutSave.props.onClick()
check(setCalls.some(([field, value]) => field === 'defaultTimeoutSeconds' && value === -1), '5b 保存等待秒数（-1 不限）')
// #endregion

// #region 降级
setCalls.length = 0
formWritable = false
react.reset()
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('不允许改配置'), '6a 只读 profile 给出说明')
check(findAll(tree, (node) => node.type === 'input').every((node) => node.props.disabled === true), '6b 只读时输入框禁用')
check(findAll(tree, (node) => node.type === 'button').every((node) => node.props.disabled === true), '6c 只读时按钮禁用')

formWritable = true
formStatus = 'unavailable'
react.reset()
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('不可用'), '6d 配置不可用时显示原因')
check(findAll(tree, (node) => node.type === 'input').length === 0, '6e 不可用时不画表单')

formStatus = 'loading'
react.reset()
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('正在读取配置'), '6f 加载中显示提示')

formStatus = 'ready'
pickResult = { ok: false, error: { message: '用户取消了' } }
react.reset()
tree = render(sectionEntry.component, { t })
await findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '选择目录').props.onClick()
tree = render(sectionEntry.component, { t })
check(textOf(tree).includes('选择目录失败：用户取消了'), '6g 选目录失败给出原因', textOf(tree).slice(0, 200))

// 图标：同 id、正方向绘制
react.reset()
const icon = render(iconEntry.component, { size: 18 })
check(icon.type === 'svg' && icon.props.width === 18 && icon.props.height === 18, '7a 图标按 size 渲染 svg')
check(findAll(icon, (node) => node.type === 'circle').length === 3, '7b 图标三个节点（记忆网络）')
// #endregion

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
