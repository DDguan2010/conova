import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLocalService } from '../src/local-service.js'
import { parseLyrics, lyricIndex } from '../src/lyrics.js'
import { isImageHost } from '../server/bilibili.js'

const response = (value, cookies) => new Response(JSON.stringify(value), cookies ? { headers: { 'set-cookie': cookies } } : {})
const post = body => ({ method: 'POST', body })
const account = { user: { mid: '1', name: 'test' }, cookie: 'sessionid=private' }
const radio = { provider: 'qishui', kind: 'radio', remoteId: 'daily', title: '无限推荐' }
function qiTrack(id) {
  return { entity: { track_wrapper: { track: {
    id: String(id), name: 'Song ' + id, duration: 205000, artists: [{ name: 'Artist' }],
    album: { url_cover: { urls: ['https://p3-luna.douyinpic.com/img/'], uri: 'example/album', template_prefix: 'tplv-example' } }
  } } } }
}
function service(saved, fetcher, login) {
  const cleared = [], registered = []
  const client = createLocalService({
    storage: { read: async () => structuredClone(saved), write: async value => { saved = JSON.parse(value) } },
    fetcher, login, clearLogin: async () => {}, qrImage: async () => 'image',
    media: { register: async options => { registered.push(options); return { url: 'local' } }, clear: async id => cleared.push(id) }
  })
  return { ...client, get saved() { return saved }, cleared, registered }
}

test('Qishui QR verifies the account without exposing tokens, preserving legacy Bilibili sessions', async () => {
  const legacy = { id: 'favorite:99', kind: 'favorite', tracks: [] }
  const ctx = service({ user: { mid: 17 }, biliCookie: 'SESSDATA=legacy', library: [legacy] }, async (url, options) => {
    assert.equal(url.hostname, 'api.qishui.com')
    assert.doesNotMatch(options.headers.Cookie || '', /legacy/)
    switch (url.pathname) {
      case '/passport/web/get_qrcode/':
        return response({ data: { qrcode: 'data:image/png;base64,AAAA', token: 'private', copywriting: '抖音 APP' } }, 'qr_state=opaque; Secure')
      case '/passport/web/check_qrconnect/':
        assert.equal(options.method, 'POST')
        assert.match(options.headers.Cookie, /qr_state=opaque/)
        assert.equal(new URLSearchParams(options.body).get('token'), 'private')
        return response({ data: { status: 'confirmed' } }, 'sessionid=secret; HttpOnly')
      case '/luna/pc/me':
        assert.match(options.headers.Cookie, /sessionid=secret/)
        return response({ my_info: { id: '8', nickname: '测试' } })
      case '/luna/pc/me/playlist':
        return response({ playlists: [{ type: 1, name: 'Favorite', id: '99' }, { name: '我的歌单', id: '100' }] })
      case '/luna/pc/me/collection/mixed':
        return response({ mixed_collections: [{ playlist: { id: '101', title: '收藏' } }, { album: {} }] })
      case '/luna/pc/playlist/detail':
        return url.searchParams.get('cursor') === '0'
          ? response({ media_resources: [qiTrack(1)], has_more: true, next_cursor: '2' })
          : response({ media_resources: [qiTrack(1), qiTrack(2)], has_more: false })
      default: throw new Error('Unexpected request')
    }
  })
  const qr = await ctx.request('/auth/qr?provider=qishui', post())
  assert.equal(qr.scanner, '抖音')
  assert.equal(qr.token, undefined)
  assert.equal((await ctx.request('/auth/qr/status?provider=qishui')).status, 'success')
  const src = await ctx.request('/sources?provider=qishui')
  assert.deepEqual(src.owned.map(a => a.title), ['我喜欢的音乐', '无限推荐', '我的歌单'])
  assert.equal(src.followed.length, 1)
  const added = await ctx.request('/library', post(src.owned[0]))
  assert.equal(added.id, 'qishui:liked:99')
  assert.equal(added.tracks.length, 2)
  assert.equal(added.tracks[0].cover, 'https://p3-luna.douyinpic.com/img/example/album~tplv-example-resize:600:600.jpeg')
  const state = await ctx.request('/session')
  assert.deepEqual(Object.keys(state.accounts), ['bilibili', 'qishui'])
  assert.doesNotMatch(JSON.stringify(state), /secret|SESSDATA|sessionid|opaque/)
  assert.deepEqual(state.library.map(item => item.id), ['favorite:99', 'qishui:liked:99'])
  const restarted = service(ctx.saved)
  await restarted.request('/auth/logout?provider=qishui', post())
  assert.deepEqual(restarted.saved.library, [legacy])
  assert.equal(restarted.saved.biliCookie, 'SESSDATA=legacy')
  assert.deepEqual(restarted.cleared, ['qishui'])
})

test('radio appends unique recommendations once, skips sync and retains the active tail within bounded storage', async () => {
  let calls = 0
  const ctx = service({ music: { qishui: account } }, async (url, options) => {
    assert.equal(url.pathname, '/luna/pc/feed/song-tab')
    assert.equal(options.headers.Cookie, account.cookie)
    const body = JSON.parse(options.body)
    assert.equal(body.is_first_request, !calls)
    const start = calls++ * 15
    return response({ items: Array.from({ length: 17 }, (_, i) => qiTrack(start + i + 1)) })
  })
  let row = await ctx.request('/library', post(radio))
  const next = () => ctx.request('/library/more', post({ id: row.id, tail: row.tracks.at(-1).id }))
  const [first, second] = await Promise.all([next(), next()])
  assert.deepEqual(first, second)
  assert.equal(first.tracks.length, 32)
  assert.equal(calls, 2)
  assert.deepEqual(await next(), first)
  await ctx.request('/library/sync', post())
  assert.equal(calls, 2)
  row = first
  for (let i = 0; i < 9; i++) {
    const tail = row.tracks.at(-1)
    row = await next()
    assert.ok(row.tracks.length <= 120)
    assert.ok(row.tracks.some(t => t.id === tail.id))
    assert.equal(new Set(row.tracks.map(t => t.id)).size, row.tracks.length)
  }
})

const dailyId = 'qishui:radio:daily'
const restartRadio = ctx => ctx.request('/library/radio/refresh', post({ id: dailyId }))

test('restarting a radio replaces its queue and resets the feed cursor before appending', async () => {
  const requests = []
  const ctx = service({ music: { qishui: account } }, async (url, options) => {
    requests.push(JSON.parse(options.body))
    if (requests.length === 1) return response({ items: [qiTrack(1)], feed_extra: 'old cursor' })
    if (requests.length === 2) return response({ items: [qiTrack(2), qiTrack(2)] })
    return response({ items: [qiTrack(3)], feed_extra: 'new cursor' })
  })
  await ctx.request('/library', post(radio))
  const [fresh, duplicate] = await Promise.all([restartRadio(ctx), restartRadio(ctx)])
  assert.deepEqual(duplicate, fresh)
  assert.deepEqual(fresh.tracks.map(item => item.remoteId), ['2'])
  assert.equal(fresh.count, 1)
  assert.equal(fresh.feedExtra, undefined)
  assert.deepEqual(ctx.saved.library, [fresh])
  assert.deepEqual(requests[1], { is_first_request: true, count: 20, played_media: [] })
  await ctx.request('/library/sync', post())
  await ctx.request('/session')
  assert.equal(requests.length, 2)
  const more = await ctx.request('/library/more', post({ id: dailyId, tail: 'qishui:2' }))
  assert.deepEqual(requests[2], { is_first_request: false, count: 20, played_media: [{ media_id: '2', media_type: 'track' }] })
  assert.deepEqual(more.tracks.map(item => item.remoteId), ['2', '3'])
  assert.equal(more.feedExtra, 'new cursor')
})

test('offline, empty and late startup responses leave the entire saved queue intact', async t => {
  let reply = () => response({ items: [qiTrack(42)], feed_extra: 'keep' })
  const ctx = service({ music: { qishui: account } }, async () => reply())
  const saved = await ctx.request('/library', post(radio))
  for (reply of [() => { throw new Error('offline') }, () => response({ items: [] })]) {
    await assert.rejects(restartRadio(ctx))
    assert.deepEqual(ctx.saved.library, [saved])
  }
  const timeout = new AbortController()
  const delayed = Promise.withResolvers()
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 3000)
    return timeout.signal
  })
  reply = () => { queueMicrotask(() => timeout.abort()); return delayed.promise }
  await assert.rejects(restartRadio(ctx))
  delayed.resolve(response({ items: [qiTrack(44)] }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual((await ctx.request('/session')).library, [saved])
  assert.deepEqual(ctx.saved.library, [saved])
})

test('a removed recommendation row cannot reappear after an in-flight refresh', async () => {
  const remote = Promise.withResolvers(), started = Promise.withResolvers()
  const ctx = service({ music: { qishui: account } }, async () => {
    if (!ctx.saved.library) return response({ items: [qiTrack(1)] })
    started.resolve()
    return remote.promise
  })
  await ctx.request('/library', post(radio))
  const pending = restartRadio(ctx)
  await started.promise
  const removed = ctx.request('/library/' + encodeURIComponent(dailyId), { method: 'DELETE' })
  remote.resolve(response({ items: [qiTrack(2)] }))
  await Promise.all([pending, removed])
  assert.deepEqual(ctx.saved.library, [])
  await assert.rejects(restartRadio(ctx), { status: 404 })
})

function qiSession(fetcher) {
  const tracks = [{ id: 'qishui:14', remoteId: '14', provider: 'qishui', duration: 202.136 }]
  const library = [{ ...radio, id: dailyId, tracks }]
  return service({ library, music: { qishui: account } }, fetcher)
}

function qiAudio(seconds, videoId = 'main') {
  return {
    track: { id: '14', duration: 202136, audition_info: { vid: 'clip', start_time_ms: 139200 } },
    track_player: { video_model: {
      video_id: videoId, video_duration: seconds,
      video_list: [{ main_url: 'https://audio.example/' + videoId, video_meta: { bitrate: 128000 } }]
    } }
  }
}

test('Qishui selects the signed-in full track and keeps preview metadata out of playback', async () => {
  const calls = []
  const ctx = qiSession(async (url, init) => {
    calls.push([url.pathname, init.headers.Cookie, JSON.parse(init.body).track_id])
    const data = qiAudio(202.136)
    data.track_player.video_model.video_list.push(
      { main_url: 'https://audio.example/protected', is_encrypted: true, video_meta: { bitrate: 999999 } },
      { main_url: 'https://audio.example/full', backup_url: 'https://audio.example/backup', video_meta: { bitrate: 320000 } }
    )
    data.track_player.video_model = JSON.stringify(data.track_player.video_model)
    return response(data)
  })
  const result = await ctx.request('/track/qishui%3A14')
  assert.deepEqual(result, { url: 'local', duration: 202.136, preview: false, offset: 0 })
  assert.deepEqual(calls, [['/luna/pc/track_v2', account.cookie, '14']])
  assert.deepEqual(ctx.registered[0], { provider: 'qishui', url: 'https://audio.example/full',
    backups: ['https://audio.example/backup', 'https://audio.example/main'] })
})

test('Qishui falls back from an empty desktop response to the same full track on the website', async () => {
  const paths = []
  const ctx = qiSession(async (url, init) => {
    paths.push(url.pathname)
    assert.equal(init.headers.Cookie, account.cookie)
    if (url.pathname.startsWith('/luna/pc/')) return new Response('')
    return response(qiAudio(202.1))
  })
  assert.deepEqual(await ctx.request('/track/qishui%3A14'), { url: 'local', duration: 202.1, preview: false, offset: 0 })
  assert.deepEqual(paths, ['/luna/pc/track_v2', '/luna/h5/track_v2'])
})

test('verified VIP does not turn a 60 second audition into a full track, even with incomplete metadata', async () => {
  const ctx = qiSession(async url => {
    if (url.pathname.endsWith('/me')) return response({ my_info: { id: '1', nickname: 'test' } })
    if (url.pathname.endsWith('/commerce_info')) return response({ membership: { is_membership: true, membership_type: 'vip' } })
    const data = qiAudio(url.pathname.includes('/pc/') ? 30 : 60.001, 'clip')
    delete data.track.duration
    return response(data)
  })
  assert.equal((await ctx.request('/account/status?provider=qishui')).user.membership, 'VIP')
  assert.deepEqual(await ctx.request('/track/qishui%3A14'), { url: 'local', duration: 60.001, preview: true, offset: 139.2 })
  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].url, 'https://audio.example/clip')
})

test('Qishui replaces a short clip with a matching complete result and rejects unrelated tracks', async () => {
  const ctx = qiSession(async url => {
    if (url.pathname.includes('/pc/')) return response(qiAudio(30, 'clip'))
    if (url.pathname.endsWith('/seo_track')) return response(qiAudio(202.136))
    return response({ ...qiAudio(206, 'other'), track: { id: '15', duration: 206000 } })
  })
  const result = await ctx.request('/track/qishui%3A14')
  assert.equal(result.preview, false)
  assert.equal(result.offset, 0)
  assert.equal(ctx.registered[0].url, 'https://audio.example/main')
})

test('Qishui stops after logout, throttling, cancellation or no usable media', async () => {
  for (const status of [401, 429]) {
    let calls = 0
    const ctx = qiSession(async () => { calls++; return new Response('', { status }) })
    await assert.rejects(ctx.request('/track/qishui%3A14'), { status })
    assert.equal(calls, 1)
    assert.equal(ctx.registered.length, 0)
  }
  const controller = new AbortController()
  const cancelled = qiSession(async () => { controller.abort(); return response(qiAudio(200)) })
  await assert.rejects(cancelled.request('/track/qishui%3A14', { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(cancelled.registered.length, 0)
  const unavailable = qiSession(async url => {
    if (url.pathname.startsWith('/luna/pc/')) return new Response('')
    const data = qiAudio(202.136)
    data.track_player.video_model.video_list[0].encrypt = 1
    return response(data)
  })
  await assert.rejects(unavailable.request('/track/qishui%3A14'), { status: 403 })
  assert.equal(unavailable.registered.length, 0)
  const offline = qiSession(async () => { throw new Error('offline') })
  await assert.rejects(offline.request('/track/qishui%3A14'), { status: 502 })
})

test('share audio and lyrics receive no cookies, previews keep the lyric offset and media tickets are scoped', async () => {
  const ctx = service({ music: { qishui: account } }, async (url, options) => {
    if (url.pathname.endsWith('song-tab')) return response({ items: [qiTrack(14)] })
    if (url.hostname === 'api.qishui.com') {
      assert.equal(options.headers.Cookie, account.cookie)
      return new Response('', { status: 503 })
    }
    assert.equal(url.hostname, 'beta-luna.douyin.com')
    assert.equal(options.headers.Cookie, undefined)
    return response({
      lyric: { content: '[40000,2000]<0,500,0>风' },
      seo_track: { track: { duration: 205000, preview: { start: 40000 } } },
      track_player: { video_model: JSON.stringify({ video_duration: 30, video_list: [{ main_url: 'https://audio.example/song' }] }) }
    })
  })
  await ctx.request('/library', post(radio))
  const audio = await ctx.request('/track/qishui%3A14')
  assert.deepEqual(audio, { url: 'local', duration: 30, preview: true, offset: 40 })
  assert.equal(ctx.registered[0].provider, 'qishui')
  assert.equal(parseLyrics((await ctx.request('/lyrics/qishui%3A14')).content)[0].time, 40000)
  await assert.rejects(ctx.request('/track/qishui%3A15'), /移出/)
  await assert.rejects(ctx.request('/sources?provider=constructor'), /无效/)
  await assert.rejects(ctx.request('/track/qq%3A14'), /先登录/)
})

test('logout while a playlist is loading cannot bring back the account or the playlist', async () => {
  let resolve, start
  const gate = new Promise(r => { resolve = r })
  const started = new Promise(r => { start = r })
  const ctx = service({ music: { qishui: account } }, async () => { start(); await gate; return response({ items: [qiTrack(1)] }) })
  const pending = ctx.request('/library', post(radio))
  await started
  await ctx.request('/auth/logout?provider=qishui', post())
  resolve()
  await assert.rejects(pending, /账号已切换/)
  assert.deepEqual(ctx.saved.library, [])
  assert.deepEqual(ctx.saved.music, {})
})

test('NetEase QR sign-in, liked songs, follow list and missing track details keep playlist order', async () => {
  const song = id => ({ id, name: 'Song ' + id, ar: [{ name: 'Cloud' }], dt: 123400, al: { picUrl: 'https://p2.music.126.net/a.jpg' } })
  const ctx = service(null, async (url, options) => {
    assert.equal(url.hostname, 'music.163.com')
    switch (url.pathname) {
      case '/api/login/qrcode/unikey': return response({ code: 200, unikey: 'key' })
      case '/api/login/qrcode/client/login': return response({ code: 803 }, 'MUSIC_U=secret; Secure')
      case '/api/nuser/account/get':
        assert.equal(options.headers.Cookie, 'MUSIC_U=secret')
        return response({ code: 200, profile: { userId: 23, nickname: 'cloud' } })
      case '/api/user/playlist': return response({ code: 200, playlist: [{ id: 1, specialType: 5, name: 'Likes' }, { id: 2, name: 'saved', subscribed: true }] })
      case '/api/v6/playlist/detail': return response({ code: 200, playlist: { trackCount: 2, trackIds: [{ id: 2 }, { id: 1 }], tracks: [song(1)] } })
      case '/api/song/detail': return response({ code: 200, songs: [song(2)] })
      case '/api/song/enhance/player/url': return response({ code: 200, data: [{ url: 'https://media.example/song' }] })
      default: throw new Error('Unexpected request')
    }
  })
  await ctx.request('/auth/qr?provider=netease', post())
  await ctx.request('/auth/qr/status?provider=netease')
  const { owned, followed } = await ctx.request('/sources?provider=netease')
  assert.equal(owned[0].kind, 'liked')
  assert.equal(followed[0].title, 'saved')
  const record = await ctx.request('/library', post(owned[0]))
  assert.deepEqual(record.tracks.map(t => t.id), ['netease:2', 'netease:1'])
  assert.equal((await ctx.request('/track/netease%3A2')).duration, 123.4)
})

test('QQ Music official login, liked, created and followed playlists use separate media identifiers', async () => {
  const ctx = service(null, async (url, options) => {
    assert.match(options.headers.Cookie, /qqmusic_key=ok/)
    if (url.hostname === 'c.y.qq.com') return response({ code: 0, data: { creator: { nick: 'QQ', encrypt_uin: 'profile' } } })
    const { method, param } = JSON.parse(options.body).req
    const rpc = data => response({ code: 0, req: { code: 0, data } })
    if (method === 'GetPlaylistByUin') return rpc({ v_playlist: [{ tid: 2, dirName: '我的' }] })
    if (method === 'CgiGetPlaylistFavInfo') return rpc({ v_list: [{ tid: 4, title: '收藏' }] })
    if (method === 'CgiGetDiss') {
      assert.equal(param.dirid, 201)
      assert.equal(param.enc_host_uin, 'profile')
      return rpc({ total_song_num: 1, songlist: [{ mid: 'aac23', name: 'Song', interval: 88, singer: [{ name: 'Q' }], album: { mid: 'album' } }] })
    }
    if (method === 'CgiGetVkey') return rpc({ sip: ['https://audio.example/'], midurlinfo: [{ purl: 'song.m4a' }] })
    throw new Error('Unexpected request')
  }, async () => ({ cookies: 'uin=o099; qqmusic_key=ok' }))
  await ctx.accountLogin('qq')
  const { owned, followed } = await ctx.request('/sources?provider=qq')
  assert.equal(owned.at(-1).title, '我的')
  assert.equal(followed[0].title, '收藏')
  const row = await ctx.request('/library', post(owned[0]))
  assert.equal(row.tracks[0].id, 'qq:aac23')
  await ctx.request('/track/qq%3Aaac23')
  assert.equal(ctx.registered[0].url, 'https://audio.example/song.m4a')
})

test('timed words, repeated LRC stamps, offsets, unsynced lyrics and backwards seeking', () => {
  assert.deepEqual(parseLyrics('[2000,4000]<0,50,0>天<10,120,0>空'), [{ time: 2000, text: '天空' }])
  const lines = parseLyrics('[offset:200]\n[00:02.5][00:03.50]风\n[00:02.50]wind\n[00:04.500]雨')
  assert.deepEqual(lines.map(l => l.time), [2300, 3300, 4300])
  assert.equal(lines[0].text, '风\nwind')
  assert.equal(lyricIndex(lines, 9), 2)
  assert.equal(lyricIndex(lines, 2.3), 0)
  assert.equal(lyricIndex(lines, 1), -1)
  assert.equal(lyricIndex(parseLyrics('没有时间轴'), 1), -1)
  for (const host of ['p3-luna.douyinpic.com', 'p2.music.126.net', 'y.gtimg.cn']) {
    assert.ok(isImageHost('https://' + host + '/album'))
    assert.equal(isImageHost('https://' + host + '.example.org/a'), false)
  }
})
