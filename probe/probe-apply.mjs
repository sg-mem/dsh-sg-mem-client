/**
 * 探针：`apply()` 装配（假 ctx，不启动 Host）。
 *
 * 覆盖：
 *   1. 两个工具都注册了，且带 `when`
 *   2. `when` 在真实注册选项上仍是「库外看得见提问 / 库内看得见回答」
 *   3. `settings.configure({auto:false})` 被调用（关掉自动表单，用自绘页）
 *   4. 记忆库目录由服务端 /health 下发并被记住（决策会话 cwd 用它）
 *   5. 卸载 effect 会调用各会话管理器与工具的 disposer（不抛）
 *
 * 跑法：node probe/probe-apply.mjs
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { resetLibraryDirCache, syncLibraryDir } from '../lib/library-dir.js'

let passed = 0
const failures = []

/**
 * 断言。
 * @param {boolean} condition - 是否成立。
 * @param {string} name - 断言名。
 * @param {string } [detail] - 细节。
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
function fakeConfig(libraryPath, serverURL) {
  const values = {
    serverURL,
    userId: '',
    userToken: '',
    captureEnabled: true,
    sessionTtlHours: 12,
    defaultTimeoutSeconds: 600,
    maxPending: 8,
    maxQuestionBytes: 32768
  }
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
}

const work = await mkdtemp(join(tmpdir(), 'dsh-decision-apply-'))
const library = join(work, 'library')
const home = join(work, 'home')
process.env.DSH_HOME = home

const registrations = []
const effects = []
let configureCalls = 0
const disposers = []

let captureHandler = null
const ctx = {
  fiber: { marker: 'root' },
  on(_event, handler) {
    captureHandler = handler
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
  agents: {},
  workspaceRegistry: { create: async () => undefined },
  inject(_deps, callback) {
    const child = {
      effect(fn) {
        const dispose = typeof fn === 'function' ? fn() : undefined
        if (typeof dispose === 'function') disposers.push(dispose)
        return () => {}
      },
      settings: {
        configure(presentation, owner) {
          configureCalls += 1
          return () => {}
        }
      }
    }
    callback(child)
  }
}

// 记忆库目录由服务端 /health 下发：本地桩服务回报 library，插件据此确定决策会话 cwd。
const stub = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ ok: true, version: '0.3.0', dataDir: library, counts: {} }))
})
await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve))
const stubURL = `http://127.0.0.1:${stub.address().port}`

apply(ctx, fakeConfig(library, stubURL))

// 解析是异步的：等库目录被记住
for (let attempt = 0; attempt < 100; attempt += 1) {
  if (syncLibraryDir({ DSH_HOME: home }) === library) break
  await new Promise((resolve) => setTimeout(resolve, 20))
}

const askEntry = registrations.find((item) => item.definition.name === 'dsh_decision_ask')
const answerEntry = registrations.find((item) => item.definition.name === 'dsh_decision_answer')
check(registrations.length === 9, '1a 共注册 9 个工具（7 记忆 + 2 决策）', `实际 ${registrations.length}`)
const memoryTools = registrations.filter((item) => item.definition.name.startsWith('memory_')).map((item) => item.definition.name)
check(memoryTools.length === 7, '1a2 注册了 7 个记忆工具', memoryTools.join(','))
check(registrations.filter((item) => item.definition.name.startsWith('memory_')).every((item) => item.options?.when === undefined), '1a3 记忆工具没有 when（全可见）')
check(typeof captureHandler === 'function', '1a4 注册了对话捕获处理器')
check(askEntry !== undefined, '1b 注册了 dsh_decision_ask')
check(answerEntry !== undefined, '1c 注册了 dsh_decision_answer')
check(typeof askEntry?.options?.when === 'function', '1d 提问带 when')
check(typeof answerEntry?.options?.when === 'function', '1e 回答带 when')

const inside = { agent: { session: { header: { cwd: library } } } }
const outside = { agent: { session: { header: { cwd: work } } } }
check(askEntry.options.when(outside) === true, '2a 库外看得到提问')
check(answerEntry.options.when(outside) === false, '2b 库外看不到回答')
check(askEntry.options.when(inside) === false, '2c 库内看不到提问（递归护栏）')
check(answerEntry.options.when(inside) === true, '2d 库内看得到回答')
check(askEntry.options.when({}) === true, '2e 没有 agent 时 when 不抛（按库外处理）')

check(configureCalls === 1, '3a 关掉自动表单（settings.configure 调用 1 次）', String(configureCalls))
check(effects.some((label) => typeof label === 'string' && label.includes('dsh_decision_ask')), '3b 提问注册挂在自己的 effect 上')
check(effects.some((label) => typeof label === 'string' && label.includes('capture')), '3d 捕获挂在 effect 上')
check(effects.some((label) => typeof label === 'string' && label.includes('dsh_decision_answer')), '3c 回答注册挂在自己的 effect 上')

let dirReady = false
try {
  dirReady = (await stat(library)).isDirectory()
} catch {
  dirReady = false
}
check(dirReady, '4a 服务端下发的记忆库目录已建好（决策会话 cwd）')
check(syncLibraryDir({ DSH_HOME: home }) === library, '4b 目录来源是 /health.dataDir', String(syncLibraryDir({ DSH_HOME: home })))
const cache = JSON.parse(await readFile(join(home, 'state', 'sg-mem', 'library-dir.json'), 'utf8'))
check(cache.path === library, '4c 目录写进了磁盘缓存（重启后谓词可用）', JSON.stringify(cache))

let disposeThrew = false
for (const dispose of disposers) {
  try {
    dispose()
  } catch {
    disposeThrew = true
  }
}
check(disposeThrew === false, '5a 卸载 disposer 全部不抛')

stub.close()
await rm(work, { recursive: true, force: true })

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) {
  console.log(failures.map((item) => `- ${item.name}${item.detail === undefined ? '' : ` (${item.detail})`}`).join('\n'))
  process.exitCode = 1
}
