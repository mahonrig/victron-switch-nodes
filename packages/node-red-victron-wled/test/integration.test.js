/**
 * End-to-end within one process: fake WLED (HTTP + WebSocket) ↔ WledClient ↔ bridge ↔
 * SwitchDevice ↔ real dbus-victron-virtual ↔ fake D-Bus (where we play the GX GUI).
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { SwitchDevice } = require('@offgridgalaxy/victron-virtual-switch-core')
const { WledClient } = require('../lib/wled-client')
const { WledVenusBridge } = require('../lib/bridge')
const { createFakeWled } = require('./fake-wled')
const { FakeBus, fakeDbus } = require('../../victron-virtual-switch-core/test/fake-bus')

const RED = { settings: {}, nodes: { eachNode: () => {} } }

function waitFor (fn, { timeout = 3000, interval = 10 } = {}) {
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

let wled, dir, dbus, device, client, bridge, outputs

async function setup ({ rgbw = false, lightType = 'auto' } = {}) {
  wled = await createFakeWled({ rgbw }).listen()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vwled-'))
  dbus = fakeDbus(() => new FakeBus())
  device = new SwitchDevice(RED, {
    id: 'wled.1',
    customName: 'Exterior',
    outputs: [
      { key: 'output_1', type: 13, validTypes: [11, 13], customName: 'Exterior LED' },
      { key: 'output_2', type: 6, labels: ['Solid'], customName: 'Exterior preset' }
    ]
  }, { dbus, env: {}, persistDir: dir, cleanupDelayMs: -1, persistDelayMs: 5 })
  await device.ready
  client = new WledClient({ host: wled.host, throttleMs: 20, minBackoffMs: 50 })
  bridge = new WledVenusBridge({ device, client, lightType, settleMs: 100 })
  outputs = []
  bridge.on('state', (payload, source) => outputs.push({ payload, source }))
  bridge.start()
  await waitFor(() => bridge.online && bridge.presets.length === 2 && bridge.wledState)
}

afterEach(async () => {
  bridge && bridge.stop()
  client && client.stop()
  device && await device.close(true)
  wled && await wled.close()
  dir && fs.rmSync(dir, { recursive: true, force: true })
  bridge = client = device = wled = dir = null
})

const gx = () => dbus.buses[0]

test('initial sync: presets dropdown, light type and state reach Venus', async () => {
  await setup()
  expect(device.get('output_2', 'Settings/Labels')).toEqual(['Solid', 'Aurora', 'Porch'])
  expect(device.get('output_1', 'Settings/Type')).toBe(11) // RGB strip detected
  expect(device.get('output_1', 'State')).toBe(0)
  expect(device.get('output_1', 'LightControls')).toEqual([0, 100, 50, 0, 0])
  expect(device.get('output_1', 'Status')).toBe(0)
  expect(outputs[outputs.length - 1].payload).toMatchObject({ on: false, brightness: 50, color: '#ff0000' })
})

test('RGBW strip is detected', async () => {
  await setup({ rgbw: true })
  expect(device.get('output_1', 'Settings/Type')).toBe(13)
})

test('changes in the WLED app show up on Venus', async () => {
  await setup()
  wled.externalChange({ on: true, bri: 255, seg: { col: [[0, 0, 255]] } })
  await waitFor(() => device.get('output_1', 'State') === 1)
  expect(device.get('output_1', 'LightControls')).toEqual([240, 100, 100, 0, 0])
  expect(device.get('output_1', 'Status')).toBe(0x09)

  wled.externalChange({ ps: 3 })
  await waitFor(() => device.get('output_2', 'Dimming') === 2)
  expect(outputs[outputs.length - 1]).toMatchObject({ source: 'wled', payload: { preset: 'Porch' } })
})

test('GX changes are sent to WLED without echo loops', async () => {
  await setup()
  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
  await waitFor(() => wled.state.on === true)

  gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [120, 100, 80, 0, 0])
  await waitFor(() => wled.state.bri === 204 && wled.state.seg[0].col[0][1] === 255)
  expect(wled.state.seg[0].col[0]).toEqual([0, 255, 0])

  gx().gxSetValue('SwitchableOutput/output_2/Dimming', 'i', 1)
  await waitFor(() => wled.state.ps === 1)
  // after settling, Venus reflects what WLED did (preset brightness 80 → 31%)
  await waitFor(() => device.get('output_1', 'LightControls')[2] === 31)

  const before = wled.received.length
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(wled.received.length).toBe(before) // no feedback loop
})

test('picking a colour on the GX while a preset runs switches to Solid', async () => {
  await setup()
  wled.externalChange({ ps: 1 })
  await waitFor(() => device.get('output_2', 'Dimming') === 1)
  gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [240, 100, 31, 0, 0])
  await waitFor(() => wled.state.ps === -1)
  expect(wled.state.seg[0].fx).toBe(0)
  expect(device.get('output_2', 'Dimming')).toBe(0)
})

test('preset stays selected through off/on and brightness changes', async () => {
  await setup()
  gx().gxSetValue('SwitchableOutput/output_2/Dimming', 'i', 1) // Aurora
  await waitFor(() => wled.state.ps === 1)
  await waitFor(() => device.get('output_1', 'State') === 1)

  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
  await waitFor(() => wled.state.on === false && wled.state.ps === -1) // WLED forgets the preset
  await new Promise(resolve => setTimeout(resolve, 250)) // let the bridge settle
  expect(device.get('output_2', 'Dimming')).toBe(1)

  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
  await waitFor(() => wled.state.on === true)
  await new Promise(resolve => setTimeout(resolve, 250))
  expect(device.get('output_2', 'Dimming')).toBe(1)

  wled.externalChange({ bri: 30 }) // brightness from the WLED app
  await waitFor(() => device.get('output_1', 'LightControls')[2] === 12)
  expect(device.get('output_2', 'Dimming')).toBe(1)
  expect(outputs[outputs.length - 1].payload).toMatchObject({ preset: 'Aurora', presetId: 1 })
})

test('changing the effect in the WLED app after a preset shows Solid', async () => {
  await setup()
  wled.externalChange({ ps: 1 })
  await waitFor(() => device.get('output_2', 'Dimming') === 1)
  wled.externalChange({ seg: { fx: 12 } })
  await waitFor(() => device.get('output_2', 'Dimming') === 0)
  expect(outputs[outputs.length - 1].payload).toMatchObject({ preset: null, effect: 12 })
})

test('choosing Solid on the GX after a solid-colour preset shows Solid', async () => {
  await setup()
  gx().gxSetValue('SwitchableOutput/output_2/Dimming', 'i', 2) // Porch, fx 0
  await waitFor(() => wled.state.ps === 3)
  await waitFor(() => device.get('output_2', 'Dimming') === 2)
  gx().gxSetValue('SwitchableOutput/output_2/Dimming', 'i', 0)
  await waitFor(() => wled.state.ps === -1)
  await new Promise(resolve => setTimeout(resolve, 250))
  expect(device.get('output_2', 'Dimming')).toBe(0)
})

test('rapid slider changes are coalesced', async () => {
  await setup()
  const before = wled.received.length
  for (let b = 10; b <= 60; b += 5) {
    gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [0, 100, b, 0, 0])
  }
  await waitFor(() => wled.state.bri === 153)
  expect(wled.received.length - before).toBeLessThanOrEqual(3)
  expect(device.get('output_1', 'LightControls')[2]).toBe(60)
})

test('node input controls WLED', async () => {
  await setup()
  bridge.handleInput({ preset: 'Porch' })
  await waitFor(() => wled.state.ps === 3)
  await waitFor(() => device.get('output_2', 'Dimming') === 2)
  bridge.handleInput('toggle')
  await waitFor(() => wled.state.on === false)
  expect(() => bridge.handleInput({ preset: 'nope' })).toThrow(/Unknown preset/)
})

test('new presets are picked up when WLED reports an unknown preset', async () => {
  await setup()
  wled.presets[5] = { n: 'Party' }
  wled.externalChange({ ps: 5 })
  await waitFor(() => device.get('output_2', 'Dimming') === 3)
  expect(device.get('output_2', 'Settings/Labels')).toEqual(['Solid', 'Aurora', 'Porch', 'Party'])
})

test('WLED going offline marks an output fault, then recovers', async () => {
  await setup()
  wled.dropClients()
  await waitFor(() => device.get('output_1', 'Status') === 0x08)
  expect(bridge.online).toBe(false)
  await waitFor(() => bridge.online === true)
  await waitFor(() => device.get('output_1', 'Status') === 0)
})
