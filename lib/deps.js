/**
 * 依赖加载。
 *
 * 两个坑：
 *  1. 插件是「本地目录 link」装进 profile 的，实体在 E:\DeepSeek 插件\...，
 *     所以要优先从**插件自己的 node_modules** 解析，再退回 profile / dsh 安装目录。
 *  2. `goofish-client` 的 ESM 构建里有个坏 import（`crypto-js/md5` 缺扩展名），
 *     用 `import` 会直接 ERR_MODULE_NOT_FOUND；必须走它的 CJS 入口。
 * @module dsh-plugin-xianyu-watch
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, readdirSync } from 'node:fs'

const localRequire = createRequire(import.meta.url)

/** 候选解析根：插件自身 → 环境变量 → DSH_HOME/profiles/* → dsh 安装目录。 */
export function resolutionRoots() {
  const roots = []
  const seen = new Set()
  const push = (dir) => {
    const value = String(dir ?? '').trim()
    if (value === '' || seen.has(value)) return
    seen.add(value)
    roots.push(value)
  }
  const home = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  push((process.env.DSH_PROFILE_DIR || '').trim())
  const profile = (process.env.DSH_PROFILE || '').trim()
  if (profile !== '') push(join(home, 'profiles', profile))
  try {
    for (const name of readdirSync(join(home, 'profiles'))) push(join(home, 'profiles', name))
  } catch { /* 没有 profiles 目录就算了 */ }
  push((process.env.DSH_INSTALL_DIR || '').trim())
  return roots.filter((dir) => existsSync(dir))
}

/** 依次尝试：本包 → 各候选根。返回模块或抛错（错误里带每次尝试的原因）。 */
export function requireFromAnywhere(specifier) {
  const problems = []
  // 1) 插件自己的 node_modules（正常安装后就有）
  try {
    return localRequire(specifier)
  } catch (error) {
    problems.push(`local: ${String(error?.message || error).split('\n')[0]}`)
  }
  // 2) 逐个候选根
  for (const root of resolutionRoots()) {
    try {
      const require = createRequire(join(root, 'package.json'))
      return require(specifier)
    } catch (error) {
      problems.push(`${root}: ${String(error?.message || error).split('\n')[0]}`)
    }
  }
  throw new Error(`找不到依赖 ${specifier}。尝试过：${problems.join(' | ')}`)
}

/** goofish-client 的 Goofish 类。 */
export function loadGoofish(logger) {
  try {
    const mod = requireFromAnywhere('goofish-client')
    const Goofish = mod?.Goofish ?? mod?.default ?? mod
    if (typeof Goofish !== 'function') throw new Error('goofish-client 没有导出 Goofish 类')
    return Goofish
  } catch (error) {
    logger?.warn?.(`xianyu-watch: 加载 goofish-client 失败：${String(error?.message || error)}`)
    return null
  }
}

/** qrcode：把登录链接渲染成 PNG。 */
export function loadQRCode(logger) {
  try {
    const mod = requireFromAnywhere('qrcode')
    const QRCode = mod?.default ?? mod
    if (typeof QRCode?.toBuffer !== 'function') throw new Error('qrcode 没有导出 toBuffer')
    return QRCode
  } catch (error) {
    logger?.warn?.(`xianyu-watch: 加载 qrcode 失败：${String(error?.message || error)}`)
    return null
  }
}
