/**
 * 闲鱼 IM 长连接：服务端推送，不是轮询。
 *
 * 连接：mtop.im.getLoginToken() → wsClientIm.connect() → im.auth.register({ token })。
 *
 * 消息方向（已从 goofish-client 1.4.0 源码确认，不再猜字段名）：
 *   body.syncPushPackage.data[] 的 `data` 是 base64 编码的 msgpack；
 *   msgpackr.unpackMultiple 解出数组 n，n[1] 是消息主体；
 *   n[1][1] = senderId，n[1][2] = receiverId，n[1][3] = messageId。
 *
 * 所以「发送者 id === 登录账号 kcUserId/unb」就是自己发的，否则是别人发的。
 * 这个判据与买家 id 无关，适用于任意其他账号。
 * @module dsh-plugin-xianyu-watch
 */
import { safeMessage } from './caps.js'
import { requireFromAnywhere } from './deps.js'

const SAMPLE_KEEP = 8
const DEDUPE_KEEP = 300

/**
 * 从接口响应里挖 IM 令牌。
 *
 * 不同版本/不同路径把令牌放在 data.accessToken、content.data.accessToken、
 * body.data.token 等位置，只认一条路径就会「明明登录了却拿不到令牌」。
 * 这里按字段名递归找，且只接受长度合理的字符串。
 */
function pickToken(response) {
  const candidates = ['accessToken', 'access_token', 'token', 'imToken']
  const seen = new Set()
  const walk = (value, depth) => {
    if (value === null || value === undefined || depth > 4) return ''
    if (typeof value !== 'object') return ''
    if (seen.has(value)) return ''
    seen.add(value)
    for (const key of candidates) {
      let child
      try { child = value[key] } catch { continue }
      if (typeof child === 'string' && child.trim().length >= 8) return child.trim()
    }
    for (const key of Object.keys(value)) {
      let child
      try { child = value[key] } catch { continue }
      const found = walk(child, depth + 1)
      if (found !== '') return found
    }
    return ''
  }
  const direct = walk(response, 0)
  if (direct !== '') return direct
  // 兜底：老路径（保持向后兼容）
  const data = response?.data ?? response?.content?.data ?? response ?? {}
  return String(data?.accessToken ?? data?.token ?? '')
}

/**
 * 把失败响应压成一句人话，用于面板与错误信息。
 * 会话过期、风控、参数错误必须能被看见，不能一律报「令牌为空」。
 */
export function describeFailure(response) {
  const parts = []
  const ret = response?.ret
  if (Array.isArray(ret) && ret.length > 0) parts.push(String(ret[0]))
  const pick = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')
  for (const key of ['message', 'reason', 'msg', 'developerMessage', 'code']) {
    const v = pick(response?.[key]) || pick(response?.body?.[key])
    if (v !== '') parts.push(v)
  }
  if (parts.length > 0) return parts.join(' / ').slice(0, 300)
  try {
    return '响应缺少令牌字段，顶层键：' + Object.keys(response ?? {}).slice(0, 8).join(',')
  } catch {
    return '响应不可解析'
  }
}

/** 判断这个失败是不是「登录态失效」，需要重新扫码。 */
export function looksLikeAuthFailure(text) {
  return /SESSION_EXPIRED|SESSION_EMPTY|TOKEN_EXOIRED|TOKEN_EXPIRED|FAIL_SYS_SESSION|未登录|登录已失效|身份验证/i.test(String(text ?? ''))
}

/**
 * 把协议里的用户标识归一成字符串。
 *
 * msgpack 对长数字字符串可能解成数组（如 [181, "2219351605552@goofish"]），
 * 直接 String() 会得到乱码或 [object Object]。只接受能还原成用户 ID 的结构，
 * 不根据昵称、receiverId 或具体买家 ID 判断。
 */
export function normalizeUserId(value, depth = 0) {
  if (value === null || value === undefined || depth > 5) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    const text = String(value).trim()
    if (/^\d{4,}(?:@goofish)?$/i.test(text)) return text
    if (/^[a-z0-9_-]{3,}@goofish$/i.test(text)) return text
    return ''
  }
  if (typeof value !== 'object') return ''

  if (Array.isArray(value)) {
    // 先尝试完整字符串元素，再尝试数字 ID；扩展类型里常把真正值放在后面。
    const candidates = []
    for (const item of value) {
      const normalized = normalizeUserId(item, depth + 1)
      if (normalized !== '') candidates.push(normalized)
    }
    const full = candidates.find((item) => item.includes('@'))
    if (full !== undefined) return full
    if (candidates.length > 0) return candidates[candidates.length - 1]

    // 长数字可能被拆成若干数字段：拼接后再判断，且要求总长度合理。
    const scalarParts = value.filter((item) => ['string', 'number', 'bigint'].includes(typeof item))
    const joined = scalarParts.map((item) => String(item).replace(/\D/g, '')).join('')
    if (/^\d{4,30}$/.test(joined)) return joined
    return ''
  }

  const preferredKeys = ['uid', 'userId', 'id', 'value', 'val', '0', '1', '2']
  for (const key of preferredKeys) {
    let child
    try { child = value[key] } catch { continue }
    const normalized = normalizeUserId(child, depth + 1)
    if (normalized !== '') return normalized
  }
  for (const key of Object.keys(value)) {
    let child
    try { child = value[key] } catch { continue }
    const normalized = normalizeUserId(child, depth + 1)
    if (normalized !== '') return normalized
  }
  return ''
}

/** 只返回裸数字 ID，用于与登录 Cookie 的 unb / 用户接口 kcUserId 比较。 */
export function bareUserId(value) {
  const normalized = normalizeUserId(value)
  if (normalized === '') return ''
  const at = normalized.indexOf('@')
  return (at >= 0 ? normalized.slice(0, at) : normalized).trim()
}

/** 安全取嵌套字段。 */
function pickPath(target, path) {
  let current = target
  for (const part of path.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    try { current = current[part] } catch { return undefined }
  }
  return current
}

/** 深度收集标量，限深限宽，用于诊断未知载荷。 */
export function deepScalars(value, depth = 0, prefix = '', out = {}) {
  if (value === null || value === undefined) return out
  if (Object.keys(out).length >= 100) return out
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') {
    if (prefix !== '') out[prefix] = String(value).slice(0, 180)
    return out
  }
  if (type !== 'object' || depth > 3) return out
  for (const key of Object.keys(value)) {
    let child
    try { child = value[key] } catch { continue }
    deepScalars(child, depth + 1, prefix === '' ? key : `${prefix}.${key}`, out)
  }
  return out
}

/** 与 goofish-client decodeImData 等价的 base64 归一化。 */
function fromBase64Url(input) {
  let value = String(input || '').replace(/-/g, '+').replace(/_/g, '/')
  const remainder = value.length % 4
  if (remainder !== 0) value += '='.repeat(4 - remainder)
  return value
}

/** 解出 syncPushPackage.data[] 里的 msgpack 消息数组。 */
function decodeSyncItem(item) {
  const encoded = String(item?.data ?? '').trim()
  if (encoded === '') return null
  try {
    const msgpackr = requireFromAnywhere('msgpackr')
    const unpackMultiple = msgpackr?.unpackMultiple ?? msgpackr?.default?.unpackMultiple
    if (typeof unpackMultiple !== 'function') return null
    const buffer = Buffer.from(fromBase64Url(encoded), 'base64')
    const decoded = []
    unpackMultiple(buffer, (value) => decoded.push(value))
    return decoded.length === 1 ? decoded[0] : decoded
  } catch {
    return null
  }
}

/** 与 goofish-client formatMessage 等价：senderId 是 decoded[1][1]。 */
export function parseDecodedMessage(decoded) {
  if (!Array.isArray(decoded)) return null
  const body = decoded[1]
  if (!Array.isArray(body)) return null
  const content = body[6]
  const extension = body[10]

  const text = String(
    (content && content['3'] && content['3']['2'])
    ?? (content && content.text && content.text.text)
    ?? '',
  ).trim()
  const messageId = normalizeUserId(body[3]) || String(body[3] ?? '').trim()
  const senderId = normalizeUserId(body[1])
  const receiverId = normalizeUserId(body[2])
  const timestamp = String(body[5] ?? '').trim()
  const messageType = String((content && content['1']) ?? '').trim()
  const sessionType = String((extension && extension.sessionType) ?? '').trim()

  return {
    messageId,
    senderId,
    receiverId,
    text,
    timestamp,
    messageType,
    sessionType,
    line: text,
    raw: decoded,
  }
}

/** 发送者等于自己才过滤；senderId 明确且不是自己的消息一律保留。 */
export function isSelfMessage(message, selfId, knownSender = '') {
  const own = bareUserId(selfId)
  const sender = bareUserId(knownSender || message?.senderId)
  if (own !== '' && sender !== '') return sender === own

  for (const path of ['isSelf', 'fromSelf', 'selfSend', 'isFromMe', 'data.isSelf', 'data.fromSelf']) {
    const flag = pickPath(message, path)
    if (flag === true || flag === 'true') return true
  }
  const direction = String(pickPath(message, 'direction') ?? pickPath(message, 'data.direction') ?? '').toLowerCase()
  if (direction === 'send' || direction === 'out' || direction === 'outgoing') return true

  // 拿不到发送者时不要按 receiverId 猜方向：receiverId 是会话对端，不代表方向。
  return false
}

export function formatMessage(message) {
  if (Array.isArray(message)) return parseDecodedMessage(message)
  const text = String(message?.text ?? message?.content?.text ?? message?.msgContent ?? '').trim()
  return {
    text,
    sender: normalizeUserId(message?.senderId ?? message?.senderName),
    conversationId: String(message?.conversationId ?? message?.sessionId ?? '').trim(),
    messageId: String(message?.messageId ?? '').trim(),
    line: text,
  }
}

/** 只认本人接口里的 kcUserId / userId 等字段。 */
export function findImId(payload) {
  const ids = new Set()
  const walk = (value, depth = 0) => {
    if (value === null || value === undefined || typeof value !== 'object' || depth > 6) return
    for (const key of Object.keys(value)) {
      let child
      try { child = value[key] } catch { continue }
      if ((typeof child === 'string' || typeof child === 'number')
        && /^(kcUserId|userId|uid|selfId|loginUserId|accountId|userIdStr)$/i.test(key)
        && /^\d{5,}$/.test(String(child).trim())) {
        ids.add(String(child).trim())
      }
      walk(child, depth + 1)
    }
  }
  walk(payload)
  return [...ids]
}

export class ImClient {
  constructor({ auth, logger, onMessage }) {
    this.auth = auth
    this.logger = logger
    this.onMessage = onMessage
    this.client = null
    this.state = 'idle'
    this.reason = ''
    this.lastError = ''
    this.received = 0
    this.skippedSelf = 0
    this.selfId = ''
    this.myImId = ''
    this.lastLearnError = ''
    this.rawSamples = []
    this.messageSamples = []
    this.seen = new Set()
    this.sources = { sync: 0, formatted: 0, frame: 0 }
    this.bound = false
    this.syncTimer = null
    this.syncPokes = 0
    this.syncAcks = 0
    this.lastPts = 0
    this.lastSyncError = ''
    this.lastAckError = ''
    this.lastSenderIds = []
  }

  setState(state, reason = '') {
    this.state = state
    this.reason = reason
  }

  async connect() {
    if (this.state === 'connected') return this.describe()
    this.setState('connecting', '正在获取 IM 令牌')
    const client = this.auth.ensureClient()
    this.client = client

    let token = ''
    let response = null
    try {
      response = await client.api.mtop.im.getLoginToken()
      token = pickToken(response)
    } catch (error) {
      this.lastError = safeMessage(error)
      this.setState('error', '获取 IM 令牌失败')
      throw new Error(`获取 IM 令牌失败：${this.lastError}`)
    }
    if (token === '') {
      // 不能只说「令牌为空」：可能是登录态失效，也可能只是响应结构变了。
      // 把接口原话带出来，面板上才能判断该重新扫码还是该改解析。
      const why = describeFailure(response)
      this.lastError = `IM 令牌为空（${why}）`
      this.setState('error', this.lastError)
      if (looksLikeAuthFailure(why) && typeof this.auth.markExpired === 'function') {
        this.auth.markExpired(why)
      }
      throw new Error(this.lastError)
    }

    this.setState('connecting', '正在建立 WebSocket')
    try {
      await client.wsClientIm.connect()
      await client.api.im.auth.register({ token })
    } catch (error) {
      this.lastError = safeMessage(error)
      this.setState('error', 'WebSocket 连接或鉴权失败')
      throw new Error(`WebSocket 连接或鉴权失败：${this.lastError}`)
    }

    this.bound = false
    this.selfId = typeof this.auth.selfUserId === 'function' ? this.auth.selfUserId() : ''
    await this.learnSelfId()
    this.bindMessages(client)
    await this.startSync()
    this.setState('connected', '已连接，等待新消息')
    return this.describe()
  }

  async learnSelfId() {
    const candidates = new Set()
    if (this.selfId !== '') candidates.add(this.selfId)
    for (const label of ['getUserNav', 'getUserHead']) {
      const fn = this.client?.api?.mtop?.user?.[label]
      if (typeof fn !== 'function') continue
      try {
        const payload = await fn.call(this.client.api.mtop.user)
        for (const id of findImId(payload)) candidates.add(id)
      } catch (error) {
        this.lastLearnError = `${label}: ${safeMessage(error)}`
      }
    }
    this.lastSenderIds = [...candidates]
    this.myImId = this.selfId !== '' ? `${this.selfId}@goofish` : ''
    return this.myImId
  }

  async startSync() {
    if (this.syncTimer !== null) return
    this.syncTimer = setInterval(() => { void this.pokeSync() }, 4000)
    this.syncTimer.unref?.()
    await this.pokeSync()
  }

  stopSync() {
    if (this.syncTimer !== null) {
      clearInterval(this.syncTimer)
      this.syncTimer = null
    }
  }

  async pokeSync() {
    const api = this.client?.api?.im?.auth
    if (api === undefined || api === null) return
    let status
    try {
      status = await api.getSyncStatus()
      this.syncPokes += 1
      this.lastSyncError = ''
    } catch (error) {
      this.lastSyncError = safeMessage(error)
      return
    }
    const body = status?.body ?? {}
    const pts = Number(body.pts ?? 0)
    if (!(pts > this.lastPts)) return
    this.lastPts = pts
    try {
      await api.ackDiff?.(body)
      this.syncAcks += 1
      this.lastAckError = ''
    } catch (error) {
      this.lastAckError = safeMessage(error)
    }
  }

  bindMessages(client) {
    if (this.bound) return
    const api = client.api?.im?.message ?? {}
    let hooked = 0
    try {
      if (typeof api.onSyncPush === 'function') {
        api.onSyncPush((payload) => this.handleSyncPush(payload))
        hooked += 1
      }
    } catch (error) {
      this.logger?.warn?.(`xianyu-watch: 订阅 onSyncPush 失败：${safeMessage(error)}`)
    }
    try {
      if (typeof api.onFormattedMessage === 'function') {
        api.onFormattedMessage((payload) => this.handle(payload, 'formatted'))
        hooked += 1
      }
    } catch (error) {
      this.logger?.warn?.(`xianyu-watch: 订阅 onFormattedMessage 失败：${safeMessage(error)}`)
    }
    try {
      if (typeof api.onMessage === 'function') {
        api.onMessage((payload) => this.handle(payload, 'frame'))
        hooked += 1
      }
    } catch (error) {
      this.logger?.warn?.(`xianyu-watch: 订阅 onMessage 失败：${safeMessage(error)}`)
    }
    this.bound = hooked > 0
  }

  /** 同步包里自己解出发送者，不依赖库格式化后的残缺对象。 */
  handleSyncPush(payload) {
    this.sources.sync += 1
    const items = payload?.body?.syncPushPackage?.data
    if (!Array.isArray(items) || items.length === 0) {
      this.remember(payload, 'sync-empty')
      return
    }
    for (const item of items) {
      const decoded = decodeSyncItem(item)
      const message = parseDecodedMessage(decoded)
      if (message === null) {
        this.remember(item, 'decode-failed')
        continue
      }
      this.handle(message, 'decoded')
    }
  }

  handle(payload, source) {
    const message = Array.isArray(payload)
      ? parseDecodedMessage(payload)
      : {
        messageId: String(payload?.messageId ?? '').trim(),
        senderId: normalizeUserId(payload?.senderId),
        receiverId: normalizeUserId(payload?.receiverId),
        text: String(payload?.text ?? payload?.content?.text ?? '').trim(),
        timestamp: String(payload?.timestamp ?? '').trim(),
        messageType: String(payload?.messageType ?? '').trim(),
        sessionType: String(payload?.sessionType ?? '').trim(),
        line: String(payload?.text ?? payload?.content?.text ?? '').trim(),
        raw: payload?.raw ?? null,
      }

    if (source === 'frame') {
      // onMessage 只用来诊断；真实消息由 sync / formatted 处理，避免重复。
      if (payload?.lwp !== '/s/sync') this.remember(payload, 'frame')
      return
    }
    if (message === null) return
    if (message.text === '' && message.messageId === '') return

    this.sources[source] = (this.sources[source] ?? 0) + 1
    const fingerprint = message.messageId !== ''
      ? `id:${message.messageId}`
      : `tx:${message.senderId}|${message.receiverId}|${message.timestamp}|${message.text.slice(0, 120)}`
    if (this.seen.has(fingerprint)) return
    this.seen.add(fingerprint)
    if (this.seen.size > DEDUPE_KEEP) this.seen = new Set([...this.seen].slice(-DEDUPE_KEEP))

    const self = isSelfMessage(message, this.selfId, message.senderId)
    this.remember(message, self ? 'self' : 'incoming')
    if (self) {
      this.skippedSelf += 1
      return
    }
    if (message.text === '') return
    this.received += 1
    this.onMessage?.({
      text: message.text,
      sender: message.senderId,
      conversationId: message.receiverId,
      messageId: message.messageId,
      line: message.senderId ? `${message.senderId}：${message.text}` : message.text,
    }, message)
  }

  remember(payload, kind) {
    let sample = ''
    if (kind === 'frame') {
      try { sample = JSON.stringify(payload) } catch { sample = String(payload) }
      sample = sample.slice(0, 300)
    } else if (payload && typeof payload === 'object' && 'senderId' in payload) {
      sample = JSON.stringify({
        messageId: payload.messageId,
        senderId: payload.senderId,
        receiverId: payload.receiverId,
        text: payload.text,
        timestamp: payload.timestamp,
        messageType: payload.messageType,
        sessionType: payload.sessionType,
        selfId: this.selfId,
      })
    } else {
      try { sample = JSON.stringify(deepScalars(payload)) } catch { sample = '[unserializable]' }
      sample = sample.slice(0, 2500)
    }
    const entry = { at: new Date().toISOString(), kind, selfId: this.selfId, sample }
    this.rawSamples.push(entry)
    if (this.rawSamples.length > 20) this.rawSamples.shift()
    if (kind !== 'frame') {
      this.messageSamples.push(entry)
      if (this.messageSamples.length > SAMPLE_KEEP) this.messageSamples.shift()
    }
  }

  describe() {
    return {
      state: this.state,
      reason: this.reason,
      lastError: this.lastError,
      received: this.received,
      skippedSelf: this.skippedSelf,
      selfId: this.selfId,
      myImId: this.myImId,
      identityCandidates: this.lastSenderIds,
      bound: this.bound,
      sources: this.sources,
      sync: {
        pokes: this.syncPokes,
        acks: this.syncAcks,
        lastPts: this.lastPts,
        lastSyncError: this.lastSyncError,
        lastAckError: this.lastAckError,
      },
      samples: this.rawSamples.slice(-3),
      messageSamples: this.messageSamples.slice(-SAMPLE_KEEP),
    }
  }

  async disconnect() {
    this.stopSync()
    try { await this.client?.wsClientIm?.close?.() } catch { /* 忽略 */ }
    this.client = null
    this.bound = false
    this.setState('idle', '已断开')
  }
}