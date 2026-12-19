import { BiliError, normalizeMediaUrl } from '../bilibili.js'
import { platforms } from '../platforms.js'

export const unique = items => [...new Map(items.filter(Boolean).map(item => [item.id, item])).values()]
export function playlist(provider, remoteId, title, group = 'owned', kind = 'playlist') {
  if (!remoteId || !title) return null
  return { provider, id: provider + ':' + kind + ':' + remoteId, remoteId: String(remoteId), title: String(title), group, kind }
}

export function song(provider, id, title, artists, cover, duration) {
  if (!id || !title || !/^[a-zA-Z0-9_-]+$/.test(id)) return null
  const artist = artists?.map(a => a.name || a.nickname || a.user_info?.nickname).filter(Boolean).join(' / ')
  return {
    provider, id: provider + ':' + id, remoteId: String(id), title: String(title),
    artist: artist || platforms[provider].name, cover: String(cover || '').replace(/^http:/, 'https:'),
    duration: Number(duration) || 0
  }
}

export function stream(urls, duration, extra = {}) {
  const valid = [...new Set(urls.map(normalizeMediaUrl).filter(Boolean))]
  if (!valid.length) throw new BiliError('当前账号没有可用音源。', 403)
  return { url: valid[0], backups: valid.slice(1), duration, ...extra }
}

export function mergeCookies(previous, values) {
  const jar = new Map()
  for (const item of [...previous.split(/;\s*/), ...values]) {
    const pair = item.split(';')[0].trim()
    const pos = pair.indexOf('=')
    if (pos > 0 && !/[\r\n]/.test(pair)) jar.set(pair.slice(0, pos), pair)
  }
  return [...jar.values()].join('; ')
}

export class MusicProvider {
  constructor(provider, account, fetcher) {
    this.id = provider
    this.name = platforms[provider].name
    this.account = account
    this.fetcher = fetcher
  }

  async request(address, params = {}, options = {}) {
    const url = new URL(address)
    if (options.exchange) {
      // Only the Qishui login callback needs its original query and a
      // non-JSON response. Never follow Location with an account cookie.
      if (this.id !== 'qishui' || url.origin !== 'https://api.qishui.com' || url.username || url.password)
        throw new BiliError('汽水音乐登录回调地址无效。')
    } else url.search = new URLSearchParams(params)
    const headers = { Referer: platforms[this.id].referer, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36' }
    if (options.passport) Object.assign(headers, options.passport)
    const cookie = options.anonymous ? '' : this.account.cookie
    if (cookie) headers.Cookie = cookie
    const init = { headers, redirect: options.exchange ? 'manual' : 'error', signal: AbortSignal.timeout(18000) }
    if (options.form || options.json) {
      init.method = 'POST'
      init.body = options.form ? new URLSearchParams(options.form).toString() : JSON.stringify(options.json)
      headers['Content-Type'] = options.form ? 'application/x-www-form-urlencoded' : 'application/json'
    }
    try {
      const response = await this.fetcher(url, init)
      if (response.status === 401) this.expired()
      if (response.status === 429) throw new BiliError(this.name + ' 请求过于频繁，请稍后重试。', 429)
      if (!response.ok && !(options.exchange && [301, 302, 303, 307, 308].includes(response.status)))
        throw new BiliError(this.name + ' 暂时无法访问（' + response.status + '）。')
      if (options.cookies) this.account.cookie = mergeCookies(this.account.cookie || '', response.headers.getSetCookie())
      if (options.exchange) { await response.body?.cancel(); return }
      if (options.passport) this.serverTime = Date.parse(response.headers.get?.('date'))
      const data = await response.json()
      if (!data || typeof data !== 'object') throw new Error()
      return data
    } catch (error) {
      if (error instanceof BiliError) throw error
      throw new BiliError('无法读取' + this.name + '，请稍后重试。')
    }
  }

  async completeLogin() {
    this.confirmed = true
    return { status: 'success', user: await this.user() }
  }

  batch(items, previous) {
    const known = new Set(previous?.tracks.map(item => item.id))
    const tracks = unique(items).filter(item => !known.has(item.id))
    if (!tracks.length) throw new BiliError(this.name + ' 暂时没有新推荐，请稍后重试。')
    return { tracks }
  }

  expired() { throw new BiliError('请重新登录' + this.name + '。', 401) }
  incomplete() { throw new BiliError(this.name + ' 没有返回完整歌单，已保留原有内容。') }
}
