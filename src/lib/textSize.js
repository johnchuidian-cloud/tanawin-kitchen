// Per-phone text size. The stylesheet is written in px throughout, so the
// whole app is scaled with CSS `zoom` on <html> — words, buttons and spacing
// grow together and nothing has to be converted to rem. Stored on this phone
// only (localStorage), so one person's choice never changes anyone else's.
// Pinch-to-zoom stays available on top of this.

const KEY = 'tanawin-kitchen.textSize'

export const TEXT_SIZES = [
  { key: 'normal', label: 'Normal', zoom: 1 },
  { key: 'large', label: 'Large', zoom: 1.15 },
  { key: 'xl', label: 'Extra large', zoom: 1.3 },
]

export function getTextSize() {
  try {
    const v = localStorage.getItem(KEY)
    return TEXT_SIZES.some((s) => s.key === v) ? v : 'normal'
  } catch {
    return 'normal'
  }
}

export function applyTextSize(key = getTextSize()) {
  const size = TEXT_SIZES.find((s) => s.key === key) ?? TEXT_SIZES[0]
  document.documentElement.style.zoom = size.zoom === 1 ? '' : String(size.zoom)
}

export function setTextSize(key) {
  try {
    localStorage.setItem(KEY, key)
  } catch {
    // Private mode or storage full: still apply for this visit.
  }
  applyTextSize(key)
}
