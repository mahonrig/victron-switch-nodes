/**
 * WLED over real D-Bus: a WLED Switch node against a fake WLED (HTTP + WebSocket). Checks the GX
 * device, both sync directions, presets and the off/on preset memory.
 */
const path = require('path')
const { waitFor, sleep, REPO } = require('../lib/harness')

const { createFakeWled } = require(path.join(REPO, 'packages', 'node-red-contrib-victron-wled', 'test', 'fake-wled'))

module.exports = async function (h, check) {
  const wled = await createFakeWled().listen()
  try {
    await h.deploy([
      { id: 'f1', type: 'tab', label: 'e2e' },
      { id: 'w1', type: 'victron-wled', z: 'f1', name: 'Exterior', address: wled.host, group: 'Lighting', lightName: 'Exterior LED', lightType: 'auto', presets: true, presetName: 'Exterior Effect', showUi: 1, x: 300, y: 100, wires: [[]] }
    ])
    const gx = h.gx()
    await waitFor(async () => (await gx.services()).length === 1, { what: 'the WLED switch service' })
    await waitFor(async () => (await gx.get('w1', '/SwitchableOutput/output_2/Settings/Labels')).length === 3, { what: 'the preset labels' })

    check('the GX reads a complete device the moment it appears', h.appeared.length === 1 && h.appeared[0].ok && h.appeared[0].items >= 20, h.appeared)
    check('light and preset dropdown with the WLED presets',
      (await gx.get('w1', '/SwitchableOutput/output_1/Settings/CustomName')) === 'Exterior LED' &&
      JSON.stringify(await gx.get('w1', '/SwitchableOutput/output_2/Settings/Labels')) === JSON.stringify(['Solid', 'Aurora', 'Porch']))
    check('RGB strip detected', (await gx.get('w1', '/SwitchableOutput/output_1/Settings/Type')) === 11)

    await gx.set('w1', '/SwitchableOutput/output_1/State', 'i', 1)
    await gx.set('w1', '/SwitchableOutput/output_1/LightControls', 'ai', [120, 100, 80, 0, 0])
    await waitFor(() => wled.state.on && wled.state.bri === 204 && wled.state.seg[0].col[0][1] === 255, { what: 'WLED to follow the GX' })
    check('GX on + colour reach WLED', true)

    wled.externalChange({ bri: 255, seg: { col: [[0, 0, 255]], fx: 0 } })
    await waitFor(async () => JSON.stringify(await gx.get('w1', '/SwitchableOutput/output_1/LightControls')) === '[240,100,100,0,0]', { what: 'the GX to follow WLED' })
    check('a change in the WLED app reaches the GX', true)

    await gx.set('w1', '/SwitchableOutput/output_2/Dimming', 'i', 1)
    await waitFor(() => wled.state.ps === 1, { what: 'the preset' })
    await gx.set('w1', '/SwitchableOutput/output_1/State', 'i', 0)
    await waitFor(() => wled.state.on === false, { what: 'WLED off' })
    await sleep(1000)
    check('the preset stays selected after switching off', (await gx.get('w1', '/SwitchableOutput/output_2/Dimming')) === 1)
  } finally {
    await wled.close()
  }
}
