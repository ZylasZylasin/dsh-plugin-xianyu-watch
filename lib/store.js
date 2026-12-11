/**
 * 插件自己的状态文件：绑定目标会话 + 待投队列 + 最近投递记录。
 *
 * 默认 $DSH_HOME/xianyu-watch/state.json（DSH_HOME 未设时为 ~/.dsh）。
 * 写盘走「先写 .tmp 再 rename」，避免中途断电留下半个 JSON。
 * @module dsh-plugin-xianyu-watch
 */
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const PENDING_LIMIT = 50
const RECENT_LIMIT = 30

/** 状态文件路径：$DSH_HOME/xianyu-watch/state.json。 */
export function defaultStateFile() {
  const home = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  return join(home, 'xianyu-watch', 'state.json')
}

function empty() {
  return {
    // 目标会话列表：一条消息会同时投给这里所有会话。空数组=还没选。
    targets: [],
    // 'steer'=插话（当前轮下一个 step 可见） / 'followup'=正常发送（等本轮结束） / ''=用 config 默认
    deliveryMode: '',
    // 登录凭证（明文）。等价于账号密码，别外传。
    cookie: '',
    // 上次使用时被服务端判定失效（会话过期）。用来避免下次启动假装「已登录」。
    authInvalid: false,
    pending: [],
    recent: [],
    lastNotifyAt: '',
    lastPollAt: '',
    lastError: '',
  }
}

export class Store {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.file = options.file || defaultStateFile()
    this.data = empty()
    this.chain = Promise.resolve()
    this.ready = false
  }

  /** 读盘。文件不存在或内容坏了都退回空状态，不抛。 */
  async init() {
    if (this.ready) return this.data
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      this.data = { ...empty(), ...(parsed !== null && typeof parsed === 'object' ? parsed : {}) }
    } catch {
      this.data = empty()
    }
    if (!Array.isArray(this.data.pending)) this.data.pending = []
    if (!Array.isArray(this.data.recent)) this.data.recent = []
    // 老数据迁移：单个 targetSessionId → 列表。
    const legacy = String(this.data.targetSessionId || '').trim()
    if (!Array.isArray(this.data.targets)) this.data.targets = []
    if (legacy !== '' && !this.data.targets.includes(legacy)) this.data.targets.push(legacy)
    delete this.data.targetSessionId
    this.data.targets = this.data.targets.map((id) => String(id || '').trim()).filter((id) => id !== '')
    this.ready = true
    return this.data
  }

  /** 同步读缓存（不保证已 init）。 */
  load() {
    return this.data
  }

  /** 目标会话列表（副本）。 */
  targets() {
    return Array.isArray(this.data.targets) ? [...this.data.targets] : []
  }

  /** 整体覆盖。去重、去空。 */
  setTargets(ids) {
    const list = []
    for (const raw of Array.isArray(ids) ? ids : []) {
      const id = String(raw ?? '').trim()
      if (id !== '' && !list.includes(id)) list.push(id)
    }
    return this.commit(() => ({ targets: list }))
  }

  /** 追加一个（已经在列表里就原样返回）。 */
  addTarget(sessionId) {
    const id = String(sessionId ?? '').trim()
    if (id === '') return Promise.resolve(this.data)
    const list = this.targets()
    if (list.includes(id)) return Promise.resolve(this.data)
    return this.setTargets([...list, id])
  }

  /** 从列表里移除一个。 */
  removeTarget(sessionId) {
    const id = String(sessionId ?? '').trim()
    return this.setTargets(this.targets().filter((row) => row !== id))
  }

  deliveryMode() {
    return String(this.data.deliveryMode || '')
  }

  setDeliveryMode(mode) {
    return this.commit(() => ({ deliveryMode: String(mode || '') }))
  }

  cookie() {
    return String(this.data.cookie || '')
  }

  setCookie(value) {
    return this.commit(() => ({ cookie: String(value || '') }))
  }

  /** 上次是否被判定登录失效。 */
  authInvalid() {
    return this.data.authInvalid === true
  }

  setAuthInvalid(value) {
    return this.commit(() => ({ authInvalid: value === true }))
  }

  pushRecent(row) {
    return this.commit((current) => ({
      recent: [row, ...(current.recent || [])].slice(0, RECENT_LIMIT),
    }))
  }

  /**
   * 串行提交：一次只跑一个变更，避免面板/工具/监听器同时写盘互相覆盖。
   * 写盘失败只记日志、保留内存值——不能因为一次 IO 抖动把投递链路打死。
   */
  commit(mutate) {
    this.chain = this.chain
      .then(async () => {
        const patch = mutate(this.data)
        if (patch !== undefined && patch !== null) this.data = { ...this.data, ...patch }
        await this.write()
        return this.data
      })
      .catch((error) => {
        this.ctx?.logger?.warn?.(`xianyu-watch: 状态写盘失败：${String(error?.message || error)}`)
        return this.data
      })
    return this.chain
  }

  async write() {
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    await writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8')
    await rename(tmp, this.file)
  }
}
