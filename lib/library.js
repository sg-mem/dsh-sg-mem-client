/**
 * @module lib/library
 *
 * 记忆库骨架：目录、AGENTS.md、`.state` 路径。**不解析、不存储任何记忆条目** ——
 * 记忆的读写全部走后端服务（`sg-mem` REST）。这里只保证决策会话有一个像样的 cwd。
 *
 * 目录（与后端 `sg-mem/docs/design.md` §3 一致，后端启动时会把缺的补上）::
 *
 *     MEMORY.md  AGENTS.md
 *     memories/{preferences,entities,events,experiences}/  resources/  decisions/
 *     .state/（插件会话登记；后端向量缓存也在里面）
 */
import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 记忆员作业规范（首次建目录时写入；后端也会写同款，先到先得）。 */
export const AGENTS_MD = `# 记忆库 · 记忆员 / 决策员作业规范

你在**记忆库**会话里。这里的记忆既是资料也是证据：提问的 Agent 在另一条会话里等结论，
你只能通过 \`dsh_decision_answer\` 把结论交回去；记忆由服务落盘，**不要自己写任何文件**。

## 决策流程

1. 先查记忆：读 \`MEMORY.md\`，再用 \`memory_search\` 按问题里的关键词搜相关条目
   （偏好、实体事实、事件、经验、历史决策）。相关度高的条目优先 \`memory_read\` 读原文。
2. 再看问题：\`question\`、\`type\`（text / single / multi）、\`options\`、\`context\`、\`constraints\`。
   \`option\` 的 \`label\` 是唯一合法答案。
3. 记忆与本次 \`context\` 冲突时，**以本次 context 为准**，并在 \`rationale\` 里说明冲突。
4. 信息不够就明确说缺什么：\`status = "need_info"\`，把缺的项写进 \`missing\`。不要猜。
5. 分析完**必须**调用 \`dsh_decision_answer\`（status = "decided"），一次问题只有一次交付机会。

## 结论质量标准

- \`selected\` 必须逐字等于 \`options\` 里的 \`label\`（single 恰好 1 个，multi ≥ 1 个）。
- \`rationale\` 写清楚取舍：用了哪些记忆、哪些是推测、为什么放弃其它选项。
- \`rejected\` 逐项给出被否选项的真实理由，不要写「不合适」这种空话。
- \`confidence\` 取 0–1，表示结论经得起复核的程度。
- 用户可能在侧边栏插话；插话给出明确决定时**以用户为准**，并在 \`rationale\` 里注明。

## 边界

- 不要调用 \`dsh_decision_ask\`（记忆库会话里它不可见，递归提问会被挡住）。
- 不要自己创建 / 修改 \`decisions/\`、\`memories/\`、\`MEMORY.md\`：记忆与记录由服务落盘。
- 不要反问用户（记忆库会话的打开者可能不在）；缺料走 \`need_info\`。
`

/** `.state/.gitignore`：会话登记与向量缓存是本机私有状态。 */
export const STATE_GITIGNORE = `*
!.gitignore
`

/** 记忆库骨架子目录（决策会话的 cwd 至少要有一个可用目录）。 */
const SUBDIRS = [
  'memories/preferences',
  'memories/entities',
  'memories/events',
  'memories/experiences',
  'resources',
  'decisions',
  '.state'
]

/**
 * 保证骨架存在（只补缺，不覆盖用户资产）。
 * @param dir - 记忆库 canonical 路径。
 * @returns `{ dir, created }`，`created` 是本次新建的相对路径。
 */
export async function ensureLibrary(dir) {
  for (const sub of SUBDIRS) {
    await mkdir(join(dir, ...sub.split('/')), { recursive: true })
  }
  const created = []
  for (const [name, content] of [
    ['AGENTS.md', AGENTS_MD],
    ['.state/.gitignore', STATE_GITIGNORE]
  ]) {
    const file = join(dir, ...name.split('/'))
    if (await exists(file)) continue
    try {
      // `wx`：并发 ensure 时后到的一个会拿到 EEXIST，不算失败。
      await writeFile(file, content, { encoding: 'utf8', flag: 'wx' })
      created.push(name)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  return { dir, created }
}

/**
 * 单条决策记录的兜底落盘路径（仅服务不可达时用）。
 * @param dir - 记忆库路径。
 * @param id - 决策 id。
 * @returns 绝对路径。
 */
export function recordPathOf(dir, id) {
  return join(dir, 'decisions', `${id}.md`)
}

/**
 * 插件侧会话登记文件路径。
 * @param dir - 记忆库路径。
 * @returns 绝对路径。
 */
export function statePathOf(dir) {
  return join(dir, '.state', 'state.json')
}

/**
 * 文件是否存在。
 * @param file - 绝对路径。
 * @returns 是否存在。
 */
async function exists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}
