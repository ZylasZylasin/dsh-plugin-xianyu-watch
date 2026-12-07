/**
 * 设置页与外部脚本用的 HTTP 端点，挂在 /plugins/dsh-xianyu-watch/* 下。
 *
 * 二维码以 PNG 形式从这里给出，设置页直接 <img> 引用 —— 全程不需要浏览器登录闲鱼。
 * 变更类请求只接受同源或本机回环。
 * @module dsh-plugin-xianyu-watch
 */
import { loadQRCode } from './deps.js'
import { service } from './caps.js'

export const PREFIX = '/plugins/dsh-xianyu-watch'
const MAX_BODY_BYTES = 64 * 1024

function sendJson(response, status, data) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(data))
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** 变更类请求只接受同源或本机回环。 */
export function isSameOrigin(request) {
  const host = request.headers.host
  if (typeof host !== 'string' || host.length === 0) return false
  const hostname = (host.split(':')[0] ?? '').toLowerCase()
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
  const origin = request.headers.origin
  if (origin === undefined) return isLoopback
  if (origin === 'null') return isLoopback
  try {
    const parsed = new URL(origin)
    const isSecure = request.socket !== undefined && 'encrypted' in request.socket && request.socket.encrypted === true
    return parsed.protocol === (isSecure ? 'https:' : 'http:') && parsed.host === host
  } catch {
    return false
  }
}

/**
 * 批量取真标题。
 *
 * 标题不在 session header 里，`sessionTitle.get()` 还会抛
 * `session.snapshotEvents is not a function`。只有
 * `sessionQuery.readTitleSnapshots(...)` 给得到：
 *   { sessionId, status, value: { session, title: { title } } }
 *
 * 注意：实测它**不接受数组批量**（传数组会什么都不返回），所以先试批量，
 * 拿不到就逐条查。逐条要用 await 让出事件循环，别把宿主卡住。
 */
async function readTitles(ctx, ids) {
  const query = service(ctx, 'sessionQuery')
  if (query === undefined || query === null || typeof query.readTitleSnapshots !== 'function') return []
  const collect = (raw, out) => {
    const rows = Array.isArray(raw) ? raw : (raw instanceof Map ? [...raw.values()] : (raw && typeof raw === 'object' ? [raw] : []))
    for (const row of rows) {
      const id = String(row?.sessionId ?? row?.id ?? '')
      if (id === '') continue
      const title = titleOf(row?.value) || titleOf(row)
      if (title !== '' && !out.has(id)) out.set(id, title)
    }
    return out
  }

  const found = new Map()
  try {
    collect(await query.readTitleSnapshots(ids), found)
  } catch { /* 批量不支持就走下面逐条 */ }
  if (found.size === ids.length) return [...found.entries()]

  for (const id of ids) {
    if (found.has(id)) continue
    try {
      collect(await query.readTitleSnapshots([id]), found)
      if (!found.has(id)) collect(await query.readTitleSnapshots(id), found)
    } catch { /* 单条失败不影响其它 */ }
    await new Promise((resolve) => { setImmediate(resolve) })
  }
  return [...found.entries()]
}

/**
 * 会话候选列表的唯一来源：`sessions.list()`（内存里的活会话，毫秒级）。
 *
 * **不要**改用 `sessionQuery.listSessions()` 拉全部落盘会话：它会同步读几十个
 * 会话文件，把宿主事件循环整个卡死（实测 120 秒无返回，连 Promise.race 的
 * 超时定时器都跑不起来），表现为面板转圈、消息也不处理。
 * 想给某个已关闭的会话投递，先在 DSH 里打开它，它就会出现在这里。
 */
async function listLiveSessions(ctx) {
  const out = new Map()
  try {
    const sessions = service(ctx, 'sessions')
    const list = typeof sessions?.list === 'function' ? sessions.list() : null
    for (const row of Array.isArray(list) ? list : []) {
      const header = row?.header ?? row
      const id = String(header?.id ?? row?.id ?? row?.sessionId ?? '').trim()
      if (id === '') continue
      // 这里**不**拿 cwd 当标题：多个会话常共用同一工作区，会把列表刷成一堆同名。
      out.set(id, { id, title: titleOf(header) || titleOf(row), cwd: String(header?.cwd ?? '') })
    }
  } catch { /* 该宿主没有这个服务 */ }
  return [...out.values()]
}

/** 从一堆可能的形状里挖标题：不同版本字段名不一样，别只认一种。 */
function titleOf(row) {
  const candidates = [
    row?.title?.title,
    row?.title,
    row?.value?.title?.title,
    row?.value?.title,
    row?.header?.title?.title,
    row?.header?.title,
    row?.name,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return ''
}

/**
 * 标题缓存。
 *
 * 教训：`readTitleSnapshots` 同步读 29 个会话能把请求拖到 11 秒，期间整个宿主
 * 事件循环都被占住。所以标题一律**后台补、逐条让出事件循环**，/sessions 只读缓存、
 * 立刻返回；第一次可能还没有标题，几秒后刷新页面就有。
 */
function createTitleCache(ctx) {
  const cache = new Map()
  let filledAt = 0
  let running = false
  let lastError = ''

  const yieldLoop = () => new Promise((resolve) => { setImmediate(resolve) })

  async function refresh() {
    if (running) return
    running = true
    const started = Date.now()
    const withTimeout = (promise, ms, fallback) => Promise.race([
      promise,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(fallback), ms)
        timer.unref?.()
      }),
    ])
    try {
      // 1) 活会话：快，先收进来。
      for (const row of await listLiveSessions(ctx)) {
        cache.set(row.id, row.title)
      }

      // 2) 先给已知会话补标题（快、量小）。
      await fillTitles(ctx, [...cache.keys()], withTimeout)
      // 3) 不再调用 sessionQuery.listSessions()：实测它会同步读全部会话，
      //    把宿主事件循环卡死（120s 无返回，连超时定时器都跑不起来）。
      //    列表因此只包含「当前活着的会话」+ 已选目标，足够选投递目标。
      filledAt = Date.now()
    } catch { /* 后台任务失败就下次再来 */ } finally {
      running = false
    }

    async function fillTitles(context, ids, withTimeoutFn) {
      const need = ids.filter((id) => (cache.get(id) ?? '') === '')
      // 每条查询都带超时：实测一次塞 10 个 id 会卡死不返回，2 个正常。
      for (let offset = 0; offset < need.length; offset += 2) {
        if (Date.now() - started > 60_000) break
        const batch = need.slice(offset, offset + 2)
        try {
          const snapshots = await withTimeoutFn(readTitles(context, batch), 4_000, [])
          for (const [id, title] of snapshots) {
            if (title !== '') cache.set(id, title)
          }
          if (snapshots.length === 0 && lastError === '') lastError = 'readTitleSnapshots 超时或没有返回标题'
        } catch (error) {
          lastError = String(error?.message || error).slice(0, 200)
        }
        await yieldLoop()
      }
    }
  }

  return {
    get(id) { return cache.get(id) ?? '' },
    rows() {
      return [...cache.entries()].map(([id, title]) => ({ id, title }))
    },
    /** 缓存不足 60 秒就触发一次后台补齐（不 await）。 */
    kick() {
      if (running) return
      if (cache.size > 0 && Date.now() - filledAt < 60_000) return
      void refresh()
    },
    size() { return cache.size },
    lastError() { return lastError },
  }
}

function buildState(store, auth, im, notifier) {
  const data = store.load()
  return {
    targets: store.targets(),
    deliveryMode: String(data.deliveryMode || ''),
    lastChannel: notifier?.lastChannel ?? '',
    auth: auth.describe(),
    im: im.describe(),
    pending: Array.isArray(data.pending) ? data.pending.length : 0,
    lastNotifyAt: String(data.lastNotifyAt || ''),
    lastError: String(data.lastError || ''),
    recent: Array.isArray(data.recent) ? data.recent : [],
  }
}

export function mountRoutes(ctx, deps) {
  const { store, notifier, auth, im } = deps

  ctx.inject(['webServer'], (hostCtx) => {
    hostCtx.effect(() => {
      const webServer = hostCtx.webServer
      const register = (path, handler) => webServer.register({ kind: 'exact', path: `${PREFIX}${path}`, handler })
      const rootCtx = ctx.root ?? ctx
      const titleCache = createTitleCache(rootCtx)

      const disposers = [
        register('/state', (_request, response) => {
          sendJson(response, 200, buildState(store, auth, im, notifier))
        }),

        /** 可选会话列表，面板用它渲染勾选框。 */
        register('/sessions', async (_request, response) => {
          try {
            // 活会话立即返回；缓存里补齐持久化会话和标题。
            const rows = await listLiveSessions(rootCtx)
            const seen = new Set(rows.map((row) => row.id))
            for (const row of titleCache.rows()) {
              if (!seen.has(row.id)) { rows.push(row); seen.add(row.id) }
            }
            for (const row of rows) {
              if (row.title === '') row.title = titleCache.get(row.id)
            }
            // 已勾选但当前未列出的会话也必须出现，避免面板误报或误删目标。
            for (const id of store.targets()) {
              if (!seen.has(id)) {
                rows.push({ id, title: titleCache.get(id), selectedOnly: true })
                seen.add(id)
              }
            }
            titleCache.kick()
            sendJson(response, 200, { sessions: rows, targets: store.targets(), titlesFilled: titleCache.size(), titleError: titleCache.lastError() })
          } catch (error) {
            sendJson(response, 200, { sessions: [], targets: store.targets(), error: String(error?.message || error) })
          }
        }),

        /**
         * 登录态 + 驱动一次扫码状态查询。
         * 面板每 2 秒打一次这里，扫码确认后这里顺手把 IM 拉起来。
         */
        register('/login/status', async (_request, response) => {
          let state
          try {
            state = await auth.pollOnce()
          } catch (error) {
            state = { ...auth.describe(), lastError: String(error?.message || error) }
          }
          if (state?.state === 'logged-in' && im.state !== 'connected' && im.state !== 'connecting') {
            void im.connect().catch(() => { /* 失败会在下一次状态里体现 */ })
          }
          sendJson(response, 200, { auth: state, im: im.describe(), state: buildState(store, auth, im, notifier) })
        }),

        /** 二维码 PNG。没有二维码时返回 404，面板据此显示「点此生成」。 */
        register('/login/qr.png', async (_request, response) => {
          const content = auth.qrContent()
          if (content === '') {
            response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
            response.end('no qr')
            return
          }
          const QRCode = loadQRCode(ctx.logger)
          if (QRCode === null) {
            response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
            response.end('qrcode dependency missing')
            return
          }
          try {
            const buffer = await QRCode.toBuffer(content, { type: 'png', width: 320, margin: 1, errorCorrectionLevel: 'M' })
            response.writeHead(200, {
              'content-type': 'image/png',
              'cache-control': 'no-store',
              'content-length': String(buffer.length),
            })
            response.end(buffer)
          } catch (error) {
            response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
            response.end(String(error?.message || error))
          }
        }),

        register('/debug', async (_request, response) => {
          sendJson(response, 200, { state: buildState(store, auth, im, notifier) })
        }),

        /** 外部脚本也能手动喂一条（走同一套去重、队列、投递方式）。 */
        register('/inbound', async (request, response) => {
          if (request.method !== 'POST') { sendJson(response, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(request)) { sendJson(response, 403, { error: 'forbidden' }); return }
          let body
          try {
            body = await readJsonBody(request)
          } catch (error) {
            sendJson(response, 400, { error: String(error?.message || error) })
            return
          }
          const text = String(body?.text ?? '').trim()
          const result = await notifier.enqueue(text, { mode: body?.mode })
          sendJson(response, 200, { ...result, state: buildState(store, auth, im, notifier) })
        }),

        register('/action', async (request, response) => {
          if (request.method !== 'POST') { sendJson(response, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(request)) { sendJson(response, 403, { error: 'forbidden' }); return }
          let body = null
          try { body = await readJsonBody(request) } catch { body = null }
          const action = String(body?.action ?? '').trim()
          try {
            if (action === 'qr' || action === 'login') {
              const result = await auth.startQr()
              sendJson(response, 200, { ok: true, auth: result, state: buildState(store, auth, im, notifier) })
              return
            }
            if (action === 'logout') {
              await im.disconnect()
              await auth.logout()
              sendJson(response, 200, { ok: true, state: buildState(store, auth, im, notifier) })
              return
            }
            if (action === 'im') {
              const result = await im.connect()
              sendJson(response, 200, { ok: true, im: result, state: buildState(store, auth, im, notifier) })
              return
            }
            if (action === 'targets') {
              const list = Array.isArray(body?.value) ? body.value
                : (Array.isArray(body?.targets) ? body.targets : null)
              if (list === null) { sendJson(response, 400, { error: '缺少 value 数组（会话 id 列表）' }); return }
              await store.setTargets(list)
              sendJson(response, 200, { ok: true, targets: store.targets(), state: buildState(store, auth, im, notifier) })
              return
            }
            if (action === 'bind') {
              const sessionId = String(body?.sessionId ?? '').trim()
              if (sessionId === '') { sendJson(response, 400, { error: '缺少 sessionId' }); return }
              await store.addTarget(sessionId)
              sendJson(response, 200, { ok: true, targets: store.targets(), state: buildState(store, auth, im, notifier) })
              return
            }
            if (action === 'unbind') {
              // 「解绑」= 清空整张列表；只想去掉一个用 action=targets 传新列表。
              await store.setTargets([])
              sendJson(response, 200, { ok: true, targets: [], state: buildState(store, auth, im, notifier) })
              return
            }
            if (action === 'mode') {
              const raw = String(body?.value ?? body?.mode ?? '').trim().toLowerCase()
              if (raw !== 'steer' && raw !== 'followup') {
                sendJson(response, 400, { error: 'value 只支持 steer（插话）或 followup（正常发送）' })
                return
              }
              await store.setDeliveryMode(raw)
              sendJson(response, 200, { ok: true, deliveryMode: raw, state: buildState(store, auth, im, notifier) })
              return
            }
            if (action === 'clearPending') {
              await notifier.clearPending()
              sendJson(response, 200, { ok: true, state: buildState(store, auth, im, notifier) })
              return
            }
            sendJson(response, 400, { error: 'action 只支持 qr / logout / im / targets / bind / unbind / mode / clearPending' })
          } catch (error) {
            sendJson(response, 500, { error: String(error?.message || error) })
          }
        }),
      ]

      return () => { for (const dispose of disposers) dispose() }
    }, 'xianyu-watch: routes')
  })
}