/**
 * SwitchDevice: one Venus OS switch device (com.victronenergy.switch.vsw_<id>) with one or more
 * SwitchableOutput/<key> outputs, owned by a Node-RED node.
 *
 * The D-Bus connection, settings registration and service-name handling follow
 * node-red-contrib-victron src/nodes/victron-virtual-switch.js (MIT, Victron Energy BV).
 *
 * Device → Venus updates go through set(), which never triggers the 'userChange' event.
 * Changes made on the GX / VRM / other D-Bus clients are reported via 'userChange'.
 */
const { EventEmitter } = require('events')
const debug = require('debug')('victron-virtual-switch-core:device')
const { DEVICE_PREFIX, SWITCH_STATUS } = require('./constants')
const { buildSwitchInterface, outputPath, parseOutputPath } = require('./properties')
const { sanitizeIdForDbus, createBus, callAddSettingsWithRetry, getDeviceInstance } = require('./dbus-helpers')
const persist = require('./persist')
const { cleanupOrphanedDevices } = require('./cleanup')

const RECONNECT_DELAY_MS = 1000
const REGISTER_RETRY_DELAY_MS = 10000

// one orphan cleanup per Node-RED process (per deploy cycle)
let cleanupTimer = null
let cleanupDone = false

function sameValue (a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])
  }
  return a === b
}

class SwitchDevice extends EventEmitter {
  /**
   * @param {object} RED Node-RED runtime (used for settings.userDir and deployed node ids)
   * @param {object} opts
   * @param {string} opts.id unique, stable id (normally node.id)
   * @param {string} opts.customName device name shown on the GX
   * @param {string} [opts.serial]
   * @param {object[]} opts.outputs [{ key, type, customName, group, showUi, validTypes, labels }]
   * @param {object} [deps] injectable dependencies (for tests): dbus, victron, env, persistDir,
   *   cleanupDelayMs, persistDelayMs
   */
  constructor (RED, opts, deps = {}) {
    super()
    if (!opts || !opts.id) throw new Error('SwitchDevice requires opts.id')
    this.RED = RED
    this.opts = opts
    this.deps = {
      dbus: deps.dbus || require('dbus-native-victron'),
      victron: deps.victron || require('dbus-victron-virtual'),
      env: deps.env || process.env,
      cleanupDelayMs: deps.cleanupDelayMs ?? 10000,
      persistDelayMs: deps.persistDelayMs ?? 2000
    }

    this.dbusId = sanitizeIdForDbus(opts.id)
    this.devicePath = `${DEVICE_PREFIX}${this.dbusId}`
    this.serviceName = `com.victronenergy.switch.${this.devicePath}`
    this.objectPath = `/${this.serviceName.replace(/\./g, '/')}`

    const { ifaceDesc, iface, outputs } = buildSwitchInterface(opts, this.serviceName)
    this.ifaceDesc = ifaceDesc
    this.iface = iface
    this.outputs = outputs

    this.persistDir = deps.persistDir || persist.getPersistDir(RED, this.deps.env)
    persist.loadState(this.persistDir, opts.id, iface, ifaceDesc)
    this._restoreConfigOwnedValues()
    this.saver = persist.createSaver(this.persistDir, opts.id, iface, ifaceDesc, this.deps.persistDelayMs)

    this.bus = null
    this.api = null
    this.registered = false
    this.closing = false
    this._localWrite = false
    this._retryTimer = null

    this.ready = new Promise(resolve => { this._resolveReady = resolve })
    this._connect()
  }

  /** Names, groups and allowed types always come from the node config, not the persisted file. */
  _restoreConfigOwnedValues () {
    for (const o of this.outputs) {
      const typeKey = outputPath(o.key, 'Settings/Type')
      if (!o.validTypes.includes(this.iface[typeKey])) this.iface[typeKey] = o.type
      const labelsKey = outputPath(o.key, 'Settings/Labels')
      if (labelsKey in this.iface && o.labels.length && !(this.iface[labelsKey] || []).length) {
        this.iface[labelsKey] = o.labels
      }
    }
    this.iface.CustomName = this.opts.customName || this.iface.CustomName
  }

  _connect () {
    if (this.closing) return
    let bus
    try {
      bus = createBus(this.deps.dbus, this.deps.env)
    } catch (err) {
      bus = null
      debug('createBus threw', err)
    }
    if (!bus) {
      this.emit('error', new Error('Could not connect to D-Bus'))
      this._scheduleRetry(REGISTER_RETRY_DELAY_MS)
      return
    }
    this.bus = bus

    const onLost = (reason) => {
      if (this.bus !== bus) return // stale bus
      const wasRegistered = this.registered
      this.registered = false
      this.api = null
      this.bus = null
      if (wasRegistered) this.emit('disconnected', reason)
      if (!this.closing) this._scheduleRetry(RECONNECT_DELAY_MS)
    }
    bus.connection.on('end', () => onLost('D-Bus connection closed'))
    bus.connection.on('error', (err) => {
      this.emit('error', err instanceof Error ? err : new Error(String(err)))
      onLost('D-Bus error')
    })

    this._register(bus).catch(err => {
      if (this.bus !== bus || this.closing) return
      this.emit('error', err instanceof Error ? err : new Error(String(err)))
      this._scheduleRetry(REGISTER_RETRY_DELAY_MS)
    })
  }

  _scheduleRetry (ms) {
    if (this._retryTimer || this.closing) return
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null
      if (this.bus) {
        try { this.bus.connection.end() } catch (e) {}
        this.bus = null
      }
      this._connect()
    }, ms)
    if (this._retryTimer.unref) this._retryTimer.unref()
  }

  async _register (bus) {
    const { victron } = this.deps
    const settings = await callAddSettingsWithRetry(victron.addSettings, bus, [{
      path: `/Settings/Devices/${this.devicePath}/ClassAndVrmInstance`,
      default: 'switch:100',
      type: 's'
    }])
    if (this.bus !== bus || this.closing) return

    const instance = getDeviceInstance(settings)
    if (instance === null) throw new Error('Could not obtain a device instance from localsettings')
    this.iface.DeviceInstance = instance

    // Export every path BEFORE requesting the service name. Other clients (the GX GUI,
    // node-red-contrib-victron's listener) read the whole tree the moment the name appears;
    // if paths are missing then, the GUI ends up with a partial device and hides outputs.
    bus.exportInterface(this.iface, this.objectPath, this.ifaceDesc)
    const api = victron.addVictronInterfaces(bus, this.ifaceDesc, this.iface, true,
      (event, data) => { if (this.api === api) this._onDbusEvent(event, data) })

    await new Promise((resolve, reject) => {
      bus.requestName(this.serviceName, 0x4, (err, retCode) => {
        if (err) return reject(new Error(`Could not request ${this.serviceName}: ${err}`))
        // With DBUS_NAME_FLAG_DO_NOT_QUEUE: 1 = primary owner, 4 = already owner (both fine),
        // 3 = exists, owned by another connection (e.g. a previous deploy still closing): retry.
        if (retCode === 1 || retCode === 4) return resolve()
        reject(new Error(retCode === 3
          ? `Service name ${this.serviceName} is still owned by another connection, retrying`
          : `requestName ${this.serviceName} returned ${retCode}`))
      })
    })
    if (this.bus !== bus || this.closing) return

    this.api = api
    this.registered = true
    debug(`registered ${this.serviceName} as instance ${instance}`)
    this.emit('registered', { deviceInstance: instance, serviceName: this.serviceName })
    this._resolveReady({ deviceInstance: instance, serviceName: this.serviceName })
    this._scheduleCleanup()
  }

  _scheduleCleanup () {
    if (cleanupDone || cleanupTimer || this.deps.cleanupDelayMs < 0) return
    cleanupTimer = setTimeout(async () => {
      cleanupTimer = null
      if (!this.registered || !this.api) return // try again from the next device to register
      cleanupDone = true
      try {
        await cleanupOrphanedDevices(this.RED, this.api, this.bus)
      } catch (err) {
        debug('cleanup failed', err)
      }
    }, this.deps.cleanupDelayMs)
    if (cleanupTimer.unref) cleanupTimer.unref()
  }

  _onDbusEvent (event, data) {
    if (event !== 'ItemsChanged' || !Array.isArray(data)) return
    const byOutput = {}
    let needsPersist = false
    for (const item of data) {
      const path = typeof item?.[0] === 'string' ? item[0].replace(/^\//, '') : null
      if (!path) continue
      if (this.ifaceDesc.properties[path]?.persist) needsPersist = true
      const parsed = parseOutputPath(path)
      if (!parsed) continue
      byOutput[parsed.key] = byOutput[parsed.key] || {}
      byOutput[parsed.key][parsed.prop] = this.iface[path]
    }
    if (needsPersist) this.saver.schedule()
    if (this._localWrite) return // our own set(): not a user change
    for (const [key, changes] of Object.entries(byOutput)) {
      debug(`user change on ${key}`, changes)
      this.emit('userChange', key, changes)
    }
  }

  /**
   * Update values from the device side (device → Venus). Unchanged values are skipped,
   * and the 'userChange' event is never emitted for these writes.
   * @param {string} key output key, e.g. 'output_1'
   * @param {object} values e.g. { State: 1, LightControls: [h, s, b, w, ct] }
   * @returns {boolean} true if anything changed
   */
  set (key, values) {
    const changes = {}
    for (const [prop, value] of Object.entries(values || {})) {
      if (value === undefined) continue
      const path = outputPath(key, prop)
      if (!this.ifaceDesc.properties[path]) throw new Error(`Unknown property ${path}`)
      if (!sameValue(this.iface[path], value)) changes[path] = value
    }
    if (Object.keys(changes).length === 0) return false

    if (this.registered && this.api) {
      this._localWrite = true
      try {
        this.api.setValuesLocally(changes)
      } finally {
        this._localWrite = false
      }
    } else {
      Object.assign(this.iface, changes) // exported with these values once (re)registered
      this.saver.schedule()
    }
    return true
  }

  /** Replace dropdown labels, keeping the selected index in range. */
  setLabels (key, labels) {
    const list = (labels || []).map(String)
    const dimmingKey = outputPath(key, 'Dimming')
    const values = { 'Settings/Labels': list }
    if ((this.iface[dimmingKey] ?? 0) >= list.length) values.Dimming = 0
    return this.set(key, values)
  }

  /** Convenience: Status follows on/off unless a fault is given. */
  setStatus (key, status) {
    return this.set(key, { Status: status })
  }

  setOnline (key, online) {
    const state = this.get(key, 'State')
    return this.setStatus(key, online ? (state ? SWITCH_STATUS.ON : SWITCH_STATUS.OFF) : SWITCH_STATUS.OUTPUT_FAULT)
  }

  get (key, prop) {
    return this.iface[outputPath(key, prop)]
  }

  /**
   * @param {boolean} [removed] true when the node was deleted: drops the persisted state file.
   * The settings entry is removed by the orphan cleanup on the next start.
   */
  close (removed = false) {
    this.closing = true
    clearTimeout(this._retryTimer)
    this._retryTimer = null
    if (removed) {
      this.saver.cancel()
      persist.removeState(this.persistDir, this.opts.id)
    } else {
      this.saver.flush()
    }
    const bus = this.bus
    this.bus = null
    this.api = null
    this.registered = false
    this.removeAllListeners('userChange')
    if (!bus) return Promise.resolve()
    return new Promise(resolve => {
      const finish = () => {
        try { bus.connection.end() } catch (e) {}
        resolve()
      }
      if (typeof bus.releaseName === 'function') {
        const t = setTimeout(finish, 2000)
        bus.releaseName(this.serviceName, () => { clearTimeout(t); finish() })
      } else {
        finish()
      }
    })
  }
}

/** For tests: reset the once-per-process cleanup. */
function _resetCleanupState () {
  if (cleanupTimer) clearTimeout(cleanupTimer)
  cleanupTimer = null
  cleanupDone = false
}

module.exports = { SwitchDevice, _resetCleanupState }
