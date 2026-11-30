const { SwitchDevice } = require('./switch-device')
const constants = require('./constants')
const color = require('./color')
const { outputPath, parseOutputPath } = require('./properties')
const { sanitizeIdForDbus, getTcpBusAddress } = require('./dbus-helpers')
const { MasterSwitch, MemberRegistry, MemberSet, MASTER_MODES, masterOutput } = require('./master')

/**
 * Create a Venus OS switch device with one or more outputs.
 * @see SwitchDevice
 */
function createSwitchDevice (RED, opts, deps) {
  return new SwitchDevice(RED, opts, deps)
}

module.exports = {
  createSwitchDevice,
  SwitchDevice,
  ...constants,
  color,
  outputPath,
  parseOutputPath,
  sanitizeIdForDbus,
  getTcpBusAddress,
  MasterSwitch,
  MemberRegistry,
  MemberSet,
  MASTER_MODES,
  masterOutput
}
