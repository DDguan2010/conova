import { canAccountLogin } from './api'
import { platforms, providerOf } from '../server/platforms'
import { LyricsView } from './LyricsView'

export const MODES = [{ id: 'sequence', title: '顺序播放' }, { id: 'shuffle', title: '随机播放' }, { id: 'single', title: '单曲循环' }]

export function CenterView({ vm: v }) {
  const back = (target) => <button className="text-option back" onClick={() => v.openView(target)}>返回</button>
  const name = platforms[v.platform].name
  const bili = v.platform === 'bilibili'
  const inactive = ['expired', 'cancelled', 'failed'].includes(v.qrStatus)
  const qrHint = {
    scanned: '请在手机上确认', expired: '二维码已过期', cancelled: '已取消登录',
    verify: canAccountLogin ? '请完成汽水音乐安全验证' : '请在汽水音乐客户端完成验证',
    confirming: '正在验证账号', failed: '登录未完成'
  }[v.qrStatus]
  const hasLibrary = v.library.some(row => row.tracks.length)
  const accountList = (status = false) => Object.entries(platforms).map(([id, platform]) => {
    const profile = v.accounts[id]
    return <button key={id} className="text-option account-option" disabled={!v.ready || !!v.busy} onClick={() => v.chooseAccount(id)}>
      <span>{platform.name}</span>
      {status && <span className={profile && !profile.expired && !profile.offline ? '' : 'muted'}>{profile?.expired ? '已过期' : profile?.offline ? '未验证' : profile ? '已登录' : '未登录'}</span>}
    </button>
  })
  return <section className={`center-view view-${v.view}`} key={v.view} aria-label="设置" onPointerDown={(event) => event.stopPropagation()}>
    {v.view === 'welcome' && <div className="text-menu">{accountList()}</div>}

    {v.view === 'login' && <>
      {v.platform !== 'qq' && v.busy !== 'account' && <>
        {(v.qr || v.busy === 'qr') && <div className={`qr-code ${inactive ? 'expired' : ''}`}>
          {v.qr ? <img src={v.qr.image} alt={name + '登录二维码'} /> : <span className="loading-square" aria-label="正在获取二维码" />}
          {inactive && <button className="qr-refresh" onClick={() => v.generateQr()}>重新获取</button>}
        </div>}
        {v.qr && <p className="qr-state" role="status">{v.message || qrHint || (v.qr.scanner || name) + ' 扫码登录'}</p>}
        {!inactive && <button className="text-option" onClick={() => v.generateQr()} disabled={!!v.busy}>刷新二维码</button>}
      </>}
      {canAccountLogin && v.platform !== 'qishui' && <button className="text-option" onClick={() => v.accountLogin()} disabled={!!v.busy}>账号登录</button>}
      <button className="text-option back" disabled={v.busy === 'account'} onClick={() => v.cancelLogin()}>返回</button>
    </>}

    {v.view === 'lyrics' && v.track && <>
      <LyricsView key={v.track.id} track={v.track} player={v.player} />
      {v.player.preview && <span className="preview-state">试听</span>}
      {back('controls')}
    </>}

    {v.view === 'controls' && <div className="text-menu">
      <div className="mode-options">{MODES.map(({ id, title }) => <button key={id} className={`text-option ${v.mode === id ? 'selected' : ''}`} aria-pressed={v.mode === id} onClick={() => { v.setMode(id); v.openView(null) }}>{title}</button>)}</div>
      {v.track && providerOf(v.track) !== 'bilibili' && <button className="text-option" onClick={() => v.openView('lyrics')}>歌词</button>}
      <button className="text-option" onClick={() => { if (v.accounts[providerOf(v.collection)]) v.choosePlatform(providerOf(v.collection)); v.openView('manage') }}>管理专辑</button>
      <button className="text-option" onClick={() => v.openView('settings')}>设置</button>
      {back(null)}
    </div>}

    {v.view === 'settings' && <div className="text-menu">
      <label className="setting-line"><span>音量</span><input type="range" aria-label="音量" min="0" max="1" step="0.01" value={v.player.volume} onChange={(event) => v.player.setVolume(Number(event.target.value))} style={{ '--progress': `${v.player.volume * 100}%` }} /></label>
      <button className="text-option setting-line" aria-pressed={v.autoSync} onClick={() => v.setAutoSync((value) => !value)}>自动同步<span className={`selection-mark ${v.autoSync ? 'checked' : ''}`} /></button>
      <button className="text-option" onClick={() => v.sync(false)} disabled={!!v.busy || v.demo}>{v.busy === 'sync' ? '正在刷新' : '刷新专辑'}</button>
      <button className="text-option" onClick={() => v.openView('account')}>账号</button>
      {back('controls')}
    </div>}

    {v.view === 'manage' && <>
      {!v.loggedIn || v.demo ? <div className="text-menu">{accountList()}</div> : <>
        {Object.keys(v.accounts).length > 1 && <div className="platform-tabs">
          {Object.keys(v.accounts).map(id => <button key={id} className="text-option" aria-pressed={id === v.platform}
            disabled={!!v.busy} onClick={() => v.choosePlatform(id)}>{platforms[id].name}</button>)}
        </div>}
        <div className="source-tabs">
          <button className={`text-option ${v.sourceTab === 'owned' ? 'selected' : ''}`} onClick={() => v.setSourceTab('owned')}>{bili ? '我的收藏夹' : '我的歌单'}</button>
          <button className={`text-option ${v.sourceTab === 'followed' ? 'selected' : ''}`} onClick={() => v.setSourceTab('followed')}>{bili ? '我追的合集/收藏夹' : '收藏的歌单'}</button>
        </div>
        <div className="source-list scroll-area">
          {v.sourceLoading ? <span className="status-text">正在读取</span> : v.sources[v.sourceTab].length ? v.sources[v.sourceTab].map((source) => {
            const added = v.library.some((item) => item.id === source.id)
            return <button className="text-option source-item" key={source.id} disabled={!!v.busy} aria-pressed={added} onClick={() => v.toggleSource(source)}><span>{source.title}</span><span className={`selection-mark ${added ? 'checked' : ''} ${v.busy === source.id ? 'working' : ''}`} /></button>
          }) : <span className="status-text">暂无收藏</span>}
        </div>
        <button className="text-option" onClick={v.loadSources} disabled={!!v.busy || v.sourceLoading}>刷新列表</button>
        <button className="text-option" onClick={() => v.openView('account')}>账号</button>
      </>}
      {hasLibrary && back(null)}
    </>}

    {v.view === 'account' && <div className="text-menu">
      {accountList(true)}
      {v.demo && <button className="text-option" onClick={v.logout} disabled={!!v.busy}>退出体验</button>}
      {back(hasLibrary ? 'settings' : 'manage')}
    </div>}

    {v.view === 'profile' && <div className="text-menu">
      <span className="account-name">{[v.accounts[v.platform]?.name || name, v.accounts[v.platform]?.membership].filter(Boolean).join(' · ')}</span>
      <button className="text-option" onClick={() => v.openView('manage')}>管理专辑</button>
      <button className="text-option" disabled={!!v.busy} onClick={() => v.platform === 'qq' ? v.accountLogin() : v.generateQr()}>重新登录</button>
      <button className="text-option" onClick={v.logout} disabled={!!v.busy}>退出登录</button>
      {back('account')}
    </div>}

    {v.view === 'error' && <>
      <p className="inline-message" role="status">{v.message}</p>
      <div className="text-menu"><button className="text-option" onClick={() => { v.openView(null); v.player.load(v.track, true) }} disabled={!v.track}>重试</button><button className="text-option" onClick={() => v.advance(1, { autoplay: true })}>下一首</button>{back(v.library.length ? null : 'welcome')}</div>
    </>}

    {v.message && v.view !== 'error' && !(v.view === 'login' && v.qr) && <p className="inline-message" role="status">{v.message}</p>}
  </section>
}
