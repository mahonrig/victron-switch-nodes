/**
 * A fake Tuya Wi-Fi device speaking LAN protocol 3.5 (the galley light's version), written
 * from the device side so the real tuyapi client can be tested against it:
 *   - 0x6699 framing: prefix(4) unknown(2) seq(4) cmd(4) len(4) | iv(12) ciphertext tag(16) | 0x9966
 *   - AES-128-GCM with the 14 header bytes after the prefix as AAD
 *   - session key negotiation (cmd 3 → 4 → 5), then everything under the session key
 *   - DP_QUERY_NEW (16), CONTROL_NEW (13) + STATUS (8) push, HEART_BEAT (9)
 */
const net = require('net')
const crypto = require('crypto')

const CMD = { NEG_START: 3, NEG_RES: 4, NEG_FINISH: 5, STATUS: 8, HEART_BEAT: 9, CONTROL_NEW: 13, DP_QUERY_NEW: 16, DP_REFRESH: 18 }
const VERSION_HEADER = Buffer.concat([Buffer.from('3.5'), Buffer.alloc(12)])

function gcmEncrypt (key, iv, plain, aad) {
  const c = crypto.createCipheriv('aes-128-gcm', key, iv)
  if (aad) c.setAAD(aad)
  const ct = Buffer.concat([c.update(plain), c.final()])
  return { ct, tag: c.getAuthTag() }
}

function encodeFrame (key, seq, cmd, plain) {
  const header = Buffer.alloc(18)
  header.writeUInt32BE(0x00006699, 0)
  header.writeUInt16BE(0, 4)
  header.writeUInt32BE(seq, 6)
  header.writeUInt32BE(cmd, 10)
  header.writeUInt32BE(plain.length + 28, 14)
  const iv = crypto.randomBytes(12)
  const { ct, tag } = gcmEncrypt(key, iv, plain, header.subarray(4, 18))
  return Buffer.concat([header, iv, ct, tag, Buffer.from([0, 0, 0x99, 0x66])])
}

/** Split a TCP chunk into frames and decrypt each. */
function decodeFrames (buffer, key) {
  const frames = []
  let off = 0
  while (off + 22 <= buffer.length) {
    if (buffer.readUInt32BE(off) !== 0x00006699) throw new Error('bad prefix')
    const len = buffer.readUInt32BE(off + 14)
    const end = off + 18 + len + 4
    if (end > buffer.length) break
    const frame = buffer.subarray(off, end)
    const aad = frame.subarray(4, 18)
    const iv = frame.subarray(18, 30)
    const tag = frame.subarray(18 + len - 16, 18 + len)
    const ct = frame.subarray(30, 18 + len - 16)
    const d = crypto.createDecipheriv('aes-128-gcm', key, iv)
    d.setAAD(aad)
    d.setAuthTag(tag)
    const plain = Buffer.concat([d.update(ct), d.final()])
    frames.push({ seq: frame.readUInt32BE(6), cmd: frame.readUInt32BE(10), plain })
    off = end
  }
  return frames
}

/**
 * @param {object} opts
 * @param {string[]} [opts.queryOmits] DPs left out of DP_QUERY replies (the galley light omits '51')
 * @param {boolean} [opts.ignoreRefresh] don't answer DP_REFRESH with the requested DPs
 * @param {object} [opts.firstQueryPartial] answer the first DP_QUERY of each connection with only these DPs
 * @param {object} [opts.pushBeforeFirstReply] before the first DP_QUERY reply, push a STATUS with these DPs
 *   using the query's sequence number (tuyapi then takes the push as the query's answer)
 * @param {number} [opts.ignoreQueries] stay silent for the first n DP queries and refreshes (all connections),
 *   like a light that is slow after booting
 *
 * Set fake.down = true to drop every new connection straight away (an unreachable device).
 */
function createFakeTuyaDevice ({ id = 'eb0f1973b555fb4020tco2', localKey = '0123456789abcdef', dps = {}, queryOmits = [], ignoreRefresh = false, firstQueryPartial = null, pushBeforeFirstReply = null, ignoreQueries = 0 } = {}) {
  const fake = {
    id,
    dps: { ...dps },
    received: [], // CONTROL_NEW dps payloads
    refreshRequests: [], // DP_REFRESH dpId lists
    connections: 0,
    ignoreQueries,
    down: false,
    sockets: new Set(),
    maxClients: 1 // like many real devices
  }
  const key = Buffer.from(localKey)

  const server = net.createServer(socket => {
    if (fake.down || fake.sockets.size >= fake.maxClients) return socket.destroy()
    fake.sockets.add(socket)
    fake.connections++
    const conn = { sessionKey: null, clientRandom: null, deviceRandom: null, seq: 100, queries: 0 }
    socket.on('close', () => fake.sockets.delete(socket))
    socket.on('error', () => {})

    const send = (cmd, plain, seq = ++conn.seq) => {
      const withRet = Buffer.concat([Buffer.alloc(4), plain]) // 32-bit return code 0
      socket.write(encodeFrame(conn.sessionKey || key, seq, cmd, withRet))
    }
    const sendJson = (cmd, obj, seq, versionHeader = false) => {
      const json = Buffer.from(JSON.stringify(obj))
      send(cmd, versionHeader ? Buffer.concat([VERSION_HEADER, json]) : json, seq)
    }
    conn.pushStatus = (changed) => sendJson(CMD.STATUS, { protocol: 4, t: Math.floor(Date.now() / 1000), data: { dps: changed } }, undefined, true)
    socket.conn = conn

    socket.on('data', chunk => {
      let frames
      try {
        frames = decodeFrames(chunk, conn.sessionKey || key)
      } catch (e) {
        return socket.destroy() // wrong key / protocol: real devices just drop the connection
      }
      for (const f of frames) {
        if (f.cmd === CMD.NEG_START) {
          conn.clientRandom = f.plain.subarray(0, 16)
          conn.deviceRandom = crypto.randomBytes(16)
          const hmac = crypto.createHmac('sha256', key).update(conn.clientRandom).digest()
          send(CMD.NEG_RES, Buffer.concat([conn.deviceRandom, hmac]), f.seq)
        } else if (f.cmd === CMD.NEG_FINISH) {
          const expected = crypto.createHmac('sha256', key).update(conn.deviceRandom).digest()
          if (!expected.equals(f.plain.subarray(0, 32))) return socket.destroy()
          const xor = Buffer.from(conn.clientRandom.map((b, i) => b ^ conn.deviceRandom[i]))
          // session key = AES-GCM(localKey, iv = clientRandom[0:12]) of the xor, ciphertext only
          conn.sessionKey = gcmEncrypt(key, conn.clientRandom.subarray(0, 12), xor).ct
        } else if ((f.cmd === CMD.DP_QUERY_NEW || f.cmd === CMD.DP_REFRESH) && fake.ignoreQueries > 0) {
          fake.ignoreQueries--
        } else if (f.cmd === CMD.DP_QUERY_NEW) {
          const first = conn.queries++ === 0
          if (first && pushBeforeFirstReply) {
            sendJson(CMD.STATUS, { protocol: 4, t: Math.floor(Date.now() / 1000), data: { dps: pushBeforeFirstReply } }, f.seq, true)
          }
          const reply = first && firstQueryPartial
            ? firstQueryPartial
            : Object.fromEntries(Object.entries(fake.dps).filter(([k]) => !queryOmits.includes(k)))
          sendJson(CMD.DP_QUERY_NEW, { dps: reply }, f.seq)
        } else if (f.cmd === CMD.HEART_BEAT) {
          send(CMD.HEART_BEAT, Buffer.alloc(0), f.seq)
        } else if (f.cmd === CMD.CONTROL_NEW) {
          const body = JSON.parse(f.plain.subarray(15).toString()) // strip "3.5" + 12 bytes
          const set = body.data?.dps || {}
          fake.received.push(set)
          send(CMD.CONTROL_NEW, Buffer.alloc(0), f.seq) // ack
          Object.assign(fake.dps, set)
          if (fake.onControl) fake.onControl(set)
          conn.pushStatus(set)
        } else if (f.cmd === CMD.DP_REFRESH) {
          let ids = []
          try { ids = (JSON.parse(f.plain.toString()).dpId || []).map(String) } catch (e) {}
          fake.refreshRequests.push(ids)
          send(CMD.DP_REFRESH, Buffer.alloc(0), f.seq)
          const requested = Object.fromEntries(Object.entries(fake.dps).filter(([k]) => ids.includes(k)))
          if (!ignoreRefresh && Object.keys(requested).length) conn.pushStatus(requested)
        }
      }
    })
  })

  /** Simulate a change from the app / remote: update DPs and push STATUS to clients. */
  fake.externalChange = (changed) => {
    Object.assign(fake.dps, changed)
    for (const s of fake.sockets) if (s.conn.sessionKey) s.conn.pushStatus(changed)
  }
  fake.dropClients = () => { for (const s of fake.sockets) s.destroy() }
  fake.listen = (port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', () => {
    fake.port = server.address().port
    resolve(fake)
  }))
  fake.close = () => new Promise(resolve => {
    fake.dropClients()
    server.close(() => resolve())
  })
  return fake
}

module.exports = { createFakeTuyaDevice }
