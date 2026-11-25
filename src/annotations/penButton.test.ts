import { describe, expect, it } from 'vitest'
import { GRID_CELL, GRID_COLS, gridPoint, gridShape, gridText, swallowsButtonStrokes } from './penButton'

describe('swallowsButtonStrokes', () => {
  it('is Android Chromium only', () => {
    expect(swallowsButtonStrokes('Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36')).toBe(true)
    expect(swallowsButtonStrokes('Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Safari/537.36')).toBe(true)
    expect(swallowsButtonStrokes('Mozilla/5.0 (Android 14; Mobile; rv:131.0) Gecko/131.0 Firefox/131.0')).toBe(false)
    expect(swallowsButtonStrokes('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36')).toBe(false)
    expect(swallowsButtonStrokes('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe(false)
    expect(swallowsButtonStrokes('')).toBe(false)
  })
})

describe('the sheet', () => {
  it('has square cells: a fixed number across, rows by the page shape', () => {
    expect(gridShape(800, 800)).toEqual({ cols: GRID_COLS, rows: GRID_COLS })
    expect(gridShape(412, 786).rows).toBe(Math.round((GRID_COLS * 786) / 412))
    // The same page zoomed in has the same cells.
    expect(gridShape(1648, 3144)).toEqual(gridShape(412, 786))
    // Not laid out yet, or absurdly tall: still a usable shape.
    expect(gridShape(0, 0).rows).toBe(1)
    expect(gridShape(10, 100_000).rows).toBe(400)
  })

  it('is rows of blank cells, one cell per code unit', () => {
    const t = gridText(4, 3)
    expect(t).toBe([GRID_CELL.repeat(4), GRID_CELL.repeat(4), GRID_CELL.repeat(4)].join('\n'))
    expect(GRID_CELL).toHaveLength(1)
    expect(t).toHaveLength(3 * 5 - 1)
    // Nothing a search or a screen could show: no letters, digits or white space.
    expect(/[\s\w]/.test(GRID_CELL)).toBe(false)
  })
})

describe('gridPoint (selection offset → page position)', () => {
  const cols = 4
  const rows = 3

  it('maps a boundary to the edge between two cells, at the middle of its row', () => {
    expect(gridPoint(0, cols, rows)).toEqual({ x: 0, y: 0.5 / 3 })
    expect(gridPoint(2, cols, rows)).toEqual({ x: 0.5, y: 0.5 / 3 })
    // After the last cell of a line: the right edge.
    expect(gridPoint(4, cols, rows)).toEqual({ x: 1, y: 0.5 / 3 })
    // The line break is one more offset: the next line starts after it.
    expect(gridPoint(5, cols, rows)).toEqual({ x: 0, y: 1.5 / 3 })
    expect(gridPoint(12, cols, rows)).toEqual({ x: 0.5, y: 2.5 / 3 })
    // The very end of the text.
    expect(gridPoint(14, cols, rows)).toEqual({ x: 1, y: 2.5 / 3 })
  })

  it('round-trips every boundary of a real sheet', () => {
    const { cols, rows } = gridShape(412, 786)
    const text = gridText(cols, rows)
    for (const [col, row] of [[0, 0], [17, 3], [cols, 0], [cols - 1, rows - 1], [cols, rows - 1]]) {
      const offset = row * (cols + 1) + col
      expect(offset).toBeLessThanOrEqual(text.length)
      const p = gridPoint(offset, cols, rows)!
      expect(p.x * cols).toBeCloseTo(col)
      expect(p.y * rows - 0.5).toBeCloseTo(row)
    }
  })

  it('rejects offsets outside the text', () => {
    expect(gridPoint(-1, cols, rows)).toBeNull()
    expect(gridPoint(15, cols, rows)).toBeNull()
    expect(gridPoint(1.5, cols, rows)).toBeNull()
    expect(gridPoint(Number.NaN, cols, rows)).toBeNull()
  })

  it('stays inside the page', () => {
    const { cols, rows } = gridShape(1000, 1414)
    for (let o = 0; o < rows * (cols + 1); o += 37) {
      const p = gridPoint(o, cols, rows)!
      expect(p.x).toBeGreaterThanOrEqual(0)
      expect(p.x).toBeLessThanOrEqual(1)
      expect(p.y).toBeGreaterThan(0)
      expect(p.y).toBeLessThan(1)
    }
  })
})
