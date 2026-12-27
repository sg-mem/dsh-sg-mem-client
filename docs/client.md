# sg-mem DSH 客户端：工具与实现（v0.10 · 契约 0.6.0）

> 本文只讲 **DSH 侧**（本仓库根：`index.js` / `client.js` / `lib/`）：注册哪些工具、
> 每个工具怎么工作、鉴权与空间怎么选、错误怎么翻、会话开始怎么召回、设置页有哪些字段、探针怎么验。
> 后端契约以 `sg-mem-server/docs/client-api.md` 为准；服务端布局见 `server.md`。

## 0. 定位

本仓库只做 **DSH 客户端**；记忆服务（Python，唯一写入者）在仓库 `sg-mem-server`。

v0.3 起是**纯薄客户端**，v0.4 补齐 0.6.0 契约里客户端侧的能力（人物画像、会话开始召回）：

- 记忆的读写、检索、召回、共享、画像全部走后端 REST（`/api/v1/*`）；
- `ask` 只是把问题转给服务端决策接口，**本地不再开决策会话**、不再有待答表/兜底写盘；
- 客户端自身不写任何记忆文件（也不再需要本地记忆库目录）；
- 召回在服务端做（recall 请求不现场调 LLM；服务器 agent 在后台把工作区记忆整理成召回内容）；客户端把三块结果分别注入会话（技能摘要由客户端按预算拼成）。

```
宿主会话 ──► memory_* / ask ──REST──► sg-mem 服务（API key + 空间）
宿主会话 ──► 会话开始召回 ──REST──► POST /api/v1/memory/recall（记忆）
                               ├─► POST /api/v1/memory/soul（人物画像）
                               └─► POST /api/v1/skills/search|list（技能摘要）
                               └─► 三块各自作为独立 user 上下文注入
宿主会话 ──► 对话自动捕获 ──────────► POST /api/v1/capture
```

## 1. 工具清单

### 1.1 记忆工具（12 个，全部会话可见）

| 工具 | REST 映射 | 入参 | 输出（要点） |
| --- | --- | --- | --- |
| `memory_write` | `POST /api/v1/memory/write` | `type`、`title`、`content?`、`tags?`、`links?`、`source?`、`confidence?`、`id?`、`overwrite?`、`layer?`、`server?`、`pwd?`、`project_id?` | `{ok,uri,path,layer,author,created,overwritten,spaceId}` |
| `memory_read` | `POST /api/v1/memory/read` | `uri` | 条目全文 + `layer/author/authorName/copiedFrom/derived/reviewStatus/readOnly/server/pwd/projectId/spaceId` |
| `memory_edit` | `POST /api/v1/memory/edit` | `uri`、`old`、`new`、`replaceAll?` | `{ok,uri,replacements,spaceId}` |
| `memory_search` | `POST /api/v1/memory/search` | `query`、`type?`、`tags?`、`limit?` | `{ok,results[],mode,total,note?,spaceId}` |
| `memory_list` | `POST /api/v1/memory/list` | `type?`、`layer?`、`author?`、`limit?`、`offset?` | `{ok,total,offset,entries[],counts,overview,spaceId}` |
| `memory_forget` | `POST /api/v1/memory/forget` | `uri`、`confirm:true` | `{ok,uri,spaceId}` |
| `memory_overview` | `POST /api/v1/memory/overview` | 无 | `{ok,content,spaceId}` |
| `memory_share` | `POST /api/v1/memory/share` | `uri`（个人层） | `{ok,uri,source,id,spaceId}` |
| `memory_recall` | `POST /api/v1/memory/recall` | `query?`、`context?`、`server?`、`pwd?`、`project_id?`、`scopeMode?`、`limit?`、`maxChars?`、`type?`、`layer?` | `{ok,mode,query,total,count,entries[],text,truncated,fallback,scope,soul:null,note?,spaceId}` |
| `memory_reflect` | `POST /api/v1/memory/reflect` | `question`、`limit?`、`type?` | `{ok,mode,answer,evidence[],note?,model?,searchMode?,spaceId}` |
| `memory_soul` | `POST /api/v1/memory/soul` | `layer?`（`self` 默认 / `space`） | `{ok,soul:{exists,layer,content,updated,charCount},spaceId}` |
| `memory_soul_write` | `POST /api/v1/memory/soul/write` | `content`、`layer?` | `{ok,merged,exists,layer,charCount,updated,model,spaceId}` |

- 参数与后端契约**逐字一致**，不在插件里改名、不加工语义；例外是 `memory_recall` 只暴露记忆相关参数，
  并固定关掉画像/技能（见下）。
- `memory_write` 的 `server/pwd/project_id` 是**作用域**（落 front-matter）：带上之后才能被对应
  作用域的 `memory_recall` 精确召回；不带的条目是全局记忆，只参与兜底召回。
  模型没给 `project_id` 时自动补配置里的顶级 `project.id`（其次插件 `projectId`）；两者都空时
  改发 `project_hint`（git 身份原文），由服务端推导并回显。`memory_recall` 同理，另外自动补
  `pwd`（**工作区根**，不在工作区不发）与 `server`（`machine.id`，缺省主机名）。
- `memory_write` 的 `id` 是可选的自定义文件名（可中文/空格，服务端会做安全校验）；省略时由 `title` 生成文件名，同类型重名自动加 `-2`/`-3`。
- `memory_recall` 不调 LLM（会话开始召回）；`memory_reflect` 才用服务端 agent，
  未启用时降级为 `mode:"retrieval"` + `note`（不算错误）。
- 人物画像是**静态性格/语气/默认偏好**，不是记忆条目：不参与检索、蒸馏、捕获与 `MEMORY.md`，
  `search/list/overview` 里不会出现；`memory_soul_write` 会消耗服务端 LLM（由 agent 合并）。
- `memory_recall` **只召回记忆**：插件固定 `includeSoul:false`、`includeSkills:false`，不返回人物画像与
  技能摘要；画像用 `memory_soul`，技能用 `skill_*`。会话开始的三块独立注入见 §4。
- 错误统一转成 `{ok:false, message}`，message 是可读原因（见 §2.3）。
- 返回前统一 `compactJson`（去掉 `undefined`），否则宿主按 `value is not lossless JSON` 拒收。
- 都不声明 `isConcurrencySafe`。

### 1.2 技能工具（3 个）

| 工具 | REST 映射 | 入参 | 输出（要点） |
| --- | --- | --- | --- |
| `skill_search` | `POST /api/v1/skills/search` | `query`、`layer?`（all/self/space）、`tags?`、`limit?` | `{ok,mode,total,results[{name,layer,title,description,tags,version,score,snippet}],spaceId}` |
| `skill_read` | `POST /api/v1/skills/read` | `name`、`layer?`（省略 self 优先） | `{ok,skill{name,layer,title,description,tags,version,publishedAt,content,evidence[]},spaceId}` |
| `skill_list` | `POST /api/v1/skills/list` | `layer?`、`limit?`、`offset?`、`tag?` | `{ok,skills[],total,spaceId}` |

- 只返回**已发布**技能；`all`（默认）= 本人 `self` + 团队 `space`，同名跨层各出一条，用 `layer` 区分。
- 未发布/无权看返回 404（`skill_not_found`），版本文件校验失败返回 409（`skill_corrupted`）。
- 与记忆工具共用连接组、鉴权、空间断言与错误映射；不声明 `when`。

### 1.3 通用 `ask`（服务器端决策）

| 项 | 说明 |
| --- | --- |
| 可见性 | 全部会话 |
| 入参 | `question`（必填）、`options?`（字符串或 `{label,description}` 数组）、`context?`、`timeout?` |
| REST | `POST /api/v1/decision/solve` |
| 输出 | `{ok, status:"decided"/"undecided", question, selected?, answer?, rationale?, confidence?, evidence[], model?, searchMode?, spaceId}` |

- 服务端先检索记忆证据，再让服务器 agent 的 LLM 选一个标签；**只返回结论，不写决策档案**
  （需要留档走后台 `POST /admin/api/decision/solve`）。
- 服务器 agent 未启用 / 未配 LLM → `ok:false` + `message` + `note`，不抛。
- 不再有 `dsh_decision_ask` / `dsh_decision_answer`、决策会话、待答表、超时 `pending` 语义。

## 2. 鉴权、空间与错误

### 2.1 API key

`Authorization: Bearer sgm_<key_id>_<secret>`。key 在后台「我的密钥」创建，创建时授权空间；
插件设置页与 `.ag-mem/config.json` 都只存这个 key。

### 2.2 空间

`X-SG-MEM-Space` 由插件按顺序取：

```
工作区 server.space > 全局 server.space > 插件设置 spaceId > 空
```

值可写**空间 name 或标题**或 `sp_...` 空间 ID。写名称时，客户端先带同一个密钥请求 `GET /api/v1/spaces`，
按 `name`（其次 `id`）解析成空间 ID 并按 url+key+名称缓存；找不到或有多个同名空间时报错（提示可用名称或改用 ID）。
以 `sp_` 开头的值按空间 ID 处理，不再查名称。
为空时交给服务端推导（密钥只授权 1 个空间 → 直接用；多个 → `400 space_required`）。
请求头 `X-SG-MEM-Space` 始终发解析后的空间 ID；响应里的 `spaceId` 必须与它一致，
否则客户端直接报「空间不符」（防配置写错落错库）。不接受请求体指定空间。

### 2.3 错误映射（`lib/proxy.js`）

| 情况 | 工具结果 / 错误文本 |
| --- | --- |
| 连接失败 / 超时 | `记忆服务不可达（<url>）：先启动 sg-mem 服务。`（超时加「（请求超时）」） |
| 401 | `记忆服务拒绝访问（401）：API 密钥缺失、无效、过期或已撤销…` |
| 400 `space_required` | 提示去设置/配置文件填空间名或 ID |
| 404 `space_not_found` | `空间不可用（404）：不存在、未授权或已进回收站` |
| 409 `space_not_writable` | `空间当前不可写（409）：归档/迁移中` |
| 403 | 原样带服务端 `message`（只读 key 写入 / reader 写 / 改他人 self / 删决策等） |
| 400 业务拒绝 | 透传后端 `message`（同名已存在、`old` 未命中、`confirm` 缺失等） |
| 空间不符 | `空间不符：请求指定 X，服务端实际落在 Y` |

## 3. 配置层（全局 + 工作区两层 + 私有层）

三层文件，同一 schema，后者覆盖前者（规格见 `AiWork/客户端全局配置.md`、`AiWork/客户端工作区配置.md`）：

```
${XDG_CONFIG_HOME:-~/.config}/sg-mem-client/config.json   全局
<root>/.ag-mem/config.json                                工作区（可提交）
<root>/.ag-mem/config.local.json                          私有层（不提交，连接/凭据只放这里）
```

| 字段 | 层 | 说明 |
| --- | --- | --- |
| `enabled` | 全部 | 总开关：`false` = 该目录退出记忆（召回/捕获），**工具仍可用** |
| `server.url` | 全局 / 私有层 | 服务地址；**连接组的锚点**（见下） |
| `server.api_key` | 全局 / 私有层 | API 密钥；只在同一层里有 `server.url` 时生效 |
| `server.space` | 全局 / 私有层 | 空间 name、标题或 `sp_...` ID；留空 = 服务端按密钥唯一授权推导 |
| `project.id` | 全部 | **作用域**（写/召回/检索/捕获共用），顶层键；留空时服务端按 git 身份推导 |
| `machine.id` | 全部 | **本机**标识，落 `server` 作用域；留空 = `os.hostname()` |
| `capture.enabled` | 全部 | 本范围是否参与对话自动捕获 |
| `recall.enabled` | 全部 | 本范围是否在会话开始时自动召回并注入记忆 |
| `recall.query_prompt` | 全部 | 召回检索词模板，渲染成 `query`（见 §4） |
| `recall.scope_mode` | 全部 | 召回组织策略三档：`workspace` / `mixed`（默认）/ `full` |
| `soul.enabled` / `soul.layer` | 全部 | 画像是否在会话开始时独立注入与层（`self`/`space`） |
| `skills.enabled` / `skills.limit` / `skills.budget_chars` | 全部 | 是否在会话开始时独立注入已发布技能摘要（默认 true）、条数 1–10（默认 3）、预算 100–2000（默认 800）；条数/预算在客户端拼摘要时生效 |

纪律：

- **连接整组选择（D10）**：`server.url` / `server.api_key` / `server.space` 是一个原子组。
  取**最具体的、含 `server.url` 的那一层**整组值，缺的键取空（地址缺 = 默认地址、
  密钥缺 = 不发鉴权、空间缺 = 服务端推导），**绝不逐字段向更宽的层回落**。
  所以「全局 A 服务器 + 工作区只写 `server.url=B`」的结果是「B + 无密钥」，而不是
  「B + A 的密钥」；只写 `server.api_key`/`server.space` 却没有 `server.url` 的层会被忽略并告警。
  想连另一台服务器，工作区把 `server.url`、`server.api_key`、`server.space` 一起写上。
- **零兼容**：`token`/`user_token`/`space_id`/`spaceId`/`user_id`、`version`、`recall.project_id`
  一律不认，出现即进告警；不读旧目录 `~/.config/sg-mem/`。
- **可提交文件不决定"发去哪"**：`.ag-mem/config.json` 里的 `server.*` 剥离 + 告警（W1）。
- **工作区根**：`config.json` 或 `config.local.json` 任一存在即算根；`$HOME` / `/` 永不作为根。
- **`.ag-mem/.gitignore`** 是白名单（`*` / `!config.json` / `!.gitignore`），由 `sg-mem init`
  生成；插件运行期**只校验不写盘**，缺失或被人改过只告警（D8）。
- 文件按「路径 + mtime」缓存；改完下一次工具调用 / 捕获 / 召回自动生效。
- 未知键、类型错、坏 JSON 都不让整份配置失效，统一汇总进 `notes`（每个会话首次召回时 warn 一次）。

## 4. 会话开始召回（`lib/recall.js`）

会话开始时**分别独立地**拉三块上下文，块之间互不影响，都按「每个顶层会话只跑一次」执行：

- **时机**：每个顶层会话的**第一轮第一步**（`agent/pre-step` waterfall，`step === 1`）。
  子代理会话（`header.origin === 'subagent'`）、空轮次、被拒绝的步骤都不注入；
  同一会话只注入一次（进程内按会话 id 去重；resume/重启后重新注入一次）。
- **三块请求 / 注入**（三块并行，顺序固定为记忆 / 画像 / 技能；空块不产生消息）：

  | 块 | 请求 | 开关（工作区 > 插件） | 消息来源 |
  | --- | --- | --- | --- |
  | 记忆 | `POST /api/v1/memory/recall`，固定 `includeSoul:false`、`includeSkills:false` | `recall.enabled` > `recallEnabled` | `sg-mem-recall`、`form:'recall'` |
  | 人物画像 | `POST /api/v1/memory/soul`，`{layer}` 取 `soul.layer` | `soul.enabled` > `soulEnabled` | `sg-mem-soul`、`form:'instructions'` |
  | 技能摘要 | 有检索词 `POST /api/v1/skills/search`，否则 `POST /api/v1/skills/list` | `skills.enabled` > `skillsEnabled` | `sg-mem-skill`、`form:'instructions'` |

  总开关 `enabled:false` 时三块都跳过（工具仍可用）；每个开关都在**调用时**现读。
  记忆注入正文按三章节组装（顺序固定）：`本工作区/本项目记忆` → `本机记忆` → `用户记忆（非本项目的）`；空章节省略。
  若服务端返回 `mode:"curated"`（核心特色：服务器 agent 整理的分层工作区召回内容，无 `sections/entries`，正文在 `text`，
  按 `session_user_prompt` 可含 `## 会话相关` / `## 项目相关` / `## 电脑/服务器/机器级` / `## 用户级`），
  客户端直接使用 `text` 并采用整理内容专属前缀；无整理物/过期时服务端回退上面的条目路径（`sections/entries/text`）。

- **记忆请求体**（硬规则：**每个 recall 都必须有可解析的 `project_id`**）：
  - 有显式 `project.id`：带 `project_id`（+ `pwd` 若能定位项目根）；
  - 无显式 id 但在项目根内（`.ag-mem` 或 git root，向上查找）：带 `pwd=<项目根>` + `project_hint`（`git_remote`/`git_dir` 原文），由服务端推导 `project_id`（D6）；
  - 确认不在任何工作区（无项目根 / home / 根目录）：带 `project_id="global"`，不发裸 server-only recall；
  - `server` = `machine.id`（缺省主机名）；`query` = `recall.query_prompt` 渲染结果（D7）；`context` = 会话标题；
  - `session_user_prompt` = 本轮用户消息**全文**（不截断；为空不发），用于服务端整理时的「会话相关」层；
  - `limit/maxChars` 用默认预算（8 条 / 3000 字符）；
  - `scopeMode` = `recall.scope_mode`（默认 `mixed`）：`workspace` 只本工作区 /
    `mixed` 本工作区 + 少量本机与用户级 / `full` 三层取满；三档都不含其他工作区、其他机器的条目。
- **技能摘要**：检索词取上面渲染的 `query`（为空时用会话标题）；没有检索词就按最近更新列表取。
  先取 `max(10, skills.limit*2)` 条，同名 self 优先去重后取 `skills.limit` 条（默认 3），
  再按 `skills.budget_chars`（默认 800）拼成 `## 可用技能（N 个；需要时用 skill_read 读取正文）`
  摘要；只给标题/层/名称/用途，正文按需用 `skill_read` 读取。
- **降级**：三块各自 `try/catch`，失败只 `console.warn`（首次必报，之后 60s 节流，文案区分
  记忆召回 / 人物画像注入 / 技能摘要注入），其余块照常注入，本轮照常进入。
- **关闭**：插件 `recallEnabled` / `soulEnabled` / `skillsEnabled`；工作区 `recall.enabled` /
  `soul.enabled` / `skills.enabled`；总开关 `enabled:false`。开关在**调用时判定**，
  关→开不用重启宿主（D2）。
- **召回信息投影与视图**：宿主通过软依赖 `sessionProjections` 注册只读投影
  `sgMemRecall`（`lib/recall-projection.js`），按 `user/message` 事件的
  `source.kind`（`sg-mem-recall` / `sg-mem-soul` / `sg-mem-skill`）把三类注入原文连同
  `seq` / `time` 折进状态（不写日志、不重新请求服务端；`wire.summary:false`，正文不进会话
  列表 summary）。浏览器会话 tab「召回信息」用标准 `useProjection('sgMemRecall')` 只读展示
  **组装后实际注入的结果**：按记忆 / 人物画像 / 技能摘要分块，标出未注入的块、空态与“宿主
  尚未注册”等待态。投影使用恒等 `{ parse }` schema（不引入 zod 依赖）。
- **召回诊断（开关 + API 请求/返回）**：`messagesFor` 每次尝试都把**本会话生效的开关快照**
  （总开关、三块开关的 applied 值、`recall.scope_mode`、检索词模板、画像层、技能条数/预算、
  项目根/cwd/项目标识/本机标识、配置来源与告警）和**各块 API 请求/返回**（`proxy.request`
  的 `trace` 回调：方法、路径、请求体、HTTP 状态、响应体或错误、耗时；不含 Authorization 头）
  交给 `onDiagnostics`，`index.js` 存进 `lib/recall-diagnostics.js` 的进程内 LRU（默认 50 个
  会话，同会话覆盖为最近一次尝试）。`POST /api/sg-mem/recall-info`（`connection.fetch`，
  owner peer）按 `sessionId` 返回诊断；**只在内存**，宿主重启或旧会话没有记录时不落盘、不写
  会话日志。浏览器视图据此展示「生效开关」「API 请求与返回」两段，跨标签/重启后缺失时给出
  说明并仍显示会话日志里的组装结果。总开关关闭或三块全关也会上报诊断（`skipped` 为
  `master-off` / `all-blocks-off`、`requests:[]`）。

## 5. 对话自动捕获（`lib/capture.js`）

- 订阅 `session/event`，在 `turn/end` 聚合本轮真实 user/assistant 文本与元数据 → `POST /api/v1/capture`；
- 元数据：`agent`（`session.header.agentPreset` → `name`，`origin` → `kind`，`parentSession`、`delegationDepth`）、
  `client`（名称/版本/平台/主机名）、`occurredAt`、`sessionCreatedAt`、`turnMeta`
  （`step/start` 计步数、`turn/end.reason`、耗时、`assistant/message.usage` 汇总、`interrupted`）、
  `model`（`message.source.provider/model`）、消息 `id/seq/time`；服务端落
  `captures/<server>/<YYYY>/<MM>/<DD>/<agent>/<session>.jsonl` + `.meta.json`；
- 冷启动保护（只捕获插件启动后的事件）、跳过插件注入的 user 消息（含本插件注入的召回上下文）、
  空轮次不上报；
- 工作区 `capture.enabled:false` 时该目录不上报；
- 上报失败只 warn（60s 节流），不阻断会话；脱敏在服务端做。

## 6. 两个面板 + 会话视图（`client.js`）

插件有两个面板和一个会话视图，分工不同：

| 面板 | 入口 | 管什么 | 写哪 |
| --- | --- | --- | --- |
| 全局面板 | 侧栏图标「简单记忆」（主列页面）+ 设置 → 简单记忆 | 连接（面板层）、默认项目/本机标识、捕获/记忆召回/画像/技能开关、召回策略、测试连接 | profile 里的插件 Config（`.volatile()`，保存即生效） |
| 工作区面板 | 右侧栏（指南里的「简单记忆 · 工作区」tab） | **只处理当前会话的工作区**：行为开关、连接组、`.gitignore`/来源/告警、初始化 | `.ag-mem/config.json`（行为/作用域）与 `.ag-mem/config.local.json`（连接/凭据，0o600） |
| 召回信息视图 | 会话 tab 行「召回信息」（`conversation.view`，`order:50`，不是右侧栏） | 三段只读展示：本会话生效开关；各块 API 请求/返回；组装后实际注入的三类上下文原文（含注入时间与日志序号，标出未注入的块） | 无（只读；组装结果来自宿主投影 `sgMemRecall`，开关/API 明细来自宿主内存诊断 `sg-mem/recall-info`） |

工作区面板的连接字段只写私有层；可提交文件写 `server.*` 会被宿主路由直接拒绝。
读路径仍按「连接整组选择」（D10）执行，面板只是把同一个规则显示/落盘。

### 6.1 全局面板

行 id 仍为 `decision`（`configForms.get('decision')` 必须逐字匹配）。

| 字段 | 控件 | 默认 | 说明 |
| --- | --- | --- | --- |
| 服务地址 | 文本框 | `http://127.0.0.1:31799` | REST 根 |
| API 密钥 | 密码框 | 空 | `Authorization: Bearer` |
| 空间名/标题 | 文本框 | 空 | 填空间 name 或标题（也支持 `sp_...` ID）；多空间密钥必填；客户端解析成 ID 后发 `X-SG-MEM-Space` |
| 默认项目标识 | 文本框 | 空 | `project_id` 作用域；留空 = 服务端按 git 身份推导 |
| 本机标识 | 文本框 | 空 | `machine.id` 作用域（`server`）；留空 = 主机名 |
| 对话自动捕获 | 开关 | 开 | 保存即生效（每次上报现读） |
| 会话开始自动召回记忆 | 开关 | 开 | 保存即生效（每次记忆召回现读） |
| 会话开始注入人物画像 | 开关 | 开 | 保存即生效（每次画像注入现读） |
| 会话开始注入可用技能摘要 | 开关 | 开 | 保存即生效（每次技能摘要注入现读） |
| 召回组织策略 | 下拉（三档） | `mixed` | 只本工作区 / 本工作区 + 少量本机与用户级 / 三层取满；选中即保存 |
| 测试连接 | 按钮 | — | 宿主 `POST /api/sg-mem/workspace` `action:test`（由宿主进程发 `GET /health` + `GET /api/v1/spaces`（空间名先解析成 ID）+ `GET /api/v1/space`），显示版本 / 空间 / 用户 / 角色 / 记忆范围；空间名写错时列出当前密钥可用的空间。浏览器不直连记忆服务：页面是 https 时直连 `http://<内网IP>` 会被混合内容策略拦掉 |
| 项目目录 | 文本框 | 空 | 空 = dsh 进程目录；填项目根可查看该项目的 `.ag-mem` |
| 读取配置 | 按钮 | — | 宿主 `POST /api/sg-mem/workspace` `action:status`：生效层 / 告警 / 白名单 / 作用域解析 |
| 初始化本项目 | 按钮 | — | 同路由 `action:init`：幂等生成 `.ag-mem/config.json` + `.gitignore` 白名单 |

保存走 `ctx.configForms.get('decision').set(字段, 值)` → `settings.mutate`；字段全是
`.volatile()`，保存即生效，不用重启 dsh。

### 6.2 工作区面板（右侧栏 tab）

- 注册：`ctx.inject(['sidebarRightTabs'], …)` → `tabs.register({ id, kind: 'sg-mem-workspace', guide })`，
  body 注册到 `sidebar.right.pane.tab`（key = tab id）；宿主没有右侧栏服务时只保留全局面板。
- 打开：右侧栏「+」→ 指南里的「简单记忆 · 工作区」（`guide` 条目，`order: 60`）。
- **只处理当前工作区**：面板从 tab props 拿 `sessionId`，由宿主解析会话 cwd 向上找最近的 `.ag-mem`；
  没有下拉、没有手填目录。定位不到时明确报错，绝不猜目录或回落到进程 cwd。
- 字段：行为（`enabled` / `capture.enabled` / `recall.enabled` / `recall.scope_mode` /
  `recall.query_prompt` / `soul.*` / `skills.*` / `project.id` / `machine.id`）、连接（`server.url` / `api_key` / `space`）。
  每行独立保存；密钥不回显，留空 = 不改，可显式「清除密钥」。
- 行为/作用域字段保存走 `target:'auto'`（连接字段仍只写 `local`）：先看两层里哪些已存在该键，
  **已存在的层都更新**（只有 `config.local.json` 有就更新 local；两层都有就一起更新），都没有才写
  `config.json`；清空（空字符串）或 `unset` 会从 `config.json` 与 `config.local.json` 两层同时删除该键，
  这样 `local` 的旧覆盖不会把「清空」后的值重新顶回来。
- 私有层没有真正的连接值（没有 `.ag-mem/config.local.json`、文件里只有行为开关，或只是
  `init --with-local` 的空骨架）时，连接区**不展示** url/密钥/空间输入框，改为只读展示当前**生效的
  连接配置**（来源 / 服务地址 / 密钥打码值 / 空间），并提供「新建本地连接」按钮；点了才展开输入框。
  生效值按连接组整组取：有文件层连接组用它（不跨层拼），否则用全局面板配置。
- 私有层有连接值时，连接区展示输入框和「清理连接配置」按钮：宿主执行 `action:clear-connection`，
  删掉 `config.local.json` 的整个 `server` 段（地址/密钥/空间），保留其它行为字段；文件里只剩
  `server` 时直接删掉这个空文件，之后连接回落到全局/面板配置。
- 保存响应里的 `warnings` 会显示在面板上（例如半套连接组）。
- 有告警或 `.gitignore` 白名单缺失/被改坏时，告警卡片底部出现「一键修复」按钮：宿主执行
  `action:repair` —— 删除废弃/未知键与类型不合法的已知字段（`version` / `memory` /
  `server.token` 等；能等价搬迁的 `server.token → server.api_key`、`recall.project_id → project.id`
  顺手迁）、把 `config.json` 里的 `server.*` 整组迁到 `config.local.json`（本地层已有连接组则保留、
  不覆盖）、补齐 `.gitignore` 白名单；只改当前工作区，结果逐项列在面板上，仍需人工处理的告警继续显示。

### 6.3 会话视图「召回信息」

- 注册：`ctx.slots.inject('conversation.view', …)`，`id: 'sg-mem-recall'`、`order: 50`、
  `label` 走 `recallTabTitle`（「召回信息」）；它是会话 tab 行里的一页，不是右侧栏 tab。
  tab 行宽度不够时按既有预算先收进「…」菜单。
- 三段内容（自上而下）：
  1. **生效开关（本会话）**：总开关、记忆/人物画像/技能三块的实际生效值（`applied`，总开关
     关闭时三块都显示关并给说明）、召回策略、检索词模板、画像层、技能条数/预算、项目根、工作
     目录、项目标识、本机标识、配置来源、配置告警。数据来自 `POST /api/sg-mem/recall-info`
     的宿主内存诊断（按标准 props 的 `sessionId` 取）；组件在 `sessionId` 或已注入条数变化时
     重新读取，所以新注入完成后会自动刷新；页面顶部还有「刷新开关与请求明细」按钮可手动重读
     （例如总开关关闭时不会新增注入消息）。
  2. **API 请求与返回**：`memory` / `soul` / `skills` 三块中实际发起的请求，按固定顺序展示
     方法 + 路径 + HTTP 状态 + 耗时，请求体与响应体 JSON（有错误时显示错误；响应体按
     20,000 字符截断并提示总长度）。总开关关闭或三块全关时显示跳过原因，不发请求。
  3. **组装结果（实际注入）**：从宿主投影 `useProjection('sgMemRecall')` 读会话日志折出的
     三类消息，按记忆/画像/技能分块，显示注入时间、日志 `#seq`、字符数与原文
     （`white-space: pre-wrap`，不渲染 Markdown，避免丢失原文）；未注入的块集中列在末尾。
     投影未注册/未到达时显示等待态并提示重启 dsh；空会话显示空态。
- 诊断缺失时（宿主重启、旧版本会话、接口不可用/缺少 `sessionId`）：显示对应说明，仍展示会话
  日志里的组装结果；诊断接口是 `connection.fetch` 上的同源 POST，只放行 owner peer。
- 诊断只在内存（不落盘、不写会话日志）；API 明细分宿主内存 LRU 保留最近 50 个会话，同一会话
  再次召回注入时覆盖为最近一次尝试。清单里不含 Authorization 头/密钥。
- 样式：只使用 `--dsw-alias-*` 主题 token；容器沿用 `.sgm-page`，不引入新依赖。

### 6.4 浏览器 ↔ 宿主接口（`lib/workspace-api.js` + `lib/recall-diagnostics.js`）

浏览器只有同源 `fetch`，读写本地 `.ag-mem/*` 必须由宿主做。用 DSH 的通用精确路由
（`ctx.connection.fetch.register`，参考 `dsh-plugin-market`），不引入 Typert 代码生成：

```text
POST /api/sg-mem/workspace
{"action":"status","root":"<项目根>"}          → { ok, root, found, paths, sources, notes, gitignore,
                                                   values, connection, localServer, scope, serverScope? }
{"action":"status","sessionId":"<会话>"}        → 同上（宿主用会话 cwd 定位工作区）
{"action":"init","root":"...","withLocal":false,"force":false}
                                               → { ok, init:{entries,exitCode}, status }
{"action":"repair","root":"..."}               → { ok, repair:{changes,files}, status }
{"action":"clear-connection","root":"..."}      → { ok, clear:{file,cleared,deleted}, status }
{"action":"write","root":"...","target":"config|local|auto",
 "values":{"capture.enabled":false},"unset":[]} → { ok, write:{file,files?,target,wrote,removed,warnings}, status }
{"action":"workspaces"}                          → { ok, workspaces:[{id,path,title}], note? }
{"action":"reveal","root":"..."}                 → { ok, apiKey, source }（显式点小眼睛才回明文）
{"action":"test","url":"...","apiKey":"...","space":"..."}
                                               → { ok, step, version?, space?, spaceId?, message? }

POST /api/sg-mem/recall-info
{"sessionId":"<会话>"}                         → { ok, sessionId, diagnostics: null | {
                                                   sessionId, at, skipped, switches, requests, storedAt } }
```

- `recall-info` 只读 `lib/recall-diagnostics.js` 的进程内存储（最近一次召回尝试），不触发召回、
  不落盘；缺 `sessionId` 回 400，没有记录时 `diagnostics:null`。`switches` 的结构见探针与
  `lib/recall.js`：`enabled`、三块配置/`applied`、`recallScopeMode`、`recallQueryPrompt`、
  `soulLayer`、`skillsLimit`、`skillsBudgetChars`、`cwd`、`projectRoot`、`projectId`、
  `machineId`、`configSources`、`warnings`；`requests[]` 每项带 `kind`（memory/soul/skills）与
  `proxy.request` trace 的 `path`/`method`/`requestBody`/`status`/`response`/`responseText?`/
  `error`/`durationMs`/`at`。

- `connection` 是本次生效的**连接组**：`{ source, path, baseURL, hasApiKey, apiKey(打码), spaceId }`，
  `null` = 没有文件层连接组（用面板配置）；密钥只回打码值，不回明文；
- `values` 是合并后的非连接字段（面板回填用）；
- `localServer` 是 `{ configured, hasApiKey }`：私有层是否有真正的连接值（空串/空骨架不算），
  面板据此决定是否默认展示连接输入框；密钥只回"有没有"，不回明文；
- `clear-connection` 只删私有层的 `server` 段，坏 JSON/顶层非对象拒绝且不改文件；文件里没有其它字段时
  连 `config.local.json` 一起删除（`deleted:true`），没有可清理内容时幂等返回 `cleared:false`；
- `repair` 也是**显式写盘**（只由「一键修复」触发）：顶层 JSON 不是对象/坏 JSON/体积超限时拒绝并
  报错、不改文件；只处理当前工作区的 `.ag-mem` 两层与 `.gitignore`，不碰全局配置；
  `changes` 只列「改了什么」（不含密钥值），`files` 是实际改写的文件；私有层仍写 0o600；
- `write` 是**显式写盘**：只由面板「保存」触发；原子写（临时文件 + rename）、
  `config.local.json` 写 0o600、保留文件里的未知键、`.ag-mem` 不存在时拒绝（先 init）、
  连接字段只允许写 `local`；半套连接组允许落盘但回 `warnings`；
  `target:'auto'` 用于行为/作用域字段：只在该键已存在的层写入（都没有写 config），空字符串与
  `unset` 从两层同时删除；返回 `write.files`（实际改写的文件）与去重后的 `wrote/removed`；
- `test` 由**宿主进程**发请求（`url`/`apiKey`/`space` 是面板当前输入，空用默认值）；返回 `ok`、`step`
  （`url` / `health` / `space` / `done`）、`version`、`space`、`spaceId`、`message`。页面是 https 时
  浏览器直连 `http://<内网IP>:31799` 会被混合内容策略拦掉（Firefox 报 `NetworkError`），所以探测放宿主侧；
- 只放行 owner peer（浏览器会话），与其余 `/api` 路由同一套信任与鉴权；
- `status` 顺带调 `POST /api/v1/scope` 拿服务端推导结果（失败只写 `serverScopeError`，不影响状态）；
- **写入边界**：记忆数据只有服务端写；`.ag-mem/*` 是客户端自己的配置，由这个路由在用户
  点按钮时写，运行期不自动写。

## 7. 配置字段（`index.js` Config）

全部是**全局**字段（项目级覆盖写在 `.ag-mem/config.json`）：

| 字段 | 默认 | volatile |
| --- | --- | --- |
| `serverURL` | `http://127.0.0.1:31799` | ✓ |
| `apiKey` | `''` | ✓ |
| `spaceId` | `''` | ✓ |
| `captureEnabled` | `true` | ✓（每次上报现读，改后立即生效） |
| `recallEnabled` | `true` | ✓（每次记忆召回现读，改后立即生效） |
| `soulEnabled` | `true` | ✓（每次画像注入现读，改后立即生效） |
| `recallScopeMode` | `'mixed'` | ✓（三档组织策略，非法值按 mixed 处理） |
| `projectId` | `''` | ✓（留空 = 服务端按 git 身份推导） |
| `machineId` | `''` | ✓（留空 = `os.hostname()`） |
| `skillsEnabled` | `true` | ✓（每次技能摘要注入现读；工作区 `skills.enabled` 覆盖） |

## 8. 与 v0.2 的差异（迁移说明）

- 鉴权：`user_id` + `user_token` → API key（`sgm_...`）+ 空间（`sp_...`）；
- 路径：`/api/memory/*`、`/api/decisions`、`/api/capture` → `/api/v1/*`；
- 移除：`dsh_decision_ask` / `dsh_decision_answer`、决策会话管理器、待答表、决策记录兜底写盘、
  本地记忆库目录与 `when` 可见性谓词；
- 新增：`memory_overview` / `memory_share` / `memory_recall`；`memory_query` 更名为 `memory_reflect`；
- 新增：`ask`（通用工具，转服务端 `decision/solve`）；
- v0.4 新增：`memory_soul` / `memory_soul_write`、写入作用域字段（`server/pwd/project_id`）、
  `memory_recall` 的作用域与画像参数、会话开始自动召回注入、设置页的项目标识与召回开关。
- v0.10 适配 DSH 0.4.0-rc.1：`engines.dsh` 放宽到 `>=0.3.0-rc.2 <0.5.0-0`；Workspace 不再带
  `path` 时从 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` 取主目录。
- v0.9 会话「召回信息」视图（宿主内存诊断 + 会话日志投影 `sgMemRecall`，`conversation.view`
  三段只读展示）、proxy 请求 trace、`mode:"curated"` 分层召回前缀；工作区面板补强
  （`target:auto` 两层保存/清空、`clear-connection`、`localServer` 状态）。
- v0.8 放宽 `engines.dsh` 到 `^0.3.0-rc.2`（无功能变化）。
- v0.7 会话开始召回拆成三块独立请求/注入：`memory_recall` 只返回记忆（固定 `includeSoul:false` /
  `includeSkills:false`），人物画像走 `/api/v1/memory/soul`，技能摘要走 `/api/v1/skills/search|list`；
  新增插件开关 `soulEnabled`，全局面板三个独立开关（记忆召回 / 画像注入 / 技能摘要）。
- v0.6 连接整组选择（D10）：`server.*` 不再逐字段跨层合并，改为「最具体的、含 url 的那一层」
  整组生效；半套连接组（只写密钥/空间）忽略并告警，避免把一台服务器的凭据发给另一台。
- v0.5 配置层定稿：全局目录改 `sg-mem-client`、新增私有层 `config.local.json`、零兼容（删 `version`
  与旧别名）、`project.id` 顶层化、`machine.id`、`recall.query_prompt`、`enabled` 总开关、
  捕获带作用域、`pwd` 改用工作区根、开关双向生效、`.gitignore` 白名单只由 `sg-mem init` 生成。

## 9. 探针与验证

| 探针 | 覆盖 |
| --- | --- |
| `probe/probe-apply.mjs` | `apply` 装配：16 个工具（12 记忆 + 3 技能 + ask）、无 `when`、召回+捕获订阅、关自动表单、降级、Config、召回信息投影注册、工作区+召回诊断两条路由 |
| `probe/probe-proxy.mjs` | 12 个记忆工具 + 3 个技能工具路径/请求头/作用域透传/工作区覆盖/错误映射/空间断言、请求 trace（成功/失败/回调抛错） |
| `probe/probe-ask.mjs` | 选项归一化、成功映射、服务端失败与不可达、无 `layer` |
| `probe/probe-recall.mjs` | 三块独立请求（记忆/画像/技能）与各自开关、消息拆分、注入时机与去重、失败隔离、召回信息投影折叠/软依赖注册、诊断上报（开关/API 请求/总开关关/三块全关）、诊断存储与路由 |
| `probe/probe-client.mjs` | 设置页（假 `window` + 迷你 React）：字段、保存、开关、测试连接、降级；会话视图「召回信息」渲染（开关/API/组装结果三段、有数据/空态/等待态/诊断缺失/总开关关闭） |
| `probe/probe-workspace-api.mjs` | 宿主路由 `status`/`init`/`repair`/`clear-connection`、`write` 的 `target:auto` 跨层更新/清空、幂等与告警、连接迁移/清理、服务端作用域解析 |
| `probe/probe-workspace.mjs` | 三层配置、剥离与告警、零兼容、根判定、`.gitignore` 白名单、作用域、总开关 |
| `probe/probe-capture.mjs` | 捕获事件聚合、注入过滤、冷启动、覆盖、失败节流 |
| `probe/probe-toolname.mjs` | 工具名注册链（历史保留） |
| `probe/live-server.py` | 起临时 sg-mem 服务（桩 LLM），跑 `probe-live.mjs` 真机联调 |

`probe-live.mjs` 覆盖：health / space / write(self，含作用域) / read / search / overview / list /
share / write(space) / forget / soul 读写 / recall（作用域 + 画像）/ reflect / ask / capture /
鉴权失败映射。

## 10. 改动联动

- 改工具入参/出参 → 同步本文件 §1、`README.md` 工具表、`probe-proxy.mjs`、`probe-live.mjs`。
- 改鉴权/空间/错误映射 → 同步 `lib/proxy.js`、本文件 §2、`probe-proxy.mjs`。
- 改配置字段 → 同步 `index.js`、`client.js`、`lib/workspace-config.js`、本文件 §3/§6/§7、`probe-workspace.mjs`。
- 改工作区写入/清空（`target:auto`、连接清理）→ 同步 `lib/workspace-write.js`、`client.js`、本文件 §6.2/§6.4、`probe-workspace-api.mjs`、`probe-client.mjs`。
- 改召回注入 → 同步 `lib/recall.js`、本文件 §4、`probe-recall.mjs`、`probe-apply.mjs`。
- 改召回信息投影/会话视图 → 同步 `lib/recall-projection.js`、`lib/recall-diagnostics.js`、`lib/recall.js`、`lib/proxy.js`（trace）、`client.js`、本文件 §4/§6/§9、`README.md`、`probe-recall.mjs`、`probe-client.mjs`、`probe-proxy.mjs`、`probe-apply.mjs`。
- 改捕获事件 → 同步 `lib/capture.js`、`probe-capture.mjs`、服务端 `docs/capture.md`。
- 服务端契约变化（路径/字段/错误码）→ 先对 `sg-mem-server/docs/client-api.md`，再改本仓库并跑 `probe/live-server.py`。
