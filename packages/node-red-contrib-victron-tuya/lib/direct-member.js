/**
 * A master switch member that talks to a Tuya device itself, for devices picked from a Smart
 * Life account that have no Tuya Switch node of their own.
 *
 * It reuses TuyaClient + TuyaVenusBridge + the device profile, with a null device in place of
 * the Venus switch device: no GX presence, same protocol and mapping code as the switch nodes.
 */
const { EventEmitter } = require('events')
const { TuyaClient } = require('./tuya-client')
const { TuyaVenusBridge } = require('./bridge')
const { getProfile, detectProfile } = require('./profiles')

/** Stands in for a SwitchDevice: nothing is published on D-Bus. */
const NULL_DEVICE = {
  get () { return undefined },
  set () { return false },
  setOnline () {},
  on () {},
  removeListener () {}
}

// running direct members by device id, so the switch node editor's "Test" can reuse them
const directByDevice = new Map()

class DirectMember extends EventEmitter {
  /**
   * @param {object} entry { account, deviceId, ip, port, version, profile, dpIds, category, name }
   * @param {object} deps { getAccount(id) → account node with getKey(), TuyaClient, clientOptions, settleMs }
   */
  constructor (entry, deps) {
    super()
    this.entry = entry
    this.deps = deps
    this.deviceId = entry.deviceId
    this.name = entry.name || entry.deviceId
    this.error = null
    this.running = false
    this.client = null
    this.bridge = null
  }

  /** Open the connection. Returns false (with this.error set) if it can't. */
  start () {
    if (this.running) return true
    const e = this.entry
    const acct = this.deps.getAccount(e.account)
    const key = acct && typeof acct.getKey === 'function' ? acct.getKey(e.deviceId) : null
    let profile = getProfile(e.profile)
    if (!profile) {
      const best = detectProfile(e.category, e.dpIds || [])
      profile = best ? best.profile : null
    }
    this.error = null
    if (!acct) this.error = 'account missing'
    else if (!key) this.error = 'not in the account'
    else if (!e.ip) this.error = 'no IP address'
    else if (!profile) this.error = 'unknown device type'
    if (this.error) {
      this.emit('change')
      return false
    }
    const Client = this.deps.TuyaClient || TuyaClient
    try {
      this.client = new Client({
        id: e.deviceId,
        key,
        ip: e.ip,
        port: Number(e.port) || 6668,
        version: e.version || 'auto',
        ensureDps: profile.signatureDps,
        ...(this.deps.clientOptions || {})
      })
    } catch (err) {
      this.error = err.message
      this.emit('change')
      return false
    }
    this.bridge = new TuyaVenusBridge({
      device: NULL_DEVICE,
      client: this.client,
      profile,
      config: { name: this.name, dpIds: e.dpIds || [] },
      settleMs: this.deps.settleMs ?? 750
    })
    this.bridge.on('state', () => this.emit('change'))
    this.bridge.on('online', () => this.emit('change'))
    this.bridge.on('warning', msg => this.emit('warning', msg))
    this.client.on('error', () => {}) // reported as offline
    this.bridge.start()
    this.running = true
    directByDevice.set(e.deviceId, this)
    this.emit('change')
    return true
  }

  /** Close the connection (e.g. a Tuya Switch node for this device was deployed). */
  stop () {
    if (!this.running) return
    this.running = false
    this.bridge.stop()
    this.client.stop()
    if (directByDevice.get(this.deviceId) === this) directByDevice.delete(this.deviceId)
    this.bridge = null
    this.client = null
    this.emit('change')
  }

  online () {
    return !!(this.bridge && this.bridge.online)
  }

  state (part) {
    return this.bridge ? this.bridge.commonState(part) : null
  }

  apply (cmd, part) {
    if (!this.bridge) throw new Error(this.error || 'not connected')
    this.bridge.applyCommon(cmd, part)
  }
}

module.exports = { DirectMember, NULL_DEVICE, directByDevice }
