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
const { acquire, release } = require('./direct-member')

let nextSetId = 1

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
    this.id = nextSetId++
    this.direct = new Map() // entry index → shared DirectMember this row holds
    this._subs = new Map() // entry index → { member, onChange, onWarning }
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

  _owner (i) {
    return `${this.id}:${i}`
  }

  /** Stop using the shared connection for row i. */
  _drop (i) {
    const sub = this._subs.get(i)
    if (!sub) return
    sub.member.removeListener('change', sub.onChange)
    sub.member.removeListener('warning', sub.onWarning)
    this._subs.delete(i)
    this.direct.delete(i)
    release(this.entries[i].deviceId, this._owner(i))
  }

  _reconcile () {
    this.entries.forEach((e, i) => {
      if (!e.deviceId) return
      if (this.registry.byDevice(e.deviceId)) {
        this._drop(i) // the Tuya Switch node takes the connection
        return
      }
      if (!this.ready) return
      const held = this._subs.get(i)
      if (held) {
        if (!held.member.running) held.member.start() // retry after an error
        return
      }
      // one connection per device, shared with every other master that includes it
      const { member, mismatch } = acquire(e, this.deps, this._owner(i))
      const onChange = () => { if (!this.closed) this.emit('change') }
      const onWarning = msg => this.emit('warning', msg)
      member.on('change', onChange)
      member.on('warning', onWarning)
      this._subs.set(i, { member, onChange, onWarning })
      this.direct.set(i, member)
      if (mismatch) this.emit('warning', `${e.name || e.deviceId}: also used by another master with different settings; using the first one`)
    })
  }

  /** The member serving row i: its switch node, or the shared direct connection. */
  _resolve (e, i) {
    if (e.node) {
      const m = this.registry.get(e.node)
      return m ? { m, id: e.node, via: 'node' } : null
    }
    const viaNode = this.registry.byDevice(e.deviceId)
    if (viaNode) return { m: viaNode, id: e.deviceId, via: 'node' }
    const dm = this.direct.get(i)
    return dm && dm.running ? { m: dm, id: e.deviceId, via: 'direct' } : null
  }

  list () {
    const out = []
    this.entries.forEach((e, i) => {
      const r = this._resolve(e, i)
      if (r) out.push(wrap(r.m, r.id, e.part, r.via))
    })
    return out
  }

  /**
   * For a master with separate RGB and white switches: the members of one of them. Rows whose
   * part is 'both' or `part` join it, and are controlled as `part`. Same interface as the set.
   */
  view (part) {
    const set = this
    const v = new EventEmitter()
    v.setMaxListeners(0)
    const rows = set.entries.map((e, i) => ({ e, i })).filter(({ e }) => e.part === 'both' || e.part === part)
    v.entries = rows.map(r => r.e)
    v.list = () => {
      const out = []
      for (const { e, i } of rows) {
        const r = set._resolve(e, i)
        if (r) out.push(wrap(r.m, r.id, part, r.via))
      }
      return out
    }
    v.missing = () => rows.length - v.list().length
    const forward = () => v.emit('change')
    set.on('change', forward)
    v.close = () => set.removeListener('change', forward)
    return v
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
    for (const i of [...this._subs.keys()]) this._drop(i) // others may still use the connection
  }
}

module.exports = { TuyaMemberSet, normaliseEntries }
