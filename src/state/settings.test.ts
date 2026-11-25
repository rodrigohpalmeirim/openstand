import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, mergeSettings, migrateSettings, SETTINGS_VERSION } from './settings'

describe('mergeSettings', () => {
  it('returns defaults for empty or garbage input', () => {
    expect(mergeSettings(undefined)).toEqual(DEFAULT_SETTINGS)
    expect(mergeSettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(mergeSettings('nope')).toEqual(DEFAULT_SETTINGS)
    expect(mergeSettings([1, 2])).toEqual(DEFAULT_SETTINGS)
  })

  it('fills in fields added after the data was saved', () => {
    const s = mergeSettings({ theme: 'dark', display: { nightMode: true } })
    expect(s.theme).toBe('dark')
    expect(s.display.nightMode).toBe(true)
    expect(s.display.fit).toBe(DEFAULT_SETTINGS.display.fit)
    expect(s.faceGestures.cooldownMs).toBe(DEFAULT_SETTINGS.faceGestures.cooldownMs)
    expect(s.accent).toBe('ember')
  })

  it('drops values of the wrong type', () => {
    const s = mergeSettings({ display: { pageGap: 'wide', keepScreenOn: 'yes', brightness: Number.NaN }, visibleGroups: 'artists' })
    expect(s.display.pageGap).toBe(DEFAULT_SETTINGS.display.pageGap)
    expect(s.display.keepScreenOn).toBe(DEFAULT_SETTINGS.display.keepScreenOn)
    expect(s.display.brightness).toBe(DEFAULT_SETTINGS.display.brightness)
    expect(s.visibleGroups).toEqual(DEFAULT_SETTINGS.visibleGroups)
  })

  it('gives existing installs the default pen side button and repairs values it does not know', () => {
    expect(DEFAULT_SETTINGS.annotations.penButton).toBe('eraser')
    // Saved before the setting existed.
    expect(mergeSettings({ annotations: { stylusOnly: true } }).annotations).toMatchObject({ stylusOnly: true, penButton: 'eraser' })
    expect(mergeSettings({ annotations: { penButton: 'select' } }).annotations.penButton).toBe('select')
    expect(mergeSettings({ annotations: { penButton: 'none' } }).annotations.penButton).toBe('none')
    // From a newer version, or a damaged file.
    expect(mergeSettings({ annotations: { penButton: 'lasso' } }).annotations.penButton).toBe('eraser')
    expect(mergeSettings({ annotations: { penButton: 2 } }).annotations.penButton).toBe('eraser')
    expect(mergeSettings({ annotations: { penButton: null } }).annotations.penButton).toBe('eraser')
  })

  it('replaces arrays instead of merging them', () => {
    const s = mergeSettings({ listFields: ['albums'] })
    expect(s.listFields).toEqual(['albums'])
  })

  it('keeps user-defined record keys', () => {
    const s = mergeSettings({ fieldLabels: { custom: 'Arranger' } })
    expect(s.fieldLabels).toEqual({ custom: 'Arranger' })
  })

  it('repairs unknown actions and duplicate key bindings', () => {
    const s = mergeSettings({
      pageTurn: {
        zones: { tl: 'explode' },
        swipeLeft: 'teleport',
        keys: [
          { key: 'KeyX', action: 'nextPage' },
          { key: 'KeyX', action: 'nextPage' },
          { key: 'KeyY', action: 'bogus' },
          { key: '', action: 'nextPage' },
          null,
        ],
      },
      faceGestures: { sensitivity: 7, mouthAction: 'zzz' },
    })
    expect(s.pageTurn.zones.tl).toBe('none')
    expect(s.pageTurn.zones.tr).toBe('nextPage')
    expect(s.pageTurn.swipeLeft).toBe('none')
    expect(s.pageTurn.keys).toEqual([{ key: 'KeyX', action: 'nextPage' }])
    expect(s.faceGestures.gestures.turnRight.sensitivity).toBe(1)
    expect(s.faceGestures.gestures.mouthOpen.action).toBe('none')
  })
})

describe('migrateSettings', () => {
  it('upgrades v1 space-bar bindings stored by key', () => {
    const v1 = { pageTurn: { keys: [{ key: ' ', action: 'nextPage' }, { key: 'Spacebar', action: 'nextPage', long: true }] } }
    const s = migrateSettings(v1, 1)
    expect(s.pageTurn.keys.slice(0, 2)).toEqual([
      { key: 'Space', action: 'nextPage' },
      { key: 'Space', action: 'nextPage', long: true },
    ])
  })

  it('moves the old default two- and three-finger taps to undo and redo', () => {
    const v2 = { pageTurn: { twoFingerTap: 'resetZoom', threeFingerTap: 'toggleAnnotate', swipeUp: 'resetZoom' } }
    const s = migrateSettings(v2, 2)
    expect(s.pageTurn.twoFingerTap).toBe('undoAnnotation')
    expect(s.pageTurn.threeFingerTap).toBe('redoAnnotation')
    // Only those two bindings move.
    expect(s.pageTurn.swipeUp).toBe('resetZoom')
    // Older data goes through every step.
    expect(migrateSettings(v2, 1).pageTurn.twoFingerTap).toBe('undoAnnotation')
  })

  it('keeps multi-finger taps the user chose', () => {
    const s = migrateSettings({ pageTurn: { twoFingerTap: 'toggleNightMode', threeFingerTap: 'none' } }, 2)
    expect(s.pageTurn.twoFingerTap).toBe('toggleNightMode')
    expect(s.pageTurn.threeFingerTap).toBe('none')
    // Each binding on its own: one changed, one still the old default.
    const mixed = migrateSettings({ pageTurn: { twoFingerTap: 'resetZoom', threeFingerTap: 'nextSong' } }, 2)
    expect(mixed.pageTurn.twoFingerTap).toBe('undoAnnotation')
    expect(mixed.pageTurn.threeFingerTap).toBe('nextSong')
  })

  it('does not touch the taps of data already at the current version', () => {
    // Someone who picks "reset zoom" again after the upgrade keeps it.
    const s = migrateSettings({ pageTurn: { twoFingerTap: 'resetZoom', threeFingerTap: 'toggleAnnotate' } }, SETTINGS_VERSION)
    expect(s.pageTurn.twoFingerTap).toBe('resetZoom')
    expect(s.pageTurn.threeFingerTap).toBe('toggleAnnotate')
  })

  it('gives new installs the new defaults', () => {
    expect(DEFAULT_SETTINGS.pageTurn.twoFingerTap).toBe('undoAnnotation')
    expect(DEFAULT_SETTINGS.pageTurn.threeFingerTap).toBe('redoAnnotation')
    expect(SETTINGS_VERSION).toBe(4)
  })

  const UNDO_KEYS = [
    { key: 'Ctrl+KeyZ', action: 'undoAnnotation' },
    { key: 'Meta+KeyZ', action: 'undoAnnotation' },
    { key: 'Ctrl+Shift+KeyZ', action: 'redoAnnotation' },
    { key: 'Meta+Shift+KeyZ', action: 'redoAnnotation' },
    { key: 'Ctrl+KeyY', action: 'redoAnnotation' },
  ]

  it('binds undo and redo to the usual shortcuts by default', () => {
    expect(DEFAULT_SETTINGS.pageTurn.keys.filter((k) => /Annotation$/.test(k.action))).toEqual(UNDO_KEYS)
  })

  it('appends the undo and redo shortcuts to a key list saved before v4', () => {
    const own = [{ key: 'PageDown', action: 'nextPage' }, { key: 'KeyZ', action: 'resetZoom' }]
    const s = migrateSettings({ pageTurn: { keys: own } }, 3)
    expect(s.pageTurn.keys).toEqual([...own, ...UNDO_KEYS])
    // Older data goes through every step, and an emptied list gets them too.
    expect(migrateSettings({ pageTurn: { keys: [{ key: ' ', action: 'nextPage' }] } }, 1).pageTurn.keys).toEqual([{ key: 'Space', action: 'nextPage' }, ...UNDO_KEYS])
    expect(migrateSettings({ pageTurn: { keys: [] } }, 3).pageTurn.keys).toEqual(UNDO_KEYS)
  })

  it('leaves a shortcut alone that is already bound, whatever it does', () => {
    const own = [
      { key: 'Ctrl+KeyZ', action: 'prevPage' },
      { key: 'Ctrl+KeyY', action: 'nextPage', long: true },
    ]
    const s = migrateSettings({ pageTurn: { keys: own } }, 3)
    expect(s.pageTurn.keys).toEqual([...own, UNDO_KEYS[1], UNDO_KEYS[2], UNDO_KEYS[3]])
  })

  it('does not add the shortcuts again to data already at the current version', () => {
    // Someone who removed them after the upgrade keeps them removed.
    const own = [{ key: 'PageDown', action: 'nextPage' }]
    expect(migrateSettings({ pageTurn: { keys: own } }, SETTINGS_VERSION).pageTurn.keys).toEqual(own)
  })

  it('is a no-op merge for current data', () => {
    const s = migrateSettings({ ...DEFAULT_SETTINGS, theme: 'light' }, SETTINGS_VERSION)
    expect(s).toEqual({ ...DEFAULT_SETTINGS, theme: 'light' })
  })

  it('treats missing data as defaults', () => {
    expect(migrateSettings(undefined, 0)).toEqual(DEFAULT_SETTINGS)
  })
})
