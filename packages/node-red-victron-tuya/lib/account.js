/**
 * Smart Life account snapshot: the device list and local keys from the last QR login.
 * No cloud tokens are kept; refreshing the list needs a new scan.
 *
 * Stored in a Node-RED config node: `devices` (JSON, in the flow, not secret) and
 * `keys` (JSON { deviceId: localKey }, a password credential).
 */

const DEVICE_FIELDS = ['id', 'name', 'category', 'productId', 'productName', 'homeName']

function parseJson (text, what, fallback) {
  if (text === undefined || text === null || text === '') return fallback
  if (typeof text !== 'string') return text
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new Error(`The account's ${what} are not valid JSON; refresh the account from Smart Life`)
  }
}

/** Cloud device list (cloud-login.listDevices) → { devices, keys }, keeping only devices with a key. */
function fromCloudDevices (list) {
  const devices = []
  const keys = {}
  for (const d of Array.isArray(list) ? list : []) {
    if (!d || !d.id || typeof d.localKey !== 'string' || d.localKey.length !== 16) continue
    const dev = {}
    for (const f of DEVICE_FIELDS) if (d[f] !== undefined && d[f] !== null) dev[f] = String(d[f])
    dev.dpIds = Array.isArray(d.dpIds) ? d.dpIds.map(String) : []
    devices.push(dev)
    keys[d.id] = d.localKey
  }
  devices.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id))
  return { devices, keys }
}

class Account {
  /**
   * @param {string|Array} devices JSON or array of devices
   * @param {string|object} keys JSON or object { deviceId: localKey }
   */
  constructor (devices, keys) {
    const list = parseJson(devices, 'devices', [])
    const map = parseJson(keys, 'keys', {})
    if (!Array.isArray(list)) throw new Error("The account's device list is malformed; refresh the account from Smart Life")
    if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error("The account's keys are malformed; refresh the account from Smart Life")
    this.devices = list.filter(d => d && typeof d.id === 'string')
    this._keys = map
  }

  getDevice (id) {
    return this.devices.find(d => d.id === id) || null
  }

  /** The local key for a device id, or null. */
  getKey (id) {
    const k = this._keys[id]
    return typeof k === 'string' && k.length === 16 ? k : null
  }
}

module.exports = { Account, fromCloudDevices }
