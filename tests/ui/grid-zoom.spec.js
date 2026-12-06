import { test, expect } from '@playwright/test'

// Measure the settled covers rather than inspecting the gesture handler's state.
async function expectColumns(page, columns) {
  const cover = page.getByTestId('current-cover')
  const width = page.viewportSize().width
  await expect.poll(async () => Math.abs((await cover.boundingBox()).width - width / columns)).toBeLessThan(0.6)
}

test('wheel snaps the grid, drag selects only on release, and a visible cover can be clicked', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/?demo=1')
  const current = page.getByTestId('current-cover')
  await expect(current).toHaveAttribute('aria-label', /^凌晨四点/)
  const initial = (await current.boundingBox()).width
  await page.mouse.move(640, 360)
  await page.mouse.wheel(0, 100)
  await expectColumns(page, 7)
  await page.mouse.wheel(0, 100)
  await expectColumns(page, 9)
  await page.mouse.down()
  await page.mouse.move(640 - 2 * 1280 / 9, 360, { steps: 8 })
  await expect(current).toHaveAttribute('aria-label', /^凌晨四点/)
  await page.mouse.up()
  await expect(current).toHaveAttribute('aria-label', /^远山/)
  await expect(current).toHaveAttribute('aria-pressed', 'false')
  await page.locator('.tile').filter({ has: page.getByRole('button', { name: /^Lost in a moment/ }) })
    .locator('button').first().click()
  await expect(current).toHaveAttribute('aria-label', /^Lost in a moment/)
  await expect(current).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.wheel(0, -100)
  await page.mouse.wheel(0, -100)
  await expect.poll(async () => Math.abs((await current.boundingBox()).width - initial)).toBeLessThan(1)
})

test.describe('phone grid', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('two real touch points snap both ways without activating the cover on lift', async ({ page }) => {
    await page.goto('/?demo=1')
    const current = page.getByTestId('current-cover')
    await expect(current).toHaveAttribute('aria-label', /^凌晨四点/)
    const initial = (await current.boundingBox()).width
    const client = await page.context().newCDPSession(page)
    const touch = (type, points) => client.send('Input.dispatchTouchEvent', {
      type, touchPoints: points.map((x, id) => ({ x, y: 422, id: id + 1 })),
    })
    await touch('touchStart', [60, 330])
    await touch('touchMove', [132, 258])
    await expectColumns(page, 5)
    await touch('touchMove', [150, 240])
    await expectColumns(page, 7)
    await touch('touchEnd', [150])
    await touch('touchMove', [70])
    await touch('touchEnd', [])
    await expect(current).toHaveAttribute('aria-label', /^凌晨四点/)
    await expect(current).toHaveAttribute('aria-pressed', 'false')
    await expect(page.locator('main')).toHaveText('')
    await touch('touchStart', [160, 230])
    await touch('touchMove', [65, 325])
    await touch('touchEnd', [])
    await expect.poll(async () => Math.abs((await current.boundingBox()).width - initial)).toBeLessThan(1)
    await current.tap()
    await expect(current).toHaveAttribute('aria-pressed', 'true')
  })
})
