import { MusicProvider, playlist, song, stream, unique } from './common.js'
import { BiliError } from '../bilibili.js'

const qqUrl = 'https://c.y.qq.com/'
function trackFrom(value) {
  const t = value.data || value
  const album = t.albummid || t.album?.mid
  return song('qq', t.songmid || t.mid, t.songname || t.name, t.singer,
    album ? 'https://y.gtimg.cn/music/photo_new/T002R500x500M000' + album + '.jpg' : '', t.interval)
}

export class QQMusic extends MusicProvider {
  async cgi(path, params) {
    const data = await this.request(qqUrl + path, { format: 'json', inCharset: 'utf8', outCharset: 'utf-8', platform: 'yqq.json', ...params })
    if (data.code === 1101 || data.code === 1000) this.expired()
    if (data.code !== 0) throw new BiliError('QQ 音乐请求失败（' + data.code + '）。')
    return data
  }

  async rpc(module, method, param) {
    const uin = this.account.user?.mid || '0'
    const data = await this.request('https://u.y.qq.com/cgi-bin/musicu.fcg', {}, {
      json: { comm: { ct: 24, cv: 0, format: 'json', uin }, req: { module, method, param } }
    })
    if (data.req?.code === 1000) this.expired()
    if (data.req?.code !== 0 || !data.req.data) throw new BiliError('QQ 音乐暂未返回数据。')
    return data.req.data
  }

  async user() {
    const cookie = this.account.cookie
    const mid = cookie.match(/(?:^|;\s*)(?:wxuin|uin|qqmusic_uin)=o?0*(\d+)/)?.[1]
    if (!mid || !/(?:^|;\s*)(?:qqmusic_key|qm_keyst)=[^;]+/.test(cookie)) this.expired()
    const { data } = await this.cgi('rsc/fcgi-bin/fcg_get_profile_homepage.fcg', { cid: 205360838, userid: mid, loginUin: mid, reqfrom: 1 })
    if (!data?.creator) this.expired()
    this.account.euin = data.creator.encrypt_uin || data.creator.encryptUin
    return { mid, name: data.creator.nick || data.creator.nickname || 'QQ 音乐' }
  }

  async favorites(type, offset, limit) {
    const uid = this.account.user.mid
    const { data } = await this.cgi('fav/fcgi-bin/fcg_get_profile_order_asset.fcg', {
      cid: 205360956, userid: uid, loginUin: uid, reqtype: type, sin: offset, ein: offset + limit - 1, ct: 20
    })
    if (!data) this.incomplete()
    return data
  }

  async sources() {
    const uid = this.account.user.mid
    const owned = [playlist(this.id, 'favorites', '我喜欢的音乐', 'owned', 'liked'), playlist(this.id, 'daily', '猜你喜欢', 'owned', 'radio')]
    const followed = []
    let warning
    try {
      const data = await this.rpc('music.musicasset.PlaylistBaseRead', 'GetPlaylistByUin', { uin: uid })
      for (const p of data.v_playlist || []) {
        if (p.invalid || Number(p.dirId ?? p.dirid) === 201) continue
        owned.push(playlist(this.id, p.tid || p.dissid || p.id, p.dirName || p.title || p.name))
      }
    } catch (error) { warning = error.message }
    try {
      for (let start = 0; start < 10000;) {
        const euin = this.account.euin
        const data = euin ? await this.rpc('music.musicasset.PlaylistFavRead', 'CgiGetPlaylistFavInfo', { uin: euin, offset: start, size: 100 })
          : await this.favorites(3, start, 100)
        const items = data.v_list || data.cdlist || []
        for (const p of items) followed.push(playlist(this.id, p.tid || p.dissid || p.id, p.dirName || p.title || p.dissname, 'followed'))
        start += items.length
        if (!items.length || (euin ? !data.hasmore : items.length < 100 || start >= data.totaldiss)) break
      }
    } catch (error) { warning = error.message }
    return { owned: unique(owned), followed: unique(followed), warning }
  }

  async radio(previous) {
    const result = await this.rpc('music.radioProxy.MbTrackRadioSvr', 'get_radio_track', { id: 99, num: 10, from: 0, scene: 0, song_ids: [] })
    return this.batch((result.tracks || []).map(trackFrom), previous)
  }

  async tracks(source) {
    const all = [], seen = new Set()
    for (let start = 0; start < 50000;) {
      const liked = source.kind === 'liked'
      const list = liked && !this.account.euin ? await this.favorites(1, start, 100)
        : await this.rpc('music.srfDissInfo.DissInfo', 'CgiGetDiss', {
          disstid: liked ? 0 : Number(source.remoteId), dirid: liked ? 201 : 0, song_begin: start, song_num: 100,
          tag: true, userinfo: true, orderlist: true, onlysonglist: false,
          ...(liked && { enc_host_uin: this.account.euin })
        })
      if (!Array.isArray(list?.songlist)) this.incomplete()
      const items = list.songlist.map(trackFrom).filter(Boolean)
      const key = items.map(t => t.id).join(',')
      if (seen.has(key)) this.incomplete()
      seen.add(key)
      all.push(...items)
      start += list.songlist.length
      const total = Number(list.totalsong ?? list.total_song_num ?? list.songnum)
      if (total ? start >= total : list.songlist.length < 100) return unique(all)
      if (!list.songlist.length) this.incomplete()
    }
    this.incomplete()
  }

  async lyrics(id) {
    const data = await this.cgi('lyric/fcgi-bin/fcg_query_lyric_new.fcg', { songmid: id, nobase64: 1 })
    return data.lyric || ''
  }

  async audio(id) {
    const uin = this.account.user.mid
    const result = await this.rpc('vkey.GetVkeyServer', 'CgiGetVkey', {
      guid: String(Math.floor(1e9 + Math.random() * 9e9)), songmid: [id], songtype: [0], uin, loginflag: 1, platform: '20'
    })
    const path = result.midurlinfo?.[0]?.purl
    if (!path) throw new BiliError('QQ 音乐未提供当前账号可播放的音源。', 403)
    return stream((result.sip || []).map(host => new URL(path, host.replace(/^http:/, 'https:')).href), 0)
  }
}
