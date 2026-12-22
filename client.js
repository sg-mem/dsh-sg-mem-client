/**
 * @module @dongasai/dsh-sg-mem-client/client
 *
 * **浏览器半边：「设置 → 简单记忆」一页。**
 *
 * 配置行（全部**全局**字段；项目级覆盖写在 `<项目>/.ag-mem/config.json`）：
 *   1. 服务地址（`http://127.0.0.1:31799`）
 *   2. API 密钥（`Authorization: Bearer sgm_...`）
 *   3. 空间 ID（`X-SG-MEM-Space`；多空间密钥必填）
 *   4. 默认项目标识（写入作用域 / 召回匹配用的 `project_id`）
 *   5. 对话自动捕获（开关）
 *   6. 会话开始自动注入：记忆召回 / 人物画像 / 技能摘要三个独立开关
 *   7. 测试连接（宿主 `POST /api/sg-mem/workspace` `action:test`，由宿主进程发起
 *      `GET /health` + `GET /api/v1/space`，显示服务版本与当前空间/身份）
 *
 * 写入走官方通路：`ctx.configForms.get('decision')` → `set(字段, 值)` → 远端
 * `settings.mutate`。`ns` 必须逐字等于 profile 里那行插件的 id（`cordis.patch.yml` 里是
 * `decision`），不是包名。
 *
 * 所有字段都是 `volatile()`：保存成功即生效，不用重启 dsh；读一律读快照（不缓存）。
 */
window.__ModuleLoader__.load({
  id: '@dongasai/dsh-sg-mem-client',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'decision'
    /** 右栏工作区面板的 tab 类型 id（也是 body 注册的 key）。 */
    const TAB_ID = '@dongasai/dsh-sg-mem-client/workspace-panel'
    /** 右栏 tab 的 kind。 */
    const TAB_KIND = 'sg-mem-workspace'
    /** 全局面板的主列 key（侧栏图标 id 必须一致）。 */
    const PANEL_ID = 'sg-mem'
    /** 会话视图「召回信息」的 tab id（也是 conversation.view 的 key）。 */
    const RECALL_VIEW_ID = 'sg-mem-recall'
    /** 宿主投影 key（lib/recall-projection.js 的 RECALL_INFO_PROJECTION_KEY）。 */
    const RECALL_PROJECTION_KEY = 'sgMemRecall'
    /** 宿主召回诊断接口（lib/recall-diagnostics.js 的 RECALL_INFO_ROUTE）。 */
    const RECALL_INFO_ROUTE = '/api/sg-mem/recall-info'
    /** 三类召回上下文（source.kind → 字典 key），顺序固定。 */
    const RECALL_KINDS = [
      { kind: 'sg-mem-recall', key: 'recallKindMemory' },
      { kind: 'sg-mem-soul', key: 'recallKindSoul' },
      { kind: 'sg-mem-skill', key: 'recallKindSkill' }
    ]

    /** 两个面板共用的样式（class 名 sgm-*，颜色全走主题 token）。 */
    const PANEL_CSS = `
.sgm { color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 1.5; }
.sgm-page { padding: 28px 24px 64px; box-sizing: border-box; height: 100%; overflow-y: auto; overscroll-behavior: contain; background: color-mix(in srgb, var(--dsw-alias-bg-base) 96%, #000 4%); }
.sgm-body { max-width: 860px; margin: 0 auto; }
.sgm-head { margin-bottom: 6px; }
.sgm-title { margin: 0 0 6px; font-size: 20px; font-weight: 600; letter-spacing: .2px; }
.sgm-sub { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.sgm-card { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; padding: 18px 20px; margin-top: 14px; box-shadow: 0 1px 2px rgba(0,0,0,.04), 0 8px 24px rgba(0,0,0,.03); }
.sgm-card-title { margin: 0; font-size: 14px; font-weight: 600; }
.sgm-row { padding: 12px 0; border-top: 1px solid var(--dsw-alias-border-l1); }
.sgm-card > .sgm-row:first-of-type { border-top: 0; padding-top: 6px; }
.sgm-label { font-size: 13px; font-weight: 500; margin-bottom: 2px; }
.sgm-hint { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.55; }
.sgm-field { display: flex; gap: 8px; align-items: center; margin-top: 7px; }
.sgm-input { flex: 1 1 auto; min-width: 0; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; outline: none; transition: border-color .15s ease, box-shadow .15s ease; }
.sgm-input:focus { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent); }
.sgm-input:disabled { opacity: .55; cursor: not-allowed; }
.sgm-select { flex: 0 1 320px; cursor: pointer; }
.sgm-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 14px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; cursor: pointer; transition: background .15s ease, opacity .15s ease; white-space: nowrap; }
.sgm-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.sgm-btn:disabled { opacity: .45; cursor: default; }
.sgm-card-footer { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-top: 12px; padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l1); }
.sgm-icon { width: 32px; height: 32px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; transition: background .15s ease, color .15s ease; }
.sgm-icon:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.sgm-icon:disabled { opacity: .45; cursor: default; }
.sgm-toggles { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; margin-top: 8px; }
.sgm-toggle { display: flex; gap: 10px; align-items: flex-start; padding: 11px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); cursor: pointer; }
.sgm-toggle input { margin: 2px 0 0; accent-color: var(--dsw-alias-brand-primary); }
.sgm-toggle-body { display: grid; gap: 2px; }
.sgm-toggle-title { font-size: 13px; font-weight: 500; }
.sgm-msg { margin: 0; font-size: 12px; }
.sgm-msg-ok { color: var(--dsw-alias-state-success-primary); }
.sgm-msg-error { color: var(--dsw-alias-state-error-primary); }
.sgm-notice { margin: 0 0 10px; padding: 9px 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; }
.sgm-side { padding: 12px; height: 100%; overflow: auto; box-sizing: border-box; }
.sgm-side .sgm-card { padding: 12px; border-radius: 10px; margin-top: 10px; }
.sgm-side .sgm-row { padding: 9px 0; }
.sgm-side .sgm-input { padding: 6px 8px; font-size: 12.5px; }
.sgm-side .sgm-btn { padding: 5px 9px; font-size: 12px; }
.sgm-side .sgm-field { margin-top: 5px; }
.sgm-side .sgm-toggles { grid-template-columns: 1fr; }
.sgm-root { display: inline-block; padding: 6px 9px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; word-break: break-all; }
.sgm-recall-view { display: block; flex: 1 0 auto; height: auto; min-height: 0; overflow: visible; overscroll-behavior: auto; padding-top: 24px; }
.sgm-section-title { margin: 20px 0 0; font-size: 13px; font-weight: 600; letter-spacing: .2px; }
.sgm-kv { display: grid; gap: 6px; margin-top: 10px; }
.sgm-kv-row { display: flex; gap: 10px; align-items: baseline; }
.sgm-kv-label { flex: 0 0 112px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.sgm-kv-value { min-width: 0; font-size: 12.5px; overflow-wrap: anywhere; word-break: break-word; }
.sgm-api-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
.sgm-api-kind { font-size: 13px; font-weight: 600; }
.sgm-api-meta { color: var(--dsw-alias-label-secondary); font-size: 12px; margin-top: 4px; overflow-wrap: anywhere; }
.sgm-api-block { margin-top: 8px; }
.sgm-api-block-title { color: var(--dsw-alias-label-secondary); font-size: 12px; margin-bottom: 4px; }
.sgm-code { margin: 0; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11.5px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; max-height: 320px; overflow: auto; }
.sgm-badge { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11.5px; white-space: nowrap; }
.sgm-badge-ok { color: var(--dsw-alias-state-success-primary); }
.sgm-badge-error { color: var(--dsw-alias-state-error-primary); }
.sgm-recall-view .sgm-msg-error { color: var(--dsw-alias-state-error-primary); }
.sgm-recall-summary { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.sgm-pill { display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }
.sgm-recall-card { margin-top: 14px; }
.sgm-recall-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.sgm-recall-kind { display: inline-flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; }
.sgm-recall-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-brand-primary); flex: none; }
.sgm-recall-count { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.sgm-recall-item { margin-top: 10px; }
.sgm-recall-item + .sgm-recall-item { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 10px; }
.sgm-recall-item-meta { color: var(--dsw-alias-label-secondary); font-size: 12px; margin-bottom: 6px; }
.sgm-recall-text { margin: 0; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 12.5px; line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; overflow-x: auto; }
.sgm-recall-missing { margin: 4px 0 0; }
`

    const zh = {
      nav: '简单记忆',
      recallTabTitle: '召回信息',
      recallTitle: '会话召回信息',
      recallSubtitle: '本会话开始时由 sg-mem 注入的上下文（来自会话日志，只读）：记忆召回、人物画像与可用技能摘要。',
      recallKindMemory: '记忆召回',
      recallKindSoul: '人物画像',
      recallKindSkill: '技能摘要',
      recallSummaryBlocks: '{n} 块已注入',
      recallSummaryChars: '共 {n} 字符',
      recallItemMetaTime: '注入时间 {time}',
      recallItemMetaSeq: '日志 #{seq}',
      recallItemMetaChars: '{n} 字符',
      recallWaitingTitle: '等待宿主提供召回信息',
      recallWaitingHint: '宿主还没有注册召回信息投影（sgMemRecall）。如果页面刷新后仍停在这里，请重启 dsh，让新版本的宿主插件生效。',
      recallEmptyTitle: '本会话还没有召回信息',
      recallEmptyHint: '只有顶层会话的第一轮第一步会注入；总开关或对应块的开关关闭、子代理会话、空轮次、请求失败时都不会出现。注入完成后，本页会显示当时送给模型的原文。',
      recallMissingTitle: '本会话未注入的块',
      recallNotInjected: '未注入（开关关闭、内容为空或请求失败）',
      recallSwitchesTitle: '生效开关（本会话）',
      recallApiTitle: 'API 请求与返回',
      recallAssembledTitle: '组装结果（实际注入）',
      recallDiagnosticsLoading: '正在读取本会话的开关与请求明细…',
      recallDiagnosticsMissing: '宿主没有本会话的开关/请求明细：本会话的召回发生在旧版本插件，或宿主重启后诊断已丢失。下面仍会显示会话日志里的组装结果。',
      recallDiagnosticsError: '请求明细接口不可用（宿主可能未加载新版，或接口调用失败）。下面仍会显示会话日志里的组装结果。',
      recallDiagnosticsUnavailable: '缺少会话 id，无法读取开关与请求明细。',
      recallSwitchMaster: '总开关',
      recallSwitchScope: '召回策略',
      recallSwitchPrompt: '检索词模板',
      recallSwitchSoulLayer: '人物画像层',
      recallSwitchSkills: '技能条数 / 预算',
      recallSwitchProjectRoot: '项目根',
      recallSwitchCwd: '工作目录',
      recallSwitchProjectId: '项目标识',
      recallSwitchMachineId: '本机标识',
      recallSwitchSources: '配置来源',
      recallSwitchWarnings: '配置告警',
      recallSwitchNotSet: '（未设置）',
      recallSwitchNone: '无',
      recallSwitchMasterOff: '总开关已关闭，本会话没有注入任何上下文。',
      recallApiOk: '成功',
      recallApiFailed: '失败',
      recallApiRequestBody: '请求体',
      recallApiResponse: '返回',
      recallApiNoBody: '（无请求体）',
      recallApiNoResponse: '（无响应体）',
      recallApiNoRequests: '本会话没有发起召回请求。',
      recallApiSkippedMaster: '总开关关闭，未发起任何请求。',
      recallApiSkippedAllOff: '记忆、人物画像、技能摘要三块开关全关，未发起任何请求。',
      recallTruncated: '…（已截断，共 {n} 字符）',
      recallRefresh: '刷新开关与请求明细',
      intro: 'sg-mem 的 DSH 客户端：记忆工具与 ask 都代理到 sg-mem 服务（API 密钥 + 空间）。这里是全局默认；工作区级配置在右侧栏「简单记忆 · 工作区」里改。',
      urlLabel: '服务地址（全局）',
      urlHint: 'sg-mem 后端地址，默认 http://127.0.0.1:31799。项目级地址写 <项目>/.ag-mem/config.local.json（可提交的 config.json 不生效）。连接是整组生效的：项目层只要写了 server.url，就整组用项目层的 url/密钥/空间，不会拿面板的密钥去连项目服务器。',
      keyLabel: 'API 密钥（全局）',
      showKey: '显示密钥',
      hideKey: '隐藏密钥',
      keyHint: '后台「我的密钥」创建的 sgm_... 密钥；创建时已授权空间。项目级密钥只能写 .ag-mem/config.local.json（私有层，不提交）。',
      spaceLabel: '空间名/标题（全局）',
      spaceHint: '填空间 name、空间标题或 sp_... ID；密钥只授权 1 个空间时可留空，授权多个空间时必填（否则服务端返回 space_required）。名称须是当前密钥可访问的空间，重名时请用 ID。',
      captureLabel: '对话自动捕获',
      captureHint: '开启后每轮结束把本轮 user/assistant 消息脱敏上报到服务端 captures/；项目级可用 .ag-mem/config.json 的 capture.enabled 关闭。',
      recallLabel: '会话开始自动召回记忆',
      recallHint: '开启后每个新会话的第一轮调一次 memory/recall，只把相关记忆注入上下文（不调 LLM）；人物画像与技能摘要各有独立开关。项目级可用 recall.enabled 关闭。',
      soulLabel: '会话开始注入人物画像',
      soulHint: '开启后每个新会话的第一轮单独读一次人物画像（SOUL.md）并作为独立上下文消息注入；不读记忆、不调 LLM。项目级可用 soul.enabled 关闭。',
      skillsLabel: '会话开始注入可用技能摘要',
      skillsHint: '开启后每个新会话的第一轮单独拉一次已发布技能摘要并作为独立上下文消息注入（有检索词按相关度、否则按最近更新取）；正文由模型按需调用 skill_read。项目级可用 skills.enabled 关闭。',
      scopeModeLabel: '召回组织策略',
      scopeModeHint: '三档（服务端执行）：只本工作区 / 本工作区 + 少量本机与用户级（默认）/ 工作区 + 本机 + 用户级取满。项目级可用 recall.scope_mode 覆盖。',
      scopeModeWorkspace: '只本工作区',
      scopeModeMixed: '本工作区 + 少量本机/用户级（默认）',
      scopeModeFull: '工作区 + 本机 + 用户级',
      projectLabel: '默认项目标识',
      projectHint: '作用域 project_id（写/召回/检索/捕获共用；留空时服务端按 git 身份自动推导，例如 github.com-sg-mem-dsh-sg-mem-client）。项目级用 project.id 覆盖。',
      machineLabel: '本机标识',
      machineHint: '作用域 server（本机/实例名），默认取主机名。项目级用 machine.id 覆盖；留空 = 主机名。',
      initHint: '项目初始化：在工作区根目录运行 sg-mem init，生成 .ag-mem/config.json 与 .ag-mem/.gitignore（幂等，不覆盖已有修改）。',
      wsTitle: '项目配置（工作区）',
      wsRootLabel: '当前工作区',
      wsNoSession: '当前面板没有会话上下文，定位不到工作区；请在这个会话里打开右侧栏面板。',
      wsRead: '读取配置',
      wsInit: '初始化本项目',
      wsInitHint: '生成 .ag-mem/config.json 与 .ag-mem/.gitignore（白名单）；已存在且内容不同只告警，不覆盖。',
      wsRepair: '一键修复',
      wsRepairHint: '清理废弃/未知键、把 config.json 里的 server.* 迁移到 config.local.json，并补齐 .gitignore 白名单（只改当前工作区；合法字段保留）。',
      wsRepairNothing: '没有需要修复的项。',
      wsRepairDone: '已修复：',
      wsRepairRemain: '仍需人工处理：',
      wsRepairFailed: '修复失败：',
      wsBusy: '处理中…',
      wsUnavailable: '宿主接口不可用：重启 dsh 让新版本生效。',
      wsNoWorkspace: '这个目录还没有 .ag-mem（点「初始化本项目」生成）。',
      wsSources: '生效层：',
      wsSourceGlobal: '全局配置',
      wsSourceWorkspace: '.ag-mem/config.json',
      wsSourceLocal: '.ag-mem/config.local.json',
      wsNotes: '告警：',
      wsGitignore: '.gitignore 白名单：',
      wsScope: '作用域：',
      wsConn: '连接组：',
      wsConnValue: '{source}：{url}（密钥 {key}，空间 {space}）',
      wsConnNone: '无（用全局面板配置）',
      wsConnNoKey: '无',
      wsConnNoSpace: '空（服务端按密钥推导）',
      wsScopeLocal: '项目 {project}（来源 {via}）· 本机 {machine} · 目录 {pwd}',
      wsScopeServer: '服务端解析：项目 {project}（来源 {via}）· 机器 {server}',
      wsScopeError: '服务端解析失败：',
      wsInitDone: '初始化完成：',
      wsInitWarn: '需要人工确认：',
      save: '保存',
      test: '测试连接',
      testing: '测试中…',
      saved: '已保存，立即生效。',
      saveFailed: '保存失败：配置可能刚被别处改过，或该字段不可写。',
      testOk: '连接成功：服务 v{version}；空间 {space}（{spaceId}）；用户 {user} / 角色 {role} / 记忆范围 {access}。',
      testOkNoSpace: '服务可达（v{version}），但空间没有解析成功：{message}',
      on: '开启',
      off: '关闭',
      testFailed: '连接失败：',
      unavailable: '简单记忆设置当前不可用（可能加载中，或本 profile 不允许改配置）。',
      readOnly: '当前 profile 不允许改配置，只能查看。',
      loading: '正在读取配置…',
      cardConnection: '连接',
      cardDefaults: '默认与作用域',
      cardBehavior: '开关与召回',
      wsTabTitle: '简单记忆 · 工作区',
      wsTabDescription: '管理当前工作区的 .ag-mem 配置：行为开关与连接组',
      wsPanelHint: '这里是工作区级配置（写 .ag-mem/config.json 与 config.local.json）。连接是整组生效的：本地层写了 server.url，就整组用本层的 url/密钥/空间，不会拿全局密钥去连本地服务器。',
      wsRefresh: '刷新',
      wsBehavior: '行为开关（.ag-mem，含私有层覆盖）',
      wsConnectionSection: '连接（.ag-mem/config.local.json）',
      wsConnectionFrom: '{source} · {url} · 空间 {space}',
      wsKeySet: '已配置（留空 = 不改）',
      wsKeyUnset: '未配置',
      wsNoLocalConnection: '本工作区没有本地连接配置，上面是当前生效的配置。',
      wsAddLocalConnection: '新建本地连接',
      wsSourcePanel: '全局面板',
      wsEffectiveKey: '生效密钥',
      wsKeyConfigured: '已配置',
      wsCleanConnection: '清理连接配置',
      wsCleanConnectionHint: '删除 .ag-mem/config.local.json 里的 server.*（地址/密钥/空间），其它行为配置保留；之后回落到生效的全局配置。',
      wsCleanDone: '已清理本地连接配置，现在使用生效的全局配置。',
      wsCleanFailed: '清理失败：',
      wsClearKey: '清除密钥',
      wsKeyGlobalOnly: '密钥来自全局面板（不在本工作区），请到「简单记忆」全局面板查看。',
      wsSaved: '已保存，立即生效。',
      wsSavedWarn: '已保存，但需要留意：',
      wsSourceGlobal: '全局配置',
      wsSourceWorkspace: '.ag-mem/config.json',
      wsSourceLocal: '.ag-mem/config.local.json',
      fieldEnabled: '总开关（本目录退出记忆）',
      fieldCapture: '对话自动捕获',
      fieldRecall: '会话开始自动召回记忆',
      fieldScopeMode: '召回组织策略',
      fieldProject: '项目标识（作用域）',
      fieldMachine: '本机标识（作用域）',
      fieldQueryPrompt: '召回检索词模板',
      fieldSoul: '会话开始注入人物画像',
      fieldSoulLayer: '画像层',
      fieldSkills: '会话开始注入可用技能摘要',
      fieldUrl: '服务地址（覆盖全局）',
      fieldKey: 'API 密钥（只写私有层）',
      fieldSpace: '空间名/标题',
      soulSelf: '个人（self）',
      soulSpace: '团队（space）'
    }

    const en = {
      nav: 'Simple memory',
      recallTabTitle: 'Recall info',
      recallTitle: 'Session recall info',
      recallSubtitle: 'Context injected by sg-mem at the start of this session (read-only, from the session log): recalled memories, persona profile, and available skill summaries.',
      recallKindMemory: 'Memory recall',
      recallKindSoul: 'Persona profile',
      recallKindSkill: 'Skill summaries',
      recallSummaryBlocks: '{n} blocks injected',
      recallSummaryChars: '{n} characters total',
      recallItemMetaTime: 'Injected {time}',
      recallItemMetaSeq: 'Log #{seq}',
      recallItemMetaChars: '{n} characters',
      recallWaitingTitle: 'Waiting for host recall info',
      recallWaitingHint: 'The host has not registered the recall-info projection (sgMemRecall) yet. If this page still shows this after a refresh, restart dsh so the new host plugin takes effect.',
      recallEmptyTitle: 'No recall info in this session yet',
      recallEmptyHint: 'Only the first step of the first turn of a top-level session injects recall. Nothing appears when the master switch or a block switch is off, for a subagent session, for an empty turn, or when the request fails. Once injected, this page shows the exact text sent to the model.',
      recallMissingTitle: 'Blocks not injected in this session',
      recallNotInjected: 'Not injected (switch off, empty content, or request failed)',
      recallSwitchesTitle: 'Effective switches (this session)',
      recallApiTitle: 'API requests & responses',
      recallAssembledTitle: 'Assembled result (actually injected)',
      recallDiagnosticsLoading: 'Reading this session’s switches and request details…',
      recallDiagnosticsMissing: 'The host has no switch/request details for this session: its recall ran on an older plugin version, or the host restarted and the diagnostics were lost. The assembled result from the session log is still shown below.',
      recallDiagnosticsError: 'The request-details endpoint is unavailable (the host may not have loaded the new version, or the call failed). The assembled result from the session log is still shown below.',
      recallDiagnosticsUnavailable: 'No session id, so switches and request details cannot be read.',
      recallSwitchMaster: 'Master switch',
      recallSwitchScope: 'Recall scope strategy',
      recallSwitchPrompt: 'Recall query template',
      recallSwitchSoulLayer: 'Persona profile layer',
      recallSwitchSkills: 'Skill count / budget',
      recallSwitchProjectRoot: 'Project root',
      recallSwitchCwd: 'Working directory',
      recallSwitchProjectId: 'Project id',
      recallSwitchMachineId: 'Machine id',
      recallSwitchSources: 'Config sources',
      recallSwitchWarnings: 'Config warnings',
      recallSwitchNotSet: '(not set)',
      recallSwitchNone: 'none',
      recallSwitchMasterOff: 'The master switch is off; nothing was injected into this session.',
      recallApiOk: 'OK',
      recallApiFailed: 'Failed',
      recallApiRequestBody: 'Request body',
      recallApiResponse: 'Response',
      recallApiNoBody: '(no request body)',
      recallApiNoResponse: '(no response body)',
      recallApiNoRequests: 'No recall requests were made in this session.',
      recallApiSkippedMaster: 'Master switch off; no request was made.',
      recallApiSkippedAllOff: 'Memory, persona profile and skill summaries are all off; no request was made.',
      recallTruncated: '… (truncated; {n} characters total)',
      recallRefresh: 'Refresh switches & request details',
      intro: 'DSH client for sg-mem: memory tools and ask proxy to the sg-mem service (API key + space). These are global defaults; workspace-level config lives in the right sidebar “Simple memory · Workspace”.',
      urlLabel: 'Service URL (global)',
      urlHint: 'sg-mem backend address, default http://127.0.0.1:31799. Project overrides go in <project>/.ag-mem/config.local.json (the committable config.json is stripped). A connection is atomic: once a project layer sets server.url, its url/key/space are used as one group, never mixed with the panel key.',
      keyLabel: 'API key (global)',
      showKey: 'Show key',
      hideKey: 'Hide key',
      keyHint: 'An sgm_... key created in the admin console; the space grants are baked into the key. Project override: server.api_key in .ag-mem/config.local.json only.',
      spaceLabel: 'Space name / title (global)',
      spaceHint: 'Space name, space title, or an sp_... id. Leave empty when the key grants exactly one space; required when it grants several (otherwise space_required). Use the id when two granted spaces share a name or title.',
      captureLabel: 'Auto capture',
      captureHint: 'When on, each finished turn reports its user/assistant messages (redacted server-side) into captures/. Projects can disable it via capture.enabled.',
      recallLabel: 'Recall memories at session start',
      recallHint: 'When on, the first turn of every new session calls memory/recall once and injects relevant memories only (no LLM); the persona profile and skill summaries have their own toggles. Projects can disable it via recall.enabled.',
      soulLabel: 'Inject the persona at session start',
      soulHint: 'When on, the first turn of every new session reads the persona profile (SOUL.md) once and injects it as a separate context message; no memories, no LLM call. Projects can disable it via soul.enabled.',
      skillsLabel: 'Inject skill summaries at session start',
      skillsHint: 'When on, the first turn of every new session fetches published skill summaries (ranked by the session query when present, otherwise most recently updated) as a separate context message; the model calls skill_read to load a full body. Projects can disable it via skills.enabled.',
      scopeModeLabel: 'Recall scope strategy',
      scopeModeHint: 'Three tiers (server-side): workspace only / workspace plus a little machine & user level (default) / workspace + machine + user filled up. Project override: recall.scope_mode.',
      scopeModeWorkspace: 'Workspace only',
      scopeModeMixed: 'Workspace + a little machine/user (default)',
      scopeModeFull: 'Workspace + machine + user',
      projectLabel: 'Default project id',
      projectHint: 'Scope project_id (write/recall/search/capture). Leave empty and the server derives it from the git identity (e.g. github.com-sg-mem-dsh-sg-mem-client). Project override: project.id.',
      machineLabel: 'This machine',
      machineHint: 'Scope server (machine/instance name), defaults to the hostname. Project override: machine.id.',
      initHint: 'Project init: run sg-mem init at the workspace root to create .ag-mem/config.json and .ag-mem/.gitignore (idempotent, never overwrites your edits).',
      wsTitle: 'Project config (workspace)',
      wsRootLabel: 'Current workspace',
      wsNoSession: 'This panel has no session context, so the workspace cannot be resolved.',
      wsRead: 'Read config',
      wsInit: 'Initialize project',
      wsInitHint: 'Creates .ag-mem/config.json and the .ag-mem/.gitignore whitelist; differing files only warn, never overwritten.',
      wsRepair: 'Fix with one click',
      wsRepairHint: 'Removes obsolete/unknown keys, moves server.* out of config.json into config.local.json, and restores the .gitignore whitelist. Only touches this workspace; valid fields are kept.',
      wsRepairNothing: 'Nothing to fix.',
      wsRepairDone: 'Fixed: ',
      wsRepairRemain: 'Still needs attention: ',
      wsRepairFailed: 'Repair failed: ',
      wsBusy: 'Working…',
      wsUnavailable: 'Host API unavailable: restart dsh so the new version takes effect.',
      wsNoWorkspace: 'No .ag-mem here yet (use “Initialize project”).',
      wsSources: 'Layers: ',
      wsSourceGlobal: 'global config',
      wsSourceWorkspace: '.ag-mem/config.json',
      wsSourceLocal: '.ag-mem/config.local.json',
      wsNotes: 'Warnings: ',
      wsGitignore: '.gitignore whitelist: ',
      wsScope: 'Scope: ',
      wsConn: 'Connection group: ',
      wsConnValue: '{source}: {url} (key {key}, space {space})',
      wsConnNone: 'none (using the global settings panel)',
      wsConnNoKey: 'none',
      wsConnNoSpace: 'empty (the server derives it from the key)',
      wsScopeLocal: 'project {project} (via {via}) · machine {machine} · dir {pwd}',
      wsScopeServer: 'Server resolved: project {project} (via {via}) · machine {server}',
      wsScopeError: 'Server resolution failed: ',
      wsInitDone: 'Initialized: ',
      wsInitWarn: 'Needs attention: ',
      save: 'Save',
      test: 'Test connection',
      testing: 'Testing…',
      saved: 'Saved. Applied immediately.',
      saveFailed: 'Save failed: the configuration may have changed elsewhere, or the field is not writable.',
      testOk: 'Connected: service v{version}; space {space} ({spaceId}); user {user} / role {role} / memory scope {access}.',
      testOkNoSpace: 'Service reachable (v{version}), but the space could not be resolved: {message}',
      on: 'On',
      off: 'Off',
      testFailed: 'Connection failed: ',
      unavailable: 'Simple memory settings are unavailable (still loading, or this profile does not allow configuration edits).',
      readOnly: 'This profile does not allow configuration edits; viewing only.',
      loading: 'Reading configuration…',
      cardConnection: 'Connection',
      cardDefaults: 'Defaults & scope',
      cardBehavior: 'Switches & recall',
      wsTabTitle: 'Simple memory · Workspace',
      wsTabDescription: 'Manage this workspace’s .ag-mem config: behaviour switches and the connection group',
      wsPanelHint: 'Workspace-level config (writes .ag-mem/config.json and config.local.json). A connection is atomic: once this layer sets server.url, its url/key/space are used as one group and the global key is never sent to it.',
      wsRefresh: 'Refresh',
      wsBehavior: 'Behaviour (.ag-mem, including local overrides)',
      wsConnectionSection: 'Connection (.ag-mem/config.local.json)',
      wsConnectionFrom: '{source} · {url} · space {space}',
      wsKeySet: 'set (leave empty to keep)',
      wsKeyUnset: 'not set',
      wsNoLocalConnection: 'No local connection in this workspace; the effective config is shown above.',
      wsAddLocalConnection: 'Add local connection',
      wsSourcePanel: 'global panel',
      wsEffectiveKey: 'Effective key',
      wsKeyConfigured: 'set',
      wsCleanConnection: 'Clear connection config',
      wsCleanConnectionHint: 'Removes server.* (URL/key/space) from .ag-mem/config.local.json; other behaviour settings are kept. Falls back to the effective global config.',
      wsCleanDone: 'Local connection config cleared; the effective global config is now used.',
      wsCleanFailed: 'Clear failed: ',
      wsClearKey: 'Clear key',
      wsKeyGlobalOnly: 'The key comes from the global panel, not this workspace; view it in “Simple memory”.',
      wsSaved: 'Saved. Applied immediately.',
      wsSavedWarn: 'Saved, but note: ',
      wsSourceGlobal: 'global config',
      wsSourceWorkspace: '.ag-mem/config.json',
      wsSourceLocal: '.ag-mem/config.local.json',
      fieldEnabled: 'Master switch (this directory opts out)',
      fieldCapture: 'Auto capture',
      fieldRecall: 'Recall at session start',
      fieldScopeMode: 'Recall scope strategy',
      fieldProject: 'Project id (scope)',
      fieldMachine: 'This machine (scope)',
      fieldQueryPrompt: 'Recall query template',
      fieldSoul: 'Inject persona profile',
      fieldSoulLayer: 'Profile layer',
      fieldSkills: 'Include available skill summaries in recall',
      fieldUrl: 'Service URL (overrides global)',
      fieldKey: 'API key (local layer only)',
      fieldSpace: 'Space name / title',
      soulSelf: 'Self',
      soulSpace: 'Space'
    }

    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'decision: dictionaries')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'decision-library',
        order: 50,
        label: () => t('nav'),
        locale: NS
      }, makeSection(ctx)))

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'decision-library',
        locale: NS
      }, SimpleMemoryIcon))

      // 全局面板：主列页面 + 侧栏图标（和其他插件的全局面板同一入口）。
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS
      }, makeSection(ctx)))

      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 70,
        locale: NS,
        label: () => t('nav')
      }, SimpleMemoryIcon))

      // 会话视图「召回信息」：会话 tab 行里的只读页，数据来自宿主投影 sgMemRecall。
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: RECALL_VIEW_ID,
        order: 50,
        locale: NS,
        label: () => t('recallTabTitle')
      }, makeRecallView(ctx)))

      // 右栏「简单记忆 · 工作区」：工作区级配置（.ag-mem 两层的读写）。
      // 侧栏标签体系由 dsh-client-ui-sidebar-right 提供；没有它就只保留全局面板。
      /** 在持有 `sidebarRightTabs` 的上下文里注册 tab 类型 + body。 */
      const registerPanel = (host) => {
        const tabs = host.sidebarRightTabs
        if (tabs === undefined || tabs === null || typeof tabs.register !== 'function') return
        host.effect(() => {
          const disposeType = tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => t('wsTabTitle'),
            guide: [{
              id: 'workspace',
              order: 60,
              title: () => t('wsTabTitle'),
              description: () => t('wsTabDescription')
            }]
          })
          const disposeBody = host.slots.inject('sidebar.right.pane.tab', () => host.slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            locale: NS
          }, makeWorkspaceTab(ctx)))
          return () => {
            disposeBody?.()
            disposeType?.()
          }
        }, 'decision: workspace panel tab')
      }
      if (typeof ctx.inject === 'function') {
        // 等 sidebarRightTabs 就绪再注册（插件可能先于右侧栏加载）。
        ctx.inject(['sidebarRightTabs'], (child) => registerPanel(child))
      } else {
        ctx.effect(() => registerPanel(ctx), 'decision: workspace panel tab')
      }
    }

    /** 会话视图「召回信息」：开关/API 诊断（宿主内存）+ 三类注入上下文原文（会话日志投影）。 */
    function makeRecallView(ctx) {
      const t = ctx.locale.bind(NS)
      const jsonText = (value, max = 20000) => {
        let text
        try {
          text = JSON.stringify(value, null, 2)
        } catch {
          text = String(value)
        }
        if (typeof text !== 'string') text = String(text)
        if (text.length <= max) return text
        return `${text.slice(0, max)}\n${t('recallTruncated', { n: text.length })}`
      }
      const switchText = (value) => value === true ? t('on') : t('off')
      const scopeText = (mode) => mode === 'workspace'
        ? t('scopeModeWorkspace')
        : mode === 'full' ? t('scopeModeFull') : t('scopeModeMixed')
      const soulLayerText = (layer) => layer === 'space' ? t('soulSpace') : t('soulSelf')
      const requestKindText = (kind) => kind === 'memory'
        ? t('recallKindMemory')
        : kind === 'soul' ? t('recallKindSoul') : kind === 'skills' ? t('recallKindSkill') : String(kind)
      return function RecallInfoView({ useProjection, sessionId }) {
        const info = typeof useProjection === 'function' ? useProjection(RECALL_PROJECTION_KEY) : undefined
        const items = Array.isArray(info?.items)
          ? info.items.filter((item) => item !== null && typeof item === 'object')
          : []
        const [diagnostics, setDiagnostics] = React.useState(null)
        const [diagnosticsState, setDiagnosticsState] = React.useState('loading')
        const [refreshToken, setRefreshToken] = React.useState(0)
        React.useEffect(() => {
          let cancelled = false
          const id = typeof sessionId === 'string' ? sessionId : ''
          if (id === '') {
            setDiagnostics(null)
            setDiagnosticsState('unavailable')
            return () => { cancelled = true }
          }
          setDiagnosticsState('loading')
          fetch(RECALL_INFO_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: id })
          })
            .then(async (response) => {
              let payload = null
              try {
                payload = await response.json()
              } catch {
                payload = null
              }
              if (!response.ok || payload?.ok !== true) {
                throw new Error(typeof payload?.message === 'string' ? payload.message : `HTTP ${response.status}`)
              }
              return payload
            })
            .then((payload) => {
              if (cancelled) return
              setDiagnostics(payload.diagnostics ?? null)
              setDiagnosticsState('ready')
            })
            .catch(() => {
              if (cancelled) return
              setDiagnostics(null)
              setDiagnosticsState('error')
            })
          return () => { cancelled = true }
        }, [sessionId, items.length, refreshToken])

        const charsOf = (list) => list.reduce((sum, item) => sum + (typeof item.text === 'string' ? item.text.length : 0), 0)
        const timeText = (time) => {
          if (typeof time !== 'number' || !Number.isFinite(time) || time <= 0) return ''
          try {
            return new Date(time).toLocaleString()
          } catch {
            return new Date(time).toISOString()
          }
        }
        const blocks = RECALL_KINDS.map((definition) => ({
          kind: definition.kind,
          label: t(definition.key),
          items: items.filter((item) => item.kind === definition.kind)
        }))
        const present = blocks.filter((block) => block.items.length > 0)
        const missing = blocks.filter((block) => block.items.length === 0)
        const totalChars = present.reduce((sum, block) => sum + charsOf(block.items), 0)
        const totalItems = present.reduce((sum, block) => sum + block.items.length, 0)

        const sections = []
        const diagnosticsReady = diagnosticsState === 'ready' && diagnostics !== null
        if (!diagnosticsReady) {
          const statusText = diagnosticsState === 'error'
            ? t('recallDiagnosticsError')
            : diagnosticsState === 'unavailable'
              ? t('recallDiagnosticsUnavailable')
              : diagnosticsState === 'ready'
                ? t('recallDiagnosticsMissing')
                : t('recallDiagnosticsLoading')
          sections.push(h('h2', { key: 'diagnostics-title', className: 'sgm-section-title' }, t('recallSwitchesTitle')))
          sections.push(h('div', { key: 'diagnostics-card', className: 'sgm-card' },
            h('p', { className: 'sgm-hint', style: { margin: 0 } }, statusText)))
        } else {
          const switches = diagnostics.switches !== null && typeof diagnostics.switches === 'object' ? diagnostics.switches : {}
          const rows = []
          const addRow = (label, value) => {
            rows.push(h('div', { key: `row-${rows.length}`, className: 'sgm-kv-row' },
              h('span', { className: 'sgm-kv-label' }, label),
              h('span', { className: 'sgm-kv-value' }, value)))
          }
          addRow(t('recallSwitchMaster'), switchText(switches.enabled))
          const applied = switches.applied !== null && typeof switches.applied === 'object' ? switches.applied : {}
          addRow(t('recallKindMemory'), switchText(applied.memory))
          addRow(t('recallKindSoul'), switchText(applied.soul))
          addRow(t('recallKindSkill'), switchText(applied.skills))
          addRow(t('recallSwitchScope'), scopeText(switches.recallScopeMode))
          if (typeof switches.recallQueryPrompt === 'string' && switches.recallQueryPrompt.trim() !== '') {
            addRow(t('recallSwitchPrompt'), switches.recallQueryPrompt)
          }
          addRow(t('recallSwitchSoulLayer'), soulLayerText(switches.soulLayer))
          addRow(t('recallSwitchSkills'), `${switches.skillsLimit ?? '?'} / ${switches.skillsBudgetChars ?? '?'}`)
          addRow(t('recallSwitchProjectRoot'), typeof switches.projectRoot === 'string' && switches.projectRoot !== '' ? switches.projectRoot : t('recallSwitchNotSet'))
          addRow(t('recallSwitchCwd'), typeof switches.cwd === 'string' && switches.cwd !== '' ? switches.cwd : t('recallSwitchNotSet'))
          if (typeof switches.projectId === 'string' && switches.projectId !== '') addRow(t('recallSwitchProjectId'), switches.projectId)
          if (typeof switches.machineId === 'string' && switches.machineId !== '') addRow(t('recallSwitchMachineId'), switches.machineId)
          const sources = Array.isArray(switches.configSources) ? switches.configSources : []
          addRow(t('recallSwitchSources'), sources.length > 0 ? sources.join(' · ') : t('recallSwitchNone'))
          const warnings = Array.isArray(switches.warnings) ? switches.warnings : []
          if (warnings.length > 0) addRow(t('recallSwitchWarnings'), warnings.join('；'))
          sections.push(h('h2', { key: 'switches-title', className: 'sgm-section-title' }, t('recallSwitchesTitle')))
          sections.push(h('div', { key: 'switches-card', className: 'sgm-card' },
            switches.enabled === false
              ? h('p', { className: 'sgm-hint', style: { margin: '0 0 8px' } }, t('recallSwitchMasterOff'))
              : null,
            h('div', { className: 'sgm-kv' }, rows)))

          sections.push(h('h2', { key: 'api-title', className: 'sgm-section-title' }, t('recallApiTitle')))
          const requestOrder = { memory: 0, soul: 1, skills: 2 }
          const requests = (Array.isArray(diagnostics.requests) ? diagnostics.requests : [])
            .filter((request) => request !== null && typeof request === 'object')
            .sort((left, right) => (requestOrder[left.kind] ?? 9) - (requestOrder[right.kind] ?? 9))
          if (requests.length === 0) {
            const skippedText = diagnostics.skipped === 'master-off'
              ? t('recallApiSkippedMaster')
              : diagnostics.skipped === 'all-blocks-off'
                ? t('recallApiSkippedAllOff')
                : t('recallApiNoRequests')
            sections.push(h('div', { key: 'api-empty', className: 'sgm-card' },
              h('p', { className: 'sgm-hint', style: { margin: 0 } }, skippedText)))
          } else {
            requests.forEach((request, index) => {
              const ok = request.ok !== false && (request.error === null || request.error === undefined)
              const metaParts = []
              if (typeof request.method === 'string' && request.method !== '') metaParts.push(request.method)
              if (typeof request.path === 'string' && request.path !== '') metaParts.push(request.path)
              if (typeof request.status === 'number') metaParts.push(`HTTP ${request.status}`)
              if (typeof request.durationMs === 'number') metaParts.push(`${request.durationMs} ms`)
              const hasResponse = request.response !== undefined && request.response !== null
              const responseShown = hasResponse
                ? jsonText(request.response)
                : (typeof request.responseText === 'string' && request.responseText !== ''
                  ? request.responseText
                  : (typeof request.error === 'string' && request.error !== '' ? request.error : t('recallApiNoResponse')))
              sections.push(h('div', { key: `api-${index}`, className: 'sgm-card sgm-recall-card' },
                h('div', { className: 'sgm-api-head' },
                  h('span', { className: 'sgm-api-kind' }, requestKindText(request.kind)),
                  h('span', { className: `sgm-badge ${ok ? 'sgm-badge-ok' : 'sgm-badge-error'}` }, ok ? t('recallApiOk') : t('recallApiFailed'))),
                metaParts.length > 0 ? h('div', { className: 'sgm-api-meta' }, metaParts.join(' · ')) : null,
                h('div', { className: 'sgm-api-block' },
                  h('div', { className: 'sgm-api-block-title' }, t('recallApiRequestBody')),
                  h('pre', { className: 'sgm-code' },
                    request.requestBody === null || request.requestBody === undefined
                      ? t('recallApiNoBody')
                      : jsonText(request.requestBody))),
                h('div', { className: 'sgm-api-block' },
                  h('div', { className: 'sgm-api-block-title' }, t('recallApiResponse')),
                  h('pre', { className: 'sgm-code' }, responseShown)),
                typeof request.error === 'string' && request.error !== '' && hasResponse
                  ? h('p', { className: 'sgm-msg sgm-msg-error', style: { margin: '8px 0 0' } }, request.error)
                  : null))
            })
          }
        }

        const assembled = []
        if (info === undefined) {
          assembled.push(h('div', { key: 'waiting', className: 'sgm-card' },
            h('h2', { className: 'sgm-card-title' }, t('recallWaitingTitle')),
            h('p', { className: 'sgm-hint', style: { margin: '6px 0 0' } }, t('recallWaitingHint'))))
        } else if (present.length === 0) {
          assembled.push(h('div', { key: 'empty', className: 'sgm-card' },
            h('h2', { className: 'sgm-card-title' }, t('recallEmptyTitle')),
            h('p', { className: 'sgm-hint', style: { margin: '6px 0 0' } }, t('recallEmptyHint'))))
        } else {
          for (const block of present) {
            assembled.push(h('section', { key: block.kind, className: 'sgm-card sgm-recall-card' },
              h('div', { className: 'sgm-recall-head' },
                h('span', { className: 'sgm-recall-kind' },
                  h('span', { className: 'sgm-recall-dot', 'aria-hidden': true }),
                  block.label),
                h('span', { className: 'sgm-recall-count' },
                  `${t('recallSummaryBlocks', { n: block.items.length })} · ${t('recallSummaryChars', { n: charsOf(block.items) })}`)),
              block.items.map((item, index) => {
                const time = timeText(item.time)
                const chars = typeof item.text === 'string' ? item.text.length : 0
                const meta = [
                  time === '' ? '' : t('recallItemMetaTime', { time }),
                  t('recallItemMetaSeq', { seq: item.seq ?? 0 }),
                  t('recallItemMetaChars', { n: chars })
                ].filter((part) => part !== '').join(' · ')
                return h('div', { key: item.seq ?? index, className: 'sgm-recall-item' },
                  h('div', { className: 'sgm-recall-item-meta' }, meta),
                  h('div', { className: 'sgm-recall-text' }, typeof item.text === 'string' ? item.text : ''))
              })))
          }
          if (missing.length > 0) {
            assembled.push(h('div', { key: 'missing', className: 'sgm-card' },
              h('h2', { className: 'sgm-card-title' }, t('recallMissingTitle')),
              missing.map((block) => h('p', { key: block.kind, className: 'sgm-hint sgm-recall-missing' },
                `${block.label} · ${t('recallNotInjected')}`))))
          }
        }
        sections.push(h('h2', { key: 'assembled-title', className: 'sgm-section-title' }, t('recallAssembledTitle')))
        sections.push(...assembled)

        return h('div', { className: 'sgm sgm-page sgm-recall-view' },
          h('style', { key: 'css' }, PANEL_CSS),
          h('div', { className: 'sgm-body' },
            h('div', { className: 'sgm-head' },
              h('h1', { className: 'sgm-title' }, t('recallTitle')),
              h('p', { className: 'sgm-sub' }, t('recallSubtitle')),
              h('button', {
                type: 'button',
                className: 'sgm-btn',
                style: { marginTop: '10px' },
                onClick: () => setRefreshToken((value) => value + 1)
              }, t('recallRefresh'))),
            info !== undefined && present.length > 0
              ? h('div', { className: 'sgm-recall-summary' },
                h('span', { className: 'sgm-pill' }, t('recallSummaryBlocks', { n: totalItems })),
                h('span', { className: 'sgm-pill' }, t('recallSummaryChars', { n: totalChars })))
              : null,
            sections))
      }
    }

    /** 一页配置。所有值都读 `configForms` 快照，不缓存。 */
    function makeSection(ctx) {
      return function SimpleMemorySection({ t: translate }) {
        const t = typeof translate === 'function' ? translate : (key) => key
        const form = ctx.configForms.get('decision')
        const snapshot = React.useSyncExternalStore(
          (listener) => form.subscribe(listener),
          () => form.getSnapshot()
        )
        const value = snapshot.value ?? {}

        const [url, setUrl] = React.useState('')
        const [apiKey, setApiKey] = React.useState('')
        const [space, setSpace] = React.useState('')
        const [capture, setCapture] = React.useState(true)
        const [recall, setRecall] = React.useState(true)
        const [soul, setSoul] = React.useState(true)
        const [skills, setSkills] = React.useState(true)
        const [project, setProject] = React.useState('')
        const [machine, setMachine] = React.useState('')
        const [message, setMessage] = React.useState(null)
        const [testing, setTesting] = React.useState(false)
        const [editing, setEditing] = React.useState(false)
        const [scopeMode, setScopeMode] = React.useState('mixed')
        const [showKey, setShowKey] = React.useState(false)

        React.useEffect(() => {
          if (editing) return
          if (typeof value.serverURL === 'string') setUrl(value.serverURL)
          if (typeof value.apiKey === 'string') setApiKey(value.apiKey)
          if (typeof value.spaceId === 'string') setSpace(value.spaceId)
          if (typeof value.captureEnabled === 'boolean') setCapture(value.captureEnabled)
          if (typeof value.recallEnabled === 'boolean') setRecall(value.recallEnabled)
          if (typeof value.soulEnabled === 'boolean') setSoul(value.soulEnabled)
          if (typeof value.skillsEnabled === 'boolean') setSkills(value.skillsEnabled)
          if (typeof value.recallScopeMode === 'string') setScopeMode(value.recallScopeMode)
          if (typeof value.projectId === 'string') setProject(value.projectId)
          if (typeof value.machineId === 'string') setMachine(value.machineId)
        }, [value.serverURL, value.apiKey, value.spaceId, value.captureEnabled, value.recallEnabled,
          value.soulEnabled, value.skillsEnabled, value.recallScopeMode, value.projectId, value.machineId, editing])

        if (snapshot.status === 'loading' || snapshot.status === 'idle') {
          return h('div', { className: 'sgm sgm-page' },
            h('style', { key: 'css' }, PANEL_CSS),
            h('div', { className: 'sgm-body' }, h('p', { className: 'sgm-sub' }, t('loading'))))
        }
        if (snapshot.status === 'unavailable') {
          return h('div', { className: 'sgm sgm-page' },
            h('style', { key: 'css' }, PANEL_CSS),
            h('div', { className: 'sgm-body' }, h('p', { className: 'sgm-sub' }, t('unavailable'))))
        }

        const writable = snapshot.writable === true
        const disabled = writable !== true

        /** 保存一个字段；失败给出可读原因。 */
        const save = async (field, next) => {
          setEditing(false)
          const ok = await form.set(field, next)
          setMessage(ok ? { kind: 'ok', text: t('saved') } : { kind: 'error', text: t('saveFailed') })
        }

        /**
         * 测试连接：**由宿主进程**发 GET /health + GET /api/v1/space（同源路由 `/api/sg-mem/workspace`）。
         *
         * 浏览器不直接连记忆服务：页面是 https 时直连 `http://<内网IP>:31799` 会被混合内容策略
         * 拦掉（Firefox 报 `NetworkError when attempting to fetch resource.`），请求根本出不去。
         * 这里只把面板里当前输入的地址/密钥/空间交给宿主，探测在宿主做。
         */
        const testConnection = async () => {
          setTesting(true)
          setMessage(null)
          try {
            const response = await fetch('/api/sg-mem/workspace', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                action: 'test',
                url: url.trim(),
                apiKey: apiKey.trim(),
                space: space.trim()
              })
            })
            const body = await response.json()
            if (body?.ok === true) {
              const current = body.space ?? {}
              setMessage({
                kind: 'ok',
                text: t('testOk')
                  .replace('{version}', typeof body.version === 'string' ? body.version : '?')
                  .replace('{space}', String(current.spaceTitle ?? current.spaceName ?? '—'))
                  .replace('{spaceId}', String(current.spaceId ?? body.spaceId ?? '—'))
                  .replace('{user}', String(current.name ?? '—'))
                  .replace('{role}', String(current.role ?? '—'))
                  .replace('{access}', String(current.memoryAccess ?? '—'))
              })
              return
            }
            const reason = typeof body?.message === 'string' && body.message !== ''
              ? body.message
              : `HTTP ${response.status}`
            if (typeof body?.version === 'string' && body.step === 'space') {
              setMessage({ kind: 'error', text: t('testOkNoSpace').replace('{version}', body.version).replace('{message}', reason) })
              return
            }
            setMessage({ kind: 'error', text: `${t('testFailed')}${reason}` })
          } catch (error) {
            setMessage({ kind: 'error', text: `${t('testFailed')}${error instanceof Error ? error.message : String(error)}` })
          } finally {
            setTesting(false)
          }
        }

        const row = (key, label, hint, control) => h('div', { key, className: 'sgm-row' },
          h('div', { className: 'sgm-label' }, label),
          hint === null || hint === undefined || hint === '' ? null : h('div', { className: 'sgm-hint' }, hint),
          control)

        const textRow = (key, labelKey, hintKey, current, setter, field, inputProps = {}, trailing = null) => row(
          key,
          t(labelKey),
          t(hintKey),
          h('div', { className: 'sgm-field' },
            h('input', {
              value: current,
              disabled,
              className: 'sgm-input',
              'aria-label': t(labelKey),
              onChange: (event) => {
                setEditing(true)
                setter(event.currentTarget.value)
                setMessage(null)
              },
              ...inputProps
            }),
            trailing,
            h('button', {
              type: 'button',
              disabled,
              className: 'sgm-btn',
              onClick: () => save(field, current)
            }, t('save'))))

        const urlRow = textRow('url', 'urlLabel', 'urlHint', url, setUrl, 'serverURL')
        const keyRow = textRow('apiKey', 'keyLabel', 'keyHint', apiKey, setApiKey, 'apiKey',
          { type: showKey ? 'text' : 'password' },
          h('button', {
            type: 'button',
            className: 'sgm-icon',
            disabled,
            'aria-label': showKey ? t('hideKey') : t('showKey'),
            title: showKey ? t('hideKey') : t('showKey'),
            onClick: () => setShowKey((current) => !current)
          }, EyeIcon({ off: showKey })))
        const spaceRow = textRow('space', 'spaceLabel', 'spaceHint', space, setSpace, 'spaceId')
        const projectRow = textRow('project', 'projectLabel', 'projectHint', project, setProject, 'projectId')
        const machineRow = textRow('machine', 'machineLabel', 'machineHint', machine, setMachine, 'machineId')

        /** 开关卡片（勾选即保存，不用再点保存）。 */
        const toggleRow = (key, labelKey, hintKey, checked, setter, field) => h('label', { key, className: 'sgm-toggle' },
          h('input', {
            type: 'checkbox',
            checked,
            disabled,
            'aria-label': t(labelKey),
            onChange: (event) => {
              const next = event.currentTarget.checked
              setEditing(true)
              setter(next)
              setMessage(null)
              void save(field, next)
            }
          }),
          h('span', { className: 'sgm-toggle-body' },
            h('span', { className: 'sgm-toggle-title' }, t(labelKey)),
            h('span', { className: 'sgm-hint' }, t(hintKey))))

        const captureRow = toggleRow('capture', 'captureLabel', 'captureHint', capture, setCapture, 'captureEnabled')
        const recallRow = toggleRow('recall', 'recallLabel', 'recallHint', recall, setRecall, 'recallEnabled')
        const soulRow = toggleRow('soul', 'soulLabel', 'soulHint', soul, setSoul, 'soulEnabled')
        const skillsRow = toggleRow('skills', 'skillsLabel', 'skillsHint', skills, setSkills, 'skillsEnabled')
        /** 召回组织策略：三档下拉，选中即保存。 */
        const scopeModeRow = row('scopeMode', t('scopeModeLabel'), t('scopeModeHint'),
          h('select', {
            value: scopeMode,
            disabled,
            className: 'sgm-input sgm-select',
            'aria-label': t('scopeModeLabel'),
            onChange: (event) => {
              const next = event.currentTarget.value
              setScopeMode(next)
              setMessage(null)
              void save('recallScopeMode', next)
            }
          },
          h('option', { value: 'workspace' }, t('scopeModeWorkspace')),
          h('option', { value: 'mixed' }, t('scopeModeMixed')),
          h('option', { value: 'full' }, t('scopeModeFull'))))

        const testRow = h('button', {
          type: 'button',
          disabled: disabled || testing,
          className: 'sgm-btn',
          onClick: testConnection
        }, testing ? t('testing') : t('test'))

        const notice = writable ? null : h('p', { className: 'sgm-notice' }, t('readOnly'))
        const feedback = message === null ? null : h('p', {
          className: message.kind === 'ok' ? 'sgm-msg sgm-msg-ok' : 'sgm-msg sgm-msg-error'
        }, message.text)

        const card = (key, title, children, extra) => h('section', { key, className: 'sgm-card' },
          h('h3', { className: 'sgm-card-title' }, title),
          children,
          extra === undefined ? null : extra)

        return h('div', { className: 'sgm sgm-page' },
          h('style', { key: 'css' }, PANEL_CSS),
          h('div', { className: 'sgm-body' },
            h('header', { className: 'sgm-head' },
              h('h2', { className: 'sgm-title' }, t('nav')),
              h('p', { className: 'sgm-sub' }, t('intro'))),
            notice,
            card('connection', t('cardConnection'), [urlRow, keyRow, spaceRow],
              h('div', { className: 'sgm-card-footer' }, testRow, feedback)),
            card('defaults', t('cardDefaults'), [projectRow, machineRow]),
            card('behavior', t('cardBehavior'), [
              h('div', { key: 'toggles', className: 'sgm-toggles' }, captureRow, recallRow, soulRow, skillsRow),
              scopeModeRow
            ])))
      }
    }

    /** 右栏工作区面板：读写当前工作区的 `.ag-mem` 两层配置（连接整组显示）。 */
    function makeWorkspaceTab(ctx) {
      return function SimpleMemoryWorkspacePanel(props) {
        const t = ctx.locale.bind(NS)
        const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
        const [root, setRoot] = React.useState('')
        const [status, setStatus] = React.useState(null)
        const [draft, setDraft] = React.useState({})
        const [keyDraft, setKeyDraft] = React.useState('')
        const [showKey, setShowKey] = React.useState(false)
        /** 当前明文是"点眼睛从宿主取的"还是用户手输的（关眼睛时只清前者）。 */
        const [revealed, setRevealed] = React.useState(false)
        const [message, setMessage] = React.useState(null)
        const [busy, setBusy] = React.useState(false)
        const [loading, setLoading] = React.useState(true)
        /** 本地层没有连接数据时默认收起输入框；点了「新建本地连接」才展开。 */
        const [showConnectionForm, setShowConnectionForm] = React.useState(false)

        // 没有文件层连接组时，真正生效的是全局面板（插件 Config）；订阅它的快照只读展示。
        const globalForm = typeof ctx.configForms?.get === 'function' ? ctx.configForms.get('decision') : null
        const globalSnapshot = React.useSyncExternalStore(
          (listener) => (typeof globalForm?.subscribe === 'function' ? globalForm.subscribe(listener) : () => {}),
          () => (typeof globalForm?.getSnapshot === 'function'
            ? globalForm.getSnapshot()
            : { status: 'unavailable', value: {} })
        )

        /** 调宿主路由（同源 fetch；失败给可读文案）。 */
        const call = React.useCallback(async (body) => {
          try {
            const response = await fetch('/api/sg-mem/workspace', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body)
            })
            if (response.status === 404) return { ok: false, message: t('wsUnavailable') }
            return await response.json()
          } catch {
            return { ok: false, message: t('wsUnavailable') }
          }
        }, [t])

        /** 用 status 回填表单（连接以外都用合并后的生效值）。 */
        const fill = React.useCallback((next) => {
          const values = next?.values ?? {}
          const conn = next?.connection ?? null
          setDraft({
            enabled: values.enabled !== false,
            'capture.enabled': values.captureEnabled !== false,
            'recall.enabled': values.recallEnabled !== false,
            'recall.scope_mode': typeof values.recallScopeMode === 'string' ? values.recallScopeMode : 'mixed',
            'project.id': typeof values.projectId === 'string' ? values.projectId : '',
            'machine.id': typeof values.machineId === 'string' ? values.machineId : '',
            'recall.query_prompt': typeof values.recallQueryPrompt === 'string' ? values.recallQueryPrompt : '',
            'soul.enabled': values.soulEnabled !== false,
            'skills.enabled': values.skillsEnabled !== false,
            'soul.layer': values.soulLayer === 'space' ? 'space' : 'self',
            'server.url': conn !== null && conn.source === 'local' ? String(conn.baseURL ?? '') : '',
            'server.space': conn !== null && conn.source === 'local' ? String(conn.spaceId ?? '') : ''
          })
          setKeyDraft('')
        }, [])

        /** 读一次状态（可带 root 或 sessionId）。 */
        const load = React.useCallback(async (body) => {
          setLoading(true)
          setMessage(null)
          setShowConnectionForm(false)
          const next = await call({ action: 'status', ...body })
          setLoading(false)
          if (next?.ok === true) {
            setStatus(next)
            setRoot(String(next.root ?? next.requestedRoot ?? ''))
            fill(next)
          } else {
            setMessage({ kind: 'error', text: String(next?.message ?? t('wsUnavailable')) })
          }
        }, [call, fill, t])

        React.useEffect(() => {
          if (sessionId === '') {
            // 没有会话上下文就不猜目录（免得读写错项目）。
            setLoading(false)
            setMessage({ kind: 'error', text: t('wsNoSession') })
            return undefined
          }
          void load({ sessionId })
          return undefined
        }, [call, load, sessionId, t])

        /** 保存一个字段；半套连接组等会在 warnings 里回。 */
        const save = async (target, key, value) => {
          if (root === '') return
          setBusy(true)
          setMessage(null)
          /** 行为字段清空 = 删除两层里的该键；连接字段仍按原样写私有层。 */
          const payload = target === 'auto' && typeof value === 'string' && value.trim() === ''
            ? { action: 'write', root, target, values: {}, unset: [key] }
            : { action: 'write', root, target, values: { [key]: value } }
          const json = await call(payload)
          setBusy(false)
          if (json?.ok === true) {
            if (json.status) {
              setStatus(json.status)
              fill(json.status)
            }
            const warnings = Array.isArray(json.write?.warnings) ? json.write.warnings : []
            setMessage(warnings.length > 0
              ? { kind: 'error', text: `${t('wsSavedWarn')}${warnings.join('；')}` }
              : { kind: 'ok', text: t('wsSaved') })
          } else {
            setMessage({ kind: 'error', text: String(json?.message ?? t('wsUnavailable')) })
          }
        }

        /** 删除私有层里的密钥（显式「清除」）。 */
        const clearKey = async () => {
          if (root === '') return
          setBusy(true)
          setMessage(null)
          const json = await call({ action: 'write', root, target: 'local', values: {}, unset: ['server.api_key'] })
          setBusy(false)
          if (json?.ok === true) {
            if (json.status) {
              setStatus(json.status)
              fill(json.status)
            }
            setMessage({ kind: 'ok', text: t('wsSaved') })
          } else {
            setMessage({ kind: 'error', text: String(json?.message ?? t('wsUnavailable')) })
          }
        }

        /** 一键清理本地连接配置（server.*）；空文件由宿主删除，之后回落到全局/面板配置。 */
        const cleanConnection = async () => {
          if (root === '') return
          setBusy(true)
          setMessage(null)
          const json = await call({ action: 'clear-connection', root })
          setBusy(false)
          if (json?.status) {
            setStatus(json.status)
            fill(json.status)
            setShowConnectionForm(false)
            setShowKey(false)
            setRevealed(false)
          }
          if (json?.ok === true) {
            setMessage({ kind: 'ok', text: t('wsCleanDone') })
          } else {
            setMessage({ kind: 'error', text: `${t('wsCleanFailed')}${String(json?.message ?? t('wsUnavailable'))}` })
          }
        }

        /** 初始化本项目（幂等）。 */
        const init = async () => {
          if (root === '') return
          setBusy(true)
          setMessage(null)
          const json = await call({ action: 'init', root })
          setBusy(false)
          if (json?.status) {
            setStatus(json.status)
            fill(json.status)
          }
          setMessage(json?.ok === true
            ? { kind: 'ok', text: `${t('wsInitDone')}${(json.init?.entries ?? []).map((entry) => `${entry.action} ${entry.file}`).join('；')}` }
            : { kind: 'error', text: `${t('wsInitWarn')}${json?.message ?? (json?.init?.entries ?? []).map((entry) => entry.detail ?? entry.file).join('；')}` })
        }

        /** 一键修复：清理废弃/未知键、迁移连接组到私有层、补齐 .gitignore 白名单。 */
        const repair = async () => {
          if (root === '') return
          setBusy(true)
          setMessage(null)
          const json = await call({ action: 'repair', root })
          setBusy(false)
          if (json?.status) {
            setStatus(json.status)
            fill(json.status)
          }
          if (json?.ok === true) {
            const changes = Array.isArray(json.repair?.changes) ? json.repair.changes : []
            const remaining = Array.isArray(json.status?.notes) ? json.status.notes : []
            if (changes.length === 0) {
              setMessage({ kind: 'ok', text: t('wsRepairNothing') })
            } else if (remaining.length > 0) {
              setMessage({ kind: 'error', text: `${t('wsRepairDone')}${changes.join('；')}；${t('wsRepairRemain')}${remaining.join('；')}` })
            } else {
              setMessage({ kind: 'ok', text: `${t('wsRepairDone')}${changes.join('；')}` })
            }
          } else {
            setMessage({ kind: 'error', text: `${t('wsRepairFailed')}${String(json?.message ?? t('wsUnavailable'))}` })
          }
        }

        const narrowRow = (key, label, control, hintText) => h('div', { key, className: 'sgm-row' },
          label === null || label === undefined ? null : h('div', { className: 'sgm-label' }, label),
          hintText === undefined || hintText === null ? null : h('div', { className: 'sgm-hint' }, hintText),
          control)

        const boolControl = (key, target) => h('label', { className: 'sgm-toggle' },
          h('input', {
            type: 'checkbox',
            checked: Boolean(draft[key]),
            disabled: busy,
            'aria-label': t(fieldLabelOf(key)),
            onChange: (event) => {
              const next = event.currentTarget.checked
              setDraft((current) => ({ ...current, [key]: next }))
              void save(target, key, next)
            }
          }),
          h('span', { className: 'sgm-toggle-body' },
            h('span', { className: 'sgm-toggle-title' }, t(fieldLabelOf(key))),
            h('span', { className: 'sgm-hint' }, Boolean(draft[key]) ? t('on') : t('off'))))

        const textControl = (key, target, options = {}) => h('div', { className: 'sgm-field' },
          h('input', {
            value: typeof draft[key] === 'string' ? draft[key] : '',
            type: options.type ?? 'text',
            disabled: busy,
            className: 'sgm-input',
            placeholder: options.placeholder ?? '',
            'aria-label': t(fieldLabelOf(key)),
            onChange: (event) => {
              const next = event.currentTarget.value
              setDraft((current) => ({ ...current, [key]: next }))
            }
          }),
          h('button', {
            type: 'button',
            disabled: busy,
            className: 'sgm-btn',
            onClick: () => { void save(target, key, typeof draft[key] === 'string' ? draft[key] : '') }
          }, t('save')))

        const selectControl = (key, target, options) => h('select', {
          value: typeof draft[key] === 'string' ? draft[key] : '',
          disabled: busy,
          className: 'sgm-input',
          'aria-label': t(fieldLabelOf(key)),
          onChange: (event) => {
            const next = event.currentTarget.value
            setDraft((current) => ({ ...current, [key]: next }))
            void save(target, key, next)
          }
        }, options.map(([value, labelKey]) => h('option', { key: value, value }, t(labelKey))))

        /** 字段名（locale key 约定：key 去掉点 + 首字母大写）。 */
        const fieldLabelOf = (key) => ({
          enabled: 'fieldEnabled',
          'capture.enabled': 'fieldCapture',
          'recall.enabled': 'fieldRecall',
          'recall.scope_mode': 'fieldScopeMode',
          'project.id': 'fieldProject',
          'machine.id': 'fieldMachine',
          'recall.query_prompt': 'fieldQueryPrompt',
          'soul.enabled': 'fieldSoul',
          'soul.layer': 'fieldSoulLayer',
          'skills.enabled': 'fieldSkills',
          'server.url': 'fieldUrl',
          'server.api_key': 'fieldKey',
          'server.space': 'fieldSpace'
        }[key] ?? key)

        const behaviorRows = [
          ['enabled', boolControl('enabled', 'auto')],
          ['capture.enabled', boolControl('capture.enabled', 'auto')],
          ['recall.enabled', boolControl('recall.enabled', 'auto')],
          ['recall.scope_mode', selectControl('recall.scope_mode', 'auto', [
            ['workspace', 'scopeModeWorkspace'], ['mixed', 'scopeModeMixed'], ['full', 'scopeModeFull']
          ])],
          ['soul.enabled', boolControl('soul.enabled', 'auto')],
          ['soul.layer', selectControl('soul.layer', 'auto', [['self', 'soulSelf'], ['space', 'soulSpace']])],
          ['skills.enabled', boolControl('skills.enabled', 'auto')],
          ['project.id', textControl('project.id', 'auto')],
          ['machine.id', textControl('machine.id', 'auto')],
          ['recall.query_prompt', textControl('recall.query_prompt', 'auto')]
        ].map(([key, control]) => narrowRow(
          key,
          control !== null && control !== undefined && control.props?.className === 'sgm-toggle'
            ? null
            : t(fieldLabelOf(key)),
          control
        ))

        // 只有私有层真的写了连接值（url/密钥/空间）才算「有本地连接配置」；
        // 文件存在但只剩行为开关、或 init --with-local 的空骨架，都按没有处理。
        const hasLocalData = status?.localServer?.configured === true
        const showConnectionInputs = hasLocalData || showConnectionForm
        const keyPresent = status?.localServer?.hasApiKey === true
        const connectionRows = [
          narrowRow('server.url', t('fieldUrl'), textControl('server.url', 'local')),
          narrowRow('server.api_key', t('fieldKey'),
            h('div', { className: 'sgm-field' },
              h('input', {
                type: showKey ? 'text' : 'password',
                value: keyDraft,
                disabled: busy,
                className: 'sgm-input',
                placeholder: keyPresent ? t('wsKeySet') : t('wsKeyUnset'),
                'aria-label': t('fieldKey'),
                onChange: (event) => {
                  setKeyDraft(event.currentTarget.value)
                  setRevealed(false)
                }
              }),
              h('button', {
                type: 'button',
                className: 'sgm-icon',
                disabled: busy,
                'aria-label': showKey ? t('hideKey') : t('showKey'),
                title: showKey ? t('hideKey') : t('showKey'),
                onClick: () => {
                  if (showKey) {
                    setShowKey(false)
                    if (revealed) {
                      setKeyDraft('')
                      setRevealed(false)
                    }
                    return
                  }
                  setShowKey(true)
                  // 输入框为空但已有密钥：点眼睛时才向宿主要明文（只回本工作区文件层）。
                  if (keyDraft === '' && keyPresent) {
                    void (async () => {
                      const json = await call({ action: 'reveal', root })
                      if (json?.ok === true && typeof json.apiKey === 'string') {
                        if (json.source === 'local') {
                          setKeyDraft(json.apiKey)
                          setRevealed(true)
                        } else {
                          setMessage({ kind: 'error', text: t('wsKeyGlobalOnly') })
                        }
                      } else {
                        setMessage({ kind: 'error', text: String(json?.message ?? t('wsUnavailable')) })
                      }
                    })()
                  }
                }
              }, EyeIcon({ off: showKey })),
              h('button', {
                type: 'button',
                disabled: busy || keyDraft.trim() === '',
                className: 'sgm-btn',
                onClick: () => { void save('local', 'server.api_key', keyDraft) }
              }, t('save')),
              keyPresent ? h('button', {
                type: 'button',
                disabled: busy,
                className: 'sgm-btn',
                onClick: () => { void clearKey() }
              }, t('wsClearKey')) : null)),
          narrowRow('server.space', t('fieldSpace'), textControl('server.space', 'local'))
        ]

        const conn = status?.connection ?? null
        const panelValue = globalSnapshot?.value ?? {}
        const panelUrl = typeof panelValue.serverURL === 'string' ? panelValue.serverURL.trim() : ''
        const panelKey = typeof panelValue.apiKey === 'string' ? panelValue.apiKey.trim() : ''
        const panelSpace = typeof panelValue.spaceId === 'string' ? panelValue.spaceId.trim() : ''
        // 生效值：有文件层连接组（local/global）用它（整组，不跨层拼），否则用全局面板配置。
        const effectiveSource = conn === null ? 'panel' : conn.source
        const effectiveUrl = conn === null ? panelUrl : String(conn.baseURL ?? '')
        const effectiveSpace = conn === null
          ? panelSpace
          : (typeof conn.spaceId === 'string' ? conn.spaceId : '')
        const effectiveHasKey = conn === null ? panelKey !== '' : conn.hasApiKey === true
        const effectiveKey = conn === null ? maskKey(panelKey) : String(conn.apiKey ?? '')
        const sourceLabel = ({
          global: 'wsSourceGlobal', workspace: 'wsSourceWorkspace', local: 'wsSourceLocal', panel: 'wsSourcePanel'
        }[effectiveSource] ?? 'wsSourcePanel')
        const connectionLine = t('wsConnectionFrom')
          .replace('{source}', t(sourceLabel))
          .replace('{url}', effectiveUrl === '' ? '—' : effectiveUrl)
          .replace('{space}', effectiveSpace === '' ? t('wsConnNoSpace') : effectiveSpace)
        const effectiveKeyLine = `${t('wsEffectiveKey')}：${effectiveHasKey
          ? (effectiveKey === '' ? t('wsKeyConfigured') : `${t('wsKeyConfigured')}（${effectiveKey}）`)
          : t('wsKeyUnset')}`

        const canRepair = status !== null && status.found === true
          && ((Array.isArray(status.notes) && status.notes.length > 0)
            || (typeof status.gitignore === 'string' && status.gitignore !== 'ok' && status.gitignore !== 'none'))
        const repairNode = canRepair === true
          ? h('div', { className: 'sgm-card-footer', style: { marginTop: '10px' } },
            h('button', {
              type: 'button',
              disabled: busy || loading,
              className: 'sgm-btn',
              onClick: () => { void repair() }
            }, t('wsRepair')),
            h('span', { className: 'sgm-hint' }, t('wsRepairHint')))
          : null

        const details = status === null ? null : h('div', { className: 'sgm-card' },
          h('p', { className: 'sgm-hint', style: { margin: '0 0 4px' } }, `${t('wsConn')}${connectionLine}`),
          status.sources?.length > 0 ? h('p', { className: 'sgm-hint', style: { margin: '0 0 4px', wordBreak: 'break-all' } }, `${t('wsSources')}${status.sources.join(' → ')}`) : null,
          typeof status.gitignore === 'string' ? h('p', { className: 'sgm-hint', style: { margin: '0 0 4px' } }, `${t('wsGitignore')}${status.gitignore}`) : null,
          status.notes?.length > 0 ? h('p', { className: 'sgm-msg sgm-msg-error', style: { margin: 0 } }, `${t('wsNotes')}${status.notes.join('；')}`) : null,
          repairNode)

        const messageNode = message === null ? null : h('p', {
          className: message.kind === 'ok' ? 'sgm-msg sgm-msg-ok' : 'sgm-msg sgm-msg-error',
          style: { marginTop: '8px' }
        }, message.text)

        const rootChip = h('div', { className: 'sgm-field', style: { alignItems: 'center' } },
          h('span', { className: 'sgm-root', style: { flex: '1 1 auto' } }, root === '' ? '—' : root),
          h('button', {
            type: 'button',
            disabled: busy || loading,
            className: 'sgm-btn',
            onClick: () => { void load({ sessionId }) }
          }, t('wsRefresh')))

        return h('div', { className: 'sgm sgm-side' },
          h('style', { key: 'css' }, PANEL_CSS),
          h('header', { className: 'sgm-head' },
            h('h3', { className: 'sgm-title', style: { fontSize: '15px', marginBottom: '4px' } }, t('wsTabTitle')),
            h('p', { className: 'sgm-sub' }, t('wsPanelHint'))),
          h('div', { className: 'sgm-row', style: { paddingTop: '8px' } },
            h('div', { className: 'sgm-label' }, `${t('wsRootLabel')}：`),
            rootChip),
          loading ? h('p', { className: 'sgm-sub', style: { marginTop: '8px' } }, t('loading')) : null,
          details,
          messageNode,
          status !== null && status.found !== true
            ? h('div', { className: 'sgm-card' },
                h('p', { className: 'sgm-hint', style: { margin: '0 0 8px' } }, t('wsNoWorkspace')),
                h('button', {
                  type: 'button', disabled: busy, className: 'sgm-btn',
                  onClick: () => { void init() }
                }, t('wsInit')))
            : null,
          status !== null && status.found === true
            ? h('section', { className: 'sgm-card' },
              h('h3', { className: 'sgm-card-title' }, t('wsBehavior')),
              behaviorRows,
              h('h3', { className: 'sgm-card-title', style: { marginTop: '14px' } }, t('wsConnectionSection')),
              h('p', { className: 'sgm-hint', style: { margin: '4px 0 0' } }, connectionLine),
              h('p', { className: 'sgm-hint', style: { margin: '2px 0 0' } }, effectiveKeyLine),
              showConnectionInputs
                ? connectionRows
                : h('div', { className: 'sgm-card-footer', style: { marginTop: '10px' } },
                  h('span', { className: 'sgm-hint' }, t('wsNoLocalConnection')),
                  h('button', {
                    type: 'button',
                    disabled: busy,
                    className: 'sgm-btn',
                    onClick: () => setShowConnectionForm(true)
                  }, t('wsAddLocalConnection'))),
              hasLocalData
                ? h('div', { className: 'sgm-card-footer', style: { marginTop: '10px' } },
                  h('button', {
                    type: 'button',
                    disabled: busy,
                    className: 'sgm-btn',
                    onClick: () => { void cleanConnection() }
                  }, t('wsCleanConnection')),
                  h('span', { className: 'sgm-hint' }, t('wsCleanConnectionHint')))
                : null
            )
            : null)
      }
    }

    /** 密钥打码（只给只读的「生效配置」摘要看，不回明文）。 */
    function maskKey(value) {
      const text = typeof value === 'string' ? value.trim() : ''
      if (text === '') return ''
      if (text.length <= 8) return '***'
      return `${text.slice(0, 4)}…${text.slice(-4)}`
    }

    /** 密钥可见性图标：睁眼/闭眼（细线风格，跟随文字颜色）。 */
    function EyeIcon({ off = false, size = 16 }) {
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round'
        }),
        h('circle', { cx: 12, cy: 12, r: 2.6, stroke: 'currentColor', strokeWidth: 1.8 }),
        off ? h('path', { d: 'M4 4 L20 20', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }) : null)
    }

    /** 导航图标：记忆节点（圆点 + 连线）。 */
    function SimpleMemoryIcon({ size = 16 }) {
      return h('svg', {
        viewBox: '0 0 36 36',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block' }
      },
      h('path', { d: 'M18 24 V12', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round', fill: 'none' }),
      h('circle', { cx: 18, cy: 27, r: 4.4, fill: 'currentColor' }),
      h('circle', { cx: 10, cy: 9, r: 3.8, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }),
      h('circle', { cx: 26, cy: 9, r: 3.8, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }),
      h('path', { d: 'M18 12 L10 9', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', fill: 'none' }),
      h('path', { d: 'M18 12 L26 9', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', fill: 'none' }))
    }

    return { inject, apply }
  }
})
