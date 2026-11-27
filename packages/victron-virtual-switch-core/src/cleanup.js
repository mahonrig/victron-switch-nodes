/**
 * Removes /Settings/Devices/vsw_<id> entries left behind by nodes that were deleted.
 * Mirrors node-red-contrib-victron src/services/virtual-device-cleanup.js (MIT, Victron Energy BV),
 * but only for this library's own 'vsw_' prefix.
 */
const debug = require('debug')('victron-virtual-switch-core:cleanup')
const { DEVICE_PREFIX } = require('./constants')
const { sanitizeIdForDbus } = require('./dbus-helpers')

/**
 * @param {Array} deviceEntries GetValue result entries for /Settings/Devices: [['vsw_x/ClassAndVrmInstance', variant], ...]
 * @param {string[]} activeServices names currently on the bus
 * @param {Set<string>} deployedIds D-Bus-sanitised ids of all deployed Node-RED nodes
 * @returns {string[]} device path prefixes to remove, e.g. ['vsw_abc']
 */
function findOrphanedDevices (deviceEntries, activeServices, deployedIds) {
  const prefixes = new Set()
  for (const entry of deviceEntries || []) {
    const p = entry?.[0]
    if (typeof p === 'string' && p.startsWith(DEVICE_PREFIX) && p.endsWith('/ClassAndVrmInstance')) {
      prefixes.add(p.split('/')[0])
    }
  }
  return [...prefixes].filter(devicePath => {
    const id = devicePath.slice(DEVICE_PREFIX.length)
    if (deployedIds && deployedIds.has(id)) return false
    return !activeServices.includes(`com.victronenergy.switch.${devicePath}`)
  })
}

function getDeployedDbusIds (RED) {
  const ids = new Set()
  if (RED?.nodes?.eachNode) RED.nodes.eachNode(n => ids.add(sanitizeIdForDbus(n.id)))
  return ids
}

/**
 * @param {object} api { getValue, removeSettings } from addVictronInterfaces
 * @param {object} bus dbus bus (for listNames)
 */
async function cleanupOrphanedDevices (RED, api, bus) {
  const result = await api.getValue({
    path: '/Settings/Devices',
    interface: 'com.victronenergy.BusItem',
    destination: 'com.victronenergy.settings'
  })
  const entries = result?.[1]?.[0]
  if (!Array.isArray(entries)) return []
  const active = await new Promise(resolve => bus.listNames((err, names) => resolve(err ? [] : (names || []))))
  const orphans = findOrphanedDevices(entries, active, getDeployedDbusIds(RED))
  for (const device of orphans) {
    try {
      await api.removeSettings([{ path: `/Settings/Devices/${device}/ClassAndVrmInstance` }])
      debug(`removed orphaned ${device}`)
    } catch (err) {
      debug(`failed to remove ${device}: ${err}`)
    }
  }
  return orphans
}

module.exports = { findOrphanedDevices, getDeployedDbusIds, cleanupOrphanedDevices }
