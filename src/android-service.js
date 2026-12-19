import { registerPlugin } from '@capacitor/core'
import QRCode from 'qrcode'
import { createLocalService } from './local-service'

const bridge = registerPlugin('ConovaNative')
let nativeMediaActive = false, mediaProvider = 'bilibili'
const updateMedia = (options) => {
  if (options?.playing) nativeMediaActive = true
  if (!options?.playing && !nativeMediaActive) return undefined
  return bridge.updateMedia(options)
}
const service = createLocalService({
  openQishui: async () => {
    const { id } = await bridge.openQishui()
    if (!id) throw new Error('汽水音乐登录已取消。')
    return {
      request: input => bridge.qishuiRequest({ id, input }),
      close: () => bridge.closeQishui({ id }).catch(() => {}),
    }
  },
  storage: {
    read: async () => { const { value } = await bridge.readState(); return value ? JSON.parse(value) : null },
    write: async (value) => { await bridge.writeState({ value }) },
  },
  fetcher: async (url, options) => {
    options.signal?.throwIfAborted()
    const result = await bridge.request({ url: String(url), headers: options.headers, body: options.body })
    options.signal?.throwIfAborted()
    return { ok: result.status >= 200 && result.status < 300, status: result.status, json: async () => JSON.parse(result.data), headers: { getSetCookie: () => result.setCookies || [] } }
  },
  media: {
    register: options => { mediaProvider = options.provider || 'bilibili'; return bridge.registerAudio(options) },
    update: updateMedia,
    clear: provider => {
      const stop = mediaProvider === provider
      if (stop) nativeMediaActive = false
      return bridge.clearMedia({ provider, stop })
    },
  },
  login: provider => bridge.login({ provider }),
  clearLogin: provider => bridge.clearLogin({ provider }),
  qrImage: (url) => QRCode.toDataURL(url, { width: 240, margin: 1, errorCorrectionLevel: 'M' }),
})

export const androidApi = service.request
export const androidLogin = service.accountLogin
export const androidMedia = {
  update: updateMedia,
  addListener: (event, callback) => bridge.addListener(event, callback),
}
