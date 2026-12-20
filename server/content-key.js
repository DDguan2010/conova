import { BiliError } from './bilibili.js'

// Decode only the content-key envelope supplied with a single Qishui media
// grant. Pure JS so it also runs inside the Android WebView local service.
export function contentKey(value) {
  const invalid = () => new BiliError('音频授权数据无效，请重新播放。', 403)
  if (typeof value !== 'string' || value.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw invalid()
  let bytes
  try { bytes = Array.from(atob(value), char => char.charCodeAt(0)) } catch { throw invalid() }
  if (bytes.length < 4) throw invalid()
  const padding = (bytes[0] ^ bytes[1] ^ bytes[2]) - 48
  if (padding < 0 || padding + 2 >= bytes.length) throw invalid()
  const payload = bytes.slice(1, bytes.length - padding)
  const plain = payload.map((byte, index) => {
    let bits = index, count = 0
    while (bits) { count++; bits &= bits - 1 }
    let decoded = (byte ^ (index < 2 ? [250, 85][index] : payload[index - 2])) - count - 21
    while (decoded < 0) decoded += 255
    return String.fromCharCode(decoded)
  }).join('')
  const skip = parseInt(plain[0], 36), key = plain.slice(1, plain.length - skip)
  if (!/^[0-9a-z]$/.test(plain[0]) || !/^[a-f\d]{32}$/i.test(key)) throw invalid()
  return key.toLowerCase()
}
