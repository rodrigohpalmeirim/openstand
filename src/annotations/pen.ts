/**
 * Pen presence while reading. A pen always writes; fingers, pedals and keys always navigate. A pen
 * coming near the screen (hover) or touching it wakes the quick palette; it goes back to sleep a few
 * seconds after the pen was last seen, and the tool falls back to the pen.
 *
 * This file is the contract between the input side (viewer, annotation layer) and the palette UI.
 */
import { useEffect } from 'react'
import { create } from 'zustand'
import { settings, useSettings } from '../state/settings'
import { useViewer } from '../state/viewer'
import { flush, useAnnotUI, type TempTool } from './store'

export interface PenState {
  /** The quick palette is showing: a pen is near, or was used moments ago. Always false in the full annotation mode. */
  awake: boolean
  /** A pen is in range (hovering or touching) and moved recently: finger input on the page is ignored. */
  present: boolean
  /** A pen was used on this device since the app started. */
  seen: boolean
}

export const usePen = create<PenState>(() => ({ awake: false, present: false, seen: false }))

/* ------------------------------------------------------------ State machine */

export const PEN_TIMING = {
  /** A hovering pen wakes the palette once it has been in range this long (a pen passing by doesn't). */
  dwell: 150,
  /** The palette sleeps this long after the last pen event or poke. */
  idle: 4000,
  /** A pen in range counts as present for this long after its last event (a pen lying on the glass sends none). */
  recent: 2000,
  /** A pen that reports no hover counts as present for this long after its last contact event. */
  palm: 800,
} as const

export interface PenModel {
  awake: boolean
  /** The pen is touching the screen. */
  down: boolean
  /** The pen is hovering or touching, as far as its events say. */
  inRange: boolean
  /** It reported hover since it came into range (many pens and tablets never do). */
  hovered: boolean
  /** When it came into range. */
  rangeSince: number
  /** Last pen event of any kind. */
  lastEvent: number
  /** Last event while touching (down, move, up). */
  lastContact: number
  /** Last pen event or poke: the idle countdown runs from here. */
  lastActivity: number
  /** Dismissed by hand: hover alone doesn't wake it again until the pen leaves range or touches. */
  snoozed: boolean
}

export const PEN_IDLE: PenModel = {
  awake: false,
  down: false,
  inRange: false,
  hovered: false,
  rangeSince: 0,
  lastEvent: -Infinity,
  lastContact: -Infinity,
  lastActivity: -Infinity,
  snoozed: false,
}

export type PenEvent = {
  /**
   * hover: a pen event without contact · down/move/up: contact · leave: the pen left range ·
   * poke: someone used the palette · sleep: dismiss now · tick: time passed.
   */
  type: 'hover' | 'down' | 'move' | 'up' | 'leave' | 'poke' | 'sleep' | 'tick'
  /** Timestamp in ms (any monotonic clock). */
  t: number
}

export interface PenEnv {
  /** The full annotation mode is on: its toolbar replaces the palette, so nothing wakes. */
  explicit: boolean
  /** Something keeps the palette up: a `holdAwake()`, a text being edited, a selection, a gesture in progress. */
  held: boolean
}

export function penReduce(m: PenModel, e: PenEvent, env: PenEnv): PenModel {
  const t = e.t
  let n = m
  const seen = (contact: boolean): PenModel => ({
    ...m,
    inRange: true,
    rangeSince: m.inRange ? m.rangeSince : t,
    lastEvent: t,
    lastActivity: t,
    lastContact: contact ? t : m.lastContact,
  })
  switch (e.type) {
    case 'hover':
      // A hover event while "down" means the lift was missed.
      n = { ...seen(false), hovered: true, down: false }
      break
    case 'down':
    case 'move':
      n = { ...seen(true), down: true, awake: true, snoozed: false }
      break
    case 'up':
      n = { ...seen(true), down: false }
      break
    case 'leave':
      // A pen that hovers is gone the moment it leaves; one that doesn't "leaves" at every lift, so its
      // palm window runs on from the last contact.
      n = { ...m, inRange: false, down: false, hovered: false, snoozed: false, lastActivity: t, lastContact: m.hovered ? -Infinity : m.lastContact }
      break
    case 'poke':
      n = { ...m, lastActivity: t }
      break
    case 'sleep':
      n = m.awake ? { ...m, awake: false, snoozed: m.inRange } : m
      break
    case 'tick':
      break
  }
  if (env.explicit) return n.awake ? { ...n, awake: false } : n
  if (!n.awake) {
    // In range for the dwell and still sending events: a pen left lying on the glass doesn't wake anything.
    const dwelt = n.inRange && n.hovered && !n.snoozed && t - n.rangeSince >= PEN_TIMING.dwell && t - n.lastEvent < PEN_TIMING.recent
    if (dwelt) n = { ...n, awake: true }
  } else if (!n.down && !env.held && t - n.lastActivity >= PEN_TIMING.idle) {
    n = { ...n, awake: false }
  }
  return n
}

/** Fingers on the page are ignored while this is true (see `PenState.present`). */
export function penPresent(m: PenModel, now: number): boolean {
  if (m.down) return true
  if (m.inRange && m.hovered) return now - m.lastEvent < PEN_TIMING.recent
  return !m.hovered && now - m.lastContact < PEN_TIMING.palm
}

/** When the state next changes by time alone (wake after the dwell, sleep, presence running out), or null. */
export function penDeadline(m: PenModel, now: number, env: PenEnv): number | null {
  const at: number[] = []
  if (!m.awake && !env.explicit && m.inRange && m.hovered && !m.snoozed) at.push(m.rangeSince + PEN_TIMING.dwell)
  if (m.awake && !m.down && !env.held) at.push(m.lastActivity + PEN_TIMING.idle)
  if (!m.down) {
    if (m.inRange && m.hovered) at.push(m.lastEvent + PEN_TIMING.recent)
    else if (!m.hovered) at.push(m.lastContact + PEN_TIMING.palm)
  }
  // A deadline that just passed still needs its tick; older ones have been handled.
  const due = at.filter((x) => Number.isFinite(x) && x > now - 1)
  return due.length ? Math.max(now, Math.min(...due)) : null
}

/* ----------------------------------------------------------------- Runtime */

let model: PenModel = PEN_IDLE
let enabled = false
let holds = 0
/** Between a pen's pointerdown and its pointerup/pointercancel. */
let touching = false
/** What a hovering pen holds: its side button, or its eraser end towards the screen. */
let hoverHold: PenHold | null = null
/** The pen's last hover event had the side button held (unlike `hoverHold`, not forgotten when presence runs out). */
let sideSeen = false
let timer: ReturnType<typeof setTimeout> | undefined
let timerAt = Infinity

const clock = () => performance.now()
// A text being typed or a selection waiting to be moved or deleted keeps the palette up: both are unfinished.
const env = (): PenEnv => {
  const ui = useAnnotUI.getState()
  return { explicit: useViewer.getState().annotating, held: holds > 0 || !!ui.editing || !!ui.selection }
}

/** Back to the resting state: the pen tool (its colour and width are kept), nothing selected, everything saved. */
export function restPen() {
  if (settings().annotations.tool !== 'pen') useSettings.getState().setIn('annotations', { tool: 'pen' })
  const ui = useAnnotUI.getState()
  if (ui.selection || ui.tempTool) useAnnotUI.setState({ selection: null, tempTool: null })
  void flush()
}

function publish(was: boolean) {
  const now = clock()
  const next = { awake: model.awake, present: enabled && penPresent(model, now) }
  // A pen that went away with its button held sends nothing more: the button goes with it.
  if (hoverHold && !next.present) setHover(null)
  const cur = usePen.getState()
  if (cur.awake !== next.awake || cur.present !== next.present) usePen.setState(next)
  // Entering the full mode hides the palette without a reset: the chosen tool carries over to the toolbar.
  if (was && !model.awake && !useViewer.getState().annotating) restPen()
  schedule(now)
}

function schedule(now: number) {
  const at = enabled ? penDeadline(model, now, env()) : null
  if (at === null) {
    clearTimeout(timer)
    timer = undefined
    timerAt = Infinity
    return
  }
  // Pen events arrive hundreds of times a second and only ever push deadlines back: a timer that fires
  // early just ticks and re-arms, so it is replaced only when something is due sooner.
  if (timer !== undefined && timerAt <= at) return
  clearTimeout(timer)
  timerAt = at
  timer = setTimeout(() => {
    timer = undefined
    timerAt = Infinity
    dispatch('tick')
  }, Math.max(0, at - now) + 1)
}

function dispatch(type: PenEvent['type']) {
  if (!enabled) return
  const was = model.awake
  model = penReduce(model, { type, t: clock() }, env())
  publish(was)
}

/** Restart the idle countdown, e.g. on any interaction with the palette. */
export function pokePen(): void {
  dispatch('poke')
}

/** Keep the palette awake until the returned function is called (open popover, palette being dragged). */
export function holdAwake(): () => void {
  let released = false
  holds++
  schedule(clock())
  return () => {
    if (released) return
    released = true
    holds--
    // The countdown starts over once nothing holds it.
    dispatch('poke')
  }
}

/** Put the palette to sleep now. */
export function sleepPen(): void {
  dispatch('sleep')
}

/** Exact presence right now (the store's `present` can trail by a timer tick). */
export function isPenPresent(): boolean {
  return enabled && penPresent(model, clock())
}

/** This pointer is a pen that writes on the page: it never taps, turns pages or follows links. */
export function penWrites(e: PointerEvent): boolean {
  return enabled && e.pointerType === 'pen'
}

/** Palm rejection: a touch that lands while a pen is present is not a gesture, for its whole life. */
export function touchBlockedByPen(e: PointerEvent): boolean {
  return e.pointerType === 'touch' && settings().annotations.palmRejection && isPenPresent()
}

export interface PenSignal {
  /** What the reducer is told, if anything. */
  event: PenEvent['type'] | null
  /** The pen is on the glass after this event. */
  touching: boolean
  /** The side button of a hovering pen: held, released, or (null) not told by this event. */
  button: boolean | null
}

/**
 * What a pen's pointer event says. Contact is what lies between a pointerdown and its pointerup or
 * pointercancel, not "some button is down": Chrome on Android reports the side button of a hovering pen
 * as `buttons` on plain moves, without a pointerdown. Read as contact, such a pen would stay "down" for
 * good once it left with the button held (nothing reports that), blocking fingers and keeping the palette up.
 */
export function penSignal(type: string, buttons: number, hasRelatedTarget: boolean, touching: boolean): PenSignal {
  switch (type) {
    case 'pointerdown':
      return { event: 'down', touching: true, button: null }
    case 'pointermove':
      if (touching && buttons) return { event: 'move', touching: true, button: null }
      // No button while "touching": the lift was missed.
      return { event: 'hover', touching: false, button: buttons !== 0 }
    case 'pointerup':
    case 'pointercancel':
      return { event: 'up', touching: false, button: null }
    case 'pointerout':
      // No related target: the pen left hover range. (Chrome on Android sends this at every lift instead,
      // also while the pen still hovers, and nothing when it really leaves: the timers cover that.)
      return { event: hasRelatedTarget ? null : 'leave', touching, button: null }
  }
  return { event: null, touching, button: null }
}

export type PenHold = 'side' | 'eraser'

/**
 * What the `buttons` of a hovering pen say it holds: 32 is the eraser end; anything else is the side
 * (barrel) button, which desktop browsers report as 2 and Chrome on Android as 1.
 */
export function penHold(buttons: number): PenHold | null {
  return buttons & 32 ? 'eraser' : buttons ? 'side' : null
}

/** The tool the pen's side button stands for (`annotations.penButton`); null when it is set to do nothing. */
export function sideButtonTool(): TempTool | null {
  const b = settings().annotations.penButton
  return b === 'none' ? null : b
}

const holdTool = (hold: PenHold | null): TempTool | null => (hold === 'eraser' ? 'eraser' : hold === 'side' ? sideButtonTool() : null)

/** The side button of a hovering pen is held: the contact that follows uses `sideButtonTool()`. */
export const penButtonHeld = () => hoverHold === 'side'

/** The tool a hovering pen will use instead of the current one when it touches (see `tempTool`). */
export const penHoverTool = (): TempTool | null => holdTool(hoverHold)

function setHover(hold: PenHold | null) {
  const tool = holdTool(hold)
  // The editor clears the temporary tool when a stroke ends; a button still held puts it back.
  if (hold === hoverHold && (!hold || useAnnotUI.getState().tempTool === tool)) return
  hoverHold = hold
  if (useAnnotUI.getState().tempTool !== tool) useAnnotUI.setState({ tempTool: tool })
}

function onPointer(e: PointerEvent) {
  if (e.pointerType !== 'pen') return
  if (!usePen.getState().seen) usePen.setState({ seen: true })
  const s = penSignal(e.type, e.buttons, !!e.relatedTarget, touching)
  touching = s.touching
  if (s.button !== null) {
    const hold = s.button ? penHold(e.buttons) : null
    sideSeen = hold === 'side'
    if (enabled) setHover(hold)
  }
  if (!s.event) return
  dispatch(s.event)
}

/**
 * Chrome on Android keeps a stroke made with the side button held to itself and asks for a context menu
 * when the pen lifts (`penButton.ts` makes use of that stroke where the button does something). Whatever
 * the button is set to, also nothing, there is no menu for it here. A finger's long press is not this.
 */
function onMenu(e: Event) {
  if (sideSeen && (e as PointerEvent).pointerType !== 'touch') e.preventDefault()
}

/**
 * Contact reported by something other than pointer events (a stroke the browser kept to itself, traced
 * another way, see `penButton.ts`): the palette wakes and palms are rejected as for any other stroke.
 */
export function penContact(type: 'down' | 'move' | 'up') {
  if (!enabled) return
  touching = type !== 'up'
  dispatch(type)
}

const POINTER_EVENTS = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerout'] as const

// Leaving the full annotation mode rests the tool like falling asleep does.
useViewer.subscribe((v, prev) => {
  if (prev.annotating && !v.annotating) restPen()
})

/**
 * Track the pen while a song is open (`on`; off under performance lock). Mounted once, by the viewer.
 * Listens in the capture phase on the window, so the state is current before any handler on the page runs.
 */
export function usePenPresence(on: boolean) {
  useEffect(() => {
    if (!on) return
    enabled = true
    model = PEN_IDLE
    for (const t of POINTER_EVENTS) window.addEventListener(t, onPointer, true)
    window.addEventListener('contextmenu', onMenu, true)
    // Entering or leaving the full mode, or a text edit or a selection ending, changes what the timers wait for.
    const unViewer = useViewer.subscribe((v, prev) => {
      if (v.annotating !== prev.annotating) dispatch('tick')
    })
    const unEdit = useAnnotUI.subscribe((u, prev) => {
      if (!u.editing !== !prev.editing) dispatch(u.editing ? 'tick' : 'poke')
      else if (!u.selection !== !prev.selection) dispatch(u.selection ? 'tick' : 'poke')
    })
    return () => {
      for (const t of POINTER_EVENTS) window.removeEventListener(t, onPointer, true)
      window.removeEventListener('contextmenu', onMenu, true)
      sideSeen = false
      unViewer()
      unEdit()
      const was = model.awake
      model = PEN_IDLE
      touching = false
      setHover(null)
      enabled = false
      publish(was)
    }
  }, [on])
}
