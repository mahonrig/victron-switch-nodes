/**
 * Profile: Tuya wall / inline dimmers (categories 'tgq', 'tgkg'). Layout from make-all/tuya-local
 * (ion_wifi_dimmer, dimming_1ch_switch, liwokit_dimmerswitch):
 *
 *   1  switch_led_1       bool
 *   2  bright_value_1     10-1000
 *   3  brightness_min_1   (setting, not used here)
 *   4  led_type_1         'led' | 'incandescent' | 'halogen' (setting, not used here)
 *   5  brightness_max_1   (setting, not used here)
 *   6  countdown_1        (not used here)
 *
 * Venus: one dimmable switch (type 2): State ↔ DP 1, Dimming 1-100 % ↔ DP 2.
 * Settings DPs can still be sent with a raw { dps: { "3": 100 } } input.
 */
const { SWITCH_TYPE } = require('@offgridgalaxy/victron-virtual-switch-core')
const u = require('./util')

const DP = { SWITCH: '1', BRIGHT: '2', LED_TYPE: '4' }
const CATEGORIES = ['tgq', 'tgkg']
const INPUT_ERROR = 'Expected true/false/"toggle", a brightness 0-100 or { on, brightness }'

function createContext () {
  return { on: undefined, bri: undefined } // DP 1, DP 2 (10-1000)
}

function absorb (dps, ctx) {
  if (!dps) return
  if (typeof dps[DP.SWITCH] === 'boolean') ctx.on = dps[DP.SWITCH]
  if (typeof dps[DP.BRIGHT] === 'number') ctx.bri = dps[DP.BRIGHT]
}

/** brightness % → DPs; 0 switches off and keeps the last brightness. */
function brightnessDps (pct, ctx) {
  const v = u.clamp(Number(pct), 0, 100)
  if (!Number.isFinite(v)) throw new Error(INPUT_ERROR)
  if (v === 0) {
    ctx.on = false
    return { [DP.SWITCH]: false }
  }
  ctx.on = true
  ctx.bri = u.to1000(v)
  return { [DP.SWITCH]: true, [DP.BRIGHT]: ctx.bri }
}

module.exports = {
  id: 'dimmer',
  label: 'Dimmer (DP 1 + 2)',
  signatureDps: ['1', '2'],

  detect (category, dpIds, dps) {
    const ids = (dpIds || []).map(String)
    if (!ids.includes(DP.SWITCH) || !ids.includes(DP.BRIGHT)) return 0
    const v = dps || {}
    if (v[DP.SWITCH] !== undefined && typeof v[DP.SWITCH] !== 'boolean') return 0
    if (v[DP.BRIGHT] !== undefined && typeof v[DP.BRIGHT] !== 'number') return 0
    if (CATEGORIES.includes(category)) return 12
    // no category: only with a dimmer's tell-tale DPs (brightness 10-1000 and an LED-type setting)
    const bri = v[DP.BRIGHT]
    if (typeof bri === 'number' && bri >= 10 && bri <= 1000 && typeof v[DP.LED_TYPE] === 'string') return 7
    return 0
  },

  outputs (config) {
    return [{
      key: 'output_1',
      type: SWITCH_TYPE.DIMMABLE,
      customName: config.output1Name || config.name || 'Dimmer',
      group: config.group || '',
      showUi: Number(config.showUi ?? 1)
    }]
  },

  createContext,

  toVenus (dps, ctx) {
    absorb(dps, ctx)
    const out = {}
    if (typeof ctx.on === 'boolean') out.State = ctx.on ? 1 : 0
    if (typeof ctx.bri === 'number') out.Dimming = Math.max(1, u.to100(ctx.bri))
    return Object.keys(out).length ? { output_1: out } : {}
  },

  toTuya (outputKey, changes, ctx) {
    if (outputKey !== 'output_1') return null
    const dps = {}
    if (changes.State !== undefined) dps[DP.SWITCH] = ctx.on = !!changes.State
    if (changes.Dimming !== undefined) dps[DP.BRIGHT] = ctx.bri = u.to1000(changes.Dimming)
    return Object.keys(dps).length ? dps : null
  },

  /** Node input: true/false/'toggle', a brightness 0-100 (0 = off), or { on, brightness }. */
  fromInput (payload, ctx) {
    if (typeof payload === 'number') return brightnessDps(payload, ctx)
    const simple = u.parseOnValue(payload)
    if (simple !== undefined) {
      ctx.on = simple === 'toggle' ? !ctx.on : simple
      return { [DP.SWITCH]: ctx.on }
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(INPUT_ERROR)
    const dps = {}
    if (payload.brightness !== undefined) Object.assign(dps, brightnessDps(u.numberOr(payload.brightness, NaN), ctx))
    const on = u.parseOnValue(payload.on)
    if (on !== undefined) dps[DP.SWITCH] = ctx.on = on === 'toggle' ? !ctx.on : on
    if (!Object.keys(dps).length) throw new Error(INPUT_ERROR)
    return dps
  },

  /** Master switch: on/off and brightness; colours don't apply. Not part of RGB/white switches. */
  fromCommon (cmd, ctx, config, part = 'both') {
    if (part === 'rgb' || part === 'white') return {}
    const dps = {}
    if (cmd.on !== undefined) dps[DP.SWITCH] = ctx.on = !!cmd.on
    if (cmd.brightness !== undefined) dps[DP.BRIGHT] = ctx.bri = u.to1000(cmd.brightness)
    return dps
  },

  commonState (ctx, config, part = 'both') {
    if (part === 'rgb' || part === 'white' || typeof ctx.on !== 'boolean') return null
    const out = { on: ctx.on }
    if (typeof ctx.bri === 'number') out.brightness = u.to100(ctx.bri)
    return out
  },

  /** { on, brightness % } */
  normalised (ctx) {
    const out = { on: !!ctx.on }
    if (typeof ctx.bri === 'number') out.brightness = Math.max(1, u.to100(ctx.bri))
    return out
  },

  statusText (norm) {
    if (!norm.on) return 'Off'
    return norm.brightness !== undefined ? `On ${norm.brightness}%` : 'On'
  }
}
