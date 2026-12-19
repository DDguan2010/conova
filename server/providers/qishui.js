import { MusicProvider, mergeCookies, playlist, song, stream, unique } from './common.js'
import { BiliError } from '../bilibili.js'

const origin = 'https://api.qishui.com'
const passport = {
  aid: '386088', passport_jssdk_version: '2.4.13', passport_jssdk_type: 'normal', is_from_ttaccountsdk: '1',
  language: 'zh', account_sdk_source: 'web', is_new_login: '1', p_js_v: '2.4.13', p_js_t: 'pro',
  p_ver: '1.0.29', device_platform: 'PC', version_code: '3.5.2'
}
const qrOptions = { next: origin, need_logo: 'false', need_short_url: 'false', is_new_login: '1' }
const sessionPattern = /(?:^|;\s*)(sessionid|sessionid_ss|sid_tt|sid_guard)=[^;\s]+/
const enabled = value => value === true || value === 'true' || value === 1 || value === '1'

function qrExpiry(value, serverTime) {
  const t = Number(value), now = Date.now()
  const ms = t < 1e11 ? t * 1000 : t
  const ttl = t <= 3600 ? ms : ms - (serverTime || now)
  return now + (ttl > 0 && ttl <= 600000 ? ttl : 180000)
}

function qrError(payload) {
  const code = [payload.data?.error_code, payload.error_code, payload.status_code].find(c => c != null && Number(c) !== 0)
  return code == null ? 0 : /^-?\d{1,9}$/.test(String(code)) ? Number(code) : -1
}

function qrAddress(url, token) {
  try {
    const qr = new URL(url)
    if (qr.origin === 'https://bff-pc.qishui.com' && !qr.username && !qr.password &&
        qr.searchParams.getAll('token').length === 1 && qr.searchParams.get('token') === token) return url
  } catch {}
  throw new BiliError('汽水音乐二维码与当前登录请求不匹配。')
}

function sessionCookies(data, payload) {
  const pairs = []
  for (const raw of [data.session_cookie, data.cookie, payload.session_cookie, payload.cookie]) {
    if (typeof raw === 'string') pairs.push(...raw.split(/;\s*/))
  }
  for (const item of [data, data.auth, payload]) {
    const id = item?.sessionid || item?.session_id
    if (typeof id === 'string') pairs.push('sessionid=' + id)
  }
  return pairs.filter(pair => /^(sessionid|sessionid_ss|sid_tt|sid_guard|uid_tt|uid_tt_ss)=[^\s;,\x00-\x1f\x7f]{1,4096}$/.test(pair))
}

function coverUrl(cover) {
  const base = cover?.urls?.[0] || cover?.url || ''
  if (!base.endsWith('/') || !cover.uri) return base
  return base + cover.uri + '~' + (cover.template_prefix || 'tplv-b829550vbb') + '-resize:600:600.jpeg'
}

function trackFrom(item) {
  const entity = item.entity || item
  const track = entity.track_wrapper?.track || entity.track || entity.media?.track || entity
  const cover = track.album?.url_cover || track.cover_url || track.url_cover
  return song('qishui', track.id, track.name, track.artists, coverUrl(cover), track.duration / 1000)
}

function fromPlaylist(p, group) {
  if (!p) return null
  const liked = Number(p.type ?? p.playlist_type) === 1 || /^我喜欢的音乐$/.test(p.title || p.name)
  return playlist('qishui', p.id, liked ? '我喜欢的音乐' : p.title || p.name, group, liked ? 'liked' : 'playlist')
}

export class Qishui extends MusicProvider {
  async openBrowser(open) {
    this.browser = await open()
    const direct = this.fetcher
    this.fetcher = async (url, init) => {
      const exchange = init.redirect === 'manual'
      if (!exchange && !url.pathname.startsWith('/passport/')) return direct(url, init)
      const headers = { Accept: 'application/json, text/javascript' }
      for (const [name, value] of Object.entries(init.headers)) {
        if (name.startsWith('x-tt-passport-') || name === 'Content-Type') headers[name] = value
      }
      const reply = await this.browser.request({ address: url.href, headers, body: init.body, exchange })
      if (reply.cancelled) return new Response(JSON.stringify({ data: { status: 'cancelled' } }))
      const { status, date, cookies, data } = reply
      return { status, ok: status >= 200 && status < 300, json: async () => data, headers: { get: () => date, getSetCookie: () => cookies || [] } }
    }
  }

  async passport(path, form) {
    const trace = crypto.randomUUID().slice(0, 8)
    const headers = { 'x-tt-passport-verify-portrait': this.portrait, 'x-tt-passport-trace-id': trace }
    const csrf = this.account.cookie?.match(/(?:^|;\s*)passport_csrf_token(?:_default)?=([^;]+)/)?.[1]
    if (csrf) headers['x-tt-passport-csrf-token'] = csrf
    return this.request(origin + '/passport/web/' + path + '/', {
      ...passport, ...this.device, biz_trace_id: trace, ...(!form && qrOptions)
    }, { passport: headers, cookies: true, form })
  }

  async qr() {
    this.portrait = crypto.randomUUID() + '.login'
    const digits = count => Array.from(crypto.getRandomValues(new Uint8Array(count)), b => b % 10).join('')
    const did = '7' + digits(15), iid = '1' + digits(14)
    this.device = { device_id: did, did, install_id: iid, iid }
    const payload = await this.passport('get_qrcode')
    const { data } = payload
    const code = qrError(payload)
    if (code === 7) throw new BiliError('请求过于频繁，请稍后再获取二维码。', 429)
    if (code || typeof data?.token !== 'string' || !data.token || data.token.length > 8192)
      throw new BiliError('汽水音乐二维码暂不可用' + (code ? '（' + code + '）' : '') + '。')
    this.token = data.token
    this.frontier = String(enabled(data.is_frontier))
    const expiresAt = qrExpiry(data.expire_time, this.serverTime)
    if (data.qrcode_index_url) return { url: qrAddress(data.qrcode_index_url, this.token), expiresAt, scanner: '汽水音乐' }
    if (!/^data:image\/png;base64,/.test(data.qrcode)) throw new BiliError('汽水音乐二维码暂不可用。')
    return { image: data.qrcode, expiresAt, scanner: /抖音/.test(data.copywriting) ? '抖音' : '汽水音乐' }
  }

  async poll() {
    if (this.confirmed) return this.finishQr()
    const payload = await this.passport('check_qrconnect', { ...qrOptions, token: this.token, is_frontier: this.frontier })
    const data = payload.data || {}
    const status = String(data.status ?? payload.status ?? '').trim().toLowerCase()
    const code = qrError(payload)
    if (status === 'verify_failed') {
      const reason = { source: '入口不可用', download: '加载失败', component: '启动失败', resume: '未能提交', repeat: '未通过' }[data.reason]
      return { status: 'failed', message: '汽水音乐安全验证' + (reason || '未完成') + '，请重新扫码。' }
    }
    if (code === 2046 || (data.account_flow ?? payload.account_flow) === 'verify') {
      this.scanned = true
      return { status: 'verify', retryAfter: this.browser ? 1500 : 6000 }
    }
    if (code === 7) {
      this.backoff = Math.min((this.backoff || 3000) * 2, 30000)
      return { status: this.scanned ? 'scanned' : 'waiting', retryAfter: this.backoff, message: '汽水音乐暂时限流，正在重试' }
    }
    this.backoff = 0
    if (['cancelled', 'canceled', 'cancel', 'rejected', 'denied'].includes(status)) return { status: 'cancelled' }
    if (code === 2 || ['expired', 'expire', 'timeout', '4'].includes(status)) return { status: 'expired' }
    if (code) throw new BiliError('汽水音乐登录未完成（' + code + '）。')
    if (['scanned', 'scan', 'scanned_wait_confirm', '2'].includes(status)) this.scanned = true
    if (['confirmed', 'success', '3'].includes(status) || enabled(data.logged_in) ||
        (!status && (data.session_cookie || data.sessionid || data.auth?.sessionid))) {
      this.account.cookie = mergeCookies(this.account.cookie || '', sessionCookies(data, payload))
      this.confirmed = true
      this.redirect = data.redirect_url || payload.redirect_url
      return this.finishQr()
    }
    if (!['new', 'waiting', '1', 'scanned', 'scan', 'scanned_wait_confirm', '2'].includes(status))
      throw new BiliError('汽水音乐未返回有效的扫码状态。')
    return { status: this.scanned ? 'scanned' : 'waiting' }
  }

  async finishQr() {
    if (!sessionPattern.test(this.account.cookie) && this.redirect) {
      let url
      try { url = new URL(this.redirect, origin) } catch { throw new BiliError('汽水音乐登录回调地址无效。') }
      await this.request(url, {}, { cookies: true, exchange: true })
      this.redirect = null
    }
    if (!sessionPattern.test(this.account.cookie)) return { status: 'failed', message: '汽水音乐未返回登录凭据，请重新扫码。' }
    return this.completeLogin()
  }

  async pc(path, query, json) {
    const data = await this.request(origin + '/luna/pc/' + path, { aid: passport.aid, ...query }, { json })
    if (Number(data.status_code)) {
      if (/登录/.test(data.status_info?.status_msg || '')) this.expired()
      throw new BiliError('汽水音乐暂未允许此请求（' + data.status_code + '）。')
    }
    return data
  }

  async user() {
    const data = await this.pc('me')
    const user = data.my_info || data.user
    if (!user?.id) this.expired()
    return { mid: String(user.id), name: user.nickname || user.public_name || '汽水音乐' }
  }

  async pages(path, params, extract) {
    const items = [], seen = new Set()
    let cursor = '0', session_id = ''
    while (seen.size < 500) {
      if (seen.has(cursor)) this.incomplete()
      seen.add(cursor)
      const data = await this.pc(path, { ...params, cursor, count: 50, ...(session_id && { session_id }) })
      const entries = extract(data)
      if (!Array.isArray(entries)) {
        if (!data.has_more && data.status_info && !items.length) return []
        this.incomplete()
      }
      items.push(...entries)
      if (!data.has_more) return unique(items)
      if (!data.next_cursor) this.incomplete()
      cursor = String(data.next_cursor)
      session_id = data.session_id || session_id
    }
    this.incomplete()
  }

  async sources() {
    const [own, saved] = await Promise.allSettled([
      this.pages('me/playlist', {}, data => data.playlists?.map(p => fromPlaylist(p, 'owned'))),
      this.pages('me/collection/mixed', {}, data => data.mixed_collections?.map(item => fromPlaylist(item.playlist || item.entity?.playlist, 'followed')))
    ])
    const error = [own, saved].find(r => r.reason?.status === 401)?.reason
    if (error) throw error
    const owned = own.value || []
    const feed = playlist(this.id, 'daily', '无限推荐', 'owned', 'radio')
    owned.splice(owned.findIndex(item => item.kind === 'liked') + 1, 0, feed)
    return { owned, followed: saved.value || [], warning: own.reason?.message || saved.reason?.message }
  }

  async tracks(source) {
    return this.pages('playlist/detail', { playlist_id: source.remoteId, reverse: 'false' }, data => {
      const items = data.media_resources?.length ? data.media_resources : data.tracks || data.media_resources
      return items?.map(trackFrom)
    })
  }

  async radio(previous) {
    const songs = previous?.tracks || []
    const data = await this.pc('feed/song-tab', {}, {
      is_first_request: !songs.length, count: 20,
      played_media: songs.slice(-20).map(track => ({ media_id: track.remoteId, media_type: 'track' })),
      ...(previous?.feedExtra && { feed_extra: previous.feedExtra })
    })
    return { ...this.batch((data.items || []).map(trackFrom), previous), feedExtra: data.feed_extra }
  }

  async detail(id) {
    // Use the signed-in website's response. Never send a Qishui login to
    // the separate public share host or an audio CDN.
    const query = { track_id: id, device_platform: 'web' }
    let data
    try {
      data = await this.request(origin + '/luna/h5/seo_track', query)
    } catch (error) {
      if (error.status !== 502) throw error
      data = await this.request('https://beta-luna.douyin.com/luna/h5/seo_track', query, { anonymous: true })
    }
    if (data.status_code) throw new BiliError('汽水音乐暂未提供这首歌。')
    return data
  }

  async lyrics(id) {
    const data = await this.detail(id)
    return data.lyric?.content || ''
  }

  async audio(id) {
    const data = await this.detail(id)
    const track = data.seo_track?.track
    let model
    try { model = JSON.parse(data.track_player?.video_model || '{}') } catch { model = {} }
    const files = Object.values(model.video_list || {}).filter(file => !file.encrypt && !file.is_encrypted && !file.spade_a && !file.video_meta?.encrypt)
    const duration = Number(model.video_duration) || 0
    const preview = Boolean(duration && track?.duration && duration * 1000 < track.duration - 3000)
    const offset = preview ? Number(track.preview?.start ?? track.playable_range?.start ?? 0) / 1000 : 0
    return stream(files.flatMap(file => [file.main_url, file.backup_url]), duration, { preview, offset })
  }
}
