import { describe, expect, it } from 'vitest'
import { computeStops, type StripItem } from './layout'
import { annotationPage, pagesInView, pageToReveal, stopPages } from './undoReveal'

const key = (file: string, page: number) => `song:${file}:${page}`

describe('annotationPage (where a display page keeps its annotations)', () => {
  it('is the file page, offset for paginated text and ABC', () => {
    expect(annotationPage({ type: 'file', page: 7 })).toBe(7)
    expect(annotationPage({ type: 'text', page: 0 })).toBe(1000)
    expect(annotationPage({ type: 'text', page: 3 })).toBe(1003)
    expect(annotationPage({ type: 'abc', page: 2 })).toBe(2002)
    // A one-page ABC file has no page number.
    expect(annotationPage({ type: 'abc' })).toBe(2000)
    // A file still downloading has no annotations to show.
    expect(annotationPage({ type: 'pending' })).toBe(-1)
  })
})

describe('stopPages', () => {
  it('lists what a stop shows', () => {
    expect(stopPages({ kind: 'spread', pages: [4, 5] })).toEqual([4, 5])
    // A half-page stop shows the top of the next page over the bottom of the current one.
    expect(stopPages({ kind: 'half', top: 3, bottom: 2, split: 0.5 })).toEqual([3, 2])
    expect(stopPages(undefined)).toEqual([])
  })

  it('covers every stop of every paged layout', () => {
    expect(computeStops(5, 'double').map(stopPages)).toEqual([[0, 1], [2, 3], [4]])
    expect(computeStops(3, 'halfPage').map(stopPages)).toEqual([[0], [1, 0], [1], [2, 1], [2]])
  })
})

describe('pagesInView (scroll modes)', () => {
  // Five pages of 1000 with a seam of 10, in a view of 800.
  const items: StripItem[] = [0, 1, 2, 3, 4].map((page) => ({ page, start: page * 1010, size: 1000 }))

  it('is the pages that show a real part of themselves', () => {
    expect(pagesInView(items, 0, 800)).toEqual([0])
    // 500 of page 0 and 290 of page 1: both.
    expect(pagesInView(items, 500, 800)).toEqual([0, 1])
    // 100 of page 1 at the bottom is a sliver (a quarter of the view is 200).
    expect(pagesInView(items, 310, 800)).toEqual([0])
    expect(pagesInView(items, 410, 800)).toEqual([0, 1])
    expect(pagesInView(items, 4040, 800)).toEqual([4])
  })

  it('counts a short page that shows whole, and a quarter of it', () => {
    const short: StripItem[] = [
      { page: 0, start: 0, size: 100 },
      { page: 1, start: 110, size: 100 },
      { page: 2, start: 220, size: 2000 },
    ]
    expect(pagesInView(short, 0, 800)).toEqual([0, 1, 2])
    // 30 of page 0's 100 still show.
    expect(pagesInView(short, 70, 800)).toEqual([0, 1, 2])
    expect(pagesInView(short, 90, 800)).toEqual([1, 2])
  })

  it('is the same along either axis and empty for nothing', () => {
    expect(pagesInView([], 0, 800)).toEqual([])
    expect(pagesInView(items, 0, 0)).toEqual([])
    // A horizontal strip: one page per screen, snapped.
    const strip: StripItem[] = [0, 1, 2].map((page) => ({ page, start: page * 808, size: 800 }))
    expect(pagesInView(strip, 808, 800)).toEqual([1])
  })
})

describe('pageToReveal (undo and redo show the page they changed)', () => {
  const order = [key('a', 0), key('a', 1), key('a', 2), key('b', 1000), key('b', 1001)]

  it('stays put when a changed page is on screen', () => {
    expect(pageToReveal([key('a', 1)], order, [1])).toBeNull()
    expect(pageToReveal([key('a', 1)], order, [0, 1])).toBeNull()
    // One of several changed pages is enough.
    expect(pageToReveal([key('a', 2), key('b', 1001)], order, [4])).toBeNull()
  })

  it('goes to the changed page when it is off screen', () => {
    expect(pageToReveal([key('a', 2)], order, [0])).toBe(2)
    expect(pageToReveal([key('a', 0)], order, [3, 4])).toBe(0)
    expect(pageToReveal([key('b', 1001)], order, [0, 1])).toBe(4)
  })

  it('goes to the first changed page in display order, whatever order the step lists them in', () => {
    expect(pageToReveal([key('b', 1000), key('a', 1)], order, [0])).toBe(1)
    expect(pageToReveal(new Set([key('b', 1001), key('a', 2)]), order, [0])).toBe(2)
  })

  it('handles a page that is in the order more than once', () => {
    // Page a:0 is repeated after a:1 (a da capo): display pages 0 and 2.
    const repeated = [key('a', 0), key('a', 1), key('a', 0), key('a', 2)]
    // Either copy on screen is the page on screen.
    expect(pageToReveal([key('a', 0)], repeated, [2])).toBeNull()
    expect(pageToReveal([key('a', 0)], repeated, [0])).toBeNull()
    // Neither is: the first copy comes up.
    expect(pageToReveal([key('a', 0)], repeated, [1])).toBe(0)
    expect(pageToReveal([key('a', 0)], repeated, [3])).toBe(0)
  })

  it('does nothing for pages that are not in the order', () => {
    // A page left out of the song's page order, or a text page from before the text was re-flowed.
    expect(pageToReveal([key('a', 9)], order, [0])).toBeNull()
    expect(pageToReveal([key('b', 1007)], order, [0])).toBeNull()
    // …but still goes to one that is.
    expect(pageToReveal([key('a', 9), key('a', 2)], order, [0])).toBe(2)
  })

  it('does nothing for a step that changed no page, or with nothing laid out', () => {
    expect(pageToReveal([], order, [0])).toBeNull()
    expect(pageToReveal([key('a', 1)], [], [])).toBeNull()
    // Nothing known to be on screen (not laid out yet): the changed page still comes up.
    expect(pageToReveal([key('a', 1)], order, [])).toBe(1)
  })

  it('ignores display pages on screen that are outside the order', () => {
    expect(pageToReveal([key('a', 1)], order, [99])).toBe(1)
  })
})
