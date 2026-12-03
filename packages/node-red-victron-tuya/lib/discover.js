/**
 * LAN discovery of Tuya Wi-Fi devices (id, IP, protocol version).
 *
 * - Devices up to 3.4 broadcast unprompted on UDP 6666 (3.1, plain) and 6667 (encrypted with a
 *   fixed, public UDP key).
 * - Protocol 3.5 devices stay quiet until an app asks: a REQ_DEVINFO (0x25) request
 *   {"from":"app","ip":<our ip>} is broadcast to UDP 7000, as tinytuya's scanner does, and
 *   they answer with 0x6699 (AES-GCM) frames.
 * tuyapi's parser handles the 0x55AA frames; the 0x6699 broadcast frames (no return code) are
 * handled here.
 */
const dgram = require('dgram')
const os = require('os')
const crypto = require('crypto')
const debug = require('debug')('victron-tuya:discover')
const { MessageParser } = require('tuyapi/lib/message-parser')

const UDP_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn', 'utf8').digest()
const LISTEN_PORTS = [6666, 6667, 7000]
const REQUEST_PORT = 7000
const REQ_DEVINFO = 0x25

/** 0x6699 frame: prefix, 2 bytes 0, seq, cmd, len | iv(12) ct tag(16) | suffix. AAD = 14 header bytes after the prefix. */
function encode6699 (obj, cmd = REQ_DEVINFO, key = UDP_KEY) {
  const plain = Buffer.from(JSON.stringify(obj))
  const header = Buffer.alloc(18)
  header.writeUInt32BE(0x00006699, 0)
  header.writeUInt16BE(0, 4)
  header.writeUInt32BE(0, 6)
  header.writeUInt32BE(cmd, 10)
  header.writeUInt32BE(plain.length + 28, 14)
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-128-gcm', key, iv)
  c.setAAD(header.subarray(4, 18))
  const ct = Buffer.concat([c.update(plain), c.final()])
  return Buffer.concat([header, iv, ct, c.getAuthTag(), Buffer.from([0, 0, 0x99, 0x66])])
}

function decode6699 (msg, key = UDP_KEY) {
  const len = msg.readUInt32BE(14)
  const aad = msg.subarray(4, 18)
  const iv = msg.subarray(18, 30)
  const tag = msg.subarray(18 + len - 16, 18 + len)
  const ct = msg.subarray(30, 18 + len - 16)
  const d = crypto.createDecipheriv('aes-128-gcm', key, iv)
  d.setAAD(aad)
  d.setAuthTag(tag)
  let plain = Buffer.concat([d.update(ct), d.final()])
  // tolerate an optional 4-byte return code before the JSON
  if (plain[0] !== 0x7b && plain[4] === 0x7b) plain = plain.subarray(4)
  return JSON.parse(plain.toString('utf8').replace(/\0+$/, ''))
}

/**
 * Decode one datagram → { id, ip, version, productKey } or null. App requests (ours or
 * another app's) are ignored.
 * @param {Buffer} msg
 * @param {object} [rinfo] dgram remote info; its address is used when the payload has no ip
 */
function parseBroadcast (msg, rinfo) {
  try {
    if (msg.length < 24) return null
    let payload
    if (msg.readUInt32BE(0) === 0x00006699) {
      payload = decode6699(msg)
    } else {
      for (const version of ['3.3', '3.1']) {
        try {
          const p = new MessageParser({ key: UDP_KEY, version }).parse(msg)[0]
          if (p && p.payload && typeof p.payload === 'object') { payload = p.payload; break }
        } catch (e) {}
      }
    }
    if (!payload || payload.from === 'app' || !payload.gwId) return null
    return {
      id: payload.gwId,
      ip: payload.ip || (rinfo && rinfo.address) || '',
      version: String(payload.version || ''),
      productKey: payload.productKey || ''
    }
  } catch (e) {
    debug(`undecodable datagram: ${e.message}`)
    return null
  }
}

/** Non-internal IPv4 interfaces with their broadcast address. */
function localInterfaces () {
  const out = []
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue
      if (a.internal) continue
      const ip = a.address.split('.').map(Number)
      const mask = (a.netmask || '255.255.255.0').split('.').map(Number)
      out.push({ address: a.address, broadcast: ip.map((b, i) => (b | (~mask[i] & 255))).join('.') })
    }
  }
  return out
}

/**
 * Listen for devices for `timeoutMs`, asking 3.5 devices to identify themselves every
 * `requestIntervalMs`.
 * @returns {Promise<{ devices: Array, errors: string[] }>} unique devices by id
 */
function discover ({
  timeoutMs = 6000,
  ports = LISTEN_PORTS,
  requestPort = REQUEST_PORT,
  requestIntervalMs = 2000,
  interfaces = localInterfaces()
} = {}) {
  return new Promise(resolve => {
    const found = new Map()
    const errors = []
    const sockets = []

    for (const port of ports) {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      s.on('message', (msg, rinfo) => {
        const dev = parseBroadcast(msg, rinfo)
        if (dev && !found.has(dev.id)) {
          debug(`found ${dev.id} at ${dev.ip} (v${dev.version}) on port ${port}`)
          found.set(dev.id, dev)
        }
      })
      s.on('error', (err) => {
        errors.push(`UDP ${port}: ${err.code || err.message}`)
        try { s.close() } catch (e) {}
      })
      s.bind(port)
      sockets.push(s)
    }

    // one sender per interface, so the request carries that interface's IP
    const senders = interfaces.map(iface => {
      const s = dgram.createSocket({ type: 'udp4' })
      s.on('error', (err) => {
        errors.push(`request via ${iface.address}: ${err.code || err.message}`)
        try { s.close() } catch (e) {}
      })
      s.bind(0, iface.address, () => {
        try { s.setBroadcast(true) } catch (e) {}
      })
      sockets.push(s)
      return { s, iface }
    })
    const sendRequests = () => {
      for (const { s, iface } of senders) {
        const msg = encode6699({ from: 'app', ip: iface.address })
        s.send(msg, requestPort, iface.broadcast, (err) => {
          if (err) debug(`request via ${iface.address} failed: ${err.message}`)
        })
      }
    }
    const first = setTimeout(sendRequests, 100) // after the listeners are bound
    const timer = setInterval(sendRequests, requestIntervalMs)

    setTimeout(() => {
      clearTimeout(first)
      clearInterval(timer)
      for (const s of sockets) { try { s.close() } catch (e) {} }
      resolve({ devices: [...found.values()], errors })
    }, timeoutMs)
  })
}

module.exports = { discover, parseBroadcast, encode6699, decode6699, localInterfaces, UDP_KEY }
