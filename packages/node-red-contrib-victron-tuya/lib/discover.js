/**
 * LAN discovery: Tuya Wi-Fi devices broadcast their id, IP and protocol version every few
 * seconds on UDP 6666 (3.1, plain) and 6667 (3.3+, encrypted with a fixed, public UDP key).
 * Protocol 3.5 devices use the 0x6699 AES-GCM framing without a return code, which tuyapi's
 * parser doesn't handle for broadcasts, so those are decoded here.
 */
const dgram = require('dgram')
const crypto = require('crypto')
const debug = require('debug')('victron-tuya:discover')
const { MessageParser } = require('tuyapi/lib/message-parser')

const UDP_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn', 'utf8').digest()
const PORTS = [6666, 6667]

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
  return JSON.parse(plain.toString('utf8'))
}

/** Decode one broadcast datagram → { id, ip, version, productKey } or null. */
function parseBroadcast (msg) {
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
    if (!payload || !payload.gwId) return null
    return { id: payload.gwId, ip: payload.ip, version: String(payload.version || ''), productKey: payload.productKey || '' }
  } catch (e) {
    debug(`undecodable broadcast: ${e.message}`)
    return null
  }
}

/**
 * Listen for broadcasts for `timeoutMs`.
 * @returns {Promise<{ devices: Array, errors: string[] }>} unique devices by id
 */
function discover ({ timeoutMs = 6000, ports = PORTS } = {}) {
  return new Promise(resolve => {
    const found = new Map()
    const errors = []
    const sockets = ports.map(port => {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      s.on('message', (msg) => {
        const dev = parseBroadcast(msg)
        if (dev && !found.has(dev.id)) found.set(dev.id, dev)
      })
      s.on('error', (err) => {
        errors.push(`UDP ${port}: ${err.code || err.message}`)
        try { s.close() } catch (e) {}
      })
      s.bind(port)
      return s
    })
    setTimeout(() => {
      for (const s of sockets) { try { s.close() } catch (e) {} }
      resolve({ devices: [...found.values()], errors })
    }, timeoutMs)
  })
}

module.exports = { discover, parseBroadcast, UDP_KEY }
