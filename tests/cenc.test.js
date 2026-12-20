import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contentKey, decryptCenc } from '../server/cenc.js'
import { byteRange, AUDIO_CHUNK_SIZE } from '../server/media.js'
import { Qishui } from '../server/providers/qishui.js'
import { createApp } from '../server/app.js'

const key = '00112233445566778899aabbccddeeff'

function authEnvelope(plain = '0' + key) {
  const encoded = []
  for (const [index, char] of [...plain].entries()) {
    let bits = index, count = 0
    while (bits) { count++; bits &= bits - 1 }
    encoded.push((char.charCodeAt(0) + count + 21) ^ (index < 2 ? [250, 85][index] : encoded[index - 2]))
  }
  return Buffer.from([encoded[0] ^ encoded[1] ^ 48, ...encoded]).toString('base64')
}

function box(type, ...parts) {
  const body = Buffer.concat(parts.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)))
  const head = Buffer.alloc(8)
  head.writeUInt32BE(head.length + body.length, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, body])
}

function fullBox(type, flags, ...parts) {
  const head = Buffer.alloc(4)
  head.writeUIntBE(flags, 1, 3)
  return box(type, head, ...parts)
}

const u32 = value => { const buffer = Buffer.alloc(4); buffer.writeUInt32BE(value, 0); return buffer }
const u16 = value => { const buffer = Buffer.alloc(2); buffer.writeUInt16BE(value, 0); return buffer }

function encryptSample(plain, iv, subsamples) {
  const iv16 = Buffer.alloc(16)
  iv.copy(iv16)
  const cipher = createCipheriv('aes-128-ctr', Buffer.from(key, 'hex'), iv16)
  if (!subsamples) return cipher.update(plain)
  const output = Buffer.from(plain)
  let position = 0
  for (const sub of subsamples) {
    position += sub.clear
    if (position >= plain.length) break
    const length = Math.min(sub.encrypted, plain.length - position)
    if (length > 0) cipher.update(plain.subarray(position, position + length)).copy(output, position)
    position += length
  }
  cipher.final()
  return output
}

function cencFixture({ subsamples = false } = {}) {
  const plains = [Buffer.from('first-aac-frame'), Buffer.from('second-frame-data-12345'), Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])]
  const ivs = [0, 1, 2].map(index => Buffer.from([10, 0, 0, 0, 0, 0, 0, index + 1]))
  const rules = [
    null,
    subsamples ? [{ clear: 4, encrypted: 6 }, { clear: 3, encrypted: 2 }] : null,
    null
  ]
  const encrypted = plains.map((plain, index) => encryptSample(plain, ivs[index], rules[index]))
  const payloads = Buffer.concat(encrypted)

  const tencPayload = Buffer.concat([Buffer.alloc(6), Buffer.from([1, 8]), Buffer.alloc(16, 0x11)])
  const tenc = box('tenc', tencPayload)
  const frma = box('frma', Buffer.from('mp4a'))
  const schi = box('schi', tenc)
  const sinf = box('sinf', frma, box('schm', Buffer.from([0, 0, 0, 0]), Buffer.from('cenc'), Buffer.from([0, 1, 0, 0])), schi)
  const entry = box('enca', Buffer.alloc(28), box('esds', Buffer.alloc(4)), sinf)
  const stsd = fullBox('stsd', 0, u32(1), entry)
  const stsz = fullBox('stsz', 0, u32(0), u32(plains.length), ...plains.map(sample => u32(sample.length)))
  const stsc = fullBox('stsc', 0, u32(1), u32(1), u32(plains.length), u32(1))
  const sencParts = [u32(ivs.length)]
  ivs.forEach((iv, index) => {
    sencParts.push(iv)
    if (subsamples) {
      const parts = rules[index] || []
      sencParts.push(u16(parts.length))
      for (const sub of parts) sencParts.push(u16(sub.clear), u32(sub.encrypted))
    }
  })
  const senc = fullBox('senc', subsamples ? 2 : 0, ...sencParts)
  const makeMoov = mdatOffset => {
    const stco = fullBox('stco', 0, u32(1), u32(mdatOffset))
    const stbl = box('stbl', stsd, stsz, stsc, stco, senc)
    const trak = box('trak', box('mdia', box('minf', stbl)))
    return box('moov', trak)
  }
  const ftyp = box('ftyp', Buffer.from('M4A '), Buffer.from([0, 0, 0, 0]), Buffer.from('M4A mp42isom'))
  let moov = makeMoov(0)
  const mdatOffset = ftyp.length + moov.length + 8
  moov = makeMoov(mdatOffset)
  assert.equal(ftyp.length + moov.length + 8, mdatOffset)
  const encryptedFile = Buffer.concat([ftyp, moov, box('mdat', payloads)])
  return { encryptedFile, plains, mdatOffset }
}

test('Qishui content keys are decoded only from the media grant envelope', () => {
  assert.equal(contentKey(authEnvelope()), key)
  for (const invalid of ['', 'A', 'https://example.test/key', authEnvelope('0not-a-key')]) {
    assert.throws(() => contentKey(invalid), /音频授权/)
  }
})

for (const subsamples of [false, true]) {
  test(`decrypts CENC AAC samples${subsamples ? ' with clear/encrypted subsamples' : ''} and restores mp4a`, () => {
    const { encryptedFile, plains, mdatOffset } = cencFixture({ subsamples })
    const decrypted = decryptCenc(encryptedFile, key)
    assert.equal(decrypted.length, encryptedFile.length)
    assert.equal(decrypted.subarray(mdatOffset, mdatOffset + plains.reduce((sum, sample) => sum + sample.length, 0)).compare(Buffer.concat(plains)), 0)
    const stsd = decrypted.indexOf(Buffer.from('stsd'))
    assert.equal(decrypted.toString('latin1', stsd + 16, stsd + 20), 'mp4a')
    assert.throws(() => decryptCenc(encryptedFile, 'not-a-key'), /音频解密/)
  })
}

test('local buffer ranges are bounded and reject unsatisfiable requests', () => {
  assert.deepEqual(byteRange(null, 100), { status: 200, start: 0, end: 99 })
  assert.deepEqual(byteRange('bytes=10-', 100), { status: 206, start: 10, end: 99 })
  const large = byteRange('bytes=60000000-', 115200044)
  assert.deepEqual(large, { status: 206, start: 60000000, end: 60000000 + AUDIO_CHUNK_SIZE - 1 })
  assert.deepEqual(byteRange('bytes=-10', 100), { status: 206, start: 90, end: 99 })
  assert.deepEqual(byteRange('bytes=100-', 100), { status: 416 })
  assert.deepEqual(byteRange('bytes=9-2', 100), { status: 416 })
})

test('Qishui uses the official luna/track grant for a complete encrypted member track', async () => {
  const calls = []
  const provider = new Qishui('qishui', { user: { mid: '1', name: 'vip' }, cookie: 'sessionid=private' }, async (url, init) => {
    calls.push([new URL(url).pathname, init.headers])
    if (url.pathname === '/luna/pc/track_v2') return new Response('')
    const preview = {
      track: { id: '14', duration: 202136, audition_info: { vid: 'clip', start_time_ms: 139200 } },
      track_player: { video_model: JSON.stringify({ video_id: 'clip', video_duration: 60.001, video_list: [{
        main_url: 'https://v5-ex-luna.douyinvod.com/preview', video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260000 }
      }] }) }
    }
    if (url.pathname === '/luna/h5/track_v2') return new Response(JSON.stringify(preview))
    if (url.pathname === '/luna/track') {
      assert.equal(url.searchParams.get('aid'), '386088')
      assert.equal(url.searchParams.get('track_id'), '14')
      assert.equal(url.searchParams.get('media_type'), 'track')
      assert.equal(url.searchParams.get('device_platform'), 'web')
      assert.equal(init.headers['User-Agent'], 'LunaPC/3.0.0(290101097)')
      assert.equal(init.headers.Accept, 'application/json')
      assert.equal(init.headers.Cookie, 'sessionid=private')
      return new Response(JSON.stringify({
        track: { id: '14', duration: 202136 },
        track_player: { video_model: JSON.stringify({
          video_duration: 202.11,
          video_list: {
            high: {
              main_url: 'https://v5-ex-luna.douyinvod.com/full', backup_url: ['https://v6-ex-luna.douyinvod.com/backup'],
              video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260255, size: 1234 },
              encrypt_info: { encrypt: true, encryption_method: 'cenc-aes-ctr', spade_a: authEnvelope() }
            },
            low: {
              main_url: 'https://v5-ex-luna.douyinvod.com/medium',
              video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'medium', bitrate: 68192, size: 4321 },
              encrypt_info: { encrypt: true, encryption_method: 'cenc-aes-ctr', spade_a: authEnvelope() }
            }
          }
        }) }
      }))
    }
    if (url.pathname === '/luna/h5/seo_track') throw new Error('detail should not be needed for a complete grant')
    throw new Error('Unexpected request ' + url.pathname)
  })
  const audio = await provider.audio('14', 202.136)
  assert.equal(audio.url, 'https://v5-ex-luna.douyinvod.com/full')
  assert.deepEqual(audio.backups, ['https://v6-ex-luna.douyinvod.com/backup'])
  assert.equal(audio.duration, 202.11)
  assert.equal(audio.preview, false)
  assert.equal(audio.offset, 0)
  assert.deepEqual(audio.encryption, { scheme: 'cenc', key })
  assert.deepEqual(calls.map(call => call[0]), ['/luna/pc/track_v2', '/luna/h5/track_v2', '/luna/track'])
})

test('Qishui luna/track status codes distinguish re-login, security verification and rate limits', async () => {
  const provider = (payload, status = 200) => new Qishui('qishui', { user: { mid: '1' }, cookie: 'sessionid=private' }, async () => new Response(JSON.stringify(payload), { status }))
  await assert.rejects(provider({ status_code: 1000016 }).lunaTrack('14', 1000), error => error.status === 401)
  await assert.rejects(provider({ status_info: { code: 2046 } }).lunaTrack('14', 1000), error => error.status === 403 && /安全验证/.test(error.message))
  await assert.rejects(provider({ error_code: 7 }).lunaTrack('14', 1000), error => error.status === 429)
  await assert.rejects(provider({ status_code: 0, track: { id: '15' }, track_player: {} }).lunaTrack('14', 1000), error => error.status === 403)
  await assert.rejects(provider({ data: { error_code: 999 } }).lunaTrack('14', 1000), error => error.status === 403)
})

test('Qishui ignores luna grants with previews, legacy encryption or unsupported schemes', async () => {
  const makePreview = () => ({
    track: { id: '14', duration: 202136, audition_info: { vid: 'clip', start_time_ms: 139200 } },
    track_player: { video_model: JSON.stringify({ video_id: 'clip', video_duration: 60.001, video_list: [{
      main_url: 'https://v5-ex-luna.douyinvod.com/preview', video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260000 }
    }] }) }
  })
  const cases = [
    // A short encrypted clip must never be selected as the member track.
    data => ({ ...data, track_player: { video_model: JSON.stringify({
      video_duration: 60.001, video_list: [{ main_url: 'https://v5-ex-luna.douyinvod.com/preview',
        video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260000 },
        encrypt_info: { encrypt: true, encryption_method: 'cenc-aes-ctr', spade_a: authEnvelope() } }]
    }) } }),
    // Legacy per-file flags stay rejected until their scheme is supported.
    data => ({ ...data, track_player: { video_model: JSON.stringify({
      video_duration: 202.11, video_list: [{ main_url: 'https://v5-ex-luna.douyinvod.com/full',
        video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260000 },
        encrypt: 1, spade_a: authEnvelope() }]
    }) } }),
    data => ({ ...data, track_player: { video_model: JSON.stringify({
      video_duration: 202.11, video_list: [{ main_url: 'https://v5-ex-luna.douyinvod.com/full',
        video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260000 },
        encrypt_info: { encrypt: true, encryption_method: 'custom', spade_a: authEnvelope() } }]
    }) } }),
    data => ({ ...data, track_player: { video_model: JSON.stringify({
      video_duration: 202.11, video_list: [{ main_url: 'https://evil.example/full',
        video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260000 } }]
    }) } })
  ]
  for (const mutate of cases) {
    const provider = new Qishui('qishui', { user: { mid: '1' }, cookie: 'sessionid=private' }, async url => {
      if (url.pathname === '/luna/pc/track_v2') return new Response('')
      if (url.pathname === '/luna/h5/track_v2') return new Response(JSON.stringify(makePreview()))
      if (url.pathname === '/luna/track') return new Response(JSON.stringify(mutate(makePreview())))
      throw new Error('Unexpected request ' + url.pathname)
    })
    const audio = await provider.audio('14', 202.136)
    assert.equal(audio.duration, 60.001)
    assert.equal(audio.preview, true)
    assert.equal(audio.offset, 139.2)
    assert.equal(audio.encryption, undefined)
  }
})

test('Qishui luna/track previews fall back to the public preview badge and lyric offset', async () => {
  const makePreview = () => ({
    track: { id: '14', duration: 202136, audition_info: { vid: 'clip', start_time_ms: 139200 } },
    track_player: { video_model: JSON.stringify({ video_id: 'clip', video_duration: 60.001, video_list: [{
      main_url: 'https://v5-ex-luna.douyinvod.com/preview', video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260000 }
    }] }) }
  })
  const provider = new Qishui('qishui', { user: { mid: '1', name: 'free' }, cookie: 'sessionid=private' }, async url => {
    if (url.pathname === '/luna/pc/track_v2') return new Response('')
    return new Response(JSON.stringify(makePreview()))
  })
  const audio = await provider.audio('14', 202.136)
  assert.equal(audio.duration, 60.001)
  assert.equal(audio.preview, true)
  assert.equal(audio.offset, 139.2)
  assert.equal(audio.encryption, undefined)
})

test('server audio endpoint decrypts a member grant, serves ranges from cache, hides the key and clears on logout', async t => {
  const { encryptedFile, plains, mdatOffset } = cencFixture()
  const dir = await mkdtemp(join(tmpdir(), 'conova-cenc-'))
  let mediaCalls = 0
  const fetcher = async (url, options) => {
    const parsed = new URL(url)
    if (parsed.hostname === 'api.qishui.com') {
      if (parsed.pathname === '/luna/pc/track_v2') return new Response('')
      if (parsed.pathname === '/luna/h5/track_v2') return Response.json({
        track: { id: '14', duration: 202136, audition_info: { vid: 'clip', start_time_ms: 139200 } },
        track_player: { video_model: JSON.stringify({ video_id: 'clip', video_duration: 60.001, video_list: [{
          main_url: 'https://v5-ex-luna.douyinvod.com/preview', video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260000 }
        }] }) }
      })
      if (parsed.pathname === '/luna/track') return Response.json({
        track: { id: '14', duration: 202136 },
        track_player: { video_model: JSON.stringify({ video_duration: 202.11, video_list: [{
          main_url: 'https://v5-ex-luna.douyinvod.com/full',
          video_meta: { codec_type: 'aac', vtype: 'm4a', quality: 'highest', bitrate: 260255, size: encryptedFile.length },
          encrypt_info: { encrypt: true, encryption_method: 'cenc-aes-ctr', spade_a: authEnvelope() }
        }] }) }
      })
      throw new Error('Unexpected platform request ' + parsed.pathname)
    }
    assert.equal(parsed.hostname, 'v5-ex-luna.douyinvod.com')
    assert.equal(options.headers.Cookie, undefined)
    assert.equal(options.headers.Range, undefined)
    mediaCalls++
    return new Response(encryptedFile, { headers: { 'Content-Type': 'audio/mp4', 'Content-Length': String(encryptedFile.length) } })
  }
  const { app, store } = await createApp({ dataDir: dir, fetcher })
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)) })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await store.pending
    await rm(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const sessionResponse = await fetch(`${base}/api/session`)
  const cookie = sessionResponse.headers.get('set-cookie').split(';')[0]
  const id = cookie.slice(15)
  const session = store.get(id)
  const track = { id: 'qishui:14', remoteId: '14', provider: 'qishui', title: 'Song', artist: 'Artist', duration: 202.136 }
  session.music = { qishui: { user: { mid: '1', name: 'vip' }, cookie: 'sessionid=private' } }
  session.library = [{ id: 'qishui:radio:daily', provider: 'qishui', kind: 'radio', remoteId: 'daily', title: '推荐', tracks: [track] }]
  const request = (path, options = {}) => fetch(`${base}/api${path}`, { ...options, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...options.headers } })

  const streamResponse = await request('/track/qishui%3A14')
  const text = await streamResponse.text()
  assert.equal(text.includes(key), false)
  assert.equal(text.includes('spade_a'), false)
  const stream = JSON.parse(text)
  assert.equal(stream.duration, 202.11)
  assert.equal(stream.preview, false)
  assert.match(stream.url, /^\/api\/audio\/[a-f0-9]{64}$/)

  const partial = await fetch(base + stream.url, { headers: { Range: 'bytes=4-11' } })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get('content-type'), 'audio/mp4')
  assert.equal(partial.headers.get('accept-ranges'), 'bytes')
  assert.equal(partial.headers.get('content-range'), `bytes 4-11/${encryptedFile.length}`)
  assert.equal(partial.headers.get('content-length'), '8')
  const decrypted = decryptCenc(encryptedFile, key)
  assert.equal(Buffer.from(await partial.arrayBuffer()).compare(decrypted.subarray(4, 12)), 0)
  assert.equal(mediaCalls, 1)

  const plain = Buffer.concat(plains)
  const mdat = await fetch(base + stream.url, { headers: { Range: `bytes=${mdatOffset}-` } })
  assert.equal(mdat.status, 206)
  assert.equal((await mdat.arrayBuffer()).byteLength, Math.min(AUDIO_CHUNK_SIZE, encryptedFile.length - mdatOffset))
  assert.equal(mediaCalls, 1)
  const full = await fetch(base + stream.url)
  assert.equal(full.status, 200)
  const fullBytes = Buffer.from(await full.arrayBuffer())
  assert.equal(fullBytes.subarray(mdatOffset, mdatOffset + plain.length).compare(plain), 0)
  assert.equal(mediaCalls, 1)
  const head = await fetch(base + stream.url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(encryptedFile.length))
  assert.equal((await head.arrayBuffer()).byteLength, 0)

  await request('/auth/logout?provider=qishui', { method: 'POST' })
  assert.equal((await fetch(base + stream.url)).status, 410)
  session.music = { qishui: { user: { mid: '1', name: 'vip' }, cookie: 'sessionid=private' } }
  session.library = [{ id: 'qishui:radio:daily', provider: 'qishui', kind: 'radio', remoteId: 'daily', title: '推荐', tracks: [track] }]
  const again = await (await request('/track/qishui%3A14')).json()
  assert.equal(mediaCalls, 1)
  const replayed = await fetch(base + again.url, { headers: { Range: 'bytes=0-1' } })
  assert.equal(replayed.status, 206)
  assert.equal(mediaCalls, 2, 'logout must clear decrypted audio cache')
})
