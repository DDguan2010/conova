const { BrowserWindow, session } = require('electron')
const { randomUUID } = require('node:crypto')
const { readFile } = require('node:fs/promises')
const { join } = require('node:path')

const base = 'https://api.qishui.com/'
let current

exports.openQishui = async function openQishui(parent) {
  current?.close()
  const partition = 'qishui-' + randomUUID()
  const jar = session.fromPartition(partition)
  jar.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  jar.setPermissionCheckHandler(() => false)
  // This endpoint sends a bare HTML document with no declared encoding.
  // Nested verification scripts inherit the document encoding.
  jar.webRequest.onHeadersReceived({ urls: [base] }, ({ responseHeaders }, done) => {
    for (const key of Object.keys(responseHeaders)) {
      if (key.toLowerCase() === 'content-type' && responseHeaders[key][0] === 'text/html')
        responseHeaders[key] = ['text/html; charset=utf-8']
    }
    done({ responseHeaders })
  })
  const win = new BrowserWindow({
    parent, show: false, width: 520, height: 730, title: '汽水音乐', autoHideMenuBar: true,
    webPreferences: { partition, sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false, defaultEncoding: 'UTF-8' }
  })
  const web = win.webContents
  web.setWindowOpenHandler(() => ({ action: 'deny' }))
  web.on('will-navigate', event => event.preventDefault())
  web.on('will-redirect', event => event.preventDefault())
  const close = () => { if (!win.isDestroyed()) win.destroy() }
  parent?.once('closed', close)
  const timer = setTimeout(close, 10 * 60000)
  win.once('closed', () => {
    parent?.removeListener('closed', close)
    if (current?.close === close) current = null
    clearTimeout(timer)
    jar.clearStorageData().catch(() => {})
  })
  current = { close }

  try {
    const source = await readFile(join(__dirname, '../dist/qishui-passport.js'), 'utf8')
    await win.loadURL(base)
    if (web.getURL() !== base) throw new Error()
    await web.executeJavaScript(source)
    return {
      close,
      async request(input) {
        if (win.isDestroyed()) return { cancelled: true }
        if (web.getURL() !== base) throw new Error()
        const result = await web.executeJavaScript('window.conovaPassport(' + JSON.stringify(input) + ')')
        if (win.isDestroyed()) return { cancelled: true }
        if (result.verifying && !win.isVisible()) win.show()
        if (!result.verifying && win.isVisible()) win.hide()
        const cookies = await jar.cookies.get({ url: base })
        result.cookies = cookies.map(({ name, value }) => name + '=' + value)
        return result
      }
    }
  } catch (error) {
    close()
    throw error
  }
}
