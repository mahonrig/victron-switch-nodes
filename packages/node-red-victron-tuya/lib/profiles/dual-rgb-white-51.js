/**
 * Profile: light with a separate RGB part and white part, both in DP 51.
 * Seen on Tuya ceiling/table lights (category 'xdd', e.g. "L-SD6G1 V2"); see
 * https://github.com/make-all/tuya-local/issues/4024
 *
 *   DP 20: master on/off (bool)
 *   DP 51: base64 of six big-endian uint16 words
 *          [mode, hue 0-360, saturation 0-1000, rgbBrightness 0-1000, whiteBrightness 0-1000, temp 0-1000]
 *          mode: 4 = both off, 5 = white on, 6 = RGB on, 7 = both on
 *
 * Venus: output_1 = RGB colour wheel (type 11), output_2 = CCT wheel (type 12).
 */
const { color, SWITCH_TYPE } = require('@offgridgalaxy/victron-virtual-switch-core')
const u = require('./util')

const DP_SWITCH = '20'
const DP_MIX = '51'
const MODE = { OFF: 4, WHITE: 5, RGB: 6, BOTH: 7 }

function decode51 (b64) {
  if (typeof b64 !== 'string' || !b64) return null
  const buf = Buffer.from(b64, 'base64')
  if (buf.length < 12) return null
  const w = i => buf.readUInt16BE(i * 2)
  return { mode: w(0), hue: w(1), sat: w(2), rgbBri: w(3), whiteBri: w(4), temp: w(5) }
}

function encode51 (s) {
  const buf = Buffer.alloc(12)
  const words = [s.mode, s.hue, s.sat, s.rgbBri, s.whiteBri, s.temp]
  words.forEach((v, i) => buf.writeUInt16BE(u.clamp(Math.round(Number(v) || 0), 0, 0xffff), i * 2))
  return buf.toString('base64')
}

function modeFor (rgbOn, whiteOn) {
  return MODE.OFF + (whiteOn ? 1 : 0) + (rgbOn ? 2 : 0)
}

const DEFAULT_MIX = { mode: MODE.OFF, hue: 0, sat: 1000, rgbBri: 1000, whiteBri: 1000, temp: 500 }

function createContext () {
  // mixKnown: whether DP 51 has been seen. Until then the colour/brightness values are guesses
  // (defaults or seeded from the GX) and are not reported to Venus.
  return { mix: { ...DEFAULT_MIX }, on: false, lastOnMode: MODE.WHITE, mixKnown: false }
}

/**
 * Update the context from device DPs (full or partial). Returns the effective
 * { rgbOn, whiteOn } after applying DP 20 semantics.
 */
function absorb (dps, ctx) {
  const mix = decode51(dps?.[DP_MIX])
  if (mix) {
    ctx.mix = mix
    ctx.mixKnown = true
  }
  if (dps && DP_SWITCH in dps) ctx.on = dps[DP_SWITCH] === true
  else if (mix) ctx.on = mix.mode !== MODE.OFF
  if (ctx.mix.mode !== MODE.OFF) ctx.lastOnMode = ctx.mix.mode
  return effective(ctx)
}

/**
 * Which parts are lit. DP 20 = true with a stale "both off" mode (e.g. switched on by the
 * remote before DP 51 is reported) means the device restored the last mode it had.
 */
function effective (ctx) {
  const mode = ctx.on ? (ctx.mix.mode === MODE.OFF ? ctx.lastOnMode : ctx.mix.mode) : MODE.OFF
  return { rgbOn: mode === MODE.RGB || mode === MODE.BOTH, whiteOn: mode === MODE.WHITE || mode === MODE.BOTH }
}

/**
 * Per-part input → that part's object. true/false/'toggle' and 0/1 (e.g. a Victron load
 * state) switch the part; other numbers set its brightness (2-100) and switch it on.
 */
function partPayload (payload, part) {
  const on = u.parseOnValue(payload)
  if (on !== undefined) return { on }
  if (typeof payload === 'number' && Number.isFinite(payload)) {
    return payload <= 0 ? { on: false } : { on: true, brightness: u.clamp(payload, 1, 100) }
  }
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) return payload
  throw new Error(part === 'rgb'
    ? 'For topic "rgb" send true/false/"toggle", a brightness 0-100, or { on, hue, saturation, brightness, color }'
    : 'For topic "white" send true/false/"toggle", a brightness 0-100, or { on, brightness, kelvin }')
}

function command (ctx, rgbOn, whiteOn) {
  const mode = modeFor(rgbOn, whiteOn)
  ctx.mix = { ...ctx.mix, mode }
  if (mode !== MODE.OFF) ctx.lastOnMode = mode
  ctx.on = mode !== MODE.OFF
  return { [DP_SWITCH]: mode !== MODE.OFF, [DP_MIX]: encode51(ctx.mix) }
}

module.exports = {
  id: 'dual-rgb-white-51',
  label: 'RGB + white light (DP 20 + 51)',
  decode51,
  encode51,
  MODE,

  /** DPs that identify this profile; the light is asked for any it leaves out of its status reply. */
  signatureDps: [DP_SWITCH, DP_MIX],

  /** Higher is a better match; 0 = not applicable. */
  detect (category, dpIds, dps) {
    const ids = (dpIds || []).map(String)
    if (!ids.includes(DP_MIX)) return 0
    // a live DP 51 value that decodes to a plausible mode makes this a near-certain match
    const mix = decode51(dps?.[DP_MIX])
    const plausible = mix && mix.mode >= MODE.OFF && mix.mode <= MODE.BOTH
    return (ids.includes(DP_SWITCH) ? 8 : 5) + (category === 'xdd' ? 2 : 0) + (plausible ? 3 : 0)
  },

  outputs (config) {
    const name = config.name || 'Light'
    const common = { group: config.group || '', showUi: Number(config.showUi ?? 1) }
    return [
      { key: 'output_1', type: SWITCH_TYPE.RGB_COLOR_WHEEL, customName: config.output1Name || `${name} RGB`, ...common },
      { key: 'output_2', type: SWITCH_TYPE.CCT_WHEEL, customName: config.output2Name || `${name} white`, ...common }
    ]
  },

  createContext,

  /** Device DPs → Venus values for each output. */
  /**
   * Start from the values the GX shows (persisted from the last run), so a GX change made
   * before the light reports DP 51 doesn't reset the other part to defaults.
   */
  seed (ctx, venus, config) {
    const [minK, maxK] = u.kelvinRange(config)
    const rgb = venus?.output_1 || {}
    const white = venus?.output_2 || {}
    const known = lc => Array.isArray(lc) && lc.length >= 5 && lc.some(v => v !== 0)
    if (known(rgb.LightControls)) {
      const [h, s, b] = rgb.LightControls
      ctx.mix = { ...ctx.mix, hue: u.clamp(Math.round(h), 0, 360), sat: u.to1000(s, 0), rgbBri: u.to1000(b) }
    }
    if (known(white.LightControls)) {
      ctx.mix = { ...ctx.mix, whiteBri: u.to1000(white.LightControls[2]), temp: u.kelvinToTemp(white.LightControls[4], minK, maxK) }
    }
    const mode = modeFor(rgb.State === 1, white.State === 1)
    ctx.mix = { ...ctx.mix, mode }
    ctx.on = mode !== MODE.OFF
    if (mode !== MODE.OFF) ctx.lastOnMode = mode
  },

  toVenus (dps, ctx, config) {
    const { rgbOn, whiteOn } = absorb(dps, ctx)
    const [minK, maxK] = u.kelvinRange(config)
    const m = ctx.mix
    if (!ctx.mixKnown) {
      // without DP 51 only "switched off" is certain; leave everything else as the GX has it
      return ctx.on ? {} : { output_1: { State: 0 }, output_2: { State: 0 } }
    }
    return {
      output_1: { State: rgbOn ? 1 : 0, LightControls: [u.clamp(m.hue, 0, 360), u.to100(m.sat), u.to100(m.rgbBri), 0, 0] },
      output_2: { State: whiteOn ? 1 : 0, LightControls: [0, 0, u.to100(m.whiteBri), 0, u.tempToKelvin(m.temp, minK, maxK)] }
    }
  },

  /** Venus user change → DPs to send. */
  toTuya (outputKey, changes, ctx, config) {
    let { rgbOn, whiteOn } = effective(ctx)
    const [minK, maxK] = u.kelvinRange(config)
    const lc = Array.isArray(changes.LightControls) ? changes.LightControls : null
    if (outputKey === 'output_1') {
      if (changes.State !== undefined) rgbOn = !!changes.State
      if (lc) ctx.mix = { ...ctx.mix, hue: u.clamp(Math.round(lc[0]), 0, 360), sat: u.to1000(lc[1], 0), rgbBri: u.to1000(lc[2]) }
    } else if (outputKey === 'output_2') {
      if (changes.State !== undefined) whiteOn = !!changes.State
      if (lc) ctx.mix = { ...ctx.mix, whiteBri: u.to1000(lc[2]), temp: u.kelvinToTemp(lc[4], minK, maxK) }
    } else {
      return null
    }
    return command(ctx, rgbOn, whiteOn)
  },

  /**
   * Node input → DPs. Accepts true/false/'toggle' (both parts), or
   * { rgb: { on, hue, saturation, brightness, color }, white: { on, brightness, kelvin } }.
   */
  /** Parts that can be addressed on their own (msg.topic on the node's input, one output each). */
  parts: ['rgb', 'white'],

  /**
   * Node input → DPs. With `part` ('rgb' | 'white') the payload controls that part only:
   * true/false/'toggle', a brightness number (0 = off), or the part's object.
   */
  fromInput (payload, ctx, config, part) {
    if (part === 'rgb' || part === 'white') return this.fromInput({ [part]: partPayload(payload, part) }, ctx, config)
    let { rgbOn, whiteOn } = effective(ctx)
    const simple = u.parseOnValue(payload)
    if (simple !== undefined) {
      const anyOn = rgbOn || whiteOn
      const on = simple === 'toggle' ? !anyOn : simple
      if (!on) return command(ctx, false, false)
      const restore = ctx.lastOnMode
      return command(ctx, restore === MODE.RGB || restore === MODE.BOTH, restore === MODE.WHITE || restore === MODE.BOTH)
    }
    if (!payload || typeof payload !== 'object') throw new Error('Expected true/false/"toggle" or { rgb: {...}, white: {...} }')
    const [minK, maxK] = u.kelvinRange(config)
    const mix = { ...ctx.mix }
    if (payload.rgb && typeof payload.rgb === 'object') {
      const r = payload.rgb
      const on = u.parseOnValue(r.on)
      if (on !== undefined) rgbOn = on === 'toggle' ? !rgbOn : on
      if (r.color !== undefined) {
        const rgb = Array.isArray(r.color) ? r.color : color.hexToRgb(r.color)
        if (!rgb) throw new Error('rgb.color must be "#rrggbb" or [r, g, b]')
        const [h, s] = color.rgbToHsb(...rgb)
        mix.hue = h
        mix.sat = s * 10
      }
      if (r.hue !== undefined) mix.hue = u.clamp(Math.round(u.numberOr(r.hue, mix.hue)), 0, 360)
      if (r.saturation !== undefined) mix.sat = u.to1000(u.numberOr(r.saturation, 100), 0)
      if (r.brightness !== undefined) mix.rgbBri = u.to1000(u.numberOr(r.brightness, 100))
    }
    if (payload.white && typeof payload.white === 'object') {
      const w = payload.white
      const on = u.parseOnValue(w.on)
      if (on !== undefined) whiteOn = on === 'toggle' ? !whiteOn : on
      if (w.brightness !== undefined) mix.whiteBri = u.to1000(u.numberOr(w.brightness, 100))
      if (w.kelvin !== undefined) mix.temp = u.kelvinToTemp(u.numberOr(w.kelvin, minK), minK, maxK)
    }
    ctx.mix = mix
    return command(ctx, rgbOn, whiteOn)
  },

  /** Output message payload. */
  /**
   * Commands always carry the whole DP 51 (both parts' colour and brightness), so they must
   * wait until the light's real DP 51 is known; built earlier they would overwrite it.
   */
  commandReady (ctx) {
    return ctx.mixKnown
  },

  /** Whether the state is real rather than defaults/seeded: DP 51 seen, or switched off (certain). */
  isKnown (ctx) {
    return ctx.mixKnown || !ctx.on
  },

  /**
   * Master switch command { on, brightness, hue, saturation, kelvin } → DPs, for one part
   * ('rgb' | 'white') or 'both'. Colour goes to the RGB part, colour temperature to the white part.
   */
  fromCommon (cmd, ctx, config, part = 'both') {
    let { rgbOn, whiteOn } = effective(ctx)
    const rgbP = part !== 'white'
    const whiteP = part !== 'rgb'
    const [minK, maxK] = u.kelvinRange(config)
    const mix = { ...ctx.mix }
    if (cmd.on !== undefined) {
      if (part === 'both') {
        if (!cmd.on) {
          rgbOn = whiteOn = false
        } else if (!rgbOn && !whiteOn) { // switching on restores the light's last mode
          rgbOn = ctx.lastOnMode === MODE.RGB || ctx.lastOnMode === MODE.BOTH
          whiteOn = ctx.lastOnMode === MODE.WHITE || ctx.lastOnMode === MODE.BOTH
        }
      } else if (rgbP) {
        rgbOn = !!cmd.on
      } else {
        whiteOn = !!cmd.on
      }
    }
    if (cmd.brightness !== undefined) {
      if (rgbP) mix.rgbBri = u.to1000(cmd.brightness)
      if (whiteP) mix.whiteBri = u.to1000(cmd.brightness)
    }
    if (rgbP && cmd.hue !== undefined) mix.hue = u.clamp(Math.round(cmd.hue), 0, 360)
    if (rgbP && cmd.saturation !== undefined) mix.sat = u.to1000(cmd.saturation, 0)
    if (whiteP && cmd.kelvin !== undefined) mix.temp = u.kelvinToTemp(cmd.kelvin, minK, maxK)
    ctx.mix = mix
    return command(ctx, rgbOn, whiteOn)
  },

  /**
   * State of one part (or both) for a master switch. Until DP 51 has been seen only "off" is
   * certain: { on: false } without values, or null while switched on.
   */
  commonState (ctx, config, part = 'both') {
    if (!ctx.mixKnown) return ctx.on ? null : { on: false }
    const { rgbOn, whiteOn } = effective(ctx)
    const [minK, maxK] = u.kelvinRange(config)
    const m = ctx.mix
    const rgb = { on: rgbOn, brightness: u.to100(m.rgbBri), hue: m.hue, saturation: u.to100(m.sat) }
    const white = { on: whiteOn, brightness: u.to100(m.whiteBri), kelvin: u.tempToKelvin(m.temp, minK, maxK) }
    if (part === 'rgb') return rgb
    if (part === 'white') return white
    const lit = rgbOn ? rgb : whiteOn ? white : rgb
    return { on: rgbOn || whiteOn, brightness: lit.brightness, hue: rgb.hue, saturation: rgb.saturation, kelvin: white.kelvin }
  },

  /** One output message payload per part; each is valid per-part input. */
  splitOutputs (norm) {
    return [{ part: 'rgb', payload: norm.rgb }, { part: 'white', payload: norm.white }]
  },

  normalised (ctx, config) {
    const { rgbOn, whiteOn } = effective(ctx)
    const [minK, maxK] = u.kelvinRange(config)
    const m = ctx.mix
    return {
      on: rgbOn || whiteOn,
      rgb: { on: rgbOn, hue: m.hue, saturation: u.to100(m.sat), brightness: u.to100(m.rgbBri), color: color.rgbToHex(color.hsbToRgb(m.hue, u.to100(m.sat), 100)) },
      white: { on: whiteOn, brightness: u.to100(m.whiteBri), kelvin: u.tempToKelvin(m.temp, minK, maxK) }
    }
  },

  statusText (norm) {
    const parts = []
    if (norm.rgb.on) parts.push(`RGB ${norm.rgb.brightness}%`)
    if (norm.white.on) parts.push(`White ${norm.white.brightness}% ${norm.white.kelvin}K`)
    return parts.length ? parts.join(' · ') : 'Off'
  }
}
