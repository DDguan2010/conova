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
  constructor(provider, account, fetcher, { signal, timeout = 18000 } = {}) {
    this.id = provider
    this.name = platforms[provider].name
    this.account = account
    this.fetcher = fetcher
    this.signal = signal
    this.timeout = timeout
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
    if (options.headers) for (const [name, value] of Object.entries(options.headers)) {
      if (typeof value === 'string' && !/[\r\n]/.test(value)) headers[name] = value
    }
    if (options.passport) Object.assign(headers, options.passport)
    const cookie = options.anonymous ? '' : this.account.cookie
    if (cookie) headers.Cookie = cookie
    this.signal?.throwIfAborted()
    const deadline = AbortSignal.timeout(options.timeout ?? this.timeout)
    const signal = this.signal && AbortSignal.any ? AbortSignal.any([this.signal, deadline]) : deadline
    const init = { headers, redirect: options.exchange ? 'manual' : 'error', signal }
    if (options.form || options.json) {
      init.method = 'POST'
      init.body = options.form ? new URLSearchParams(options.form).toString() : JSON.stringify(options.json)
      headers['Content-Type'] = options.form ? 'application/x-www-form-urlencoded' : 'application/json'
    }
    // The Android bridge can finish a native request after the JS deadline.
    // Discard that response even when the transport cannot be interrupted.
    let onAbort
    try {
      const abort = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      const response = await Promise.race([this.fetcher(url, init), abort])
      if (response.status === 401) this.expired()
      if (response.status === 429) throw new BiliError(this.name + ' 请求过于频繁，请稍后重试。', 429)
      if (!response.ok && !(options.exchange && [301, 302, 303, 307, 308].includes(response.status)))
        throw new BiliError(this.name + ' 暂时无法访问（' + response.status + '）。')
      if (options.cookies) this.account.cookie = mergeCookies(this.account.cookie || '', response.headers.getSetCookie())
      if (options.exchange) { await response.body?.cancel(); return }
      if (options.passport) this.serverTime = Date.parse(response.headers.get?.('date'))
      const data = await Promise.race([response.json(), abort])
      this.signal?.throwIfAborted()
      if (!data || typeof data !== 'object') throw new Error()
      return data
    } catch (error) {
      this.signal?.throwIfAborted()
      if (error instanceof BiliError) throw error
      throw new BiliError('无法读取' + this.name + '，请稍后重试。')
    } finally {
      signal.removeEventListener('abort', onAbort)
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
