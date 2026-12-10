/**
 * @module @dongasai/dsh-sg-mem-client/client
 *
 * **浏览器半边：「设置 → 简单记忆」一页。**
 *
 * 配置行：
 *   1. 记忆库路径（文本框 + 「选择目录」+ 「保存」）
 *   2. 服务地址（`http://127.0.0.1:31799`）
 *   3. 访问令牌（可选；后端 token 配了才需要）
 *   4. 会话过期（小时）
 *   5. 默认等待（秒）
 *   6. 测试连接（`GET /health`）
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
      intro: 'sg-mem 的 DSH 客户端：记忆读写全部代理给后端服务；决策会话按「发起提问的项目」各一条普通会话，能在侧边栏打开、能插话、能打断。这里的修改保存后立即生效。',
      pathLabel: '记忆库路径',
      pathHint: '决策文件、记忆条目与 MEMORY.md 都落在这个目录；目录不存在会自动创建。路径改了以后，旧会话留在侧边栏，新提问会在新路径重新开一条。',
      urlLabel: '服务地址',
      urlHint: 'sg-mem 后端地址，默认 http://127.0.0.1:31799。服务没启动时记忆工具会报「不可达」，决策落盘会本地兜底。',
      tokenLabel: '访问令牌',
      tokenHint: '后端配置了 token 才需要填；与服务端 --token / DSH_MEMORY_TOKEN 一致。',
      ttlLabel: '会话过期（小时）',
      ttlHint: '同一条决策会话空闲超过这么久，下次提问就新开一条（旧会话不删，仍可查看）。默认 12。',
      timeoutLabel: '默认等待（秒）',
      timeoutHint: '宿主等待决策结论多久；到点返回 pending 且不取消决策会话。填 -1 表示不限。默认 600。',
      pick: '选择目录',
      save: '保存',
      test: '测试连接',
      testing: '测试中…',
      saved: '已保存，立即生效。',
      saveFailed: '保存失败：配置可能刚被别处改过，或该字段不可写。',
      pickFailed: '选择目录失败：',
      testOk: '连接成功：{entries} 条记忆，捕获 {lines} 行，向量{vector}。',
      testFailed: '连接失败：',
      unavailable: '简单记忆设置当前不可用（可能加载中或本 profile 不允许改配置）。',
      readOnly: '当前 profile 不允许改配置，只能查看。',
      loading: '正在读取配置…'
    }

    const en = {
      nav: 'Simple memory',
      intro: 'DSH client for sg-mem: memory tools proxy the backend; decision sessions are ordinary sessions per project — open, interject, or stop them from the sidebar. Changes here apply immediately.',
      pathLabel: 'Memory library path',
      pathHint: 'Decision files, memories and MEMORY.md live here; the directory is created when missing. After changing the path, old sessions stay in the sidebar and new questions start fresh under the new path.',
      urlLabel: 'Service URL',
      urlHint: 'sg-mem backend address, default http://127.0.0.1:31799. When the service is down, memory tools report unreachable and decision records fall back to local writes.',
      tokenLabel: 'Access token',
      tokenHint: 'Only needed when the backend has a token; must match --token / DSH_MEMORY_TOKEN.',
      ttlLabel: 'Session expiry (hours)',
      ttlHint: 'A decision session idle longer than this starts fresh on the next question (the old session is kept and remains readable). Default 12.',
      timeoutLabel: 'Default wait (seconds)',
      timeoutHint: 'How long the asking agent waits; on expiry it gets pending and the decision session is not cancelled. -1 means no limit. Default 600.',
      pick: 'Choose directory',
      save: 'Save',
      test: 'Test connection',
      testing: 'Testing…',
      saved: 'Saved. Applied immediately.',
      saveFailed: 'Save failed: the configuration may have changed elsewhere, or the field is not writable.',
      pickFailed: 'Directory picker failed: ',
      testOk: 'Connected: {entries} memories, {lines} captured lines, vectors {vector}.',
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

    const inject = ['slots', 'locale', 'remote', 'remote.directoryPicker', 'configForms']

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

        const [path, setPath] = React.useState('')
        const [url, setUrl] = React.useState('')
        const [token, setToken] = React.useState('')
        const [ttl, setTtl] = React.useState('')
        const [timeout, setTimeoutSec] = React.useState('')
        const [message, setMessage] = React.useState(null)
        const [testing, setTesting] = React.useState(false)
        const [editing, setEditing] = React.useState(false)

        React.useEffect(() => {
          if (editing) return
          const rawPath = typeof value.memoryPath === 'string' && value.memoryPath !== '' ? value.memoryPath : value.libraryPath
          if (typeof rawPath === 'string') setPath(rawPath)
          if (typeof value.memoryServerURL === 'string') setUrl(value.memoryServerURL)
          if (typeof value.memoryServerToken === 'string') setToken(value.memoryServerToken)
          if (value.sessionTtlHours !== undefined) setTtl(String(value.sessionTtlHours))
          if (value.defaultTimeoutSeconds !== undefined) setTimeoutSec(String(value.defaultTimeoutSeconds))
        }, [value.memoryPath, value.libraryPath, value.memoryServerURL, value.memoryServerToken, value.sessionTtlHours, value.defaultTimeoutSeconds, editing])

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

        /** 让宿主的原生目录选择器返回一个绝对路径（取消返回 null）。 */
        const pick = async () => {
          try {
            const result = await ctx.remote.directoryPicker.pick()
            if (result.ok !== true) {
              setMessage({ kind: 'error', text: `${t('pickFailed')}${result.error?.message ?? ''}` })
              return
            }
            if (typeof result.value === 'string' && result.value !== '') {
              setEditing(true)
              setPath(result.value)
              setMessage(null)
            }
          } catch (error) {
            setMessage({ kind: 'error', text: `${t('pickFailed')}${error instanceof Error ? error.message : String(error)}` })
          }
        }

        /** 测试连接：直接 GET /health（服务对 /health 开了 CORS）。 */
        const testConnection = async () => {
          setTesting(true)
          setMessage(null)
          const base = (url.trim() === '' ? 'http://127.0.0.1:31799' : url.trim()).replace(/\/+$/u, '')
          try {
            const headers = {}
            if (token.trim() !== '') headers.authorization = `Bearer ${token.trim()}`
            const response = await fetch(`${base}/health`, { method: 'GET', headers })
            const body = await response.json()
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const entries = body.counts ? Object.values(body.counts).reduce((sum, item) => sum + Number(item ?? 0), 0) : 0
            const lines = body.capture?.lines ?? 0
            const vector = body.embedding?.ready ? '已连接' : body.embedding?.enabled ? '未就绪' : '关闭'
            setMessage({ kind: 'ok', text: t('testOk').replace('{entries}', String(entries)).replace('{lines}', String(lines)).replace('{vector}', vector) })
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

        const pathRow = row('path', t('pathLabel'), t('pathHint'),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            h('input', {
              value: path,
              disabled,
              'aria-label': t('pathLabel'),
              onChange: (event) => {
                setEditing(true)
                setPath(event.currentTarget.value)
                setMessage(null)
              },
              style: { ...inputStyle, flex: '1 1 320px', minWidth: '240px' }
            }),
            h('button', {
              type: 'button',
              disabled,
              onClick: pick,
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('pick')),
            h('button', {
              type: 'button',
              disabled,
              onClick: () => save('memoryPath', path),
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('save'))))

        const urlRow = row('url', t('urlLabel'), t('urlHint'),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            h('input', {
              value: url,
              disabled,
              'aria-label': t('urlLabel'),
              onChange: (event) => {
                setEditing(true)
                setUrl(event.currentTarget.value)
                setMessage(null)
              },
              style: { ...inputStyle, flex: '1 1 240px', minWidth: '200px' }
            }),
            h('button', {
              type: 'button',
              disabled,
              onClick: () => save('memoryServerURL', url),
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('save'))))

        const tokenRow = row('token', t('tokenLabel'), t('tokenHint'),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            h('input', {
              value: token,
              disabled,
              type: 'password',
              'aria-label': t('tokenLabel'),
              onChange: (event) => {
                setEditing(true)
                setToken(event.currentTarget.value)
                setMessage(null)
              },
              style: { ...inputStyle, flex: '1 1 240px', minWidth: '200px' }
            }),
            h('button', {
              type: 'button',
              disabled,
              onClick: () => save('memoryServerToken', token),
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('save'))))

        const ttlRow = row('ttl', t('ttlLabel'), t('ttlHint'),
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('input', {
              type: 'number',
              min: 1,
              value: ttl,
              disabled,
              'aria-label': t('ttlLabel'),
              onChange: (event) => {
                setEditing(true)
                setTtl(event.currentTarget.value)
                setMessage(null)
              },
              style: { ...inputStyle, width: '110px' }
            }),
            h('button', {
              type: 'button',
              disabled,
              onClick: () => save('sessionTtlHours', Number(ttl)),
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('save'))))

        const timeoutRow = row('timeout', t('timeoutLabel'), t('timeoutHint'),
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('input', {
              type: 'number',
              value: timeout,
              disabled,
              'aria-label': t('timeoutLabel'),
              onChange: (event) => {
                setEditing(true)
                setTimeoutSec(event.currentTarget.value)
                setMessage(null)
              },
              style: { ...inputStyle, width: '110px' }
            }),
            h('button', {
              type: 'button',
              disabled,
              onClick: () => save('defaultTimeoutSeconds', Number(timeout)),
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('save'))))

        const testRow = row('test', t('test'), t('urlHint'),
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
          pathRow,
          urlRow,
          tokenRow,
          ttlRow,
          timeoutRow,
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
