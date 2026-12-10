/**
 * @module @dongasai/dsh-decision/client
 *
 * **浏览器半边：「设置 → 决策库」一页。**
 *
 * 只做三行配置，**不**在这里浏览决策正文（决策正文是人直接开文件夹看的）：
 *   1. 决策库路径（文本框 + 「选择目录」+ 「保存」）
 *   2. 会话过期（小时）
 *   3. 默认等待（秒）
 *
 * 写入走官方通路：`ctx.configForms.get('decision')` → `set(字段, 值)` → 远端
 * `settings.mutate`。`ns` 必须逐字等于 profile 里那行插件的 id（`cordis.patch.yml` 里是
 * `decision`），不是包名。
 *
 * 「选择目录」不用自建路由：Web 组合已挂 `directory-picker`，`ctx.remote.directoryPicker.pick()`
 * 返回 `{ ok:true, value:<绝对路径或 null> }` 或 `{ ok:false, error }`（和官方
 * `UiWorkspaceService.pickDirectory` 同一套用法）。
 *
 * 三个字段都是 `volatile()`：保存成功即生效，不用重启 dsh；读一律读快照（不缓存路径）。
 */
window.__ModuleLoader__.load({
  id: '@dongasai/dsh-decision',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'decision'

    const zh = {
      nav: '决策库',
      intro: '决策会话按「发起提问的项目」各一条普通会话：能在侧边栏打开、能插话、能打断。这里的修改保存后立即生效，不用重启。',
      pathLabel: '决策库路径',
      pathHint: '决策文件、INDEX.md 与决策会话都落在这个目录；目录不存在会自动创建。路径改了以后，旧会话留在侧边栏，新提问会在新路径重新开一条。',
      ttlLabel: '会话过期（小时）',
      ttlHint: '同一条决策会话空闲超过这么久，下次提问就新开一条（旧会话不删，仍可查看）。默认 12。',
      timeoutLabel: '默认等待（秒）',
      timeoutHint: '宿主等待决策结论多久；到点返回 pending 且不取消决策会话。填 -1 表示不限。默认 600。',
      pick: '选择目录',
      save: '保存',
      saved: '已保存，立即生效。',
      saveFailed: '保存失败：配置可能刚被别处改过，或该字段不可写。',
      pickFailed: '选择目录失败：',
      unavailable: '决策库设置当前不可用（可能加载中或本 profile 不允许改配置）。',
      readOnly: '当前 profile 不允许改配置，只能查看。',
      loading: '正在读取配置…'
    }

    const en = {
      nav: 'Decision library',
      intro: 'Each project that asks gets its own ordinary decision session: open it from the sidebar, interject, or stop it. Changes here apply immediately, no restart needed.',
      pathLabel: 'Library path',
      pathHint: 'Decision files, INDEX.md and decision sessions live here; the directory is created when missing. After changing the path, old sessions stay in the sidebar and new questions start a fresh one under the new path.',
      ttlLabel: 'Session expiry (hours)',
      ttlHint: 'A decision session idle longer than this starts fresh on the next question (the old session is kept and remains readable). Default 12.',
      timeoutLabel: 'Default wait (seconds)',
      timeoutHint: 'How long the asking agent waits; on expiry it gets pending and the decision session is not cancelled. -1 means no limit. Default 600.',
      pick: 'Choose directory',
      save: 'Save',
      saved: 'Saved. Applied immediately.',
      saveFailed: 'Save failed: the configuration may have changed elsewhere, or the field is not writable.',
      pickFailed: 'Directory picker failed: ',
      unavailable: 'Decision library settings are unavailable (still loading, or this profile does not allow configuration edits).',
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

      // 一页配置：左侧导航一条「决策库」。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'decision-library',
        order: 50,
        label: () => t('nav'),
        locale: NS
      }, makeSection(ctx)))

      // 导航图标：同 id 才渲染；官方 navIcon 只是 fallback。
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'decision-library',
        locale: NS
      }, DecisionIcon))
    }

    /** 一页三行。所有值都读 `configForms` 快照，不缓存。 */
    function makeSection(ctx) {
      return function DecisionSection({ t: translate }) {
        const t = typeof translate === 'function' ? translate : (key) => key
        const form = ctx.configForms.get('decision')
        const snapshot = React.useSyncExternalStore(
          (listener) => form.subscribe(listener),
          () => form.getSnapshot()
        )
        const value = snapshot.value ?? {}

        const [path, setPath] = React.useState('')
        const [ttl, setTtl] = React.useState('')
        const [timeout, setTimeoutSec] = React.useState('')
        const [message, setMessage] = React.useState(null)
        const [editing, setEditing] = React.useState(false)

        React.useEffect(() => {
          if (editing) return
          if (typeof value.libraryPath === 'string') setPath(value.libraryPath)
          if (value.sessionTtlHours !== undefined) setTtl(String(value.sessionTtlHours))
          if (value.defaultTimeoutSeconds !== undefined) setTimeoutSec(String(value.defaultTimeoutSeconds))
        }, [value.libraryPath, value.sessionTtlHours, value.defaultTimeoutSeconds, editing])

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
              disabled: disabled,
              onClick: pick,
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('pick')),
            h('button', {
              type: 'button',
              disabled: disabled,
              onClick: () => save('libraryPath', path),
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
              disabled: disabled,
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
              disabled: disabled,
              onClick: () => save('defaultTimeoutSeconds', Number(timeout)),
              style: { ...buttonStyle, opacity: disabled ? 0.5 : 1 }
            }, t('save'))))

        const notice = writable ? null : h('p', { style: hintStyle }, t('readOnly'))
        const feedback = message === null ? null : h('p', {
          style: { ...hintStyle, color: message.kind === 'ok' ? 'var(--dsh-success, #2f7d4f)' : 'var(--dsh-danger, #b42318)' }
        }, message.text)

        return h('section', { style: { maxWidth: '760px', padding: '8px 0' } },
          h('h2', { style: { margin: '0 0 6px' } }, t('nav')),
          h('p', { style: { ...hintStyle, marginBottom: '10px' } }, t('intro')),
          notice,
          pathRow,
          ttlRow,
          timeoutRow,
          feedback)
      }
    }

    /** 导航图标：分叉路径选中一支。 */
    function DecisionIcon({ size = 16 }) {
      return h('svg', {
        viewBox: '0 0 36 36',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block' }
      },
      h('path', { d: 'M18 33 V21', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', fill: 'none' }),
      h('path', { d: 'M18 21 L10 13', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', fill: 'none' }),
      h('path', { d: 'M18 21 L26 13', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', fill: 'none', opacity: 0.55 }),
      h('circle', { cx: 9, cy: 11, r: 4, fill: 'currentColor' }),
      h('circle', { cx: 27, cy: 11, r: 3.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, opacity: 0.55 }))
    }

    return { inject, apply }
  }
})
