/**
 * @module lib/init
 *
 * `sg-mem init` 契约的宿主侧实现（D8）：生成 `<root>/.ag-mem/config.json` 与
 * `.ag-mem/.gitignore`（白名单）。
 *
 * 与 CLI `sg-mem-cli/src/init.mjs` **同一份契约、同一份产物**（模板与白名单逐字一致，
 * 由两边探针分别断言）。两个包不互相依赖，所以是两处实现、一份规格：
 * 规格见 `AiWork/客户端工作区配置.md` §2.2。
 *
 * 纪律：
 * - 幂等：不存在 → 写；一致 → `skip`；不同 → **不覆盖**，逐键列差异并 `warn`；
 * - `.gitignore` 是白名单（`*` / `!config.json` / `!.gitignore`），被手改过只告警；
 * - `force` 才覆盖 `config.json` 与 `.gitignore`；`config.local.json` 永不覆盖；
 * - **只在用户显式触发时写盘**（设置页按钮 / `sg-mem init`），运行期不自动写。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { LOCAL_FILE, WORKSPACE_DIR, WORKSPACE_FILE } from './workspace-config.js'

/** 团队共享配置模板（不含任何凭据）。 */
export const TEMPLATE_CONFIG = {
  project: { id: '' },
  capture: { enabled: true },
  recall: { enabled: true },
  soul: { enabled: true, layer: 'self' },
  skills: { enabled: true, limit: 3, budget_chars: 800 }
}

/** 私有层骨架（`withLocal` 才生成）。 */
export const TEMPLATE_LOCAL = {
  server: { url: '', api_key: '', space: '' }
}

/** `.gitignore` 白名单内容（与 CLI 逐字一致）。 */
export const GITIGNORE_TEXT = '# 本目录只提交 config.json；其余一律忽略（含 config.local.json、临时/缓存文件）\n*\n!config.json\n!.gitignore\n'

/**
 * 校验 `.gitignore` 文本是不是白名单。
 * @param text - 文件内容。
 * @returns 是否含 `*` 与 `!config.json` 两行。
 */
export function isWhitelist(text) {
  const lines = String(text).split(/\r?\n/u).map((line) => line.trim())
  return lines.includes('*') && lines.includes('!config.json')
}

/**
 * 逐键列出两棵对象的差异（只用于提示，不做深合并）。
 * @param expected - 期望值。
 * @param actual - 现状。
 * @param prefix - 键前缀。
 * @returns 差异行。
 */
export function diffKeys(expected, actual, prefix = '') {
  const rows = []
  const keys = new Set([...Object.keys(expected ?? {}), ...Object.keys(actual ?? {})])
  for (const key of keys) {
    const path = prefix === '' ? key : `${prefix}.${key}`
    const want = expected?.[key]
    const have = actual?.[key]
    const wantObject = want !== null && typeof want === 'object' && !Array.isArray(want)
    const haveObject = have !== null && typeof have === 'object' && !Array.isArray(have)
    if (wantObject || haveObject) {
      rows.push(...diffKeys(want ?? {}, have ?? {}, path))
      continue
    }
    if (JSON.stringify(want) !== JSON.stringify(have)) {
      rows.push(`${path}：模板 ${JSON.stringify(want)} / 现状 ${JSON.stringify(have)}`)
    }
  }
  return rows
}

/**
 * 初始化工作区配置。
 * @param options - `root` / `withLocal` / `force` / `dryRun`。
 * @returns `{ entries: Array<{file, action, detail?}>, exitCode }`。
 */
export function initWorkspace(options = {}) {
  const root = options.root ?? process.cwd()
  const withLocal = options.withLocal === true
  const force = options.force === true
  const dryRun = options.dryRun === true
  const dir = join(root, WORKSPACE_DIR)
  const entries = []
  let exitCode = 0

  const write = (file, text) => {
    if (!dryRun) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(file, text, 'utf8')
    }
    entries.push({ file, action: 'write' })
  }
  const read = (file) => {
    try {
      return readFileSync(file, 'utf8')
    } catch {
      return null
    }
  }

  const configPath = join(dir, WORKSPACE_FILE)
  const templateText = `${JSON.stringify(TEMPLATE_CONFIG, null, 2)}\n`
  const existingConfig = read(configPath)
  if (existingConfig === null || force) {
    write(configPath, templateText)
  } else {
    let parsed = null
    try {
      parsed = JSON.parse(existingConfig)
    } catch {
      parsed = undefined
    }
    const diff = parsed === undefined ? ['（文件不是合法 JSON）'] : diffKeys(TEMPLATE_CONFIG, parsed)
    if (diff.length === 0) {
      entries.push({ file: configPath, action: 'skip', detail: 'already ok' })
    } else {
      exitCode = 1
      entries.push({ file: configPath, action: 'warn', detail: diff.join('；') })
    }
  }

  const gitignorePath = join(dir, '.gitignore')
  const existingGitignore = read(gitignorePath)
  if (existingGitignore === null || force) {
    write(gitignorePath, GITIGNORE_TEXT)
  } else if (isWhitelist(existingGitignore)) {
    entries.push({ file: gitignorePath, action: 'skip', detail: 'already ok' })
  } else {
    exitCode = 1
    entries.push({
      file: gitignorePath,
      action: 'warn',
      detail: '不是白名单（需要 "*" 与 "!config.json"），config.local.json 可能被提交；'
        + `内容应改为：\n${GITIGNORE_TEXT.trimEnd()}`
    })
  }

  if (withLocal) {
    const localPath = join(dir, LOCAL_FILE)
    if (read(localPath) === null) {
      write(localPath, `${JSON.stringify(TEMPLATE_LOCAL, null, 2)}\n`)
    } else {
      entries.push({ file: localPath, action: 'skip', detail: 'already ok（私有层永不覆盖）' })
    }
  }
  return { entries, exitCode }
}
