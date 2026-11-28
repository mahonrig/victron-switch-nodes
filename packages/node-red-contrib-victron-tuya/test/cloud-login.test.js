const crypto = require('crypto')
const cloud = require('../lib/cloud-login')
const { createFakeCloud } = require('./fake-cloud')

test('key derivation matches the SDK definition', () => {
  const rid = '9f1c2b7e-0000-4000-8000-000000000001'
  const refresh = 'refresh-token'
  const { signingKey, encryptionKey } = cloud.deriveKeys(rid, refresh)
  expect(signingKey).toBe(crypto.createHash('md5').update(rid + refresh).digest('hex'))
  const hmac = crypto.createHmac('sha256', rid).update(signingKey).digest('hex')
  expect(encryptionKey.toString()).toBe(hmac.slice(0, 16))
  expect(encryptionKey.length).toBe(16)
})

test('request encryption: base64(nonce) + base64(ct+tag) and round trip', () => {
  const key = Buffer.from('0123456789abcdef')
  const nonce = Buffer.from('ABCDEFGHJKMN')
  const enc = cloud.encryptPayload({ homeId: '42' }, key, nonce)
  expect(enc.startsWith(nonce.toString('base64'))).toBe(true)
  expect(nonce.toString('base64')).toHaveLength(16)
  expect(cloud.decryptPayload(enc, key)).toEqual({ homeId: '42' })
  expect(() => cloud.decryptPayload(enc, Buffer.from('fedcba9876543210'))).toThrow()
})

test('signature covers headers in order, skipping empty ones, then query and body', () => {
  const s = cloud.signRequest({ clientId: 'cid', accessToken: 'acc', refreshToken: 'ref', rid: 'rid1', time: 1000, params: { a: 1 } })
  const { signingKey } = cloud.deriveKeys('rid1', 'ref')
  const expected = crypto.createHmac('sha256', signingKey)
    .update('X-appKey=cid||X-requestId=rid1||X-time=1000||X-token=acc' + s.query).digest('hex')
  expect(s.headers['X-sign']).toBe(expected)
  expect(s.headers['X-sid']).toBe('')
  expect(s.body).toBeUndefined()
})

describe('QR login against a fake cloud', () => {
  let fake
  const realFetch = globalThis.fetch
  // point the fixed login host at the fake server
  const fetch = (url, init) => realFetch(String(url).replace(cloud.LOGIN_ORIGIN, fake.origin), init)

  beforeEach(async () => {
    fake = await createFakeCloud({
      devicesByHome: {
        111: [{ id: 'eb0f1973b555fb4020tco2', name: 'Galley table', local_key: 'k'.repeat(16), category: 'xdd', product_id: 'p1', online: true }],
        222: [{ id: 'bf00hub', name: 'Hub', category: 'wg2', product_id: 'p2', sub: false }]
      }
    }).listen()
  })
  afterEach(() => fake.close())

  test('full flow: QR, poll until scanned, list devices, logout', async () => {
    fake.specs = { eb0f1973b555fb4020tco2: [51, 20, 21, 22, 23, 24, 25, 26, 34] } // the hub has no spec: error is ignored
    const start = await cloud.startQrLogin({ userCode: 'abc123', fetch })
    expect(start.qrContent).toBe(`tuyaSmart--qrLogin?token=${fake.qrToken}`)

    expect(await cloud.pollQrLogin({ token: start.token, userCode: 'abc123', fetch })).toEqual({ done: false })
    fake.scanned = true
    const { done, session } = await cloud.pollQrLogin({ token: start.token, userCode: 'abc123', fetch })
    expect(done).toBe(true)
    expect(session.endpoint).toBe(fake.origin)

    const devices = await cloud.listDevices(session, { fetch })
    expect(devices).toEqual([
      expect.objectContaining({ id: 'eb0f1973b555fb4020tco2', name: 'Galley table', localKey: 'k'.repeat(16), category: 'xdd', homeName: 'Home 1', dpIds: ['20', '21', '22', '23', '24', '25', '26', '34', '51'] }),
      expect.objectContaining({ id: 'bf00hub', localKey: '', homeName: 'Home 2', dpIds: [] })
    ])
    expect(fake.badSigns).toBe(0)
    expect(fake.loggedOut).toBe(true)
  })

  test('wrong user code and expired QR give readable errors', async () => {
    await expect(cloud.startQrLogin({ userCode: 'wrong', fetch })).rejects.toThrow(/1106/)
    await expect(cloud.startQrLogin({ userCode: '', fetch })).rejects.toThrow(/user code/)
    const expiredFetch = async () => ({ ok: true, json: async () => ({ success: false, code: 'E0020002', msg: 'expired' }) })
    await expect(cloud.pollQrLogin({ token: 't', userCode: 'u', fetch: expiredFetch })).rejects.toThrow(/expired/)
  })

  test('custom client id is used', async () => {
    await expect(cloud.startQrLogin({ userCode: 'abc123', clientId: 'other', fetch })).rejects.toThrow(/sign invalid/)
  })
})

describe('network problems', () => {
  let fake
  const realFetch = globalThis.fetch
  // like Node's fetch: TypeError('fetch failed') with the real reason in .cause
  const fetchFailed = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) })
  let failures // path substring → remaining failures
  const flaky = async (url, init) => {
    const u = String(url).replace(cloud.LOGIN_ORIGIN, fake.origin)
    for (const [part, left] of Object.entries(failures)) {
      if (u.includes(part) && left > 0) {
        failures[part]--
        throw fetchFailed()
      }
    }
    return realFetch(u, init)
  }

  beforeEach(async () => {
    failures = {}
    fake = await createFakeCloud({
      devicesByHome: { 111: [{ id: 'dev1', name: 'Galley table', local_key: 'k'.repeat(16), category: 'xdd' }] }
    }).listen()
    fake.specs = { dev1: [20, 51] }
  })
  afterEach(() => fake.close())

  async function login () {
    const start = await cloud.startQrLogin({ userCode: 'abc123', fetch: flaky })
    fake.scanned = true
    return start
  }

  test('errors name the step and the real cause', async () => {
    expect(cloud.describeNetworkError(fetchFailed())).toBe('ECONNRESET socket hang up')
    expect(cloud.describeNetworkError(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe('timed out')
    failures = { '/qrcode/tokens': 5 }
    await expect(cloud.startQrLogin({ userCode: 'abc123', fetch: flaky })).rejects.toThrow(/^requesting the QR code \(apigw\.iotbing\.com\): ECONNRESET socket hang up$/)
  })

  test('a network error while waiting for the scan is not fatal', async () => {
    const start = await login()
    failures = { [`/qrcode/tokens/${start.token}`]: 1 }
    const r = await cloud.pollQrLogin({ token: start.token, userCode: 'abc123', fetch: flaky })
    expect(r).toEqual({ done: false, warning: expect.stringMatching(/checking the login.*ECONNRESET/) })
    expect((await cloud.pollQrLogin({ token: start.token, userCode: 'abc123', fetch: flaky })).done).toBe(true)
  })

  test('signed requests are retried', async () => {
    const start = await login()
    const { session } = await cloud.pollQrLogin({ token: start.token, userCode: 'abc123', fetch: flaky })
    failures = { '/users/homes': 1, '/home/devices': 2 }
    const devices = await cloud.listDevices(session, { fetch: flaky })
    expect(devices.map(d => d.id)).toEqual(['dev1'])
    expect(fake.badSigns).toBe(0)
  }, 15000)

  test('LoginFlow keeps the session when listing fails, and a retry needs no new scan', async () => {
    const { LoginFlow } = require('../lib/login-flow')
    const flow = new LoginFlow({ fetch: flaky })
    const start = await login()
    failures = { '/users/homes': 3 } // all attempts of the first listing fail
    const err = await flow.poll({ token: start.token, userCode: 'abc123' }).catch(e => e)
    expect(err.retryable).toBe(true)
    expect(err.message).toMatch(/Logged in, but listing homes.*ECONNRESET.*Retry/)
    const exchanges = fake.requests.filter(r => r.path.startsWith('/v1.0/m/life/home-assistant/qrcode/tokens/')).length

    const r = await flow.poll({ token: start.token, userCode: 'abc123' })
    expect(r).toEqual({ done: true, devices: [expect.objectContaining({ id: 'dev1', dpIds: ['20', '51'] })] })
    // the token was not exchanged again
    expect(fake.requests.filter(r => r.path.startsWith('/v1.0/m/life/home-assistant/qrcode/tokens/')).length).toBe(exchanges)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(fake.loggedOut).toBe(true)
    expect(flow.sessions.size).toBe(0)
  }, 15000)
})
