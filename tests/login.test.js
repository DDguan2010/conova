import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createService } from '../server/service.js'
import { Qishui } from '../server/providers/qishui.js'
import { Netease } from '../server/providers/netease.js'
import { Bilibili } from '../server/bilibili.js'

const qr = '/auth/qr?provider=qishui', poll = '/auth/qr/status?provider=qishui'
const post = { method: 'POST' }
const address = 'https://bff-pc.qishui.com/ucenter_web/app/sdk-next?token=fixture&uc_sdk=scan-auth'
const creation = { data: { qrcode_index_url: address, token: 'fixture', is_frontier: false, expire_time: 300, copywriting: '抖音 APP' } }
const profile = { my_info: { id: '42', nickname: 'Listener' } }
const json = (body, cookie) => Response.json(body, cookie ? { headers: { 'set-cookie': cookie } } : {})
const response = (data, cookies = []) => ({ status: 200, data: { data }, cookies })

function login(request, fetcher = async () => json(profile)) {
  const session = { library: [] }
  let time = Date.now(), closed = 0, writes = 0, calls = 0, qrURL
  const service = createService({
    session, fetcher, now: () => time, media: { clear: async () => {} },
    save: async () => { writes++ },
    qrImage: async url => { qrURL = url; return 'image' },
    openQishui: async () => ({
      close: () => { closed++ },
      request: async input => {
        if (input.address.includes('/get_qrcode/')) return response(creation.data, ['qr_state=pending'])
        calls++
        return request(input, calls)
      }
    })
  })
  return { ...service, session, advance: ms => { time += ms }, stats: () => ({ closed, writes, calls, qrURL }) }
}

test('phone confirmation, throttling, official second verification and retrying profile lookup stay in one attempt', async () => {
  let userCalls = 0
  const results = [
    { status: 'new', error_code: '0' },
    { status: 2 }, { error_code: '7' }, { status: 'new' },
    { error_code: 2046 }, { status: 'confirmed', redirect_url: 'https://api.qishui.com/' }
  ]
  const ctx = login(async ({ body, headers }, n) => {
    assert.equal(new URLSearchParams(body).get('is_frontier'), 'false')
    assert.equal(new URLSearchParams(body).get('token'), 'fixture')
    assert.equal(headers.Cookie, undefined)
    return response(results[n - 1], n === 6 ? ['sessionid_ss=issued'] : [])
  }, async (url, options) => {
    assert.equal(url.pathname, '/luna/pc/me')
    assert.match(options.headers.Cookie, /sessionid_ss=issued/)
    if (++userCalls === 1) throw new Error('offline')
    return json(profile)
  })
  const created = await ctx.request(qr, post)
  assert.equal(created.scanner, '汽水音乐')
  assert.doesNotMatch(JSON.stringify(created), /fixture|qr_state|token|qishui.com/)
  assert.equal(ctx.stats().qrURL, address)
  const status = poll + '&attempt=' + created.attempt
  for (const expected of ['waiting', 'scanned', 'scanned', 'scanned', 'verify', 'confirming', 'success']) {
    const result = await ctx.request(status)
    assert.equal(result.status, expected)
    assert.doesNotMatch(JSON.stringify(result), /issued|fixture|qr_state/)
    if (result.status === 'success') break
    assert.equal(ctx.stats().writes, 0)
    if (result.message?.includes('限流')) {
      assert.ok(result.retryAfter >= 5000)
      const again = await ctx.request(status)
      assert.equal(again.status, 'scanned')
      assert.equal(ctx.stats().calls, 3)
    }
    ctx.advance(expected === 'verify' ? 310000 : result.retryAfter)
  }
  assert.equal(userCalls, 2)
  assert.deepEqual(ctx.stats(), { closed: 1, writes: 1, calls: 6, qrURL: address })
  assert.equal(ctx.session.music.qishui.user.mid, '42')
  assert.doesNotMatch(JSON.stringify(await ctx.request('/session')), /issued|fixture|qr_state/)
})

test('only actual QR expiration is reported as expiration', async () => {
  for (const [payload, status] of [
    [{ error_code: '2' }, 'expired'], [{ data: { status: 'timeout' } }, 'expired'],
    [{ data: { status: 'denied' } }, 'cancelled'], [{ data: { status: '2' } }, 'scanned'],
    [{ data: { status: 1, error_code: '0' } }, 'waiting'], [{ error_code: 7 }, 'waiting'],
    [{ data: { account_flow: 'verify' } }, 'verify'], [{ error_code: '2046' }, 'verify'],
    [{ data: { status: 'verify_failed', reason: 'resume' } }, 'failed']
  ]) {
    const client = new Qishui('qishui', {}, async () => json(payload, 'sessionid=not-proof'))
    assert.equal((await client.poll()).status, status)
  }
  const client = new Qishui('qishui', {}, async () => json({ error_code: 333, data: { error_code: '0', description: 'private' } }))
  await assert.rejects(client.poll(), err => err.message.includes('333') && !err.message.includes('private'))
})

test('Qishui confirmation handles session fields and a same-origin non-JSON callback', async () => {
  for (const data of [{ auth: { session_id: 'issued' } }, { session_cookie: 'x=ignored; sessionid=issued; Path=/' }, { redirect_url: 'https://api.qishui.com/complete?a=%2F' }]) {
    const client = new Qishui('qishui', {}, async (url, init) => {
      if (url.pathname.endsWith('/check_qrconnect/')) return json({ data: { status: 3, ...data } })
      if (url.pathname === '/complete') {
        assert.equal(url.search, '?a=%2F')
        assert.equal(init.redirect, 'manual')
        return new Response(null, { status: 302, headers: { location: 'https://other.example/', 'set-cookie': 'sessionid=issued; Secure' } })
      }
      assert.equal(url.hostname, 'api.qishui.com')
      assert.equal(init.headers.Cookie, 'sessionid=issued')
      return json(profile)
    })
    assert.equal((await client.poll()).status, 'success')
  }
})

test('untrusted callback and mismatched QR are rejected without sending credentials', async () => {
  let calls = 0
  const client = new Qishui('qishui', {}, async () => {
    calls++
    return json({ data: { status: 'confirmed', redirect_url: 'https://api.qishui.com.example.com/next' } })
  })
  await assert.rejects(client.poll(), /回调地址/)
  assert.equal(calls, 1)
  for (const url of [address.replace('fixture', 'other'), address + '&token=fixture', address.replace('https:', 'http:')]) {
    const bad = new Qishui('qishui', {}, async () => json({ data: { ...creation.data, qrcode_index_url: url } }))
    await assert.rejects(bad.qr(), /不匹配/)
  }
})

test('pending polls are coalesced and late confirmations cannot replace a refreshed account', async () => {
  let resume
  const waiting = new Promise(resolve => { resume = resolve })
  const ctx = login(async () => { await waiting; return response({ status: 'success' }, ['sessionid=issued']) })
  const first = await ctx.request(qr, post)
  const active = [ctx.request(poll), ctx.request(poll)]
  ctx.advance(5000)
  const next = await ctx.request(qr, post)
  await ctx.request(qr + '&attempt=' + first.attempt, { method: 'DELETE' })
  resume()
  assert.deepEqual((await Promise.all(active)).map(r => r.status), ['cancelled', 'cancelled'])
  assert.deepEqual(ctx.stats(), { closed: 1, writes: 0, calls: 1, qrURL: address })
  assert.equal((await ctx.request(poll + '&attempt=' + next.attempt)).status, 'success')
})

test('NetEase distinguishes string codes, temporary errors and a consumed login ticket', async () => {
  const codes = ['801', '802', 800, -460, 500, '803']
  let profileRequests = 0
  const client = new Netease('netease', {}, async url => {
    if (url.pathname.endsWith('/get')) {
      if (!profileRequests++) throw new Error('offline')
      return json({ code: '200', profile: { userId: 3 } })
    }
    const code = codes.shift()
    return json({ code }, code === '803' ? 'MUSIC_U=test' : undefined)
  })
  for (const expected of ['waiting', 'scanned', 'expired']) assert.equal((await client.poll()).status, expected)
  await assert.rejects(client.poll(), error => error.status === 429)
  await assert.rejects(client.poll(), /500/)
  await assert.rejects(client.poll(), /稍后重试/)
  assert.equal((await client.poll()).user.mid, '3')
})

test('Bilibili accepts string poll codes, reports unknown codes and retries only the profile after confirmation', async () => {
  const codes = ['86101', '86090', '86038', 111, '0']
  let profileRequests = 0
  const client = new Bilibili({ qrKey: 'fixture' }, async url => {
    if (url.pathname.endsWith('/nav')) {
      if (!profileRequests++) throw new Error('offline')
      return json({ code: 0, data: { isLogin: true, mid: 12 } })
    }
    const code = codes.shift()
    return json({ code: 0, data: { code } }, code === '0' ? 'SESSDATA=issued' : undefined)
  })
  for (const expected of ['waiting', 'scanned', 'expired']) assert.equal((await client.poll()).status, expected)
  await assert.rejects(client.poll(), /111/)
  await assert.rejects(client.poll(), /网络/)
  assert.equal((await client.poll()).user.mid, 12)
})
