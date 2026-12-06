import { coverUrl } from './api'
import { Waveform } from './Waveform'
import { CenterView } from './CenterView'
import { scatterPosition } from './motion'
import { useTileMotion } from './useTileMotion'
import { SeekBar } from './SeekBar'
import { gridSteps, gridTiles } from './gridLayout'
import { useGridGestures } from './useGridGestures'

export function MusicCanvas({ scene, sceneSize, vm }) {
  const { player, view, mode, select, track, openView } = vm
  const steps = gridSteps(sceneSize.width, sceneSize.height)
  const { level, pan, handlers, suppressClick } = useGridGestures(scene, steps, vm)
  const overview = !view && level > 0
  const step = steps[overview ? level : 0], tileSize = steps[0]
  const scattered = Boolean(view) || (mode === 'single' && !overview)
  const tiles = gridTiles(vm, step, sceneSize, overview, pan)
  const targets = tiles.map((tile) => {
    const position = scattered && !(mode === 'single' && !view && tile.active)
      ? scatterPosition(tile, sceneSize.width, sceneSize.height, tileSize)
      : { x: tile.x * step, y: tile.y * step }
    const scale = overview ? step / tileSize : tile.active && !view ? 1.27 : 1
    return { key: tile.key, ...position, scale }
  })
  const registerTile = useTileMotion(targets, scene)
  return <main className={`app ${player.playing ? 'playing' : 'paused'} ${scattered ? 'scattered' : ''} ${view ? 'has-view' : ''} ${mode === 'single' && !view ? 'single-mode' : ''}`}>
    <section className="album-scene" ref={scene} data-testid="album-scene" style={{ '--tile-size': `${tileSize}px` }} {...handlers}>
      <div className="tile-layer" aria-hidden={Boolean(view)} inert={view ? true : undefined}>
        {tiles.map((tile, index) => {
          const { x, y } = targets[index]
          return <div ref={registerTile(tile.key)} className={`tile ${tile.active ? 'active' : ''} ${tile.placeholder ? 'placeholder' : ''}`} key={tile.key} style={{ '--x': `${x}px`, '--y': `${y}px`, '--tone': `${68 + Math.abs(tile.x * 13 + tile.y * 7) % 5 * 17}` }}>
            <button className="cover" data-testid={tile.active ? 'current-cover' : undefined} disabled={tile.placeholder} tabIndex={view ? -1 : 0} aria-label={tile.track ? `${tile.track.title}，${tile.track.artist}${tile.active ? '，点击播放或暂停，长按打开设置' : ''}` : undefined} aria-pressed={tile.active ? player.playing : undefined} onContextMenu={(event) => { event.preventDefault(); if (!tile.placeholder && event.nativeEvent.pointerType !== 'touch') openView('controls') }} onClick={(event) => {
              if (event.detail && suppressClick.current) return
              if (tile.active) player.toggle(track)
              else select(tile.row, tile.column, true)
            }}>
              {tile.track?.cover && <img src={coverUrl(tile.track.cover)} alt="" draggable="false" loading={tile.active ? 'eager' : 'lazy'} onError={(event) => { event.currentTarget.style.opacity = '0' }} />}
            </button>
            {tile.active && <div className="cover-audio" style={{ '--cover-art': `url("${coverUrl(tile.track.cover)}")` }}>
              <Waveform player={player} cover={coverUrl(tile.track.cover)} />
              <SeekBar player={player} fallbackDuration={tile.track.duration} />
            </div>}
          </div>
        })}
      </div>
      {view && <CenterView vm={vm} />}
    </section>
  </main>
}
