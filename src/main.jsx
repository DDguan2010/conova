import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { api, native, updateNativeMedia, listenNativeMedia } from './api'
import { demoLibrary } from './demo'
import { usePlayer } from './usePlayer'
import { MusicCanvas } from './MusicCanvas'
import { useAccounts } from './useAccounts'
import { providerOf } from '../server/platforms'
import './styles.css'

const saved = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback } catch { return fallback } }

// Only called from bootstrap. Resuming, syncing and restoring another account
// must keep the current radio queue and its playback position.
async function refreshRadios(session) {
  const refreshed = new Set()
  session.library = await Promise.all(session.library.map(async row => {
    if (row.kind !== 'radio' || !session.accounts?.[providerOf(row)]) return row
    try {
      const next = await api('/library/radio/refresh', { method: 'POST', body: { id: row.id } })
      if (next?.id !== row.id || !next.tracks?.length) return row
      refreshed.add(row.id)
      return next
    } catch { return row }
  }))
  return refreshed
}

function App() {
  const [library, setLibrary] = useState([]), [demo, setDemo] = useState(false), [ready, setReady] = useState(false)
  const [view, setView] = useState('loading'), [selection, setSelection] = useState(() => saved('conova.selection', { collectionId: null, trackId: null }))
  const [mode, setMode] = useState(() => saved('conova.mode', 'sequence'))
  const [busy, setBusy] = useState(''), [message, setMessage] = useState('')
  const radioRequests = useRef(new Map())
  const skipped = useRef(0)
  const [autoSync, setAutoSync] = useState(() => saved('conova.autosync', true)), [sceneSize, setSceneSize] = useState({ width: 1400, height: 590 })
  const scene = useRef(null), rowPositions = useRef({}), history = useRef([]), syncLock = useRef(false), alive = useRef(true), state = useRef({})
  const collectionIndex = Math.max(0, library.findIndex((item) => item.id === selection.collectionId)), collection = library[collectionIndex]
  const trackIndex = Math.max(0, collection?.tracks.findIndex((item) => item.id === selection.trackId) ?? 0), track = collection?.tracks[trackIndex]
  const player = usePlayer({
    onEnd: () => state.current.advance(1, { ended: true, autoplay: true }),
    onError: (error, unavailable) => {
      const current = state.current
      if (unavailable && current.collection?.kind === 'radio' && current.mode !== 'single' && skipped.current < 4) {
        skipped.current++
        current.advance(1, { autoplay: true })
        return
      }
      skipped.current = 0
      setMessage(error)
      setView('error')
    }
  })
  useEffect(() => { if (player.playing) skipped.current = 0 }, [player.playing])
  state.current = { library, selection, collection, collectionIndex, trackIndex, track, player, view, mode, demo }

  const openView = (next) => { setMessage(''); setView(next) }
  const account = useAccounts({ view, openView, setLibrary, setSelection, state, demo, setDemo, setBusy, setMessage })
  const { restore, loggedIn } = account
  state.current.openView = openView
  const bootstrap = useCallback(async () => {
    setMessage('')
    if (new URLSearchParams(location.search).has('demo')) {
      setDemo(true); setLibrary(demoLibrary); setSelection({ collectionId: demoLibrary[0].id, trackId: demoLibrary[0].tracks[3].id }); setView(null); setReady(true)
      return
    }
    try {
      const session = await api('/session')
      if (!alive.current) return
      const refreshed = await refreshRadios(session)
      if (!alive.current) return
      if (refreshed.size) setSelection(previous => {
        const current = session.library.find(item => item.id === previous.collectionId) || session.library[0]
        return refreshed.has(current?.id) ? { collectionId: current.id, trackId: current.tracks[0].id } : previous
      })
      const linked = restore(session)
      setView(session.library.some(row => row.tracks.length) ? null : linked ? 'manage' : 'welcome')
    } catch (error) { if (alive.current) { setMessage(error.message); setView('welcome') } }
    finally { if (alive.current) setReady(true) }
  }, [restore])
  useEffect(() => { alive.current = true; bootstrap(); return () => { alive.current = false } }, [bootstrap])
  useEffect(() => { localStorage.setItem('conova.selection', JSON.stringify(selection)) }, [selection])
  useEffect(() => { localStorage.setItem('conova.mode', JSON.stringify(mode)) }, [mode])
  useEffect(() => { localStorage.setItem('conova.autosync', JSON.stringify(autoSync)) }, [autoSync])
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSceneSize({ width: entry.contentRect.width, height: entry.contentRect.height }))
    observer.observe(scene.current)
    return () => observer.disconnect()
  }, [])

  const select = useCallback((row, column, autoplay = true, addHistory = true, updated) => {
    const item = updated || state.current.library[row], song = item?.tracks[column]
    if (!item) return
    if (song?.unavailable) { setMessage('这个视频已经失效，选择其他封面继续听。'); setView('error'); return }
    if (addHistory && state.current.track) {
      history.current.push({ collectionId: state.current.collection.id, trackId: state.current.track.id })
      if (history.current.length > 100) history.current.shift()
    }
    rowPositions.current[item.id] = column
    setSelection({ collectionId: item.id, trackId: song?.id || null })
    const view = state.current.view
    if (!view || view === 'error' || (view === 'lyrics' && providerOf(song) === 'bilibili')) { setView(null); setMessage('') }
    if (song) player.load(song, autoplay); else player.stop()
  }, [player.load, player.stop])
  const more = useCallback((source) => {
    const pending = radioRequests.current
    if (pending.has(source.id)) return pending.get(source.id)
    const request = api('/library/more', { method: 'POST', body: { id: source.id, tail: source.tracks.at(-1)?.id } })
      .then(row => {
        setLibrary(items => items.map(item => item === source ? row : item))
        return row
      }).finally(() => pending.delete(source.id))
    pending.set(source.id, request)
    return request
  }, [])
  useEffect(() => {
    if (collection?.kind === 'radio' && trackIndex >= collection.tracks.length - 5 && mode !== 'single' && !['manage', 'login'].includes(view)) {
      more(collection).catch(() => {}) // Retry with visible feedback only at the end.
    }
  }, [collection?.id, collection?.tracks.at(-1)?.id, trackIndex, mode, more, view])
  const advance = useCallback((direction, { ended = false, autoplay } = {}) => {
    const current = state.current, songs = current.collection?.tracks || []
    if (!songs.length) return
    if (direction < 0 && current.mode === 'shuffle') {
      let last
      while ((last = history.current.pop())) {
        const row = current.library.findIndex((item) => item.id === last.collectionId), column = current.library[row]?.tracks.findIndex((item) => item.id === last.trackId)
        if (row >= 0 && column >= 0) { select(row, column, autoplay ?? (current.player.playing || current.player.loading), false); return }
      }
    }
    const radio = current.collection.kind === 'radio'
    if (radio && direction > 0 && current.trackIndex === songs.length - 1 && !(ended && current.mode === 'single')) {
      more(current.collection).then(row => {
        const latest = state.current
        if (latest.collection?.id !== row.id || latest.track?.id !== current.track.id) return
        const next = row.tracks.findIndex(item => item.id === current.track.id) + 1
        if (next > 0 && next < row.tracks.length) select(latest.collectionIndex, next, autoplay ?? latest.player.playing, true, row)
      }).catch(error => {
        if (state.current.track?.id === current.track.id) { setMessage(error.message); setView('error') }
      })
      return
    }
    let index = current.trackIndex
    if (current.mode !== 'single' || !ended) {
      if (!radio && current.mode === 'shuffle' && songs.length > 1) index = (index + 1 + Math.floor(Math.random() * (songs.length - 1))) % songs.length
      else index = (index + direction + songs.length) % songs.length
    }
    for (let count = 0; count < songs.length && songs[index]?.unavailable; count++) index = (index + direction + songs.length) % songs.length
    select(current.collectionIndex, index, autoplay ?? (current.player.playing || current.player.loading))
  }, [select, more])
  state.current.advance = advance
  state.current.cancelLogin = account.cancelLogin
  const changeCollection = useCallback((direction) => {
    const current = state.current
    if (!current.library.length) return
    const row = (current.collectionIndex + direction + current.library.length) % current.library.length
    select(row, Math.min(rowPositions.current[current.library[row].id] || 0, Math.max(0, current.library[row].tracks.length - 1)), current.player.playing || current.player.loading)
  }, [select])
  useEffect(() => {
    const handler = (event) => {
      if (event.target.closest('input, textarea, a, select')) return
      if (event.key === ' ' && event.target.closest('button')) return
      if (event.key === 'Escape') {
        if (state.current.view === 'login') state.current.cancelLogin()
        else if (state.current.library.length) setView(null)
        return
      }
      if (state.current.view) return
      if (['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', ' '].includes(event.key)) event.preventDefault()
      if (event.key === 'ArrowRight') advance(1)
      if (event.key === 'ArrowLeft') advance(-1)
      if (event.key === 'ArrowDown') changeCollection(1)
      if (event.key === 'ArrowUp') changeCollection(-1)
      if (event.key === ' ' && !event.target.closest('button')) state.current.player.toggle(state.current.track)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [advance, changeCollection])
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    const actions = { play: () => { if (!state.current.player.playing) state.current.player.toggle(state.current.track) }, pause: () => { if (state.current.player.playing) state.current.player.toggle(state.current.track) }, nexttrack: () => advance(1), previoustrack: () => advance(-1), seekto: (details) => state.current.player.seek(details.seekTime) }
    for (const [action, callback] of Object.entries(actions)) { try { navigator.mediaSession.setActionHandler(action, callback) } catch { /* Unsupported platform action. */ } }
    return () => { for (const action of Object.keys(actions)) { try { navigator.mediaSession.setActionHandler(action, null) } catch { /* Unsupported platform action. */ } } }
  }, [advance])
  useEffect(() => { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = player.playing ? 'playing' : 'paused' }, [player.playing])
  useEffect(() => {
    if (!native || !track || (!player.playing && !player.duration)) return
    updateNativeMedia({ title: track.title, artist: track.artist || '', duration: player.duration || track.duration || 0, position: player.position, playing: player.playing }).catch(() => {})
  }, [track?.id, track?.title, track?.artist, track?.duration, player.duration, player.playing])
  useEffect(() => {
    if (!native) return
    let listener, disposed = false
    listenNativeMedia((value) => {
      const action = value?.action
      if (action === 'play' && !state.current.player.playing) state.current.player.toggle(state.current.track)
      else if (action === 'pause' && state.current.player.playing) state.current.player.toggle(state.current.track)
      else if (action === 'nexttrack') state.current.advance(1, { autoplay: true })
      else if (action === 'previoustrack') state.current.advance(-1, { autoplay: true })
      else if (action === 'seekto') state.current.player.seek(Number(value.seekTime))
      else if (action === 'stop') state.current.player.stop()
    }).then((handle) => { if (disposed) handle?.remove?.(); else listener = handle })
    return () => { disposed = true; listener?.remove?.() }
  }, [native, advance])

  const sync = useCallback(async (silent = false) => {
    if (syncLock.current || state.current.demo || !state.current.library.length) return
    syncLock.current = true; setBusy('sync')
    try {
      const result = await api('/library/sync', { method: 'POST' })
      if (!alive.current) return
      const current = state.current
      const refreshed = result.library.find(row => row.id === current.collection?.id)
      if (refreshed && refreshed.kind !== 'radio' && current.track) {
        if (refreshed.tracks.some(item => item.id === current.track.id)) {
          setSelection({ collectionId: refreshed.id, trackId: current.track.id })
        } else {
          current.player.stop()
          setSelection({ collectionId: refreshed.id, trackId: refreshed.tracks[0]?.id || null })
        }
      }
      setLibrary(items => items.map(row => row.kind === 'radio' ? row : result.library.find(value => value.id === row.id) || row))
      const errors = result.results.filter((item) => !item.ok)
      if (errors.length && !silent) { setMessage(errors.map((item) => item.error).join('；')); setView('error') }
      else if (!silent) setMessage('所有专辑已同步。')
    } catch (error) { if (!silent && alive.current) setMessage(error.message) }
    finally { syncLock.current = false; if (alive.current) setBusy('') }
  }, [])
  useEffect(() => {
    if (!loggedIn || demo || !autoSync || !library.length) return
    const interval = setInterval(() => { if (document.visibilityState === 'visible') sync(true) }, 5 * 60000)
    const resume = () => {
      const oldest = Math.min(...state.current.library.filter(item => item.kind !== 'radio').map((item) => item.syncedAt || 0))
      if (document.visibilityState === 'visible' && Date.now() - oldest > 5 * 60000) sync(true)
    }
    document.addEventListener('visibilitychange', resume); resume()
    return () => { clearInterval(interval); document.removeEventListener('visibilitychange', resume) }
  }, [loggedIn, demo, autoSync, library.length, sync])
  const toggleSource = async (source) => {
    if (busy || syncLock.current) return
    setBusy(source.id); setMessage('')
    try {
      if (library.some((item) => item.id === source.id)) {
        await api(`/library/${encodeURIComponent(source.id)}`, { method: 'DELETE' })
        const next = state.current.library.filter((item) => item.id !== source.id); setLibrary(next)
        if (collection?.id === source.id) { player.stop(); setSelection({ collectionId: next[0]?.id || null, trackId: next[0]?.tracks[0]?.id || null }) }
      } else {
        const result = await api('/library', { method: 'POST', body: source })
        setLibrary((items) => [...items.filter((item) => item.id !== result.id), result])
        if (!library.length) setSelection({ collectionId: result.id, trackId: result.tracks[0]?.id || null })
      }
    } catch (error) { setMessage(error.message) }
    finally { setBusy('') }
  }
  const vm = { ...account, view, openView, library, collection, collectionIndex, track, trackIndex, changeCollection,
    demo, ready, busy, message, mode, setMode, toggleSource, autoSync, setAutoSync, sync, select, player, rowPositions, advance }

  return <MusicCanvas scene={scene} sceneSize={sceneSize} vm={vm} />
}
createRoot(document.getElementById('root')).render(<App />)
