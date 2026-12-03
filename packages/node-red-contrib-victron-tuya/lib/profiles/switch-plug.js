/**
 * Profile: Tuya smart plugs, power strips and relay switches (categories 'cz', 'pc', 'kg').
 *
 *   1-6  switch_1 … switch_6   bool, one per socket / gang
 *   9    countdown_1           s (not used here)
 *   38   relay_status          power-on behaviour: 'off' | 'on' | 'memory' (not used here)
 *   40   child_lock            bool (not used here)
 *   41,42,43                   cycle/random timers, inching (not used here)
 *
 * Venus: one on/off switch (type 1) per socket DP present in config.dpIds.
 * Settings DPs can still be sent with a raw { dps: { "38": "memory" } } input.
 */
const { SWITCH_TYPE } = require('victron-virtual-switch-core')
const u = require('./util')

const SOCKET_DPS = ['1', '2', '3', '4', '5', '6']
const LIGHT_DPS = ['20', '21', '22', '24', '51'] // a light, not a plug

/** The socket DPs this device has, in order (at least DP 1). */
function sockets (config) {
  const ids = Array.isArray(config.dpIds) && config.dpIds.length ? config.dpIds.map(String) : ['1']
  const found = SOCKET_DPS.filter(k => ids.includes(k))
  return found.length ? found : ['1']
}

function createContext () {
  return { on: {} } // socket DP → bool
}

function absorb (dps, ctx) {
  for (const k of SOCKET_DPS) {
    if (dps && typeof dps[k] === 'boolean') ctx.on[k] = dps[k]
  }
}

module.exports = {
  id: 'switch-plug',
  label: 'Smart plug / power strip (DP 1-6)',
  signatureDps: ['1'],
  usesDpIds: true, // the editor keeps the device's DP list: it says how many sockets there are

  detect (category, dpIds, dps) {
    const ids = (dpIds || []).map(String)
    if (!ids.includes('1') || LIGHT_DPS.some(k => ids.includes(k))) return 0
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

  createContext,

  toVenus (dps, ctx, config) {
    absorb(dps, ctx)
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

  normalised (ctx, config) {
    const s = sockets(config)
    const out = { on: s.some(dp => ctx.on[dp]) }
    if (s.length > 1) out.sockets = s.map(dp => !!ctx.on[dp])
    return out
  },

  statusText (norm) {
    if (norm.sockets) return norm.sockets.map((on, i) => `${i + 1}:${on ? 'on' : 'off'}`).join(' ')
    return norm.on ? 'On' : 'Off'
  }
}
