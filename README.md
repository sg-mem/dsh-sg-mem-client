# dsh-sg-mem-client · DSH 客户端

**简单记忆（sg-mem）的 DSH 客户端**：薄代理，注册 **12 个记忆工具** + **3 个技能工具** + **1 个通用 `ask`**
+ 会话开始独立注入（记忆/人物画像/技能摘要）+ 对话自动捕获 + 「设置 → 简单记忆」一页
+ 会话视图「召回信息」（只读查看本会话生效开关、API 请求/返回与组装后的上下文原文）。

契约版本：sg-mem **0.6.0**（`GET /health` 的 `version`），见服务端
`sg-mem-server/docs/client-api.md`：API key（`sgm_...`）+ 空间（`sp_...`）。

后端服务在另一仓库：`/data/ai/sg-mem/sg-mem-server`（默认 `127.0.0.1:31799`）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `memory_write` / `read` / `edit` / `search` / `list` / `forget` | 记忆增删改查，逐字映射 `/api/v1/memory/*` |
| `memory_overview` / `share` / `recall` / `reflect` | 总览、共享到公共层、记忆召回（只返回记忆，不调 LLM）、服务器端召回（可选 LLM） |
| `memory_soul` / `memory_soul_write` | 人物画像（性格/语气/默认偏好）读取与提交合并；画像不参与检索 |
| `skill_search` / `skill_read` / `skill_list` | 已发布技能（团队 + 本人个人）的检索、读取正文、列表；对应 `/api/v1/skills/*` |
| `ask` | 服务器端决策：检索记忆 + LLM 选结论（只返回结论，不落决策档案） |

全部会话可见（服务端按密钥的空间授权判可见范围），没有 `when` 谓词。

`memory_recall` 只返回记忆（固定 `includeSoul:false`、`includeSkills:false`）；人物画像用
`memory_soul`，技能用 `skill_search / skill_read / skill_list`。`memory_soul` 是静态性格/语气/偏好，
不参与记忆检索；`memory_reflect` 才走服务器端 LLM，`memory_recall` 不调 LLM。

## 会话开始召回（记忆 / 人物画像 / 技能摘要）

每个**顶层会话**的第一轮第一步，注册在 `agent/pre-step` 上的钩子会**分别独立地**拉三块上下文，
作为三条彼此独立的 user 消息插到本轮用户输入之后（某块为空不产生消息；某块失败只
`console.warn`，不影响其余两块与本轮）：

- **记忆**：`POST /api/v1/memory/recall`（只取记忆，`includeSoul:false` / `includeSkills:false`），
  消息 `source.kind = 'sg-mem-recall'`、`form: 'recall'`；响应只有 `entries/text/scope` 等记忆字段；
- **人物画像**：`POST /api/v1/memory/soul`（按 `soul.layer` 取层），消息 `sg-mem-soul`、
  `form: 'instructions'`；画像不混记忆条目；
- **技能摘要**：有检索词（`recall.query_prompt` 渲染的 `query`，否则会话标题）走
  `POST /api/v1/skills/search`，否则 `POST /api/v1/skills/list`；客户端按
  `skills.limit` / `skills.budget_chars` 取前 N 条（同名 self 优先去重）并按预算拼成摘要，
  消息 `sg-mem-skill`、`form: 'instructions'`；只给名称/用途，正文按需用 `skill_read` 读取。

- 记忆作用域：`project_id`（`project.id` 显式才带；留空由服务端按 git 身份推导）> `pwd`（**工作区根**）
  > `server`（`machine.id`，缺省主机名）> 全局；未标注作用域的条目按全局兜底召回；
- 检索词：`recall.query_prompt` 渲染成 `query`（`{title}`/`{cwd}`/`{project_id}`/`{user}`）；
- 每个会话只注入一次（子代理会话、空轮次不注入）；开关在调用时判定，关→开不用重启；
- 关闭：三个独立开关 —— 记忆 `recallEnabled` / 工作区 `recall.enabled`，画像 `soulEnabled` /
  工作区 `soul.enabled`，技能摘要 `skillsEnabled` / 工作区 `skills.enabled`；总开关 `enabled:false`
  时三块都跳过。

会话 tab 行（「对话 / 轨迹 / 上下文 / Git / 编队 / …」）里有只读的 **「召回信息」** 页，三段内容：
1. **生效开关（本会话）**：总开关、记忆/人物画像/技能三块的实际生效值、召回策略、检索词模板、画像层、
   技能条数/预算、项目根与 cwd、配置来源与告警；
2. **API 请求与返回**：实际发起的记忆/画像/技能请求路径、请求体、HTTP 状态、响应体（或错误）与耗时；
3. **组装结果（实际注入）**：按记忆 / 人物画像 / 技能摘要分块显示注入原文、注入时间与日志序号，并标出
   哪几块未注入。

开关与 API 明细是宿主内存里的诊断（宿主重启或旧会话没有记录时给出说明，不落盘）；组装结果来自宿主的
会话投影 `sgMemRecall`（只从会话日志折叠，不重新请求服务端、不改日志），所以刷新、切换会话后内容与当时
送给模型的一致。tab 行较窄时它可能先收进「…」菜单（会话列表行 summary 不带召回正文，只有打开会话才下发）。

## 安装

```bash
# profile 里加依赖（link 指向本仓库）
# "dependencies": { "@dongasai/dsh-sg-mem-client": "link:/data/ai/sg-mem/dsh-sg-mem-client" }
# 并把 "@dongasai/dsh-sg-mem-client" 加进 bundles 列表
```

行 id 必须是 `decision`（`cordis.patch.yml`），浏览器侧 `configForms.get('decision')`
逐字依赖它。

## 设置

设置 → 简单记忆：

- 服务地址（默认 `http://127.0.0.1:31799`）
- API 密钥（`sgm_...`，后台「我的密钥」创建时已授权空间）
- 空间 name / 标题（`sp_...` ID 也支持；密钥只授权 1 个空间时可留空；重名时用 ID）
- 默认项目标识（`project.id` 作用域；留空 = 服务端按 git 身份推导）
- 本机标识（`machine.id` 作用域；留空 = 主机名）
- 对话自动捕获开关
- 会话开始自动召回记忆开关（`recallEnabled`）
- 会话开始注入人物画像开关（`soulEnabled`）
- 会话开始注入可用技能摘要开关（`skillsEnabled`）
- 召回组织策略（三档：只本工作区 / 本工作区 + 少量本机与用户级 / 三层取满）
- 测试连接（宿主进程发 `GET /health` + `GET /api/v1/space`，显示版本/空间/身份；浏览器只打同源 `/api/sg-mem/workspace`）
- 项目配置：填项目目录 → 「读取配置」看生效层/告警/白名单/作用域解析；「初始化本项目」
  直接生成 `.ag-mem/config.json` + `.gitignore` 白名单（幂等，与 `sg-mem init` 同一契约）；
  有告警时可用「一键修复」清理废弃/未知键、把 `config.json` 的 `server.*` 迁到 `config.local.json`、
  补齐 `.gitignore` 白名单（只改当前工作区）
- 全局面板：侧栏「简单记忆」图标（主列页面，同时保留在 设置 → 简单记忆），管面板层连接与全局默认
- 右侧栏「简单记忆 · 工作区」：**只处理当前会话的工作区**，没有选择器；直接编辑该工作区的
  `.ag-mem/config.json`（行为开关/作用域）与 `.ag-mem/config.local.json`（连接组，含密钥；只回打码值），
  保存即写盘（原子写、保留未知键）；行为字段保存会更新两层里已经存在的覆盖，清空会把两层里的该键一起
  删掉（避免私有层旧值把字段顶回来）；本地层没有连接配置时不展示连接输入框，只读展示生效的全局配置，
  点「新建本地连接」才展开；有本地连接时可一键清理（删 `server.*`，空文件删除）

## 配置层

三层文件，同一 schema，后者覆盖前者，插件 / CLI / stdio MCP 共用：

```
${XDG_CONFIG_HOME:-~/.config}/sg-mem-client/config.json   全局
<root>/.ag-mem/config.json                                工作区（可提交，不含连接与凭据）
<root>/.ag-mem/config.local.json                          私有层（不提交，连接/凭据只放这里）
```

```json
{
  "enabled": true,
  "project": { "id": "" },
  "machine": { "id": "" },
  "capture": { "enabled": true },
  "recall": { "enabled": true, "query_prompt": "", "scope_mode": "mixed" },
  "soul": { "enabled": true, "layer": "self" },
  "skills": { "enabled": true, "limit": 3, "budget_chars": 800 }
}
```

`recall.enabled` 控制记忆召回、`soul.enabled` 控制人物画像注入、`skills.enabled` 控制技能摘要注入
（默认都开）；`skills.limit`（1–10）与 `skills.budget_chars`（100–2000）控制客户端拼技能摘要时的
条数与预算（同名 self 优先去重）。

连接字段只写全局或私有层：`"server": { "url": "...", "api_key": "sgm_xxx", "space": "空间名或 sp_xxx" }`。
`space` 填空间 name 或标题时，客户端会先用当前密钥请求 `/api/v1/spaces` 解析成空间 ID（按 url+key+名称缓存），
同名多个空间时报错并提示改用空间 ID。
以 `sp_` 开头的值按空间 ID 处理，不再查名称；其他值按空间名解析。
`.ag-mem/config.json` 里出现 `server.*` 会被**剥离并告警**（可提交文件不能决定"发去哪"）。

**连接整组选择（D10）**：`server.url` / `server.api_key` / `server.space` 是一个原子组，取
**最具体的、含 `server.url` 的那一层**整组生效；缺的键取空（地址默认、密钥不发、空间由服务端推导），
**绝不**用更宽的层的同名字段补。所以「全局连 A + 工作区只写 `server.url=B`」= 连 B 但**不带 A 的密钥**
（会 401，而不是把密钥泄露给 B）；只写密钥/空间、不写 url 的层被忽略并告警。
要连另一台服务器，工作区把 url + api_key + space 一起写上。

- 零兼容：旧键 `token`/`user_token`/`space_id`/`spaceId`/`user_id`、`version`、`recall.project_id`
  一律不认；不读旧目录 `~/.config/sg-mem/`。
- `project.id` 留空 ⇒ 客户端随请求发 `project_hint`（`git_remote`/`git_dir` 原文），
  **服务端**归一化并推导（例：`github.com-sg-mem-dsh-sg-mem-client`），结果在响应 `scope` 里回显。
- `.ag-mem/.gitignore` 是白名单（`*` / `!config.json` / `!.gitignore`），只在 `sg-mem init`
  生成；插件运行期只校验不写盘，缺失只告警。

初始化一个项目（CLI 仓库）：

```bash
sg-mem init                 # 建 .ag-mem/config.json + .ag-mem/.gitignore（幂等）
sg-mem init --with-local    # 额外生成 config.local.json 骨架（本机私有）
```

## 自动捕获

插件订阅 `session/event`，在 `turn/end` 把本轮 user/assistant 消息与元数据脱敏后上报
`POST /api/v1/capture`；服务端落
`captures/<server>/<YYYY>/<MM>/<DD>/<agent>/<session>.jsonl`（同名 `.meta.json` 存文件级元数据），
日期按 `occurredAt` 在服务端时区分区。上报元数据含：`agent`（preset/origin/parentSession/delegationDepth）、
`client`（名称/版本/平台/主机名）、`occurredAt`、`sessionCreatedAt`、`turnMeta`
（耗时/步数/结束原因/中断/token）、`model`、消息 `id/seq`；脱敏在服务端做。蒸馏另开关（默认关）。
详见服务端 `docs/capture.md`。

## 开发与验证

```bash
node probe/probe-apply.mjs       # 装配：16 个工具（12 记忆 + 3 技能 + ask）+ 召回 + 捕获 + 设置页开关 + 召回投影注册
node probe/probe-proxy.mjs       # 12 个记忆工具 + 3 个技能工具路径/请求头/作用域/错误映射
node probe/probe-ask.mjs         # ask 参数、映射、失败路径
node probe/probe-recall.mjs      # 会话开始三块（记忆/画像/技能）独立请求、开关与降级 + 召回信息投影 + 诊断
node probe/probe-client.mjs      # 设置页 + 会话视图「召回信息」（开关/API/组装结果，假 window + 迷你 React）
node probe/probe-workspace.mjs   # 两层配置、捕获/召回/画像开关
node probe/probe-capture.mjs     # 捕获事件聚合
node probe/probe-toolname.mjs    # 工具名注册链（历史保留）

python3 probe/live-server.py     # 起临时 sg-mem 服务（桩 LLM）跑 probe-live.mjs
```

文档：[docs/client.md](docs/client.md)。

## 许可

MIT。
