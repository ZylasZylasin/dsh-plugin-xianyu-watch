/**
 * 模型侧工具：`xianyu_watch`。
 *
 * 没有界面也能用：在目标会话里说一句「把闲鱼消息绑到这个会话」即可绑定。
 * 扫码登录走设置页（二维码由插件自己渲染），工具只负责查状态和驱动重连。
 * @module dsh-plugin-xianyu-watch
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { normaliseMode } from './notifier.js'

const DESCRIPTION =
  'Control the Xianyu buyer-message watcher: bind the current session as the delivery target, '
  + 'choose how messages are delivered, inspect login and connection status, or send a test message '
  + 'through the whole chain. QR login happens in Settings → Xianyu message watch, not here. '
  + 'Actions: bind | unbind | mode | status | login | logout | test | clearPending.'

const textRender = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

/** 从宿主给的执行上下文里取「当前对话」的可信身份。 */
function callerIdOf(exec) {
  const agent = exec !== undefined && exec !== null ? exec.agent : null
  if (agent === null || agent === undefined) return ''
  const candidates = [agent.id, agent.sessionId, agent.session?.id]
  for (const candidate of candidates) {
    const value = String(candidate ?? '').trim()
    if (value !== '') return value
  }
  return ''
}

export function registerTools(ctx, deps) {
  const { store, notifier, auth, im } = deps

  const tool = ctx.tools.register(defineTool({
    name: 'xianyu_watch',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'bind | unbind | mode | status | login | logout | test | clearPending',
      },
      text: {
        type: 'string',
        description: 'Only for action=test: the text to push through the delivery chain.',
      },
      sessionId: {
        type: 'string',
        description: 'Only for action=bind: bind this session id instead of the current session.',
      },
      value: {
        type: 'string',
        description: "Only for action=mode: 'steer' (interject into the running turn's next step) or "
          + "'followup' (normal send). Omit to read the current setting.",
      },
      mode: {
        type: 'string',
        description: "Only for action=test: 'steer' or 'followup'. Omit to use the saved default.",
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
        },
        additionalProperties: false,
      },
      render: textRender,
    },
    async execute(args = {}, exec) {
      const action = String(args.action ?? '').trim()
      const callerId = callerIdOf(exec)
      const reply = (ok, detail) => ({
        ok,
        text: typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2),
      })
      const snapshot = () => ({
        targets: store.targets(),
        deliveryMode: store.deliveryMode() === '' ? (normaliseMode(notifier.defaultMode) || 'followup') : store.deliveryMode(),
        lastChannel: notifier.lastChannel,
        auth: auth.describe(),
        im: { state: im.state, reason: im.reason, lastError: im.lastError, received: im.received },
        pending: store.load().pending.length,
        lastNotifyAt: String(store.load().lastNotifyAt || ''),
        recent: (store.load().recent || []).slice(0, 5),
      })

      if (action === 'bind') {
        const explicit = String(args.sessionId ?? '').trim()
        const target = explicit !== '' ? explicit : callerId
        if (target === '') return reply(false, '宿主没有提供当前会话 id，无法绑定；请显式传 sessionId。')
        await store.addTarget(target)
        return reply(true, {
          note: '已把这个会话加入投递目标（一条消息会推给列表里所有会话）。',
          state: snapshot(),
        })
      }

      if (action === 'unbind') {
        const explicit = String(args.sessionId ?? '').trim()
        const target = explicit !== '' ? explicit : callerId
        if (target === '') {
          await store.setTargets([])
          return reply(true, { note: '已清空投递目标列表。', state: snapshot() })
        }
        await store.removeTarget(target)
        return reply(true, { note: '已把这个会话从投递目标里移除。', state: snapshot() })
      }

      if (action === 'mode') {
        const raw = String(args.value ?? '').trim()
        if (raw === '') {
          const stored = store.deliveryMode()
          const effective = stored === '' ? (normaliseMode(notifier.defaultMode) || 'followup') : stored
          return reply(true, {
            note: '当前投递方式。',
            saved: stored === '' ? '（未单独设置，跟随 config 默认）' : stored,
            effective,
            meaning: effective === 'steer'
              ? '插话：进目标会话当前轮的下一个 step，不等本轮结束'
              : '正常发送：排队成一个新 turn，目标忙时压到 next-turn',
          })
        }
        const mode = normaliseMode(raw)
        if (mode === '') return reply(false, `无法识别的投递方式：${raw}。只支持 steer / followup`)
        await store.setDeliveryMode(mode)
        return reply(true, {
          note: mode === 'steer' ? '已把默认投递方式设为「插话」。' : '已把默认投递方式设为「正常发送」。',
          state: snapshot(),
        })
      }

      if (action === 'status') return reply(true, { state: snapshot() })

      if (action === 'login') {
        const result = await auth.startQr()
        return reply(true, {
          note: '二维码已生成，请在 DeepSeek 设置页「闲鱼消息值守」里用手机闲鱼扫码。',
          auth: result,
        })
      }

      if (action === 'logout') {
        await im.disconnect()
        await auth.logout()
        return reply(true, { note: '已退出登录并清除本地凭证。', state: snapshot() })
      }

      if (action === 'test') {
        const text = String(args.text ?? '').trim() || '[闲鱼值守自检] 这是一条测试消息，用于验证投递链路。'
        if (store.targets().length === 0) return reply(false, '目标会话列表是空的，先在设置页勾选，或运行 action=bind。')
        const result = await notifier.enqueue(text, { mode: normaliseMode(args.mode) })
        return reply(result?.ok === true, { result, state: snapshot() })
      }

      if (action === 'clearPending') {
        await notifier.clearPending()
        return reply(true, { note: '待投队列已清空。', state: snapshot() })
      }

      return reply(false, `未知 action：${action}`)
    },
  }))

  return () => { tool() }
}
