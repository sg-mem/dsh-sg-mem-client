# dsh-sg-mem-client · DSH 客户端

**简单记忆（sg-mem）的 DSH 客户端**：薄客户端，注册 7 个记忆工具（代理 sg-mem 服务的
REST）+ 2 个 dsh 特色工具（`dsh_decision_ask` / `dsh_decision_answer`，把问题交给一条真正的
dsh 会话，先查记忆再分析）。另有对话自动捕获上报、设置页。

后端服务在另一仓库：`/data/ai/dsh/sg-mem`（`sg-mem` 服务，默认 `127.0.0.1:31799`）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `memory_write` / `read` / `edit` / `search` / `list` / `forget` | 记忆读写与检索，一一映射后端 REST |
| `dsh_decision_ask` / `dsh_decision_answer` | 决策会话：提问交给记忆库会话，结论落盘并交回 |

可见性：`memory_*` 全部会话可见；`dsh_decision_ask` 在记忆库目录里隐藏（递归护栏）；
`dsh_decision_answer` 只在记忆库目录会话里可见。

## 安装

```bash
# profile 里加依赖（link 指向本仓库）
# "dependencies": { "@dongasai/dsh-sg-mem-client": "link:/data/ai/dsh/dsh-sg-mem-client" }
# 并把 "@dongasai/dsh-sg-mem-client" 加进 bundles 列表
```

行 id 必须是 `decision`（`cordis.patch.yml`），浏览器侧 `configForms.get('decision')`
逐字依赖它。

## 设置

设置 → 简单记忆：

- 记忆库路径、服务地址（`http://127.0.0.1:31799`）、访问令牌
- 会话过期（小时）、默认等待（秒）
- 测试连接

## 工作区配置

项目里放一份 `.ag-mem/config.json`（向上查找，最近一份生效），插件/CLI/stdio MCP 共用：

```json
{"version":1,"server":{"url":"http://127.0.0.1:31799","token":""},
 "memory":{"path":"/data/ai/dsh/decision_library"},"capture":{"enabled":true}}
```

## 自动捕获

插件订阅 `session/event`，在 `turn/end` 把本轮 user/assistant 消息脱敏后上报
`POST /api/capture`；服务端落 `captures/YYYY-MM-DD.jsonl`，蒸馏另开关（默认关）。
详见后端 `docs/capture.md`。

## 开发与验证

```bash
node probe/probe-core.mjs
node probe/probe-client.mjs
node probe/probe-apply.mjs
node probe/probe-session.mjs
node probe/probe-proxy.mjs
node probe/probe-toolname.mjs
```

CLI/stdio MCP 在独立仓库 `/data/ai/dsh/sg-mem-cli`（读同一份 `.ag-mem/config.json`）。

文档：[docs/client.md](docs/client.md)。

## 许可

MIT。
