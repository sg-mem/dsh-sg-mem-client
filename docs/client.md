# sg-mem DSH 客户端：工具与实现（v0.4 · 契约 0.6.0）

> 本文只讲 **DSH 侧**（本仓库根：`index.js` / `client.js` / `lib/`）：注册哪些工具、
> 每个工具怎么工作、鉴权与空间怎么选、错误怎么翻、会话开始怎么召回、设置页有哪些字段、探针怎么验。
> 后端契约以 `sg-mem-server/docs/client-api.md` 为准；服务端布局见 `server.md`。

## 0. 定位

本仓库只做 **DSH 客户端**；记忆服务（Python，唯一写入者）在仓库 `sg-mem-server`。

v0.3 起是**纯薄客户端**，v0.4 补齐 0.6.0 契约里客户端侧的能力（人物画像、会话开始召回）：

- 记忆的读写、检索、召回、共享、画像全部走后端 REST（`/api/v1/*`）；
- `ask` 只是把问题转给服务端决策接口，**本地不再开决策会话**、不再有待答表/兜底写盘；
- 客户端自身不写任何记忆文件（也不再需要本地记忆库目录）；
- 召回在服务端做（不调 LLM），客户端只负责把结果注入会话。

```
宿主会话 ──► memory_* / ask ──REST──► sg-mem 服务（API key + 空间）
宿主会话 ──► 会话开始召回 ──REST──► POST /api/v1/memory/recall ──► 注入 user 上下文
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
| `memory_recall` | `POST /api/v1/memory/recall` | `query?`、`context?`、`server?`、`pwd?`、`project_id?`、`strict?`、`soulLayer?`、`includeSoul?`、`limit?`、`maxChars?`、`type?`、`layer?` | `{ok,mode,query,total,count,entries[],text,truncated,fallback,scope,soul,note?,spaceId}` |
| `memory_reflect` | `POST /api/v1/memory/reflect` | `question`、`limit?`、`type?` | `{ok,mode,answer,evidence[],note?,model?,searchMode?,spaceId}` |
| `memory_soul` | `POST /api/v1/memory/soul` | `layer?`（`self` 默认 / `space`） | `{ok,soul:{exists,layer,content,updated,charCount},spaceId}` |
| `memory_soul_write` | `POST /api/v1/memory/soul/write` | `content`、`layer?` | `{ok,merged,exists,layer,charCount,updated,model,spaceId}` |

- 参数与后端契约**逐字一致**，不在插件里改名、不加工语义。
- `memory_write` 的 `server/pwd/project_id` 是**作用域**（落 front-matter）：带上之后才能被对应
  作用域的 `memory_recall` 精确召回；不带的条目是全局记忆，只参与兜底召回。
  模型没给 `project_id` 时自动补配置里的项目标识（工作区 `recall.project_id` > 插件 `projectId`），
  没配置就不带；`memory_recall` 同理，另外自动补 `pwd`（会话 cwd）与 `server`（本机名）。
- `memory_recall` 不调 LLM（会话开始召回）；`memory_reflect` 才用服务端 agent，
  未启用时降级为 `mode:"retrieval"` + `note`（不算错误）。
- 人物画像是**静态性格/语气/默认偏好**，不是记忆条目：不参与检索、蒸馏、捕获与 `MEMORY.md`，
  `search/list/overview` 里不会出现；`memory_soul_write` 会消耗服务端 LLM（由 agent 合并）。
- 错误统一转成 `{ok:false, message}`，message 是可读原因（见 §2.3）。
- 返回前统一 `compactJson`（去掉 `undefined`），否则宿主按 `value is not lossless JSON` 拒收。
- 都不声明 `isConcurrencySafe`。

### 1.2 通用 `ask`（服务器端决策）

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

`X-SG-MEM-Space: sp_...` 由插件按顺序取：

```
工作区 server.space > 全局 server.space > 插件设置 spaceId > 空
```

为空时交给服务端推导（密钥只授权 1 个空间 → 直接用；多个 → `400 space_required`）。
显式指定空间时，响应里的 `spaceId` 必须一致，否则客户端直接报「空间不符」（防配置写错落错库）。
不接受请求体指定空间。

### 2.3 错误映射（`lib/proxy.js`）

| 情况 | 工具结果 / 错误文本 |
| --- | --- |
| 连接失败 / 超时 | `记忆服务不可达（<url>）：先启动 sg-mem 服务。`（超时加「（请求超时）」） |
| 401 | `记忆服务拒绝访问（401）：API 密钥缺失、无效、过期或已撤销…` |
| 400 `space_required` | 提示去设置/配置文件填空间 ID |
| 404 `space_not_found` | `空间不可用（404）：不存在、未授权或已进回收站` |
| 409 `space_not_writable` | `空间当前不可写（409）：归档/迁移中` |
| 403 | 原样带服务端 `message`（只读 key 写入 / reader 写 / 改他人 self / 删决策等） |
| 400 业务拒绝 | 透传后端 `message`（同名已存在、`old` 未命中、`confirm` 缺失等） |
| 空间不符 | `空间不符：请求指定 X，服务端实际落在 Y` |

## 3. 工作区配置（`.ag-mem/config.json`）

两层：全局 `${XDG_CONFIG_HOME:-~/.config}/sg-mem/config.json`，工作区从会话 cwd 向上找最近的
`.ag-mem/config.json`；工作区优先。

| 字段 | 说明 |
| --- | --- |
| `version` | 当前 `2`（`1` 仍兼容） |
| `server.url` | 服务地址，覆盖 `serverURL` |
| `server.api_key` | API 密钥，覆盖 `apiKey`（旧写法 `token` / `user_token` 兼容） |
| `server.space` | 空间 ID，覆盖 `spaceId`（旧写法 `space_id` 兼容） |
| `capture.enabled` | 本范围是否参与对话自动捕获 |
| `recall.enabled` | 本范围是否在会话开始时自动召回并注入 |
| `recall.project_id` | 召回（及显式写入）用的项目标识，优先于 `pwd`/`server` |
| `soul.enabled` | 召回时是否带人物画像（默认开） |
| `soul.layer` | 取哪一层画像：`self`（默认）/ `space` |

- 文件按「路径 + mtime」缓存；改完下一次工具调用 / 捕获 / 召回自动生效。
- 未知字段与类型不对的字段忽略，不会让整份配置失效；坏 JSON 降级并给 `note`。

## 4. 会话开始召回（`lib/recall.js`）

会话开始时自动拉一包记忆注入上下文，规则：

- **时机**：每个顶层会话的**第一轮第一步**（`agent/pre-step` waterfall，`step === 1`）。
  子代理会话（`header.origin === 'subagent'`）、空轮次、被拒绝的步骤都不注入；
  同一会话只注入一次（进程内按会话 id 去重；resume/重启后重新注入一次）。
- **请求**：`POST /api/v1/memory/recall`
  - `pwd` = 会话 cwd，`server` = 本机 hostname，`project_id` = 工作区/插件配置里显式配置时才带；
  - `context` = 会话标题（作为检索种子）；
  - `limit/maxChars` 用默认预算（8 条 / 3000 字符），`soulLayer` 取配置，`includeSoul` 可关。
- **注入**：两条独立 user 消息追加在本轮用户输入之后
  - 记忆片段：`source.kind = 'sg-mem-recall'`、`form: 'recall'`；
  - 人物画像：`source.kind = 'sg-mem-soul'`、`form: 'instructions'`（画像不能混进记忆条目）。
- **降级**：召回失败只 `console.warn`（首次必报，之后 60s 节流），本轮照常进入。
- **关闭**：插件配置 `recallEnabled:false`，或项目 `.ag-mem/config.json` 的 `recall.enabled:false`。

## 5. 对话自动捕获（`lib/capture.js`）

- 订阅 `session/event`，在 `turn/end` 聚合本轮真实 user/assistant 文本 → `POST /api/v1/capture`；
- 冷启动保护（只捕获插件启动后的事件）、跳过插件注入的 user 消息（含本插件注入的召回上下文）、
  空轮次不上报；
- 工作区 `capture.enabled:false` 时该目录不上报；
- 上报失败只 warn（60s 节流），不阻断会话；脱敏在服务端做。

## 6. 设置页（`client.js`）

行 id 仍为 `decision`（`configForms.get('decision')` 必须逐字匹配）。

| 字段 | 控件 | 默认 | 说明 |
| --- | --- | --- | --- |
| 服务地址 | 文本框 | `http://127.0.0.1:31799` | REST 根 |
| API 密钥 | 密码框 | 空 | `Authorization: Bearer` |
| 空间 ID | 文本框 | 空 | `X-SG-MEM-Space`；多空间密钥必填 |
| 默认项目标识 | 文本框 | 空 | `project_id`，写入作用域与召回匹配用 |
| 对话自动捕获 | 开关 | 开 | 保存即生效（订阅在插件加载时建立，面板改后对后续轮次生效） |
| 会话开始自动召回 | 开关 | 开 | 保存即生效（对之后的新会话生效） |
| 测试连接 | 按钮 | — | `GET /health` + `GET /api/v1/space`，显示版本 / 空间 / 用户 / 角色 / 记忆范围 |

保存走 `ctx.configForms.get('decision').set(字段, 值)` → `settings.mutate`；字段全是
`.volatile()`，保存即生效，不用重启 dsh。

## 7. 配置字段（`index.js` Config）

全部是**全局**字段（项目级覆盖写在 `.ag-mem/config.json`）：

| 字段 | 默认 | volatile |
| --- | --- | --- |
| `serverURL` | `http://127.0.0.1:31799` | ✓ |
| `apiKey` | `''` | ✓ |
| `spaceId` | `''` | ✓ |
| `captureEnabled` | `true` | ✓（订阅在 apply 时建立，改后需重启宿主让订阅生效） |
| `recallEnabled` | `true` | ✓（命中判断在每次召回时现读，改后对后续会话生效） |
| `projectId` | `''` | ✓ |

## 8. 与 v0.2 的差异（迁移说明）

- 鉴权：`user_id` + `user_token` → API key（`sgm_...`）+ 空间（`sp_...`）；
- 路径：`/api/memory/*`、`/api/decisions`、`/api/capture` → `/api/v1/*`；
- 移除：`dsh_decision_ask` / `dsh_decision_answer`、决策会话管理器、待答表、决策记录兜底写盘、
  本地记忆库目录与 `when` 可见性谓词；
- 新增：`memory_overview` / `memory_share` / `memory_recall`；`memory_query` 更名为 `memory_reflect`；
- 新增：`ask`（通用工具，转服务端 `decision/solve`）；
- v0.4 新增：`memory_soul` / `memory_soul_write`、写入作用域字段（`server/pwd/project_id`）、
  `memory_recall` 的作用域与画像参数、会话开始自动召回注入、设置页的项目标识与召回开关。

## 9. 探针与验证

| 探针 | 覆盖 |
| --- | --- |
| `probe/probe-apply.mjs` | `apply` 装配：13 个工具、无 `when`、召回+捕获订阅、关自动表单、降级、Config |
| `probe/probe-proxy.mjs` | 12 个记忆工具路径/请求头/作用域透传/工作区覆盖/错误映射/空间断言 |
| `probe/probe-ask.mjs` | 选项归一化、成功映射、服务端失败与不可达、无 `layer` |
| `probe/probe-recall.mjs` | 召回请求体、消息拆分、注入时机与去重、跳过场景、开关、失败降级 |
| `probe/probe-client.mjs` | 设置页（假 `window` + 迷你 React）：字段、保存、开关、测试连接、降级 |
| `probe/probe-workspace.mjs` | 两层配置、兼容旧字段、优先级、坏 JSON、捕获/召回/画像开关 |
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
- 改召回注入 → 同步 `lib/recall.js`、本文件 §4、`probe-recall.mjs`、`probe-apply.mjs`。
- 改捕获事件 → 同步 `lib/capture.js`、`probe-capture.mjs`、服务端 `docs/capture.md`。
- 服务端契约变化（路径/字段/错误码）→ 先对 `sg-mem-server/docs/client-api.md`，再改本仓库并跑 `probe/live-server.py`。
