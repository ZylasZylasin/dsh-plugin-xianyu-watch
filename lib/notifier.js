/**
 * 投递：把一条文本送到绑定的那个会话并唤醒它。
 *
 * 只用宿主公开接口：agents.get / agents.resume / whenIdle / followup。
 * resume 时按会话的 agentPreset 挂载工具层——裸 resume 恢复出来的 agent 只有
 * 基础工具，插件工具不会存在（conversation-teams / mailwatch 都踩过这个坑）。
 *
 * 队列串行处理，失败按 30s / 2min / 10min / 30min 退避重试。
 * @module dsh-plugin-xianyu-watch
 */
import { randomUUID, createHash } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { service, methodOf, safeMessage } from './caps.js'
import { PENDING_LIMIT } from './store.js'

/** 重试间隔：30s / 2min / 10min / 30min。 */
export const RETRY_DELAYS = [30_000, 120_000, 600_000, 1_800_000]
/** 等目标会话空闲的上限；followup 本身会排队，所以不必等太久。 */
const IDLE_TIMEOUT_MS = 20_000
/** 同一条文本在这个窗口内重复出现，视为同一次渲染抖动，不再推。 */
const DEDUPE_TTL_MS = 20_000

function waitIdle(agent, timeoutMs) {
  const whenIdle = methodOf(agent, 'whenIdle')
  if (whenIdle === null) return Promise.resolve()
  let timer = null
  return Promise.race([
    (async () => {
      try { await whenIdle.call(agent) } catch { /* 忙/被取消都不影响排队 */ }
    })(),
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
      timer.unref?.()
    }),
  ]).finally(() => { if (timer !== null) clearTimeout(timer) })
}

/** 归一化投递方式：steer=插话，followup=正常发送。空串表示「用默认」。 */
export function normaliseMode(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (raw === 'steer' || raw === 'urgent' || raw === 'interject' || raw === '插话') return 'steer'
  if (raw === 'followup' || raw === 'normal' || raw === 'next-turn' || raw === '正常' || raw === '正常发送') return 'followup'
  return ''
}

export class Notifier {
  constructor({ ctx, store, logger, caps, defaultMode }) {
    this.ctx = ctx
    this.store = store
    this.logger = logger
    this.caps = caps ?? {}
    this.defaultMode = normaliseMode(defaultMode)
    this.chain = Promise.resolve()
    this.timer = null
    this.stopped = false
    this.lastHash = ''
    this.lastHashAt = 0
    this.lastChannel = ''
  }

  /** 这条记录该用哪种投递方式：记录自带的优先，其次全局设置，最后 config 默认。 */
  modeOf(record) {
    const own = normaliseMode(record?.mode)
    if (own !== '') return own
    const stored = normaliseMode(this.store.deliveryMode())
    if (stored !== '') return stored
    return this.defaultMode === 'steer' ? 'steer' : 'followup'
  }

  /** 持久化一条待投并立刻尝试。返回结构化结果，调用方靠 ok 判断有没有送到。 */
  async enqueue(text, meta = {}) {
    const body = String(text || '').trim()
    if (body === '') return { ok: false, reason: '空消息' }
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 16)
    const now = Date.now()
    if (hash === this.lastHash && now - this.lastHashAt < DEDUPE_TTL_MS) {
      return { ok: true, deduped: true, reason: '短时间去重，未重复投递' }
    }
    this.lastHash = hash
    this.lastHashAt = now

    // 目标可以是显式指定的一个，也可以是设置里勾选的全部会话。
    const explicit = String(meta.sessionId || '').trim()
    const targets = explicit !== '' ? [explicit] : this.store.targets()
    if (targets.length === 0) {
      return { ok: false, reason: '未选择目标会话：请在设置页「闲鱼消息值守」里勾选，或运行 xianyu_watch action=bind' }
    }

    const base = {
      createdAt: now,
      attempts: 0,
      nextAt: 0,
      // 空串=投递时按当时的全局设置决定，不把老设置焊死在这条记录上。
      mode: normaliseMode(meta.mode),
      hint: String(meta.hint || ''),
    }
    // 每个目标一条独立记录：重试、失败归因、插话/正常发送都按目标各自结算。
    const records = targets.map((sessionId) => ({ ...base, id: randomUUID(), sessionId, text: body }))

    const current = this.store.load()
    if (current.pending.length + records.length > PENDING_LIMIT) {
      return { ok: false, reason: `待投队列已满（上限 ${PENDING_LIMIT} 条），请先清空` }
    }
    await this.store.commit((state) => ({ pending: [...state.pending, ...records] }))
    const result = await this.drain()
    return { ...result, targets }
  }

  /** 串行处理待投队列；一次只跑一个，避免同一会话被并发唤醒。 */
  drain() {
    this.chain = this.chain
      .then(() => this.runOnce())
      .catch((error) => ({ ok: false, delivered: 0, failed: 1, error: safeMessage(error) }))
    return this.chain
  }

  async runOnce() {
    if (this.stopped) return { ok: false, reason: 'stopped' }
    const now = Date.now()
    const pending = this.store.load().pending
    let delivered = 0
    let failed = 0
    let dead = 0
    const channels = []
    try {
      for (const record of pending) {
        if (record.dead === true) { dead += 1; continue }
        if (record.nextAt !== undefined && record.nextAt > now) continue
        if ((record.attempts || 0) >= RETRY_DELAYS.length) {
          dead += 1
          await this.updatePending(record.id, { dead: true })
          continue
        }
        try {
          const outcome = await this.deliver(record.text, this.modeOf(record), record.sessionId)
          if (outcome?.channel) channels.push(outcome.channel + (outcome.demoted ? `:${outcome.demoted}` : ''))
          await this.removePending(record.id)
          await this.store.commit(() => ({ lastNotifyAt: new Date().toISOString(), lastError: '' }))
          delivered += 1
        } catch (error) {
          failed += 1
          const attempts = (record.attempts || 0) + 1
          const delay = RETRY_DELAYS[Math.min(attempts - 1, RETRY_DELAYS.length - 1)]
          await this.updatePending(record.id, {
            attempts,
            nextAt: Date.now() + delay,
            lastError: safeMessage(error),
          })
          await this.store.commit(() => ({ lastError: safeMessage(error) }))
          this.logger?.warn?.(`xianyu-watch: 投递失败（第 ${attempts} 次）：${safeMessage(error)}`)
        }
      }
    } finally {
      this.armRetry()
    }
    return { ok: failed === 0, delivered, failed, dead, channels }
  }

  updatePending(id, partial) {
    return this.store.commit((current) => ({
      pending: current.pending.map((row) => (row.id === id ? { ...row, ...partial } : row)),
    }))
  }

  removePending(id) {
    return this.store.commit((current) => ({
      pending: current.pending.filter((row) => row.id !== id),
    }))
  }

  /** 队列里还有到点该重试的，就挂一个定时器。 */
  armRetry() {
    if (this.stopped) return
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
    const now = Date.now()
    const due = this.store.load().pending
      .filter((record) => record.dead !== true)
      .filter((record) => (record.attempts || 0) < RETRY_DELAYS.length)
      .map((record) => Number(record.nextAt) || 0)
      .sort((a, b) => a - b)[0]
    // 过期的记录也要拉起来，不能因为 nextAt 已过期就永远不动。
    if (due === undefined) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.drain()
    }, Math.max(1_000, due - now))
    this.timer.unref?.()
  }

  /** 解析目标会话：活着直接用，否则按 preset 恢复。 */
  async resolveAgent(sessionId) {
    const agents = service(this.ctx, 'agents')
    if (agents === undefined || agents === null) throw new Error('宿主未提供 agents 服务')
    const get = methodOf(agents, 'get')
    if (get !== null) {
      try {
        const live = get.call(agents, sessionId)
        if (live) return live
      } catch { /* 继续尝试 resume */ }
    }
    const resume = methodOf(agents, 'resume')
    if (resume === null) throw new Error('宿主未提供 agents.resume，无法唤醒已关闭的会话')
    const options = { resumeSessionId: sessionId }
    const setup = await this.buildSetup(sessionId)
    if (setup !== undefined) options.setup = setup
    let handle
    try {
      handle = await resume.call(agents, options)
    } catch (error) {
      throw new Error(
        `唤醒会话失败（${sessionId.slice(0, 8)}…）：${safeMessage(error)}。`
        + '请确认这个 ID 是宿主里真实存在的会话，或重新绑定一次。',
      )
    }
    const after = get !== null ? get.call(agents, sessionId) : null
    const agent = after || handle?.agent || null
    if (!agent) throw new Error('会话已恢复但未注册，需手动打开一次该会话')
    return agent
  }

  /** 按会话的 agentPreset 组装 setup，让恢复出的 agent 带上原工具层。 */
  async buildSetup(sessionId) {
    const sessionQuery = this.caps?.sessionQuery ?? service(this.ctx, 'sessionQuery')
    const agentPresets = this.caps?.agentPresets ?? service(this.ctx, 'agentPresets')
    const observe = methodOf(sessionQuery, 'observeSession')
    const resolve = methodOf(agentPresets, 'resolve')
    const mount = methodOf(agentPresets, 'mount')
    if (observe === null || resolve === null || mount === null) return undefined
    try {
      const observation = await observe.call(sessionQuery, sessionId, { projectionMode: 'all' })
      const wanted = observation?.projections?.values?.agentPreset
      const composed = await resolve.call(agentPresets, wanted)
      const presetId = composed?.id ?? wanted
      if (!presetId) return undefined
      return async (agentCtx) => { await mount.call(agentPresets, agentCtx, presetId) }
    } catch (error) {
      this.logger?.warn?.(`xianyu-watch: 读取 preset 失败，退回裸 resume：${safeMessage(error)}`)
      return undefined
    }
  }

  /** 真正投递一条文本。失败抛出，由队列决定是否重试。
   *
   * @param {string} text 正文
   * @param {'steer'|'followup'} mode steer=插话（进当前轮的下一个 step，不等本轮结束）；
   *   followup=正常发送（排队成一个新 turn，目标忙时压到 next-turn）
   * @param {string} sessionId 目标会话（来自队列记录，逐个目标独立投递）
   * @returns {Promise<{channel:'steer'|'followup', demoted:string}>}
   */
  async deliver(text, mode = 'followup', sessionId = '') {
    const target = String(sessionId || '').trim()
    if (target === '') throw new Error('这条队列记录没有目标会话，请重新在设置页勾选目标')
    const agent = await this.resolveAgent(target)
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      // session format v4 只接受 producer-owned kind（`plugin:<name>`）。
      // 旧写法 {kind:'plugin', plugin:'x'} 是 v3 wrapper，v4 采纳时会抛
      // "format v4 message requires a producer-owned source kind"。
      source: { kind: 'plugin:xianyu-watch' },
    })

    // 插话：走宿主 next-step 通道，当前轮的下一个 step 边界就能被 claim。
    // 这条路径**不能**等目标空闲——等了就变成"本轮跑完才说"，插话失去意义。
    let demoted = ''
    if (mode === 'steer') {
      const steer = methodOf(agent, 'steer')
      if (steer === null) {
        demoted = 'no-steer'
      } else {
        try {
          await steer.call(agent, message)
          this.lastChannel = 'steer'
          return { channel: 'steer', demoted: '' }
        } catch (error) {
          // 宿主有 steer 但调用抛错：回落 followup，并在结果里留痕，不假装插话成功。
          demoted = 'steer-error'
          this.logger?.warn?.(`xianyu-watch: steer 失败，回落 followup：${safeMessage(error)}`)
        }
      }
      if (demoted !== '') {
        this.logger?.warn?.(`xianyu-watch: 宿主不支持插话（${demoted}），本条按正常发送投递`)
      }
    }

    // 正常发送：排队一个独立 turn 并唤醒 driver；目标忙时宿主排进 next-turn。
    await waitIdle(agent, IDLE_TIMEOUT_MS)
    const followup = methodOf(agent, 'followup')
    if (followup === null) throw new Error('目标会话不支持 followup')
    await followup.call(agent, message)
    this.lastChannel = 'followup'
    return { channel: 'followup', demoted }
  }

  /** 清空待投队列（含死信）。 */
  async clearPending() {
    await this.store.commit(() => ({ pending: [] }))
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
  }

  stop() {
    this.stopped = true
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
  }
}
