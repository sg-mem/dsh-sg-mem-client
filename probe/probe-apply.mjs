/**
 * 探针：`apply()` 装配（假 ctx，不启动 Host）。
 *
 * 覆盖：
 *   1. 注册 12 个记忆工具 + 3 个技能工具 + 1 个 ask，全部不带 `when`（服务端按空间授权判可见范围）；
 *   2. 注册会话开始召回（agent/pre-step）与对话捕获（session/event）处理器；
 *   3. `settings.configure({auto:false})` 被调用（关掉自动表单，用自绘页）；
 *   4. 没有 settings 服务时降级不抛；
 *   5. 卸载 disposer 不抛；Config 字段与行 id 正确。
 *
 * 跑法：node probe/probe-apply.mjs
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, Config, inject, name, TOOL_NAMES } from '../index.js'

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

/** volatile 配置假件。 */
function fakeConfig() {
  const values = {
    serverURL: 'http://127.0.0.1:31799',
    apiKey: 'sgm_probe',
    spaceId: 'sp_probe',
    captureEnabled: true,
    recallEnabled: true,
    soulEnabled: true,
    skillsEnabled: true,
    projectId: ''
  }
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
}

/** 造一个假 ctx；`withSettings:false` 时不提供 settings 服务。 */
function makeCtx({ withSettings = true } = {}) {
  const registrations = []
  const effects = []
  const disposers = []
  let configureCalls = 0
  const handlers = new Map()
  const routes = []
  const projections = []
  const ctx = {
    fiber: { marker: 'root' },
    on(event, handler) {
      handlers.set(event, handler)
      return () => {}
    },
    effect(fn, label) {
      const result = typeof fn === 'function' ? fn() : undefined
      effects.push(label)
      const dispose = typeof result === 'function' ? result : () => {}
      disposers.push(dispose)
      return dispose
    },
    get() {
      return undefined
    },
    tools: {
      register(definition, options) {
        registrations.push({ definition, options })
        return () => {}
      }
    },
    inject(deps, callback) {
      // 宿主侧探针同时模拟 settings 与 connection 两个软依赖。
      if (!withSettings && !deps.includes('connection')) return
      callback({
        effect(fn) {
          const dispose = typeof fn === 'function' ? fn() : undefined
          if (typeof dispose === 'function') disposers.push(dispose)
          return () => {}
        },
        settings: {
          configure() {
            configureCalls += 1
            return () => {}
          }
        },
        connection: {
          fetch: {
            register(route) {
              routes.push(route)
              return () => Promise.resolve()
            }
          }
        },
        sessionProjections: {
          register(definition) {
            projections.push(definition)
            return { dispose: async () => {} }
          }
        }
      })
    }
  }
  return { ctx, state: () => ({ registrations, effects, disposers, configureCalls, handlers, routes, projections }) }
}

const work = await mkdtemp(join(tmpdir(), 'sg-mem-apply-'))
process.env.DSH_HOME = join(work, 'home')

// #region 1. 装配与工具
const { ctx, state } = makeCtx()
apply(ctx, fakeConfig())
const { registrations, effects, disposers, configureCalls, handlers, routes, projections } = state()

check(name === 'decision', '1a 行 id 是 decision', name)
check(JSON.stringify(inject) === '["tools"]', '1b 只硬依赖 tools', JSON.stringify(inject))
check(registrations.length === 16, '1c 共注册 16 个工具（12 记忆 + 3 技能 + ask）', `实际 ${registrations.length}`)
const registered = registrations.map((item) => item.definition.name)
check(registered.includes('ask'), '1d 注册了通用 ask')
check(!registered.includes('dsh_decision_ask') && !registered.includes('dsh_decision_answer'), '1e 旧的决策工具已移除')
check(registered.filter((tool) => tool.startsWith('memory_')).length === 12, '1f 12 个记忆工具', registered.join(','))
check(registered.includes('skill_search') && registered.includes('skill_read') && registered.includes('skill_list'),
  '1f2 3 个技能工具已注册', registered.join(','))
check(registered.includes('memory_soul') && registered.includes('memory_soul_write'), '1k 人物画像工具已注册', registered.join(','))
check(registered.includes('memory_reflect') && !registered.includes('memory_query'), '1g memory_query 已更名 memory_reflect')
check(JSON.stringify([...registered].sort()) === JSON.stringify([...TOOL_NAMES].sort()), '1h 注册集合与 TOOL_NAMES 一致', registered.join(','))
check(registrations.every((item) => item.options?.when === undefined), '1i 全部工具没有 when')
check(registrations.every((item) => item.definition.parameters !== undefined), '1j 每个工具都有参数 schema')
// #endregion

// #region 2. 捕获与设置页
check(typeof handlers.get('session/event') === 'function', '2a 订阅了 session/event（捕获）')
check(typeof handlers.get('agent/pre-step') === 'function', '2e 订阅了 agent/pre-step（会话开始召回）')
check(configureCalls === 1, '2b 关掉自动表单（settings.configure 调用 1 次）', String(configureCalls))
check(effects.some((label) => typeof label === 'string' && label.includes('capture')), '2c 捕获挂在 effect 上')
check(effects.filter((label) => typeof label === 'string' && label.includes('tool ')).length === 16, '2d 每个工具一个 effect', String(effects.length))
check(effects.some((label) => typeof label === 'string' && label.includes('recall injection')), '2f 召回注入挂在 effect 上')
// 工作区配置路由（浏览器 → 宿主）：设置页的「读取配置 / 初始化本项目」走它。
const workspaceRoute = routes.find((route) => route.path === '/api/sg-mem/workspace')
const recallInfoRoute = routes.find((route) => route.path === '/api/sg-mem/recall-info')
check(routes.length === 2, '2g 注册了两条宿主路由（工作区 + 召回诊断）', String(routes.length))
check(workspaceRoute !== undefined, '2h 工作区路由路径正确', JSON.stringify(routes.map((route) => route.path)))
check(JSON.stringify(workspaceRoute?.methods) === '["POST"]', '2i 只接受 POST', JSON.stringify(workspaceRoute?.methods))
check(workspaceRoute?.requestBody === 'buffered' && typeof workspaceRoute?.fetch === 'function', '2j buffered + fetch 处理器', String(workspaceRoute?.requestBody))
check(JSON.stringify(recallInfoRoute?.methods) === '["POST"]' && recallInfoRoute?.requestBody === 'buffered'
  && typeof recallInfoRoute?.fetch === 'function', '2j1 召回诊断路由只接受 POST 且 buffered', JSON.stringify(recallInfoRoute))
// 会话「召回信息」投影：宿主注册 sgMemRecall，供浏览器会话视图读取（软依赖 sessionProjections）。
check(projections.length === 1 && projections[0]?.key === 'sgMemRecall', '2k 注册会话召回信息投影', JSON.stringify(projections.map((item) => item.key)))
check(projections[0]?.wire?.summary === false, '2l 投影不进会话列表 summary', String(projections[0]?.wire?.summary))
// #endregion

// #region 3. Config
{
  const fields = Object.keys(Config.dict ?? Config.fields ?? {})
  const known = ['serverURL', 'apiKey', 'spaceId', 'captureEnabled', 'recallEnabled', 'soulEnabled', 'projectId', 'machineId', 'recallScopeMode', 'skillsEnabled']
  check(known.every((field) => fields.includes(field)), '3a Config 字段齐全', fields.join(','))
  check(!fields.includes('userId') && !fields.includes('userToken'), '3b 旧身份字段已移除', fields.join(','))
}
// #endregion

// #region 4. 降级与卸载
{
  const bare = makeCtx({ withSettings: false })
  let threw = false
  try {
    apply(bare.ctx, fakeConfig())
  } catch {
    threw = true
  }
  check(threw === false, '4a 没有 settings 服务时 apply 不抛')
  check(bare.state().registrations.length === 16, '4b 降级时工具照样注册')
}
let disposeThrew = false
for (const dispose of disposers) {
  try {
    dispose()
  } catch {
    disposeThrew = true
  }
}
check(disposeThrew === false, '4c 卸载 disposer 全部不抛')
// #endregion

await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
