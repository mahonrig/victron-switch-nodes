/**
 * Profile: Tuya smart plugs, power strips and relay switches (categories 'cz', 'pc', 'kg'),
 * with or without energy monitoring.
 *
 *   1-6  switch_1 … switch_6   bool, one per socket / gang
 *   9    countdown_1           s (not used here)
 *   38   relay_status          power-on behaviour: 'off' | 'on' | 'memory' (not used here)
 *   40   child_lock            bool (not used here)
 *   41,42,43                   cycle/random timers, inching (not used here)
 *
 * Energy monitoring (layouts from make-all/tuya-local; which one is decided from the DP list):
 *   v2 (most plugs, DP 19 present): 17 add_ele (Wh), 18 current (mA), 19 power (W ×10), 20 voltage (V ×10)
 *   v1 (DPs 5 + 6, no 3/8/19):       4 current (mA), 5 power (W ×10), 6 voltage (V ×10); DP 2 is a countdown
 *   v1 dual (DPs 8 + 9, no 3/19):   6 add_ele (Wh), 7 current (mA), 8 power (W ×10), 9 voltage (V ×10);
 *                                   sockets are DPs 1 + 2
 * Readings go to the node output and status (the GX on/off switch has no field for them). These
 * plugs report readings rarely, so the bridge asks for them every pollSeconds (pollDps).
 *
 * Venus: one on/off switch (type 1) per socket.
 * Settings DPs can still be sent with a raw { dps: { "38": "memory" } } input.
 */
const { SWITCH_TYPE } = require('@offgridgalaxy/victron-virtual-switch-core')
const u = require('./util')

const SOCKET_DPS = ['1', '2', '3', '4', '5', '6']
const LIGHT_DPS = ['21', '22', '24']
// dimmers, thermostats, heaters, water heaters: these have their own profiles
const OTHER_CATEGORIES = ['tgq', 'tgkg', 'wk', 'qn', 'rs']

// reading → [DP, divisor]
const ENERGY_LAYOUTS = {
  v2: { sockets: null, readings: { energy: ['17', 1000], current: ['18', 1000], power: ['19', 10], voltage: ['20', 10] } },
  v1: { sockets: ['1'], readings: { current: ['4', 1000], power: ['5', 10], voltage: ['6', 10] } },
  v1dual: { sockets: ['1', '2'], readings: { energy: ['6', 1000], current: ['7', 1000], power: ['8', 10], voltage: ['9', 10] } }
}

function dpList (config) {
  return Array.isArray(config.dpIds) && config.dpIds.length ? config.dpIds.map(String) : ['1']
}

/** Which energy-monitoring layout the device has, or null. */
function energyLayout (config) {
  const ids = dpList(config)
  const has = k => ids.includes(k)
  if (has('19')) return ENERGY_LAYOUTS.v2
  if (has('3')) return null // a power strip with sockets 1-6, not a v1 energy plug (those have no DP 3)
  if (has('8') && has('9')) return ENERGY_LAYOUTS.v1dual
  if (has('5') && has('6')) return ENERGY_LAYOUTS.v1
  return null
}

/** The socket DPs this device has, in order (at least DP 1). */
function sockets (config) {
  const layout = energyLayout(config)
  if (layout && layout.sockets) return layout.sockets
  const ids = dpList(config)
  const found = SOCKET_DPS.filter(k => ids.includes(k))
  return found.length ? found : ['1']
}

function createContext () {
  return { on: {}, readings: {} } // socket DP → bool; power/voltage/current/energy
}

function round (v, digits) {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

function absorb (dps, ctx, config) {
  for (const k of sockets(config)) {
    if (dps && typeof dps[k] === 'boolean') ctx.on[k] = dps[k]
  }
  const layout = energyLayout(config)
  if (!layout || !dps) return
  for (const [name, [dp, div]] of Object.entries(layout.readings)) {
    if (typeof dps[dp] === 'number') ctx.readings[name] = round(dps[dp] / div, 3)
  }
}

module.exports = {
  id: 'switch-plug',
  label: 'Smart plug / power strip (DP 1-6, energy monitoring)',
  signatureDps: ['1'],
  usesDpIds: true, // the editor keeps the device's DP list: it says how many sockets there are
  energyLayout,
  sockets,

  detect (category, dpIds, dps) {
    const ids = (dpIds || []).map(String)
    if (OTHER_CATEGORIES.includes(category)) return 0
    if (!ids.includes('1')) return 0
    // a light (DP 20 switch, 21-24 mode/brightness/colour). On an energy plug (DP 19 = power)
    // DP 20 is the voltage and 21-25 calibration settings.
    if (!ids.includes('19') && (ids.includes('20') || LIGHT_DPS.some(k => ids.includes(k)))) return 0
    if (ids.includes('51')) return 0
    if (dps && dps['1'] !== undefined && typeof dps['1'] !== 'boolean') return 0 // DP 1 isn't an on/off here
    return 6 + (['cz', 'pc', 'kg'].includes(category) ? 3 : 0)
  },

  outputs (config) {
    const s = sockets(config)
    const name = config.name || 'Outlet'
    const common = { group: config.group || '', showUi: Number(config.showUi ?? 1) }
    return s.map((dp, i) => ({
      key: `output_${i + 1}`,
      type: SWITCH_TYPE.TOGGLE,
      customName: (i === 0 && config.output1Name) || (i === 1 && config.output2Name) || (s.length === 1 ? name : `${name} ${i + 1}`),
      ...common
    }))
  },

  /** DPs the bridge asks for every pollSeconds: the energy readings, which these plugs rarely push. */
  pollDps (config) {
    const layout = energyLayout(config)
    return layout ? Object.values(layout.readings).map(([dp]) => dp) : []
  },

  createContext,

  toVenus (dps, ctx, config) {
    absorb(dps, ctx, config)
    const out = {}
    sockets(config).forEach((dp, i) => {
      if (typeof ctx.on[dp] === 'boolean') out[`output_${i + 1}`] = { State: ctx.on[dp] ? 1 : 0 }
    })
    return out
  },

  toTuya (outputKey, changes, ctx, config) {
    const m = /^output_(\d+)$/.exec(outputKey)
    const dp = m && sockets(config)[Number(m[1]) - 1]
    if (!dp || changes.State === undefined) return null
    ctx.on[dp] = !!changes.State
    return { [dp]: !!changes.State }
  },

  /**
   * Node input: true/false/1/0/'toggle' (all sockets), { on } (all sockets), or
   * { socket: 2, on: true } for one socket of a power strip.
   */
  fromInput (payload, ctx, config) {
    const s = sockets(config)
    const set = (targets, on) => {
      const dps = {}
      const anyOn = targets.some(dp => ctx.on[dp])
      for (const dp of targets) dps[dp] = ctx.on[dp] = on === 'toggle' ? !anyOn : on
      return dps
    }
    const simple = u.parseOnValue(payload)
    if (simple !== undefined) return set(s, simple)
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const on = u.parseOnValue(payload.on)
      if (on === undefined) throw new Error('Expected true/false/"toggle", { on } or { socket: 2, on: true }')
      if (payload.socket !== undefined) {
        const dp = s[Number(payload.socket) - 1]
        if (!dp) throw new Error(`No socket ${payload.socket}: this device has ${s.length}`)
        return set([dp], on)
      }
      return set(s, on)
    }
    throw new Error('Expected true/false/"toggle", { on } or { socket: 2, on: true }')
  },

  /** Master switch: on/off for all sockets; brightness and colours don't apply. Not part of RGB/white switches. */
  fromCommon (cmd, ctx, config, part = 'both') {
    if (part === 'rgb' || part === 'white' || cmd.on === undefined) return {}
    const dps = {}
    for (const dp of sockets(config)) dps[dp] = ctx.on[dp] = !!cmd.on
    return dps
  },

  commonState (ctx, config, part = 'both') {
    if (part === 'rgb' || part === 'white') return null
    const s = sockets(config)
    if (!s.some(dp => typeof ctx.on[dp] === 'boolean')) return null
    return { on: s.some(dp => ctx.on[dp]) }
  },

  /** { on, sockets? (power strips), power W, voltage V, current A, energy kWh (energy-monitoring plugs) } */
  normalised (ctx, config) {
    const s = sockets(config)
    const out = { on: s.some(dp => ctx.on[dp]) }
    if (s.length > 1) out.sockets = s.map(dp => !!ctx.on[dp])
    for (const k of ['power', 'voltage', 'current', 'energy']) {
      if (ctx.readings[k] !== undefined) out[k] = ctx.readings[k]
    }
    return out
  },

  statusText (norm) {
    const text = norm.sockets
      ? norm.sockets.map((on, i) => `${i + 1}:${on ? 'on' : 'off'}`).join(' ')
      : (norm.on ? 'On' : 'Off')
    return norm.power !== undefined ? `${text} · ${Math.round(norm.power * 10) / 10} W` : text
  }
}
