import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { gridDestination, pinchLevel } from './gridLayout'

const origin = { x: 0, y: 0 }
const point = event => ({ x: event.clientX, y: event.clientY })
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)

export function useGridGestures(scene, steps, vm) {
  const [level, setLevel] = useState(0)
  const [pan, setPan] = useState(origin)
  const levelRef = useRef(0)
  const pointers = useRef(new Map())
  const gesture = useRef(null)
  const holdTimer = useRef(null)
  const suppressClick = useRef(false)
  const enabled = !vm.view && vm.library.length > 0

  function snap(next) {
    levelRef.current = next
    setLevel(next)
  }

  function clearDrag() {
    const node = scene.current
    if (node) {
      delete node.dataset.dragging
      node.style.removeProperty('--drag-x')
      node.style.removeProperty('--drag-y')
    }
    setPan(origin)
  }

  function reset() {
    clearTimeout(holdTimer.current)
    if (pointers.current.size) suppressClick.current = true
    pointers.current.clear()
    gesture.current = null
    clearDrag()
  }

  useLayoutEffect(() => {
    reset()
    if (!enabled) snap(0)
  }, [enabled, steps[0], steps[1]])
  useEffect(() => {
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('blur', reset)
      clearTimeout(holdTimer.current)
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    const node = scene.current
    let accumulated = 0, lastTime = 0
    const wheel = event => {
      if (!event.deltaY || pointers.current.size || event.target.closest('input')) return
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1
      const delta = event.deltaY * unit
      if (event.timeStamp - lastTime > 180 || Math.sign(delta) !== Math.sign(accumulated)) accumulated = 0
      lastTime = event.timeStamp
      accumulated += delta
      if (event.deltaMode !== 0 || Math.abs(accumulated) >= (event.ctrlKey ? 8 : 40)) {
        snap(Math.max(0, Math.min(steps.length - 1, levelRef.current + Math.sign(accumulated))))
        accumulated = 0
      }
    }
    node.addEventListener('wheel', wheel, { passive: false })
    return () => node.removeEventListener('wheel', wheel)
  }, [scene, enabled, steps.length])

  function down(event) {
    if (!enabled || event.button !== 0) return
    const points = pointers.current
    const cover = event.target.closest('button.cover')
    const here = point(event)
    points.set(event.pointerId, here)
    clearTimeout(holdTimer.current)
    if (points.size === 1) {
      suppressClick.current = false
      if (event.target.closest('input')) {
        gesture.current = { kind: 'seek' }
        return
      }
      gesture.current = { kind: 'press', start: here }
      // Keep a tap's click on its button. A drag captures the stable scene instead.
      const target = cover ?? scene.current
      target.setPointerCapture(event.pointerId)
      if (cover) holdTimer.current = setTimeout(() => {
        suppressClick.current = true
        vm.openView('controls')
      }, 560)
      return
    }
    suppressClick.current = true
    event.preventDefault()
    event.stopPropagation()
    for (const id of points.keys()) scene.current.setPointerCapture(id)
    clearDrag()
    if (points.size === 2) {
      gesture.current = { kind: 'pinch', span: Math.max(1, distance(...points.values())), size: steps[levelRef.current] }
    } else {
      gesture.current = { kind: 'consumed' }
    }
  }

  function move(event) {
    const points = pointers.current
    const action = gesture.current
    if (!action || !points.has(event.pointerId)) return
    const here = point(event)
    points.set(event.pointerId, here)
    if (action.kind === 'pinch') {
      const size = action.size * distance(...points.values()) / action.span
      snap(pinchLevel(steps, levelRef.current, size))
      return
    }
    if (action.kind === 'consumed' || action.kind === 'seek') return
    let dx = here.x - action.start.x, dy = here.y - action.start.y
    if (action.kind === 'press') {
      if (Math.hypot(dx, dy) <= 9) return
      clearTimeout(holdTimer.current)
      suppressClick.current = true
      scene.current.setPointerCapture(event.pointerId)
      action.kind = 'drag'
      action.horizontal = Math.abs(dx) > Math.abs(dy)
    }
    const size = steps[levelRef.current]
    if (levelRef.current) {
      const { offsetX, offsetY } = gridDestination(vm, -dx / size, -dy / size)
      dx = -offsetX * size
      dy = -offsetY * size
      const x = Math.round(offsetX), y = Math.round(offsetY)
      setPan(prev => prev.x === x && prev.y === y ? prev : { x, y })
    } else {
      dx = action.horizontal ? dx * 0.65 : 0
      dy = action.horizontal ? 0 : dy * 0.65
    }
    const node = scene.current
    node.dataset.dragging = 'true'
    node.style.setProperty('--drag-x', `${dx}px`)
    node.style.setProperty('--drag-y', `${dy}px`)
  }

  function end(event, cancelled = false) {
    if (!pointers.current.delete(event.pointerId)) return
    const action = gesture.current
    clearTimeout(holdTimer.current)
    // Lifting the first finger of a pinch must never turn the other into a tap.
    gesture.current = pointers.current.size ? { kind: 'consumed' } : null
    if (cancelled) suppressClick.current = true
    clearDrag()
    if (cancelled || !enabled || action?.kind !== 'drag') return
    const dx = event.clientX - action.start.x, dy = event.clientY - action.start.y
    if (levelRef.current) {
      const size = steps[levelRef.current]
      const dest = gridDestination(vm, -dx / size, -dy / size)
      if (dest.row !== vm.collectionIndex || dest.column !== vm.trackIndex)
        vm.select(dest.row, dest.column, vm.player.playing || vm.player.loading)
    } else if (Math.max(Math.abs(dx), Math.abs(dy)) >= 40) {
      if (Math.abs(dx) > Math.abs(dy) * 1.15) vm.advance(dx < 0 ? 1 : -1)
      else vm.changeCollection(dy < 0 ? 1 : -1)
    }
  }

  return {
    level, pan, suppressClick,
    handlers: {
      onPointerDownCapture: down, onPointerMove: move, onPointerUp: end,
      onPointerCancel: event => end(event, true),
      onLostPointerCapture: event => {
        // Ignore the intentional transfer from the cover to the canvas.
        if (!scene.current.hasPointerCapture(event.pointerId)) end(event, true)
      },
    },
  }
}
