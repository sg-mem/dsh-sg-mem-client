# sg-mem DSH 客户端：工具与客户端实现（v0.2）

> 本文只讲 **DSH 侧**（本仓库根：`index.js` / `client.js` / `lib/`）：注册哪些工具、每个
> 工具怎么工作、可见性怎么判、决策会话怎么管、设置页有哪些字段、探针怎么验。
> 后端（存储 / 检索 / 向量 / 蒸馏 / MCP / GUI）见 [`docs/design.md`](design.md)。

## 0. 定位

本仓库只做 **DSH 客户端**；记忆服务（Python，唯一写入者）在仓库 `sg-mem`。


DSH 客户端是**薄客户端**：

- 记忆的读写、检索、落盘全部走后端 REST（`docs/design.md` §5）；
- 插件自己**不解析、不存储**任何记忆条目；
- 唯一保留的写盘路径是「`dsh_decision_answer` 落盘时服务不可达」的兜底（§6）；
- dsh 专有的能力（会话、可见性、待答、TTL）放在插件里——这是其他 agent 给不了的。

```
宿主会话 ──► memory_* 工具 ──REST──► 后端服务
宿主会话 ──► dsh_decision_ask ──► 决策会话（cwd=记忆库）
                              ├─ memory_* 工具 ──REST──► 后端
                              └─ dsh_decision_answer ──► 插件校验 ──REST──► 后端落盘
```

## 1. 工具清单

### 1.1 常规记忆工具（全部会话可见）

| 工具 | REST 映射 | 入参 | 输出（要点） |
| --- | --- | --- | --- |
| `memory_write` | `POST /api/memory/write` | `type`、`title`、`content`、`tags?`、`links?`、`confidence?`、`id?`、`overwrite?` | `{ok,uri,path,created,overwritten}` |
| `memory_read` | `POST /api/memory/read` | `uri` | `{ok,uri,type,title,tags,created,updated,source?,confidence?,links,content}` |
| `memory_edit` | `POST /api/memory/edit` | `uri`、`old`、`new`、`replaceAll?` | `{ok,uri,replacements}` |
| `memory_search` | `POST /api/memory/search` | `query`、`type?`、`tags?`、`limit?` | `{ok,results[],mode,note?,total}` |
| `memory_list` | `POST /api/memory/list` | `type?`、`limit?`、`offset?` | `{ok,total,offset,entries[],counts,overview}` |
| `memory_forget` | `POST /api/memory/forget` | `uri`、`confirm:true` | `{ok,uri}` |
| `memory_query` | `POST /api/memory/query` | `question`、`limit?`、`type?` | `{ok,mode,answer,evidence[],note?,model?}` |

- `memory_query` 是**服务器端 agent 召回**：检索证据后由服务端 LLM 综合回答；服务端未启用 agent
  时返回 `mode:"retrieval"` + 证据 + `note`（不算错误）。参数与后端的 REST 逐字一致。
- 参数与后端契约**逐字一致**，不在插件里改名、不加工语义；错误消息透传后端的
  `message`，连接失败改写成「记忆服务不可达（<url>），先启动 dsh-memory 服务」。
- 返回前统一 `compactJson`（去掉 `undefined`），否则宿主按 `value is not lossless JSON` 拒收。
- 都不声明 `isConcurrencySafe`（服务端串行，声明了反而鼓励模型并发撞车）。

### 1.2 决策工具（dsh 特色）

| 工具 | 可见性 | 入参 | 输出 |
| --- | --- | --- | --- |
| `dsh_decision_ask` | 除记忆库目录外的所有会话 | `question`、`type?`（text/single/multi）、`options?`（≥2）、`context?`、`constraints?`、`decisionId?`、`timeoutSeconds?` | `{status,questionId,decisionId,decisionSessionId,selected?,text?,rationale?,confidence?,rejected?,recordPath?,note?}` |
| `dsh_decision_answer` | 仅记忆库目录内的会话 | `status`（decided/need_info）、`answer.selected/text`、`rationale`、`confidence?`、`rejected?`、`missing?`、`questionId?` | `{status,decisionId,questionId,recordPath?,delivered,note?}` |

- `dsh_decision_ask` 不声明 `timeoutMs`（超时要返回 `pending` 语义，而不是被宿主协作式取消）；
  `dsh_decision_answer` 一次性交付，失败可重试（待答登记不丢）。
- `dsh_decision_answer` 的输出只在决策会话里出现，宿主会话看不到。

### 1.3 预留：`memory_recall`（v0.2.x）

Agent 召回记忆：`memory_recall({query, context?})` → 开/复用一条会话，让 agent 先
`memory_search` 再给出「召回摘要 + 引用 uri」。与 `dsh_decision_ask` 共用会话管理与
可见性规则，但不需要 `dsh_decision_answer` 交付，直接返回文本。先不进 v0.2 的必交付范围。

## 2. 可见性（`when` 谓词）

声明期判定，**不 await、不抛**；目录来自 `lib/library-dir.js` 的进程内缓存
（由服务端 `/health.dataDir` 下发，重启后先读磁盘缓存）：

```js
// lib/library-dir.js: syncLibraryDir() -> 目录 | null
// 判同目录用 sameDirectory（realpath 失败也按字符串比较兜底）
ask:    (activation) => !inLibrary(activation?.agent)   // 递归护栏
answer: (activation) =>  inLibrary(activation?.agent)
```

- `memory_*` 不做 when 限制：决策会话里也要检索记忆。
- 用户手动在记忆库目录开会话，同样只有 `dsh_decision_answer`（符合「打开就能看/能答」）。
- 路径不可解析（配置为空/非法）→ `inLibrary` 一律 false，不会把宿主会话误判成记忆库。

## 3. 决策会话生命周期

| 环节 | 实现 |
| --- | --- |
| 分钥匙 | 按调用方会话 cwd（项目）分一条会话；同一项目复用 |
| TTL | 空闲超过 `sessionTtlHours`（默认 12）才新开；旧会话不删、可查看 |
| 冷会话接回 | `agents.resume` + `agentOptions`（provider/model 由 `modelRouteOf(调用方 agent)` 取） |
| 标题 | `决策 · <调用方项目名>`，侧边栏可见 |
| 权限 | `permissionPresets` workspace-write + `sandboxPolicy` 注册可写根（记忆库目录） |
| 卸载 | 插件卸载只释放管理器；**不 dispose** 会话 |
| 超时 | `dsh_decision_ask` 到点返回 `pending`；待答登记保留 30 分钟宽限，迟到回答仍落盘 |

新建/恢复必须带 `agentOptions`（`provider` / `model`）：dsh 不会自己给插件会话挑模型，
缺了第一回合就抛 `has no provider/model`（2026-12-10 真机故障）。回归探针：
`probe/probe-session.mjs`。

## 4. 调用路径：`dsh_decision_ask`

1. 归一化参数（`normalizeQuestion`：type 推断、options 校验、questionId 生成）。
2. `modelRouteOf(agent)` 取路由；`resolveLibraryPath` 得到记忆库目录并确保骨架存在。
3. `sessions.acquire(key, dir, callerCwd, route)` 找到/新建决策会话。
4. 投进 `buildAskPrompt`（问题、类型、选项、context、约束、questionId、decisionId，
   并要求先查记忆、必须用 `dsh_decision_answer` 交付、禁止自己写文件）。
5. `pending.add` 登记 → `race(回答 promise, 超时, abort)`。
6. 结果：`decided / need_info / pending`，`toAskResult` + `compactJson` 返回给宿主。

超时**不取消**决策会话；`pending` 不等于同意。

## 5. 调用路径：`dsh_decision_answer`

1. 按本会话 id 取待答表；空 → 报错（只在被提问后可用）。
2. `pickEntry` 精确配对 `questionId`（带 id 就按 id；没带必须恰好一条）。
3. `validateAnswer` 硬校验：single 恰好 1 个、multi ≥1、`selected` 逐字等于选项标签、
   `rejected` 不能与 `selected` 重叠、`need_info` 必须列 missing、confidence 0–1。
4. `decided` → 组记录 → `POST /api/decisions`：
   - 成功：服务落盘并重建 `MEMORY.md`，返回 `uri/path`；
   - 失败（服务不可达）：**兜底本地写** `decisions/<id>.md`（`lib/records.js`，
     与 v0.1 同格式），返回 `note: 记忆服务离线，已本地落盘`；
     服务恢复后扫描即可见，**不重复追加**（同一 id 覆盖）。
5. `pending.settle` 交付（超时条目 `delivered:false`，仍落盘）。

## 6. 兜底写盘（唯一例外）

- 触发条件：仅 `dsh_decision_answer` 落盘且 REST 不可达/失败。
- 内容：`decisions/<id>.md` 的 front-matter + 结论正文（`renderRecord`）。
- 不做：不写 `MEMORY.md`（服务恢复后由服务重建）、不写记忆条目。
- 返回里必须带 `note`，探针断言这一点。

## 7. REST 代理层（`lib/proxy.js`）

```js
requestMemory({ config, path, body, method = 'POST', timeoutMs = 15000 })
  base = config.serverURL.get()（去尾 /）
  headers.authorization = Bearer config.userToken（仅非空时）
  headers['x-sg-mem-user-id'] = config.userId（仅非空时）
  abort 超时；非 2xx → Error(message 取响应 message/error)
```

错误分三类：

| 情况 | 工具结果 |
| --- | --- |
| 连接失败 / 超时 | `记忆服务不可达（<url>），先启动 dsh-memory 服务（README 有启动命令）` |
| 401 | `记忆服务拒绝访问（401）：核对 user_id / user_token` |
| 403 | `记忆服务拒绝访问（403）：user_id 与 user_token 不匹配` |
| 400/500 带 message | 原样透传后端 message（如「同名记忆已存在…」） |

代理超时默认 15s；`memory_search` 可能因向量补算耗时，交给后端自己控制。

## 8. 设置页（`client.js`）

行 id 仍为 `decision`（`configForms.get('decision')` 必须逐字匹配）。

| 字段 | 控件 | 默认 | 说明 |
| --- | --- | --- | --- |
| 服务地址（全局） | 文本框 | `http://127.0.0.1:31799` | REST 根 |
| 用户 ID（全局） | 文本框 | 空 | `X-SG-MEM-User-Id`，多用户模式必填 |
| 用户令牌（全局） | 密码框 | 空 | `Authorization: Bearer`，与用户 ID 成对 |
| 记忆库（服务端） | 只读文本 | — | 测试连接后显示 `/health.dataDir`，不可配置 |
| 会话过期（小时） | 数字 | 12 | 决策会话 TTL |
| 默认等待（秒） | 数字 | 600 | dsh_decision_ask 等待上限，-1 不限 |
| 测试连接 | 按钮 | — | `GET <服务地址>/health`（带身份头），显示条目数/捕获行/向量状态与服务端库目录 |

保存走 `ctx.configForms.get('decision').set(字段, 值)` → `settings.mutate`；字段全是
`.volatile()`，保存即生效，不用重启 dsh。

## 8.4 多用户与令牌

后端开了 `multiUser` 后，鉴权是**两个参数**：`user_id` + `user_token`
（工作区配置 `server.user_id` / `server.user_token`，或插件设置 `userId` / `userToken`）。
每个用户看到的是自己的 `users/<id>/` 记忆库。令牌不对 → 401；`user_id` 与令牌不匹配 → 403。
管理员令牌只用于后端 `/api/users`，不能读记忆。

## 8.5 客户端配置文件（全局 / 工作区）

DSH 客户端支持两层配置文件，用来覆盖设置页里的服务地址、令牌、记忆库路径与捕获开关；
插件、独立 CLI、stdio MCP 读同一套文件。

| 层 | 路径 | 作用 | 生效范围 |
| --- | --- | --- | --- |
| 全局 | `${XDG_CONFIG_HOME:-~/.config}/sg-mem/config.json` | 本机默认值 | 所有项目 |
| 工作区 | 会话 cwd 向上的最近 `.ag-mem/config.json` | 项目级覆盖 | 该项目及其子目录 |

### 查找规则

- **全局**：固定读 `~/.config/sg-mem/config.json`（`XDG_CONFIG_HOME` 有值时优先）；不存在就跳过。
- **工作区**：从会话 cwd 开始逐级向上找 `.ag-mem/config.json`，用**最近的一份**（像 `.git`，子目录覆盖上层）。
- 两层都没有时，完全按插件设置页运行，不报错。
- 文件按「路径 + mtime」缓存；保存后下一次工具调用 / 决策 / 捕获自动生效，无需重启宿主。

### 字段（两层同构）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `version` | number | 配置版本，当前 `1`；未知版本按兼容处理 |
| `server.url` | string | sg-mem 服务地址，覆盖 `serverURL` |
| `server.user_id` | string | 用户 ID，覆盖 `userId` |
| `server.user_token` | string | 用户令牌，覆盖 `userToken`（旧写法 `server.token` 仍兼容） |
| `capture.enabled` | boolean | 本范围是否参与对话自动捕获；`false` 时该目录的会话不上报 |

未知字段忽略；值类型不对的字段同样忽略（不会让整份配置失效）。

### 优先级

```
工作区 .ag-mem/config.json
  > 全局 ~/.config/sg-mem/config.json
  > 插件设置页（serverURL / userId / userToken）
  > 内置默认（http://127.0.0.1:31799、$DSH_HOME/decision-library）
```

同一字段只有更高层出现时才覆盖；没写的字段继续向下继承。

### 示例

全局（`~/.config/sg-mem/config.json`）：

```json
{
  "version": 1,
  "server": { "url": "http://127.0.0.1:31799", "token": "sgm_xxx" },
  "capture": { "enabled": true }
}
```

工作区（`<project>/.ag-mem/config.json`，只覆盖需要改的字段）：

```json
{
  "version": 1,
  "memory": { "path": "/data/ai/dsh/decision_library/users/dongasai-xxxx" },
  "capture": { "enabled": false }
}
```

（令牌用全局的；这个项目单独换记忆库并关闭捕获。）

### 热更新与生效范围

- 插件在每次 `memory_*` 工具调用、`dsh_decision_ask`、捕获上报时现读现算，按 path+mtime 缓存；
  改文件后**下一次调用**即生效。
- `capture.enabled` 在 `turn/end` 上报前判断，关闭后只影响后续轮次，不影响已捕获内容。
- 设置页里的字段仍然生效，只是被更高层配置文件覆盖。

### 与多用户的关系

后端开 `multiUser` 后，`server.user_token`（+ `server.user_id`）决定这个范围属于哪个用户：
插件发起的记忆读写、决策记录、对话捕获都会落到该用户的 `users/<id>/` 记忆库。
令牌缺失或无效时返回 401，`user_id` 不匹配返回 403，不会回退到别的用户。

### 记忆库目录不在这里

记忆库目录由**服务端** `--data-dir` 决定（多用户下是 `users/<id>/`），配置文件里没有这个字段。
客户端启动时 `GET /health` 取 `dataDir` 作为决策会话 cwd，并缓存到
`<DSH_HOME>/state/sg-mem/library-dir.json`（重启后谓词立即可用）。

## 9. 配置字段（`index.js` Config）

全部是**全局**字段（项目级覆盖写在 `.ag-mem/config.json`）；记忆库目录不在此列，由服务端决定。

| 字段 | 默认 | volatile |
| --- | --- | --- |
| `serverURL` | `http://127.0.0.1:31799` | ✓ |
| `userId` | `''` | ✓ |
| `userToken` | `''` | ✓ |
| `captureEnabled` | `true` | ✓（自动捕获开关；改后需重启宿主让订阅生效） |
| `sessionTtlHours` | 12 | ✓ |
| `defaultTimeoutSeconds` | 600 | ✓ |
| `maxPending` | 8 | ✓ |
| `maxQuestionBytes` | 32768 | ✓ |

## 9.5 对话自动捕获

`lib/capture.js` 订阅 `session/event`，`turn/end` 聚合本轮真实 user/assistant 文本，
`POST /api/capture` 给服务端（脱敏后落 `captures/*.jsonl`）。冷启动保护、跳过记忆库会话、
失败只 warn。详见后端 `docs/capture.md`。

## 10. 探针与验证

| 探针 | 覆盖 |
| --- | --- |
| `probe/probe-core.mjs` | 路径展开/同目录判定、骨架、状态文件、记录渲染、`validateAnswer`、`pickEntry`、可见性谓词 |
| `probe/probe-apply.mjs` | `apply` 装配：8 个工具注册、when 谓词、关自动表单、启动补骨架 |
| `probe/probe-client.mjs` | 设置页（假 `window` + 迷你 React）：字段读写、选择目录、测试连接、保存 |
| `probe/probe-session.mjs` | `agents.create/resume` 必带 `agentOptions` 回归 |
| `probe/probe-proxy.mjs` | 起一个假后端：6 个工具代理的入参/出参、错误映射、决策记录 POST 与离线兜底 |
| `probe/probe-toolname.mjs` | 工具名注册链（历史保留） |

真机清单（服务已启动、dsh 已重启）：

1. 设置页改服务地址/令牌 → 测试连接立即变色；改记忆库路径 → 可见性跟着变。
2. 宿主会话：`memory_write → memory_search → memory_read → memory_edit → memory_forget` 闭环。
3. `dsh_decision_ask`：返回 `status=decided`、`selected`、`recordPath`；记录出现在 `decisions/` 与 `MEMORY.md`。
4. 记忆库会话侧边栏可打开；会话里只有 `dsh_decision_answer`（没有 `dsh_decision_ask`）。
5. 停掉服务：`memory_*` 给出「不可达」错误；`dsh_decision_answer` 本地兜底并带 note。
6. 重启服务后：兜底记录可被 `memory_search` 检索到。

## 11. 改动联动

- 改工具入参/出参 → 同步本文件 §1、`docs/design.md` §5、`README.md` 工具表、`probe-proxy.mjs`。
- 改可见性 → 同步 `index.js makeVisibilityPredicates`、`probe-core.mjs`、本文件 §2。
- 改会话参数（acquire 签名、agentOptions）→ 同步 `lib/tools.js`、`index.js`、`probe-session.mjs`。
- 改设置页字段 → 同步 `client.js`、本文件 §8、`README.md` 设置页表。
- 改兜底写盘 → 同步 `lib/records.js`、`probe-proxy.mjs`、本文件 §6。
