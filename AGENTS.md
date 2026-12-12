# dsh-sg-mem-client · agent 约束

`简单记忆（sg-mem）`的 DSH 客户端仓库。后端服务在 `/data/ai/sg-mem/sg-mem-server`（Python，REST）。
契约以服务端 `docs/client-api.md` 为准（0.6.0）；客户端设计见 `docs/client.md`。

## 硬约束

1. **行 id 不能改**：`cordis.patch.yml` 必须是 `id: decision`；浏览器侧
   `configForms.get('decision')` 逐字依赖它。
2. **配置字段全部 `.volatile()`**：面板保存即生效，读一律 `config.x.get()`，不缓存路径/URL/密钥。
3. **服务是唯一写入者**：插件不解析、不存储记忆，也不写任何记忆文件；没有本地兜底写盘。
4. **工具输出必须无损 JSON**：`undefined` 会让宿主整条拒收，返回前 `compactJson`。
5. **不声明 `isConcurrencySafe`**：服务端按空间串行/加锁，声明了反而鼓励模型并发撞车。
6. **不新增 `when` 谓词**：可见范围由服务端按 API key 的空间授权决定。
7. **REST 路径只用 `/api/v1/*`**：`/api/memory`、`/api/decisions`、`/api/capture` 是 0.5 旧路径，已 404。
8. **鉴权只有 API key + 空间**：`Authorization: Bearer sgm_...`、`X-SG-MEM-Space: sp_...`；
   不再发送 `X-SG-MEM-User-Id` / `user_id`。
9. **显式指定空间时必须断言响应 `spaceId`**：不一致直接报错，不允许悄悄落错库。
10. **不引入新依赖**：只 import 需要的 `@deepseek-ai/*`；新依赖先在探针里验证解析。

## 自动捕获

- 订阅 `session/event`（`turn/start / user/message / assistant/message / turn/end`），
  `turn/end` 提取本轮真实 user/assistant 文本，POST `/api/v1/capture`。
- 冷启动保护：只捕获插件启动之后的事件；跳过插件注入的 user 消息；空轮次不上报。
- 工作区 `capture.enabled:false` 跳过；上报失败只 `console.warn`（60s 节流），不阻断会话；脱敏在服务端做。

## 验证

```bash
node probe/probe-apply.mjs      # 装配（11 工具 + 捕获 + 关自动表单）
node probe/probe-proxy.mjs      # 10 个记忆工具路径/头/错误映射/空间断言
node probe/probe-ask.mjs        # ask 参数/映射/失败路径
node probe/probe-client.mjs     # 浏览器半边（设置页）
node probe/probe-workspace.mjs  # 两层配置 + 捕获开关
node probe/probe-capture.mjs    # 捕获事件
node probe/probe-toolname.mjs   # 历史保留
python3 probe/live-server.py    # 起临时 sg-mem（桩 LLM）跑真机联调
```

改完 `index.js` / `lib/*.js` 必须重启 dsh。服务端契约变了先跑 `python3 probe/live-server.py`。

## 改动联动

- 改工具入参 → 同步 `docs/client.md` §1、服务端 `docs/client-api.md`、`README.md`、`probe-proxy.mjs`
- 改鉴权/空间/错误码 → 同步 `lib/proxy.js`、`docs/client.md` §2、`probe-proxy.mjs`
- 改配置字段 → 同步 `index.js`、`client.js`、`lib/workspace-config.js`、`docs/client.md` §3/§5/§6、`probe-workspace.mjs`
- 改捕获事件 → 同步 `lib/capture.js`、`probe-capture.mjs`、服务端 `docs/capture.md`
- 改设置页 → 同步 `client.js`、`docs/client.md` §5、`README.md`
