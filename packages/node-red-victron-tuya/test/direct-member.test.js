/**
 * Master members picked from a Smart Life account: own connection when no Tuya Switch node
 * controls the device, handover to/from a switch node, and mixed masters.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { SwitchDevice, MasterSwitch, masterOutput } = require('@offgridgalaxy/victron-virtual-switch-core')
const { TuyaMemberRegistry } = require('../lib/members')
const { TuyaMemberSet } = require('../lib/master-members')
const { getDirect } = require('../lib/direct-member')
const { TuyaClient } = require('../lib/tuya-client')
const { TuyaVenusBridge } = require('../lib/bridge')
const { getProfile } = require('../lib/profiles')
const dual = require('../lib/profiles/dual-rgb-white-51')
const { createFakeTuyaDevice } = require('./fake-tuya-device')
const { FakeBus, fakeDbus } = require('../../victron-virtual-switch-core/test/fake-bus')

const RED = { settings: {}, nodes: { eachNode: () => {} } }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function waitFor (fn, timeout = 4000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      let ok = false
      try { ok = fn() } catch (e) {}
      if (ok) return resolve()
      if (Date.now() - start > timeout) return reject(new Error('waitFor timed out: ' + fn.toString()))
      setTimeout(tick, 10)
    }
    tick()
  })
}
const clientOptions = { throttleMs: 20, minBackoffMs: 50, maxBackoffMs: 200, connectTimeoutMs: 1500 }

let dir, cleanups
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuya-direct-')); cleanups = [] })
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function light (id, key, dps) {
  const fake = await createFakeTuyaDevice({ id, localKey: key, dps }).listen()
  cleanups.push(() => fake.close())
  return fake
}

async function venus (id, outputs) {
  const dbus = fakeDbus(() => new FakeBus())
  const device = new SwitchDevice(RED, { id, outputs }, { dbus, env: {}, persistDir: dir, cleanupDelayMs: -1, persistDelayMs: 5 })
  await device.ready
  cleanups.push(() => device.close(true))
  return { device, gx: () => dbus.buses[0] }
}

/** A Tuya Switch "node" for a fake light, registered like nodes/victron-tuya.js does. */
async function switchNode (registry, nodeId, fake, key, profileId, config = {}) {
  const profile = getProfile(profileId)
  const { device } = await venus(nodeId, profile.outputs({ name: nodeId, ...config }))
  const client = new TuyaClient({ id: fake.id, key, ip: '127.0.0.1', port: fake.port, version: '3.5', ensureDps: profile.signatureDps, ...clientOptions })
  const bridge = new TuyaVenusBridge({ device, client, profile, config, settleMs: 50 })
  const member = { name: nodeId, deviceId: fake.id, online: () => bridge.online, state: p => bridge.commonState(p), apply: (c, p) => bridge.applyCommon(c, p) }
  bridge.on('state', () => registry.notify(nodeId))
  bridge.on('online', () => registry.notify(nodeId))
  registry.register(nodeId, member)
  bridge.start()
  const stop = () => { bridge.stop(); client.stop(); registry.unregister(nodeId, member) }
  cleanups.push(stop)
  return { bridge, stop }
}

async function master (registry, mode, entries, accounts) {
  const set = new TuyaMemberSet(registry, entries, { getAccount: id => accounts[id] || null, clientOptions, settleMs: 50 })
  const { device, gx } = await venus('master', [masterOutput(mode, { name: 'All' })])
  const m = new MasterSwitch({ device, mode, members: set, settleMs: 100 })
  m.start()
  set.startDirect()
  cleanups.push(() => { m.stop(); set.close() })
  return { set, device, gx, master: m }
}

const KEY_A = 'aaaaaaaaaaaaaaaa'
const KEY_B = 'bbbbbbbbbbbbbbbb'
const account = (keys) => ({ getKey: id => keys[id] || null })
const accountRow = (fake, extra = {}) => ({ account: 'acct', deviceId: fake.id, ip: '127.0.0.1', port: fake.port, ...extra })

test('an account device without a switch node is controlled over the master\'s own connection', async () => {
  const deck = await light('devDECK', KEY_A, { 20: false, 21: 'white', 22: 500, 23: 0, 24: '000003e803e8' })
  const registry = new TuyaMemberRegistry()
  const { device, gx, set } = await master(registry, 'dimmer',
    [accountRow(deck, { name: 'Deck', profile: 'standard-light', dpIds: ['20', '21', '22', '23', '24'] })],
    { acct: account({ devDECK: KEY_A }) })
  await waitFor(() => set.list().length === 1 && set.list()[0].online)
  expect(set.list()[0].via).toBe('direct')
  expect(getDirect('devDECK')).not.toBeNull()

  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
  gx().gxSetValue('SwitchableOutput/output_1/Dimming', 'd', 30)
  await waitFor(() => deck.dps['20'] === true && deck.dps['22'] === 300)
  await waitFor(() => device.get('output_1', 'State') === 1)
  expect(deck.connections).toBe(1)
})

test('hands over to a Tuya Switch node for the same device, and back', async () => {
  const galley = await light('devGALLEY', KEY_A, { 20: true, 51: dual.encode51({ mode: 5, hue: 0, sat: 0, rgbBri: 100, whiteBri: 300, temp: 0 }) })
  const registry = new TuyaMemberRegistry()
  const { set, gx } = await master(registry, 'toggle', [accountRow(galley, { name: 'Galley', profile: 'dual-rgb-white-51', part: 'white' })],
    { acct: account({ devGALLEY: KEY_A }) })
  await waitFor(() => set.list()[0]?.online)
  expect(galley.sockets.size).toBe(1)

  // a Tuya Switch node for the galley light is deployed: the master lets go of its connection
  const node = await switchNode(registry, 'nodeGalley', galley, KEY_A, 'dual-rgb-white-51')
  expect(set.list()[0].via).toBe('node')
  expect(getDirect('devGALLEY')).toBeNull()
  await waitFor(() => node.bridge.online)
  expect(galley.connections).toBe(2)
  expect(galley.sockets.size).toBe(1)

  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
  await waitFor(() => dual.decode51(galley.dps['51']).mode === 4)

  // the node is removed: the master connects directly again
  node.stop()
  await waitFor(() => set.list()[0]?.via === 'direct' && set.list()[0].online)
  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
  await waitFor(() => dual.decode51(galley.dps['51']).mode === 5)
  expect(galley.sockets.size).toBe(1)
})

test('per-row problems are reported and don\'t stop the other members', async () => {
  const deck = await light('devDECK', KEY_A, { 20: false, 21: 'white', 22: 500, 23: 0, 24: '000003e803e8' })
  const registry = new TuyaMemberRegistry()
  const { set, gx } = await master(registry, 'toggle', [
    accountRow(deck, { name: 'Deck', profile: 'standard-light' }),
    { account: 'acct', deviceId: 'devNOKEY', name: 'No key', ip: '127.0.0.1' },
    { account: 'acct', deviceId: 'devDECK2', name: 'No IP', ip: '' },
    { account: 'gone', deviceId: 'devX', name: 'Lost account', ip: '127.0.0.1' },
    { node: 'notDeployed' }
  ], { acct: account({ devDECK: KEY_A, devDECK2: KEY_B }) })
  await waitFor(() => set.list()[0]?.online)
  expect(set.problems()).toEqual([
    'No key: not in the account',
    'No IP: no IP address',
    'Lost account: account missing',
    'Tuya Switch node not deployed'
  ])
  expect(set.missing()).toBe(4)
  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
  await waitFor(() => deck.dps['20'] === true)
})

test('mixed master: a switch-node member and an account member', async () => {
  const galley = await light('devGALLEY', KEY_A, { 20: true, 51: dual.encode51({ mode: 6, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 0 }) })
  const deck = await light('devDECK', KEY_B, { 20: false, 21: 'white', 22: 500, 23: 0, 24: '000003e803e8' })
  const registry = new TuyaMemberRegistry()
  await switchNode(registry, 'nodeGalley', galley, KEY_A, 'dual-rgb-white-51')
  const { set, gx, device } = await master(registry, 'cct', [
    { node: 'nodeGalley', part: 'white' },
    accountRow(deck, { name: 'Deck', profile: 'standard-light', dpIds: ['20', '21', '22', '23', '24'] })
  ], { acct: account({ devDECK: KEY_B }) })
  await waitFor(() => set.list().length === 2 && set.list().every(m => m.online))
  await sleep(100)
  expect(device.get('output_1', 'State')).toBe(0) // galley: only RGB is on; deck: off

  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
  gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [0, 0, 60, 0, 6500])
  await waitFor(() => deck.dps['20'] === true && deck.dps['23'] === 1000 && dual.decode51(galley.dps['51']).temp === 1000)
  expect(dual.decode51(galley.dps['51'])).toMatchObject({ mode: 7, whiteBri: 600, hue: 120, rgbBri: 500 })
  expect(galley.sockets.size).toBe(1)
  expect(deck.sockets.size).toBe(1)
})

describe('profile correction for account devices', () => {
  // like the real galley light: cloud list and query reply without DP 51
  const galleyDps = { 20: true, 21: 'white', 22: 300, 23: 1000, 24: '007803e801f4', 51: dual.encode51({ mode: 7, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 1000 }) }
  const savedAsStandard = { name: 'Galley', profile: 'standard-light', dpIds: ['20', '21', '22', '23', '24'], category: 'xdd', part: 'white' }

  async function galleyLight () {
    const fake = await createFakeTuyaDevice({ id: 'devGALLEY', localKey: KEY_A, dps: galleyDps, queryOmits: ['51'] }).listen()
    cleanups.push(() => fake.close())
    return fake
  }

  test('a light saved as "standard" that reports DP 51 is switched to the RGB + white profile', async () => {
    const galley = await galleyLight()
    const registry = new TuyaMemberRegistry()
    const warnings = []
    const { set, gx } = await master(registry, 'toggle', [accountRow(galley, savedAsStandard)], { acct: account({ devGALLEY: KEY_A }) })
    set.on('warning', w => warnings.push(w))
    await waitFor(() => set.list()[0]?.online && set.direct.get(0).profile.id === 'dual-rgb-white-51')
    expect(warnings.join()).toMatch(/Galley: detected RGB \+ white light/)
    await waitFor(() => set.list()[0].state()?.on === true)

    // "white only" now really means the white part: off leaves the RGB part on
    gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
    await waitFor(() => dual.decode51(galley.dps['51']).mode === 6)
    expect(galley.dps['20']).toBe(true)
    expect(galley.sockets.size).toBe(1)
  })

  test('a profile chosen by hand is kept', async () => {
    const galley = await galleyLight()
    const registry = new TuyaMemberRegistry()
    const { set } = await master(registry, 'toggle', [accountRow(galley, { ...savedAsStandard, profileManual: true })], { acct: account({ devGALLEY: KEY_A }) })
    await waitFor(() => set.list()[0]?.online)
    await sleep(300)
    expect(set.direct.get(0).profile.id).toBe('standard-light')
  })
})

describe('several masters sharing an account device', () => {
  const both = dual.encode51({ mode: 4, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 0 })

  async function twoMasters (registry, galley) {
    const accounts = { acct: account({ devGALLEY: KEY_A }) }
    const row = part => accountRow(galley, { name: 'Above Helm', profile: 'dual-rgb-white-51', profileManual: true, part })
    const white = await master(registry, 'toggle', [row('white')], accounts)
    // a second master needs its own Venus device id
    const set = new TuyaMemberSet(registry, [row('rgb')], { getAccount: id => accounts[id] || null, clientOptions, settleMs: 50 })
    const { device, gx } = await venus('master2', [masterOutput('toggle', { name: 'RGB' })])
    const m = new MasterSwitch({ device, mode: 'toggle', members: set, settleMs: 100 })
    m.start()
    set.startDirect()
    cleanups.push(() => { m.stop(); set.close() })
    return { white, rgb: { set, gx, device } }
  }

  test('use one connection to the light, and both keep control of their part', async () => {
    const galley = await light('devGALLEY', KEY_A, { 20: false, 51: both })
    const registry = new TuyaMemberRegistry()
    const { white, rgb } = await twoMasters(registry, galley)
    await waitFor(() => white.set.list()[0]?.online && rgb.set.list()[0]?.online)
    await sleep(1500) // a fight shows up as reconnects
    expect(galley.connections).toBe(1)
    expect(galley.sockets.size).toBe(1)

    white.gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => dual.decode51(galley.dps['51']).mode === 5)
    rgb.gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => dual.decode51(galley.dps['51']).mode === 7)
    white.gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
    await waitFor(() => dual.decode51(galley.dps['51']).mode === 6)
    expect(galley.connections).toBe(1)
  })

  test('closing one master keeps the connection for the other; closing both closes it', async () => {
    const galley = await light('devGALLEY', KEY_A, { 20: false, 51: both })
    const registry = new TuyaMemberRegistry()
    const { white, rgb } = await twoMasters(registry, galley)
    await waitFor(() => white.set.list()[0]?.online && rgb.set.list()[0]?.online)
    white.set.close()
    await sleep(300)
    expect(galley.sockets.size).toBe(1)
    expect(rgb.set.list()[0].online).toBe(true)
    rgb.gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => dual.decode51(galley.dps['51']).mode === 6)
    rgb.set.close()
    await waitFor(() => galley.sockets.size === 0)
  })

  test('different connection settings for the same device: warn and keep the first', async () => {
    const galley = await light('devGALLEY', KEY_A, { 20: false, 51: both })
    const registry = new TuyaMemberRegistry()
    const accounts = { acct: account({ devGALLEY: KEY_A }) }
    const a = new TuyaMemberSet(registry, [accountRow(galley, { name: 'Above Helm', profile: 'dual-rgb-white-51' })], { getAccount: id => accounts[id], clientOptions })
    const b = new TuyaMemberSet(registry, [accountRow(galley, { name: 'Above Helm', profile: 'dual-rgb-white-51', ip: '127.0.0.2' })], { getAccount: id => accounts[id], clientOptions })
    cleanups.push(() => { a.close(); b.close() })
    const warnings = []
    b.on('warning', w => warnings.push(w))
    a.startDirect()
    b.startDirect()
    await waitFor(() => a.list()[0]?.online && b.list()[0]?.online)
    expect(warnings.join()).toMatch(/Above Helm: also used by another master with different settings/)
    expect(galley.connections).toBe(1)
  })
})

describe('master with separate RGB and white switches (split layout)', () => {
  test('each GX switch controls and follows only its part, over shared connections', async () => {
    const off = dual.encode51({ mode: 4, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 0 })
    const table = await light('devTABLE', KEY_A, { 20: false, 51: off })
    const helm = await light('devHELM', KEY_B, { 20: false, 51: off })
    const salon = await light('devSALON', 'cccccccccccccccc', { 20: false, 21: 'white', 22: 500, 23: 0, 24: '000003e803e8' })
    const registry = new TuyaMemberRegistry()
    await switchNode(registry, 'nodeTable', table, KEY_A, 'dual-rgb-white-51')
    const accounts = { acct: account({ devHELM: KEY_B, devSALON: 'cccccccccccccccc' }) }
    const set = new TuyaMemberSet(registry, [
      { node: 'nodeTable', part: 'both' },
      accountRow(helm, { name: 'Above Helm', profile: 'dual-rgb-white-51', profileManual: true, part: 'both' }),
      accountRow(salon, { name: 'Salon', profile: 'standard-light', profileManual: true, dpIds: ['20', '21', '22', '23', '24'], part: 'both' })
    ], { getAccount: id => accounts[id], clientOptions, settleMs: 50 })
    const { device, gx } = await venus('split', [
      masterOutput('rgb', { name: 'All RGB' }),
      { ...masterOutput('cct', { name: 'All white' }), key: 'output_2' }
    ])
    const rgbView = set.view('rgb')
    const whiteView = set.view('white')
    const rgb = new MasterSwitch({ device, mode: 'rgb', key: 'output_1', members: rgbView, settleMs: 100 })
    const white = new MasterSwitch({ device, mode: 'cct', key: 'output_2', members: whiteView, settleMs: 100 })
    rgb.start()
    white.start()
    set.startDirect()
    cleanups.push(() => { rgb.stop(); white.stop(); rgbView.close(); whiteView.close(); set.close() })
    await waitFor(() => set.list().length === 3 && set.list().every(m => m.online))

    // white switch on: white parts / white mode only
    gx().gxSetValue('SwitchableOutput/output_2/State', 'i', 1)
    await waitFor(() => dual.decode51(table.dps['51']).mode === 5 && dual.decode51(helm.dps['51']).mode === 5 && salon.dps['20'] === true)
    expect(salon.dps['21']).toBe('white')
    await waitFor(() => device.get('output_2', 'State') === 1)
    expect(device.get('output_1', 'State')).toBe(0)

    // RGB switch on: RGB parts join (both parts on); the standard light switches to colour mode
    gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => dual.decode51(table.dps['51']).mode === 7 && dual.decode51(helm.dps['51']).mode === 7 && salon.dps['21'] === 'colour')
    gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [240, 100, 50, 0, 0])
    await waitFor(() => dual.decode51(helm.dps['51']).hue === 240 && dual.decode51(table.dps['51']).hue === 240)
    expect(dual.decode51(helm.dps['51']).whiteBri).toBe(300) // white part untouched by the RGB switch

    // white CCT: brightness + temperature to the white parts only
    gx().gxSetValue('SwitchableOutput/output_2/LightControls', 'ai', [0, 0, 80, 0, 6500])
    await waitFor(() => dual.decode51(helm.dps['51']).whiteBri === 800 && dual.decode51(table.dps['51']).temp === 1000)
    expect(dual.decode51(helm.dps['51']).rgbBri).toBe(500)

    // RGB switch off: RGB parts off, white parts stay on
    gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
    await waitFor(() => dual.decode51(table.dps['51']).mode === 5 && dual.decode51(helm.dps['51']).mode === 5)
    for (const f of [table, helm, salon]) expect(f.sockets.size).toBe(1)
  })
})
