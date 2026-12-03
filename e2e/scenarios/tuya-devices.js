/**
 * Tuya profiles built from published layouts, over real D-Bus: an energy-monitoring plug, a dimmer
 * and a half-degree thermostat, each behind a Tuya Switch node. Checks the GX switch types, both
 * directions of control, the setpoint scaling and the plug's periodic readings.
 */
const { waitFor, sleep } = require('../lib/harness')
const t = require('../lib/tuya-setup')

module.exports = async function (h, check) {
  const devices = await t.startLights()
  try {
    const { heatplug, dimmer, thermo } = devices
    await h.deploy([
      t.tab,
      t.accountNode(),
      t.switchNode('dPlug', heatplug, { profile: 'switch-plug', outputs: 1, pollSeconds: 2, wires: [['dbgPlug']] }),
      t.switchNode('dDim', dimmer, { profile: 'dimmer', outputs: 1, wires: [[]] }),
      t.switchNode('dHeat', thermo, { profile: 'thermostat', outputs: 1, tempScale: '2', setpointMin: 5, setpointMax: 30, wires: [['dbgHeat']] }),
      t.debugNode('dbgPlug', 'HEATPLUG'),
      t.debugNode('dbgHeat', 'HEAT')
    ])
    const gx = h.gx()
    const all = [heatplug, dimmer, thermo]
    await waitFor(async () => (await gx.services()).length === 3, { what: '3 switch services' })
    await waitFor(() => all.every(d => d.connections), { what: 'the devices to be connected' })
    await sleep(1500)
    const get = (id, path) => gx.get(id, path)
    const logText = () => h.log.join('\n')

    check('the GX reads a complete device the moment each service appears',
      h.appeared.length === 3 && h.appeared.every(a => a.ok && a.items >= 12), h.appeared)

    // energy plug
    check('energy plug: one on/off switch, on', (await get('dPlug', '/SwitchableOutput/output_1/Settings/Type')) === 1 &&
      (await get('dPlug', '/SwitchableOutput/output_1/State')) === 1)
    let plugOut = await gxNone(get, 'dPlug', '/SwitchableOutput/output_2/State')
    check('energy plug: its readings are not sockets (no second output)', plugOut, plugOut)
    await waitFor(() => /power: 1503\.7/.test(logText()), { what: 'the plug readings on the output' })
    check('energy plug: power, voltage, current and energy on the output',
      /voltage: 120\.3/.test(logText()) && /current: 6\.312/.test(logText()) && /energy: 0\.005/.test(logText()))
    heatplug.dps['19'] = 0 // changes without the plug telling anyone: only the poll finds out
    await waitFor(() => heatplug.refreshRequests.some(r => ['17', '18', '19', '20'].every(k => r.map(String).includes(k))), { what: 'the plug to be asked for its readings' })
    await waitFor(() => /power: 0\b/.test(logText()), { timeout: 8000, what: 'the polled power reading' })
    check('energy plug: asked for its readings every few seconds, and the new power shows', true)
    await gx.set('dPlug', '/SwitchableOutput/output_1/State', 'i', 0)
    await waitFor(() => heatplug.dps['1'] === false, { what: 'the plug off' })
    plugOut = heatplug.received.every(r => Object.keys(r).join() === '1')
    check('energy plug: GX off switches only DP 1', plugOut, heatplug.received)

    // dimmer
    check('dimmer: one dimmable switch at 50 %', (await get('dDim', '/SwitchableOutput/output_1/Settings/Type')) === 2 &&
      (await get('dDim', '/SwitchableOutput/output_1/Dimming')) === 50 && (await get('dDim', '/SwitchableOutput/output_1/State')) === 1)
    await gx.set('dDim', '/SwitchableOutput/output_1/Dimming', 'd', 75)
    await waitFor(() => dimmer.dps['2'] === 750, { what: 'the dimmer at 750' })
    check('dimmer: the GX slider sets DP 2 (75 % = 750)', dimmer.dps['3'] === 10 && dimmer.dps['4'] === 'led')
    dimmer.externalChange({ 1: false, 2: 300 })
    await waitFor(async () => (await get('dDim', '/SwitchableOutput/output_1/State')) === 0 && (await get('dDim', '/SwitchableOutput/output_1/Dimming')) === 30, { what: 'the GX to follow the dimmer' })
    check('dimmer: a change at the wall shows on the GX', true)

    // thermostat (half degrees)
    check('thermostat: on/off switch + temperature setpoint', (await get('dHeat', '/SwitchableOutput/output_1/Settings/Type')) === 1 &&
      (await get('dHeat', '/SwitchableOutput/output_2/Settings/Type')) === 3 &&
      (await get('dHeat', '/SwitchableOutput/output_2/Settings/CustomName')) === 'Cabin heat setpoint')
    const sp = { set: await get('dHeat', '/SwitchableOutput/output_2/Dimming'), measured: await get('dHeat', '/SwitchableOutput/output_2/Measurement'), max: await get('dHeat', '/SwitchableOutput/output_2/Settings/DimmingMax'), step: await get('dHeat', '/SwitchableOutput/output_2/Settings/StepSize') }
    check('thermostat: device 42 / 39 shows as 21 °C set, 19.5 °C measured, range to 30 in 0.5 steps', sp.set === 21 && sp.measured === 19.5 && sp.max === 30 && sp.step === 0.5, sp)
    await gx.set('dHeat', '/SwitchableOutput/output_2/Dimming', 'd', 22.5)
    await waitFor(() => thermo.dps['2'] === 45, { what: 'the setpoint 45' })
    check('thermostat: a 22.5 °C setpoint on the GX is 45 on the device', thermo.dps['1'] === false, thermo.received)
    await gx.set('dHeat', '/SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => thermo.dps['1'] === true, { what: 'the heater on' })
    thermo.externalChange({ 3: 41 })
    await waitFor(async () => (await get('dHeat', '/SwitchableOutput/output_2/Measurement')) === 20.5, { what: 'the new room temperature' })
    check('thermostat: power from the GX, room temperature follows the device', /setpoint: 22\.5/.test(logText()) && /temperature: 20\.5/.test(logText()))
    check('still one connection per device', all.every(d => d.connections === 1), all.map(d => d.connections))
  } finally {
    await devices.close()
  }
}

/** true when the path doesn't exist on the service. */
async function gxNone (get, id, path) {
  try {
    await get(id, path)
    return false
  } catch (e) {
    return true
  }
}
