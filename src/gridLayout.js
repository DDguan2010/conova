const clamp = (value, min, max) => Math.max(min, Math.min(value, max))

export function gridSteps(width, height) {
  const focus = width < 650 ? Math.max(150, width / 2.25)
    : clamp(Math.max(width / 4.8, height / 3.2), 185, 320)
  // An odd column count leaves a complete cover at the center of each row.
  const minColumns = Math.ceil(width / focus + 0.5)
  const first = minColumns % 2 === 0 ? minColumns + 1 : minColumns
  return [focus, ...[first, first + 2, first + 4].map(columns => width / columns)]
}

export function pinchLevel(steps, current, size) {
  // Different thresholds in either direction prevent jitter at a boundary.
  while (current + 1 < steps.length && size < Math.sqrt(steps[current] * steps[current + 1]) * 0.97) current++
  while (current > 0 && size > Math.sqrt(steps[current] * steps[current - 1]) * 1.03) current--
  return current
}

function rowCenter(vm, row) {
  if (row === vm.collectionIndex) return vm.trackIndex
  const item = vm.library[row]
  return clamp(vm.rowPositions.current[item.id] ?? vm.trackIndex, 0, Math.max(0, item.tracks.length - 1))
}

export function gridDestination(vm, x, y) {
  const offsetY = clamp(y, -vm.collectionIndex, vm.library.length - 1 - vm.collectionIndex)
  const row = vm.collectionIndex + Math.round(offsetY)
  const center = rowCenter(vm, row)
  const offsetX = clamp(x, -center, Math.max(0, vm.library[row].tracks.length - 1) - center)
  return { row, column: center + Math.round(offsetX), offsetX, offsetY }
}

export function gridTiles(vm, size, viewport, overview, pan) {
  const tiles = []
  if (!vm.library.length) {
    for (let y = -2; y <= 2; y++) for (let x = -5; x <= 5; x++)
      tiles.push({ key: `placeholder:${x}:${y}`, x, y, placeholder: true })
    return tiles
  }
  const radiusX = Math.ceil(viewport.width / (2 * size)) + 1
  const radiusY = Math.ceil(viewport.height / (2 * size)) + 1
  vm.library.forEach((item, row) => {
    let y = row - vm.collectionIndex
    if (!overview) {
      if (y > vm.library.length / 2) y -= vm.library.length
      if (y < -vm.library.length / 2) y += vm.library.length
    }
    if (Math.abs(y - pan.y) > radiusY) return
    const center = rowCenter(vm, row)
    const first = Math.max(0, center + pan.x - radiusX)
    const last = Math.min(item.tracks.length - 1, center + pan.x + radiusX)
    for (let column = first; column <= last; column++) {
      const track = item.tracks[column]
      tiles.push({ key: `${item.id}:${track.id}`, track, x: column - center, y, row, column, active: row === vm.collectionIndex && column === vm.trackIndex })
    }
  })
  return tiles
}
