const dual = require('../lib/profiles/dual-rgb-white-51')
const std = require('../lib/profiles/standard-light')
const { detectProfile, getProfile } = require('../lib/profiles')

const cfg = { name: 'Galley table', group: 'Lighting' }

describe('dual-rgb-white-51', () => {
  test('decodes DP 51 strings seen on the real light', () => {
    // from the Cerbo's Node-RED log
    expect(dual.decode51('AAUAAAPoA+gAMgAA')).toEqual({ mode: 5, hue: 0, sat: 1000, rgbBri: 1000, whiteBri: 50, temp: 0 })
    expect(dual.decode51('AAQAAAPoA+gAMgAA').mode).toBe(4)
    expect(dual.decode51('AAUAAAAAAAAAAAAA')).toEqual({ mode: 5, hue: 0, sat: 0, rgbBri: 0, whiteBri: 0, temp: 0 })
    expect(dual.encode51({ mode: 5, hue: 0, sat: 1000, rgbBri: 1000, whiteBri: 50, temp: 0 })).toBe('AAUAAAPoA+gAMgAA')
    expect(dual.decode51('nope')).toBeNull()
  })

  test('toVenus maps both parts', () => {
    const ctx = dual.createContext()
    const v = dual.toVenus({ 20: true, 51: dual.encode51({ mode: 7, hue: 120, sat: 500, rgbBri: 800, whiteBri: 300, temp: 1000 }) }, ctx, cfg)
    expect(v).toEqual({
      output_1: { State: 1, LightControls: [120, 50, 80, 0, 0] },
      output_2: { State: 1, LightControls: [0, 0, 30, 0, 6500] }
    })
    // DP 20 off wins over mode
    expect(dual.toVenus({ 20: false }, ctx, cfg).output_1.State).toBe(0)
  })

  test('DP 20 on with a stale "both off" mode restores the last mode (incl. mode 7)', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: dual.encode51({ mode: 7, hue: 0, sat: 0, rgbBri: 10, whiteBri: 10, temp: 0 }) }, ctx, cfg)
    dual.toVenus({ 20: false, 51: dual.encode51({ mode: 4, hue: 0, sat: 0, rgbBri: 10, whiteBri: 10, temp: 0 }) }, ctx, cfg)
    const v = dual.toVenus({ 20: true }, ctx, cfg)
    expect(v.output_1.State).toBe(1)
    expect(v.output_2.State).toBe(1)
  })

  test('toTuya builds the mode from both parts and always sends DP 20 + 51', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: 'AAUAAAPoA+gAMgAA' }, ctx, cfg) // white on
    let dps = dual.toTuya('output_1', { State: 1 }, ctx, cfg)
    expect(dps['20']).toBe(true)
    expect(dual.decode51(dps['51']).mode).toBe(7)
    dps = dual.toTuya('output_2', { State: 0 }, ctx, cfg)
    expect(dual.decode51(dps['51']).mode).toBe(6)
    dps = dual.toTuya('output_1', { State: 0 }, ctx, cfg)
    expect(dps['20']).toBe(false)
    expect(dual.decode51(dps['51']).mode).toBe(4)
  })

  test('toTuya keeps brightness and temperature from one CCT change together', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: 'AAUAAAPoA+gAMgAA' }, ctx, cfg)
    const dps = dual.toTuya('output_2', { LightControls: [0, 0, 40, 0, 4350] }, ctx, cfg)
    const mix = dual.decode51(dps['51'])
    expect(mix.whiteBri).toBe(400)
    expect(mix.temp).toBe(500)
    expect(mix.mode).toBe(5) // brightness change doesn't switch anything on/off
  })

  test('kelvin range is configurable', () => {
    const ctx = dual.createContext()
    const v = dual.toVenus({ 51: dual.encode51({ mode: 5, hue: 0, sat: 0, rgbBri: 0, whiteBri: 1000, temp: 500 }) }, ctx, { kelvinMin: 2700, kelvinMax: 6300 })
    expect(v.output_2.LightControls[4]).toBe(4500)
  })

  test('fromInput', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: dual.encode51({ mode: 6, hue: 10, sat: 1000, rgbBri: 1000, whiteBri: 1000, temp: 0 }) }, ctx, cfg)
    expect(dual.fromInput(false, ctx, cfg)['20']).toBe(false)
    let dps = dual.fromInput(true, ctx, cfg) // restores RGB
    expect(dual.decode51(dps['51']).mode).toBe(6)
    dps = dual.fromInput('toggle', ctx, cfg)
    expect(dps['20']).toBe(false)
    dps = dual.fromInput({ white: { on: true, brightness: 50, kelvin: 2200 }, rgb: { on: false } }, ctx, cfg)
    expect(dual.decode51(dps['51'])).toMatchObject({ mode: 5, whiteBri: 500, temp: 0 })
    dps = dual.fromInput({ rgb: { on: true, color: '#00ff00' } }, ctx, cfg)
    expect(dual.decode51(dps['51'])).toMatchObject({ mode: 7, hue: 120, sat: 1000 })
    expect(() => dual.fromInput({ rgb: { color: 'green' } }, ctx, cfg)).toThrow(/color/)
  })

  test('normalised and statusText', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: 'AAUAAAPoA+gAMgAA' }, ctx, cfg)
    const n = dual.normalised(ctx, cfg)
    expect(n).toEqual({
      on: true,
      rgb: { on: false, hue: 0, saturation: 100, brightness: 100, color: '#ff0000' },
      white: { on: true, brightness: 5, kelvin: 2200 }
    })
    expect(dual.statusText(n)).toBe('White 5% 2200K')
  })

  test('per-part input (msg.topic rgb / white) changes only that part', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: dual.encode51({ mode: 6, hue: 10, sat: 1000, rgbBri: 800, whiteBri: 200, temp: 0 }) }, ctx, cfg)
    let mix = dual.decode51(dual.fromInput(true, ctx, cfg, 'white')['51'])
    expect(mix).toMatchObject({ mode: 7, hue: 10, rgbBri: 800, whiteBri: 200 })
    mix = dual.decode51(dual.fromInput('toggle', ctx, cfg, 'rgb')['51'])
    expect(mix.mode).toBe(5)
    mix = dual.decode51(dual.fromInput(40, ctx, cfg, 'white')['51'])
    expect(mix).toMatchObject({ mode: 5, whiteBri: 400 })
    mix = dual.decode51(dual.fromInput(1, ctx, cfg, 'rgb')['51']) // 0/1 (e.g. a load state) = on/off, not 1%
    expect(mix).toMatchObject({ mode: 7, rgbBri: 800 })
    let dps = dual.fromInput(0, ctx, cfg, 'white')
    expect(dual.decode51(dps['51']).mode).toBe(6)
    mix = dual.decode51(dual.fromInput({ color: '#0000ff', brightness: 50 }, ctx, cfg, 'rgb')['51'])
    expect(mix).toMatchObject({ mode: 6, hue: 240, rgbBri: 500 })
    dps = dual.fromInput(false, ctx, cfg, 'rgb')
    expect(dps['20']).toBe(false)
    expect(() => dual.fromInput('bright', ctx, cfg, 'white')).toThrow(/topic "white"/)
  })

  test('split output payloads are valid per-part input and change nothing', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: dual.encode51({ mode: 7, hue: 240, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 1000 }) }, ctx, cfg)
    const before = dual.encode51(ctx.mix)
    for (const { part, payload } of dual.splitOutputs(dual.normalised(ctx, cfg))) {
      expect(dual.fromInput(payload, ctx, cfg, part)['51']).toBe(before)
    }
    expect(dual.splitOutputs(dual.normalised(ctx, cfg)).map(o => o.part)).toEqual(['rgb', 'white'])
  })

  test('until DP 51 is seen only "off" is reported', () => {
    const ctx = dual.createContext()
    expect(dual.toVenus({ 20: true, 22: 300 }, ctx, cfg)).toEqual({})
    expect(dual.toVenus({ 20: false }, ctx, cfg)).toEqual({ output_1: { State: 0 }, output_2: { State: 0 } })
    expect(dual.toVenus({ 20: true, 51: 'AAUAAAPoA+gAMgAA' }, ctx, cfg).output_2).toEqual({ State: 1, LightControls: [0, 0, 5, 0, 2200] })
  })

  test('seed rebuilds the mix from GX values, skipping parts with no values', () => {
    const ctx = dual.createContext()
    dual.seed(ctx, {
      output_1: { State: 1, LightControls: [200, 40, 60, 0, 0] },
      output_2: { State: 0, LightControls: [0, 0, 0, 0, 0] }
    }, cfg)
    expect(ctx.mix).toEqual({ mode: 6, hue: 200, sat: 400, rgbBri: 600, whiteBri: 1000, temp: 500 })
    expect(ctx.on).toBe(true)
    expect(ctx.mixKnown).toBe(false)
    // a white change keeps the seeded RGB part
    const dps = dual.toTuya('output_2', { State: 1 }, ctx, cfg)
    expect(dual.decode51(dps['51'])).toMatchObject({ mode: 7, hue: 200, sat: 400, rgbBri: 600 })
  })

  test('outputs', () => {
    expect(dual.outputs(cfg).map(o => [o.key, o.type, o.customName])).toEqual([
      ['output_1', 11, 'Galley table RGB'],
      ['output_2', 12, 'Galley table white']
    ])
  })
})

describe('standard-light', () => {
  const all = { ...cfg, dpIds: ['20', '21', '22', '23', '24'] }

  test('colour data format', () => {
    expect(std.parseColour('007803e803e8')).toEqual({ h: 120, s: 1000, v: 1000 })
    expect(std.formatColour({ h: 120, s: 1000, v: 1000 })).toBe('007803e803e8')
    expect(std.parseColour('ff0000000003e8ff')).toBeNull()
    expect(std.parseColour('ff000000000000')).toEqual({ h: 0, s: 1000, v: 1000 })
  })

  test('layout depends on DPs', () => {
    expect(std.outputs(all).map(o => [o.key, o.type])).toEqual([['output_1', 11], ['output_2', 12]])
    expect(std.outputs({ ...cfg, dpIds: ['20', '22', '23'] }).map(o => [o.key, o.type])).toEqual([['output_1', 12]])
    expect(std.outputs({ ...cfg, dpIds: ['20', '22'] }).map(o => [o.key, o.type])).toEqual([['output_1', 2]])
    expect(std.outputs({ ...cfg, dpIds: ['20'] }).map(o => [o.key, o.type])).toEqual([['output_1', 1]])
  })

  test('toVenus: modes are mutually exclusive', () => {
    const ctx = std.createContext()
    let v = std.toVenus({ 20: true, 21: 'colour', 22: 500, 23: 0, 24: '00f003e801f4' }, ctx, all)
    expect(v).toEqual({
      output_1: { State: 1, LightControls: [240, 100, 50, 0, 0] },
      output_2: { State: 0, LightControls: [0, 0, 50, 0, 2200] }
    })
    v = std.toVenus({ 21: 'white' }, ctx, all)
    expect(v.output_1.State).toBe(0)
    expect(v.output_2.State).toBe(1)
  })

  test('toTuya', () => {
    const ctx = std.createContext()
    std.toVenus({ 20: true, 21: 'white', 22: 500, 23: 0, 24: '00f003e801f4' }, ctx, all)
    expect(std.toTuya('output_1', { State: 1 }, ctx, all)).toEqual({ 20: true, 21: 'colour' })
    expect(std.toTuya('output_1', { LightControls: [120, 100, 100, 0, 0] }, ctx, all)).toEqual({ 24: '007803e803e8' })
    expect(std.toTuya('output_2', { State: 1 }, ctx, all)).toEqual({ 20: true, 21: 'white' })
    expect(std.toTuya('output_2', { LightControls: [0, 0, 80, 0, 6500] }, ctx, all)).toEqual({ 22: 800, 23: 1000 })
    // switching off the output that isn't lit does nothing
    expect(std.toTuya('output_1', { State: 0 }, ctx, all)).toEqual({})
    expect(std.toTuya('output_2', { State: 0 }, ctx, all)).toEqual({ 20: false })
    const dim = { ...cfg, dpIds: ['20', '22'] }
    expect(std.toTuya('output_1', { Dimming: 30 }, std.createContext(), dim)).toEqual({ 22: 300 })
  })

  test('fromInput', () => {
    const ctx = std.createContext()
    expect(std.fromInput('on', ctx, all)).toEqual({ 20: true })
    expect(std.fromInput({ color: '#ff0000', brightness: 50 }, ctx, all)).toEqual({ 24: '000003e801f4', 21: 'colour' })
    expect(std.fromInput({ kelvin: 6500, brightness: 20 }, ctx, all)).toEqual({ 22: 200, 23: 1000, 21: 'white' })
  })
})

describe('detectProfile', () => {
  test('picks the dual light for DP 51 devices and the standard light otherwise', () => {
    expect(detectProfile('xdd', { 20: true, 51: 'AAUAAAPoA+gAMgAA' }).profile.id).toBe('dual-rgb-white-51')
    expect(detectProfile('dj', ['20', '21', '22', '23', '24']).profile.id).toBe('standard-light')
    expect(detectProfile('cz', ['1', '9']).profile.id).toBe('switch-plug')
    expect(detectProfile('wsdcg', ['101', '102'])).toBeNull() // e.g. a sensor: no profile yet
    expect(getProfile('standard-light')).toBe(std)
  })
})

describe('master switch support (fromCommon / commonState)', () => {
  const both = dual.encode51({ mode: 6, hue: 120, sat: 1000, rgbBri: 800, whiteBri: 300, temp: 1000 })

  test('dual: a part only gets what applies to it', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: both }, ctx, cfg)
    // white part: on + kelvin + brightness; RGB untouched
    let mix = dual.decode51(dual.fromCommon({ on: true, brightness: 40, kelvin: 2200, hue: 10 }, ctx, cfg, 'white')['51'])
    expect(mix).toEqual({ mode: 7, hue: 120, sat: 1000, rgbBri: 800, whiteBri: 400, temp: 0 })
    // rgb part: colour, not kelvin
    mix = dual.decode51(dual.fromCommon({ hue: 240, saturation: 50, kelvin: 6500 }, ctx, cfg, 'rgb')['51'])
    expect(mix).toMatchObject({ hue: 240, sat: 500, temp: 0, mode: 7 })
    // off for one part
    mix = dual.decode51(dual.fromCommon({ on: false }, ctx, cfg, 'rgb')['51'])
    expect(mix.mode).toBe(5)
  })

  test('dual "both": on restores the last mode, off switches both off', () => {
    const ctx = dual.createContext()
    dual.toVenus({ 20: true, 51: both }, ctx, cfg) // RGB only
    let dps = dual.fromCommon({ on: false }, ctx, cfg, 'both')
    expect(dps['20']).toBe(false)
    dps = dual.fromCommon({ on: true }, ctx, cfg)
    expect(dual.decode51(dps['51']).mode).toBe(6)
  })

  test('dual commonState per part', () => {
    const ctx = dual.createContext()
    expect(dual.commonState(ctx, cfg, 'white')).toEqual({ on: false }) // DP 51 not seen yet: only "off" is certain
    dual.toVenus({ 20: true }, ctx, cfg)
    expect(dual.commonState(ctx, cfg, 'white')).toBeNull()
    dual.toVenus({ 20: true, 51: both }, ctx, cfg)
    expect(dual.commonState(ctx, cfg, 'rgb')).toEqual({ on: true, brightness: 80, hue: 120, saturation: 100 })
    expect(dual.commonState(ctx, cfg, 'white')).toEqual({ on: false, brightness: 30, kelvin: 6500 })
    expect(dual.commonState(ctx, cfg, 'both')).toEqual({ on: true, brightness: 80, hue: 120, saturation: 100, kelvin: 6500 })
  })

  test('standard: colour selects colour mode, kelvin white mode, brightness follows the mode', () => {
    const all = { ...cfg, dpIds: ['20', '21', '22', '23', '24'] }
    const ctx = std.createContext()
    std.toVenus({ 20: true, 21: 'white', 22: 500, 23: 0, 24: '000003e803e8' }, ctx, all)
    expect(std.fromCommon({ brightness: 30 }, ctx, all)).toEqual({ 22: 300 })
    expect(std.fromCommon({ hue: 120, saturation: 100 }, ctx, all)).toEqual({ 24: '007803e803e8', 21: 'colour' })
    expect(std.fromCommon({ brightness: 50 }, ctx, all)).toEqual({ 24: '007803e801f4' })
    expect(std.commonState(ctx, all)).toEqual({ on: true, brightness: 50, hue: 120, saturation: 100, kelvin: 2200 })
    expect(std.fromCommon({ kelvin: 9000, on: true }, ctx, all)).toEqual({ 20: true, 23: 1000, 21: 'white' }) // clamped to its range
    const toggleOnly = { ...cfg, dpIds: ['20'] }
    expect(std.fromCommon({ on: false, brightness: 10 }, std.createContext(), toggleOnly)).toEqual({ 20: false })
  })
})

describe('standard light: RGB / white parts for a split master', () => {
  const all = { ...cfg, dpIds: ['20', '21', '22', '23', '24'] }
  const whiteOnly = { ...cfg, dpIds: ['20', '22', '23'] }

  test('commonState per part follows the mode', () => {
    const ctx = std.createContext()
    std.toVenus({ 20: true, 21: 'colour', 22: 500, 23: 0, 24: '00f003e801f4' }, ctx, all)
    expect(std.commonState(ctx, all, 'rgb')).toEqual({ on: true, brightness: 50, hue: 240, saturation: 100 })
    expect(std.commonState(ctx, all, 'white')).toEqual({ on: false, brightness: 50, kelvin: 2200 })
    expect(std.commonState(std.createContext(), whiteOnly, 'rgb')).toBeNull() // no colour: not part of an RGB switch
  })

  test('fromCommon per part: on switches mode, off only if that mode is on', () => {
    const ctx = std.createContext()
    std.toVenus({ 20: true, 21: 'white', 22: 500, 23: 0, 24: '00f003e801f4' }, ctx, all)
    expect(std.fromCommon({ on: false }, ctx, all, 'rgb')).toEqual({}) // in white mode: RGB off is a no-op
    expect(std.fromCommon({ brightness: 40, kelvin: 6500 }, ctx, all, 'white')).toEqual({ 22: 400, 23: 1000 })
    expect(std.fromCommon({ hue: 0, saturation: 100 }, ctx, all, 'white')).toEqual({}) // colour isn't a white thing
    expect(std.fromCommon({ on: true, brightness: 30 }, ctx, all, 'rgb')).toEqual({ 20: true, 21: 'colour', 24: '00f003e8012c' })
    expect(std.fromCommon({ on: false }, ctx, all, 'white')).toEqual({}) // now in colour mode
    expect(std.fromCommon({ on: false }, ctx, all, 'rgb')).toEqual({ 20: false })
    expect(std.fromCommon({ on: true }, std.createContext(), whiteOnly, 'rgb')).toEqual({})
    expect(std.fromCommon({ on: true }, std.createContext(), whiteOnly, 'white')).toEqual({ 20: true })
  })
})

describe('switch-plug', () => {
  const plug = require('../lib/profiles/switch-plug')
  // what the real outlet reported (category cz, protocol 3.5)
  const live = { 1: true, 9: 0, 38: 'on', 40: false, 43: '' }
  const single = { ...cfg, name: 'Shore charger', dpIds: ['1', '9', '38', '40', '41', '42', '43'] }
  const strip = { ...cfg, name: 'Galley strip', dpIds: ['1', '2', '3', '7', '9', '38'] }

  test('detected for the real outlet, and not for lights', () => {
    expect(detectProfile('cz', live).profile.id).toBe('switch-plug')
    expect(detectProfile('cz', [...Object.keys(live), '41', '42']).profile.id).toBe('switch-plug')
    expect(detectProfile('', live).profile.id).toBe('switch-plug')
    expect(detectProfile('xdd', { 20: true, 51: 'AAUAAAPoA+gAMgAA' }).profile.id).toBe('dual-rgb-white-51')
    expect(detectProfile('dj', ['20', '21', '22', '23', '24']).profile.id).toBe('standard-light')
    expect(plug.detect('cz', ['1'], { 1: 'auto' })).toBe(0) // DP 1 isn't an on/off
  })

  test('one toggle output per socket', () => {
    expect(plug.outputs(single).map(o => [o.key, o.type, o.customName])).toEqual([['output_1', 1, 'Shore charger']])
    expect(plug.outputs(strip).map(o => [o.key, o.customName])).toEqual([['output_1', 'Galley strip 1'], ['output_2', 'Galley strip 2'], ['output_3', 'Galley strip 3']])
    expect(plug.outputs({ name: 'X' }).length).toBe(1) // no DP list: assume DP 1
  })

  test('device ↔ Venus', () => {
    const ctx = plug.createContext()
    expect(plug.toVenus(live, ctx, single)).toEqual({ output_1: { State: 1 } })
    expect(plug.toVenus({ 1: false }, ctx, single)).toEqual({ output_1: { State: 0 } })
    expect(plug.toTuya('output_1', { State: 1 }, ctx, single)).toEqual({ 1: true })
    const sctx = plug.createContext()
    expect(plug.toVenus({ 1: true, 2: false, 3: true }, sctx, strip)).toEqual({ output_1: { State: 1 }, output_2: { State: 0 }, output_3: { State: 1 } })
    expect(plug.toTuya('output_2', { State: 1 }, sctx, strip)).toEqual({ 2: true })
    expect(plug.toTuya('output_9', { State: 1 }, sctx, strip)).toBeNull()
  })

  test('node input', () => {
    const ctx = plug.createContext()
    plug.toVenus({ 1: true, 2: false, 3: false }, ctx, strip)
    expect(plug.fromInput(false, ctx, strip)).toEqual({ 1: false, 2: false, 3: false })
    expect(plug.fromInput('toggle', ctx, strip)).toEqual({ 1: true, 2: true, 3: true })
    expect(plug.fromInput({ socket: 2, on: false }, ctx, strip)).toEqual({ 2: false })
    expect(plug.fromInput({ on: 0 }, ctx, single)).toEqual({ 1: false })
    expect(() => plug.fromInput({ socket: 5, on: true }, ctx, strip)).toThrow(/has 3/)
    expect(() => plug.fromInput('maybe', ctx, strip)).toThrow()
  })

  test('master switch: on/off only, not part of RGB/white switches', () => {
    const ctx = plug.createContext()
    expect(plug.commonState(ctx, strip)).toBeNull() // nothing reported yet
    plug.toVenus({ 1: false, 2: true, 3: false }, ctx, strip)
    expect(plug.commonState(ctx, strip)).toEqual({ on: true })
    expect(plug.commonState(ctx, strip, 'white')).toBeNull()
    expect(plug.fromCommon({ on: false, brightness: 40 }, ctx, strip)).toEqual({ 1: false, 2: false, 3: false })
    expect(plug.fromCommon({ brightness: 40 }, ctx, strip)).toEqual({})
    expect(plug.fromCommon({ on: true }, ctx, strip, 'rgb')).toEqual({})
    expect(plug.normalised(ctx, strip)).toEqual({ on: false, sockets: [false, false, false] })
    expect(plug.statusText(plug.normalised(ctx, single))).toBe('Off')
  })
})
