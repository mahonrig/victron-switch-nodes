/**
 * Tuya Master Switch end to end in one process: two fake 3.5 lights (dual RGB + white and a
 * standard light), each behind a real TuyaClient + bridge registered as a member the way the
 * Tuya Switch node does it, and a MasterSwitch on its own Venus device.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { SwitchDevice, MasterSwitch, MemberRegistry, MemberSet, masterOutput } = require('@offgridgalaxy/victron-virtual-switch-core')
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

let dir, cleanups
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuya-master-'))
  cleanups = []
})
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function venusDevice (id, outputs) {
  const dbus = fakeDbus(() => new FakeBus())
  const device = new SwitchDevice(RED, { id, outputs }, { dbus, env: {}, persistDir: dir, cleanupDelayMs: -1, persistDelayMs: 5 })
  await device.ready
  cleanups.push(() => device.close(true))
  return { device, bus: () => dbus.buses[0] }
}

/** A light + its Tuya Switch "node", registered as a member like nodes/victron-tuya.js does. */
async function tuyaSwitch (registry, nodeId, profileId, dps, config = {}) {
  const key = (nodeId + '0123456789abcdef').slice(0, 16)
  const fake = await createFakeTuyaDevice({ id: 'dev-' + nodeId, localKey: key, dps }).listen()
  cleanups.push(() => fake.close())
  const profile = getProfile(profileId)
  const cfg = { name: nodeId, ...config }
  const { device } = await venusDevice(nodeId, profile.outputs(cfg))
  const client = new TuyaClient({ id: fake.id, key, ip: '127.0.0.1', port: fake.port, version: '3.5', throttleMs: 20, minBackoffMs: 50, ensureDps: profile.signatureDps })
  const bridge = new TuyaVenusBridge({ device, client, profile, config: cfg, settleMs: 50 })
  const member = { name: nodeId, online: () => bridge.online, state: p => bridge.commonState(p), apply: (c, p) => bridge.applyCommon(c, p) }
  bridge.on('state', () => registry.notify(nodeId))
  bridge.on('online', () => registry.notify(nodeId))
  registry.register(nodeId, member)
  bridge.start()
  cleanups.push(() => { bridge.stop(); client.stop() })
  await waitFor(() => bridge.online && bridge.haveState)
  return { fake, bridge, device }
}

async function masterSwitch (registry, mode, entries) {
  const { device, bus } = await venusDevice('master', [masterOutput(mode, { name: 'All lights' })])
  const set = new MemberSet(registry, entries)
  const master = new MasterSwitch({ device, mode, members: set, settleMs: 100 })
  master.start()
  cleanups.push(() => { master.stop(); set.close() })
  return { device, master, gx: bus }
}

const std = { 20: false, 21: 'white', 22: 500, 23: 0, 24: '000003e803e8' }
const stdCfg = { dpIds: ['20', '21', '22', '23', '24'] }

test('CCT master over a "white only" dual light and a standard light', async () => {
  const registry = new MemberRegistry()
  const galley = await tuyaSwitch(registry, 'galley', 'dual-rgb-white-51', { 20: true, 51: dual.encode51({ mode: 6, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 0 }) })
  const salon = await tuyaSwitch(registry, 'salon', 'standard-light', std, stdCfg)
  const { device, gx } = await masterSwitch(registry, 'cct', [{ node: 'galley', part: 'white' }, { node: 'salon' }])

  // only the galley's RGB ring is on: a "white only" master is Off
  await sleep(50)
  expect(device.get('output_1', 'State')).toBe(0)

  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
  await waitFor(() => dual.decode51(galley.fake.dps['51']).mode === 7 && salon.fake.dps['20'] === true)
  expect(dual.decode51(galley.fake.dps['51'])).toMatchObject({ hue: 120, rgbBri: 500 }) // RGB untouched

  gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [0, 0, 40, 0, 6500])
  await waitFor(() => salon.fake.dps['22'] === 400 && salon.fake.dps['23'] === 1000)
  expect(dual.decode51(galley.fake.dps['51'])).toMatchObject({ whiteBri: 400, temp: 1000, rgbBri: 500 })
  expect(salon.fake.dps['21']).toBe('white')

  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
  await waitFor(() => salon.fake.dps['20'] === false && dual.decode51(galley.fake.dps['51']).mode === 6)
  await sleep(200)
  expect(device.get('output_1', 'State')).toBe(0)
})

test('a light switched on from its app turns the master On; RGB master sets colour', async () => {
  const registry = new MemberRegistry()
  const galley = await tuyaSwitch(registry, 'galley', 'dual-rgb-white-51', { 20: false, 51: dual.encode51({ mode: 4, hue: 0, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 0 }) })
  const salon = await tuyaSwitch(registry, 'salon', 'standard-light', std, stdCfg)
  const { device, gx } = await masterSwitch(registry, 'rgb', [{ node: 'galley', part: 'rgb' }, { node: 'salon' }])
  await sleep(50)
  expect(device.get('output_1', 'State')).toBe(0)

  salon.fake.externalChange({ 20: true })
  await waitFor(() => device.get('output_1', 'State') === 1)

  gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [240, 100, 60, 0, 0])
  await waitFor(() => salon.fake.dps['24'] === '00f003e80258' && dual.decode51(galley.fake.dps['51']).hue === 240)
  expect(salon.fake.dps['21']).toBe('colour')
  expect(dual.decode51(galley.fake.dps['51']).mode).toBe(4) // colour change doesn't switch the galley on
})
