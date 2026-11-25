import { useLiveQuery } from 'dexie-react-hooks'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { AnnotationLayer, type LayerInput } from '../annotations/AnnotationLayer'
import { usePen, usePenPresence } from '../annotations/pen'
import { flush as flushAnnotations, onHistoryStep, pageKey, redo as redoAnnotation, resetHistory, undo as undoAnnotation, useAnnotUI } from '../annotations/store'
import { AbcView } from '../abc/AbcView'
import { textContainerStyle } from '../chordpro/render'
import { db, recordPlay, updateSong } from '../db/db'
import type { DisplayMode, Song } from '../db/schema'
import { terms } from '../library/browse/terms'
import { BlobPending } from '../libsync/ui/BlobPending'
import { settings, useSettings } from '../state/settings'
import { useViewer } from '../state/viewer'
import { useTools } from '../tools/store'
import { toast } from '../ui/primitives'
import { registerActions, runAction } from './actions'
import { setViewerApi, ZOOM_PREVIEW_ATTR } from './api'
import { askGoToPage } from './askPage'
import { MODE_LABELS } from './DisplayPanel'
import { emit } from './events'
import { exitFullscreen, isFullscreen, requestFullscreen } from './fullscreen'
import { useKeyBindings, useStageGestures } from './input'
import { anchorOffset, computeStops, firstPageOf, fitPage, fitSpread, pageAtOffset, prefetchPages, scrollPageSize, stopForPage, stripAnchor, type Box, type Stop, type StripAnchor, type StripItem } from './layout'
import { LinkMarkers } from './LinkMarkers'
import { PAPER, PageView } from './PageView'
import { TEXT_BLOCK_STYLE, TEXT_PAGE_PADDING } from './textPagination'
import { TextLayoutNotice, type TextLayoutSig } from './TextLayoutNotice'
import { annotationPage, pagesInView, pageToReveal, stopPages } from './undoReveal'
import { useDisplayPages, type DisplayPage } from './useDisplayPages'
import { ViewerChrome } from './ViewerChrome'

function useSize(ref: React.RefObject<HTMLElement | null>): Box {
  const [size, setSize] = useState<Box>({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => {
      const r = e.contentRect
      setSize((s) => (Math.abs(s.width - r.width) < 1 && Math.abs(s.height - r.height) < 1 ? s : { width: r.width, height: r.height }))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return size
}

/** Last song whose play was counted (see the songOpened effect). */
let lastPlay = { id: '', at: 0 }

function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let disposed = false
    const acquire = () =>
      navigator.wakeLock
        .request('screen')
        .then((l) => {
          if (disposed) l.release()
          else lock = l
        })
        .catch(() => {})
    acquire()
    const onVis = () => document.visibilityState === 'visible' && acquire()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVis)
      lock?.release().catch(() => {})
    }
  }, [active])
}

export function Viewer() {
  const queue = useViewer((v) => v.queue)
  const index = useViewer((v) => v.index)
  const position = useViewer((v) => v.position)
  const annotating = useViewer((v) => v.annotating)
  const textZoom = useViewer((v) => v.textZoom)
  const transposeMap = useViewer((v) => v.transpose)
  const hideAnnotations = useViewer((v) => v.hideAnnotations)
  const setV = useViewer((v) => v.set)
  const s = useSettings((st) => st.s)
  const songId = queue[index]
  const liveSong = useLiveQuery(() => (songId ? db.songs.get(songId) : undefined), [songId])
  // useLiveQuery keeps returning the previous song until the new query resolves; never lay out
  // (or clamp positions against) the wrong song.
  const song = liveSong?.id === songId ? liveSong : undefined

  const stageRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stageBox = useSize(stageRef)
  // Height of the top bar (title row, plus the tool bar while annotating). While annotating, paged
  // layouts sit below it so the top is drawable; scroll modes always start the first page below it.
  const [barH, setBarH] = useState(0)
  const annotatingNow = useViewer((v) => v.annotating)
  useLayoutEffect(() => {
    const el = document.querySelector<HTMLElement>('[data-viewer-top]')
    if (!el) return
    const measure = () => setBarH(el.offsetHeight)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [annotatingNow, !!song])
  const topInset = annotatingNow ? barH : 0
  const box = useMemo(() => ({ width: stageBox.width, height: Math.max(1, stageBox.height - topInset) }), [stageBox, topInset])
  const landscape = stageBox.width > stageBox.height
  const textOnly = !!song && song.files.length > 0 && song.files.every((f) => f.kind === 'chordpro' || f.kind === 'text' || f.kind === 'abc')
  const preferredMode: DisplayMode =
    song?.display?.mode ?? (landscape && s.display.landscapeMode !== 'same' ? s.display.landscapeMode : s.display.mode)
  // Text songs reflow, so a two-page spread is better served by one wide page with two columns.
  const mode: DisplayMode = textOnly && preferredMode === 'double' ? 'single' : preferredMode
  const fit = song?.display?.fit ?? s.display.fit
  const [zoom, setZoom] = useState(1)
  const gap = s.display.pageGap
  const transpose = (transposeMap[songId] ?? 0) + (song?.text?.transpose ?? 0)
  const textStyle = useMemo(() => {
    const t = { ...s.text, ...(song?.text?.showChords !== undefined ? { showChords: song.text.showChords } : {}) }
    if (song?.text?.accidental) t.accidental = song.text.accidental
    return t
  }, [s.text, song?.text])

  // A text page fills the space one page occupies in the current mode.
  const textBox = useMemo<Box>(() => {
    const w = mode === 'double' ? (stageBox.width - gap) / 2 : stageBox.width
    return { width: Math.max(1, w), height: Math.max(1, stageBox.height) }
  }, [stageBox, mode, gap])

  const { pages, loading } = useDisplayPages(song, textBox, textStyle, {
    transpose,
    columns: song?.text?.columns ?? (landscape && mode !== 'double' && stageBox.width > 900 ? 2 : 1),
    zoom: textZoom * (song?.text?.fontScale ?? 1),
  })
  // The layout text pages were paginated at (annotations on them only line up at the same layout).
  const firstText = pages.find((p) => p.type === 'text')
  const textCols = firstText?.type === 'text' ? firstText.columns : 0
  // ABC music scales with the page width, so its annotations depend on the page box too.
  const hasAbc = pages.some((p) => p.type === 'abc')
  const fontScale = song?.text?.fontScale ?? 1
  const layoutSig = useMemo<TextLayoutSig | null>(
    () =>
      textCols || hasAbc
        ? { zoom: textZoom * fontScale, columns: textCols || 1, width: Math.round(textBox.width), height: Math.round(textBox.height), transpose, ...(hasAbc ? { abc: true } : {}) }
        : null,
    [textCols, hasAbc, textZoom, fontScale, textBox, transpose],
  )
  const stops = useMemo(
    () => computeStops(pages.length, mode, s.display.halfPageSplit, s.display.twoPageTurn),
    [pages.length, mode, s.display.halfPageSplit, s.display.twoPageTurn],
  )
  const paged = mode !== 'verticalScroll' && mode !== 'horizontalScroll'

  // Clamp/resolve the position (-1 = "last page", used when going back to the previous song).
  useEffect(() => {
    if (!pages.length || loading) return
    const max = paged ? stops.length - 1 : pages.length - 1
    if (position < 0) setV({ position: max })
    else if (position > max) setV({ position: max })
  }, [position, stops.length, pages.length, paged, loading, setV])

  const hasPages = pages.length > 0
  const pos = Math.max(0, Math.min(position, (paged ? stops.length : pages.length) - 1))
  const currentPage = paged ? firstPageOf(stops[pos]) : pos

  // Record song open.
  useEffect(() => {
    if (!song) return
    emit('songOpened', { song, setlistId: useViewer.getState().setlistId })
    // StrictMode (and quick remounts) run this twice for one opening: count a play once.
    const now = Date.now()
    if (lastPlay.id !== song.id || now - lastPlay.at > 2000) {
      void recordPlay(song.id, now)
    }
    lastPlay = { id: song.id, at: now }
    setZoom(1)
    return () => emit('songClosed', { songId: song.id })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song?.id])

  useEffect(() => {
    if (song) emit('pageChanged', { songId: song.id, page: currentPage, position: pos })
  }, [song, currentPage, pos])

  useWakeLock(s.display.keepScreenOn)
  // Keys and pedals navigate in every state, also while marking up (the annotation toolbar claims its own hotkeys).
  useKeyBindings()

  // A pen always writes: it draws on the page while reading, and coming near wakes the quick palette.
  // Not under performance lock, and not while a tap places a link point or smart button.
  const picking = useTools((t) => !!t.pick)
  const penInk = !s.display.performanceLock && !picking
  usePenPresence(!!songId && penInk)
  const penAwake = usePen((p) => p.awake)
  // Palm rejection: while a pen is present, touches on the stage are ignored, so nothing may pan natively either.
  const penBlocksTouch = usePen((p) => p.present) && s.annotations.palmRejection

  // The undo history covers what was done since this song was opened.
  useEffect(() => {
    if (!songId) return
    resetHistory()
    return () => {
      useAnnotUI.setState({ selection: null, tempTool: null })
      // Let an open text editor commit first.
      setTimeout(() => {
        useAnnotUI.setState({ editing: null })
        void flushAnnotations()
        resetHistory()
      }, 20)
    }
  }, [songId])

  // Performance lock ends the annotation mode too.
  useEffect(() => {
    if (s.display.performanceLock && annotating) setV({ annotating: false })
  }, [s.display.performanceLock, annotating, setV])

  /* ------------------------------------------------------------ navigation */

  const [direction, setDirection] = useState<1 | -1>(1)
  /** Set when turning back: the page that comes up taller than the screen shows its end, read last. */
  const enterAtEnd = useRef(false)
  /** `toEnd`: turning back past page one lands on the previous song's last page. */
  const goSong = useCallback((delta: number, toEnd = false) => {
    const v = useViewer.getState()
    const next = v.index + delta
    if (next < 0 || next >= v.queue.length) {
      toast(delta > 0 ? 'End of list' : 'Start of list')
      return false
    }
    setDirection(delta > 0 ? 1 : -1)
    enterAtEnd.current = toEnd
    v.goSong(next, toEnd ? -1 : 0)
    return true
  }, [])

  const scrollStep = useCallback((dir: 1 | -1): boolean => {
    const el = scrollRef.current
    if (!el) return false
    const horizontal = mode === 'horizontalScroll'
    const max = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight
    const cur = horizontal ? el.scrollLeft : el.scrollTop
    // A page that overflows by a sliver (its margin) turns at once instead of costing a press.
    const slack = mode === 'verticalScroll' || horizontal ? 2 : Math.min(48, el.clientHeight * 0.06)
    if ((dir > 0 && cur >= max - slack) || (dir < 0 && cur <= slack)) return false
    const step = (horizontal ? el.clientWidth : el.clientHeight) * 0.85 * dir
    el.scrollBy({ [horizontal ? 'left' : 'top']: step, behavior: 'smooth' })
    return true
  }, [mode])

  // Turning a page means the performer is playing: get the auto-hiding toolbar out of the way.
  const autoHide = s.display.toolbarAutoHide > 0
  const hideChrome = useCallback(() => {
    const v = useViewer.getState()
    if (autoHide && v.toolbar && !v.panel && !v.annotating) setV({ toolbar: false })
  }, [autoHide, setV])

  // Whatever overflows the screen (scroll modes, fit width or height, zoom, in any layout) is read to
  // its end before the page turns; scrollStep does nothing when nothing overflows.
  const next = useCallback((source?: string) => {
    hideChrome()
    if (scrollStep(1)) return
    const v = useViewer.getState()
    const max = paged ? stops.length - 1 : pages.length - 1
    if (paged && v.position < max) {
      setDirection(1)
      v.setPosition(v.position + 1)
    } else if (s.pageTurn.pedalStopsAtSongEnd && (source === 'key' || source === 'midi' || source === 'face')) {
      toast(`End of ${terms(settings()).song} — tap to continue`)
    } else if (s.pageTurn.continueToNextSong) goSong(1)
    else toast(`End of ${terms(settings()).song}`)
  }, [paged, scrollStep, stops.length, pages.length, s.pageTurn.continueToNextSong, s.pageTurn.pedalStopsAtSongEnd, goSong, hideChrome])

  const prev = useCallback((source?: string) => {
    hideChrome()
    if (scrollStep(-1)) return
    const v = useViewer.getState()
    if (paged && v.position > 0) {
      setDirection(-1)
      enterAtEnd.current = true
      v.setPosition(v.position - 1)
    } else if (s.pageTurn.pedalStopsAtSongEnd && (source === 'key' || source === 'midi' || source === 'face')) {
      toast(`Start of ${terms(settings()).song}`)
    } else if (s.pageTurn.backToPrevSong) goSong(-1, true)
    else toast(`Start of ${terms(settings()).song}`)
  }, [paged, scrollStep, s.pageTurn.backToPrevSong, s.pageTurn.pedalStopsAtSongEnd, goSong, hideChrome])

  const goToPage = useCallback(
    (page: number) => {
      if (paged) setV({ position: stopForPage(stops, page) })
      else {
        const el = scrollRef.current?.querySelector<HTMLElement>(`[data-page="${page}"]`)
        el?.scrollIntoView({ block: 'start', inline: 'start' })
      }
    },
    [paged, stops, setV],
  )

  // Undo and redo cover the whole opened song. A step that changed only pages that are off screen brings
  // the first of them up, whoever asked for it (a binding, the palette, the toolbar).
  const songKey = song?.id
  useEffect(() => {
    if (!songKey) return
    return onHistoryStep((changed) => {
      let visible: number[]
      if (paged) visible = stopPages(stops[pos])
      else {
        const el = scrollRef.current
        if (!el) return
        const horizontal = mode === 'horizontalScroll'
        visible = pagesInView(stripItems(el, horizontal), horizontal ? el.scrollLeft : el.scrollTop, horizontal ? el.clientWidth : el.clientHeight)
      }
      const page = pageToReveal(changed, pages.map((dp) => pageKey(songKey, dp.file.id, annotationPage(dp))), visible)
      if (page !== null) goToPage(page)
    })
  }, [songKey, pages, paged, stops, pos, mode, goToPage])

  // Keep the same page in view when the layout changes (display mode, two-page turn, text reflow):
  // positions are stop indexes in paged modes and page indexes in scroll modes.
  const shown = useRef<{ songId?: string; page: number; paged: boolean; stops: Stop[] }>({ page: 0, paged, stops })
  useEffect(() => {
    const prevShown = shown.current
    shown.current = { songId, page: currentPage, paged, stops }
    if (prevShown.songId !== songId || loading || !pages.length || position < 0) return
    if (prevShown.stops === stops && prevShown.paged === paged) return
    const page = Math.min(prevShown.page, pages.length - 1)
    if (paged) {
      const p = stopForPage(stops, page)
      if (p !== position) setV({ position: p })
    } else {
      if (page !== position) setV({ position: page })
      if (prevShown.paged) goToPage(page)
    }
  })

  // When a page turns in fit-width/zoomed mode, start at the top of the new page (its end when turning back).
  // A position of -1 ("last page of the song") is still to be resolved once the song is laid out.
  const unresolved = position < 0
  useEffect(() => {
    if (!paged || unresolved) return
    const el = scrollRef.current
    const end = enterAtEnd.current
    enterAtEnd.current = false
    el?.scrollTo({ top: end ? el.scrollHeight : 0, left: 0 })
  }, [pos, paged, songId, unresolved])

  // Scroll modes: the strip reports the page in view.
  const onStripPage = useCallback((page: number) => {
    if (page !== useViewer.getState().position) setV({ position: page })
  }, [setV])

  // Scroll modes: a song opened at a given page (e.g. its last page when going back) scrolls there.
  const openedAt = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (loading || !hasPages || box.width <= 0 || openedAt.current === songId) return
    openedAt.current = songId
    if (!paged && position !== 0) goToPage(position < 0 ? pages.length - 1 : position)
  })

  // Zoom keeps the point under the fingers (or mouse) in place. Continuous gestures (pinch, Ctrl+wheel)
  // only preview with a CSS transform on the scroller's content; React state changes once, when the
  // gesture ends, so pages, annotations and canvases are not re-laid out and re-rendered on every frame.
  // Transforming the content (not the scroller, which clips to its box) lets zooming out reveal what is
  // around the old viewport.
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  /** Performance lock blocks zooming and layout changes; says so at most every couple of seconds (wheel and pinch stream events). */
  const lockNotice = useRef(0)
  const locked = useCallback(() => {
    if (!settings().display.performanceLock) return false
    if (Date.now() - lockNotice.current > 2000) toast('Performance lock is on')
    lockNotice.current = Date.now()
    return true
  }, [])
  const preview = useRef<ZoomPreview | null>(null)
  /** Set when a commit changes the zoom; consumed by the layout effect below once the new size is laid out. */
  const zoomFocus = useRef<ZoomPreview | null>(null)
  /** A pinch whose preview was cancelled (page/song change) is ignored until the fingers lift. */
  const pinchDead = useRef(false)

  const paintPreview = useCallback(() => {
    const p = preview.current
    if (!p) return
    p.raf = 0
    paintZoomTransform(p)
  }, [])
  const startPreview = useCallback((kind: ZoomPreview['kind'], clientX: number, clientY: number): ZoomPreview | null => {
    const el = scrollRef.current
    const content = el?.querySelector<HTMLElement>(':scope > [data-zoom-content]')
    // The horizontal strip always fits whole pages; zoom has no effect there.
    if (!el || !content || mode === 'horizontalScroll') return null
    // A page-turn animation would override the inline transform until it ends.
    for (const a of content.getAnimations()) a.finish()
    const r = el.getBoundingClientRect()
    const c = content.getBoundingClientRect()
    const from = zoomRef.current
    const at = { fx: clientX - r.left, fy: clientY - r.top, dx: 0, dy: 0, sx: el.scrollLeft, sy: el.scrollTop, ox: clientX - c.left, oy: clientY - c.top }
    const p: ZoomPreview = { kind, el, content, from, z: from, ...at, raf: 0, timer: 0, anchor: zoomAnchor(content, clientX, clientY), bounds: pageBounds(el, content, mode === 'verticalScroll') }
    // Scaling the content down shrinks the scroll range, and the browser would clamp the scroll offset
    // mid-gesture. So scroll to 0,0 and fold the offset into the transform (in the same frame).
    el.setAttribute(ZOOM_PREVIEW_ATTR, '')
    content.style.willChange = 'transform'
    paintZoomTransform(p)
    el.scrollLeft = 0
    el.scrollTop = 0
    preview.current = p
    return p
  }, [mode])
  const updatePreview = useCallback((p: ZoomPreview) => {
    if (!p.raf) p.raf = requestAnimationFrame(paintPreview)
  }, [paintPreview])
  const dropPreview = useCallback((p: ZoomPreview) => {
    cancelAnimationFrame(p.raf)
    clearTimeout(p.timer)
    if (preview.current === p) preview.current = null
  }, [])
  /** Discard any preview (and a commit not yet laid out) without touching the zoom; keeps the pan. */
  const cancelPreview = useCallback(() => {
    const p = preview.current
    if (p) {
      dropPreview(p)
      endZoomPreview(p)
      if (p.kind === 'pinch') pinchDead.current = true
    }
    if (zoomFocus.current) {
      endZoomPreview(zoomFocus.current)
      zoomFocus.current = null
    }
  }, [dropPreview])
  const commitPreview = useCallback(() => {
    const p = preview.current
    if (!p) return
    dropPreview(p)
    if (p.z === zoomRef.current || p.el !== scrollRef.current) {
      // Nothing to re-lay out: settle the pan now.
      clearZoomTransform(p)
      if (p.el === scrollRef.current) applyZoomScroll(p.el, p, 1)
      return
    }
    // The transform stays until the new size is laid out; the layout effect swaps it for a scroll.
    zoomFocus.current = p
    setZoom(p.z)
  }, [dropPreview])
  useLayoutEffect(() => {
    const f = zoomFocus.current
    zoomFocus.current = null
    if (!f) return
    if (f.el === scrollRef.current && f.from !== zoom) {
      clearZoomTransform(f)
      applyZoomScroll(f.el, f, zoom / f.from)
    } else endZoomPreview(f)
  }, [zoom])
  // The scroll to 0,0 when a preview starts (and anything else moving the scroller mid-preview) is not a
  // real scroll: keep it from the page-in-view report, detail renders and other scroll listeners.
  useEffect(() => {
    const swallow = (e: Event) => {
      if (e.target instanceof Element && e.target.hasAttribute(ZOOM_PREVIEW_ATTR)) e.stopImmediatePropagation()
    }
    window.addEventListener('scroll', swallow, true)
    return () => window.removeEventListener('scroll', swallow, true)
  }, [])
  // Discrete zoom, a page turn, a song change or unmounting all drop an in-flight preview.
  const setZoomNow = useCallback((fn: (z: number) => number) => {
    cancelPreview()
    setZoom(fn)
  }, [cancelPreview])
  // (Scroll modes report the page in view as they scroll; that's not a reason to cancel.)
  const pagedPos = paged ? pos : -1
  useLayoutEffect(() => cancelPreview(), [songId, pagedPos, mode, cancelPreview])
  useEffect(() => cancelPreview, [cancelPreview])

  useStageGestures(stageRef, {
    annotating,
    stylusOnly: s.annotations.stylusOnly,
    penInk,
    zoomed: zoom > 1.01,
    onPinch: (scale, cx, cy, sx, sy) => {
      if (pinchDead.current) return
      if (settings().display.performanceLock) {
        // Jitter of a two/three-finger tap isn't a pinch: only a real one earns the lock notice.
        if (Math.abs(scale - 1) > 0.05 || Math.hypot(cx - sx, cy - sy) > 24) {
          locked()
          pinchDead.current = true
        }
        return
      }
      let p = preview.current
      if (p && p.kind !== 'pinch') {
        commitPreview()
        p = null
      }
      p ??= startPreview('pinch', sx, sy)
      if (!p) return
      p.z = clampZoom(p.from * scale)
      p.dx = cx - sx
      p.dy = cy - sy
      updatePreview(p)
    },
    onPinchEnd: () => {
      pinchDead.current = false
      if (preview.current?.kind === 'pinch') commitPreview()
    },
  })

  // Ctrl/Cmd + wheel (and trackpad pinch, which browsers report as Ctrl+wheel) on desktop.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      if (locked()) return
      let p = preview.current
      if (p && p.kind !== 'wheel') return
      p ??= startPreview('wheel', e.clientX, e.clientY)
      if (!p) return
      // A mouse notch is ~10% (as before); trackpads send many small deltas and zoom proportionally.
      const dy = e.deltaMode === 0 ? e.deltaY : Math.sign(e.deltaY) * 10
      p.z = clampZoom(p.z * Math.exp(-Math.max(-10, Math.min(10, dy)) * 0.01))
      updatePreview(p)
      clearTimeout(p.timer)
      p.timer = window.setTimeout(commitPreview, 180)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [startPreview, updatePreview, commitPreview, locked])

  useEffect(
    () =>
      registerActions({
        nextPage: next,
        prevPage: prev,
        nextHalfPage: next,
        prevHalfPage: prev,
        nextOnePage: next,
        prevOnePage: prev,
        nextTwoPages: (src) => {
          next(src)
          if (mode !== 'double' || s.display.twoPageTurn !== 'two') next(src)
        },
        prevTwoPages: (src) => {
          prev(src)
          if (mode !== 'double' || s.display.twoPageTurn !== 'two') prev(src)
        },
        nextPageLoop: () => {
          const v = useViewer.getState()
          if (paged && v.position >= stops.length - 1) {
            setDirection(1)
            setV({ position: 0 })
          } else next()
        },
        prevPageLoop: () => {
          const v = useViewer.getState()
          if (paged && v.position <= 0) {
            setDirection(-1)
            enterAtEnd.current = true
            setV({ position: stops.length - 1 })
          } else prev()
        },
        firstPage: () => (paged ? setV({ position: 0 }) : goToPage(0)),
        lastPage: () => (paged ? setV({ position: stops.length - 1 }) : goToPage(pages.length - 1)),
        scrollDown: (src) => scrollStep(1) || next(src),
        scrollUp: (src) => scrollStep(-1) || prev(src),
        nextSong: () => goSong(1),
        prevSong: () => goSong(-1),
        zoomIn: () => locked() || setZoomNow((z) => Math.min(4, z * 1.25)),
        zoomOut: () => locked() || setZoomNow((z) => Math.max(1, z / 1.25)),
        resetZoom: () => setZoomNow(() => 1),
        // The bars can't hide while annotating; flipping the flag there would only surprise on the way out.
        toggleToolbar: () => useViewer.getState().annotating || setV({ toolbar: !useViewer.getState().toolbar }),
        toggleAnnotations: () => setV({ hideAnnotations: !useViewer.getState().hideAnnotations }),
        toggleAnnotate: () => {
          if (s.display.performanceLock) return toast('Performance lock is on')
          setV({ annotating: !useViewer.getState().annotating, toolbar: true })
        },
        // Bound to gestures, keys and pedals: with nothing to undo or redo they stay silent. So does a key in
        // the annotation mode (Ctrl+Z…), where the toolbar's buttons show what happened.
        undoAnnotation: (src) => {
          if (locked()) return
          const label = undoAnnotation()
          if (label && !(src === 'key' && useViewer.getState().annotating)) toast(`Undid: ${label}`)
        },
        redoAnnotation: (src) => {
          if (locked()) return
          const label = redoAnnotation()
          if (label && !(src === 'key' && useViewer.getState().annotating)) toast(`Redid: ${label}`)
        },
        goBack: () => {
          const v = useViewer.getState()
          const r = v.linkReturn.at(-1)
          if (r === undefined) return
          setV({ position: r, linkReturn: v.linkReturn.slice(0, -1) })
          if (!paged) goToPage(r)
        },
        // Text size is kept per song, like columns and capo.
        textBigger: () => !locked() && song && updateSong(song.id, { text: { ...song.text, fontScale: Math.min(3, (song.text?.fontScale ?? 1) * 1.1) } }),
        textSmaller: () => !locked() && song && updateSong(song.id, { text: { ...song.text, fontScale: Math.max(0.4, (song.text?.fontScale ?? 1) / 1.1) } }),
        transposeUp: () => setV({ transpose: { ...useViewer.getState().transpose, [songId]: (useViewer.getState().transpose[songId] ?? 0) + 1 } }),
        transposeDown: () => setV({ transpose: { ...useViewer.getState().transpose, [songId]: (useViewer.getState().transpose[songId] ?? 0) - 1 } }),
        cycleDisplayMode: () => {
          if (locked()) return
          const order: DisplayMode[] = ['single', 'double', 'halfPage', 'verticalScroll']
          const nextMode = order[(order.indexOf(mode) + 1) % order.length]
          if (song) updateSong(song.id, { display: { ...song.display, mode: nextMode } })
          toast(`Display: ${MODE_LABELS[nextMode]}`)
        },
        goToPage: () => askGoToPage(pages.length, currentPage, goToPage),
        showBookmarks: () => setV({ panel: 'bookmarks', toolbar: true }),
        showSetlist: () => setV({ panel: 'setlist', toolbar: true }),
        toggleNotes: () => setV({ panel: useViewer.getState().panel === 'notes' ? null : 'notes', toolbar: true }),
        toggleNightMode: () => useSettings.getState().setIn('display', { nightMode: !useSettings.getState().s.display.nightMode }),
        toggleFullscreen: () => {
          // The user's own choice: leavePerformanceFullscreen won't undo it (see fullscreen.ts).
          if (isFullscreen()) exitFullscreen().catch(() => {})
          else requestFullscreen().catch(() => {})
        },
        closeSong: () => {
          const v = useViewer.getState()
          if (v.annotating) setV({ annotating: false })
          else if (v.panel) setV({ panel: null })
          else v.close()
        },
      }),
    [next, prev, goSong, paged, stops.length, pages.length, goToPage, scrollStep, setV, s.display.performanceLock, s.display.twoPageTurn, songId, mode, song, currentPage, setZoomNow, locked],
  )

  useEffect(() => {
    setViewerApi({
      songId,
      mode,
      pageCount: pages.length,
      currentPage,
      scroller: scrollRef.current,
      canScroll: () => {
        const el = scrollRef.current
        return !!el && (el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2)
      },
      goToPage,
      next,
      prev,
    })
  })
  useEffect(() => () => setViewerApi(null), [])

  // Hide the mouse cursor while performing once the mouse is idle.
  const [cursorHidden, setCursorHidden] = useState(false)
  useEffect(() => {
    if (!s.display.hideCursor) return
    let t = window.setTimeout(() => setCursorHidden(true), 2500)
    // Pointer events, not mousemove: a hovering pen sends mousemove too, and it is not the mouse.
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      setCursorHidden(false)
      clearTimeout(t)
      t = window.setTimeout(() => setCursorHidden(true), 2500)
    }
    window.addEventListener('pointermove', onMove)
    return () => {
      clearTimeout(t)
      window.removeEventListener('pointermove', onMove)
    }
  }, [s.display.hideCursor])

  // Auto-hide toolbar.
  const toolbar = useViewer((v) => v.toolbar)
  const panel = useViewer((v) => v.panel)
  useEffect(() => {
    if (!toolbar || annotating || panel || !s.display.toolbarAutoHide) return
    const t = setTimeout(() => setV({ toolbar: false }), s.display.toolbarAutoHide * 1000)
    return () => clearTimeout(t)
  }, [toolbar, annotating, panel, s.display.toolbarAutoHide, pos, setV])

  if (!songId) return null

  // A scroller lets its children pan again whatever its ancestors say, so the stage's touch-action
  // doesn't reach the pages: their wrappers repeat it. Panning is left only along the axis that can
  // overflow, so swipes the other way reach the gesture handler instead of scrolling (pointercancel).
  const contentTouch: CSSProperties['touchAction'] = penBlocksTouch
    ? 'none'
    : zoom > 1 ? 'pan-x pan-y' : !paged ? (mode === 'horizontalScroll' ? 'pan-x' : 'pan-y') : fit === 'width' ? 'pan-y' : fit === 'height' ? 'pan-x' : 'none'
  const night = s.display.nightMode
  const stageBg = night ? '#000' : 'var(--os-stage, #1a1a1c)'
  const ctx: PageCtx = {
    song,
    textLayoutWidth: textBox.width,
    night,
    paper: s.display.paperTone,
    annotating,
    ink: annotating ? 'all' : penInk ? 'pen' : 'none',
    // A pen in use shows the annotations even when they are hidden or not shown while performing.
    showAnnotations: penAwake || (!hideAnnotations && (s.annotations.showWhilePerforming || annotating)),
    onFollowLink: (target) => {
      const v = useViewer.getState()
      setV({ linkReturn: [...v.linkReturn, v.position] })
      goToPage(target)
    },
  }

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-black text-white no-select" style={{ cursor: cursorHidden && !toolbar && !annotating ? 'none' : undefined, filter: s.display.brightness < 1 ? `brightness(${s.display.brightness})` : undefined }}>
      <div ref={stageRef} className="relative min-h-0 flex-1 overflow-hidden" style={{ background: stageBg, touchAction: !penBlocksTouch && (zoom > 1 || !paged || fit !== 'page') ? 'pan-x pan-y' : 'none' }}>
        {song && pages.length > 0 && box.width > 0 && (
          paged ? (
            <div ref={scrollRef} className="absolute inset-x-0 bottom-0 overflow-auto" style={{ scrollbarWidth: 'none', top: topInset, touchAction: contentTouch }}>
              <PagedStop
                key={`${songId}:${pos}`}
                stop={stops[pos]}
                pages={pages}
                box={box}
                fit={fit}
                zoom={zoom}
                gap={gap}
                ctx={ctx}
                direction={direction}
                transition={s.display.transition}
                touchAction={contentTouch}
              />
              {/* Pre-render neighbours off-screen so turns are instant. */}
              <Prefetch stops={stops} pos={pos} pages={pages} box={box} fit={fit} gap={gap} />
            </div>
          ) : (
            <ScrollStrip
              key={songId}
              onPage={onStripPage}
              scrollRef={scrollRef}
              pages={pages}
              box={stageBox}
              fit={fit}
              zoom={zoom}
              gap={gap}
              ctx={ctx}
              horizontal={mode === 'horizontalScroll'}
              topPad={barH}
              scrollPad={toolbar || annotating ? barH : 0}
              touchAction={contentTouch}
            />
          )
        )}
        {song && !loading && pages.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-white/60">This {terms(s).song} has no files.</div>
        )}
        {(!song || loading) && pages.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="size-8 animate-spin rounded-full border-2 border-white/20 border-t-white/80" />
          </div>
        )}
      </div>
      {song && (
        <ViewerChrome
          song={song}
          pages={pages}
          stops={stops}
          pos={pos}
          paged={paged}
          mode={mode}
          currentPage={currentPage}
          goToPage={goToPage}
          zoom={zoom}
        />
      )}
      {song && (
        <TextLayoutNotice
          song={song}
          pages={pages}
          currentPage={currentPage}
          sig={layoutSig}
          top={toolbar || annotating ? barH : 0}
          fontScale={fontScale}
          savedTranspose={song.text?.transpose ?? 0}
          annotationsShown={ctx.showAnnotations}
        />
      )}
    </div>
  )
}

/** The page under the focus and where in it (0..1) the focus was. */
interface ZoomAnchor {
  page: HTMLElement
  u: number
  v: number
}

interface ZoomPreview {
  kind: 'pinch' | 'wheel'
  /** The scroller, and its content element that the preview transforms. */
  el: HTMLElement
  content: HTMLElement
  /** Zoom when the gesture started, and the (clamped) zoom it would commit now. */
  from: number
  z: number
  /** Gesture start point, relative to the scroller's box. */
  fx: number
  fy: number
  /** How far the gesture's midpoint has moved since then (two-finger pan). */
  dx: number
  dy: number
  /** The scroller's scroll offset when the gesture started (it is at 0,0 during the preview). */
  sx: number
  sy: number
  /** Gesture start point relative to the content's box (the transform origin). */
  ox: number
  oy: number
  raf: number
  timer: number
  anchor: ZoomAnchor | null
  /** Where the pages are, in the scroller's unscrolled coordinates, and the viewport size (see pageBounds). */
  bounds: PageBounds
}

interface PageBounds {
  x0: number
  x1: number
  y0: number
  y1: number
  cw: number
  ch: number
  /** The vertical strip is never centred vertically: it starts at its top padding and ends `padEnd` above the bottom. */
  strip: boolean
  padEnd: number
}

function pageBounds(el: HTMLElement, content: HTMLElement, strip: boolean): PageBounds {
  const r = el.getBoundingClientRect()
  const padEnd = strip ? parseFloat(getComputedStyle(el).paddingBottom) || 0 : 0
  const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, cw: el.clientWidth, ch: el.clientHeight, strip, padEnd }
  for (const child of content.children) {
    const c = child.getBoundingClientRect()
    if (c.width < 1 || c.height < 1) continue
    b.x0 = Math.min(b.x0, c.left - r.left + el.scrollLeft)
    b.x1 = Math.max(b.x1, c.right - r.left + el.scrollLeft)
    b.y0 = Math.min(b.y0, c.top - r.top + el.scrollTop)
    b.y1 = Math.max(b.y1, c.bottom - r.top + el.scrollTop)
  }
  return b
}

/**
 * Shift needed to put the scaled pages where the layout will put them once the zoom commits: centred
 * when smaller than the viewport, else with no gap at either edge (the scroll offset gets clamped).
 * `f` is the focus in unscrolled coordinates, `t` the translation so far.
 */
function boundsShift(lo: number, hi: number, view: number, f: number, k: number, t: number, strip?: { padEnd: number }): number {
  if (!Number.isFinite(lo)) return 0
  const left = f + (lo - f) * k + t
  const size = (hi - lo) * k
  const target = strip
    ? lo + size + strip.padEnd <= view ? lo : Math.min(lo, Math.max(view - strip.padEnd - size, left))
    : size <= view ? (view - size) / 2 : Math.min(0, Math.max(view - size, left))
  return target - left
}

const clampZoom = (z: number) => Math.max(1, Math.min(4, z))

/**
 * With the scroller at 0,0, the content point under the gesture start sits at the transform origin;
 * translating by the old scroll offset puts it back under the start point, and the pan moves it along.
 */
function paintZoomTransform(p: ZoomPreview) {
  const k = p.z / p.from
  const b = p.bounds
  const tx = p.dx - p.sx
  const ty = p.dy - p.sy
  const x = tx + boundsShift(b.x0, b.x1, b.cw, p.fx + p.sx, k, tx)
  const y = ty + boundsShift(b.y0, b.y1, b.ch, p.fy + p.sy, k, ty, b.strip ? b : undefined)
  p.content.style.transformOrigin = `${p.ox}px ${p.oy}px`
  p.content.style.transform = `translate(${x}px, ${y}px) scale(${k})`
}

function clearZoomTransform(p: ZoomPreview) {
  p.content.style.transform = ''
  p.content.style.transformOrigin = ''
  p.content.style.willChange = ''
  p.el.removeAttribute(ZOOM_PREVIEW_ATTR)
}

/** Drop the transform and go back to the scroll offset the gesture started at, keeping its pan. */
function endZoomPreview(p: ZoomPreview) {
  clearZoomTransform(p)
  p.el.scrollLeft = p.sx - p.dx
  p.el.scrollTop = p.sy - p.dy
}

/** Page boxes scale exactly with zoom (the gaps and the centring around them don't), so they make good anchors. */
function zoomAnchor(content: HTMLElement, x: number, y: number): ZoomAnchor | null {
  const pages = [...content.children] as HTMLElement[]
  let best: { page: HTMLElement; r: DOMRect; d: number } | null = null
  for (const page of pages) {
    const r = page.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) continue
    const d = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom))
    if (!best || d < best.d) best = { page, r, d }
  }
  return best && { page: best.page, u: (x - best.r.left) / best.r.width, v: (y - best.r.top) / best.r.height }
}

/**
 * Once the transform is gone, scroll so the content point that was under the focus lands where the focus
 * moved to. Measured on the anchor page when there is one, since centring makes content not scale from
 * the origin; otherwise newScroll = (startScroll + f) * k - (f + d).
 */
function applyZoomScroll(el: HTMLElement, f: ZoomPreview, k: number) {
  const a = f.anchor
  if (a?.page.isConnected && el.contains(a.page)) {
    const r = el.getBoundingClientRect()
    const p = a.page.getBoundingClientRect()
    el.scrollLeft += p.left + a.u * p.width - (r.left + f.fx + f.dx)
    el.scrollTop += p.top + a.v * p.height - (r.top + f.fy + f.dy)
    return
  }
  el.scrollLeft = (f.sx + f.fx) * k - (f.fx + f.dx)
  el.scrollTop = (f.sy + f.fy) * k - (f.fy + f.dy)
}

export interface PageCtx {
  song: Song | undefined
  /** Width text pages were paginated at. */
  textLayoutWidth: number
  night: boolean
  paper: string
  annotating: boolean
  /** Who draws on the pages: everyone (annotation mode), only a pen (reading), nobody (performance lock). */
  ink: LayerInput
  showAnnotations: boolean
  onFollowLink: (page: number) => void
}

/** Render one display page in a box. */
export function DisplayPageView({ dp, index, size, ctx, priority = true, clip }: { dp: DisplayPage; index: number; size: Box; ctx: PageCtx; priority?: boolean; clip?: { from: number; to: number } }) {
  // Annotations can be hidden while link points and smart buttons stay usable.
  const overlay = ctx.song ? (
    <>
      {/* Mounted whenever something can draw, also with the annotations hidden: the first pen contact must write. */}
      {(ctx.showAnnotations || ctx.ink !== 'none') && (
        <AnnotationLayer
          songId={ctx.song.id}
          fileId={dp.file.id}
          page={annotationPage(dp)}
          input={ctx.ink}
          show={ctx.showAnnotations || ctx.annotating}
        />
      )}
      {!ctx.annotating && <LinkMarkers song={ctx.song} pageIndex={index} onFollow={ctx.onFollowLink} />}
    </>
  ) : null
  const inner = (() => {
    if (dp.type === 'pending') return <BlobPending blobId={dp.file.blobId} songId={ctx.song?.id} width={size.width} height={size.height} />
    if (dp.type === 'file')
      return (
        <PageView
          file={dp.file}
          page={dp.page}
          width={size.width}
          height={size.height}
          rotation={dp.rotation}
          crop={dp.crop}
          night={ctx.night}
          paper={ctx.paper}
          overlay={overlay}
          priority={priority}
        />
      )
    if (dp.type === 'abc')
      return (
        <div className="relative overflow-hidden" style={{ width: size.width, height: size.height, background: PAPER[ctx.paper], filter: ctx.night ? 'invert(1) hue-rotate(180deg)' : undefined }}>
          <AbcView source={dp.source} transpose={dp.transpose} width={size.width} />
          {overlay && <div className="absolute inset-0">{overlay}</div>}
        </div>
      )
    return <TextPageView dp={dp} size={size} night={ctx.night} paper={ctx.paper} overlay={overlay} layoutWidth={ctx.textLayoutWidth} />
  })()
  if (!clip) return inner
  return (
    <div className="relative overflow-hidden" style={{ width: size.width, height: size.height * (clip.to - clip.from) }}>
      <div className="absolute left-0" style={{ top: -size.height * clip.from }}>
        {inner}
      </div>
    </div>
  )
}

/**
 * A paginated text page. Text is laid out at the size it was paginated for (`layoutWidth`) and scaled
 * to the box it is shown in, so zooming or shrinking the stage never re-flows or clips it.
 */
function TextPageView({ dp, size, night, paper, overlay, layoutWidth }: { dp: Extract<DisplayPage, { type: 'text' }>; size: Box; night: boolean; paper: string; overlay: React.ReactNode; layoutWidth: number }) {
  const pageBadge = useSettings((st) => st.s.display.showPageNumber)
  const w = layoutWidth > 0 ? layoutWidth : size.width
  const h = w / dp.aspect
  const scale = size.width / w
  const gap = w * 0.04
  const style: CSSProperties = {
    ...textContainerStyle(dp.opts.style, dp.zoom),
    width: w,
    height: h,
    padding: w * TEXT_PAGE_PADDING,
    transform: scale !== 1 ? `scale(${scale})` : undefined,
    transformOrigin: '0 0',
  }
  return (
    <div className="relative overflow-hidden" style={{ width: size.width, height: size.height, background: PAPER[paper], filter: night ? 'invert(1) hue-rotate(180deg)' : undefined }}>
      <div style={style}>
        <div data-text-columns className="flex h-full" style={{ gap }}>
          {dp.text.columns.map((col, i) => (
            <div key={i} className="min-w-0 flex-1">
              {col.map((b) => (
                <div key={b.key} style={TEXT_BLOCK_STYLE}>
                  {b.node}
                </div>
              ))}
            </div>
          ))}
          {Array.from({ length: Math.max(0, dp.columns - dp.text.columns.length) }, (_, i) => (
            <div key={'e' + i} className="flex-1" />
          ))}
        </div>
      </div>
      {/* The stage's page-number badge sits in the same corner; only number text pages without it. */}
      {dp.count > 1 && !pageBadge && (
        <div className="absolute bottom-2 right-3 text-[11px] opacity-40" style={{ color: dp.opts.style.lyricsColor }}>
          {dp.page + 1}/{dp.count}
        </div>
      )}
      {overlay && <div className="absolute inset-0">{overlay}</div>}
    </div>
  )
}

function stopBoxes(stop: Stop, pages: DisplayPage[], box: Box, fit: 'page' | 'width' | 'height', gap: number, zoom: number): Box[] {
  const z = (b: Box) => ({ width: b.width * zoom, height: b.height * zoom })
  if (stop.kind === 'half') {
    const a = pages[stop.bottom]
    return [z(fitPage(a.aspect, box, fit))]
  }
  return fitSpread(stop.pages.map((i) => pages[i].aspect), box, fit, gap).map(z)
}

function PagedStop({ stop, pages, box, fit, zoom, gap, ctx, direction, transition, touchAction }: { stop: Stop | undefined; pages: DisplayPage[]; box: Box; fit: 'page' | 'width' | 'height'; zoom: number; gap: number; ctx: PageCtx; direction: 1 | -1; transition: string; touchAction: CSSProperties['touchAction'] }) {
  if (!stop) return null
  const anim =
    transition === 'slide' ? (direction > 0 ? 'os-turn-next' : 'os-turn-prev') : transition === 'fade' ? 'os-turn-fade' : transition === 'curl' ? (direction > 0 ? 'os-turn-curl' : 'os-turn-prev') : ''
  const sizes = stopBoxes(stop, pages, box, fit, gap, zoom)
  const total = { width: sizes.reduce((a, b) => a + b.width, 0) + gap * (sizes.length - 1), height: Math.max(...sizes.map((b) => b.height)) }
  return (
    <div
      data-zoom-content
      className={`flex items-center justify-center ${anim}`}
      style={{ minWidth: '100%', minHeight: '100%', width: total.width, height: total.height, gap, margin: '0 auto', touchAction }}
    >
      {stop.kind === 'spread' ? (
        stop.pages.map((pi, i) => <DisplayPageView key={pages[pi].key} dp={pages[pi]} index={pi} size={sizes[i]} ctx={ctx} />)
      ) : (
        <div className="flex flex-col">
          <DisplayPageView dp={pages[stop.top]} index={stop.top} size={sizes[0]} ctx={ctx} clip={{ from: 0, to: stop.split }} />
          <div className="relative h-0">
            <div className="absolute inset-x-0 -top-px h-0.5 bg-[var(--os-accent)] opacity-70" />
          </div>
          <DisplayPageView dp={pages[stop.bottom]} index={stop.bottom} size={sizes[0]} ctx={ctx} clip={{ from: stop.split, to: 1 }} />
        </div>
      )}
    </div>
  )
}

function Prefetch({ stops, pos, pages, box, fit, gap }: { stops: Stop[]; pos: number; pages: DisplayPage[]; box: Box; fit: 'page' | 'width' | 'height'; gap: number }) {
  const items = prefetchPages(stops, pos)
    .filter(({ page }) => pages[page]?.type === 'file')
    .map(({ stop, slot, page }) => ({ dp: pages[page], i: page, size: stopBoxes(stops[stop], pages, box, fit, gap, 1)[slot] }))
  const ctx: PageCtx = { song: undefined, textLayoutWidth: 0, night: false, paper: 'white', annotating: false, ink: 'none', showAnnotations: false, onFollowLink: () => {} }
  return (
    <div aria-hidden className="pointer-events-none fixed -left-[20000px] top-0 opacity-0">
      {items.map(({ dp, i, size }) => (
        <DisplayPageView key={dp.key} dp={dp} index={i} size={size} ctx={ctx} priority={false} />
      ))}
    </div>
  )
}

function stripItems(el: HTMLElement, horizontal: boolean): StripItem[] {
  return [...el.querySelectorAll<HTMLElement>('[data-page]')].map((it) => ({
    page: Number(it.dataset.page),
    start: horizontal ? it.offsetLeft : it.offsetTop,
    size: horizontal ? it.offsetWidth : it.offsetHeight,
  }))
}

function ScrollStrip({ scrollRef, pages, box, fit, zoom, gap, ctx, horizontal, onPage, topPad, scrollPad, touchAction }: { scrollRef: React.RefObject<HTMLDivElement | null>; pages: DisplayPage[]; box: Box; fit: 'page' | 'width' | 'height'; zoom: number; gap: number; ctx: PageCtx; horizontal: boolean; onPage: (page: number) => void; topPad: number; scrollPad: number; touchAction: CSSProperties['touchAction'] }) {
  const [visible, setVisible] = useState<Set<number>>(() => new Set([0, 1, 2]))
  // The reading position, kept across stage resizes (rotation, window resize): the page at the leading
  // edge and how far into it. Not updated while the scroller has a size the pages aren't laid out for
  // yet, when the browser may clamp the offset.
  const anchor = useRef<StripAnchor | null>(null)
  const laidOut = useRef({ w: 0, h: 0 })
  // Report the page in view (the strip owns the element, so this is attached whenever it exists).
  const report = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const items = stripItems(el, horizontal)
    const offset = horizontal ? el.scrollLeft : el.scrollTop
    if (Math.abs(el.clientWidth - laidOut.current.w) <= 1 && Math.abs(el.clientHeight - laidOut.current.h) <= 1) anchor.current = stripAnchor(items, offset)
    onPage(pageAtOffset(items, offset + (horizontal ? el.clientWidth : el.clientHeight) * 0.3))
  }, [scrollRef, horizontal, onPage])
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.addEventListener('scroll', report, { passive: true })
    return () => el.removeEventListener('scroll', report)
  }, [scrollRef, report])
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    laidOut.current = { w: el.clientWidth, h: el.clientHeight }
    const to = anchor.current && anchorOffset(stripItems(el, horizontal), anchor.current)
    if (to == null) return
    if (horizontal) el.scrollLeft = to
    else el.scrollTop = to
    report()
  }, [scrollRef, box.width, box.height, horizontal, report])
  useEffect(() => {
    const root = scrollRef.current
    if (!root) return
    // While a zoom preview transforms the strip, pages entering or leaving the range wait for it to end,
    // except ones that come on screen: the rest would only be rendered at the old zoom for nothing.
    const pending = new Map<number, boolean>()
    let raf = 0
    const flush = () => {
      raf = 0
      const zooming = root.hasAttribute(ZOOM_PREVIEW_ATTR)
      const r = zooming ? root.getBoundingClientRect() : null
      const apply: [number, boolean][] = []
      for (const [i, on] of pending) {
        if (r) {
          const b = on ? root.querySelector(`[data-page="${i}"]`)?.getBoundingClientRect() : undefined
          if (!b || b.bottom <= r.top || b.top >= r.bottom || b.right <= r.left || b.left >= r.right) continue
        }
        apply.push([i, on])
        pending.delete(i)
      }
      if (apply.length)
        setVisible((prev) => {
          const nextSet = new Set(prev)
          for (const [i, on] of apply) {
            if (on) nextSet.add(i)
            else nextSet.delete(i)
          }
          return nextSet
        })
      if (zooming && pending.size) raf = requestAnimationFrame(flush)
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) pending.set(Number((e.target as HTMLElement).dataset.page), e.isIntersecting)
        if (!raf) flush()
      },
      { root, rootMargin: '150% 150%' },
    )
    root.querySelectorAll('[data-page]').forEach((el) => io.observe(el))
    return () => {
      io.disconnect()
      cancelAnimationFrame(raf)
    }
  }, [scrollRef, pages, horizontal]) // switching direction re-parents the pages
  // A thin seam between pages (the page-gap setting widens it); the strip starts below the top bar and
  // ends above the bottom bar so neither hides the first or last system.
  const seam = Math.max(gap, 4)
  // While annotating, horizontal pages fit below the top bars so their tops stay drawable.
  const hPad = horizontal && ctx.annotating ? topPad : 0
  const items = pages.map((dp, i) => {
    const size = horizontal ? fitPage(dp.aspect, { width: box.width, height: Math.max(1, box.height - hPad) }, 'page') : scrollPageSize(dp.aspect, box, fit, zoom)
    return (
      <div key={dp.key} data-page={i} className={horizontal ? 'flex shrink-0 snap-start items-center justify-center' : 'mx-auto'} style={horizontal ? { width: box.width, height: box.height, paddingTop: hPad, touchAction } : { width: size.width, height: size.height, marginTop: i ? seam : 0 }}>
        {visible.has(i) ? <DisplayPageView dp={dp} index={i} size={size} ctx={ctx} /> : <div style={size} className="bg-white/5" />}
      </div>
    )
  })
  return (
    <div
      ref={scrollRef}
      className={`absolute inset-0 overflow-auto ${horizontal ? 'flex snap-x snap-mandatory' : ''}`}
      style={horizontal ? { gap: Math.max(gap, 8), touchAction } : { paddingTop: topPad, paddingBottom: 56, scrollPaddingTop: scrollPad, touchAction }}
    >
      {/* The vertical strip's pages share one wrapper for the zoom preview to transform (horizontal never zooms).
          It is a static block, so the pages' offsetParent is still the scroller. */}
      {horizontal ? items : <div data-zoom-content style={{ touchAction }}>{items}</div>}
    </div>
  )
}

export { runAction }
