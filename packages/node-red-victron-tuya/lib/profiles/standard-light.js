/**
 * Profile: the common Tuya light DP layout ("dj" bulbs, strips, many downlights).
 *
 *   20 switch_led  bool
 *   21 work_mode   'white' | 'colour' | 'scene' | 'music'
 *   22 bright_value 10-1000 (white brightness)
 *   23 temp_value   0-1000  (0 = warm)
 *   24 colour_data  'hhhhssssvvvv' hex: hue 0-360, saturation 0-1000, value 0-1000
 *
 * Venus outputs depend on the DPs the device has (config.dpIds):
 *   colour output (RGB wheel, type 11) if DP 24 exists
 *   white output: CCT wheel (type 12) with DP 23, dimmable (type 2) with only DP 22, else toggle
 * A lamp is in one mode at a time, so switching one output on switches the other off.
 */
const { color, SWITCH_TYPE } = require('@offgridgalaxy/victron-virtual-switch-core')
const u = require('./util')

const DP = { SWITCH: '20', MODE: '21', BRIGHT: '22', TEMP: '23', COLOUR: '24' }

function parseColour (hex) {
  if (typeof hex !== 'string') return null
  if (/^[0-9a-f]{12}$/i.test(hex)) {
    return { h: parseInt(hex.slice(0, 4), 16), s: parseInt(hex.slice(4, 8), 16), v: parseInt(hex.slice(8, 12), 16) }
  }
  if (/^[0-9a-f]{14}$/i.test(hex)) { // older format: rrggbb + hhhh + ss + vv (0-255)
    const [h, s, b] = color.rgbToHsb(parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16))
    return { h, s: s * 10, v: b * 10 }
  }
  return null
}

function formatColour ({ h, s, v }) {
  const w = n => u.clamp(Math.round(n), 0, 0xffff).toString(16).padStart(4, '0')
  return w(u.clamp(h, 0, 360)) + w(u.clamp(s, 0, 1000)) + w(u.clamp(v, 0, 1000))
}

function layout (config) {
  const ids = Array.isArray(config.dpIds) && config.dpIds.length
    ? config.dpIds.map(String)
    : Object.values(DP)
  const hasColour = ids.includes(DP.COLOUR)
  const whiteType = ids.includes(DP.TEMP)
    ? SWITCH_TYPE.CCT_WHEEL
    : ids.includes(DP.BRIGHT) ? SWITCH_TYPE.DIMMABLE : SWITCH_TYPE.TOGGLE
  return {
    hasColour,
    whiteType,
    colourKey: hasColour ? 'output_1' : null,
    whiteKey: hasColour ? 'output_2' : 'output_1'
  }
}

function createContext () {
  return { on: false, mode: 'white', bri: 1000, temp: 500, hsv: { h: 0, s: 1000, v: 1000 } }
}

function absorb (dps, ctx) {
  if (!dps) return
  if (DP.SWITCH in dps) ctx.on = dps[DP.SWITCH] === true
  if (typeof dps[DP.MODE] === 'string') ctx.mode = dps[DP.MODE]
  if (DP.BRIGHT in dps) ctx.bri = u.numberOr(dps[DP.BRIGHT], ctx.bri)
  if (DP.TEMP in dps) ctx.temp = u.numberOr(dps[DP.TEMP], ctx.temp)
  const c = parseColour(dps[DP.COLOUR])
  if (c) ctx.hsv = c
}

/**
 * Master command for one part of the light: 'rgb' = colour mode, 'white' = white mode. Switching a
 * part on selects its mode; switching it off only acts while the light is in that mode.
 */
function partFromCommon (cmd, ctx, config, part) {
  const l = layout(config)
  const colour = part === 'rgb'
  if (colour && !l.hasColour) return {} // nothing to do for an RGB switch
  const [minK, maxK] = u.kelvinRange(config)
  const inMode = colour ? ctx.mode !== 'white' : (ctx.mode === 'white' || !l.hasColour)
  const dps = {}
  if (cmd.on !== undefined) {
    if (cmd.on) {
      dps[DP.SWITCH] = true
      if (l.hasColour) dps[DP.MODE] = colour ? 'colour' : 'white'
    } else if (ctx.on && inMode) {
      dps[DP.SWITCH] = false
    }
  }
  if (colour) {
    if (cmd.hue !== undefined || cmd.saturation !== undefined || cmd.brightness !== undefined) {
      ctx.hsv = {
        h: cmd.hue !== undefined ? u.clamp(Math.round(cmd.hue), 0, 360) : ctx.hsv.h,
        s: cmd.saturation !== undefined ? u.to1000(cmd.saturation, 0) : ctx.hsv.s,
        v: cmd.brightness !== undefined ? u.to1000(cmd.brightness) : ctx.hsv.v
      }
      dps[DP.COLOUR] = formatColour(ctx.hsv)
    }
  } else {
    if (cmd.brightness !== undefined && l.whiteType !== SWITCH_TYPE.TOGGLE) dps[DP.BRIGHT] = ctx.bri = u.to1000(cmd.brightness)
    if (cmd.kelvin !== undefined && l.whiteType === SWITCH_TYPE.CCT_WHEEL) dps[DP.TEMP] = ctx.temp = u.kelvinToTemp(cmd.kelvin, minK, maxK)
  }
  if (DP.SWITCH in dps) ctx.on = dps[DP.SWITCH]
  if (DP.MODE in dps) ctx.mode = dps[DP.MODE]
  return dps
}

function lit (ctx, l) {
  if (!l.hasColour) return { colourOn: false, whiteOn: ctx.on }
  return { colourOn: ctx.on && ctx.mode !== 'white', whiteOn: ctx.on && ctx.mode === 'white' }
}

module.exports = {
  id: 'standard-light',
  label: 'Standard Tuya light (DP 20-24)',
  parseColour,
  formatColour,
  layout,

  signatureDps: [DP.SWITCH, DP.MODE, DP.BRIGHT, DP.TEMP, DP.COLOUR],
  usesDpIds: true, // which outputs it gets depends on the device's DPs

  detect (category, dpIds) {
    const ids = (dpIds || []).map(String)
    if (!ids.includes(DP.SWITCH) || !(ids.includes(DP.BRIGHT) || ids.includes(DP.COLOUR))) return 0
    // DP 51 means the RGB + white mix light: its DP 20-24 alone can't drive both parts
    if (ids.includes('51')) return 0
    // DP 1 + 19: an energy-monitoring plug (DP 20 voltage, 21-25 calibration), not a light
    if (ids.includes('1') && ids.includes('19')) return 0
    return 4 + (ids.includes(DP.MODE) ? 2 : 0) + (category === 'dj' ? 2 : 0)
  },

  outputs (config) {
    const l = layout(config)
    const name = config.name || 'Light'
    const common = { group: config.group || '', showUi: Number(config.showUi ?? 1) }
    const outs = []
    if (l.hasColour) outs.push({ key: l.colourKey, type: SWITCH_TYPE.RGB_COLOR_WHEEL, customName: config.output1Name || `${name} colour`, ...common })
    outs.push({
      key: l.whiteKey,
      type: l.whiteType,
      customName: (l.hasColour ? config.output2Name : config.output1Name) || (l.hasColour ? `${name} white` : name),
      ...common
    })
    return outs
  },

  createContext,

  toVenus (dps, ctx, config) {
    absorb(dps, ctx)
    const l = layout(config)
    const [minK, maxK] = u.kelvinRange(config)
    const { colourOn, whiteOn } = lit(ctx, l)
    const out = {}
    if (l.hasColour) {
      out[l.colourKey] = { State: colourOn ? 1 : 0, LightControls: [u.clamp(ctx.hsv.h, 0, 360), u.to100(ctx.hsv.s), u.to100(ctx.hsv.v), 0, 0] }
    }
    const white = { State: whiteOn ? 1 : 0 }
    if (l.whiteType === SWITCH_TYPE.CCT_WHEEL) white.LightControls = [0, 0, u.to100(ctx.bri), 0, u.tempToKelvin(ctx.temp, minK, maxK)]
    if (l.whiteType === SWITCH_TYPE.DIMMABLE) white.Dimming = u.to100(ctx.bri)
    out[l.whiteKey] = white
    return out
  },

  toTuya (outputKey, changes, ctx, config) {
    const l = layout(config)
    const [minK, maxK] = u.kelvinRange(config)
    const { colourOn, whiteOn } = lit(ctx, l)
    const lc = Array.isArray(changes.LightControls) ? changes.LightControls : null
    const dps = {}
    if (outputKey === l.colourKey) {
      if (changes.State !== undefined) {
        if (changes.State) Object.assign(dps, { [DP.SWITCH]: true, [DP.MODE]: 'colour' })
        else if (colourOn) dps[DP.SWITCH] = false
      }
      if (lc) {
        ctx.hsv = { h: u.clamp(Math.round(lc[0]), 0, 360), s: u.to1000(lc[1], 0), v: u.to1000(lc[2]) }
        dps[DP.COLOUR] = formatColour(ctx.hsv)
      }
    } else if (outputKey === l.whiteKey) {
      if (changes.State !== undefined) {
        if (changes.State) {
          dps[DP.SWITCH] = true
          if (l.hasColour) dps[DP.MODE] = 'white'
        } else if (whiteOn) {
          dps[DP.SWITCH] = false
        }
      }
      if (lc) {
        const bri = u.to1000(lc[2])
        const temp = u.kelvinToTemp(lc[4], minK, maxK)
        if (bri !== ctx.bri) dps[DP.BRIGHT] = ctx.bri = bri
        if (l.whiteType === SWITCH_TYPE.CCT_WHEEL && temp !== ctx.temp) dps[DP.TEMP] = ctx.temp = temp
      }
      if (changes.Dimming !== undefined) dps[DP.BRIGHT] = ctx.bri = u.to1000(changes.Dimming)
    } else {
      return null
    }
    if (DP.SWITCH in dps) ctx.on = dps[DP.SWITCH]
    if (DP.MODE in dps) ctx.mode = dps[DP.MODE]
    return dps
  },

  /**
   * Node input → DPs. true/false/'toggle', or
   * { on, mode: 'white'|'colour', brightness, kelvin, color: '#rrggbb'|[r,g,b], hue, saturation }.
   * color/hue/saturation select colour mode; kelvin selects white mode.
   */
  fromInput (payload, ctx, config) {
    const l = layout(config)
    const [minK, maxK] = u.kelvinRange(config)
    const simple = u.parseOnValue(payload)
    if (simple !== undefined) {
      const on = simple === 'toggle' ? !ctx.on : simple
      ctx.on = on
      return { [DP.SWITCH]: on }
    }
    if (!payload || typeof payload !== 'object') throw new Error('Expected true/false/"toggle" or { on, brightness, kelvin, color }')
    const dps = {}
    const on = u.parseOnValue(payload.on)
    if (on !== undefined) dps[DP.SWITCH] = on === 'toggle' ? !ctx.on : on
    const wantsColour = l.hasColour && (payload.mode === 'colour' || payload.color !== undefined || payload.hue !== undefined || payload.saturation !== undefined)
    const wantsWhite = payload.mode === 'white' || payload.kelvin !== undefined
    if (wantsColour) {
      const hsv = { ...ctx.hsv }
      if (payload.color !== undefined) {
        const rgb = Array.isArray(payload.color) ? payload.color : color.hexToRgb(payload.color)
        if (!rgb) throw new Error('color must be "#rrggbb" or [r, g, b]')
        const [h, s] = color.rgbToHsb(...rgb)
        hsv.h = h
        hsv.s = s * 10
      }
      if (payload.hue !== undefined) hsv.h = u.clamp(Math.round(u.numberOr(payload.hue, hsv.h)), 0, 360)
      if (payload.saturation !== undefined) hsv.s = u.to1000(u.numberOr(payload.saturation, 100), 0)
      if (payload.brightness !== undefined) hsv.v = u.to1000(u.numberOr(payload.brightness, 100))
      ctx.hsv = hsv
      dps[DP.COLOUR] = formatColour(hsv)
      dps[DP.MODE] = 'colour'
    } else {
      if (payload.brightness !== undefined) dps[DP.BRIGHT] = ctx.bri = u.to1000(u.numberOr(payload.brightness, 100))
      if (payload.kelvin !== undefined) dps[DP.TEMP] = ctx.temp = u.kelvinToTemp(payload.kelvin, minK, maxK)
      if (wantsWhite && l.hasColour) dps[DP.MODE] = 'white'
    }
    if (DP.SWITCH in dps) ctx.on = dps[DP.SWITCH]
    if (DP.MODE in dps) ctx.mode = dps[DP.MODE]
    return dps
  },

  /**
   * Master switch command { on, brightness, hue, saturation, kelvin } → DPs. A colour selects
   * colour mode, a colour temperature white mode; brightness applies to the current mode.
   */
  fromCommon (cmd, ctx, config, part = 'both') {
    if (part === 'rgb' || part === 'white') return partFromCommon(cmd, ctx, config, part)
    const l = layout(config)
    const [minK, maxK] = u.kelvinRange(config)
    const dps = {}
    if (cmd.on !== undefined) dps[DP.SWITCH] = !!cmd.on
    const colour = l.hasColour && (cmd.hue !== undefined || cmd.saturation !== undefined)
    const white = l.whiteType === SWITCH_TYPE.CCT_WHEEL && cmd.kelvin !== undefined
    if (colour) {
      ctx.hsv = {
        h: cmd.hue !== undefined ? u.clamp(Math.round(cmd.hue), 0, 360) : ctx.hsv.h,
        s: cmd.saturation !== undefined ? u.to1000(cmd.saturation, 0) : ctx.hsv.s,
        v: cmd.brightness !== undefined ? u.to1000(cmd.brightness) : ctx.hsv.v
      }
      dps[DP.COLOUR] = formatColour(ctx.hsv)
      dps[DP.MODE] = 'colour'
    } else if (white) {
      dps[DP.TEMP] = ctx.temp = u.kelvinToTemp(cmd.kelvin, minK, maxK)
      if (cmd.brightness !== undefined) dps[DP.BRIGHT] = ctx.bri = u.to1000(cmd.brightness)
      if (l.hasColour) dps[DP.MODE] = 'white'
    } else if (cmd.brightness !== undefined) {
      if (l.hasColour && ctx.mode !== 'white') {
        ctx.hsv = { ...ctx.hsv, v: u.to1000(cmd.brightness) }
        dps[DP.COLOUR] = formatColour(ctx.hsv)
      } else if (l.whiteType !== SWITCH_TYPE.TOGGLE) {
        dps[DP.BRIGHT] = ctx.bri = u.to1000(cmd.brightness)
      }
    }
    if (DP.SWITCH in dps) ctx.on = dps[DP.SWITCH]
    if (DP.MODE in dps) ctx.mode = dps[DP.MODE]
    return dps
  },

  /**
   * State for a master switch, following the light's current mode. With part 'rgb' / 'white'
   * (a master with separate RGB and white switches), only that mode counts as on; a light
   * without colour has no RGB part (null).
   */
  commonState (ctx, config, part = 'both') {
    const l = layout(config)
    if (part === 'rgb') {
      if (!l.hasColour) return null
      return { on: ctx.on && ctx.mode !== 'white', brightness: u.to100(ctx.hsv.v), hue: ctx.hsv.h, saturation: u.to100(ctx.hsv.s) }
    }
    if (part === 'white') {
      const [minK, maxK] = u.kelvinRange(config)
      const out = { on: ctx.on && (ctx.mode === 'white' || !l.hasColour), brightness: u.to100(ctx.bri) }
      if (l.whiteType === SWITCH_TYPE.CCT_WHEEL) out.kelvin = u.tempToKelvin(ctx.temp, minK, maxK)
      return out
    }
    const [minK, maxK] = u.kelvinRange(config)
    const colourMode = l.hasColour && ctx.mode !== 'white'
    const out = { on: ctx.on, brightness: u.to100(colourMode ? ctx.hsv.v : ctx.bri) }
    if (l.hasColour) Object.assign(out, { hue: ctx.hsv.h, saturation: u.to100(ctx.hsv.s) })
    if (l.whiteType === SWITCH_TYPE.CCT_WHEEL) out.kelvin = u.tempToKelvin(ctx.temp, minK, maxK)
    return out
  },

  normalised (ctx, config) {
    const l = layout(config)
    const [minK, maxK] = u.kelvinRange(config)
    const out = { on: ctx.on, brightness: u.to100(ctx.bri) }
    if (l.whiteType === SWITCH_TYPE.CCT_WHEEL) out.kelvin = u.tempToKelvin(ctx.temp, minK, maxK)
    if (l.hasColour) {
      out.mode = ctx.mode
      out.color = {
        hue: ctx.hsv.h,
        saturation: u.to100(ctx.hsv.s),
        brightness: u.to100(ctx.hsv.v),
        hex: color.rgbToHex(color.hsbToRgb(ctx.hsv.h, u.to100(ctx.hsv.s), 100))
      }
    }
    return out
  },

  statusText (norm) {
    if (!norm.on) return 'Off'
    if (norm.mode && norm.mode !== 'white') return `${norm.mode} ${norm.color.brightness}%`
    return `On ${norm.brightness}%${norm.kelvin ? ' ' + norm.kelvin + 'K' : ''}`
  }
}
