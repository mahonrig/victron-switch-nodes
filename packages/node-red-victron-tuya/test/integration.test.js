/**
 * Fake 3.5 Tuya device ↔ real tuyapi (TuyaClient) ↔ bridge ↔ SwitchDevice ↔ real
 * dbus-victron-virtual ↔ fake D-Bus (where the test plays the GX GUI).
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { SwitchDevice } = require('@offgridgalaxy/victron-virtual-switch-core')
const { TuyaClient } = require('../lib/tuya-client')
const { TuyaVenusBridge } = require('../lib/bridge')
const { getProfile } = require('../lib/profiles')
const dual = require('../lib/profiles/dual-rgb-white-51')
const { createFakeTuyaDevice } = require('./fake-tuya-device')
const { FakeBus, fakeDbus } = require('../../victron-virtual-switch-core/test/fake-bus')

const RED = { settings: {}, nodes: { eachNode: () => {} } }
const KEY = '0123456789abcdef'

function waitFor (fn, { timeout = 4000, interval = 10 } = {}) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      let ok = false
      try { ok = fn() } catch (e) {}
      if (ok) return resolve()
      if (Date.now() - start > timeout) return reject(new Error('waitFor timed out: ' + fn.toString()))
      setTimeout(tick, interval)
    }
    tick()
  })
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let fake, dir, dbus, device, client, bridge, outputs

async function setup ({ profileId = 'dual-rgb-white-51', dps, config = {}, version = '3.5', queryOmits, ignoreRefresh, venusBefore, waitForState = true } = {}) {
  fake = await createFakeTuyaDevice({ localKey: KEY, dps, queryOmits, ignoreRefresh }).listen()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuya-'))
  dbus = fakeDbus(() => new FakeBus())
  const profile = getProfile(profileId)
  const cfg = { name: 'Galley table', group: 'Lighting', ...config }
  device = new SwitchDevice(RED, { id: 'tuya.1', customName: cfg.name, outputs: profile.outputs(cfg) },
    { dbus, env: {}, persistDir: dir, cleanupDelayMs: -1, persistDelayMs: 5 })
  await device.ready
  // e.g. values restored from the persisted state of a previous run
  for (const [key, values] of Object.entries(venusBefore || {})) device.set(key, values)
  client = new TuyaClient({ id: fake.id, key: KEY, ip: '127.0.0.1', port: fake.port, version, throttleMs: 20, minBackoffMs: 50, connectTimeoutMs: 1500, ensureDps: profile.signatureDps })
  bridge = new TuyaVenusBridge({ device, client, profile, config: cfg, settleMs: 100, commandWaitMs: 300 })
  outputs = []
  bridge.on('state', (payload, raw, source) => outputs.push({ payload, raw, source }))
  bridge.start()
  if (waitForState) await waitFor(() => bridge.online && bridge.haveState)
  else await waitFor(() => bridge.online)
}

afterEach(async () => {
  bridge && bridge.stop()
  client && client.stop()
  device && await device.close(true)
  fake && await fake.close()
  dir && fs.rmSync(dir, { recursive: true, force: true })
  bridge = client = device = fake = dir = null
})

const gx = () => dbus.buses[0]
const mixOf = () => dual.decode51(fake.dps['51'])

describe('dual RGB + white light (protocol 3.5)', () => {
  const initial = { 20: true, 51: 'AAUAAAPoA+gAMgAA' } // white on at 5%

  test('initial state reaches Venus', async () => {
    await setup({ dps: initial })
    expect(device.get('output_1', 'State')).toBe(0)
    expect(device.get('output_2', 'State')).toBe(1)
    expect(device.get('output_2', 'LightControls')).toEqual([0, 0, 5, 0, 2200])
    expect(device.get('output_2', 'Status')).toBe(0x09)
    expect(device.get('output_1', 'Settings/Type')).toBe(11)
    expect(device.get('output_2', 'Settings/Type')).toBe(12)
    expect(client.activeVersion).toBe('3.5')
    expect(outputs.at(-1)).toMatchObject({ source: 'device', payload: { white: { on: true, brightness: 5 } } })
  })

  test('GX changes reach the light, both parts can be on (mode 7)', async () => {
    await setup({ dps: initial })
    gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => mixOf().mode === 7)
    expect(fake.dps['20']).toBe(true)

    gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [240, 80, 60, 0, 0])
    await waitFor(() => mixOf().hue === 240)
    expect(mixOf()).toMatchObject({ sat: 800, rgbBri: 600, mode: 7 })

    gx().gxSetValue('SwitchableOutput/output_2/LightControls', 'ai', [0, 0, 70, 0, 6500])
    await waitFor(() => mixOf().whiteBri === 700)
    expect(mixOf().temp).toBe(1000)

    gx().gxSetValue('SwitchableOutput/output_2/State', 'i', 0)
    gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
    await waitFor(() => fake.dps['20'] === false)
    expect(mixOf().mode).toBe(4)

    const before = fake.received.length
    await sleep(300)
    expect(fake.received.length).toBe(before) // no echo loop
    expect(device.get('output_1', 'State')).toBe(0)
  })

  test('changes from the app / remote reach Venus', async () => {
    await setup({ dps: initial })
    fake.externalChange({ 51: dual.encode51({ mode: 6, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 50, temp: 0 }) })
    await waitFor(() => device.get('output_1', 'State') === 1)
    expect(device.get('output_1', 'LightControls')).toEqual([120, 100, 50, 0, 0])
    expect(device.get('output_2', 'State')).toBe(0)

    fake.externalChange({ 20: false })
    await waitFor(() => device.get('output_1', 'State') === 0)
    // remote switches back on: only DP 20 is reported, the last mode is restored
    fake.externalChange({ 20: true })
    await waitFor(() => device.get('output_1', 'State') === 1)
    expect(outputs.at(-1).source).toBe('device')
  })

  test('rapid slider changes are coalesced', async () => {
    await setup({ dps: initial })
    const before = fake.received.length
    for (let b = 10; b <= 60; b += 5) gx().gxSetValue('SwitchableOutput/output_2/LightControls', 'ai', [0, 0, b, 0, 2200])
    await waitFor(() => mixOf().whiteBri === 600)
    expect(fake.received.length - before).toBeLessThanOrEqual(3)
    await sleep(250)
    expect(device.get('output_2', 'LightControls')[2]).toBe(60)
  })

  test('node input', async () => {
    await setup({ dps: initial })
    bridge.handleInput(false)
    await waitFor(() => fake.dps['20'] === false)
    bridge.handleInput(true) // restores white
    await waitFor(() => fake.dps['20'] === true && mixOf().mode === 5)
    bridge.handleInput({ rgb: { on: true, color: '#0000ff', brightness: 40 } })
    await waitFor(() => mixOf().mode === 7 && mixOf().hue === 240)
    bridge.handleInput({ dps: { 20: false } })
    await waitFor(() => fake.dps['20'] === false)
    expect(() => bridge.handleInput('maybe')).toThrow()
  })

  test('per-part input controls one part only', async () => {
    await setup({ dps: { 20: true, 51: dual.encode51({ mode: 6, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 50, temp: 0 }) } })
    bridge.handleInput(40, 'white')
    await waitFor(() => mixOf().whiteBri === 400)
    expect(mixOf()).toMatchObject({ mode: 7, hue: 120, rgbBri: 500 })
    await waitFor(() => device.get('output_2', 'State') === 1)
    bridge.handleInput(false, 'rgb')
    await waitFor(() => mixOf().mode === 5)
    expect(fake.dps['20']).toBe(true)
    await waitFor(() => device.get('output_1', 'State') === 0)
    expect(device.get('output_2', 'State')).toBe(1)
  })

  test('device drop marks a fault and recovers', async () => {
    await setup({ dps: initial })
    fake.dropClients()
    await waitFor(() => device.get('output_2', 'Status') === 0x08)
    expect(device.get('output_1', 'Status')).toBe(0x08)
    await waitFor(() => bridge.online)
    await waitFor(() => device.get('output_2', 'Status') === 0x09)
    expect(fake.connections).toBeGreaterThanOrEqual(2)
  })

  test('auto protocol detection finds 3.5', async () => {
    await setup({ dps: initial, version: 'auto' })
    expect(client.activeVersion).toBe('3.5')
  })

  test('the local key is not in any emitted state', async () => {
    await setup({ dps: initial })
    expect(JSON.stringify(outputs)).not.toContain(KEY)
  })
})

describe('light that leaves DP 51 out of its query reply (like the real galley light)', () => {
  const both = dual.encode51({ mode: 7, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 1000 })
  // the real light also reports DPs 20-24 alongside 51
  const initial = { 20: true, 21: 'white', 22: 300, 23: 1000, 24: '007803e801f4', 51: both }

  test('the node asks for DP 51 and the GX shows the real state', async () => {
    await setup({ dps: initial, queryOmits: ['51'] })
    await waitFor(() => device.get('output_1', 'State') === 1)
    expect(fake.refreshRequests.some(ids => ids.includes('51'))).toBe(true)
    expect(device.get('output_1', 'LightControls')).toEqual([120, 100, 50, 0, 0])
    expect(device.get('output_2', 'State')).toBe(1)
    expect(device.get('output_2', 'LightControls')).toEqual([0, 0, 30, 0, 6500])
    await sleep(200)
    // the output only ever reported the real state, never placeholder values
    expect(outputs.length).toBe(1)
    expect(outputs[0].payload).toMatchObject({ rgb: { on: true, hue: 120, brightness: 50 }, white: { on: true, brightness: 30 } })
  })

  test('without DP 51, persisted GX values are kept and a white change keeps the RGB part', async () => {
    await setup({
      dps: initial,
      queryOmits: ['51'],
      ignoreRefresh: true,
      waitForState: false,
      venusBefore: {
        output_1: { State: 1, LightControls: [120, 100, 50, 0, 0] },
        output_2: { State: 1, LightControls: [0, 0, 30, 0, 6500] }
      }
    })
    await sleep(300)
    expect(device.get('output_1', 'LightControls')).toEqual([120, 100, 50, 0, 0]) // not reset to defaults
    expect(device.get('output_2', 'LightControls')).toEqual([0, 0, 30, 0, 6500])

    gx().gxSetValue('SwitchableOutput/output_2/LightControls', 'ai', [0, 0, 60, 0, 6500])
    await waitFor(() => fake.received.length > 0)
    expect(dual.decode51(fake.received.at(-1)['51'])).toEqual({ mode: 7, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 600, temp: 1000 })
  })

  test('probe asks for the signature DPs and detection picks the dual profile', async () => {
    fake = await createFakeTuyaDevice({ localKey: KEY, dps: initial, queryOmits: ['51'] }).listen()
    const { allSignatureDps, detectProfile } = require('../lib/profiles')
    const res = await TuyaClient.probe({ id: fake.id, key: KEY, ip: '127.0.0.1', port: fake.port, version: '3.5', requestDps: allSignatureDps(), timeoutMs: 1500 })
    expect(res.dps['51']).toBe(both)
    expect(detectProfile('xdd', res.dps).profile.id).toBe('dual-rgb-white-51')
    // without 51 the standard profile would have won
    const { 51: omitted, ...withoutMix } = res.dps
    expect(omitted).toBeDefined()
    expect(detectProfile('xdd', withoutMix).profile.id).toBe('standard-light')
  }, 15000)
})

describe('standard light (protocol 3.5)', () => {
  const dpIds = ['20', '21', '22', '23', '24']
  const initial = { 20: true, 21: 'white', 22: 500, 23: 0, 24: '000003e803e8' }

  test('colour and white outputs are mutually exclusive', async () => {
    await setup({ profileId: 'standard-light', dps: initial, config: { dpIds } })
    expect(device.get('output_2', 'State')).toBe(1)
    gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => fake.dps['21'] === 'colour')
    await waitFor(() => device.get('output_2', 'State') === 0)
    expect(device.get('output_1', 'State')).toBe(1)
    gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [120, 100, 100, 0, 0])
    await waitFor(() => fake.dps['24'] === '007803e803e8')
  })
})

describe('TuyaClient.probe', () => {
  test('reads DPs with auto version and fails cleanly on a wrong key', async () => {
    fake = await createFakeTuyaDevice({ localKey: KEY, dps: { 20: true, 51: 'AAUAAAPoA+gAMgAA' } }).listen()
    const res = await TuyaClient.probe({ id: fake.id, key: KEY, ip: '127.0.0.1', port: fake.port, timeoutMs: 1500 })
    expect(res).toMatchObject({ version: '3.5', dps: { 20: true, 51: 'AAUAAAPoA+gAMgAA' } })
    await expect(TuyaClient.probe({ id: fake.id, key: 'ffffffffffffffff', ip: '127.0.0.1', port: fake.port, version: '3.5', timeoutMs: 1000 }))
      .rejects.toThrow(/Could not read the device/)
    expect(fake.sockets.size).toBe(0) // probe released the connection
  }, 15000)
})

describe('probe robustness (partial answers)', () => {
  const { allSignatureDps, detectProfile } = require('../lib/profiles')
  const galley = { 20: true, 21: 'white', 22: 300, 23: 1000, 24: '007803e801f4', 51: dual.encode51({ mode: 7, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 1000 }) }
  const detects = dps => detectProfile('xdd', dps)?.profile.id
  const probe = (port, extra = {}) => TuyaClient.probe({
    id: fake.id,
    key: KEY,
    ip: '127.0.0.1',
    port,
    version: '3.5',
    timeoutMs: 6000,
    requestDps: allSignatureDps(),
    isComplete: dps => !!detectProfile('xdd', dps),
    ...extra
  })

  test('a partial first query reply is completed by later rounds', async () => {
    fake = await createFakeTuyaDevice({ localKey: KEY, dps: galley, queryOmits: ['51'], firstQueryPartial: { 21: 'white' } }).listen()
    const r = await probe(fake.port)
    expect(detects(r.dps)).toBe('dual-rgb-white-51')
    expect(Object.keys(r.dps).sort()).toEqual(['20', '21', '22', '23', '24', '51'])
  }, 15000)

  test('a status push taken as the query answer does not hide the other DPs', async () => {
    fake = await createFakeTuyaDevice({ localKey: KEY, dps: galley, queryOmits: ['51'], pushBeforeFirstReply: { 25: 'scene' }, ignoreRefresh: false }).listen()
    const r = await probe(fake.port)
    expect(detects(r.dps)).toBe('dual-rgb-white-51')
  }, 15000)

  test('a partial first reply is completed by asking again when the light ignores refresh requests', async () => {
    fake = await createFakeTuyaDevice({ localKey: KEY, dps: { 20: true, 21: 'white', 22: 300, 23: 1000, 24: '007803e801f4' }, firstQueryPartial: { 21: 'white' }, ignoreRefresh: true }).listen()
    const r = await probe(fake.port, { isComplete: dps => !!detectProfile('dj', dps) })
    expect(detectProfile('dj', r.dps)?.profile.id).toBe('standard-light')
    expect(r.rounds).toBeGreaterThanOrEqual(2)
  }, 15000)

  test('a light that never reports DP 51 returns its other DPs without hanging', async () => {
    fake = await createFakeTuyaDevice({ localKey: KEY, dps: galley, queryOmits: ['51'], ignoreRefresh: true }).listen()
    const started = Date.now()
    // asks for 51 (from the cloud list) for a few rounds, then gives up
    const r = await probe(fake.port, { isComplete: dps => '51' in dps })
    expect(Date.now() - started).toBeLessThan(7000)
    expect(detects(r.dps)).toBe('standard-light')
    expect(r.rounds).toBe(3)
  }, 15000)
})

describe('commands before the light has reported its state', () => {
  test('wait for the real DP 51 instead of sending defaults', async () => {
    const real = dual.encode51({ mode: 6, hue: 200, sat: 500, rgbBri: 400, whiteBri: 250, temp: 800 })
    // the light leaves 51 out of its first reply; it only comes on request
    await setup({ dps: { 20: true, 51: real }, queryOmits: ['51'], waitForState: false })
    bridge.handleInput(true, 'white') // as soon as it's online, before DP 51 is known
    await waitFor(() => fake.received.length > 0)
    expect(dual.decode51(fake.received[0]['51'])).toEqual({ mode: 7, hue: 200, sat: 500, rgbBri: 400, whiteBri: 250, temp: 800 })
  })
})
