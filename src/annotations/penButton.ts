/**
 * The side button of a pen on Android: hold it to erase or to select (`annotations.penButton`).
 *
 * Chromium on Android keeps a stroke made with the button held for itself (stylus text selection). The
 * page gets no pointer event for it at all, only what selecting leaves behind: `selectionchange` while
 * the pen drags over selectable text, and a `contextmenu` when it lifts (for a tap, only that). So each page a pen may write on
 * gets a sheet of invisible, selectable blank cells; the two ends of the selection say where the pen went
 * down and where it is now. That path is erased, or becomes a lasso when the pen lifts. It is coarse (a
 * cell is 1/96 of the page width) and has no pressure: enough to rub out or to circle, not to write.
 *
 * Everything about this workaround is in this file. It rests on browser behaviour nobody documents, so it
 * is mounted only where that behaviour exists (`swallowsButtonStrokes`), only once a pen was seen, and
 * not at all when the button is set to do nothing. Fingers and the mouse cannot select in a sheet (their
 * `selectstart` is cancelled; the pen's selection never asks), the sheet itself draws nothing, and screen
 * readers skip it.
 */
import { uid } from '../db/db'
import type { Annotation, Point, SongLayers } from '../db/schema'
import { settings } from '../state/settings'
import { eraseAlong, hitTopmost, lassoSelect } from './geometry'
import { isVisible } from './layers'
import { holdAwake, penButtonHeld, penContact, sideButtonTool } from './pen'
import { visibleItems } from './render'
import { commit, getItems, saveSoon, setItems, setSelection, useAnnotUI, type PageChange, type TempTool } from './store'
import { toolConfig } from './tools'

/* ------------------------------------------------------------------- Pure */

/** Android Chromium (Chrome, Samsung Internet, WebView…): the browsers that take a button-held stroke for text selection. */
export function swallowsButtonStrokes(ua: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  return /Android/.test(ua) && /Chrom(e|ium)\//.test(ua)
}

/**
 * One cell: U+2800, the blank Braille pattern. It draws nothing yet is no white space (so it is neither
 * collapsed nor merged into one "word": the selection moves cell by cell), and nobody can type it into
 * find-in-page.
 */
export const GRID_CELL = '⠀'
export const GRID_COLS = 96

/** Cells for a page box: `GRID_COLS` across and as many rows as keep them square. */
export function gridShape(width: number, height: number): { cols: number; rows: number } {
  const rows = width > 0 && height > 0 ? Math.round((GRID_COLS * height) / width) : 0
  return { cols: GRID_COLS, rows: Math.max(1, Math.min(400, rows)) }
}

/** The sheet's text: `rows` lines of `cols` cells. */
export function gridText(cols: number, rows: number): string {
  return Array.from({ length: rows }, () => GRID_CELL.repeat(cols)).join('\n')
}

/**
 * Where a selection boundary at `offset` of the sheet's text is on the page (normalised 0..1): the
 * boundary sits between two cells of a line, at mid height. Null for an offset outside the text.
 */
export function gridPoint(offset: number, cols: number, rows: number): Point | null {
  const line = cols + 1 // the line break
  if (!Number.isInteger(offset) || offset < 0 || offset > rows * line - 1) return null
  return { x: (offset % line) / cols, y: (Math.floor(offset / line) + 0.5) / rows }
}

/* ---------------------------------------------------------------- Runtime */

interface Sheet {
  key: string
  /** The sheet's `<pre>`. */
  el: HTMLElement
  /** The page's annotation layer: the sheet covers it exactly. */
  host: HTMLElement
  cols: number
  rows: number
  layers: () => SongLayers
}

interface PageErase {
  sheet: Sheet
  before: Annotation[]
  work: Annotation[]
  last: Point
}

/** A lasso stays on the page it started on; its outline shows while it is drawn. */
interface Lasso {
  sheet: Sheet
  pts: Point[]
  svg: SVGSVGElement
  path: SVGPathElement
}

/** Sheets by their `<pre>`. */
const sheets = new Map<Element, Sheet>()
let stroke: { tool: TempTool; pages: Map<string, PageErase>; lasso: Lasso | null; idle: number; release: () => void } | null = null
/**
 * Where the last stroke went down: a pen resting on the glass ends a stroke, and moving on starts another
 * with the same anchor (a lasso then carries on from the points it had).
 */
let lastAnchor: { el: Element; offset: number; pts?: Point[] } | null = null

/** A pen held still sends nothing; without the lift's `contextmenu` the stroke ends after this long. */
const IDLE_MS = 1500

const sheetEl = (n: EventTarget | Node | null): Element | null => {
  const el = n instanceof Text ? n.parentElement : n instanceof Element ? n : null
  return el && sheets.has(el) ? el : null
}

function locate(node: Node | null, offset: number): { el: Element; sheet: Sheet; p: Point } | null {
  // Only boundaries in the text count: the element's own (before or after all of it) say nothing.
  const el = node instanceof Text ? sheetEl(node) : null
  const sheet = el && sheets.get(el)
  if (!el || !sheet) return null
  const p = gridPoint(offset, sheet.cols, sheet.rows)
  return p && { el, sheet, p }
}

function eraseTo(sheet: Sheet, p: Point) {
  if (!stroke) return
  let pg = stroke.pages.get(sheet.key)
  if (!pg) {
    const before = getItems(sheet.key)
    pg = { sheet, before, work: before, last: p }
    stroke.pages.set(sheet.key, pg)
  }
  const cfg = toolConfig('eraser', settings().annotations.tools)
  const r = sheet.host.getBoundingClientRect()
  const L = sheet.layers()
  // A box cannot be dragged this way; like a pen's eraser end, the button then erases strokes.
  const mode = cfg.eraser === 'box' ? 'stroke' : (cfg.eraser ?? 'stroke')
  const work = eraseAlong(pg.work, pg.last, p, { radius: cfg.size / 2000, mode, aspect: r.height / Math.max(1, r.width), erasable: (it) => isVisible(it, L), newId: uid })
  pg.last = p
  if (work) {
    pg.work = work
    setItems(sheet.key, work, false)
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function lassoTo(sheet: Sheet, ...pts: Point[]) {
  if (!stroke) return
  let l = stroke.lasso
  if (!l) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 1 1')
    svg.setAttribute('preserveAspectRatio', 'none')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('class', 'pointer-events-none absolute inset-0 h-full w-full overflow-visible')
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('fill', 'rgba(37,99,235,0.08)')
    path.setAttribute('stroke', '#2563eb')
    path.setAttribute('stroke-width', '1.5')
    path.setAttribute('stroke-dasharray', '5 4')
    path.setAttribute('vector-effect', 'non-scaling-stroke')
    svg.appendChild(path)
    // Under the sheet, which must stay what the pen hits.
    sheet.host.insertBefore(svg, sheet.el)
    l = stroke.lasso = { sheet, pts: [], svg, path }
  }
  if (l.sheet !== sheet) return
  l.pts.push(...pts)
  l.path.setAttribute('d', l.pts.map((q, i) => `${i ? 'L' : 'M'}${q.x.toFixed(4)} ${q.y.toFixed(4)}`).join('') + 'Z')
}

/** What the select tool's lasso (or its tap, for a path too short to enclose anything) would pick. */
function pick(sheet: Sheet, pts: Point[]): string[] {
  const r = sheet.host.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0 || !pts.length) return []
  const aspect = r.height / r.width
  const items = visibleItems(getItems(sheet.key), sheet.layers().layers)
  if (pts.length >= 3) return lassoSelect(items, pts, aspect).map((i) => i.id)
  const hit = hitTopmost(items, pts[0], 10 / r.width, aspect)
  return hit ? [hit.id] : []
}

function trace(sheet: Sheet, p: Point) {
  if (stroke?.tool === 'select') lassoTo(sheet, p)
  else eraseTo(sheet, p)
}

/** Returns the tool the stroke uses; null when the button is set to do nothing (the sheets are on their way out). */
function begin(): TempTool | null {
  const tool = sideButtonTool()
  if (!tool) return null
  stroke = { tool, pages: new Map(), lasso: null, idle: 0, release: holdAwake() }
  penContact('down')
  useAnnotUI.setState({ tempTool: tool, selection: null })
  return tool
}

function end() {
  const s = stroke
  if (!s) return
  stroke = null
  clearTimeout(s.idle)
  const changes: PageChange[] = []
  for (const pg of s.pages.values()) if (pg.work !== pg.before) changes.push({ key: pg.sheet.key, before: pg.before, after: pg.work })
  if (changes.length) {
    commit('Erase', changes)
    saveSoon()
  }
  if (s.lasso) {
    s.lasso.svg.remove()
    setSelection(s.lasso.sheet.key, pick(s.lasso.sheet, s.lasso.pts))
    if (lastAnchor) lastAnchor.pts = s.lasso.pts
  }
  s.release()
  penContact('up')
  if (useAnnotUI.getState().tempTool && !penButtonHeld()) useAnnotUI.setState({ tempTool: null })
  // Nothing stays selected in the sheet: no handles, no menu.
  document.getSelection()?.removeAllRanges()
}

function onSelection() {
  const sel = document.getSelection()
  // A caret is no drag (and clearing the selection ends up here too).
  if (!sel || sel.isCollapsed) return
  const focus = locate(sel.focusNode, sel.focusOffset)
  if (!focus) return
  // A text being typed owns the selection; the pen's stroke is nothing then.
  if (useAnnotUI.getState().editing) return
  if (!stroke) {
    const tool = begin()
    if (!tool) return
    const anchor = locate(sel.anchorNode, sel.anchorOffset)
    const resumed = anchor && lastAnchor && lastAnchor.el === anchor.el && lastAnchor.offset === sel.anchorOffset ? lastAnchor : null
    if (anchor && resumed?.pts && tool === 'select') lassoTo(anchor.sheet, ...resumed.pts)
    else if (anchor && !resumed) trace(anchor.sheet, anchor.p)
    lastAnchor = anchor && { el: anchor.el, offset: sel.anchorOffset }
  } else penContact('move')
  trace(focus.sheet, focus.p)
  if (!stroke) return
  clearTimeout(stroke.idle)
  stroke.idle = window.setTimeout(end, IDLE_MS)
}

/** The lift: Chromium asks for the context menu of what it selected. */
function onMenu(e: Event) {
  if (stroke) {
    e.preventDefault()
    end()
    lastAnchor = null
    return
  }
  const sheet = sheets.get(sheetEl(e.target) ?? document.body)
  if (!sheet) return
  e.preventDefault()
  // A tap with the button held selects nothing: this request is all there is of it, and it says where.
  // Only a button seen held on the hovering pen makes it one (a finger's long press asks for a menu too).
  const { pointerType, clientX, clientY } = e as PointerEvent
  if (!penButtonHeld() || pointerType === 'touch' || useAnnotUI.getState().editing) return
  const r = sheet.host.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0 || !begin()) return
  // Erases what is under the pen, or selects it (nothing there: the selection is dropped).
  trace(sheet, { x: (clientX - r.left) / r.width, y: (clientY - r.top) / r.height })
  end()
  lastAnchor = null
}

/** Only the pen's button selects here: a finger's long press or a select-all would start with this event. */
function onSelectStart(e: Event) {
  const t = e.target
  if (sheetEl(t) || t === document.body || t === document.documentElement) e.preventDefault()
}

/** A pen that hovers or touches again has lifted from the stroke the browser kept. */
function onPointer(e: PointerEvent) {
  if (stroke && e.pointerType === 'pen') {
    end()
    lastAnchor = null
  }
}

function listen(on: boolean) {
  const f = on ? 'addEventListener' : 'removeEventListener'
  document[f]('selectionchange', onSelection)
  document[f]('selectstart', onSelectStart, true)
  window[f]('contextmenu', onMenu, true)
  window[f]('pointerdown', onPointer as EventListener, true)
  window[f]('pointermove', onPointer as EventListener, true)
}

/**
 * Turn `el` (an empty `<pre class="os-pen-grid">` inside the page's annotation layer `host`) into the
 * page's sheet. The text is there only while the page is near the viewport. Returns the cleanup.
 */
export function mountPenGrid(el: HTMLPreElement, host: HTMLElement, key: string, layers: () => SongLayers): () => void {
  const sheet: Sheet = { key, el, host, cols: GRID_COLS, rows: 1, layers }
  let near = false
  const fit = () => {
    const w = host.clientWidth
    const h = host.clientHeight
    if (!near || w <= 0 || h <= 0) {
      if (el.textContent) el.textContent = ''
      return
    }
    const { cols, rows } = gridShape(w, h)
    if (!el.textContent || rows !== sheet.rows || cols !== sheet.cols) {
      sheet.cols = cols
      sheet.rows = rows
      el.textContent = gridText(cols, rows)
    }
    // Stretched to the page whatever the font measures: positions follow from counting cells alone.
    el.style.transform = `scale(${w / Math.max(1, el.offsetWidth)}, ${h / Math.max(1, el.offsetHeight)})`
  }
  if (!sheets.size) listen(true)
  sheets.set(el, sheet)
  const ro = new ResizeObserver(fit)
  ro.observe(host)
  const io = new IntersectionObserver(
    (entries) => {
      near = entries[entries.length - 1].isIntersecting
      fit()
    },
    { rootMargin: '50%' },
  )
  io.observe(host)
  return () => {
    ro.disconnect()
    io.disconnect()
    if (stroke?.pages.has(key)) end()
    sheets.delete(el)
    if (lastAnchor?.el === el) lastAnchor = null
    el.textContent = ''
    if (!sheets.size) {
      end()
      listen(false)
    }
  }
}
