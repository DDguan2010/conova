import { test, expect } from '@playwright/test'

const profile = { mid: '7', name: '听众' }
const qi = { provider: 'qishui', kind: 'liked', id: 'qishui:liked:77', title: '我喜欢的音乐', remoteId: '77' }
const song = i => ({ id: 'qishui:' + i, provider: 'qishui', remoteId: String(i), title: '曲目' + i, artist: '演唱者', cover: '/covers/' + i % 10 + '.jpg', duration: 60 })
const radio = { ...qi, id: 'qishui:radio:daily', kind: 'radio', title: '无限推荐', remoteId: 'daily' }
const row = { ...qi, tracks: [song(1), song(2), song(3)], syncedAt: Date.now() }
const bili = { id: 'favorite:77', title: '收藏夹', tracks: [{ id: 'BV1234567890', bvid: 'BV1234567890', title: '音乐视频', cover: '/covers/4.jpg', duration: 60 }], syncedAt: Date.now() }
const button = (page, name) => page.getByRole('button', { name, exact: true })
const cover = page => page.getByTestId('current-cover')

async function serve(page, session) {
  await page.route('**/api/account/status*', route => route.fulfill({ json: { user: profile } }))
  await page.route('**/api/session', route => route.fulfill({ json: session }))
  await page.route('**/api/track/*', route => route.fulfill({ json: { url: '/audio/ambient.wav', duration: 60 } }))
  await page.route('**/api/sources?provider=qishui', route => route.fulfill({ json: { owned: [qi, radio], followed: [{ ...qi, id: 'qishui:playlist:3', title: '收藏列表' }] } }))
  await page.route('**/api/sources', route => route.fulfill({ json: { owned: [bili], followed: [] } }))
  await page.goto('/')
}

test('Qishui alone can sign in and add a playlist without a Bilibili account', async ({ page }) => {
  const session = { accounts: {}, library: [] }
  await page.route('**/api/auth/qr?provider=qishui', route => route.fulfill({ json: { scanner: '汽水音乐', image: '/covers/1.jpg' } }))
  await page.route('**/api/auth/qr/status?provider=qishui', route => {
    session.accounts.qishui = profile
    return route.fulfill({ json: { status: 'success', user: profile } })
  })
  await page.route('**/api/library', async route => {
    expect(route.request().postDataJSON().provider).toBe('qishui')
    session.library.push(row)
    await route.fulfill({ json: row })
  })
  await serve(page, session)
  await button(page, '汽水音乐').click()
  await expect(page.locator('.qr-state')).toHaveText('汽水音乐 扫码登录')
  await expect(button(page, '无限推荐')).toBeVisible()
  await button(page, '收藏的歌单').click()
  await expect(button(page, '收藏列表')).toBeVisible()
  await button(page, '我的歌单').click()
  await button(page, '我喜欢的音乐').click()
  await button(page, '返回').click()
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目1/)
  await expect(page.locator('main')).toHaveText('')
  await cover(page).click()
  await expect(page.locator('main')).toHaveClass(/playing/)
})

test('mixed library keeps playing while logging out of only one platform', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const session = { user: profile, accounts: { bilibili: profile, qishui: profile }, library: [bili, row] }
  await page.route('**/api/auth/logout', route => {
    delete session.accounts.bilibili
    session.user = null
    session.library = [row]
    return route.fulfill({ json: { ok: true } })
  })
  await serve(page, session)
  await cover(page).dispatchEvent('contextmenu')
  await expect(button(page, '歌词')).toHaveCount(0)
  await button(page, '管理专辑').click()
  await button(page, '汽水音乐').click()
  await expect(button(page, '我喜欢的音乐')).toHaveAttribute('aria-pressed', 'true')
  await button(page, '返回').click()
  await page.keyboard.press('ArrowDown')
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目1/)
  await cover(page).click()
  await expect(page.locator('main')).toHaveClass(/playing/)
  await cover(page).dispatchEvent('contextmenu')
  await button(page, '设置').click()
  await button(page, '账号').click()
  await expect(page.locator('.account-option')).toHaveText(['Bilibili已登录', '汽水音乐已登录', '网易云音乐未登录', 'QQ 音乐未登录'])
  await page.waitForTimeout(400)
  await page.screenshot({ path: '.artifacts/accounts-phone.png' })
  await page.locator('.account-option').first().click()
  await button(page, '退出登录').click()
  await expect(page.locator('.account-option').first()).toHaveText('Bilibili未登录')
  await page.keyboard.press('Escape')
  await expect(page.locator('main')).toHaveClass(/playing/)
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目1/)
})

test('timed lyrics center the playing line, seek on tap and follow the next song', async ({ page }) => {
  await page.addInitScript(() => {
    const Audio = window.Audio
    window.Audio = function () { return (window.playerTest = new Audio()) }
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/lyrics/*', route => {
    const id = decodeURIComponent(route.request().url()).split(':').at(-1)
    return route.fulfill({ json: { content: Array.from({ length: 25 }, (_, i) => '[' + (i * 2000) + ',2000]<0,150,0>第' + id + '首 · 第' + (i + 1) + '行').join('\n') } })
  })
  await serve(page, { accounts: { qishui: profile }, library: [row, bili] })
  await cover(page).click()
  await expect(page.locator('main')).toHaveClass(/playing/)
  await cover(page).dispatchEvent('contextmenu')
  await button(page, '歌词').click()
  await page.evaluate(() => { window.playerTest.pause(); window.playerTest.currentTime = 22.1 })
  const active = page.locator('.lyric-line[aria-current]')
  await expect(active).toHaveText('第1首 · 第12行')
  await expect.poll(() => active.evaluate(element => {
    const area = element.parentElement.getBoundingClientRect(), rect = element.getBoundingClientRect()
    return Math.abs(rect.top + rect.height / 2 - area.top - area.height / 2)
  })).toBeLessThan(2)
  await page.mouse.move(10, 10)
  await page.waitForTimeout(600)
  await page.screenshot({ path: '.artifacts/lyrics-phone.png' })
  await button(page, '第1首 · 第14行').click()
  await expect.poll(() => page.evaluate(() => window.playerTest.currentTime)).toBeCloseTo(26, 1)
  await page.evaluate(() => window.playerTest.dispatchEvent(new Event('ended')))
  await expect(active).toHaveText('第2首 · 第1行')
  await button(page, '返回').click()
  await button(page, '返回').click()
  await expect(page.locator('main')).toHaveText('')
})

test('each connected radio refreshes once per launch and stays put during playback and sync', async ({ page }) => {
  const batch = start => ({ ...radio, tracks: Array.from({ length: 12 }, (_, i) => song(start + i)), syncedAt: Date.now() })
  const other = { ...batch(51), provider: 'netease', id: 'netease:radio:daily', title: '私人 FM' }
  const session = { accounts: { bilibili: profile, qishui: profile, netease: profile }, library: [batch(11), bili, other] }
  const refreshes = []
  let syncs = 0
  await page.route('**/api/library/radio/refresh', route => {
    const id = route.request().postDataJSON().id
    refreshes.push(id)
    if (id === other.id) return route.fulfill({ status: 502, json: { error: 'offline' } })
    session.library[0] = batch(refreshes.filter(key => key === radio.id).length === 1 ? 20 : 30)
    return route.fulfill({ json: session.library[0] })
  })
  await page.route('**/api/library/sync', route => {
    syncs++
    return route.fulfill({ json: { library: session.library, results: [] } })
  })
  await serve(page, session)
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目20，/)
  await page.keyboard.press('ArrowRight')
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目21，/)
  await page.keyboard.press('ArrowDown')
  await expect(cover(page)).toHaveAttribute('aria-label', /音乐视频/)
  await page.keyboard.press('ArrowDown')
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目51，/)
  await page.keyboard.press('ArrowDown')
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目21，/)
  await cover(page).dispatchEvent('contextmenu')
  await button(page, '设置').click()
  await button(page, '刷新专辑').click()
  await expect.poll(() => syncs).toBe(1)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  })
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目21，/)
  expect([...refreshes].sort()).toEqual([other.id, radio.id])
  await page.reload()
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目30，/)
  expect([...refreshes].sort()).toEqual([other.id, other.id, radio.id, radio.id])
  await expect(page.locator('main')).toHaveText('')
})

test('offline radio startup keeps the last selected song and skips disconnected accounts', async ({ page }) => {
  const initial = { ...radio, tracks: Array.from({ length: 12 }, (_, i) => song(i + 1)), syncedAt: Date.now() }
  const other = { ...initial, provider: 'qq', id: 'qq:radio:daily' }
  const calls = []
  await page.addInitScript(id => {
    localStorage.setItem('conova.selection', JSON.stringify({ collectionId: id, trackId: 'qishui:4' }))
  }, radio.id)
  await page.route('**/api/library/radio/refresh', route => {
    calls.push(route.request().postDataJSON().id)
    return route.abort()
  })
  await serve(page, { accounts: { qishui: profile }, library: [initial, other] })
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目4，/)
  await expect(page.locator('main')).toHaveText('')
  expect(calls).toEqual([radio.id])
})

test('a delayed VIP verification updates the open account detail without adding text to playback', async ({ page }) => {
  await serve(page, { accounts: { qishui: profile }, library: [row] })
  const gate = Promise.withResolvers()
  await page.route('**/api/account/status?provider=qishui', async route => {
    await gate.promise
    await route.fulfill({ json: { user: { ...profile, membership: 'VIP' } } })
  })
  await cover(page).dispatchEvent('contextmenu')
  await button(page, '设置').click()
  await button(page, '账号').click()
  await page.locator('.account-option').nth(1).click()
  await expect(page.locator('.account-name')).toHaveText('听众')
  gate.resolve()
  await expect(page.locator('.account-name')).toHaveText('听众 · VIP')
  await page.keyboard.press('Escape')
  await expect(page.locator('main')).toHaveText('')
})

test('an ended radio row continues into the next batch instead of looping', async ({ page }) => {
  const initial = { ...radio, tracks: [song(1), song(2)], syncedAt: Date.now() }
  let loads = 0
  await page.route('**/api/library/more', route => {
    loads++
    return route.fulfill({ json: { ...initial, tracks: Array.from({ length: 10 }, (_, i) => song(i + 1)) } })
  })
  await page.route('**/api/library/radio/refresh', route => route.fulfill({ json: initial }))
  await serve(page, { accounts: { qishui: profile }, library: [initial] })
  await expect.poll(() => loads).toBe(1)
  await cover(page).click()
  await expect(page.locator('main')).toHaveClass(/playing/)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目3/)
  await expect(page.locator('main')).toHaveClass(/playing/)
  expect(loads).toBe(1)
})

test('radio can skip an unavailable song and keep its textless player', async ({ page }) => {
  const initial = { ...radio, tracks: Array.from({ length: 10 }, (_, i) => song(i + 1)), syncedAt: Date.now() }
  await page.route('**/api/library/radio/refresh', route => route.fulfill({ json: initial }))
  await serve(page, { accounts: { qishui: profile }, library: [initial] })
  await page.route('**/api/track/qishui%3A1', route => route.fulfill({ status: 403, json: { error: '无可用音源' } }))
  await cover(page).click()
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目2/)
  await expect(page.locator('main')).toHaveClass(/playing/)
  await expect(page.locator('main')).toHaveText('')
})

test('cancelling official login returns to the account list on a small phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.addInitScript(() => { window.conova = { login: async () => ({ cancelled: true }) } })
  await serve(page, { accounts: { qishui: profile }, library: [row] })
  await cover(page).dispatchEvent('contextmenu')
  await button(page, '设置').click()
  await button(page, '账号').click()
  await page.locator('.account-option').last().click()
  await expect(page.locator('.view-account .account-option')).toHaveCount(4)
  expect(await page.locator('.view-account').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(cover(page)).toHaveAttribute('aria-label', /曲目1/)
})

test('QR login follows the current attempt through verification and stops on cancellation', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 })
  const steps = [
    { status: 'scanned' },
    { status: 'verify' },
    { status: 'confirming', message: '正在重新验证账号' },
    { status: 'cancelled' }
  ]
  await page.route('**/api/auth/qr?provider=qishui', route => route.fulfill({ json: {
    scanner: '汽水音乐', image: '/covers/1.jpg', attempt: 'current', retryAfter: 400
  } }))
  let calls = 0
  await page.route('**/api/auth/qr/status?provider=qishui&attempt=current', route =>
    route.fulfill({ json: { ...steps[calls++], retryAfter: 650 } }))
  await page.addInitScript(() => { window.conova = { login: async () => ({ cancelled: true }) } })
  await serve(page, { accounts: {}, library: [] })
  await button(page, '汽水音乐').click()
  const hint = page.locator('.qr-state')
  for (const state of ['汽水音乐 扫码登录', '请在手机上确认', '请完成汽水音乐安全验证', '正在重新验证账号', '已取消登录']) {
    await expect(hint).toHaveText(state)
  }
  await expect(button(page, '重新获取')).toBeVisible()
  await page.waitForTimeout(800)
  expect(calls).toBe(4)
  await button(page, '返回').click()
  await expect(page.locator('.view-welcome .account-option')).toHaveCount(4)
})
