/**
 * Fake Tuya "device sharing" cloud, implementing the server side of the protocol
 * independently from lib/cloud-login.js: it re-derives keys, verifies X-sign, decrypts
 * encdata and answers with encrypted results.
 */
const http = require('http')
const crypto = require('crypto')

function md5Hex (s) { return crypto.createHash('md5').update(s).digest('hex') }
function hmacHex (k, m) { return crypto.createHmac('sha256', k).update(m).digest('hex') }

function createFakeCloud ({ clientId = 'HA_3y9q4ak7g4ephrvke', userCode = 'abc123', devicesByHome }) {
  const fake = { scanned: false, loggedOut: false, requests: [], badSigns: 0 }
  const tokens = { access: 'acc-' + crypto.randomUUID(), refresh: 'ref-' + crypto.randomUUID() }
  const qrToken = 'qr-' + crypto.randomBytes(4).toString('hex')

  function keysFor (rid) {
    const signingKey = md5Hex(rid + tokens.refresh)
    return { signingKey, key: Buffer.from(hmacHex(rid, signingKey).slice(0, 16)) }
  }
  function decrypt (str, key) {
    const b = Buffer.from(str, 'base64')
    const d = crypto.createDecipheriv('aes-128-gcm', key, b.subarray(0, 12))
    d.setAuthTag(b.subarray(b.length - 16))
    return JSON.parse(Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString())
  }
  function encrypt (obj, key) {
    const nonce = crypto.randomBytes(12)
    const c = crypto.createCipheriv('aes-128-gcm', key, nonce)
    return Buffer.concat([nonce, c.update(JSON.stringify(obj)), c.final(), c.getAuthTag()]).toString('base64')
  }

  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', d => { raw += d })
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      const send = (obj) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)) }
      fake.requests.push({ method: req.method, path: url.pathname })

      // unsigned login endpoints
      if (url.pathname === '/v1.0/m/life/home-assistant/qrcode/tokens' && req.method === 'POST') {
        if (url.searchParams.get('usercode') !== userCode) return send({ success: false, code: 1106, msg: 'permission deny' })
        if (url.searchParams.get('clientid') !== clientId || url.searchParams.get('schema') !== 'haauthorize') return send({ success: false, code: 1004, msg: 'sign invalid' })
        return send({ success: true, result: { qrcode: qrToken }, t: Date.now() })
      }
      if (url.pathname === `/v1.0/m/life/home-assistant/qrcode/tokens/${qrToken}` && req.method === 'GET') {
        if (!fake.scanned) return send({ success: false, code: 'E0020001', msg: 'not scanned' })
        return send({
          success: true,
          t: Date.now(),
          result: {
            access_token: tokens.access,
            refresh_token: tokens.refresh,
            expire_time: 7200,
            uid: 'uid1',
            terminal_id: 'term1',
            username: 'me',
            endpoint: `http://127.0.0.1:${server.address().port}`
          }
        })
      }

      // signed endpoints
      const h = req.headers
      const rid = h['x-requestid']
      const { signingKey, key } = keysFor(rid || '')
      const query = url.searchParams.get('encdata') || ''
      const body = raw ? JSON.parse(raw).encdata || '' : ''
      const signStr = [['X-appKey', h['x-appkey']], ['X-requestId', rid], ['X-sid', h['x-sid']], ['X-time', h['x-time']], ['X-token', h['x-token']]]
        .filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('||') + query + body
      if (h['x-sign'] !== hmacHex(signingKey, signStr) || h['x-token'] !== tokens.access || h['x-appkey'] !== clientId) {
        fake.badSigns++
        return send({ success: false, code: '-9999999', msg: 'sign invalid' })
      }
      const params = query ? decrypt(query, key) : {}
      const bodyObj = body ? decrypt(body, key) : {}
      const reply = (result) => send({ success: true, t: Date.now(), result: encrypt(result, key) })

      if (url.pathname === '/v1.0/m/life/users/homes') {
        return reply(Object.keys(devicesByHome).map((id, i) => ({ ownerId: Number(id), name: `Home ${i + 1}` })))
      }
      if (url.pathname === '/v1.0/m/life/ha/home/devices') {
        return reply(devicesByHome[params.homeId] || [])
      }
      const statusMatch = /^\/v1\.0\/m\/life\/devices\/([^/]+)\/status$/.exec(url.pathname)
      if (statusMatch) {
        const spec = (fake.specs || {})[decodeURIComponent(statusMatch[1])]
        if (!spec) return send({ success: false, code: 1106, msg: 'permission deny' })
        return reply({ productKey: 'pk', dpStatusRelationDTOS: spec.map(dpId => ({ dpId, statusCode: `dp_${dpId}`, supportLocal: true })) })
      }
      if (url.pathname === '/v1.0/m/token/terminal/expire' && req.method === 'POST') {
        fake.loggedOut = bodyObj.accessToken === tokens.access && bodyObj.terminalId === 'term1'
        return reply(true)
      }
      res.statusCode = 404
      res.end()
    })
  })

  fake.qrToken = qrToken
  fake.listen = () => new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    fake.origin = `http://127.0.0.1:${server.address().port}`
    resolve(fake)
  }))
  fake.close = () => new Promise(resolve => server.close(() => resolve()))
  return fake
}

module.exports = { createFakeCloud }
