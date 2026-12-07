/**
 * dsh-plugin-xianyu-watch：盯闲鱼买家消息，推到指定 DSH 会话并唤醒 AI。
 *
 * 实现方式是**协议直连**，不依赖任何浏览器：
 *   - 扫码登录：passport.qr.generate / query，二维码由本插件在「设置」页自己渲染；
 *   - 收消息：IM WebSocket 长连接（服务端推送），不是轮询、不是截图、不是 DOM 差分。
 *
 * 边界（刻意为之）：
 *   - 只收不发：不替你回买家，不改闲鱼侧任何状态；
 *   - 只对绑定的那一个会话说话，不跨会话转发；
 *   - 不注入系统提示，不写指令性文案。
 * @module dsh-plugin-xianyu-watch
 */
import { Store } from './store.js'
import { Notifier } from './notifier.js'
import { Auth } from './auth.js'
import { ImClient } from './im.js'
import { registerTools } from './tools.js'
import { mountRoutes } from './routes.js'

export const name = 'xianyu-watch'
export const inject = ['agents', 'tools']

/** IM 连不上时的重试间隔。 */
const IM_RETRY_MS = 15_000

export function apply(ctx, config = {}) {
  const store = new Store(ctx, config.stateFile ? { file: config.stateFile } : {})
  const notifier = new Notifier({
    ctx,
    store,
    logger: ctx.logger,
    defaultMode: config.deliveryMode,
  })
  const auth = new Auth({ store, logger: ctx.logger })
  const im = new ImClient({ auth, logger: ctx.logger, onMessage: (formatted) => { onIncoming(formatted) } })

  /** 收到一条真实买家消息 → 排队投递到绑定会话。 */
  function onIncoming(formatted) {
    const text = `[闲鱼新消息] ${formatted.line}`
    void (async () => {
      const result = await notifier.enqueue(text, { hint: formatted.conversationId })
      await store.pushRecent({
        at: new Date().toISOString(),
        text: formatted.line.slice(0, 300),
        ok: result?.ok === true,
        note: result?.ok === true ? '' : String(result?.reason || result?.error || ''),
      })
    })()
  }

  ctx.effect(() => {
    let disposed = false
    let retryTimer = null

    const disposeTools = registerTools(ctx, { store, notifier, auth, im })
    mountRoutes(ctx, { ctx, store, notifier, auth, im })

    const scheduleImRetry = () => {
      if (disposed || retryTimer !== null) return
      retryTimer = setTimeout(() => {
        retryTimer = null
        void connectIm()
      }, IM_RETRY_MS)
      retryTimer.unref?.()
    }

    async function connectIm() {
      if (disposed) return
      if (auth.state !== 'logged-in') return
      try {
        await im.connect()
        ctx.logger?.info?.('xianyu-watch: IM 已连接，开始接收消息')
      } catch (error) {
        ctx.logger?.warn?.(`xianyu-watch: IM 连接失败，${IM_RETRY_MS / 1000}s 后重试：${String(error?.message || error)}`)
        scheduleImRetry()
      }
    }

    void (async () => {
      try {
        await store.init()
      } catch (error) {
        ctx.logger?.warn?.(`xianyu-watch: 状态初始化失败：${String(error?.message || error)}`)
      }
      if (disposed) return

      // config 里预置的目标只当作「一个默认勾选」，不覆盖用户在面板里的选择。
      const preset = String(config.targetSessionId || '').trim()
      if (preset !== '' && store.targets().length === 0) await store.addTarget(preset)
      if (disposed) return

      if (config.autoStart === false) return
      // 没有保存的登录凭证就什么都不做，等用户在设置页扫码。
      if (!auth.restore()) return
      await connectIm()
    })()

    return () => {
      disposed = true
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
      notifier.stop()
      auth.stop()
      void im.disconnect()
      disposeTools()
    }
  }, 'xianyu-watch: lifecycle')
}

export default { name, inject, apply }
