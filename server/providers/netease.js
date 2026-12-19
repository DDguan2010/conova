import { MusicProvider, playlist, song, stream, unique } from './common.js'
import { BiliError } from '../bilibili.js'

function trackFrom(t) {
  return song('netease', t.id, t.name, t.ar || t.artists, t.al?.picUrl || t.album?.picUrl, (t.dt || t.duration) / 1000)
}

export class Netease extends MusicProvider {
  async api(path, params, options) {
    const data = await this.request('https://music.163.com/api/' + path, params, options)
    if (Number(data.code) === 301) this.expired()
    if (Number(data.code) === -460) throw new BiliError('网易云音乐暂时限制了访问，请稍后重试。', 429)
    if (Number(data.code) !== 200) throw new BiliError('网易云音乐请求失败（' + data.code + '）。')
    return data
  }

  async qr() {
    const { unikey } = await this.api('login/qrcode/unikey', { type: 1 }, { cookies: true })
    if (!unikey) throw new BiliError('网易云音乐二维码暂不可用。')
    this.token = unikey
    return { url: 'https://music.163.com/login?codekey=' + encodeURIComponent(unikey), expiresAt: Date.now() + 180000, scanner: '网易云音乐' }
  }

  async poll() {
    if (this.confirmed) return this.completeLogin()
    const data = await this.request('https://music.163.com/api/login/qrcode/client/login', { type: 1, key: this.token }, { cookies: true })
    const code = Number(data.code)
    if (code === 800) return { status: 'expired' }
    if (code === 801) return { status: 'waiting' }
    if (code === 802) return { status: 'scanned' }
    if (code === 803) {
      if (!/(?:^|;\s*)MUSIC_U=[^;]+/.test(this.account.cookie)) return { status: 'failed', message: '网易云音乐未返回登录凭据，请重新扫码。' }
      return this.completeLogin()
    }
    if (code === -460 || code === 429) throw new BiliError('网易云音乐暂时限制了访问，正在重试。', 429)
    throw new BiliError('网易云音乐扫码未完成' + (Number.isInteger(code) ? '（' + code + '）' : '') + '。')
  }

  async user() {
    const { profile } = await this.api('nuser/account/get')
    if (!profile?.userId) this.expired()
    return { mid: String(profile.userId), name: profile.nickname || '网易云音乐' }
  }

  async sources() {
    const owned = [], followed = []
    const uid = this.account.user.mid
    for (let offset = 0; offset < 10000; offset += 100) {
      const data = await this.api('user/playlist', { uid, limit: 100, offset, includeVideo: true })
      if (!Array.isArray(data.playlist)) this.incomplete()
      for (const item of data.playlist) {
        const saved = item.subscribed === true || (item.userId && String(item.userId) !== String(uid))
        const liked = !saved && item.specialType === 5
        const entry = playlist(this.id, item.id, liked ? '我喜欢的音乐' : item.name, saved ? 'followed' : 'owned', liked ? 'liked' : 'playlist')
        if (entry) (saved ? followed : owned).push(entry)
      }
      if (!data.more) {
        owned.splice(owned.findIndex(item => item.kind === 'liked') + 1, 0, playlist(this.id, 'daily', '私人 FM', 'owned', 'radio'))
        return { owned: unique(owned), followed: unique(followed) }
      }
    }
    this.incomplete()
  }

  async tracks(source) {
    const detail = (await this.api('v6/playlist/detail', { id: source.remoteId, n: 200, s: 0 })).playlist
    if (!detail || !Array.isArray(detail.tracks)) this.incomplete()
    const tracks = new Map(detail.tracks.map(item => [String(item.id), trackFrom(item)]))
    const ids = detail.trackIds?.map(item => String(item.id)) || [...tracks.keys()]
    if (detail.trackCount > ids.length) this.incomplete()
    const missing = ids.filter(id => !tracks.get(id))
    for (let i = 0; i < missing.length; i += 100) {
      const data = await this.api('song/detail', { ids: JSON.stringify(missing.slice(i, i + 100).map(Number)) })
      if (!Array.isArray(data.songs)) this.incomplete()
      for (const item of data.songs) tracks.set(String(item.id), trackFrom(item))
    }
    if (ids.some(id => !tracks.get(id))) this.incomplete()
    return unique(ids.map(id => tracks.get(id)))
  }

  async radio(previous) {
    const { data } = await this.api('v1/radio/get')
    return this.batch((data || []).map(trackFrom), previous)
  }

  async audio(id) {
    const { data } = await this.api('song/enhance/player/url', { ids: JSON.stringify([Number(id)]), br: 320000 })
    const item = data?.[0]
    return stream([item?.url], 0, { preview: Boolean(item?.freeTrialInfo), offset: Number(item?.freeTrialInfo?.start || 0) })
  }

  async lyrics(id) {
    const data = await this.api('song/lyric', { id, lv: -1, kv: -1, tv: -1 })
    return data.lrc?.lyric || ''
  }
}
