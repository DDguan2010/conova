// Runs only in the dedicated Qishui WebView, with no Conova or Node bridge.
(() => {
  const origin = 'https://api.qishui.com'
  if (location.origin !== origin) return
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const sdk = 'https://lf-headquarters-speed.yhgfb-cn-static.com/obj/rc-client-security/web/glue/1.0.0.36/sdk-glue.js'

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script')
      const timer = setTimeout(reject, 15000)
      script.charset = 'utf-8'
      script.crossOrigin = 'anonymous'
      script.src = src
      script.onload = () => { clearTimeout(timer); resolve() }
      script.onerror = () => { clearTimeout(timer); reject() }
      document.head.appendChild(script)
    })
  }

  async function prepare() {
    document.head.replaceChildren()
    document.body.replaceChildren()
    document.title = '汽水音乐'
    const viewport = document.createElement('meta')
    viewport.name = 'viewport'
    viewport.content = 'width=device-width, initial-scale=1'
    document.head.appendChild(viewport)
    await loadScript(sdk)
    window._SdkGlueInit({ self: { aid: 386088, pageId: 24554 }, bdms: { aid: 386088, paths: ['/passport'] } })
    const until = Date.now() + 15000
    while (typeof window.bdms?.init !== 'function' || window._SdkGlueLoadingMap?.bdms) {
      if (Date.now() > until) throw new Error()
      await wait(100)
    }
    const device = { aid: 386088, service: 'api.qishui.com', host: origin, unionHost: '', union: false, needFid: false, fid: '' }
    const setup = async (path, params) => {
      const response = await fetch('/ttwid/' + path + '/', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...device, ...params }),
        credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(15000)
      })
      return response.json()
    }
    const check = await setup('check', { migrate_priority: 0 })
    if (Number(check.status_code) > 1001) {
      const registered = await setup('register', { migrate_info: check.migrate_info })
      if (Number(registered.status_code) !== 0) throw new Error()
    }
  }

  // Only the platform's own UI handles SMS and other second factors. Keep
  // the challenge, answers and resume parameters inside the temporary page.
  const verificationHosts = new Set([
    'auth.zijieapi.com', 'lf-ucenter-web.yhgfb-cn-static.com', 'lf-rc1.yhgfb-cn-static.com', 'lf-headquarters-speed.yhgfb-cn-static.com',
    'lf-luna.qishui.com', 'lf-cdn-tos.bytescm.com', 'lf3-cdn-tos.bytescm.com', 'lf6-cdn-tos.bytescm.com'
  ])
  const pending = { status: 200, data: { data: { error_code: 2046 } }, verifying: true }
  const cancelled = { status: 200, data: { data: { status: 'cancelled' } } }
  const unavailable = reason => ({ status: 200, data: { data: { status: 'verify_failed', reason } } })
  let verification

  async function verify(input, decision) {
    const url = new URL(input.address)
    const did = url.searchParams.get('did'), iid = url.searchParams.get('iid')
    const portrait = input.headers['x-tt-passport-verify-portrait']
    const params = { aid: 386088, did, iid }
    const state = verification = { result: pending }
    const timer = setTimeout(() => finish(false), 240000)
    let settled = false
    async function finish(ok, extra, fp) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!ok) { state.result = cancelled; return }
      try {
        const form = new URLSearchParams(input.body)
        if (typeof extra === 'string') {
          try { extra = JSON.parse(extra) } catch { extra = Object.fromEntries(new URLSearchParams(extra)) }
        }
        for (const [name, value] of Object.entries(extra || {})) {
          if (!form.has(name) && value != null) form.set(name, typeof value === 'object' ? JSON.stringify(value) : String(value))
        }
        url.searchParams.set('isResend', 'true')
        if (fp) { url.searchParams.set('fp', fp); url.searchParams.set('verifyFp', fp) }
        state.result = await request({ ...input, address: url.href, body: form.toString() }, true)
      } catch { state.result = unavailable('resume') }
    }

    let phase = 'source'
    try {
      if (decision.url) {
        const entry = new URL(decision.url)
        if (entry.protocol !== 'https:' || entry.username || entry.password || entry.port || !verificationHosts.has(entry.hostname))
          throw new Error()
        entry.searchParams.set('aid', '386088')
        for (const key of ['verify_reason', 'verify_scene']) entry.searchParams.set(key, decision.event_params?.[key] || '')
        window.ucSecondVerifyReact = window.React
        window.ucSecondVerifyReactDom = window.ReactDOM
        window.$$account_verify_portrait_id = portrait
        phase = 'download'
        await loadScript(entry.href)
        if (settled) return
        phase = 'component'
        window.ucWebSecondVerify({
          ...decision, ...params, fun: 'verify', verify_portrait_id: portrait, uc_account_verify_version: '1.0.29',
          generalParams: { device_id: did, install_id: iid, did, iid, device_platform: 'PC', version_code: url.searchParams.get('version_code') },
          newSecondVerifyWebOptions: { host: origin, verifyAppName: '汽水音乐' },
          monitorTime: { startTime: Date.now(), scriptLoadStartTime: 0, scriptLoadEndTime: Date.now(), renderStartTime: Date.now() },
          verifyFinishCallback: result => finish(result?.status === true, decision.biz_params)
        })
      } else {
        const raw = decision.verify_center_decision_conf || decision.verify_center_secondary_decision_conf
        const config = typeof raw === 'string' ? JSON.parse(raw) : raw
        if (![10000, 20000].includes(Number(config?.code))) throw new Error()
        phase = 'download'
        await loadScript('https://lf-rc1.yhgfb-cn-static.com/obj/rc-client-security/secsdk-captcha/2.28.11/captcha.js')
        if (settled) return
        phase = 'component'
        const sdk = window.verifySDK
        const extra = { sms_code_key: decision.sms_code_key }
        sdk.initVerifyOptions({ commonOptions: params, captchaOptions: { lang: 'zh', showMode: 'mask', region: 'cn' },
          secondVerifyWebOptions: { host: origin, verifyAppName: '汽水音乐' } })
        sdk.autoRender({ verify_data: config,
          captchaOptions: { successCb: () => finish(true, extra, sdk.getCaptchaWebId?.()), closeCb: () => finish(false) },
          secondVerifyWebOptions: { scene: '4', callBack: () => finish(true, extra), closeCallBack: () => finish(false) }
        })
      }
    } catch { clearTimeout(timer); state.result = unavailable(phase) }
  }

  async function request(input, resumed = false) {
    const { address, headers, body, exchange } = input
    const url = new URL(address)
    if (url.origin !== origin || url.username || url.password) throw new Error()
    if (!exchange) {
      if (!/^\/passport\/web\/(get_qrcode|check_qrconnect)\/$/.test(url.pathname)) throw new Error()
      url.searchParams.set('request_host', encodeURIComponent(origin))
      url.searchParams.set('p_zt', window.$SECURE_VERSION || '0')
      url.searchParams.set('p_bd', window._sdkGlueVersionMap?.bdmsVersion || '0')
      document.cookie = 'biz_trace_id=' + url.searchParams.get('biz_trace_id') + ';Path=/;Secure;SameSite=Lax'
      const csrf = document.cookie.match(/(?:^|;\s*)passport_csrf_token(?:_default)?=([^;]+)/)?.[1]
      if (csrf) headers['x-tt-passport-csrf-token'] = csrf
    }
    const response = await fetch(url.href, {
      credentials: 'include', redirect: exchange ? 'manual' : 'error', headers,
      method: body ? 'POST' : 'GET', body, signal: AbortSignal.timeout(18000)
    })
    const status = response.type === 'opaqueredirect' ? 302 : response.status
    const data = exchange || !response.ok ? {} : await response.json()
    const decision = data.data || {}
    const challenge = [decision, data].find(item => item.verify_center_decision_conf || item.verify_center_secondary_decision_conf ||
      (item.url && (Number(decision.error_code || data.error_code) === 2046 || item.account_flow === 'verify')))
    if (body && challenge) {
      if (resumed) return unavailable('repeat')
      void verify(input, challenge)
      return verification.result
    }
    if (body && Number(decision.error_code || data.error_code) === 2046) return unavailable('source')
    return { status, date: response.headers.get('date'), data }
  }

  let ready
  window.conovaPassport = async input => {
    if (!ready) ready = prepare()
    await ready
    if (verification) {
      const { result } = verification
      if (result !== pending) verification = null
      return result
    }
    return request(input)
  }
})()
