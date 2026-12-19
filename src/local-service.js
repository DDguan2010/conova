import { createService } from '../server/service.js'

export function createLocalService({ storage, fetcher, media, login, clearLogin, qrImage, openQishui, now }) {
  const session = { library: [] }
  const ready = storage.read().then(saved => {
    session.biliCookie = saved?.biliCookie || ''
    session.user = saved?.user || null
    session.music = saved?.music || {}
    session.library = Array.isArray(saved?.library) ? saved.library : []
  })
  let writes = Promise.resolve()
  const save = () => {
    const snapshot = JSON.stringify({ ...session, biliCookie: session.biliCookie || '', user: session.user || null })
    writes = writes.catch(() => {}).then(() => storage.write(snapshot))
    return writes
  }
  const service = createService({ session, save, fetcher, media, clearLogin, qrImage, openQishui, now })
  return {
    async request(path, options) { await ready; return service.request(path, options) },
    async accountLogin(provider = 'bilibili') {
      await ready
      const result = await login(provider)
      if (result.cancelled) return result
      return service.accountLogin(provider, result.cookies)
    }
  }
}
