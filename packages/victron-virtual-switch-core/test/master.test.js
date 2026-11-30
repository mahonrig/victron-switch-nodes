const fs = require('fs')
const os = require('os')
const path = require('path')
const { SwitchDevice, _resetCleanupState } = require('../src/switch-device')
const { MasterSwitch, MemberRegistry, MemberSet, masterOutput } = require('../src/master')
const { FakeBus, fakeDbus } = require('./fake-bus')

const RED = { settings: {}, nodes: { eachNode: () => {} } }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A fake member light with two parts, like the Tuya RGB + white light. */
function fakeLight (registry, id, name) {
  const parts = {
    rgb: { on: false, brightness: 50, hue: 0, saturation: 100 },
    white: { on: false, brightness: 50, kelvin: 3000 }
  }
  const light = { parts, commands: [], online: true }
  const pick = part => part === 'rgb' ? ['rgb'] : part === 'white' ? ['white'] : ['rgb', 'white']
  registry.register(id, {
    name,
    online: () => light.online,
    state: (part = 'both') => {
      if (part !== 'both') return { ...parts[part] }
      const lit = parts.rgb.on ? parts.rgb : parts.white.on ? parts.white : parts.rgb
      return { ...parts.rgb, kelvin: parts.white.kelvin, on: parts.rgb.on || parts.white.on, brightness: lit.brightness }
    },
    apply: (cmd, part = 'both') => {
      light.commands.push({ cmd, part })
      for (const p of pick(part)) {
        if (cmd.on !== undefined) parts[p].on = cmd.on
        if (cmd.brightness !== undefined) parts[p].brightness = cmd.brightness
        if (p === 'rgb' && cmd.hue !== undefined) Object.assign(parts.rgb, { hue: cmd.hue, saturation: cmd.saturation })
        if (p === 'white' && cmd.kelvin !== undefined) parts.white.kelvin = cmd.kelvin
      }
      registry.notify(id)
    }
  })
  light.external = (part, change) => { Object.assign(parts[part], change); registry.notify(id) }
  return light
}

let dir, dbus, device, registry, members, master, outputs
async function setup (mode, entries, { settleMs = 0, setupMembers } = {}) {
  _resetCleanupState()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsw-master-'))
  dbus = fakeDbus(() => new FakeBus())
  registry = new MemberRegistry()
  const lights = setupMembers ? setupMembers(registry) : {}
  device = new SwitchDevice(RED, { id: 'master.1', customName: 'All lights', outputs: [masterOutput(mode, { name: 'All lights' })] },
    { dbus, env: {}, persistDir: dir, cleanupDelayMs: -1 })
  await device.ready
  members = new MemberSet(registry, entries)
  master = new MasterSwitch({ device, mode, members, settleMs })
  outputs = []
  master.on('state', (p, source, info) => outputs.push({ p, source, info }))
  master.start()
  return lights
}
afterEach(async () => {
  master && master.stop()
  members && members.close()
  device && await device.close(true)
  dir && fs.rmSync(dir, { recursive: true, force: true })
  master = members = device = dir = null
})
const gx = () => dbus.buses[0]
const twoLights = r => ({ a: fakeLight(r, 'a', 'Galley'), b: fakeLight(r, 'b', 'Salon') })

test('masterOutput types', () => {
  expect(masterOutput('toggle').type).toBe(1)
  expect(masterOutput('dimmer').type).toBe(2)
  expect(masterOutput('rgb').type).toBe(11)
  expect(masterOutput('cct').type).toBe(12)
  expect(() => masterOutput('nope')).toThrow()
})

test('toggle: GX on/off reaches every member; any member on shows On', async () => {
  const { a, b } = await setup('toggle', [{ node: 'a' }, { node: 'b' }], { setupMembers: twoLights })
  expect(device.get('output_1', 'State')).toBe(0)
  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 1)
  expect(a.commands.at(-1)).toEqual({ cmd: { on: true }, part: 'both' })
  expect(b.parts.rgb.on && b.parts.white.on).toBe(true)
  await sleep(10)
  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
  await sleep(10)
  expect(device.get('output_1', 'State')).toBe(0)
  b.external('white', { on: true }) // one light switched on from its app
  await sleep(10)
  expect(device.get('output_1', 'State')).toBe(1)
  expect(outputs.at(-1).p.members.map(m => m.on)).toEqual([false, true])
  expect(outputs.at(-1).source).toBe('member')
})

test('"white only" members: the master is On only while a white part is on', async () => {
  const { a } = await setup('cct', [{ node: 'a', part: 'white' }, { node: 'b', part: 'white' }], { setupMembers: twoLights })
  a.external('rgb', { on: true, brightness: 90 })
  await sleep(10)
  expect(device.get('output_1', 'State')).toBe(0)
  a.external('white', { on: true, brightness: 30, kelvin: 2700 })
  await sleep(10)
  expect(device.get('output_1', 'State')).toBe(1)
  expect(device.get('output_1', 'LightControls')).toEqual([0, 0, 30, 0, 2700])
  // a master command only touches the white parts
  gx().gxSetValue('SwitchableOutput/output_1/State', 'i', 0)
  expect(a.parts.white.on).toBe(false)
  expect(a.parts.rgb.on).toBe(true)
})

test('dimmer, rgb and cct send only what changed', async () => {
  let lights = await setup('dimmer', [{ node: 'a' }, { node: 'b' }], { setupMembers: twoLights })
  gx().gxSetValue('SwitchableOutput/output_1/Dimming', 'd', 40)
  expect(lights.a.commands.at(-1).cmd).toEqual({ brightness: 40 })
  master.stop(); members.close(); await device.close(true)

  lights = await setup('rgb', [{ node: 'a', part: 'rgb' }], { setupMembers: twoLights })
  gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [240, 80, 50, 0, 0])
  expect(lights.a.commands.at(-1)).toEqual({ cmd: { hue: 240, saturation: 80 }, part: 'rgb' })
  gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [240, 80, 70, 0, 0])
  expect(lights.a.commands.at(-1).cmd).toEqual({ brightness: 70 })
  master.stop(); members.close(); await device.close(true)

  lights = await setup('cct', [{ node: 'b', part: 'white' }], { setupMembers: twoLights })
  gx().gxSetValue('SwitchableOutput/output_1/LightControls', 'ai', [0, 0, 50, 0, 5000])
  expect(lights.b.commands.at(-1)).toEqual({ cmd: { kelvin: 5000 }, part: 'white' })
})

test('GX shows the first lit member and holds back updates while settling', async () => {
  const { a, b } = await setup('dimmer', [{ node: 'a' }, { node: 'b' }], { setupMembers: twoLights, settleMs: 100 })
  b.external('rgb', { on: true, brightness: 80 })
  await sleep(10)
  expect(device.get('output_1', 'Dimming')).toBe(80)
  gx().gxSetValue('SwitchableOutput/output_1/Dimming', 'd', 20)
  a.external('rgb', { brightness: 99 }) // stale echo during the drag
  await sleep(30)
  expect(device.get('output_1', 'Dimming')).toBe(20)
  await sleep(120)
  expect(device.get('output_1', 'Dimming')).toBe(20) // b (first lit) is at 20 now
})

test('members that start later, go missing, or are offline', async () => {
  await setup('toggle', [{ node: 'a' }, { node: 'late' }])
  expect(device.get('output_1', 'Status')).toBe(0x08) // no member yet → fault
  const late = fakeLight(registry, 'late', 'Late')
  late.external('rgb', { on: true })
  await sleep(10)
  expect(device.get('output_1', 'State')).toBe(1)
  expect(device.get('output_1', 'Status')).toBe(0x09)
  expect(outputs.at(-1).info).toEqual({ total: 2, missing: 1, lit: 1 })
  late.online = false
  registry.notify('late')
  await sleep(10)
  expect(device.get('output_1', 'Status')).toBe(0x08)
  registry.unregister('late')
  await sleep(10)
  expect(outputs.at(-1).info.missing).toBe(2)
})

test('node input', async () => {
  const { a, b } = await setup('rgb', [{ node: 'a' }, { node: 'b' }], { setupMembers: twoLights })
  master.handleInput('toggle')
  expect(a.parts.rgb.on).toBe(true)
  await sleep(10)
  master.handleInput('toggle')
  expect(b.parts.white.on).toBe(false)
  master.handleInput({ on: true, color: '#00ff00', brightness: 30 })
  expect(a.commands.at(-1).cmd).toEqual({ on: true, brightness: 30, hue: 120, saturation: 100 })
  expect(() => master.handleInput('maybe')).toThrow()
  expect(() => master.handleInput({ brightness: 'lots' })).toThrow(/number/)
})
