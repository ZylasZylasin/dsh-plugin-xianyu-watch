/**
 * 扫码登录（协议直连，不经过浏览器）。
 *
 * 流程：passport.qr.generate() 拿二维码内容 + (t, ck) → 前端渲染成图片给手机扫
 *      → 轮询 passport.qr.query({ t, ck }) → CONFIRMED 后取 Cookie。
 *
 * Cookie 落在插件状态文件里（明文）。它等价于账号登录凭证，请当成密码对待。
 * @module dsh-plugin-xianyu-watch
 */
import { loadGoofish } from './deps.js'
import { safeMessage } from './caps.js'

/** 二维码有效期：超过就作废，重新生成。 */
const QR_TTL_MS = 180_000
/** 轮询间隔。 */
const POLL_MS = 2000

function pickData(response) {
  return response?.content?.data ?? response?.data ?? response?.content ?? response ?? {}
}

/** 状态字符串归一：不同版本返回的字段/枚举写法不完全一致。 */
function readStatus(data) {
  const raw = data?.qrCodeStatus ?? data?.status ?? data?.qrCodeStatusEnum ?? ''
  return String(raw ?? '').toUpperCase()
}

export class Auth {
  constructor({ store, logger }) {
    this.store = store
    this.logger = logger
    this.client = null
    this.qr = null            // { t, ck, codeContent, at }
    this.state = 'logged-out' // logged-out | waiting-scan | scanned | logged-in | expired | error
    this.reason = ''
    this.timer = null
    this.stopping = false
    this.lastError = ''
  }

  /** 懒创建 Goofish 客户端，并把已保存的 Cookie 带上。 */
  ensureClient() {
    if (this.client !== null) return this.client
    const Goofish = loadGoofish(this.logger)
    if (Goofish === null) {
      this.state = 'error'
      this.reason = '依赖 goofish-client 未安装或加载失败'
      throw new Error(this.reason)
    }
    const cookie = this.store.cookie()
    this.client = cookie === '' ? new Goofish() : new Goofish({ cookie })
    if (cookie !== '') {
      try { this.client.updateCookieMtop?.(cookie) } catch { /* 老版本可能没有这个方法 */ }
    }
    return this.client
  }

  /** 有保存的 Cookie 就直接进入已登录态；上次被判失效则不假装登录。 */
  restore() {
    const cookie = this.store.cookie()
    if (cookie === '') return false
    if (this.store.authInvalid()) {
      this.state = 'expired'
      this.reason = '上次登录已失效，请重新扫码'
      return false
    }
    this.state = 'logged-in'
    this.reason = '已加载保存的登录凭证'
    return true
  }

  /** 生成并开始等待扫码。 */
  async startQr() {
    const client = this.ensureClient()
    this.stopTimer()
    this.lastError = ''
    // 已有有效 Cookie 时，生成二维码只是准备重新登录，不应把现有会话显示成未登录。
    // 状态保持 logged-in；qr 单独存在，面板仍可显示二维码。
    const relogin = this.store.cookie() !== '' && this.state === 'logged-in'
    let data
    try {
      const response = await client.api.passport.qr.generate()
      data = pickData(response)
    } catch (error) {
      this.state = 'error'
      this.lastError = safeMessage(error)
      this.reason = `生成二维码失败：${this.lastError}`
      throw new Error(this.reason)
    }
    const codeContent = String(data?.codeContent ?? '').trim()
    if (codeContent === '') {
      this.state = 'error'
      this.reason = '二维码接口没有返回 codeContent'
      throw new Error(this.reason)
    }
    this.qr = { codeContent, t: data?.t, ck: data?.ck, at: Date.now() }
    this.state = relogin ? 'logged-in' : 'waiting-scan'
    this.reason = relogin ? '已登录；可扫码切换到其他账号，当前连接保持有效' : '请用手机闲鱼 App 扫码'
    this.armPoll()
    return this.describe()
  }

  armPoll() {
    this.stopTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.pollOnce().finally(() => {
        if (this.timer === null && (this.state === 'waiting-scan' || (this.state === 'logged-in' && this.qr !== null))) this.armPoll()
      })
    }, POLL_MS)
    this.timer.unref?.()
  }

  stopTimer() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** 查一次扫码状态。 */
  async pollOnce() {
    if (this.qr !== null && Date.now() - this.qr.at <= QR_TTL_MS && this.state === 'logged-in') {
      // 重新登录二维码尚未确认时，保持当前登录状态。
      return this.describe()
    }
    if (this.qr === null) return this.describe()
    if (Date.now() - this.qr.at > QR_TTL_MS) {
      this.qr = null
      this.state = 'expired'
      this.reason = '二维码已过期，请重新生成'
      return this.describe()
    }
    const client = this.ensureClient()
    let data
    try {
      const response = await client.api.passport.qr.query({ t: this.qr.t, ck: this.qr.ck })
      data = pickData(response)
    } catch (error) {
      this.lastError = safeMessage(error)
      return this.describe()
    }

    const status = readStatus(data)
    if (status.includes('CONFIRMED') || status.includes('SUCCESS')) {
      const cookie = this.finishLogin(client, data)
      return { ...this.describe(), cookiePreview: cookie.slice(0, 12) + '…' }
    }
    if (status.includes('SCANNED')) {
      this.state = 'scanned'
      this.reason = '已扫码，请在手机上确认登录'
      return this.describe()
    }
    if (status.includes('EXPIRED') || status.includes('CANCEL')) {
      this.qr = null
      this.state = 'expired'
      this.reason = '二维码已失效，请重新生成'
      return this.describe()
    }
    this.reason = `等待扫码（${status || 'NEW'}）`
    return this.describe()
  }

  /** 扫码确认后收尾：取 Cookie、写盘、交给 IM。 */
  finishLogin(client, data) {
    let cookie = ''
    try {
      cookie = String(client.getCookiePassport?.() ?? '')
    } catch { /* 下面用 response 里的兜底 */ }
    if (cookie === '') cookie = String(data?.cookie ?? data?.cookies ?? '')
    if (cookie !== '') {
      try { client.updateCookieMtop?.(cookie) } catch { /* 忽略 */ }
      void this.store.setCookie(cookie)
    }
    // 重新登录成功：清掉「上次失效」标记，下次启动才会正常进入已登录态。
    void this.store.setAuthInvalid(false)
    this.qr = null
    this.stopTimer()
    this.state = 'logged-in'
    this.reason = '登录成功'
    this.lastError = ''
    return cookie
  }

  async logout() {
    this.stopTimer()
    this.qr = null
    this.client = null
    this.state = 'logged-out'
    this.reason = '已退出登录'
    this.lastError = ''
    await this.store.setCookie('')
    await this.store.setAuthInvalid(false)
  }

  /**
   * 接口判定登录已失效（会话过期、凭证被拒）。
   *
   * 只保存了 Cookie 就当「已登录」是靠不住的：闲鱼会话很短，过期后
   * 界面仍显示「已登录」，直到取 IM 令牌时才失败。这里把状态如实降级，
   * 让面板提示重新扫码，而不是停在 connecting。
   */
  markExpired(reason = '') {
    this.stopTimer()
    this.qr = null
    this.state = 'expired'
    this.reason = reason === '' ? '登录已失效，请重新扫码' : `登录已失效，请重新扫码（${reason}）`
    this.lastError = reason
    void this.store.setAuthInvalid(true)
  }

  /** 给面板/工具看的快照。不含 Cookie 正文。 */
  describe() {
    const reloginQr = this.qr !== null && this.state === 'logged-in'
    return {
      state: this.state,
      reason: this.reason,
      lastError: this.lastError,
      hasCookie: this.store.cookie() !== '',
      qrState: this.qr === null ? '' : (reloginQr ? 'relogin' : this.state),
      qr: this.qr === null
        ? null
        : { at: this.qr.at, ageMs: Date.now() - this.qr.at, ttlMs: QR_TTL_MS, codeLength: this.qr.codeContent.length },
    }
  }

  /** 当前二维码内容（用于渲染 PNG）。 */
  qrContent() {
    return this.qr === null ? '' : this.qr.codeContent
  }

  /**
   * 从 Cookie 里取自己的用户号（`unb`）。
   * 用来过滤「自己在闲鱼里发的消息」—— IM 通道会把自己的消息也推过来。
   */
  selfUserId() {
    const cookie = this.store.cookie()
    if (cookie === '') return ''
    const match = /(?:^|;\s*)unb=([^;]+)/.exec(cookie)
    if (match === null) return ''
    try { return decodeURIComponent(match[1]).trim() } catch { return match[1].trim() }
  }

  stop() {
    this.stopping = true
    this.stopTimer()
  }
}
