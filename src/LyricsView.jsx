import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { trackPath } from '../server/platforms'
import { api } from './api'
import { lyricIndex, parseLyrics } from './lyrics'

export function LyricsView({ track, player }) {
  const [lines, setLines] = useState([]), [status, setStatus] = useState('正在读取')
  const list = useRef(null), manual = useRef(0), index = useRef(-1)
  const offset = player.offset || 0
  const active = lyricIndex(lines, player.position + offset)
  index.current = active

  useEffect(() => {
    const controller = new AbortController()
    api('/lyrics/' + trackPath(track), { signal: controller.signal }).then(({ content }) => {
      if (controller.signal.aborted) return
      const result = parseLyrics(content)
      setLines(result)
      setStatus(result.length ? '' : '暂无歌词')
    }).catch(error => { if (!controller.signal.aborted) setStatus(error.message) })
    return () => { controller.abort(); clearTimeout(manual.current) }
  }, [track.id])

  const center = useCallback((animate = true) => {
    const node = list.current
    const line = node?.children[Math.max(index.current, 0)]
    if (!line || manual.current) return
    const top = line.offsetTop + (line.offsetHeight - node.clientHeight) / 2
    node.scrollTo({ top, behavior: animate && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant' })
  }, [])
  useLayoutEffect(() => {
    if (status) return
    const observer = new ResizeObserver(() => center(false))
    observer.observe(list.current)
    return () => observer.disconnect()
  }, [status, center])
  useLayoutEffect(() => { center() }, [active, center, lines])
  function browse() {
    clearTimeout(manual.current)
    manual.current = setTimeout(() => { manual.current = 0; center() }, 3600)
  }
  async function jump(time) {
    clearTimeout(manual.current)
    manual.current = 0
    if (player.loading) return
    const info = player.audio.current?.getAttribute('src') ? player : await player.load(track, true)
    if (!list.current || !info) return
    const target = time / 1000 - (info.offset || 0)
    if (info.preview && (target < 0 || target >= info.duration)) return
    player.seek(Math.max(0, target))
  }
  if (status) return <div className="status-text" role="status">{status}</div>
  return <div ref={list} className="lyric-list" aria-label="歌词" onWheel={browse} onPointerDown={browse} onTouchMove={browse}>
    {lines.map(({ text, time }, i) => {
      if (time === null) return <div className="lyric-line plain" key={i}>{text}</div>
      const outside = player.preview && (time < offset * 1000 || time >= (offset + player.duration) * 1000)
      return <button className="lyric-line" key={i} disabled={outside} aria-current={active === i ? 'true' : undefined} onClick={() => jump(time)}>{text}</button>
    })}
  </div>
}
