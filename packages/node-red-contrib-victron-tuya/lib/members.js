/**
 * The package's member registry: every running Tuya Switch node registers here so Tuya
 * Master Switch nodes can control it through its own connection (many Tuya devices accept
 * only one local connection). Shared by both node files through the module cache.
 */
const { MemberRegistry } = require('victron-virtual-switch-core')

module.exports = new MemberRegistry()
