/**
 * Two-way sync between a Venus OS SwitchDevice and a TuyaClient, through a device profile
 * (lib/profiles). Same approach as node-red-contrib-victron-wled's bridge:
 * - device DPs → profile.toVenus → device.set (never echoes back as a user change)
 * - GX/VRM changes ('userChange') → profile.toTuya → client.set
 * - while the user is changing things (a command less than settleMs ago), device pushes are
 *   held back and the latest full state is applied once things settle, so GX sliders don't jump
 */
const { EventEmitter } = require('events')
const debug = require('debug')('victron-tuya:bridge')

// conversion rounding between Tuya 0-1000 / Kelvin and Venus 0-100 / Kelvin
const LIGHT_TOLERANCE = [2, 1, 1, 1, 10]

function nearlyEqual (a, b, key, dimmingTolerance = 1) {
  if (key === 'LightControls') {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((v, i) => {
        const d = Math.abs(v - b[i])
        return (i === 0 ? Math.min(d, 360 - d) : d) <= LIGHT_TOLERANCE[i]
      })
  }
  if (key === 'Dimming') return typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= dimmingTolerance
  return false
}

class TuyaVenusBridge extends EventEmitter {
  constructor ({ device, client, profile, config = {}, settleMs = 750, commandWaitMs = 5000, pollMs }) {
    super()
    this.device = device
    this.client = client
    this.profile = profile
    this.config = config
    this.settleMs = settleMs
    this.commandWaitMs = commandWaitMs
    // readings some devices only report when asked (energy plugs): profile.pollDps, every pollMs
    this.pollDps = typeof profile.pollDps === 'function' ? profile.pollDps(config) : []
    this.pollMs = pollMs ?? (config.pollSeconds !== undefined && config.pollSeconds !== '' ? Number(config.pollSeconds) * 1000 : 15000)
    this._pollTimer = null
    this._queued = [] // commands waiting for the device's state (see _whenReady)
    this._queueTimer = null
    this.ctx = profile.createContext()
    this.outputKeys = profile.outputs(config).map(o => o.key)
    if (typeof profile.seed === 'function') {
      // start from what the GX shows (restored from the last run) until the light reports
      const venus = {}
      for (const key of this.outputKeys) {
        venus[key] = { State: device.get(key, 'State'), LightControls: device.get(key, 'LightControls'), Dimming: device.get(key, 'Dimming') }
      }
      profile.seed(this.ctx, venus, config)
    }
    this.online = false
    this.haveState = false
    this.fullDps = {}
    this.lastCommandAt = 0
    this.lastCommandSource = null
    this.lastOutput = null
    this._settleTimer = null
    this._handlers = {
      dps: (changed, full) => this._onDps(full),
      connected: (version) => this._onConnected(version),
      disconnected: () => this._onDisconnected(),
      userChange: (key, changes) => this._onUserChange(key, changes)
    }
  }

  start () {
    this.client.on('dps', this._handlers.dps)
    this.client.on('connected', this._handlers.connected)
    this.client.on('disconnected', this._handlers.disconnected)
    this.device.on('userChange', this._handlers.userChange)
    this._setOnline(false)
    this.client.start()
  }

  stop () {
    clearTimeout(this._settleTimer)
    clearTimeout(this._queueTimer)
    this._stopPolling()
    this._queued = []
    this.client.removeListener('dps', this._handlers.dps)
    this.client.removeListener('connected', this._handlers.connected)
    this.client.removeListener('disconnected', this._handlers.disconnected)
    this.device.removeListener('userChange', this._handlers.userChange)
  }

  _setOnline (online) {
    for (const key of this.outputKeys) this._safe(() => this.device.setOnline(key, online))
  }

  // ---- device → Venus ---------------------------------------------------------

  _onConnected (version) {
    this.online = true
    this.emit('online', true, version)
    this._startPolling()
  }

  _onDisconnected () {
    this.online = false
    this._stopPolling()
    this._setOnline(false)
    this.emit('online', false)
  }

  _startPolling () {
    this._stopPolling()
    if (!this.pollDps.length || !(this.pollMs > 0) || typeof this.client.requestDps !== 'function') return
    this._pollTimer = setInterval(() => {
      if (this.client.connected) Promise.resolve(this.client.requestDps(this.pollDps)).catch(() => {})
    }, Math.max(this.pollMs, 2000))
    if (this._pollTimer.unref) this._pollTimer.unref()
  }

  _stopPolling () {
    clearInterval(this._pollTimer)
    this._pollTimer = null
  }

  _onDps (full) {
    this.fullDps = full
    const sinceCommand = Date.now() - this.lastCommandAt
    if (sinceCommand < this.settleMs) {
      clearTimeout(this._settleTimer)
      this._settleTimer = setTimeout(() => this._applyToVenus(), this.settleMs - sinceCommand)
      return
    }
    this._applyToVenus()
  }

  _applyToVenus () {
    clearTimeout(this._settleTimer)
    this._settleTimer = null
    const values = this.profile.toVenus(this.fullDps, this.ctx, this.config)
    this.haveState = true
    for (const [key, vals] of Object.entries(values)) {
      const update = {}
      for (const [prop, v] of Object.entries(vals)) {
        const current = this.device.get(key, prop)
        if (!nearlyEqual(current, v, prop, this.profile.dimmingTolerance)) update[prop] = v
      }
      this._safe(() => this.device.set(key, update))
      if (this.online) this._safe(() => this.device.setOnline(key, true))
    }
    this._emitOutput()
    if (this._queued.length && this._readyForCommands()) this._flushQueued()
  }

  // ---- commands wait for the device's state ------------------------------------
  // A command is built from the profile's context (e.g. the dual light sends its whole DP 51), so
  // before the device has reported its state it would be built from defaults and overwrite the
  // device's real settings. Until then commands are held, the device is asked for its state, and
  // they are built and sent once it arrives (or after commandWaitMs at the latest).

  _readyForCommands () {
    return this.haveState && (typeof this.profile.commandReady !== 'function' || this.profile.commandReady(this.ctx))
  }

  _whenReady (build, source) {
    if (this._readyForCommands()) return this._send(build(), source)
    this._queued.push({ build, source })
    if (!this._queueTimer) {
      if (this.client.connected && typeof this.client.requestDps === 'function') {
        this.client.requestDps(this.profile.signatureDps || [])
      }
      this._queueTimer = setTimeout(() => this._flushQueued(), this.commandWaitMs)
    }
  }

  _flushQueued () {
    clearTimeout(this._queueTimer)
    this._queueTimer = null
    const queued = this._queued
    this._queued = []
    for (const { build, source } of queued) {
      try {
        this._send(build(), source)
      } catch (err) {
        this.emit('warning', err.message)
      }
    }
  }

  _emitOutput () {
    // don't report guessed values (e.g. before the dual light's DP 51 has arrived)
    if (typeof this.profile.isKnown === 'function' && !this.profile.isKnown(this.ctx)) return
    const payload = this.profile.normalised(this.ctx, this.config)
    const json = JSON.stringify(payload)
    if (json === this.lastOutput) return
    this.lastOutput = json
    const recent = Date.now() - this.lastCommandAt < this.settleMs * 2
    this.emit('state', payload, { ...this.fullDps }, recent ? this.lastCommandSource : 'device')
  }

  // ---- Venus → device ---------------------------------------------------------

  _onUserChange (key, changes) {
    if ('State' in changes) this._safe(() => this.device.setOnline(key, this.online))
    this._whenReady(() => this.profile.toTuya(key, changes, this.ctx, this.config), 'venus')
  }

  /** Node input: profile-specific payload, or { dps: { '20': true, ... } } sent as-is. Throws on bad input. */
  handleInput (payload, part) {
    if (payload && typeof payload === 'object' && payload.dps && typeof payload.dps === 'object') {
      this._send(payload.dps, 'input')
      return
    }
    if (this._readyForCommands()) {
      this._send(this.profile.fromInput(payload, this.ctx, this.config, part), 'input') // throws on bad input
      return
    }
    this._whenReady(() => this.profile.fromInput(payload, this.ctx, this.config, part), 'input')
  }

  /** Master switch command (see victron-virtual-switch-core MasterSwitch) for one part or 'both'. */
  applyCommon (cmd, part) {
    if (typeof this.profile.fromCommon !== 'function') throw new Error(`${this.profile.label} can't be part of a master switch`)
    this._whenReady(() => this.profile.fromCommon(cmd, this.ctx, this.config, part || 'both'), 'master')
  }

  /** Current state for a master switch, or null while it isn't known yet. */
  commonState (part) {
    if (!this.haveState || typeof this.profile.commonState !== 'function') return null
    return this.profile.commonState(this.ctx, this.config, part || 'both')
  }

  _send (dps, source) {
    if (!dps || Object.keys(dps).length === 0) return
    this.lastCommandAt = Date.now()
    this.lastCommandSource = source
    debug(`${source} → device`, dps)
    this.client.set(dps)
  }

  _safe (fn) {
    try {
      fn()
    } catch (err) {
      this.emit('warning', err.message)
    }
  }
}

module.exports = { TuyaVenusBridge, nearlyEqual }
