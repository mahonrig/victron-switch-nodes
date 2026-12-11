/**
 * TuyaClient reconnects after a GX reboot: a light that isn't reachable yet, or answers late,
 * must come back on the right protocol instead of flapping on a wrong one.
 */
const TuyAPI = require('tuyapi')
const { TuyaClient } = require('../lib/tuya-client')
const { createFakeTuyaDevice } = require('./fake-tuya-device')

const ID = 'devRECONNECTxxxxxxxxxx'
const KEY = 'aaaaaaaaaaaaaaaa'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

jest.setTimeout(30000)

let fake
let client
beforeEach(async () => {
  fake = await createFakeTuyaDevice({ id: ID, localKey: KEY, dps: { 20: true, 22: 500 } }).listen()
})
afterEach(async () => {
  if (client) client.stop()
  client = null
  await fake.close()
})

/** A client with short timings that records the protocol of every attempt and its events. */
function makeClient (opts = {}) {
  const versions = []
  class RecordingTuyAPI extends TuyAPI {
    constructor (o) {
      versions.push(o.version)
      super(o)
    }
  }
  client = new TuyaClient({
    id: ID,
    key: KEY,
    ip: '127.0.0.1',
    port: fake.port,
    TuyAPI: RecordingTuyAPI,
    minBackoffMs: 100,
    maxBackoffMs: 400,
    connectTimeoutMs: 600,
    stateTimeoutMs: 400,
    ...opts
  })
  const events = { connected: [], disconnected: 0, retrying: 0, dps: 0 }
  client.on('connected', v => events.connected.push(v))
  client.on('disconnected', () => events.disconnected++)
  client.on('retrying', () => events.retrying++)
  client.on('dps', () => events.dps++)
  client.on('error', () => {})
  return { versions, events }
}

async function until (fn, ms = 10000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(25)
  }
  return false
}

test('a wrong protocol (3.3 against a 3.5 light) backs off instead of reconnecting every second', async () => {
  const { events } = makeClient({ version: '3.3', minBackoffMs: 100, maxBackoffMs: 2000 })
  client.start()
  await sleep(3000)
  // backoff 100, 200, 400, 800, 1600 ms: at most ~6 attempts in 3 s (the old code: one every 100 ms)
  expect(fake.connections).toBeLessThanOrEqual(7)
  expect(events.connected).toEqual([]) // never counted as connected: the light never sent data
  expect(events.disconnected).toBe(0)
  expect(events.retrying).toBeGreaterThan(0)
})

test('Detect: a light unreachable at boot ends up on 3.5, not stuck on 3.3', async () => {
  fake.down = true
  const { versions, events } = makeClient()
  client.start()
  // long enough for the attempts to rotate through 3.5, 3.4 and 3.3
  await until(() => versions.includes('3.3'))
  fake.down = false
  expect(await until(() => events.connected.length > 0)).toBe(true)
  expect(events.connected).toEqual(['3.5'])
  expect(client.dps['20']).toBe(true)
  const connections = fake.connections
  await sleep(1500)
  expect(fake.connections).toBe(connections) // stays connected: no flapping
  expect(events.disconnected).toBe(0)
})

test('Detect: once 3.5 has worked, a light that drops off is retried on 3.5', async () => {
  const { versions, events } = makeClient()
  client.start()
  expect(await until(() => events.connected.length === 1)).toBe(true)
  fake.down = true
  fake.dropClients()
  await until(() => versions.length >= 4) // the first attempt plus 3 retries
  expect(versions.slice(0, 4)).toEqual(['3.5', '3.5', '3.5', '3.5'])
  fake.down = false
  expect(await until(() => events.connected.length === 2)).toBe(true)
  expect(events.connected).toEqual(['3.5', '3.5'])
})

test('a light that ignores the first state request is asked again', async () => {
  fake.ignoreQueries = 1
  const { events } = makeClient({ version: '3.5', ensureDps: [] })
  client.start()
  expect(await until(() => events.connected.length === 1, 5000)).toBe(true)
  expect(client.dps['22']).toBe(500)
  expect(fake.connections).toBe(1)
})

test('a light that never sends its state is reconnected until it does', async () => {
  fake.ignoreQueries = 6 // query + refresh per round
  const { events } = makeClient({ version: '3.5', ensureDps: ['20'] })
  client.start()
  expect(await until(() => events.connected.length === 1, 15000)).toBe(true)
  expect(fake.connections).toBeGreaterThan(1)
  expect(client.dps['20']).toBe(true)
})

test('commands sent before the light answers wait for it', async () => {
  fake.ignoreQueries = 1
  const { events } = makeClient({ version: '3.5', ensureDps: [] })
  client.start()
  client.set({ 20: false })
  expect(await until(() => fake.received.length === 1, 5000)).toBe(true)
  expect(events.connected.length).toBe(1)
  expect(fake.dps['20']).toBe(false)
})
