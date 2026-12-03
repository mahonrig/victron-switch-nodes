const m = require('../lib/mapping')

const presets = [{ id: 1, name: 'Aurora' }, { id: 3, name: 'Porch' }]

test('parsePresets skips slot 0 and empty entries, sorts by id', () => {
  expect(m.parsePresets({ 0: {}, 3: { n: 'Porch' }, 1: { n: 'Aurora' }, 2: {}, 7: { bri: 1 } }))
    .toEqual([{ id: 1, name: 'Aurora' }, { id: 3, name: 'Porch' }, { id: 7, name: 'Preset 7' }])
  expect(m.presetLabels(presets)).toEqual(['Solid', 'Aurora', 'Porch'])
})

test('brightness scaling', () => {
  expect(m.toWledBri(100)).toBe(255)
  expect(m.toWledBri(0)).toBe(1)
  expect(m.toVenusBri(255)).toBe(100)
  expect(m.toVenusBri(1)).toBe(1)
  expect(m.toVenusBri(0)).toBe(0)
  for (let b = 1; b <= 100; b++) expect(m.toVenusBri(m.toWledBri(b))).toBe(b)
})

test('hasWhiteChannel', () => {
  expect(m.hasWhiteChannel({ leds: { lc: 1 } })).toBe(false)
  expect(m.hasWhiteChannel({ leds: { lc: 3 } })).toBe(true)
  expect(m.hasWhiteChannel({ leds: { rgbw: true } })).toBe(true)
  expect(m.hasWhiteChannel({})).toBe(false)
})

test('wledToVenus maps state, colour and preset', () => {
  const state = { on: true, bri: 255, ps: 3, mainseg: 0, seg: [{ id: 0, col: [[0, 0, 255, 128]] }] }
  expect(m.wledToVenus(state, { presets, rgbw: true })).toEqual({
    State: 1, LightControls: [240, 100, 100, 50, 0], presetIndex: 2, unknownPreset: false
  })
  expect(m.wledToVenus({ ...state, ps: 9 }, { presets }).unknownPreset).toBe(true)
  expect(m.wledToVenus({ ...state, ps: -1 }, { presets }).presetIndex).toBe(0)
})

test('wledToVenus keeps previous hue for black and uses mainseg', () => {
  const state = { on: false, bri: 10, mainseg: 1, seg: [{ id: 0, col: [[255, 0, 0]] }, { id: 1, col: [[0, 0, 0]] }] }
  expect(m.wledToVenus(state, { previous: [33, 44, 1, 0, 2700] }).LightControls).toEqual([33, 44, 4, 0, 2700])
})

test('venusLightToWled only sends what changed', () => {
  const previous = [0, 100, 50, 0, 0]
  expect(m.venusLightToWled({ State: 1 }, { previous })).toEqual({ on: true })
  expect(m.venusLightToWled({ LightControls: [0, 100, 100, 0, 0] }, { previous })).toEqual({ bri: 255 })
  expect(m.venusLightToWled({ LightControls: [120, 100, 50, 0, 0] }, { previous }))
    .toEqual({ seg: { col: [[0, 255, 0]] } })
  expect(m.venusLightToWled({ LightControls: [120, 100, 50, 0, 0] }, { previous, effectActive: true }))
    .toEqual({ seg: { col: [[0, 255, 0]], fx: 0 } })
  expect(m.venusLightToWled({ LightControls: [0, 100, 50, 100, 0] }, { previous, rgbw: true }))
    .toEqual({ seg: { col: [[255, 0, 0, 255]] } })
  // white change ignored for RGB strips
  expect(m.venusLightToWled({ LightControls: [0, 100, 50, 100, 0] }, { previous })).toEqual({})
})

test('venusPresetToWled', () => {
  expect(m.venusPresetToWled(0, presets)).toEqual({ seg: { fx: 0 } })
  expect(m.venusPresetToWled(2, presets)).toEqual({ ps: 3, on: true })
  expect(m.venusPresetToWled(5, presets)).toBeNull()
})

test('inputToWled', () => {
  expect(m.inputToWled(true).cmd).toEqual({ on: true })
  expect(m.inputToWled(0).cmd).toEqual({ on: false })
  expect(m.inputToWled('toggle').cmd).toEqual({ on: 't' })
  expect(m.inputToWled({ brightness: 50 }).cmd).toEqual({ bri: 128 })
  expect(m.inputToWled({ brightness: 0 }).cmd).toEqual({ on: false })
  expect(m.inputToWled({ color: '#00ff00' }).cmd).toEqual({ seg: { col: [[0, 255, 0]], fx: 0 } })
  expect(m.inputToWled({ color: [1, 2, 3], white: 100 }, { rgbw: true }).cmd).toEqual({ seg: { col: [[1, 2, 3, 255]], fx: 0 } })
  expect(m.inputToWled({ preset: 'porch' }, { presets }).cmd).toEqual({ ps: 3, on: true })
  expect(m.inputToWled({ preset: 1, on: false }, { presets }).cmd).toEqual({ ps: 1, on: false })
  expect(m.inputToWled({ preset: 'Solid' }, { presets }).cmd).toEqual({ seg: { fx: 0 } })
  expect(m.inputToWled({ wled: { tt: 5 } }).cmd).toEqual({ tt: 5 })
  expect(m.inputToWled({ preset: 'nope' }, { presets }).error).toMatch(/Unknown preset/)
  expect(m.inputToWled({ color: 'red' }).error).toMatch(/color/)
  expect(m.inputToWled('maybe').error).toBeDefined()
})

test('effectSignature ignores on/off and brightness, not the effect', () => {
  const base = { on: true, bri: 100, ps: 1, seg: [{ id: 0, on: true, bri: 255, fx: 38, pal: 50, sx: 128, ix: 128, col: [[1, 2, 3]] }] }
  const sig = m.effectSignature(base)
  expect(m.effectSignature({ ...base, on: false, bri: 5, ps: -1 })).toBe(sig)
  expect(m.effectSignature({ ...base, seg: [{ ...base.seg[0], fx: 0 }] })).not.toBe(sig)
  expect(m.effectSignature({ ...base, seg: [{ ...base.seg[0], sx: 10 }] })).not.toBe(sig)
  expect(m.effectSignature({ ...base, seg: [{ ...base.seg[0], col: [[9, 9, 9]] }] })).not.toBe(sig)
})

test('normalisedState', () => {
  const state = { on: true, bri: 128, ps: 1, seg: [{ id: 0, fx: 9, pal: 2, col: [[255, 128, 0, 51]] }] }
  expect(m.normalisedState(state, { presets, rgbw: true })).toEqual({
    on: true, brightness: 50, color: '#ff8000', white: 20, preset: 'Aurora', presetId: 1, effect: 9, palette: 2
  })
})
