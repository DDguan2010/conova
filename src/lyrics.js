const textOf = text => text.replace(/<\d+,\d+,\d+>|\(\d+,\d+,\d+\)|<\d+:\d+(?:\.\d+)?>/g, '')
  .replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&#39;', "'").replaceAll('&quot;', '"').trim()

export function parseLyrics(content) {
  if (typeof content !== 'string' || !content.trim()) return []
  const lines = [], plain = []
  const offset = Number(content.match(/\[offset:([+-]?\d+)\]/i)?.[1] || 0)
  for (const row of content.split(/\r?\n/)) {
    const words = row.match(/^\s*\[(\d+),\d+\](.*)$/)
    if (words) {
      const text = textOf(words[2])
      if (text) lines.push({ time: Number(words[1]) - offset, text })
      continue
    }
    const stamps = [...row.matchAll(/\[(\d+):(\d{1,2})(?:[.:](\d+))?\]/g)]
    const text = textOf(row.replace(/\[[^\]]+\]/g, ''))
    if (!text) continue
    if (!stamps.length) plain.push({ text, time: null })
    for (const [, minutes, seconds, decimal] of stamps) {
      const time = (Number(minutes) * 60 + Number(seconds)) * 1000 + Number((decimal || '').padEnd(3, '0').slice(0, 3))
      lines.push({ time: time - offset, text })
    }
  }
  if (!lines.length) return plain
  const result = []
  for (const line of lines.sort((a, b) => a.time - b.time)) {
    const prev = result.at(-1)
    if (prev?.time === line.time) {
      if (line.text !== prev.text) prev.text += '\n' + line.text
    } else result.push(line)
  }
  return result
}

export function lyricIndex(lines, seconds) {
  if (lines[0]?.time == null) return -1
  let start = 0, end = lines.length
  while (start < end) {
    const mid = (start + end) >> 1
    if (lines[mid].time <= Math.round(seconds * 1000)) start = mid + 1
    else end = mid
  }
  return start - 1
}
