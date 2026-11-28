/**
 * One-time Smart Life / Tuya Smart QR login, used only to read device ids and local keys.
 * After the device list is fetched the session is logged out; nothing is stored.
 *
 * This is the "device sharing" flow of Tuya's MIT-licensed tuya-device-sharing-sdk
 * (https://github.com/tuya/tuya-device-sharing-sdk), as used by Home Assistant's Tuya
 * integration. Cross-checked against @open-tuya/cloud-app (MIT).
 *
 * The client id/schema default to the ones Home Assistant registered with Tuya, the only
 * pair known to work; both can be overridden.
 */
const crypto = require('crypto')

const LOGIN_ORIGIN = 'https://apigw.iotbing.com'
const QR_PREFIX = 'tuyaSmart--qrLogin?token='
const DEFAULT_CLIENT_ID = 'HA_3y9q4ak7g4ephrvke'
const DEFAULT_SCHEMA = 'haauthorize'
const QR_EXPIRED = 'E0020002'
const NONCE_CHARS = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678'

class TuyaCloudError extends Error {
  constructor (code, msg) {
    super(friendlyMessage(code, msg))
    this.code = String(code ?? '')
    this.tuyaMessage = msg
  }
}

function friendlyMessage (code, msg) {
  const c = String(code ?? '')
  if (c === QR_EXPIRED) return 'The QR code expired. Request a new one.'
  if (/QPS_LIMIT|DEGRADE/i.test(msg || '')) return 'Tuya is rate limiting requests. Wait a minute and try again.'
  return `Tuya cloud error ${c}${msg ? ': ' + msg : ''}`
}

// ---- crypto (pure, exported for tests) ---------------------------------------

function md5Hex (s) {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex')
}

function hmacHex (key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex')
}

/** Per-request keys: signing key = md5(rid + refreshToken), AES key = first 16 hex chars of HMAC(rid, signingKey). */
function deriveKeys (rid, refreshToken) {
  const signingKey = md5Hex(rid + refreshToken)
  const encryptionKey = Buffer.from(hmacHex(rid, signingKey).slice(0, 16), 'utf8')
  return { signingKey, encryptionKey }
}

function randomNonce () {
  const bytes = crypto.randomBytes(12)
  return Buffer.from(Array.from(bytes, b => NONCE_CHARS.charCodeAt(b % NONCE_CHARS.length)))
}

/** base64(nonce) + base64(ciphertext ‖ tag), as the SDK sends it. */
function encryptPayload (obj, key, nonce = randomNonce()) {
  const cipher = crypto.createCipheriv('aes-128-gcm', key, nonce)
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final(), cipher.getAuthTag()])
  return nonce.toString('base64') + ct.toString('base64')
}

/**
 * Reads responses, base64(nonce ‖ ciphertext ‖ tag). Also reads encryptPayload's output:
 * 12 bytes of nonce encode to 16 base64 chars with no padding, so the two joined base64
 * strings are the base64 of the joined bytes.
 */
function decryptPayload (str, key) {
  const bytes = Buffer.from(str, 'base64')
  if (bytes.length < 28) throw new Error('Encrypted payload too short')
  const decipher = crypto.createDecipheriv('aes-128-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(bytes.length - 16))
  const plain = Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString('utf8')
  try { return JSON.parse(plain) } catch (e) { return plain }
}

const SIGNED_HEADERS = ['X-appKey', 'X-requestId', 'X-sid', 'X-time', 'X-token']

/** Build headers, encrypted query/body and X-sign for one request. */
function signRequest ({ clientId, accessToken, refreshToken, rid = crypto.randomUUID(), time = Date.now(), params, body }) {
  const { signingKey, encryptionKey } = deriveKeys(rid, refreshToken)
  const query = params && Object.keys(params).length ? encryptPayload(params, encryptionKey) : ''
  const bodyEnc = body && Object.keys(body).length ? encryptPayload(body, encryptionKey) : ''
  const headers = {
    'X-appKey': clientId,
    'X-requestId': rid,
    'X-sid': '',
    'X-time': String(time)
  }
  if (accessToken) headers['X-token'] = accessToken
  const signStr = SIGNED_HEADERS.filter(h => headers[h]).map(h => `${h}=${headers[h]}`).join('||') + query + bodyEnc
  headers['X-sign'] = hmacHex(signingKey, signStr)
  return { headers, query, body: bodyEnc ? JSON.stringify({ encdata: bodyEnc }) : undefined, encryptionKey }
}

// ---- HTTP ------------------------------------------------------------------------

async function fetchJson (fetchImpl, url, init = {}) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(20000) })
  if (!res.ok) throw new TuyaCloudError(`HTTP ${res.status}`, res.statusText)
  return res.json()
}

function loginUrl (suffix, { clientId, userCode, schema }) {
  const url = new URL(`${LOGIN_ORIGIN}/v1.0/m/life/home-assistant/qrcode/tokens${suffix}`)
  url.searchParams.set('clientid', clientId)
  url.searchParams.set('usercode', userCode)
  if (schema) url.searchParams.set('schema', schema)
  return url.href
}

/**
 * Step 1: get a QR code for the user to scan with the Smart Life / Tuya Smart app.
 * @returns {Promise<{ token, qrContent }>}
 */
async function startQrLogin ({ userCode, clientId = DEFAULT_CLIENT_ID, schema = DEFAULT_SCHEMA, fetch = globalThis.fetch }) {
  if (!userCode || typeof userCode !== 'string') throw new Error('Enter the user code from the app (Me → Settings → Account and Security → User Code)')
  const json = await fetchJson(fetch, loginUrl('', { clientId, userCode: userCode.trim(), schema }), { method: 'POST' })
  if (!json.success || !json.result?.qrcode) throw new TuyaCloudError(json.code, json.msg)
  return { token: json.result.qrcode, qrContent: QR_PREFIX + json.result.qrcode }
}

/**
 * Step 2: check whether the QR code was scanned and confirmed.
 * @returns {Promise<{ done: false } | { done: true, session }>}
 */
async function pollQrLogin ({ token, userCode, clientId = DEFAULT_CLIENT_ID, fetch = globalThis.fetch }) {
  const json = await fetchJson(fetch, loginUrl(`/${encodeURIComponent(token)}`, { clientId, userCode: userCode.trim() }), { method: 'GET' })
  if (json.success && json.result?.access_token) {
    const r = json.result
    let endpoint = String(r.endpoint || '')
    if (!/^https?:\/\//.test(endpoint)) endpoint = 'https://' + endpoint
    return {
      done: true,
      session: {
        clientId,
        endpoint: endpoint.replace(/\/+$/, ''),
        accessToken: r.access_token,
        refreshToken: r.refresh_token,
        terminalId: r.terminal_id,
        uid: r.uid,
        username: r.username
      }
    }
  }
  if (String(json.code) === QR_EXPIRED) throw new TuyaCloudError(json.code, json.msg)
  return { done: false } // not scanned/confirmed yet
}

/** Signed, encrypted request against the session's endpoint. */
async function request (session, method, path, { params, body, fetch = globalThis.fetch } = {}) {
  const signed = signRequest({ clientId: session.clientId, accessToken: session.accessToken, refreshToken: session.refreshToken, params, body })
  const url = new URL(path, session.endpoint)
  if (signed.query) url.searchParams.set('encdata', signed.query)
  const headers = { ...signed.headers }
  if (signed.body) headers['Content-Type'] = 'application/json'
  const json = await fetchJson(fetch, url.href, { method, headers, body: signed.body })
  if (!json.success) throw new TuyaCloudError(json.code, json.msg)
  if (typeof json.result === 'string' && json.result) return decryptPayload(json.result, signed.encryptionKey)
  return json.result
}

/**
 * Step 3: list every device in every home, then log the session out.
 * @returns {Promise<Array<{ id, name, localKey, category, productId, productName, online, homeName }>>}
 */
async function listDevices (session, { fetch = globalThis.fetch, keepSession = false } = {}) {
  try {
    const homes = await request(session, 'GET', '/v1.0/m/life/users/homes', { fetch })
    const devices = []
    for (const home of Array.isArray(homes) ? homes : []) {
      const homeId = String(home.ownerId)
      const list = await request(session, 'GET', '/v1.0/m/life/ha/home/devices', { params: { homeId }, fetch })
      for (const d of Array.isArray(list) ? list : []) {
        devices.push({
          id: d.id,
          name: d.name,
          localKey: d.local_key || '',
          category: d.category,
          productId: d.product_id,
          productName: d.product_name,
          online: d.online,
          sub: !!d.sub,
          homeName: home.name,
          dpIds: []
        })
      }
    }
    // The product's full DP list: some lights leave DPs (e.g. 51) out of their local status
    // reply, so this is the reliable input for picking a profile. Best effort per device.
    for (const dev of devices) {
      if (!dev.localKey) continue
      try {
        const status = await request(session, 'GET', `/v1.0/m/life/devices/${encodeURIComponent(dev.id)}/status`, { fetch })
        const rel = Array.isArray(status?.dpStatusRelationDTOS) ? status.dpStatusRelationDTOS : []
        dev.dpIds = [...new Set(rel.map(r => String(r.dpId)).filter(id => /^\d+$/.test(id)))].sort((a, b) => a - b)
      } catch (e) {
        // leave dpIds empty; the editor's Test still reads them from the light
      }
    }
    return devices
  } finally {
    if (!keepSession) await logout(session, { fetch }).catch(() => {})
  }
}

async function logout (session, { fetch = globalThis.fetch } = {}) {
  await request(session, 'POST', '/v1.0/m/token/terminal/expire', {
    body: { accessToken: session.accessToken, terminalId: session.terminalId },
    fetch
  })
}

module.exports = {
  DEFAULT_CLIENT_ID,
  DEFAULT_SCHEMA,
  LOGIN_ORIGIN,
  TuyaCloudError,
  startQrLogin,
  pollQrLogin,
  listDevices,
  logout,
  request,
  // for tests
  deriveKeys,
  encryptPayload,
  decryptPayload,
  signRequest
}
