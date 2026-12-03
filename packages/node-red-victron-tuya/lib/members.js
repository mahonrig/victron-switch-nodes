/**
 * The package's member registry: every running Tuya Switch node registers here so Tuya
 * Master Switch nodes can control it through its own connection (many Tuya devices accept
 * only one local connection). Shared by both node files through the module cache.
 *
 * Members carry their Tuya `deviceId`, so a master that picked a device from an account can
 * find a Tuya Switch node for it (byDevice). Changes are announced with the node id and with
 * 'device:<deviceId>'.
 */
const { MemberRegistry } = require('@offgridgalaxy/victron-virtual-switch-core')

class TuyaMemberRegistry extends MemberRegistry {
  register (id, member) {
    super.register(id, member)
    if (member && member.deviceId) this.emit('change', `device:${member.deviceId}`)
  }

  unregister (id, member) {
    const current = this.members.get(id)
    super.unregister(id, member)
    if (current && current.deviceId && !this.members.has(id)) this.emit('change', `device:${current.deviceId}`)
  }

  notify (id) {
    super.notify(id)
    const m = this.members.get(id)
    if (m && m.deviceId) this.emit('change', `device:${m.deviceId}`)
  }

  /** The running Tuya Switch node member for a Tuya device id, or null. */
  byDevice (deviceId) {
    for (const m of this.members.values()) if (m.deviceId === deviceId) return m
    return null
  }
}

module.exports = new TuyaMemberRegistry()
module.exports.TuyaMemberRegistry = TuyaMemberRegistry
