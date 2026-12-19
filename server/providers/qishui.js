import { MusicProvider, playlist, song, stream, unique } from './common.js'
import { BiliError } from '../bilibili.js'

const origin = 'https://api.qishui.com'
const passport = { aid: '386088', passport_jssdk_version: '2.4.13', passport_jssdk_type: 'normal', is_from_ttaccountsdk: '1' }
const qrOptions = { next: origin, need_logo: 'false', need_short_url: 'false', is_new_login: '1' }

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
  async qr() {
    const { data } = await this.request(origin + '/passport/web/get_qrcode/', { ...passport, ...qrOptions }, { cookies: true })
    if (!data?.token || !/^data:image\/png;base64,/.test(data.qrcode)) throw new BiliError('汽水音乐二维码暂不可用。')
    this.token = data.token
    return { image: data.qrcode, expiresAt: Number(data.expire_time) * 1000 || Date.now() + 180000, scanner: /抖音/.test(data.copywriting) ? '抖音' : '汽水音乐' }
  }

  async poll() {
    const { data } = await this.request(origin + '/passport/web/check_qrconnect/', passport, {
      form: { ...qrOptions, token: this.token, is_frontier: 'true' }, cookies: true
    })
    if (/^(expired|cancelled|cancel|error)$/.test(data?.status) || data?.error_code) return { status: 'expired' }
    if (/(?:^|;\s*)sessionid(?:_ss)?=[^;]+/.test(this.account.cookie)) return { status: 'success', user: await this.user() }
    if (data?.status === 'confirmed') throw new BiliError('汽水音乐还需要验证，请在手机上完成后重新扫码。')
    return { status: ['scanned', 'scan', 'scanned_wait_confirm'].includes(data?.status) ? 'scanned' : 'waiting' }
  }

  async pc(path, query, json) {
    const data = await this.request(origin + '/luna/pc/' + path, { aid: passport.aid, ...query }, { json })
    if (data.status_code) {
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
