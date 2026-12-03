const fs = require('fs')
const os = require('os')
const path = require('path')
const { SwitchDevice, _resetCleanupState } = require('../src/switch-device')
const { SWITCH_TYPE, SWITCH_STATUS } = require('../src/constants')
const { FakeBus, fakeDbus } = require('./fake-bus')

const RED = { settings: {}, nodes: { eachNode: (fn) => [{ id: 'node.1' }].forEach(fn) } }

function outputs () {
  return [
    { key: 'output_1', type: SWITCH_TYPE.RGB_WHITE_DIMMER, validTypes: [11, 13], customName: 'Exterior LED', group: 'Lighting' },
    { key: 'output_2', type: SWITCH_TYPE.DROPDOWN, labels: ['Solid', 'Aurora'], customName: 'Exterior preset', group: 'Lighting' }
  ]
}

let dir
let dbus
function make (extra = {}, busOpts = {}) {
  dbus = fakeDbus(() => new FakeBus(busOpts))
  return new SwitchDevice(RED, { id: 'node.1', customName: 'Exterior', outputs: outputs(), ...extra }, {
    dbus, env: {}, persistDir: dir, persistDelayMs: 5, cleanupDelayMs: -1
  })
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsw-'))
  _resetCleanupState()
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

test('registers a switch service with both outputs', async () => {
  const dev = make()
  const { deviceInstance, serviceName } = await dev.ready
  const bus = dbus.buses[0]
  expect(deviceInstance).toBe(101)
  expect(serviceName).toBe('com.victronenergy.switch.vsw_node_1')
  expect(bus.names).toContain(serviceName)
  expect(bus.exported['/SwitchableOutput/output_1/LightControls']).toBeDefined()
  expect(bus.exported['/SwitchableOutput/output_2/Settings/Labels']).toBeDefined()
  expect(dev.get('output_1', 'Settings/ValidTypes')).toBe((1 << 11) | (1 << 13))
  expect(dev.get('output_2', 'Settings/Labels')).toEqual(['Solid', 'Aurora'])
  await dev.close()
  expect(bus.names).not.toContain(serviceName)
})

test('all paths are exported before the service name appears on the bus', async () => {
  // Otherwise a client that inspects the service as soon as it appears (the GX GUI, or
  // node-red-contrib-victron's listener) gets UnknownObject and a partial item tree.
  const dev = make()
  await dev.ready
  const seen = dbus.buses[0].exportedAtRequestName
  expect(seen).toEqual(expect.arrayContaining([
    '/',
    '/DeviceInstance',
    '/SwitchableOutput/output_1/State',
    '/SwitchableOutput/output_1/Settings/Type',
    '/SwitchableOutput/output_2/Settings/Labels'
  ]))
  await dev.close()
})

test('retries when the service name is still owned by a previous connection', async () => {
  jest.useFakeTimers()
  try {
    let first = true
    dbus = fakeDbus(() => {
      const b = new FakeBus()
      if (first) { b.nameTakenCount = 1; first = false }
      return b
    })
    const dev = new SwitchDevice(RED, { id: 'node.1', outputs: outputs() }, {
      dbus, env: {}, persistDir: dir, cleanupDelayMs: -1
    })
    const errors = []
    dev.on('error', e => errors.push(e.message))
    await jest.advanceTimersByTimeAsync(0)
    expect(dev.registered).toBe(false)
    expect(errors[0]).toMatch(/still owned/)
    await jest.advanceTimersByTimeAsync(11000)
    expect(dev.registered).toBe(true)
    expect(dbus.buses.length).toBe(2)
    expect(dbus.buses[1].names).toContain(dev.serviceName)
    jest.useRealTimers()
    await dev.close()
  } finally {
    jest.useRealTimers()
  }
})

test('GX writes raise userChange, local set() does not', async () => {
  const dev = make()
  await dev.ready
  const bus = dbus.buses[0]
  const changes = []
  dev.on('userChange', (key, c) => changes.push([key, c]))

  expect(dev.set('output_1', { State: 1, LightControls: [120, 100, 50, 0, 0] })).toBe(true)
  expect(changes).toEqual([])
  expect(dev.get('output_1', 'State')).toBe(1)

  expect(bus.gxSetValue('SwitchableOutput/output_1/State', 'i', 0)).toBe(0)
  expect(bus.gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [10, 20, 30, 0, 0])).toBe(0)
  expect(bus.gxSetValue('SwitchableOutput/output_2/Dimming', 'i', 1)).toBe(0)
  expect(changes).toEqual([
    ['output_1', { State: 0 }],
    ['output_1', { LightControls: [10, 20, 30, 0, 0] }],
    ['output_2', { Dimming: 1 }]
  ])
  await dev.close()
})

test('set() skips unchanged values', async () => {
  const dev = make()
  await dev.ready
  dev.set('output_1', { LightControls: [1, 2, 3, 4, 5] })
  expect(dev.set('output_1', { LightControls: [1, 2, 3, 4, 5] })).toBe(false)
  expect(() => dev.set('output_1', { Nope: 1 })).toThrow(/Unknown property/)
  await dev.close()
})

test('setLabels keeps Dimming in range and setOnline sets Status', async () => {
  const dev = make()
  await dev.ready
  dev.set('output_2', { Dimming: 1 })
  dev.setLabels('output_2', ['Solid'])
  expect(dev.get('output_2', 'Dimming')).toBe(0)
  dev.set('output_1', { State: 1 })
  dev.setOnline('output_1', true)
  expect(dev.get('output_1', 'Status')).toBe(SWITCH_STATUS.ON)
  dev.setOnline('output_1', false)
  expect(dev.get('output_1', 'Status')).toBe(SWITCH_STATUS.OUTPUT_FAULT)
  await dev.close()
})

test('state is persisted and restored, config-owned values win', async () => {
  const dev = make()
  await dev.ready
  dev.set('output_1', { State: 1, LightControls: [200, 50, 70, 10, 0], 'Settings/Type': 11 })
  dev.setLabels('output_2', ['Solid', 'Aurora', 'Porch'])
  await dev.close()

  const dev2 = make({ customName: 'Renamed' })
  expect(dev2.get('output_1', 'State')).toBe(1)
  expect(dev2.get('output_1', 'LightControls')).toEqual([200, 50, 70, 10, 0])
  expect(dev2.get('output_1', 'Settings/Type')).toBe(11)
  expect(dev2.get('output_2', 'Settings/Labels')).toEqual(['Solid', 'Aurora', 'Porch'])
  expect(dev2.iface.CustomName).toBe('Renamed')
  await dev2.close(true)
  expect(fs.readdirSync(dir)).toEqual([])
})

test('persisted type outside validTypes falls back to configured type', async () => {
  const dev = make()
  await dev.ready
  dev.set('output_1', { 'Settings/Type': 11 })
  await dev.close()
  const dev2 = new SwitchDevice(RED, {
    id: 'node.1',
    outputs: [{ key: 'output_1', type: 13 }]
  }, { dbus: fakeDbus(() => new FakeBus()), env: {}, persistDir: dir, cleanupDelayMs: -1 })
  expect(dev2.get('output_1', 'Settings/Type')).toBe(13)
  await dev2.close()
})

test('values set while disconnected are exported on reconnect', async () => {
  jest.useFakeTimers()
  try {
    const dev = make()
    await dev.ready
    const disconnected = jest.fn()
    dev.on('disconnected', disconnected)
    dbus.buses[0].end()
    expect(disconnected).toHaveBeenCalled()
    dev.set('output_1', { State: 1 })
    const registered = new Promise(resolve => dev.once('registered', resolve))
    jest.advanceTimersByTime(1500)
    jest.useRealTimers()
    await registered
    expect(dbus.buses.length).toBe(2)
    expect(dbus.buses[1].exported['/SwitchableOutput/output_1/State'].iface.GetValue()).toEqual(['i', 1])
    await dev.close()
  } finally {
    jest.useRealTimers()
  }
})

test('orphan cleanup removes only stale vsw_ entries', async () => {
  const sig = [{ type: 's' }]
  const entries = [
    ['vsw_node_1/ClassAndVrmInstance', [sig, ['switch:101']]],
    ['vsw_gone/ClassAndVrmInstance', [sig, ['switch:102']]],
    ['virtual_other/ClassAndVrmInstance', [sig, ['switch:103']]]
  ]
  dbus = fakeDbus(() => new FakeBus({ settingsEntries: entries }))
  const dev = new SwitchDevice(RED, { id: 'node.1', outputs: outputs() }, {
    dbus, env: {}, persistDir: dir, cleanupDelayMs: 1
  })
  await dev.ready
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(dbus.buses[0].removedSettings).toEqual(['/Settings/Devices/vsw_gone/ClassAndVrmInstance'])
  await dev.close()
})

test('temperature setpoint outputs publish the setpoint range and a measurement', async () => {
  const dev = make({
    outputs: [
      { key: 'output_1', type: SWITCH_TYPE.TOGGLE, customName: 'Heater' },
      { key: 'output_2', type: SWITCH_TYPE.TEMPERATURE_SETPOINT, min: 10, max: 30, step: 0.5, measurement: true, customName: 'Heater setpoint' }
    ]
  })
  await dev.ready
  const bus = dbus.buses[0]
  expect(dev.get('output_2', 'Settings/Type')).toBe(3)
  expect(dev.get('output_2', 'Settings/DimmingMin')).toBe(10)
  expect(dev.get('output_2', 'Settings/DimmingMax')).toBe(30)
  expect(dev.get('output_2', 'Settings/StepSize')).toBe(0.5)
  expect(dev.get('output_2', 'Dimming')).toBe(10)
  expect(bus.exported['/SwitchableOutput/output_2/Measurement']).toBeDefined()
  expect(bus.exported['/SwitchableOutput/output_1/Measurement']).toBeUndefined()

  const changes = []
  dev.on('userChange', (key, c) => changes.push([key, c]))
  dev.set('output_2', { Measurement: 18.5, Dimming: 21 })
  expect(changes).toEqual([])
  expect(bus.gxSetValue('SwitchableOutput/output_2/Dimming', 'd', 22.5)).toBe(0)
  expect(changes).toEqual([['output_2', { Dimming: 22.5 }]])
  await dev.close()
})
