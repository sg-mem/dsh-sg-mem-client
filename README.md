# dsh-sg-mem-client · DSH 客户端

**简单记忆（sg-mem）的 DSH 客户端**：薄代理，注册 **12 个记忆工具** + **1 个通用 `ask`**
+ 会话开始自动召回 + 对话自动捕获 + 「设置 → 简单记忆」一页。

契约版本：sg-mem **0.6.0**（`GET /health` 的 `version`），见服务端
`sg-mem-server/docs/client-api.md`：API key（`sgm_...`）+ 空间（`sp_...`）。

后端服务在另一仓库：`/data/ai/sg-mem/sg-mem-server`（默认 `127.0.0.1:31799`）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `memory_write` / `read` / `edit` / `search` / `list` / `forget` | 记忆增删改查，逐字映射 `/api/v1/memory/*` |
| `memory_overview` / `share` / `recall` / `reflect` | 总览、共享到公共层、会话开始召回（不调 LLM）、服务器端召回（可选 LLM） |
| `memory_soul` / `memory_soul_write` | 人物画像（性格/语气/默认偏好）读取与提交合并；画像不参与检索 |
| `ask` | 服务器端决策：检索记忆 + LLM 选结论（只返回结论，不落决策档案） |

全部会话可见（服务端按密钥的空间授权判可见范围），没有 `when` 谓词。

## 会话开始召回

每个**顶层会话**的第一轮第一步，注册在 `agent/pre-step` 上的钩子会调一次
`POST /api/v1/memory/recall`，把返回的记忆片段（`text`）与人物画像（`soul`）作为
**两条独立的 user 上下文消息**插到本轮用户输入之后（画像不混进记忆条目）。

- 作用域：`project_id`（工作区配置里显式指定时才带）> `pwd`（会话 cwd）> `server`（本机名）> 全局；
  未标注作用域的条目按全局兜底召回；
- 每个会话只注入一次（子代理会话、空轮次不注入）；失败只 `console.warn`（60s 节流），不阻断本轮；
- 关闭：插件配置 `recallEnabled:false`，或项目 `.ag-mem/config.json` 的 `recall.enabled:false`。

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
- 空间 ID（`sp_...`；密钥只授权 1 个空间时可留空）
- 默认项目标识（`project_id`，写入作用域与召回匹配用；可留空）
- 对话自动捕获开关
- 会话开始自动召回开关
- 测试连接（`GET /health` + `GET /api/v1/space`，显示版本/空间/身份）

## 工作区配置

项目里放一份 `.ag-mem/config.json`（向上查找，最近一份生效），插件/CLI/stdio MCP 共用：

```json
{"version":2,
 "server":{"url":"http://127.0.0.1:31799","api_key":"sgm_xxx","space":"sp_xxx"},
 "capture":{"enabled":true},
 "recall":{"enabled":true,"project_id":"sg-mem"},
 "soul":{"enabled":true,"layer":"self"}}
```

优先级：工作区 > 全局 `${XDG_CONFIG_HOME:-~/.config}/sg-mem/config.json` > 插件设置。

## 自动捕获

插件订阅 `session/event`，在 `turn/end` 把本轮 user/assistant 消息脱敏后上报
`POST /api/v1/capture`；服务端落 `captures/YYYY-MM-DD.jsonl`，蒸馏另开关（默认关）。
详见服务端 `docs/capture.md`。

## 开发与验证

```bash
node probe/probe-apply.mjs       # 装配：13 个工具 + 召回 + 捕获 + 设置页开关
node probe/probe-proxy.mjs       # 12 个记忆工具路径/请求头/作用域/错误映射
node probe/probe-ask.mjs         # ask 参数、映射、失败路径
node probe/probe-recall.mjs      # 会话开始召回与画像注入
node probe/probe-client.mjs      # 设置页（假 window + 迷你 React）
node probe/probe-workspace.mjs   # 两层配置、捕获/召回/画像开关
node probe/probe-capture.mjs     # 捕获事件聚合
node probe/probe-toolname.mjs    # 工具名注册链（历史保留）

python3 probe/live-server.py     # 起临时 sg-mem 服务（桩 LLM）跑 probe-live.mjs
```

文档：[docs/client.md](docs/client.md)。

## 许可

MIT。
