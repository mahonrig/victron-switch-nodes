/**
 * A Tuya Master Switch's members. Same interface as victron-virtual-switch-core's MemberSet
 * (list(), missing(), 'change', close(), entries), with two kinds of rows:
 *
 *   { node, part }                         a Tuya Switch node, through its own connection
 *   { account, deviceId, ip, …, part }     a device from a Smart Life account
 *
 * An account device uses the Tuya Switch node for that device whenever one is running (many
 * devices accept only one local connection), and otherwise its own DirectMember connection.
 * It hands over in both directions as switch nodes come and go.
 */
const { EventEmitter } = require('events')
const { DirectMember } = require('./direct-member')

const PARTS = ['both', 'rgb', 'white']

function normaliseEntries (list) {
  return (Array.isArray(list) ? list : []).map(m => {
    if (!m || typeof m !== 'object') return null
    const part = PARTS.includes(m.part) ? m.part : 'both'
    if (typeof m.node === 'string' && m.node) return { node: m.node, part }
    if (typeof m.account === 'string' && m.account && typeof m.deviceId === 'string' && m.deviceId) {
      return {
        account: m.account,
        deviceId: m.deviceId,
        name: m.name || '',
        ip: m.ip || '',
        port: Number(m.port) || 6668,
        version: m.version || 'auto',
        profile: m.profile || '',
        dpIds: Array.isArray(m.dpIds) ? m.dpIds.map(String) : [],
        category: m.category || '',
        profileManual: !!m.profileManual,
        part
      }
    }
    return null
  }).filter(Boolean)
}

function wrap (m, id, part, via) {
  return {
    id,
    part,
    name: m.name,
    via,
    online: typeof m.online === 'function' ? m.online() : true,
    state: () => m.state(part),
    apply: (cmd) => m.apply(cmd, part)
  }
}

class TuyaMemberSet extends EventEmitter {
  /**
   * @param {object} registry TuyaMemberRegistry
   * @param {Array} entries rows (see above)
   * @param {object} deps { getAccount(id), DirectMember?, TuyaClient?, clientOptions?, settleMs? }
   */
  constructor (registry, entries, deps = {}) {
    super()
    this.registry = registry
    this.deps = deps
    this.entries = normaliseEntries(entries)
    this.direct = new Map() // entry index → DirectMember
    this.ready = false // direct connections wait until all flows have started
    this.closed = false
    const watched = new Set()
    for (const e of this.entries) watched.add(e.node || `device:${e.deviceId}`)
    this._onChange = (id) => {
      if (!watched.has(id) || this.closed) return
      if (id.startsWith('device:')) this._reconcile()
      this.emit('change')
    }
    registry.on('change', this._onChange)
  }

  /** Allow direct connections (call once Node-RED's flows have started). */
  startDirect () {
    if (this.closed) return
    this.ready = true
    this._reconcile()
    this.emit('change')
  }

  _reconcile () {
    this.entries.forEach((e, i) => {
      if (!e.deviceId) return
      const viaNode = this.registry.byDevice(e.deviceId)
      let dm = this.direct.get(i)
      if (viaNode) {
        if (dm && dm.running) dm.stop() // the Tuya Switch node takes the connection
        return
      }
      if (!this.ready) return
      if (!dm) {
        const Impl = this.deps.DirectMember || DirectMember
        dm = new Impl(e, this.deps)
        dm.on('change', () => { if (!this.closed) this.emit('change') })
        dm.on('warning', msg => this.emit('warning', msg))
        this.direct.set(i, dm)
      }
      if (!dm.running) dm.start()
    })
  }

  list () {
    const out = []
    this.entries.forEach((e, i) => {
      if (e.node) {
        const m = this.registry.get(e.node)
        if (m) out.push(wrap(m, e.node, e.part, 'node'))
        return
      }
      const viaNode = this.registry.byDevice(e.deviceId)
      if (viaNode) {
        out.push(wrap(viaNode, e.deviceId, e.part, 'node'))
        return
      }
      const dm = this.direct.get(i)
      if (dm && dm.running) out.push(wrap(dm, e.deviceId, e.part, 'direct'))
    })
    return out
  }

  missing () {
    return this.entries.length - this.list().length
  }

  /** Per-row problems for the node status, e.g. ['Deck light: no IP address']. */
  problems () {
    const out = []
    this.entries.forEach((e, i) => {
      if (e.node) {
        if (!this.registry.get(e.node)) out.push('Tuya Switch node not deployed')
        return
      }
      const dm = this.direct.get(i)
      if (dm && dm.error && !this.registry.byDevice(e.deviceId)) out.push(`${e.name || e.deviceId}: ${dm.error}`)
    })
    return out
  }

  close () {
    this.closed = true
    this.registry.removeListener('change', this._onChange)
    for (const dm of this.direct.values()) dm.stop()
    this.direct.clear()
  }
}

module.exports = { TuyaMemberSet, normaliseEntries }
