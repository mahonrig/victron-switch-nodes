/**
 * Minimal in-memory stand-in for a dbus-native-victron bus, good enough for the real
 * dbus-victron-virtual addVictronInterfaces/addSettings to run against.
 */
const { EventEmitter } = require('events')

const SIG = {
  i: [{ type: 'i' }],
  d: [{ type: 'd' }],
  s: [{ type: 's' }],
  ai: [{ type: 'a', child: [{ type: 'i' }] }],
  as: [{ type: 'as' }]
}

class FakeBus {
  constructor ({ instance = 101, settingsEntries = [] } = {}) {
    this.connection = new EventEmitter()
    this.exported = {}
    this.names = []
    this.instance = instance
    this.settingsEntries = settingsEntries
    this.removedSettings = []
    this.addSettingsCalls = 0
  }

  exportInterface (iface, path, desc) {
    this.exported[path] = { iface, desc }
  }

  requestName (name, flags, cb) {
    // what another client (e.g. the GX GUI) could see the moment the name appears
    this.exportedAtRequestName = Object.keys(this.exported)
    if (this.nameTakenCount > 0) { // simulate the previous owner still holding the name
      this.nameTakenCount--
      return cb(null, 3)
    }
    this.names.push(name)
    cb(null, 1)
  }

  releaseName (name, cb) {
    this.names = this.names.filter(n => n !== name)
    cb(null, 1)
  }

  listNames (cb) {
    cb(null, this.names.slice())
  }

  invoke (msg, cb) {
    if (msg.member === 'AddSettings') {
      this.addSettingsCalls++
      const path = msg.body[0][0][0][1][1]
      return cb(null, [[['path', [SIG.s, [path]]], ['error', [SIG.i, [0]]], ['value', [SIG.s, [`switch:${this.instance}`]]]]])
    }
    if (msg.member === 'GetValue' && msg.path === '/Settings/Devices') {
      return cb(null, [SIG.s, [this.settingsEntries]])
    }
    if (msg.member === 'RemoveSettings') {
      this.removedSettings.push(...msg.body[0])
      return cb(null, [0])
    }
    cb(new Error(`FakeBus: unhandled ${msg.member} ${msg.path}`))
  }

  /** Simulate the GX GUI writing a single path, e.g. gxSetValue('SwitchableOutput/output_1/State', 'i', 1). */
  gxSetValue (path, type, value) {
    const exp = this.exported['/' + path]
    if (!exp) throw new Error(`not exported: ${path}`)
    return exp.iface.SetValue([SIG[type], [value]])
  }

  end () {
    this.connection.emit('end')
  }
}

function fakeDbus (busFactory) {
  const buses = []
  const make = () => { const b = busFactory(); buses.push(b); return b }
  return { buses, systemBus: make, sessionBus: make, createClient: make }
}

module.exports = { FakeBus, fakeDbus }
