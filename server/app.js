import express from 'express'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { randomBytes } from 'node:crypto'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import QRCode from 'qrcode'
import pkg from '../package.json' with { type: 'json' }
import { createService } from './service.js'
import { platforms, providerOf } from './platforms.js'
import { BiliError, isMediaUrl, isImageHost } from './bilibili.js'
import { SessionStore } from './store.js'
import { audioRange, byteRange } from './media.js'
import { decryptCenc } from './cenc.js'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export async function createApp({ dataDir = resolve(projectRoot, '.data'), fetcher = fetch, extraOrigins = [], desktopToken, openQishui } = {}) {
  const store = await new SessionStore(dataDir).init()
  const app = express()
  const tickets = new Map()
  const decrypted = new Map()
  const decryptedLimit = 48 * 1024 * 1024
  const services = new WeakMap()
  const allowedOrigins = new Set(['http://127.0.0.1:5173', 'http://localhost:5173', 'https://localhost', 'capacitor://localhost', ...extraOrigins])
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const origin = req.headers.origin
    const selfOrigin = `${req.protocol}://${req.get('host')}`
    if (origin && origin !== selfOrigin && !allowedOrigins.has(origin)) return res.status(403).json({ error: '不允许的应用来源。' })
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Credentials', 'true') }
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Conova-Client, Range')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS, HEAD')
    if (req.method === 'OPTIONS') return res.sendStatus(204)
    next()
  })
  app.use(express.json({ limit: '24kb' }))
  app.get('/api/health', (req, res) => res.json({ ok: true, version: pkg.version }))
  app.use('/api', (req, res, next) => {
    if (req.path.startsWith('/audio/') || req.path === '/image') return next()
    res.setHeader('Cache-Control', 'no-store')
    const bearer = req.headers.authorization?.replace(/^Bearer /, '')
    const cookieId = req.headers.cookie?.split(';').map((value) => value.trim()).find((value) => value.startsWith('conova_session='))?.slice(15)
    let id = bearer || cookieId
    let session = store.get(id)
    if (!session) {
      if (req.path !== '/session' || req.method !== 'GET') return res.status(401).json({ error: '会话已过期，请重新连接。' })
      ;({ id, session } = store.create())
      res.cookie('conova_session', id, { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 30 * 86400000, path: '/' })
    }
    if (!services.has(session)) {
      const media = {
        register({ url, backups, provider = 'bilibili', encryption }) {
          if (encryption != null && (encryption.scheme !== 'cenc' || typeof encryption.key !== 'string' || !/^[0-9a-f]{32}$/i.test(encryption.key)))
            throw new BiliError('音频授权数据无效。', 400)
          for (const [key, value] of tickets) if (value.expiresAt < Date.now()) tickets.delete(key)
          if (tickets.size >= 1000) tickets.delete(tickets.keys().next().value)
          const ticket = randomBytes(32).toString('hex')
          tickets.set(ticket, {
            url, urls: [url, ...backups], provider, owner: id, expiresAt: Date.now() + 2 * 3600000,
            ...(encryption && { encryption: { scheme: 'cenc', key: encryption.key.toLowerCase() } })
          })
          return { url: '/api/audio/' + ticket }
        },
        clear(provider) {
          for (const [key, value] of tickets) if (value.owner === id && providerOf(value) === provider) tickets.delete(key)
          for (const [key, entry] of decrypted) if (entry.provider === provider) decrypted.delete(key)
        }
      }
      services.set(session, createService({
        session, save: () => store.save(), fetcher, media, openQishui, publicBili: true,
        qrImage: url => QRCode.toDataURL(url, { width: 240, margin: 1, errorCorrectionLevel: 'M' })
      }))
    }
    req.sessionId = id
    req.service = services.get(session)
    next()
  })
  app.post('/api/auth/desktop', async (req, res) => {
    if (!desktopToken || req.body?.bridgeToken !== desktopToken) throw new BiliError('该登录方式仅在 Windows 客户端中可用。', 403)
    res.json(await req.service.accountLogin(req.body.provider, req.body.cookies))
  })
  app.use('/api', async (req, res, next) => {
    if (!req.service) return next()
    if (req.path === '/session') await store.save()
    const controller = new AbortController()
    res.once('close', () => { if (!res.writableEnded) controller.abort() })
    const result = await req.service.request(req.url, { method: req.method, body: req.body, signal: controller.signal })
    if (req.path === '/session' && req.get('X-Conova-Client') === 'native') result.token = req.sessionId
    res.json(result)
  })
  async function mediaFetch(url, options, validator, redirects = 0) {
    if (!validator(url) || redirects > 3) throw new BiliError('媒体地址无效。', 400)
    const upstream = await fetcher(url, { ...options, redirect: 'manual' })
    if ([301, 302, 303, 307, 308].includes(upstream.status)) {
      const location = upstream.headers.get('location')
      await upstream.body?.cancel()
      if (!location) throw new BiliError('媒体重定向无效。')
      return mediaFetch(new URL(location, url).href, options, validator, redirects + 1)
    }
    return upstream
  }
  function decryptedAudio(ticket) {
    const cacheKey = ticket.encryption.key + '|' + [...new Set(ticket.urls)].sort().join('\n')
    const existing = decrypted.get(cacheKey)
    if (existing) return existing.promise
    const entry = { provider: ticket.provider }
    entry.promise = (async () => {
      let failure
      for (const url of new Set([ticket.url, ...ticket.urls])) {
        try {
          const response = await mediaFetch(url, {
            headers: { Referer: platforms[ticket.provider].referer, 'User-Agent': 'Mozilla/5.0' },
            method: 'GET', signal: AbortSignal.timeout(60000)
          }, isMediaUrl)
          if (!response.ok) { await response.body?.cancel(); throw new BiliError('音频连接中断，请重新点击播放。') }
          const announced = Number(response.headers.get('content-length'))
          if (Number.isFinite(announced) && announced > 64 * 1024 * 1024) {
            await response.body?.cancel()
            throw new BiliError('音频文件过大。', 413)
          }
          const encrypted = Buffer.from(await response.arrayBuffer())
          if (encrypted.length > 64 * 1024 * 1024) throw new BiliError('音频文件过大。', 413)
          const buffer = decryptCenc(encrypted, ticket.encryption.key)
          ticket.url = url
          entry.buffer = buffer
          let total = 0
          for (const value of decrypted.values()) total += value.buffer?.length || 0
          if (total > decryptedLimit) {
            for (const [key, value] of decrypted) {
              if (key === cacheKey || !value.buffer) continue
              decrypted.delete(key)
              total -= value.buffer.length
              if (total <= decryptedLimit) break
            }
          }
          return buffer
        } catch (error) { failure = error }
      }
      throw failure || new BiliError('音频连接中断，请重新点击播放。')
    })()
    entry.promise.catch(() => { if (decrypted.get(cacheKey) === entry) decrypted.delete(cacheKey) })
    decrypted.set(cacheKey, entry)
    return entry.promise
  }
  async function serveDecrypted(req, res, ticket) {
    const buffer = await decryptedAudio(ticket)
    const total = buffer.length
    const range = byteRange(req.headers.range, total)
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Type', 'audio/mp4')
    if (!range || range.status === 416) {
      res.status(416)
      res.setHeader('Content-Range', `bytes */${total}`)
      res.setHeader('Content-Length', '0')
      return res.end()
    }
    const length = range.end - range.start + 1
    res.status(range.status)
    res.setHeader('Content-Length', String(length))
    if (range.status === 206) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${total}`)
    if (req.method === 'HEAD') return res.end()
    res.end(buffer.subarray(range.start, total === 0 ? 0 : range.end + 1))
  }
  app.get('/api/audio/:ticket', async (req, res) => {
    const ticket = tickets.get(req.params.ticket)
    if (!ticket || ticket.expiresAt < Date.now() || !store.get(ticket.owner)) throw new BiliError('播放地址已过期，请重新播放。', 410)
    if (ticket.encryption?.scheme === 'cenc') return serveDecrypted(req, res, ticket)
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    // Media URLs already contain playback signatures. Do not forward account
    // cookies to the third-party CDNs returned by playurl or its redirects.
    const headers = { Referer: platforms[ticket.provider].referer, 'User-Agent': 'Mozilla/5.0' }
    const range = audioRange(req.headers.range)
    if (range) headers.Range = range
    const options = { headers, method: req.method === 'HEAD' ? 'HEAD' : 'GET', signal: controller.signal }
    let upstream, fullResponse, fullUrl
    try {
      for (const url of new Set([ticket.url, ...ticket.urls])) {
        options.signal.throwIfAborted()
        const connectionTimeout = new AbortController()
        const timer = setTimeout(() => connectionTimeout.abort(), 18000)
        try {
          const response = await mediaFetch(url, { ...options, signal: AbortSignal.any([options.signal, connectionTimeout.signal]) }, isMediaUrl)
          if ([206, 416].includes(response.status) || (response.status === 200 && (!range || req.method === 'HEAD'))) { upstream = response; ticket.url = url; break }
          if (response.status === 200 && !fullResponse) { fullResponse = response; fullUrl = url; continue }
          await response.body?.cancel()
        } catch { options.signal.throwIfAborted() }
        finally { clearTimeout(timer) }
      }
    } finally { if (options.signal.aborted) await fullResponse?.body?.cancel() }
    if (upstream) await fullResponse?.body?.cancel()
    else if (fullResponse) { upstream = fullResponse; ticket.url = fullUrl }
    if (!upstream) throw new BiliError('音频连接中断，请重新点击播放。')
    res.status(upstream.status)
    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (upstream.headers.has(header)) res.setHeader(header, upstream.headers.get(header))
    res.setHeader('Cache-Control', 'private, no-store')
    if (!upstream.body || req.method === 'HEAD') return res.end()
    try { await pipeline(Readable.fromWeb(upstream.body), res) } catch (error) { if (!controller.signal.aborted) throw error }
  })
  app.get('/api/image', async (req, res) => {
    const url = String(req.query.url || '')
    if (!isImageHost(url)) throw new BiliError('封面地址无效。', 400)
    const host = new URL(url).hostname
    const provider = host.endsWith('.music.126.net') ? 'netease' : /\.gtimg\.(cn|com)$/.test(host) ? 'qq'
      : /\.(hdslb|biliimg)\.com$/.test(host) ? 'bilibili' : 'qishui'
    const upstream = await mediaFetch(url, { headers: { Referer: platforms[provider].referer, 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) }, isImageHost)
    if (!upstream.ok || !upstream.headers.get('content-type')?.startsWith('image/')) throw new BiliError('封面暂时无法加载。')
    res.setHeader('Content-Type', upstream.headers.get('content-type'))
    res.setHeader('Cache-Control', 'public, max-age=86400')
    await pipeline(Readable.fromWeb(upstream.body), res)
  })
  app.use(express.static(resolve(projectRoot, 'dist')))
  app.get('/{*path}', (req, res, next) => req.path.startsWith('/api/') ? res.status(404).json({ error: '接口不存在。' }) : res.sendFile(resolve(projectRoot, 'dist/index.html'), (error) => error && next(error)))
  app.use((error, req, res, next) => {
    if (res.headersSent) return res.end()
    res.status(error.status || 502).json({ error: error instanceof BiliError ? error.message : '服务暂不可用，请稍后重试。' })
  })
  return { app, store }
}
