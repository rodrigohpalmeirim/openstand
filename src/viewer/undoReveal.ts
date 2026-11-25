/**
 * Undo and redo work on the whole opened song, so a step can change a page that is not on screen. These
 * decide which page the viewer shows then. Pure: the viewer says what is where.
 */
import type { Stop, StripItem } from './layout'

/**
 * The page number a display page's annotations are stored under (the last part of an annotation page key,
 * see `pageKey`): a file's own page, 1000 + n for the n-th page of a paginated text, 2000 + n for ABC.
 */
export function annotationPage(dp: { type: 'file' | 'text' | 'abc' | 'pending'; page?: number }): number {
  return dp.type === 'file' ? (dp.page ?? 0) : dp.type === 'text' ? 1000 + (dp.page ?? 0) : dp.type === 'abc' ? 2000 + (dp.page ?? 0) : -1
}

/** The display pages a stop of a paged layout shows. */
export function stopPages(stop: Stop | undefined): number[] {
  if (!stop) return []
  return stop.kind === 'spread' ? stop.pages : [stop.top, stop.bottom]
}

/** How much of a page (or of the view, for a page longer than it) must show for the page to count as on screen. */
export const IN_VIEW_SHARE = 0.25

/**
 * The pages of a scroll strip that are on screen: `offset` is the scroll offset and `length` the size of
 * the view along the scroll axis. A sliver at the edge is not "on screen".
 */
export function pagesInView(items: StripItem[], offset: number, length: number): number[] {
  return items
    .filter((it) => {
      const shown = Math.min(it.start + it.size, offset + length) - Math.max(it.start, offset)
      return it.size > 0 && length > 0 && shown >= IN_VIEW_SHARE * Math.min(it.size, length) - 0.5
    })
    .map((it) => it.page)
}

/**
 * The display page to go to after an undo or redo, or null to stay put.
 *
 * `changed` are the annotation page keys the step changed, `order[i]` is the annotation page key of display
 * page `i` (a page can be in a song's order more than once, or not at all), `visible` the display pages on
 * screen. When one of the changed pages is on screen, or none of them is in the order, nothing moves;
 * otherwise the first changed page in display order comes up.
 */
export function pageToReveal(changed: Iterable<string>, order: readonly string[], visible: Iterable<number>): number | null {
  const keys = new Set(changed)
  if (!keys.size) return null
  for (const i of visible) if (keys.has(order[i])) return null
  const first = order.findIndex((k) => keys.has(k))
  return first < 0 ? null : first
}
