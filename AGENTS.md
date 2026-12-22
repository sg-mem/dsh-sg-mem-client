# dsh-sg-mem-client · agent 约束

`简单记忆（sg-mem）`的 DSH 客户端仓库。后端服务在 `/data/ai/sg-mem/sg-mem-server`（Python，REST）。
契约以服务端 `docs/client-api.md` 为准（0.6.0）；客户端设计见 `docs/client.md`。

## 硬约束

1. **行 id 不能改**：`cordis.patch.yml` 必须是 `id: decision`；浏览器侧
   `configForms.get('decision')` 逐字依赖它。
2. **配置字段全部 `.volatile()`**：面板保存即生效，读一律 `config.x.get()`，不缓存路径/URL/密钥。
3. **记忆数据只有服务端写**：插件不解析、不存储记忆，也没有本地兜底写盘。
   注意区分：`.ag-mem/*` 是**客户端自己的配置**，客户端可以写——但只在用户显式触发时
   （设置页「初始化本项目」按钮 / `sg-mem init`），运行期不自动写；「一键修复」按钮只清理/迁移
  当前工作区的 `.ag-mem` 配置（`version`/`memory`/`server.*` 等）；「清理连接配置」只删私有层
  `server.*`（空文件删除）。两者都只在显式点击时写盘。
4. **工具输出必须无损 JSON**：`undefined` 会让宿主整条拒收，返回前 `compactJson`。
5. **不声明 `isConcurrencySafe`**：服务端按空间串行/加锁，声明了反而鼓励模型并发撞车。
6. **不新增 `when` 谓词**：可见范围由服务端按 API key 的空间授权决定。
7. **REST 路径只用 `/api/v1/*`**：`/api/memory`、`/api/decisions`、`/api/capture` 是 0.5 旧路径，已 404。
8. **鉴权只有 API key + 空间**：`Authorization: Bearer sgm_...`、`X-SG-MEM-Space: sp_...`；
   配置可写空间名，但请求头只发解析后的空间 ID（经 `/api/v1/spaces`，按 url+key+名称缓存）；
   不再发送 `X-SG-MEM-User-Id` / `user_id`。
9. **显式指定空间时必须断言响应 `spaceId`**：解析成 ID 后与响应比对，不一致直接报错，不允许悄悄落错库。
10. **不引入新依赖**：只 import 需要的 `@deepseek-ai/*`；新依赖先在探针里验证解析。
11. **召回注入只走 `agent/pre-step`**：系统提示是同步求值，放不进异步召回结果；
    注入的是彼此独立的 user 消息（`sg-mem-recall` 记忆片段 / `sg-mem-soul` 画像 /
    `sg-mem-skill` 技能摘要），三块**各自独立请求、独立开关、独立降级**：
    记忆 `/api/v1/memory/recall`、画像 `/api/v1/memory/soul`、技能 `/api/v1/skills/search|list`；
    画像不混记忆条目，技能摘要只给名称用途、正文用 `skill_read`。
    `memory_recall` 工具只返回记忆（固定 `includeSoul:false` / `includeSkills:false`）。
12. **召回/捕获失败绝不阻断会话**：只 `console.warn`（60s 节流），本轮照常进入。
13. **连接整组选择，不跨层拼接**（D10）：`server.url` / `server.api_key` / `server.space` 是原子组，
    取最具体的、含 `server.url` 的那一层整组生效，缺的键取空（**绝不**回落更宽的层）；
    只写密钥/空间不写 url 的层忽略并告警。代理只认 `{ connection: {baseURL, apiKey, spaceId} }`，
    没有就整组用面板配置——**不要**恢复逐字段 `overrides`。

## 配置层（规格：`AiWork/客户端全局配置.md`、`AiWork/客户端工作区配置.md`）

- 三层同 schema：全局 `${XDG_CONFIG_HOME:-~/.config}/sg-mem-client/config.json` <
  `.ag-mem/config.json`（可提交）< `.ag-mem/config.local.json`（私有）。
- **零兼容**（D5）：只认 `server.url`/`server.api_key`/`server.space`/`project.id`/`machine.id`/
  `enabled`/`capture.*`/`recall.*`/`soul.*`/`skills.*`；`server.space` 可写空间名或 `sp_...` ID；
  旧键与 `version` 出现即告警、不生效；不读旧目录。
- **可提交文件不能决定"发去哪"**：`.ag-mem/config.json` 里的 `server.*` 剥离 + 告警。
- **连接整组**（D10）：跨层只合并非连接字段；`server.*` 由 `resolveConnection` 整组选层，缺失不回落。
- **作用域推导在服务端**（D6）：`project.id` 留空时只发 `project_hint`（`git_remote`/`git_dir` 原文），
  不在客户端做归一化；响应里的 `scope` 是唯一可信结果。
- **`pwd` 用项目根**（优先 `.ag-mem` 根，其次 git 根）；找不到项目根时发 `project_id="global"`，不发无 project_id 的裸 recall/capture。
- **配置写入只由显式动作触发**：`.ag-mem/config.json` 与 `.ag-mem/.gitignore` 由
  「初始化本项目」按钮（宿主路由 `/api/sg-mem/workspace`）或 `sg-mem init` 生成；
  插件在会话运行期不自动写盘，发现缺白名单只告警。
- 开关**双向生效**：`enabled`（总开关）/ `capture.enabled` / `recall.enabled` / `soul.enabled` /
  `skills.enabled` 都在调用时现读。
- **浏览器 → 宿主**只走 `POST /api/sg-mem/workspace`（`lib/workspace-api.js`，用
  `ctx.connection.fetch.register` 注册；仅 owner peer 可达）：`action` = `status`（生效层/告警/
  白名单/作用域解析/整组连接）、`init`（幂等生成配置文件）、`write`（显式写 `.ag-mem` 两层）、
  `repair`（一键修复：清废弃/未知键、迁移连接组到私有层、补 `.gitignore` 白名单）、
  `clear-connection`（清私有层连接组 `server.*`，空文件删除；面板据 `status.localServer` 决定是否展示输入框）、
  `workspaces`（列已注册工作区）、`reveal`（显式点小眼睛才回明文密钥）、`test`（连接测试：**宿主**
  复用代理发 `/health` + `/api/v1/space`，空间名先经 `/api/v1/spaces` 解析成 ID 再发头；
  页面是 https 时浏览器直连 http 内网服务会被混合内容拦掉）。不要为此引入 Typert 代码生成。
- **工作区行为字段保存用 `target:'auto'`**：先看 `config.json` / `config.local.json` 哪些层已有该键，
  已存在的层都更新（`local` 有覆盖就更新 local；都没有才写 `config.json`）；清空（空字符串）或 `unset`
  从两层同时删除，避免 `local` 旧覆盖把清空后的值顶回来；连接字段仍只写 `local`。
- **两个面板**：全局面板 = `main` 主列页面（key `sg-mem`）+ `sidebar.panellist` 图标，同时保留
  `settings.section`「简单记忆」（插件 Config）；工作区面板是右侧栏 tab
  （`ctx.inject(['sidebarRightTabs'])` 注册 kind + `sidebar.right.pane.tab` body）。
- **会话视图「召回信息」**：注册 `conversation.view`（id `sg-mem-recall`、order 50、label 走 locale），
  是会话 tab 行里的一页（**不是**右侧栏）。三段只读展示：生效开关（`onDiagnostics` 快照）、
  API 请求/返回（`proxy.request` 的 `trace`）、组装结果（宿主投影 `sgMemRecall`，
  `lib/recall-projection.js`，软依赖 `sessionProjections`）。诊断只存宿主内存
  （`lib/recall-diagnostics.js` LRU 50，路由 `POST /api/sg-mem/recall-info`），不落盘、不写日志；
  tab 行窄时会先进「…」菜单。
- **工作区面板只处理当前工作区**：从 tab props 的 `sessionId` → 宿主解析会话 cwd → 最近 `.ag-mem`；
  不做工作区选择器、不猜目录、定位失败明确报错。连接字段只写 `config.local.json`。

## 会话开始召回

- 每个顶层会话第一轮第一步（`agent/pre-step`，`step === 1`）**分别独立地**拉三块上下文、
  注入成三条彼此独立的 user 上下文消息（三块并行，顺序固定为记忆/画像/技能；空块不产生消息）：
  - 记忆：`POST /api/v1/memory/recall`，固定 `includeSoul:false` / `includeSkills:false`，
    消息 `sg-mem-recall`（`form:'recall'`）；请求带 `session_user_prompt`（本轮用户消息全文，不截断）；
    服务端可能返回 `mode:"curated"`（服务器 agent 整理的分层工作区召回内容：无 `sections/entries`，
    用 `text`，客户端用整理内容专属前缀）；无整理物/过期时回退条目路径（`sections/entries/text`）；
  - 人物画像：`POST /api/v1/memory/soul`，`{layer}` 取 `soul.layer`，消息 `sg-mem-soul`；
  - 技能摘要：有检索词走 `POST /api/v1/skills/search`，否则 `POST /api/v1/skills/list`；
    客户端先取 `max(10, skills.limit*2)` 条、同名 self 优先去重后取 `skills.limit` 条，
    再按 `skills.budget_chars` 拼摘要，消息 `sg-mem-skill`。
- `memory_recall` 工具只召回记忆（固定 `includeSoul:false` / `includeSkills:false`）；画像用
  `memory_soul`，技能用 `skill_search / skill_read / skill_list`。
- 作用域（每次请求都必须有可解析的 `project_id`）：显式 `project.id` > 项目根（`.ag-mem`/git）上发
  `pwd + project_hint` 由服务端推导 > 确认不在任何工作区时发 `project_id="global"`；
  `server`（`machine.id`，缺省主机名）始终可带。
- 组织策略：`recall.scope_mode` / 面板 `recallScopeMode`（默认 `mixed`）传给服务端
  `scopeMode`：`workspace` 只本工作区 / `mixed` 本工作区 + 少量本机与用户级 / `full` 三层取满；
  三档都不含其他工作区、其他机器的条目（服务端 `tier_of` 负责，客户端只选档）。
- 检索词：`recall.query_prompt` 渲染成 `query`（`{title}` 120 / `{cwd}` 200 / `{project_id}` / `{user}` 200，
  总长 500）；未知 `{x}` 原样保留并告警；不展开 `${VAR}`；技能检索沿用该 `query`（为空用标题）。
- 子代理会话、空轮次、被拒绝的步骤不注入；同一会话只注入一次；三块各自失败只 warn（文案区分
  记忆召回 / 画像注入 / 技能摘要注入），不影响其余块与本轮。
- 召回信息投影：`sgMemRecall` 只折叠 `user/message` 里 `source.kind` 为三类注入值的事件（保留
  `seq` / `time` / 原文）；`wire.summary:false`（不进会话列表 summary）；schema 用恒等 `{ parse }`，不引入 zod。
- 召回诊断：每次召回尝试（含总开关关/三块关）都通过 `onDiagnostics` 上报 `{ sessionId, skipped,
  switches, requests }`；`switches.applied` 是总开关与三块开关共同判定后的生效值；`requests` 来自
  `proxy.request({ trace })`（路径/请求体/状态/响应/错误/耗时，不含 Authorization 头）；同会话覆盖为
  最近一次，宿主重启即丢失。
- 开关：记忆 `recallEnabled` / `recall.enabled`；画像 `soulEnabled` / `soul.enabled`（层 `soul.layer`）；
  技能摘要 `skillsEnabled` / `skills.enabled`（条数 `skills.limit` / 预算 `skills.budget_chars`）；
  总开关 `enabled:false` 三块全跳过。

## 自动捕获

- 订阅 `session/event`（`turn/start / step/start / user/message / assistant/message / turn/end`），
  `turn/end` 提取本轮真实 user/assistant 文本并汇总 `agent/client/model/turnMeta/occurredAt` 等元数据，
  POST `/api/v1/capture`；服务端按 `captures/<server>/<YYYY>/<MM>/<DD>/<agent>/<session>.jsonl` 落盘
  （同名 `.meta.json`）。
- 冷启动保护：只捕获插件启动之后的事件；跳过插件注入的 user 消息（含召回注入的记忆/画像/技能上下文）；空轮次不上报。
- 工作区 `capture.enabled:false` 或总开关 `enabled:false` 跳过（调用时现读）；
  上报失败只 `console.warn`（60s 节流），不阻断会话；脱敏在服务端做。
- 上报体带作用域：`pwd`（工作区根）/ `project_id` 或 `project_hint` / `server`（`machine.id`），
  服务端落 `projectId`/`server`/`pwd`（W11）。

## 验证

```bash
node probe/probe-apply.mjs      # 装配（16 工具 + 召回 + 捕获 + 关自动表单）
node probe/probe-proxy.mjs      # 12 个记忆工具 + 3 个技能工具路径/头/作用域/错误映射/空间断言
node probe/probe-ask.mjs        # ask 参数/映射/失败路径
node probe/probe-recall.mjs     # 三块独立请求/消息/注入时机与去重/各自开关/失败隔离
node probe/probe-client.mjs     # 浏览器半边（设置页）
node probe/probe-workspace.mjs  # 三层配置 + 剥离/告警/零兼容/根判定/白名单/作用域
node probe/probe-workspace-api.mjs  # 宿主路由：status/init/repair/clear-connection/连接迁移/幂等/服务端作用域解析
node probe/probe-capture.mjs    # 捕获事件
node probe/probe-toolname.mjs   # 历史保留
python3 probe/live-server.py    # 起临时 sg-mem（桩 LLM）跑真机联调（用服务端 venv 的 python3）
```

改完 `index.js` / `lib/*.js` 必须重启 dsh。服务端契约变了先跑 `python3 probe/live-server.py`。

## 改动联动

- 改工具入参 → 同步 `docs/client.md` §1、服务端 `docs/client-api.md`、`README.md`、`probe-proxy.mjs`
- 改技能工具/摘要 → 同步 `lib/skill-tools.js`、`lib/recall.js`、`index.js`、`docs/client.md` §1/§4、`README.md`、`probe-proxy.mjs`、`probe-recall.mjs`
- 改鉴权/空间/错误码 → 同步 `lib/proxy.js`、`docs/client.md` §2、`probe-proxy.mjs`
- 改配置字段 → 同步 `index.js`、`client.js`、`lib/workspace-config.js`、`lib/project-hint.js`、
  `docs/client.md` §3/§6/§7、`probe-workspace.mjs`，以及 CLI 仓 `src/config.mjs` + 服务端 `scope.py`
- 改召回注入 → 同步 `lib/recall.js`、`docs/client.md` §4、`probe-recall.mjs`、`probe-apply.mjs`
- 改召回信息投影/会话视图 → 同步 `lib/recall-projection.js`、`lib/recall-diagnostics.js`、`lib/recall.js`、`lib/proxy.js`（trace）、`client.js`、`docs/client.md` §4/§6/§9、`README.md`、`probe-recall.mjs`、`probe-client.mjs`、`probe-proxy.mjs`、`probe-apply.mjs`
- 改捕获事件 → 同步 `lib/capture.js`、`probe-capture.mjs`、服务端 `docs/capture.md`
- 改设置页 → 同步 `client.js`、`docs/client.md` §6、`README.md`
- 改工作区写入/清空（`target:auto`、连接清理）→ 同步 `lib/workspace-write.js`、`client.js`、`docs/client.md` §6.2/§6.4、`probe-workspace-api.mjs`、`probe-client.mjs`
