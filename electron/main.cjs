const { app, BrowserWindow, ipcMain, session, shell } = require('electron')
const { join } = require('node:path')
const { randomBytes } = require('node:crypto')
const { pathToFileURL } = require('node:url')

const { openQishui } = require('./qishui.cjs')

let mainWindow, server, origin, loginWindow
const bridgeToken = randomBytes(32).toString('hex')
if (!app.requestSingleInstanceLock()) app.quit()
app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus() } })

const isOfficial = (value) => { try { const url = new URL(value); return url.protocol === 'https:' && (url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com')) } catch { return false } }
const validateSender = (event) => { if (!mainWindow || event.sender !== mainWindow.webContents || new URL(event.senderFrame.url).origin !== origin) throw new Error('Invalid IPC sender') }

async function start() {
  const { createApp } = await import(pathToFileURL(join(__dirname, '../server/app.js')).href)
  const { app: service } = await createApp({ dataDir: join(app.getPath('userData'), 'data'), desktopToken: bridgeToken, openQishui: () => openQishui(mainWindow) })
  server = await new Promise((resolve, reject) => { const listener = service.listen(0, '127.0.0.1', () => resolve(listener)); listener.on('error', reject) })
  origin = `http://127.0.0.1:${server.address().port}`
  mainWindow = new BrowserWindow({ width: 1440, height: 940, minWidth: 370, minHeight: 680, backgroundColor: '#000000', title: 'Conova', icon: join(__dirname, '../build/icon.png'), autoHideMenuBar: true, webPreferences: { preload: join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true } })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => { if (isOfficial(url)) shell.openExternal(url); return { action: 'deny' } })
  mainWindow.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== origin) event.preventDefault() })
  mainWindow.on('closed', () => { mainWindow = null; loginWindow?.destroy() })
  await mainWindow.loadURL(origin)
}

const logins = {
  bilibili: { title: 'Bilibili', url: 'https://passport.bilibili.com/login', origin: 'https://www.bilibili.com/', domain: 'bilibili.com', keys: ['SESSDATA'] },
  netease: { title: '网易云音乐', url: 'https://music.163.com/#/login', origin: 'https://music.163.com/', domain: '163.com', keys: ['MUSIC_U'] },
  qq: { title: 'QQ 音乐', url: 'https://y.qq.com/n/ryqq/profile', origin: 'https://y.qq.com/', domain: 'qq.com', keys: ['qqmusic_key', 'qm_keyst'] }
}
ipcMain.handle('conova:login', async (event, provider = 'bilibili') => {
  validateSender(event)
  if (loginWindow) { loginWindow.focus(); return { cancelled: true } }
  if (!Object.hasOwn(logins, provider)) throw new Error('不支持的登录方式。')
  const config = logins[provider]
  const allowed = value => {
    try {
      const url = new URL(value)
      return url.protocol === 'https:' && !url.port && (url.hostname === config.domain || url.hostname.endsWith('.' + config.domain))
    } catch { return false }
  }
  const partition = 'login-' + randomBytes(16).toString('hex')
  const loginSession = session.fromPartition(partition)
  return new Promise((resolve) => {
    let completed = false, checking = false
    loginWindow = new BrowserWindow({ width: 1024, height: 760, backgroundColor: '#fff', title: config.title, autoHideMenuBar: true, webPreferences: { partition, nodeIntegration: false, contextIsolation: true, sandbox: true } })
    loginWindow.webContents.setWindowOpenHandler(({ url }) => allowed(url)
      ? { action: 'allow', overrideBrowserWindowOptions: { parent: loginWindow, autoHideMenuBar: true, webPreferences: { partition, nodeIntegration: false, contextIsolation: true, sandbox: true } } }
      : { action: 'deny' })
    loginWindow.webContents.on('will-navigate', (navigation, url) => { if (!allowed(url)) navigation.preventDefault() })
    const check = async () => {
      if (completed || checking) return
      checking = true
      try {
        const cookies = await loginSession.cookies.get({ url: config.origin })
        if (!cookies.some((cookie) => config.keys.includes(cookie.name) && cookie.value)) return
        if (provider === 'qq' && !cookies.some(cookie => ['wxuin', 'uin', 'qqmusic_uin'].includes(cookie.name) && /^o?0*[1-9]\d*$/.test(cookie.value))) return
        const appCookies = await mainWindow.webContents.session.cookies.get({ url: origin, name: 'conova_session' })
        if (completed) return
        const response = await fetch(`${origin}/api/auth/desktop`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: appCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ') }, body: JSON.stringify({ provider, cookies: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '), bridgeToken }) })
        if (completed) return
        if (!response.ok) {
          const { error } = await response.json()
          if (completed) return
          completed = true
          loginWindow?.destroy()
          resolve({ error: error || '登录失败。' })
          return
        }
        completed = true
        clearInterval(timer)
        loginWindow?.destroy(); loginWindow = null
        resolve({ ok: true })
      } finally { checking = false }
    }
    const timer = setInterval(() => { check().catch(() => {}) }, 2000)
    loginWindow.on('closed', () => { clearInterval(timer); loginSession.clearStorageData().catch(() => {}); loginWindow = null; if (!completed) { completed = true; resolve({ cancelled: true }) } })
    loginWindow.loadURL(config.url).catch(() => {})
  })
})
ipcMain.handle('conova:clearLogin', async (event, provider = 'bilibili') => { validateSender(event); if (provider !== 'bilibili') return true; await session.fromPartition('persist:conova-bilibili').clearStorageData(); return true })
app.whenReady().then(start).catch((error) => { console.error(error); app.quit() })
app.on('window-all-closed', () => app.quit())
app.on('before-quit', () => { server?.closeAllConnections(); server?.close() })
