import { useCallback, useEffect, useRef, useState } from 'react'
import { api, accountLogin as nativeLogin } from './api'
import { providerOf } from '../server/platforms'

const blank = { owned: [], followed: [] }
const path = (url, id) => id === 'bilibili' ? url : url + '?provider=' + id
const qrPath = (url, id, qr) => path(url, id) + (qr?.attempt ? (id === 'bilibili' ? '?' : '&') + 'attempt=' + encodeURIComponent(qr.attempt) : '')

export function useAccounts({ view, openView, demo, setDemo, setLibrary, setSelection, state, setMessage, setBusy }) {
  const [accounts, setAccounts] = useState({})
  const [platform, setPlatform] = useState('bilibili')
  const [qr, setQr] = useState(null), [qrStatus, setQrStatus] = useState('waiting')
  const [sources, setSources] = useState(blank), [sourceTab, setSourceTab] = useState('owned')
  const [sourceLoading, setSourceLoading] = useState(false)
  const attempt = useRef(0), sourceVersion = useRef(0)
  const returnTo = useRef('welcome')
  const connected = Object.keys(accounts).join(',')
  const viewingAccount = view === 'account' || view === 'profile'
  useEffect(() => {
    if (!viewingAccount || !connected) return
    const controller = new AbortController()
    for (const id of connected.split(',')) {
      const update = patch => {
        if (controller.signal.aborted) return
        setAccounts(items => items[id] ? { ...items, [id]: { ...items[id], ...patch } } : items)
      }
      api(path('/account/status', id), { signal: controller.signal })
        .then(({ user }) => update({ ...user, expired: false, offline: false }))
        .catch(error => update(error.status === 401 ? { expired: true } : { offline: true }))
    }
    return () => controller.abort()
  }, [viewingAccount, connected])

  const restore = useCallback((session, preferred) => {
    const linked = session.accounts || (session.user ? { bilibili: session.user } : {})
    const id = Object.hasOwn(linked, preferred) ? preferred : Object.keys(linked)[0]
    setAccounts(linked)
    setLibrary(session.library)
    setPlatform(id || 'bilibili')
    setSourceTab('owned')
    setSources(blank)
    return id
  }, [setLibrary])

  const loadSources = useCallback(async () => {
    const version = ++sourceVersion.current
    setSourceLoading(true)
    setMessage('')
    try {
      const result = await api(path('/sources', platform))
      if (version !== sourceVersion.current) return
      setSources(result)
      setMessage(result.warning || '')
    } catch (error) {
      if (version !== sourceVersion.current) return
      setMessage(error.message)
      if (error.status === 401) setAccounts(items => ({ ...items, [platform]: { ...items[platform], expired: true } }))
    } finally { if (version === sourceVersion.current) setSourceLoading(false) }
  }, [platform, setMessage])

  useEffect(() => {
    if (view !== 'manage' || !accounts[platform] || demo) return
    setSources(blank)
    loadSources()
    return () => { sourceVersion.current++ }
  }, [view, platform, demo, loadSources, !!accounts[platform]])

  function choosePlatform(id) {
    setMessage('')
    setSources(blank)
    setPlatform(id)
    setSourceTab('owned')
  }

  const finish = useCallback(async (id, version) => {
    const session = await api('/session')
    if (version !== attempt.current) return
    const current = state.current
    if (current.demo || (current.collection && !session.library.some(row => row.id === current.collection.id))) {
      current.player.stop()
      setSelection({ collectionId: null, trackId: null })
    }
    restore(session, id)
    setQr(null)
    setDemo(false)
    setMessage('')
    current.openView('manage')
  }, [restore, state, setSelection, setDemo, setMessage])

  async function generateQr(id = platform) {
    const version = ++attempt.current
    openView('login')
    setQr(null)
    setQrStatus('waiting')
    setBusy('qr')
    try {
      if (demo) await api('/session')
      if (version !== attempt.current) return
      const result = await api(path('/auth/qr', id), { method: 'POST' })
      if (version === attempt.current) setQr(result)
      else if (result.attempt) api(qrPath('/auth/qr', id, result), { method: 'DELETE' }).catch(() => {})
    } catch (error) { if (version === attempt.current) setMessage(error.message) }
    finally { if (version === attempt.current) setBusy('') }
  }

  useEffect(() => {
    if (view !== 'login' || !qr) return
    const version = attempt.current
    let cancelled = false, timer, failures = 0, confirmed = false
    async function poll() {
      let delay = qr.retryAfter || 2500
      try {
        const result = confirmed ? { status: 'success' } : await api(qrPath('/auth/qr/status', platform, qr))
        if (cancelled || version !== attempt.current) return
        if (result.status === 'success') {
          confirmed = true
          setQrStatus('confirming')
          await finish(platform, version)
          return
        }
        failures = 0
        setQrStatus(result.status)
        setMessage(result.message || '')
        if (['expired', 'cancelled', 'failed'].includes(result.status)) return
        delay = result.retryAfter || delay
      } catch (error) {
        if (cancelled || version !== attempt.current) return
        setMessage(error.message)
        if (++failures >= 4) { setQrStatus('failed'); return }
        delay = Math.min(30000, delay * 2 ** failures)
      }
      if (!cancelled) timer = setTimeout(poll, delay)
    }
    timer = setTimeout(poll, qr.retryAfter || 2000)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [view, platform, qr, finish, setMessage])

  function cancelLogin(id = platform) {
    attempt.current++
    setBusy('')
    setQr(null)
    if (id !== 'qq') api(qrPath('/auth/qr', id, qr), { method: 'DELETE' }).catch(() => {})
    if (!accounts[id]) choosePlatform(Object.keys(accounts)[0] || 'bilibili')
    openView(returnTo.current)
  }

  async function accountLogin(id = platform) {
    const version = ++attempt.current
    if (qr) api(qrPath('/auth/qr', id, qr), { method: 'DELETE' }).catch(() => {})
    setBusy('account')
    setQr(null)
    openView('login')
    try {
      if (demo) await api('/session')
      if (version !== attempt.current) return
      const result = await nativeLogin(id)
      if (version !== attempt.current) return
      if (result.error) throw new Error(result.error)
      if (result.cancelled) { cancelLogin(id); return }
      await finish(id, version)
    } catch (error) { if (version === attempt.current) setMessage(error.message) }
    finally { if (version === attempt.current) setBusy('') }
  }

  function chooseAccount(id) {
    choosePlatform(id)
    returnTo.current = view
    if (accounts[id]) openView('profile')
    else if (id === 'qq') accountLogin(id)
    else generateQr(id)
  }

  async function logout() {
    setBusy('logout')
    try {
      if (demo) {
        state.current.player.stop()
        setDemo(false)
        setAccounts({})
        setLibrary([])
        openView('welcome')
        return
      }
      const current = state.current
      const affected = providerOf(current.collection) === platform
      await api(path('/auth/logout', platform), { method: 'POST' })
      if (affected) {
        current.player.stop()
        setSelection({ collectionId: null, trackId: null })
      }
      const id = restore(await api('/session'))
      openView(id ? 'account' : 'welcome')
      await window.conova?.clearLogin?.(platform)
    } catch (error) { setMessage(error.message) }
    finally { setBusy('') }
  }

  return { accounts, platform, chooseAccount, choosePlatform, qr, qrStatus, generateQr, accountLogin, cancelLogin, logout,
    restore, sources, sourceTab, setSourceTab, sourceLoading, loadSources, loggedIn: Object.keys(accounts).length > 0 }
}
