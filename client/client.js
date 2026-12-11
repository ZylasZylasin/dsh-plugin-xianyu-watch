/* global window, fetch, document */
/**
 * 客户端：设置 → 「闲鱼消息值守」一页。
 *
 * 二维码由插件 Host 侧渲染成 PNG，这里只是 <img> 引用 —— 不需要任何浏览器登录闲鱼。
 * 目标会话是**可多选的列表**，一条消息会同时推给所有勾选的会话。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-xianyu-watch',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement

    const API = '/plugins/dsh-xianyu-watch'
    const VERSION = '0.1.1'
    const AUTHOR = 'Zylas'
    const GITHUB_URL = 'https://github.com/ZylasZylasin'
    const SITE_URL = 'https://www.zzoppi.top'
    const BORDER = '1px solid rgba(127,127,127,.35)'
    const MUTED = 'rgba(127,127,127,.95)'
    const DANGER = 'rgba(200,60,60,.95)'
    const OK = 'rgba(50,150,90,.95)'

    async function request(path, init) {
      const response = await fetch(API + path, { cache: 'no-store', ...(init || {}) })
      let payload = null
      try { payload = await response.json() } catch { payload = null }
      if (!response.ok) throw new Error((payload && payload.error) || ('HTTP ' + response.status))
      return payload
    }

    const post = (path, body) => request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })

    function Button(props) {
      return h('button', {
        type: 'button',
        disabled: props.disabled === true,
        onClick: props.onClick,
        style: {
          padding: '5px 12px',
          fontSize: 12,
          borderRadius: 6,
          border: BORDER,
          background: 'transparent',
          color: 'inherit',
          cursor: props.disabled === true ? 'default' : 'pointer',
          opacity: props.disabled === true ? 0.55 : 1,
        },
      }, props.children)
    }

    function Line(props) {
      return h('div', {
        style: { fontSize: 12, color: props.muted === true ? MUTED : undefined, lineHeight: 1.8 },
      }, props.children)
    }

    const shortId = (id) => (id || '').slice(0, 8)

    function Section() {
      const [state, setState] = React.useState(null)
      const [sessions, setSessions] = React.useState([])
      const [picked, setPicked] = React.useState([])
      const [dirty, setDirty] = React.useState(false)
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')

      const refresh = React.useCallback(async () => {
        try {
          const payload = await request('/login/status')
          setState(payload.state)
          if (!dirty) setPicked(payload.state.targets || [])
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        }
      }, [dirty])

      const loadSessions = React.useCallback(async () => {
        try {
          const payload = await request('/sessions')
          setSessions(payload.sessions || [])
        } catch (e) {
          setError(String(e.message || e))
        }
      }, [])

      React.useEffect(() => {
        void refresh()
        void loadSessions()
        const timer = setInterval(() => { void refresh() }, 2000)
        return () => clearInterval(timer)
      }, [refresh, loadSessions])

      const act = React.useCallback(async (action, body) => {
        setBusy(action)
        try {
          await post('/action', { action, ...(body || {}) })
          await refresh()
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy('')
        }
      }, [refresh])

      const saveTargets = React.useCallback(async () => {
        setBusy('targets')
        try {
          await post('/action', { action: 'targets', value: picked })
          setDirty(false)
          await refresh()
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy('')
        }
      }, [picked, refresh])

      const toggle = (id) => {
        setDirty(true)
        setPicked((current) => (current.includes(id) ? current.filter((row) => row !== id) : [...current, id]))
      }

      if (state === null) {
        return h('div', { style: { padding: '12px 0', fontSize: 12, color: MUTED } },
          error === '' ? '正在读取闲鱼值守状态…' : ('读取失败：' + error))
      }

      const auth = state.auth || {}
      const im = state.im || {}
      const AUTH_LABEL = {
        'logged-in': '已登录',
        'waiting-scan': '等待扫码',
        scanned: '已扫码，待确认',
        expired: '登录已失效',
        'logged-out': '未登录',
        error: '出错',
      }
      const qrState = String(auth.state || '')
      const authLabel = AUTH_LABEL[qrState] || qrState
      const showQr = qrState === 'waiting-scan' || qrState === 'scanned' || (qrState === 'logged-in' && auth.qr != null)
      const authColor = qrState === 'logged-in' ? OK : ((qrState === 'error' || qrState === 'expired') ? DANGER : MUTED)
      const imColor = im.state === 'connected' ? OK : (im.state === 'error' ? DANGER : MUTED)
      const known = new Set(sessions.map((row) => row.id))

      return h('div', { style: { padding: '4px 0', display: 'flex', flexDirection: 'column', gap: 12 } },

        h('div', null,
          h(Line, { muted: true }, '盯闲鱼买家消息，出现新消息就推到你勾选的会话。协议直连，不依赖浏览器。'),
          h('div', { style: { marginTop: 8, fontSize: 12, color: authColor } },
            '登录：' + authLabel + (auth.reason ? ' · ' + auth.reason : '')),
          h('div', { style: { fontSize: 12, color: imColor } },
            '消息通道：' + (im.state || 'idle') + (im.reason ? ' · ' + im.reason : '')),
          h('div', { style: { fontSize: 11, color: MUTED } },
            `已收 ${im.received || 0} 条 · 跳过自己 ${im.skippedSelf || 0} 条 · 同步轮次 ${(im.sync && im.sync.pokes) || 0}`),
          auth.lastError || im.lastError
            ? h('div', { style: { fontSize: 12, color: DANGER, marginTop: 4 } },
              '错误：' + (auth.lastError || im.lastError))
            : null),

        showQr
          ? h('div', { style: { display: 'flex', gap: 14, alignItems: 'flex-start' } },
            h('img', {
              src: `${API}/login/qr.png?t=${Math.floor(Date.now() / 3000)}`,
              alt: '闲鱼登录二维码',
              width: 180,
              height: 180,
              style: { border: BORDER, borderRadius: 8, background: '#fff', padding: 6 },
            }),
            h('div', { style: { fontSize: 12, lineHeight: 2 } },
              h('div', null, '1. 打开手机闲鱼 App'),
              h('div', null, '2. 右上角「扫一扫」'),
              h('div', null, '3. 扫描左侧二维码并确认'),
              h('div', { style: { color: MUTED, marginTop: 6 } },
                qrState === 'scanned' ? '已扫码，等待你在手机上点确认…' : '等待扫码…（二维码 3 分钟有效）')))
          : null,

        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h(Button, { disabled: busy !== '', onClick: () => { void act('qr') } },
            busy === 'qr' ? '生成中…' : (showQr ? '换一张二维码' : '生成登录二维码')),
          qrState === 'logged-in'
            ? h(Button, { disabled: busy !== '', onClick: () => { void act('im') } },
              busy === 'im' ? '重连中…' : '重连消息通道')
            : null,
          qrState === 'logged-in'
            ? h(Button, { disabled: busy !== '', onClick: () => { void act('logout') } },
              busy === 'logout' ? '退出中…' : '退出登录')
            : null),

        // ---- 目标会话：多选 ----
        h('div', { style: { borderTop: BORDER, paddingTop: 10 } },
          h(Line, { muted: true }, `投递目标会话（已选 ${picked.length} 个，一条消息推给全部）：`),
          sessions.length === 0
            ? h('div', { style: { fontSize: 12, color: MUTED } }, '读不到会话列表。')
            : h('div', { style: { maxHeight: 190, overflowY: 'auto', marginTop: 6 } },
              sessions.map((row) => {
                const checked = picked.includes(row.id)
                return h('div', {
                  key: row.id,
                  onClick: () => toggle(row.id),
                  style: {
                    display: 'flex', alignItems: 'center', gap: 8, padding: '4px 2px',
                    fontSize: 12, cursor: 'pointer', opacity: checked ? 1 : 0.75,
                  },
                },
                h('input', { type: 'checkbox', checked, readOnly: true, style: { cursor: 'pointer' } }),
                h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  row.title || shortId(row.id)),
                h('span', { style: { color: MUTED, fontSize: 11 } }, shortId(row.id)))
              })),
          picked.filter((id) => !known.has(id)).length > 0
            ? h('div', { style: { fontSize: 11, color: DANGER, marginTop: 4 } },
              '有已勾选的会话不在当前列表里（可能已归档）：' + picked.filter((id) => !known.has(id)).map(shortId).join(', '))
            : null,
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
            h(Button, { disabled: busy !== '' || !dirty, onClick: () => { void saveTargets() } },
              busy === 'targets' ? '保存中…' : (dirty ? '保存选择' : '已保存')),
            h(Button, { disabled: busy !== '', onClick: () => { setDirty(true); setPicked([]) } }, '全不选'),
            h(Button, { disabled: busy !== '', onClick: () => { void loadSessions() } }, '刷新列表'))),

        h('div', { style: { borderTop: BORDER, paddingTop: 10 } },
          h(Line, { muted: true },
            '投递方式：' + (state.deliveryMode === 'steer' ? '插话（当前轮下一步可见）' : '正常发送（等本轮结束）')
              + `　待投队列：${state.pending || 0} 条`),
          h(Line, { muted: true }, '上次提醒：' + (state.lastNotifyAt || '—')),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
            h(Button, {
              disabled: busy !== '',
              onClick: () => { void act('mode', { value: state.deliveryMode === 'steer' ? 'followup' : 'steer' }) },
            }, state.deliveryMode === 'steer' ? '改成正常发送' : '改成插话'))),

        (state.recent || []).length > 0
          ? h('div', { style: { borderTop: BORDER, paddingTop: 10 } },
            h(Line, { muted: true }, '最近推送'),
            (state.recent || []).slice(0, 5).map((row, index) => h('div', {
              key: index,
              style: { fontSize: 12, lineHeight: 1.7, padding: '3px 0', borderBottom: BORDER },
            },
            h('div', { style: { color: row.ok === true ? undefined : DANGER } }, row.text || '（空）'),
            h('div', { style: { color: MUTED, fontSize: 11 } }, row.at + (row.note ? ' · ' + row.note : '')))))
          : null,

        error !== '' ? h('div', { style: { fontSize: 12, color: DANGER } }, error) : null,

        // 关于：项目名、版本、作者与两个可点链接（新窗口打开）。
        h('div', {
          style: {
            borderTop: BORDER,
            paddingTop: 10,
            fontSize: 11,
            color: MUTED,
            display: 'flex',
            flexWrap: 'wrap',
            gap: 6,
            alignItems: 'center',
          },
        },
        h('span', null, `闲鱼消息值守 ${VERSION} · 作者 ${AUTHOR}`),
        h('span', null, '｜'),
        h('a', {
          href: SITE_URL,
          target: '_blank',
          rel: 'noopener',
          style: { color: 'inherit', textDecoration: 'underline' },
        }, 'zzoppi.top'),
        h('span', null, '｜'),
        h('a', {
          href: GITHUB_URL,
          target: '_blank',
          rel: 'noopener',
          style: { color: 'inherit', textDecoration: 'underline' },
        }, 'GitHub')))
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'xianyu-watch',
        order: 61,
        label: () => '闲鱼消息值守',
      }, () => h(Section)))
    }

    exports.name = 'dsh-plugin-xianyu-watch'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
