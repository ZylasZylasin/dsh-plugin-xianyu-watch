/**
 * 宿主能力探测。
 *
 * cordis 的 ctx 是 Proxy：读一个没写进 `inject` 的服务属性会直接抛
 * `cannot get property "x" without inject`；而把名字写进 `inject` 又会让插件在
 * 缺少该服务的宿主上永远不激活。所以凡是「宿主可能有、也可能没有」的能力，
 * 一律用 `ctx.get(name)` 在用到的那一刻惰性取，绝不缓存 null。
 * @module dsh-plugin-xianyu-watch
 */

/** 安全取一个服务；取不到返回 undefined，绝不抛。 */
export function service(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
      const loose = ctx.get(name, false)
      if (loose !== undefined && loose !== null) return loose
    }
  } catch { /* 该宿主没有这个服务 */ }
  try {
    const direct = ctx[name]
    if (direct !== undefined && direct !== null) return direct
  } catch { /* 未 inject，读属性会抛 */ }
  try {
    const root = ctx.root
    if (root !== undefined && root !== null && root !== ctx) {
      if (typeof root.get === 'function') {
        const value = root.get(name)
        if (value !== undefined && value !== null) return value
        const loose = root.get(name, false)
        if (loose !== undefined && loose !== null) return loose
      }
      const viaRoot = root[name]
      if (viaRoot !== undefined && viaRoot !== null) return viaRoot
    }
  } catch { /* 同上 */ }
  return undefined
}

/** 取对象上的方法，Proxy/getter 抛错时按「没有」处理。 */
export function methodOf(target, name) {
  if (target === undefined || target === null) return null
  try {
    const fn = target[name]
    return typeof fn === 'function' ? fn : null
  } catch {
    return null
  }
}

/** 把错误压成一行可展示的文本。 */
export function safeMessage(error) {
  return String(error?.message || error?.code || error || '未知错误').slice(0, 300)
}
