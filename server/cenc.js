import { createDecipheriv } from 'node:crypto'
import { BiliError } from './bilibili.js'
import { contentKey } from './content-key.js'

// Standard CENC (AES-128-CTR) audio returned by Qishui for authorized member
// tracks. Only the media grant's own content key is interpreted here; the
// decrypted bytes never leave the local host or the Android app.
export { contentKey }

const MAX_SAMPLES = 1024 * 1024
const MAX_SAMPLE_BYTES = 32 * 1024 * 1024
const SENC_HEADER = 8

const corrupt = () => new BiliError('音频解密失败，请重新播放。', 502)
const u32 = (buffer, offset) => {
  if (offset < 0 || offset + 4 > buffer.length) throw corrupt()
  return buffer.readUInt32BE(offset)
}

function readBox(buffer, position, end) {
  if (position + 8 > end) return null
  let size = buffer.readUInt32BE(position), header = 8
  if (size === 1) {
    if (position + 16 > end) return null
    const large = buffer.readBigUInt64BE(position + 8)
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null
    size = Number(large)
    header = 16
  } else if (size === 0) size = end - position
  if (size < header || position + size > end) return null
  return {
    offset: position, size, header, end: position + size,
    type: buffer.toString('latin1', position + 4, position + 8),
    content: position + header
  }
}

function childBoxes(buffer, parent) {
  const boxes = []
  let position = parent.content
  while (position + 8 <= parent.end) {
    const box = readBox(buffer, position, parent.end)
    if (!box) throw corrupt()
    boxes.push(box)
    position = box.end
  }
  return boxes
}

function childBox(buffer, parent, type) {
  let position = parent.content
  while (position + 8 <= parent.end) {
    const box = readBox(buffer, position, parent.end)
    if (!box) return null
    if (box.type === type) return box
    position = box.end
  }
  return null
}

function findBoxDeep(buffer, type, start, end, depth = 0) {
  if (depth > 8) return null
  let position = start
  while (position + 8 <= end) {
    const box = readBox(buffer, position, end)
    if (!box) return null
    if (box.type === type) return box
    let childStart = null
    if (box.type === 'stsd') childStart = box.content + 8
    else if (['enca', 'mp4a', 'alac', 'fLaC'].includes(box.type)) childStart = box.content + 28
    else if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'sinf', 'schi'].includes(box.type)) childStart = box.content
    if (childStart != null && childStart < box.end) {
      const found = findBoxDeep(buffer, type, childStart, box.end, depth + 1)
      if (found) return found
    }
    position = box.end
  }
  return null
}

function tableCount(buffer, box, entrySize) {
  if (box.end - box.content < 8) return 0
  const declared = u32(buffer, box.content + 4)
  const available = Math.floor((box.end - box.content - 8) / entrySize)
  if (declared > available || declared > MAX_SAMPLES) throw corrupt()
  return declared
}

function parseStsz(buffer, box) {
  if (box.end - box.content < 12) throw corrupt()
  const fixed = u32(buffer, box.content + 4)
  const declared = u32(buffer, box.content + 8)
  if (declared > MAX_SAMPLES) throw corrupt()
  if (fixed) {
    if (fixed > MAX_SAMPLE_BYTES) throw corrupt()
    return new Array(declared).fill(fixed)
  }
  if (box.content + 12 + declared * 4 > box.end) throw corrupt()
  const sizes = new Array(declared)
  for (let index = 0; index < declared; index++) sizes[index] = u32(buffer, box.content + 12 + index * 4)
  return sizes
}

function parseStsc(buffer, box) {
  const count = tableCount(buffer, box, 12)
  const entries = new Array(count)
  for (let index = 0; index < count; index++) {
    const offset = box.content + 8 + index * 12
    entries[index] = { firstChunk: u32(buffer, offset), samplesPerChunk: u32(buffer, offset + 4) }
  }
  return entries
}

function parseChunks(buffer, box, wide) {
  const entrySize = wide ? 8 : 4
  const count = tableCount(buffer, box, entrySize)
  const chunks = new Array(count)
  for (let index = 0; index < count; index++) {
    const offset = box.content + 8 + index * entrySize
    chunks[index] = wide ? Number(buffer.readBigUInt64BE(offset)) : u32(buffer, offset)
    if (!Number.isSafeInteger(chunks[index])) throw corrupt()
  }
  return chunks
}

function parseSenc(buffer, box, ivSize, needed) {
  if (box.end - box.content < SENC_HEADER) throw corrupt()
  const flags = u32(buffer, box.content) & 0xffffff
  const hasSubsamples = (flags & 0x02) !== 0
  const declared = u32(buffer, box.content + 4)
  if (declared < needed) throw corrupt()
  let position = box.content + SENC_HEADER
  const records = new Array(needed)
  for (let index = 0; index < needed; index++) {
    const ivEnd = position + ivSize
    if (ivEnd > box.end) throw corrupt()
    const iv = buffer.subarray(position, ivEnd)
    position = ivEnd
    let subsamples = null
    if (hasSubsamples) {
      if (position + 2 > box.end) throw corrupt()
      const count = buffer.readUInt16BE(position)
      position += 2
      if (position + count * 6 > box.end) throw corrupt()
      subsamples = new Array(count)
      for (let item = 0; item < count; item++) {
        subsamples[item] = {
          clear: buffer.readUInt16BE(position),
          encrypted: u32(buffer, position + 2)
        }
        position += 6
      }
    }
    records[index] = { iv, subsamples }
  }
  return records
}

function tencIvSize(buffer, stsd) {
  const tenc = findBoxDeep(buffer, 'tenc', stsd.content + 8, stsd.end, 1)
  if (!tenc || tenc.end - tenc.content < 8) return 8
  const size = buffer[tenc.content + 7]
  return size === 16 ? 16 : 8
}

function restoreFormat(buffer, stsd) {
  let position = stsd.content + 8
  while (position + 8 <= stsd.end) {
    const entry = readBox(buffer, position, stsd.end)
    if (!entry) return
    if (entry.type === 'enca') {
      const frma = findBoxDeep(buffer, 'frma', entry.content + 28, entry.end, 1)
      if (frma && frma.end - frma.content >= 4) {
        buffer.subarray(frma.content, frma.content + 4).copy(buffer, entry.offset + 4)
      } else buffer.write('mp4a', entry.offset + 4, 'latin1')
      return
    }
    position = entry.end
  }
}

function sampleLocations(sizes, stsc, chunks) {
  const locations = new Array(sizes.length)
  if (!sizes.length) return locations
  if (!stsc.length || !chunks.length) throw corrupt()
  let index = 0, entryIndex = 0
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunkNumber = chunkIndex + 1
    while (entryIndex + 1 < stsc.length && stsc[entryIndex + 1].firstChunk <= chunkNumber) entryIndex++
    const entry = stsc[entryIndex]
    if (entry.firstChunk > chunkNumber || !entry.samplesPerChunk) throw corrupt()
    let offset = chunks[chunkIndex]
    for (let item = 0; item < entry.samplesPerChunk && index < sizes.length; item++, index++) {
      const size = sizes[index]
      if (size > MAX_SAMPLE_BYTES) throw corrupt()
      locations[index] = { offset, size }
      offset += size
      if (!Number.isSafeInteger(offset)) throw corrupt()
    }
    if (index >= sizes.length && chunkIndex + 1 < chunks.length) throw corrupt()
  }
  if (index !== sizes.length) throw corrupt()
  return locations
}

function decryptSample(buffer, location, record, key) {
  const { offset, size } = location
  if (offset < 0 || size < 0 || offset + size > buffer.length) throw corrupt()
  const iv = Buffer.alloc(16)
  record.iv.copy(iv, 0, 0, Math.min(16, record.iv.length))
  if (!record.subsamples?.length) {
    const decipher = createDecipheriv('aes-128-ctr', key, iv)
    const plain = Buffer.concat([decipher.update(buffer.subarray(offset, offset + size)), decipher.final()])
    plain.copy(buffer, offset)
    return
  }
  const cipher = createDecipheriv('aes-128-ctr', key, iv)
  let position = offset
  const end = offset + size
  for (const sub of record.subsamples) {
    if (position >= end) break
    position += Math.min(sub.clear, end - position)
    if (position >= end) break
    const length = Math.min(sub.encrypted, end - position)
    if (length > 0) cipher.update(buffer.subarray(position, position + length)).copy(buffer, position)
    position += length
  }
  cipher.final()
}

export function decryptCenc(data, keyHex) {
  if (!Buffer.isBuffer(data) || !/^[0-9a-f]{32}$/i.test(keyHex || '')) throw corrupt()
  const key = Buffer.from(keyHex, 'hex')
  const buffer = Buffer.from(data)
  let moov = null
  for (let position = 0; position + 8 <= buffer.length;) {
    const box = readBox(buffer, position, buffer.length)
    if (!box) throw corrupt()
    if (box.type === 'moov') { moov = box; break }
    position = box.end
  }
  if (!moov) throw corrupt()
  let anySenc = false
  for (const trak of childBoxes(buffer, moov).filter(box => box.type === 'trak')) {
    const mdia = childBox(buffer, trak, 'mdia')
    const minf = mdia && childBox(buffer, mdia, 'minf')
    const stbl = minf && childBox(buffer, minf, 'stbl')
    if (!stbl) throw corrupt()
    const stsz = childBox(buffer, stbl, 'stsz')
    if (!stsz) throw corrupt()
    const sizes = parseStsz(buffer, stsz)
    const sencBox = childBox(buffer, stbl, 'senc')
    const stsd = childBox(buffer, stbl, 'stsd')
    if (!sencBox) continue
    anySenc = true
    if (!stsd) throw corrupt()
    const records = parseSenc(buffer, sencBox, tencIvSize(buffer, stsd), sizes.length)
    const stsc = childBox(buffer, stbl, 'stsc')
    const co64 = childBox(buffer, stbl, 'co64')
    const stco = childBox(buffer, stbl, 'stco')
    let locations
    if (!sizes.length) locations = []
    else {
      if (!stsc || (!co64 && !stco)) throw corrupt()
      locations = sampleLocations(sizes, parseStsc(buffer, stsc), parseChunks(buffer, co64 || stco, Boolean(co64)))
    }
    for (let index = 0; index < locations.length; index++) decryptSample(buffer, locations[index], records[index], key)
    restoreFormat(buffer, stsd)
  }
  if (!anySenc) throw corrupt()
  return buffer
}
