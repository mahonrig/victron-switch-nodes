/**
 * Profile: Tuya thermostats and heaters (categories 'wk' thermostat, 'qn' heater, 'rs' water heater)
 * with the common layout (make-all/tuya-local: arlec_panel_heater, beca_bht002, beca_bac002, …):
 *
 *   1  switch         bool, power
 *   2  temp_set       setpoint
 *   3  temp_current   measured temperature
 *   4+ mode / preset / child lock / eco … (vary by model; send with a raw { dps } input)
 *
 * DPs 2 and 3 use one temperature unit, which varies by model: whole °C (Arlec panel heaters),
 * ½ °C (Beca BHT-002: 21 °C is 42) or 0.1 °C. config.tempScale is 1, 2 or 10 (°C × scale), or
 * 'auto' to guess it from the first readings; the editor's Test fills it in (configFromDps).
 * Celsius only. Not supported: Beca BHP-6000 (DP 1 is its display light) and models using other DPs.
 *
 * Venus: output_1 = on/off (type 1) for DP 1, output_2 = temperature setpoint (type 3) with the
 * measured temperature as Measurement. The GX's setpoint control has no on/off of its own.
 */
const { SWITCH_TYPE } = require('@offgridgalaxy/victron-virtual-switch-core')
const u = require('./util')

const DP = { POWER: '1', SET: '2', CURRENT: '3' }
const CATEGORIES = ['wk', 'qn', 'rs']
const SCALES = [1, 2, 10]
const INPUT_ERROR = 'Expected true/false/"toggle", a setpoint in °C or { on, setpoint }'

/** Guess the temperature unit from raw setpoint / measured values; null if neither is known. */
function guessScale (setRaw, currentRaw) {
  const vals = [setRaw, currentRaw].filter(v => typeof v === 'number')
  if (!vals.length) return null
  const max = Math.max(...vals)
  if (max > 100) return 10 // 0.1 °C: 20 °C is 200
  if (max >= 36) return 2 // ½ °C: 20 °C is 40 (indoor temperatures and setpoints rarely reach 36 °C)
  return 1
}

function configuredScale (config) {
  const n = Number(config.tempScale)
  return SCALES.includes(n) ? n : null
}

function range (config) {
  const min = u.numberOr(config.setpointMin, 5)
  const max = u.numberOr(config.setpointMax, 35)
  return min < max ? [min, max] : [5, 35]
}

function createContext () {
  return { on: undefined, setRaw: undefined, currentRaw: undefined, scale: null }
}

function absorb (dps, ctx, config) {
  if (dps) {
    if (typeof dps[DP.POWER] === 'boolean') ctx.on = dps[DP.POWER]
    if (typeof dps[DP.SET] === 'number') ctx.setRaw = dps[DP.SET]
    if (typeof dps[DP.CURRENT] === 'number') ctx.currentRaw = dps[DP.CURRENT]
  }
  ctx.scale = configuredScale(config) || ctx.scale || guessScale(ctx.setRaw, ctx.currentRaw)
}

const toC = (raw, scale) => typeof raw === 'number' && scale ? Math.round(raw / scale * 10) / 10 : undefined

function setpointDps (celsius, ctx, config) {
  const c = Number(celsius)
  if (!Number.isFinite(c)) throw new Error(INPUT_ERROR)
  const [min, max] = range(config)
  const scale = ctx.scale || configuredScale(config) || 1
  ctx.setRaw = Math.round(u.clamp(c, min, max) * scale)
  return { [DP.SET]: ctx.setRaw }
}

module.exports = {
  id: 'thermostat',
  label: 'Thermostat / heater (DP 1-3)',
  signatureDps: ['1', '2', '3'],
  guessScale,

  detect (category, dpIds, dps) {
    // DPs 1-3 are too common to recognise a thermostat without its category
    if (!CATEGORIES.includes(category)) return 0
    const ids = (dpIds || []).map(String)
    if (![DP.POWER, DP.SET, DP.CURRENT].every(k => ids.includes(k))) return 0
    const v = dps || {}
    if (v[DP.POWER] !== undefined && typeof v[DP.POWER] !== 'boolean') return 0
    if ([DP.SET, DP.CURRENT].some(k => v[k] !== undefined && typeof v[k] !== 'number')) return 0
    return 12
  },

  /** Settings Test fills in from the device's values: the temperature unit. */
  configFromDps (dps) {
    const scale = guessScale(dps?.[DP.SET], dps?.[DP.CURRENT])
    return scale ? { tempScale: String(scale) } : {}
  },

  outputs (config) {
    const name = config.name || 'Heater'
    const [min, max] = range(config)
    const scale = configuredScale(config)
    const common = { group: config.group || '', showUi: Number(config.showUi ?? 1) }
    return [
      { key: 'output_1', type: SWITCH_TYPE.TOGGLE, customName: config.output1Name || name, ...common },
      {
        key: 'output_2',
        type: SWITCH_TYPE.TEMPERATURE_SETPOINT,
        customName: config.output2Name || `${name} setpoint`,
        min,
        max,
        step: u.numberOr(config.setpointStep, scale === 1 ? 1 : 0.5),
        measurement: true,
        ...common
      }
    ]
  },

  /** Setpoints differ by 0.5 °C; the bridge's default 1-step tolerance would swallow that. */
  dimmingTolerance: 0.01,

  createContext,

  commandReady (ctx) {
    return !!ctx.scale
  },

  toVenus (dps, ctx, config) {
    absorb(dps, ctx, config)
    const out = {}
    if (typeof ctx.on === 'boolean') out.output_1 = { State: ctx.on ? 1 : 0 }
    const setpoint = toC(ctx.setRaw, ctx.scale)
    const current = toC(ctx.currentRaw, ctx.scale)
    const sp = {}
    if (typeof ctx.on === 'boolean') sp.State = ctx.on ? 1 : 0
    if (setpoint !== undefined) {
      const [min, max] = range(config)
      sp.Dimming = u.clamp(setpoint, min, max)
    }
    if (current !== undefined) sp.Measurement = current
    if (Object.keys(sp).length) out.output_2 = sp
    return out
  },

  toTuya (outputKey, changes, ctx, config) {
    if (outputKey === 'output_1' && changes.State !== undefined) {
      ctx.on = !!changes.State
      return { [DP.POWER]: ctx.on }
    }
    if (outputKey === 'output_2' && changes.Dimming !== undefined) return setpointDps(changes.Dimming, ctx, config)
    return null
  },

  /** Node input: true/false/'toggle' (power), a number (setpoint °C), or { on, setpoint }. */
  fromInput (payload, ctx, config) {
    if (typeof payload === 'number') return setpointDps(payload, ctx, config)
    const simple = u.parseOnValue(payload)
    if (simple !== undefined) {
      ctx.on = simple === 'toggle' ? !ctx.on : simple
      return { [DP.POWER]: ctx.on }
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(INPUT_ERROR)
    const dps = {}
    const on = u.parseOnValue(payload.on)
    if (on !== undefined) dps[DP.POWER] = ctx.on = on === 'toggle' ? !ctx.on : on
    if (payload.setpoint !== undefined) Object.assign(dps, setpointDps(payload.setpoint, ctx, config))
    if (!Object.keys(dps).length) throw new Error(INPUT_ERROR)
    return dps
  },

  /** Master switch: on/off only. Not part of RGB/white switches. */
  fromCommon (cmd, ctx, config, part = 'both') {
    if (part === 'rgb' || part === 'white' || cmd.on === undefined) return {}
    ctx.on = !!cmd.on
    return { [DP.POWER]: ctx.on }
  },

  commonState (ctx, config, part = 'both') {
    if (part === 'rgb' || part === 'white' || typeof ctx.on !== 'boolean') return null
    return { on: ctx.on }
  },

  /** { on, setpoint °C, temperature °C } */
  normalised (ctx) {
    const out = { on: !!ctx.on }
    const setpoint = toC(ctx.setRaw, ctx.scale)
    const temperature = toC(ctx.currentRaw, ctx.scale)
    if (setpoint !== undefined) out.setpoint = setpoint
    if (temperature !== undefined) out.temperature = temperature
    return out
  },

  statusText (norm) {
    const parts = [norm.on ? 'On' : 'Off']
    if (norm.temperature !== undefined) parts.push(`${norm.temperature}°C`)
    if (norm.setpoint !== undefined) parts.push(`set ${norm.setpoint}°C`)
    return parts.join(' · ')
  }
}
