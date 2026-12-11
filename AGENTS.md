# dsh-sg-mem-client · agent 约束

`简单记忆（sg-mem）`的 DSH 客户端仓库。后端服务在 `/data/ai/dsh/sg-mem`（Python，REST）。
设计见 `docs/client.md`；后端契约见 `sg-mem/docs/design.md`。

## 硬约束

1. **行 id 不能改**：`cordis.patch.yml` 必须是 `id: decision`；浏览器侧
   `configForms.get('decision')` 逐字依赖它。
2. **配置字段全部 `.volatile()`**：面板保存即生效，读一律 `config.x.get()`，不缓存路径/URL。
3. **服务是唯一写入者**：插件不解析、不存储记忆；唯一写盘例外是 `dsh_decision_answer`
   落盘时服务不可达的兜底（`decisions/<id>.md`，返回带 `note`）。
4. **`when` 谓词不抛、不 await、不缓存**：`memory_*` 全可见；`dsh_decision_ask` 在记忆库
   目录隐藏；`dsh_decision_answer` 只在记忆库目录可见。
5. **决策会话不 dispose**：留在侧边栏，插件重载靠 `agents.resume` 接回。
6. **超时不取消决策会话**：`pending` 不等于同意，迟到回答仍落盘。
7. **两个决策工具不声明 `isConcurrencySafe`**；`dsh_decision_ask` 不声明 `timeoutMs`。
8. **新建/恢复会话必须带 `agentOptions.provider/model`**（缺了真机抛 `has no provider/model`）。
9. **工具输出必须无损 JSON**：`undefined` 会让宿主整条拒收，返回前 `compactJson`。
10. **不引入新依赖**：只 import 需要的 `@deepseek-ai/*`；新依赖先在探针里验证解析。

## 自动捕获

- 订阅 `session/event`（`turn/start / user/message / assistant/message / turn/end`），
  `turn/end` 提取本轮真实 user/assistant 文本，POST `/api/capture`。
- 冷启动保护：只捕获插件启动之后的事件；跳过记忆库目录里的会话。
- 上报失败只 `console.warn`，不阻断会话；脱敏在服务端做（`redact.py`）。

## 验证

```bash
node probe/probe-core.mjs      # 路径/骨架/状态/记录/校验/配对/可见性
node probe/probe-client.mjs    # 浏览器半边
node probe/probe-apply.mjs     # 装配（8 工具 + when + 启动补骨架）
node probe/probe-session.mjs   # agentOptions 回归
node probe/probe-proxy.mjs     # 7 个工具代理 + 决策落盘
node probe/probe-capture.mjs   # 自动捕获：事件缓冲/消息提取/上报/跳过规则
node probe/probe-toolname.mjs  # 历史保留
```

改完 `index.js` / `lib/*.js` 必须重启 dsh；后端改完重启服务。

## 改动联动

- 改工具入参 → 同步 `docs/client.md`、后端 `docs/design.md` §5、`README.md`、`probe-proxy.mjs`
- 改可见性 → 同步 `index.js`、`probe-core.mjs`、`docs/client.md`
- 改捕获事件 → 同步 `lib/capture.js`、`probe-capture.mjs`、后端 `docs/capture.md`
- 改设置页 → 同步 `client.js`、`docs/client.md`、`README.md`
