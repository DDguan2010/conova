import { Bilibili, BiliError } from './bilibili.js'
import { platforms, providerOf } from './platforms.js'
import { Qishui } from './providers/qishui.js'
import { Netease } from './providers/netease.js'
import { QQMusic } from './providers/qq.js'

const providers = { qishui: Qishui, netease: Netease, qq: QQMusic }
const changed = () => new BiliError('账号已切换，请重新操作。', 401)

function sourceFor(body, provider) {
  const { kind, remoteId, title, group, owner } = body || {}
  const bili = provider === 'bilibili'
  const valid = bili ? ['favorite', 'season'].includes(kind) && /^\d+$/.test(remoteId)
    : (['playlist', 'liked'].includes(kind) && /^\d{1,24}$/.test(remoteId)) ||
      (provider === 'qq' && kind === 'liked' && remoteId === 'favorites') ||
      (kind === 'radio' && remoteId === 'daily')
  if (!valid || typeof title !== 'string' || title.length > 300 || !['string', 'number'].includes(typeof remoteId))
    throw new BiliError('无效的专辑来源。', 400)
  const id = (bili ? '' : provider + ':') + kind + ':' + remoteId
  return { id, provider, kind, remoteId, title, group: group === 'owned' ? 'owned' : 'followed', owner: String(owner || '').slice(0, 100) }
}

// One instance per local session. Login attempts use separate, short-lived
// cookie jars, so a cancelled scan cannot replace an existing account.
export function createService({ session, save, fetcher, media, clearLogin, qrImage, openQishui, now = Date.now, publicBili = false }) {
  const pending = new Map(), versions = new Map(), qr = new Map()
  const user = id => id === 'bilibili' ? session.user : session.music?.[id]?.user
  const version = id => versions.get(id) || 0
  const check = (id, expected) => { if (version(id) !== expected) throw changed() }
  const authenticated = id => {
    if (!user(id)) throw new BiliError(id === 'bilibili' ? '请先连接 B 站。' : '请先登录' + platforms[id].name + '。', 401)
  }
  function client(id, { account = id === 'bilibili' ? session : session.music?.[id], signal, timeout } = {}) {
    if (id === 'bilibili') return new Bilibili(account, fetcher)
    if (!Object.hasOwn(providers, id)) throw new BiliError('无效的音乐平台。', 400)
    return new providers[id](id, account, fetcher, { signal, timeout })
  }
  function snapshot() {
    const accounts = {}
    for (const id of Object.keys(platforms)) if (user(id)) accounts[id] = user(id)
    return structuredClone({ user: session.user || null, ...(Object.keys(accounts).length && { accounts }), library: session.library })
  }
  async function connect(id, account, profile, attempt) {
    if (!profile) throw new BiliError('登录尚未完成。', 401)
    if (user(id) && String(user(id).mid) !== String(profile.mid)) {
      const epoch = version(id)
      await media.clear(id)
      check(id, epoch)
      if (attempt && qr.get(id) !== attempt) return { status: 'cancelled' }
      session.library = session.library.filter(row => providerOf(row) !== id)
    }
    versions.set(id, version(id) + 1)
    discardQr(id)
    if (id === 'bilibili') {
      session.user = profile
      session.biliCookie = account.biliCookie
    } else {
      session.music ||= {}
      session.music[id] = { user: profile, cookie: account.cookie, ...(account.euin && { euin: account.euin }) }
    }
    await save()
    return { status: 'success', user: profile }
  }

  async function accountLogin(id = 'bilibili', cookies) {
    if (!['bilibili', 'qq', 'netease'].includes(id) || typeof cookies !== 'string' || /[\r\n]/.test(cookies) || cookies.length > 16000)
      throw new BiliError('登录凭据无效。', 400)
    if (id === 'bilibili' && !/(?:^|;\s*)SESSDATA=/.test(cookies)) throw new BiliError('B 站登录尚未完成。', 401)
    const account = id === 'bilibili' ? { biliCookie: cookies } : { cookie: cookies }
    const epoch = version(id)
    const profile = await client(id, { account }).user()
    check(id, epoch)
    await connect(id, account, profile)
    return { ok: true, user: profile }
  }

  function discardQr(id, active = qr.get(id)) {
    if (!active || qr.get(id) !== active) return
    qr.delete(id)
    active.api.browser?.close()
  }

  async function generate(id) {
    if (id === 'qq') throw new BiliError('请在客户端使用 QQ 音乐登录。', 400)
    if (now() - qr.get(id)?.created < 3000) throw new BiliError('请稍等片刻再刷新二维码。', 429)
    discardQr(id)
    const account = {}, api = client(id, { account })
    const attempt = { api, account, created: now(), key: crypto.randomUUID(), delay: id === 'qishui' ? 3500 : 2500 }
    qr.set(id, attempt)
    try {
      if (id === 'qishui' && openQishui) {
        try { await api.openBrowser(openQishui) }
        catch { throw new BiliError('无法启动汽水音乐登录，请稍后重试。') }
        if (qr.get(id) !== attempt) { api.browser.close(); throw changed() }
      }
      const data = await api.qr()
      const image = data.image || await qrImage(data.url)
      if (qr.get(id) !== attempt) throw changed()
      attempt.expiresAt = now() + Math.max(data.expiresAt - Date.now(), 0)
      return { image, scanner: data.scanner, expiresAt: attempt.expiresAt, attempt: attempt.key, retryAfter: attempt.delay }
    } catch (error) {
      discardQr(id, attempt)
      throw error
    }
  }

  async function poll(id, key) {
    const active = qr.get(id)
    if (!active || (key && active.key !== key)) return { status: 'cancelled' }
    if (active.inFlight) return active.inFlight
    if (!active.expiresAt) return { status: 'waiting', retryAfter: active.delay }
    if (active.expiresAt <= now()) {
      discardQr(id, active)
      return { status: 'expired' }
    }
    if (active.nextPoll > now()) return { ...active.last, retryAfter: active.nextPoll - now() }
    active.inFlight = checkQr(id, active)
    try { return await active.inFlight } finally { active.inFlight = null }
  }

  async function checkQr(id, active) {
    let result
    try {
      result = await active.api.poll()
      active.failures = 0
    } catch (error) {
      if (qr.get(id) !== active) return { status: 'cancelled' }
      active.failures = (active.failures || 0) + 1
      const confirmed = active.api.confirmed
      const message = confirmed ? '正在重新验证账号' : error instanceof BiliError ? error.message : '暂时无法确认扫码状态。'
      if (active.failures >= 4 && error.status !== 429) {
        result = { status: 'failed', message: confirmed ? '账号验证失败，请重新登录。' : message }
      } else {
        result = { status: confirmed ? 'confirming' : active.last?.status || 'waiting',
          message, retryAfter: Math.min(30000, 3000 * 2 ** active.failures) }
      }
    }
    if (qr.get(id) !== active) return { status: 'cancelled' }
    if (result.status === 'success') return connect(id, active.account, result.user, active)
    if (['expired', 'cancelled', 'failed'].includes(result.status)) {
      discardQr(id, active)
      return result
    }
    if (result.status === 'waiting' && active.last?.status === 'scanned') result.status = 'scanned'
    if (['verify', 'confirming'].includes(result.status)) active.expiresAt = active.created + 600000
    result.retryAfter ||= active.delay
    active.last = result
    active.nextPoll = now() + result.retryAfter
    return result
  }

  async function sync(source, action = 'sync') {
    const id = providerOf(source), epoch = version(id)
    authenticated(id)
    const key = source.id + ':' + epoch
    if (pending.has(key)) return pending.get(key)
    const task = (async () => {
      const api = client(id, action === 'restart' ? { timeout: 3000 } : {})
      let info, tracks, feedExtra
      if (id === 'bilibili') ({ info, tracks } = await api.tracks(source.kind, source.remoteId))
      else if (source.kind === 'radio') {
        const append = action === 'append'
        const batch = await api.radio(append ? source : null)
        tracks = append ? [...source.tracks.slice(-100), ...batch.tracks] : batch.tracks
        feedExtra = batch.feedExtra
      } else tracks = await api.tracks(source)
      check(id, epoch)
      if (!tracks.length) throw new BiliError('这个专辑暂时没有可用歌曲。')
      const record = { ...source, title: info?.title || source.title, tracks, count: tracks.length, syncedAt: now(), ...(feedExtra && { feedExtra }) }
      if (source.kind === 'radio' && !feedExtra) delete record.feedExtra
      const index = session.library.findIndex(item => item.id === source.id)
      if (index >= 0) session.library[index] = record
      else session.library.push(record)
      await save()
      return record
    })()
    pending.set(key, task)
    try { return await task } finally { pending.delete(key) }
  }

  async function trackRequest(key, lyrics, signal) {
    const bili = !key.includes(':')
    const id = bili ? 'bilibili' : key.split(':')[0]
    if (!bili && !Object.hasOwn(providers, id)) throw new BiliError('无效的歌曲。', 400)
    if (!bili || !publicBili) authenticated(id)
    const epoch = version(id)
    let track
    for (const row of session.library) {
      if (providerOf(row) !== id) continue
      track = row.tracks.find(item => bili ? item.bvid === key : item.id === key)
      if (track) break
    }
    if (!bili && !track) throw new BiliError('歌曲已移出专辑。', 404)
    const api = client(id, { signal })
    if (lyrics) {
      if (bili) throw new BiliError('暂无歌词。', 404)
      const content = await api.lyrics(track.remoteId)
      check(id, epoch)
      return { content }
    }
    const result = await api.audio(bili ? key : track.remoteId, track?.duration)
    signal?.throwIfAborted()
    check(id, epoch)
    const { url } = await media.register({
      url: result.url, backups: result.backups, ...(!bili && { provider: id }),
      ...(result.encryption && { encryption: result.encryption })
    })
    signal?.throwIfAborted()
    check(id, epoch)
    const duration = result.duration || (result.preview ? 0 : track?.duration) || 0
    await media.update?.({ title: track?.title || result.title || 'Conova', artist: track?.artist || '', duration, position: 0, playing: false })
    return { url, duration, preview: !!result.preview, offset: result.offset || 0 }
  }

  async function request(path, { method = 'GET', body, signal } = {}) {
    signal?.throwIfAborted()
    const { pathname, searchParams } = new URL(path, 'https://conova.local')
    const id = searchParams.get('provider') || body?.provider || 'bilibili'
    if (typeof id !== 'string' || !Object.hasOwn(platforms, id)) throw new BiliError('无效的音乐平台。', 400)
    if (pathname === '/session' && method === 'GET') return snapshot()
    if (pathname === '/auth/qr' && method === 'POST') return generate(id)
    if (pathname === '/auth/qr/status' && method === 'GET') return poll(id, searchParams.get('attempt'))
    if (pathname === '/auth/qr' && method === 'DELETE') {
      const key = searchParams.get('attempt')
      if (!key || qr.get(id)?.key === key) discardQr(id)
      return { ok: true }
    }
    if (pathname === '/auth/logout' && method === 'POST') {
      versions.set(id, version(id) + 1)
      discardQr(id)
      if (id === 'bilibili') { delete session.user; delete session.biliCookie; delete session.qrKey }
      else if (session.music) delete session.music[id]
      session.library = session.library.filter(item => providerOf(item) !== id)
      await save()
      await media.clear(id)
      await clearLogin?.(id)
      return { ok: true }
    }
    if (pathname === '/account/status' && method === 'GET') {
      authenticated(id)
      const epoch = version(id)
      const api = client(id, { signal })
      const profile = await api.user()
      if (id === 'qishui' && profile) {
        profile.membership = await api.membership().catch(error => {
          if (error.status === 401) throw error
          return ''
        })
      }
      check(id, epoch)
      if (!profile || String(profile.mid) !== String(user(id).mid)) throw changed()
      return { user: profile }
    }
    if (pathname === '/sources' && method === 'GET') {
      authenticated(id)
      const epoch = version(id)
      // Bilibili.sources refreshes profile information. Isolate it from a parallel logout.
      const api = id === 'bilibili' ? client(id, { account: { biliCookie: session.biliCookie } }) : client(id)
      const result = await api.sources()
      check(id, epoch)
      if (id === 'bilibili') session.user = api.session.user
      await save()
      return result
    }
    if (pathname === '/library' && method === 'POST') {
      authenticated(id)
      const source = sourceFor(body, id)
      if (session.library.length >= 100 && !session.library.some(item => item.id === source.id)) throw new BiliError('最多可添加 100 个来源。', 400)
      return sync(source)
    }
    if ((pathname === '/library/radio/refresh' || pathname === '/library/more') && method === 'POST') {
      const source = session.library.find(item => item.id === body?.id && item.kind === 'radio')
      if (!source) throw new BiliError('推荐已移出专辑。', 404)
      if (pathname === '/library/radio/refresh') return sync(source, 'restart')
      if (body.tail && source.tracks.at(-1)?.id !== body.tail) return source
      return sync(source, 'append')
    }
    if (pathname === '/library/sync' && method === 'POST') {
      if (!Object.keys(platforms).some(user)) throw new BiliError('请先登录。', 401)
      const results = []
      for (const source of [...session.library]) {
        if (!session.library.includes(source) || source.kind === 'radio') continue
        try { await sync(source); results.push({ id: source.id, ok: true }) }
        catch (error) { results.push({ id: source.id, ok: false, error: error.message }) }
      }
      return { results, library: snapshot().library }
    }
    if (pathname.startsWith('/library/') && method === 'DELETE') {
      const key = decodeURIComponent(pathname.slice('/library/'.length))
      const row = session.library.find(item => item.id === key)
      if (row) await pending.get(key + ':' + version(providerOf(row)))?.catch(() => {})
      session.library = session.library.filter(item => item.id !== key)
      await save()
      return { ok: true }
    }
    const match = /^\/(track|lyrics)\/([^/]+)$/.exec(pathname)
    if (method === 'GET' && match) return trackRequest(decodeURIComponent(match[2]), match[1] === 'lyrics', signal)
    throw new BiliError('接口不存在。', 404)
  }
  return { request, accountLogin }
}
