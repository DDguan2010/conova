// Keep open-ended media reads small so a seek does not leave a whole long
// recording downloading at the old position. The CDN supplies the real total.
export const AUDIO_CHUNK_SIZE = 2 * 1024 * 1024

export function audioRange(value) {
  if (typeof value !== 'string' || !/^bytes=(?:\d{1,20}-\d{0,20}|-\d{1,20})$/.test(value)) return null
  const match = /^bytes=(\d+)-(\d*)$/.exec(value)
  if (!match) return value
  const start = BigInt(match[1]), limit = start + BigInt(AUDIO_CHUNK_SIZE - 1)
  const end = match[2] ? BigInt(match[2]) : limit
  return `bytes=${start}-${end < limit ? end : limit}`
}

// Resolve a Range header against a locally decrypted buffer. Open-ended
// requests are bounded like proxied CDN reads so a seek stays small.
export function byteRange(value, total) {
  if (!Number.isSafeInteger(total) || total < 0) return null
  if (value == null) return { status: 200, start: 0, end: total - 1 }
  if (typeof value !== 'string') return { status: 416 }
  const match = /^bytes=(\d{0,20})-(\d{0,20})$/.exec(value.trim())
  if (!match || (!match[1] && !match[2])) return { status: 416 }
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || total === 0) return { status: 416 }
    return { status: 206, start: Math.max(0, total - suffix), end: total - 1 }
  }
  const start = Number(match[1])
  if (!Number.isSafeInteger(start) || start >= total) return { status: 416 }
  let end = total - 1
  if (match[2]) {
    const requested = Number(match[2])
    if (!Number.isSafeInteger(requested) || requested < start) return { status: 416 }
    end = Math.min(requested, end)
  }
  end = Math.min(end, start + AUDIO_CHUNK_SIZE - 1, total - 1)
  return { status: 206, start, end }
}
