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
 *   6. 会话开始自动召回（开关）
 *   7. 测试连接（`GET /health` + `GET /api/v1/space`，显示服务版本与当前空间/身份）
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

    const zh = {
      nav: '简单记忆',
      intro: 'sg-mem 的 DSH 客户端：记忆工具与 ask 都代理到 sg-mem 服务（API 密钥 + 空间）。这里的修改保存后立即生效。',
      urlLabel: '服务地址（全局）',
      urlHint: 'sg-mem 后端地址，默认 http://127.0.0.1:31799。项目级地址写在 <项目>/.ag-mem/config.json。',
      keyLabel: 'API 密钥（全局）',
      keyHint: '后台「我的密钥」创建的 sgm_... 密钥；创建时已授权空间。项目级密钥写在 .ag-mem/config.json 的 server.api_key。',
      spaceLabel: '空间 ID（全局）',
      spaceHint: 'sp_... 形式的空间标识；密钥只授权 1 个空间时可留空，授权多个空间时必填（否则服务端返回 space_required）。',
      captureLabel: '对话自动捕获',
      captureHint: '开启后每轮结束把本轮 user/assistant 消息脱敏上报到服务端 captures/；项目级可用 .ag-mem/config.json 的 capture.enabled 关闭。',
      recallLabel: '会话开始自动召回',
      recallHint: '开启后每个新会话的第一轮调一次 memory/recall，把相关记忆与人物画像注入上下文（不调 LLM）；项目级可用 recall.enabled 关闭。',
      projectLabel: '默认项目标识',
      projectHint: '写入作用域与召回匹配用的 project_id（可选）。填了之后，带该标识的记忆会被优先召回；留空 = 不按项目匹配。项目级可用 recall.project_id 覆盖。',
      save: '保存',
      test: '测试连接',
      testing: '测试中…',
      saved: '已保存，立即生效。',
      saveFailed: '保存失败：配置可能刚被别处改过，或该字段不可写。',
      testOk: '连接成功：服务 v{version}；空间 {space}（{spaceId}）；用户 {user} / 角色 {role} / 记忆范围 {access}。',
      testOkNoSpace: '连接成功：服务 v{version}；但当前密钥没有解析到空间（{message}）。',
      on: '开启',
      off: '关闭',
      testFailed: '连接失败：',
      unavailable: '简单记忆设置当前不可用（可能加载中，或本 profile 不允许改配置）。',
      readOnly: '当前 profile 不允许改配置，只能查看。',
      loading: '正在读取配置…'
    }

    const en = {
      nav: 'Simple memory',
      intro: 'DSH client for sg-mem: memory tools and ask proxy to the sg-mem service (API key + space). Changes here apply immediately.',
      urlLabel: 'Service URL (global)',
      urlHint: 'sg-mem backend address, default http://127.0.0.1:31799. Project-level overrides go in <project>/.ag-mem/config.json.',
      keyLabel: 'API key (global)',
      keyHint: 'An sgm_... key created in the admin console; the space grants are baked into the key. Project override: server.api_key.',
      spaceLabel: 'Space ID (global)',
      spaceHint: 'An sp_... id. Leave empty when the key grants exactly one space; required when it grants several (otherwise space_required).',
      captureLabel: 'Auto capture',
      captureHint: 'When on, each finished turn reports its user/assistant messages (redacted server-side) into captures/. Projects can disable it via capture.enabled.',
      recallLabel: 'Recall at session start',
      recallHint: 'When on, the first turn of every new session calls memory/recall once and injects relevant memories plus the persona profile (no LLM). Projects can disable it via recall.enabled.',
      projectLabel: 'Default project id',
      projectHint: 'project_id used for write scoping and recall matching (optional). Entries carrying it are recalled first; empty means no project matching. Projects can override it via recall.project_id.',
      save: 'Save',
      test: 'Test connection',
      testing: 'Testing…',
      saved: 'Saved. Applied immediately.',
      saveFailed: 'Save failed: the configuration may have changed elsewhere, or the field is not writable.',
      testOk: 'Connected: service v{version}; space {space} ({spaceId}); user {user} / role {role} / memory scope {access}.',
      testOkNoSpace: 'Connected: service v{version}; but the key resolved no space ({message}).',
      on: 'On',
      off: 'Off',
      testFailed: 'Connection failed: ',
      unavailable: 'Simple memory settings are unavailable (still loading, or this profile does not allow configuration edits).',
      readOnly: 'This profile does not allow configuration edits; viewing only.',
      loading: 'Reading configuration…'
    }

    const rowStyle = { display: 'grid', gap: '6px', padding: '14px 0', borderTop: '1px solid var(--dsh-border, rgba(128,128,128,0.24))' }
    const labelStyle = { fontWeight: 600, fontSize: '13px' }
    const hintStyle = { color: 'var(--dsh-text-secondary, #6b7280)', fontSize: '12px', lineHeight: 1.5 }
    const inputStyle = { padding: '6px 8px', borderRadius: '6px', border: '1px solid var(--dsh-border, rgba(128,128,128,0.4))', background: 'transparent', color: 'inherit', fontSize: '13px' }
    const buttonStyle = { padding: '5px 12px', borderRadius: '6px', border: '1px solid var(--dsh-border, rgba(128,128,128,0.4))', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '13px' }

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
        const [project, setProject] = React.useState('')
        const [message, setMessage] = React.useState(null)
        const [testing, setTesting] = React.useState(false)
        const [editing, setEditing] = React.useState(false)

        React.useEffect(() => {
          if (editing) return
          if (typeof value.serverURL === 'string') setUrl(value.serverURL)
          if (typeof value.apiKey === 'string') setApiKey(value.apiKey)
          if (typeof value.spaceId === 'string') setSpace(value.spaceId)
          if (typeof value.captureEnabled === 'boolean') setCapture(value.captureEnabled)
          if (typeof value.recallEnabled === 'boolean') setRecall(value.recallEnabled)
          if (typeof value.projectId === 'string') setProject(value.projectId)
        }, [value.serverURL, value.apiKey, value.spaceId, value.captureEnabled, value.recallEnabled, value.projectId, editing])

        if (snapshot.status === 'loading' || snapshot.status === 'idle') {
          return h('section', { style: { maxWidth: '760px', padding: '8px 0' } },
            h('p', { style: hintStyle }, t('loading')))
        }
        if (snapshot.status === 'unavailable') {
          return h('section', { style: { maxWidth: '760px', padding: '8px 0' } },
            h('p', { style: hintStyle }, t('unavailable')))
        }

        const writable = snapshot.writable === true
        const disabled = writable !== true

        /** 保存一个字段；失败给出可读原因。 */
        const save = async (field, next) => {
          setEditing(false)
          const ok = await form.set(field, next)
          setMessage(ok ? { kind: 'ok', text: t('saved') } : { kind: 'error', text: t('saveFailed') })
        }

        /** 测试连接：GET /health 取版本，再用密钥探当前空间。 */
        const testConnection = async () => {
          setTesting(true)
          setMessage(null)
          const base = (url.trim() === '' ? 'http://127.0.0.1:31799' : url.trim()).replace(/\/+$/u, '')
          const headers = {}
          if (apiKey.trim() !== '') headers.authorization = `Bearer ${apiKey.trim()}`
          if (space.trim() !== '') headers['x-sg-mem-space'] = space.trim()
          try {
            const healthResponse = await fetch(`${base}/health`, { method: 'GET' })
            const health = await healthResponse.json()
            if (!healthResponse.ok) throw new Error(`HTTP ${healthResponse.status}`)
            const version = typeof health.version === 'string' ? health.version : '?'
            const spaceResponse = await fetch(`${base}/api/v1/space`, { method: 'GET', headers })
            const body = await spaceResponse.json()
            if (!spaceResponse.ok || body.ok === false) {
              const reason = typeof body.message === 'string' && body.message !== ''
                ? body.message
                : typeof body.error === 'string' ? body.error : `HTTP ${spaceResponse.status}`
              setMessage({ kind: 'error', text: t('testOkNoSpace').replace('{version}', version).replace('{message}', reason) })
              return
            }
            const current = body.space ?? {}
            setMessage({
              kind: 'ok',
              text: t('testOk')
                .replace('{version}', version)
                .replace('{space}', String(current.spaceName ?? '—'))
                .replace('{spaceId}', String(current.spaceId ?? body.spaceId ?? '—'))
                .replace('{user}', String(current.name ?? '—'))
                .replace('{role}', String(current.role ?? '—'))
                .replace('{access}', String(current.memoryAccess ?? '—'))
            })
          } catch (error) {
            setMessage({ kind: 'error', text: `${t('testFailed')}${error instanceof Error ? error.message : String(error)}` })
          } finally {
            setTesting(false)
          }
        }

        const row = (key, label, hint, control) => h('div', { key, style: rowStyle },
          h('div', { style: labelStyle }, label),
          h('div', { style: hintStyle }, hint),
          control)

        const textRow = (key, labelKey, hintKey, current, setter, field, inputProps = {}) => row(
          key,
          t(labelKey),
          t(hintKey),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            h('input', {
              value: current,
              disabled,
              'aria-label': t(labelKey),
              onChange: (event) => {
                setEditing(true)
                setter(event.currentTarget.value)
                setMessage(null)
              },
              style: { ...inputStyle, flex: '1 1 240px', minWidth: '200px' },
              ...inputProps
            }),
            h('button', {
              type: 'button',
              disabled,
              onClick: () => save(field, current),
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('save')))
        )

        const urlRow = textRow('url', 'urlLabel', 'urlHint', url, setUrl, 'serverURL')
        const keyRow = textRow('apiKey', 'keyLabel', 'keyHint', apiKey, setApiKey, 'apiKey', { type: 'password' })
        const spaceRow = textRow('space', 'spaceLabel', 'spaceHint', space, setSpace, 'spaceId')
        const projectRow = textRow('project', 'projectLabel', 'projectHint', project, setProject, 'projectId')

        /** 开关行（勾选即保存，不用再点保存）。 */
        const toggleRow = (key, labelKey, hintKey, checked, setter, field) => row(key, t(labelKey), t(hintKey),
          h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '13px' } },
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
            checked ? t('on') : t('off')))

        const captureRow = toggleRow('capture', 'captureLabel', 'captureHint', capture, setCapture, 'captureEnabled')
        const recallRow = toggleRow('recall', 'recallLabel', 'recallHint', recall, setRecall, 'recallEnabled')

        const testRow = row('test', t('test'), t('keyHint'),
          h('button', {
            type: 'button',
            disabled: disabled || testing,
            onClick: testConnection,
            style: { ...buttonStyle, opacity: disabled || testing ? 0.5 : 1, justifySelf: 'start' }
          }, testing ? t('testing') : t('test')))

        const notice = writable ? null : h('p', { style: hintStyle }, t('readOnly'))
        const feedback = message === null ? null : h('p', {
          style: { ...hintStyle, color: message.kind === 'ok' ? 'var(--dsh-success, #2f7d4f)' : 'var(--dsh-danger, #b42318)' }
        }, message.text)

        return h('section', { style: { maxWidth: '760px', padding: '8px 0' } },
          h('h2', { style: { margin: '0 0 6px' } }, t('nav')),
          h('p', { style: { ...hintStyle, marginBottom: '10px' } }, t('intro')),
          notice,
          urlRow,
          keyRow,
          spaceRow,
          projectRow,
          captureRow,
          recallRow,
          testRow,
          feedback)
      }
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
