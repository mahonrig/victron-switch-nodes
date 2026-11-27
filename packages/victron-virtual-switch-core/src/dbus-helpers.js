/**
 * D-Bus helpers. Adapted from node-red-contrib-victron
 * src/nodes/victron-virtual-dbus-helpers.js (MIT, Victron Energy BV).
 */
const debug = require('debug')('victron-virtual-switch-core:dbus')

/** Make a Node-RED id safe for D-Bus service names and object paths. */
function sanitizeIdForDbus (id) {
  return String(id).replace(/[^A-Za-z0-9_]/g, '_')
}

/**
 * NODE_RED_DBUS_ADDRESS=host:port (as used by node-red-contrib-victron) → 'tcp:host=..,port=..'.
 * Returns null when not set, meaning the local system/session bus is used.
 */
function getTcpBusAddress (env = process.env) {
  const parts = env.NODE_RED_DBUS_ADDRESS ? env.NODE_RED_DBUS_ADDRESS.split(':') : null
  if (parts && parts.length === 2) return `tcp:host=${parts[0]},port=${parts[1]}`
  return null
}

/** Open a bus connection the same way node-red-contrib-victron does. */
function createBus (dbus, env = process.env) {
  const address = getTcpBusAddress(env)
  const cb = (err) => { if (err) debug('bus connect error', err) }
  if (address) {
    debug(`connecting to ${address}`)
    return dbus.createClient({ busAddress: address, authMethods: ['ANONYMOUS'] }, cb)
  }
  return env.DBUS_SESSION_BUS_ADDRESS ? dbus.sessionBus({}, cb) : dbus.systemBus({}, cb)
}

function isServiceUnavailable (error) {
  const msg = Array.isArray(error) ? error.join(', ') : (error?.message || String(error))
  return msg.includes('org.freedesktop.DBus.Error.ServiceUnknown') ||
    msg.includes('com.victronenergy.settings') ||
    msg.includes('No such service') ||
    msg.includes('was not provided by any .service files')
}

/** addSettings with exponential backoff while localsettings is not up yet (e.g. at GX boot). */
async function callAddSettingsWithRetry (addSettings, bus, settings, { maxRetries = 10, sleep } = {}) {
  sleep = sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await addSettings(bus, settings)
    } catch (error) {
      if (!isServiceUnavailable(error) || attempt === maxRetries - 1) throw error
      const delay = Math.min(1000 * Math.pow(2, attempt), 10000)
      debug(`settings service unavailable, retrying in ${delay}ms`)
      await sleep(delay)
    }
  }
}

/** Extract the numeric instance from an AddSettings result ('switch:101' → 101). */
function getDeviceInstance (result) {
  const candidates = [
    () => result?.[0]?.[2]?.[1]?.[1]?.[0],
    () => result?.[1]?.[0]
  ]
  for (const get of candidates) {
    try {
      const value = get()
      if (typeof value === 'string' && value.includes(':')) {
        const n = Number(value.split(':')[1])
        if (!isNaN(n)) return n
      }
    } catch (e) {}
  }
  return null
}

module.exports = { sanitizeIdForDbus, getTcpBusAddress, createBus, callAddSettingsWithRetry, getDeviceInstance }
