/**
 * Master switch: one Venus OS switch output that controls several member devices.
 *
 * Device packages (Tuya, WLED, …) make their nodes available as members through a
 * MemberRegistry; a master node picks members by node id (and optionally a part, e.g. the RGB
 * or white part of a dual light) through a MemberSet.
 *
 * Members speak a common command/state format:
 *   command { on?, brightness? (0-100), hue? (0-360), saturation? (0-100), kelvin? }
 *   state   { on, brightness, hue?, saturation?, kelvin? }   (null while unknown)
 */
const { EventEmitter } = require('events')
const { SWITCH_TYPE } = require('./constants')
const { rgbToHsb, hexToRgb, clamp } = require('./color')

const MASTER_MODES = {
  toggle: SWITCH_TYPE.TOGGLE,
  dimmer: SWITCH_TYPE.DIMMABLE,
  rgb: SWITCH_TYPE.RGB_COLOR_WHEEL,
  cct: SWITCH_TYPE.CCT_WHEEL
}

/** Output definition for createSwitchDevice. */
function masterOutput (mode, { name, group, showUi } = {}) {
  const type = MASTER_MODES[mode]
  if (type === undefined) throw new Error(`Unknown master mode: ${mode}`)
  return { key: 'output_1', type, customName: name || 'Master switch', group: group || '', showUi: Number(showUi ?? 1) }
}

/**
 * Where device nodes offer themselves as members.
 * register(id, { name, online(), state(part), apply(cmd, part) }); notify(id) on every change.
 */
class MemberRegistry extends EventEmitter {
  constructor () {
    super()
    this.setMaxListeners(0)
    this.members = new Map()
  }

  register (id, member) {
    this.members.set(id, member)
    this.emit('change', id)
  }

  unregister (id, member) {
    if (member && this.members.get(id) !== member) return // replaced by a newer instance
    this.members.delete(id)
    this.emit('change', id)
  }

  notify (id) {
    this.emit('change', id)
  }

  get (id) {
    return this.members.get(id) || null
  }
}

/** A master's selected members: [{ node: id, part? }] resolved against a registry. */
class MemberSet extends EventEmitter {
  constructor (registry, entries) {
    super()
    this.registry = registry
    this.entries = (entries || []).filter(e => e && e.node)
    this.ids = new Set(this.entries.map(e => e.node))
    this._onChange = (id) => { if (this.ids.has(id)) this.emit('change') }
    registry.on('change', this._onChange)
  }

  list () {
    const out = []
    for (const e of this.entries) {
      const m = this.registry.get(e.node)
      if (!m) continue
      out.push({
        id: e.node,
        part: e.part,
        name: m.name,
        online: typeof m.online === 'function' ? m.online() : true,
        state: () => m.state(e.part),
        apply: (cmd) => m.apply(cmd, e.part)
      })
    }
    return out
  }

  missing () {
    return this.entries.filter(e => !this.registry.get(e.node)).length
  }

  close () {
    this.registry.removeListener('change', this._onChange)
  }
}

const LC_TOLERANCE = [2, 1, 1, 1, 10]
function nearlyEqual (a, b, prop) {
  if (prop === 'LightControls') {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => {
      const d = Math.abs(v - b[i])
      return (i === 0 ? Math.min(d, 360 - d) : d) <= LC_TOLERANCE[i]
    })
  }
  if (prop === 'Dimming') return typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1
  return a === b
}

function parseOn (v) {
  if (v === true || v === 1 || v === '1') return true
  if (v === false || v === 0 || v === '0') return false
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'on' || s === 'true') return true
    if (s === 'off' || s === 'false') return false
    if (s === 'toggle') return 'toggle'
  }
  return undefined
}

class MasterSwitch extends EventEmitter {
  /**
   * @param {object} opts
   * @param {object} opts.device SwitchDevice whose output `key` has the type for `mode`
   * @param {'toggle'|'dimmer'|'rgb'|'cct'} opts.mode
   * @param {MemberSet} opts.members (list(), missing(), 'change' events)
   */
  constructor ({ device, mode, members, key = 'output_1', settleMs = 750 }) {
    super()
    if (MASTER_MODES[mode] === undefined) throw new Error(`Unknown master mode: ${mode}`)
    this.device = device
    this.mode = mode
    this.members = members
    this.key = key
    this.settleMs = settleMs
    this.lastCommandAt = 0
    this.lastSource = null
    this.lastOutput = null
    this.lastLc = (device.get(key, 'LightControls') || [0, 0, 0, 0, 0]).slice()
    this._settleTimer = null
    this._onChange = () => this._schedule()
    this._onUserChange = (k, changes) => { if (k === this.key) this._fromVenus(changes) }
  }

  start () {
    this.members.on('change', this._onChange)
    this.device.on('userChange', this._onUserChange)
    this._apply()
  }

  stop () {
    clearTimeout(this._settleTimer)
    this.members.removeListener('change', this._onChange)
    this.device.removeListener('userChange', this._onUserChange)
  }

  // ---- GX → members ---------------------------------------------------------------

  _fromVenus (changes) {
    const cmd = {}
    if (changes.State !== undefined) cmd.on = !!changes.State
    if (changes.Dimming !== undefined && this.mode === 'dimmer') cmd.brightness = clamp(Math.round(changes.Dimming), 0, 100)
    const lc = changes.LightControls
    if (Array.isArray(lc) && lc.length >= 5 && (this.mode === 'rgb' || this.mode === 'cct')) {
      const prev = this.lastLc
      if (lc[2] !== prev[2]) cmd.brightness = clamp(Math.round(lc[2]), 0, 100)
      if (this.mode === 'rgb' && (lc[0] !== prev[0] || lc[1] !== prev[1])) {
        cmd.hue = clamp(Math.round(lc[0]), 0, 360)
        cmd.saturation = clamp(Math.round(lc[1]), 0, 100)
      }
      if (this.mode === 'cct' && lc[4] !== prev[4]) cmd.kelvin = Math.round(lc[4])
      this.lastLc = lc.slice()
    }
    this._send(cmd, 'venus')
  }

  /**
   * Node input: true/false/1/0/'on'/'off'/'toggle', or { on, brightness, hue, saturation, kelvin, color }.
   * Throws on invalid input.
   */
  handleInput (payload) {
    const on = parseOn(payload)
    if (on !== undefined) {
      this._send({ on: on === 'toggle' ? !this.isOn() : on }, 'input')
      return
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Expected true/false/"toggle" or { on, brightness, hue, saturation, kelvin, color }')
    }
    const cmd = {}
    if (payload.on !== undefined) {
      const v = parseOn(payload.on)
      if (v === undefined) throw new Error(`Invalid on value: ${JSON.stringify(payload.on)}`)
      cmd.on = v === 'toggle' ? !this.isOn() : v
    }
    const num = (k, min, max) => {
      if (payload[k] === undefined) return
      const n = Number(payload[k])
      if (!Number.isFinite(n)) throw new Error(`${k} must be a number`)
      cmd[k] = clamp(Math.round(n), min, max)
    }
    num('brightness', 0, 100)
    num('hue', 0, 360)
    num('saturation', 0, 100)
    num('kelvin', 1000, 10000)
    if (payload.color !== undefined) {
      const rgb = Array.isArray(payload.color) ? payload.color : hexToRgb(payload.color)
      if (!rgb) throw new Error('color must be "#rrggbb" or [r, g, b]')
      const [h, s] = rgbToHsb(...rgb)
      cmd.hue = h
      cmd.saturation = s
    }
    this._send(cmd, 'input')
  }

  _send (cmd, source) {
    if (!cmd || Object.keys(cmd).length === 0) return
    this.lastCommandAt = Date.now()
    this.lastSource = source
    for (const m of this.members.list()) {
      try {
        m.apply(cmd)
      } catch (err) {
        this.emit('warning', `${m.name || m.id}: ${err.message}`)
      }
    }
    if ('on' in cmd) this._safe(() => this.device.setOnline(this.key, this._anyOnline()))
  }

  // ---- members → GX ---------------------------------------------------------------

  _states () {
    return this.members.list().map(m => {
      let s = null
      try { s = m.state() } catch (e) {}
      return { m, s }
    })
  }

  isOn () {
    return this._states().some(x => x.s && x.s.on)
  }

  _anyOnline () {
    return this.members.list().some(m => m.online)
  }

  _schedule () {
    const since = Date.now() - this.lastCommandAt
    if (since < this.settleMs) {
      clearTimeout(this._settleTimer)
      this._settleTimer = setTimeout(() => this._apply(), this.settleMs - since)
      return
    }
    this._apply()
  }

  _apply () {
    clearTimeout(this._settleTimer)
    this._settleTimer = null
    const states = this._states()
    const known = states.filter(x => x.s)
    const lit = known.filter(x => x.s.on)
    // the values shown come from the first lit member, else the first one that reports values
    const hasValues = x => x.s.brightness !== undefined
    const rep = ((lit.find(hasValues) || known.find(hasValues)) || {}).s || null
    const on = lit.length > 0

    const values = { State: on ? 1 : 0 }
    if (rep) {
      const bri = clamp(Math.round(Number(rep.brightness) || 0), 0, 100)
      if (this.mode === 'dimmer') values.Dimming = bri
      if (this.mode === 'rgb') {
        const prev = this.device.get(this.key, 'LightControls') || [0, 0, 0, 0, 0]
        values.LightControls = [rep.hue ?? prev[0], rep.saturation ?? prev[1], bri, 0, 0].map(v => Math.round(v))
      }
      if (this.mode === 'cct') {
        const prev = this.device.get(this.key, 'LightControls') || [0, 0, 0, 0, 0]
        values.LightControls = [0, 0, bri, 0, Math.round(rep.kelvin ?? prev[4])]
      }
    }
    const update = {}
    for (const [prop, v] of Object.entries(values)) {
      if (!nearlyEqual(this.device.get(this.key, prop), v, prop)) update[prop] = v
    }
    this._safe(() => {
      this.device.set(this.key, update)
      if (update.LightControls) this.lastLc = update.LightControls.slice()
      this.device.setOnline(this.key, this._anyOnline())
    })

    const payload = {
      on,
      ...(rep ? { brightness: rep.brightness, hue: rep.hue, saturation: rep.saturation, kelvin: rep.kelvin } : {}),
      members: states.map(({ m, s }) => ({ id: m.id, name: m.name, part: m.part, on: !!(s && s.on), online: m.online }))
    }
    for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k]
    const json = JSON.stringify(payload)
    if (json !== this.lastOutput) {
      this.lastOutput = json
      const recent = Date.now() - this.lastCommandAt < this.settleMs * 2
      this.emit('state', payload, recent ? this.lastSource : 'member', { total: this.members.entries.length, missing: this.members.missing(), lit: lit.length })
    }
  }

  _safe (fn) {
    try {
      fn()
    } catch (err) {
      this.emit('warning', err.message)
    }
  }
}

module.exports = { MasterSwitch, MemberRegistry, MemberSet, MASTER_MODES, masterOutput }
