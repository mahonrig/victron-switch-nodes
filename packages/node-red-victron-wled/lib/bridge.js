/**
 * Two-way sync between a Venus OS SwitchDevice and a WledClient.
 *
 * - WLED → Venus: every pushed WLED state is mapped onto output_1 (light) and output_2 (preset).
 * - Venus → WLED: GX/VRM changes ('userChange') are mapped to WLED commands.
 * - While the user is actively changing something (a command was sent less than settleMs ago),
 *   WLED pushes are not copied back to Venus, so the GX slider doesn't jump back while dragging.
 *   The latest WLED state is applied once things settle.
 */
const { EventEmitter } = require('events')
const debug = require('debug')('victron-wled:bridge')
const { SWITCH_TYPE } = require('@offgridgalaxy/victron-virtual-switch-core')
const m = require('./mapping')

const LIGHT = 'output_1'
const PRESET = 'output_2'

class WledVenusBridge extends EventEmitter {
  /**
   * @param {object} opts
   * @param {object} opts.device SwitchDevice (or compatible)
   * @param {object} opts.client WledClient (or compatible)
   * @param {boolean} [opts.presets=true] whether output_2 (preset dropdown) exists
   * @param {'auto'|'rgb'|'rgbw'} [opts.lightType='auto']
   * @param {number} [opts.settleMs=750]
   * @param {number} [opts.presetRefreshMs=300000]
   */
  constructor ({ device, client, presets = true, lightType = 'auto', settleMs = 750, presetRefreshMs = 300000 }) {
    super()
    this.device = device
    this.client = client
    this.presetsEnabled = presets
    this.lightType = lightType
    this.settleMs = settleMs
    this.presetRefreshMs = presetRefreshMs

    this.rgbw = lightType === 'rgbw' ||
      (lightType === 'auto' && device.get(LIGHT, 'Settings/Type') === SWITCH_TYPE.RGB_WHITE_DIMMER)
    this.presets = []
    this.wledState = null
    this.online = false
    this.venusLight = (device.get(LIGHT, 'LightControls') || [0, 0, 0, 0, 0]).slice()
    this.lastCommandAt = 0
    this.lastCommandSource = null
    this.lastOutput = null
    this._settleTimer = null
    this._presetTimer = null
    this._unknownPs = null
    this._unknownPsAt = 0
    this._presetFetch = null
    // last applied preset and the effect it produced: { id, signature } (see _trackPreset)
    this.activePreset = null

    this._handlers = {
      state: (state, info) => this._onWledState(state, info),
      connected: () => this._onConnected(),
      disconnected: () => this._onDisconnected(),
      userChange: (key, changes) => this._onUserChange(key, changes)
    }
  }

  start () {
    this.client.on('state', this._handlers.state)
    this.client.on('connected', this._handlers.connected)
    this.client.on('disconnected', this._handlers.disconnected)
    this.device.on('userChange', this._handlers.userChange)
    this.device.setOnline(LIGHT, false)
    this.client.start()
  }

  stop () {
    clearTimeout(this._settleTimer)
    clearInterval(this._presetTimer)
    this.client.removeListener('state', this._handlers.state)
    this.client.removeListener('connected', this._handlers.connected)
    this.client.removeListener('disconnected', this._handlers.disconnected)
    this.device.removeListener('userChange', this._handlers.userChange)
  }

  // ---- WLED → Venus --------------------------------------------------------

  _onConnected () {
    this.online = true
    this.emit('online', true)
    this.refreshPresets()
    clearInterval(this._presetTimer)
    if (this.presetsEnabled && this.presetRefreshMs > 0) {
      this._presetTimer = setInterval(() => this.refreshPresets(), this.presetRefreshMs)
      if (this._presetTimer.unref) this._presetTimer.unref()
    }
  }

  _onDisconnected () {
    this.online = false
    clearInterval(this._presetTimer)
    this._safe(() => this.device.setOnline(LIGHT, false))
    this.emit('online', false)
  }

  /**
   * WLED sets ps to -1 on any later change, even on/off or brightness, while the preset's
   * effect keeps running. So remember the effect a preset produced, and keep reporting that
   * preset for as long as the effect is unchanged. Called for every WLED push.
   */
  _trackPreset (state) {
    const ps = Number(state?.ps)
    const signature = m.effectSignature(state)
    if (ps > 0) {
      this.activePreset = { id: ps, signature }
    } else if (this.activePreset && this.activePreset.signature !== signature) {
      this.activePreset = null
    }
  }

  /** The WLED state with ps replaced by the preset that is actually still running. */
  _stateWithActivePreset (state) {
    const ps = this.activePreset ? this.activePreset.id : -1
    return Number(state.ps) === ps ? state : { ...state, ps }
  }

  /** The user asked for a solid colour: whatever WLED reports next, no preset is running. */
  _forgetPreset () {
    this.activePreset = null
  }

  _onWledState (state, info) {
    this.wledState = state
    this._trackPreset(state)
    if (info && this.lightType === 'auto') {
      const rgbw = m.hasWhiteChannel(info)
      if (rgbw !== this.rgbw) {
        this.rgbw = rgbw
        debug(`detected ${rgbw ? 'RGBW' : 'RGB'} strip`)
        this._safe(() => this.device.set(LIGHT, {
          'Settings/Type': rgbw ? SWITCH_TYPE.RGB_WHITE_DIMMER : SWITCH_TYPE.RGB_COLOR_WHEEL
        }))
      }
    }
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
    if (!this.wledState) return
    const state = this._stateWithActivePreset(this.wledState)
    const v = m.wledToVenus(state, { presets: this.presets, rgbw: this.rgbw, previous: this.venusLight })
    const lightControls = m.nearlyEqualLightControls(v.LightControls, this.venusLight) ? this.venusLight : v.LightControls
    this.venusLight = lightControls.slice()

    this._safe(() => {
      this.device.set(LIGHT, { State: v.State, LightControls: lightControls })
      this.device.setOnline(LIGHT, this.online)
      if (this.presetsEnabled) this.device.set(PRESET, { Dimming: v.presetIndex })
    })
    if (v.unknownPreset) this._refreshForUnknownPreset(Number(state.ps))
    this._emitOutput(state)
  }

  _emitOutput (state) {
    const payload = m.normalisedState(state, { presets: this.presets, rgbw: this.rgbw })
    const json = JSON.stringify(payload)
    if (json === this.lastOutput) return
    this.lastOutput = json
    const recent = Date.now() - this.lastCommandAt < this.settleMs * 2
    this.emit('state', payload, recent ? this.lastCommandSource : 'wled')
  }

  /** A preset we don't know about was applied (e.g. newly saved): reload, at most every 30s per id. */
  _refreshForUnknownPreset (ps) {
    const now = Date.now()
    if (ps === this._unknownPs && now - this._unknownPsAt < 30000) return
    this._unknownPs = ps
    this._unknownPsAt = now
    this.refreshPresets()
  }

  /** Fetch presets.json and update the dropdown labels. */
  refreshPresets () {
    if (!this.presetsEnabled) return Promise.resolve(this.presets)
    if (this._presetFetch) return this._presetFetch
    this._presetFetch = this.client.fetchPresets()
      .then(presets => {
        this.presets = presets
        this._safe(() => this.device.setLabels(PRESET, m.presetLabels(presets)))
        if (this.wledState) this._applyToVenus()
        return presets
      })
      .catch(err => {
        this.emit('warning', `Could not load WLED presets: ${err.message}`)
        return this.presets
      })
      .finally(() => { this._presetFetch = null })
    return this._presetFetch
  }

  // ---- Venus → WLED --------------------------------------------------------

  _effectActive () {
    const seg = m.mainSegment(this.wledState || {})
    return (seg.fx && seg.fx !== 0) || this.activePreset !== null
  }

  _onUserChange (key, changes) {
    if (key === LIGHT) {
      const previous = this.venusLight
      const cmd = m.venusLightToWled(changes, { previous, rgbw: this.rgbw, effectActive: this._effectActive() })
      if (Array.isArray(changes.LightControls)) this.venusLight = changes.LightControls.slice()
      if (cmd.seg && cmd.seg.fx === 0) {
        this._forgetPreset()
        if (this.presetsEnabled) this._safe(() => this.device.set(PRESET, { Dimming: 0 }))
      }
      if ('State' in changes) this._safe(() => this.device.setOnline(LIGHT, this.online))
      this._send(cmd, 'venus')
    } else if (key === PRESET && changes.Dimming !== undefined) {
      const cmd = m.venusPresetToWled(changes.Dimming, this.presets)
      if (Number(changes.Dimming) === 0) this._forgetPreset()
      if (cmd) this._send(cmd, 'venus')
    }
  }

  /** Apply a node input payload (see mapping.inputToWled). Throws on invalid input. */
  handleInput (payload) {
    const { cmd, error } = m.inputToWled(payload, { presets: this.presets, rgbw: this.rgbw })
    if (error) throw new Error(error)
    if (cmd.seg && cmd.seg.fx === 0 && cmd.ps === undefined) this._forgetPreset()
    this._send(cmd, 'input')
  }

  _send (cmd, source) {
    if (!cmd || Object.keys(cmd).length === 0) return
    this.lastCommandAt = Date.now()
    this.lastCommandSource = source
    debug(`${source} → WLED`, cmd)
    this.client.queue(cmd)
  }

  _safe (fn) {
    try {
      fn()
    } catch (err) {
      this.emit('warning', err.message)
    }
  }
}

module.exports = { WledVenusBridge, LIGHT, PRESET }
