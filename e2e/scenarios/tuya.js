/**
 * Tuya over real D-Bus: an RGB + white master ("Cabin", two GX switches) over a light behind a
 * Tuya Switch node plus two lights straight from the account, and a second master that shares one
 * of those lights. Checks one connection per light, part-by-part control, no status churn, and
 * that the GX sees complete devices.
 */
const { waitFor, sleep } = require('../lib/harness')
const t = require('../lib/tuya-setup')

module.exports = async function (h, check) {
  const lights = await t.startLights()
  try {
    const { table, helm, salon, outlet } = lights
    await h.deploy([
      t.tab,
      t.accountNode(),
      t.switchNode('lTable', table),
      t.switchNode('lOutlet', outlet, { profile: 'switch-plug', outputs: 1, wires: [[]] }),
      t.masterNode('m1', 'Cabin', [
        { node: 'lTable', part: 'both' },
        t.accountRow(helm, { profile: 'dual-rgb-white-51', profileManual: true }),
        t.accountRow(salon, { profile: 'standard-light', profileManual: true })
      ], { layout: 'split', outputs: 2, wires: [['dbgRgb'], ['dbgWhite']] }),
      t.masterNode('m2', 'Helm white', [
        t.accountRow(helm, { profile: 'dual-rgb-white-51', profileManual: true, part: 'white' }),
        { node: 'lOutlet', part: 'both' }
      ]),
      t.debugNode('dbgRgb', 'CABIN-RGB'),
      t.debugNode('dbgWhite', 'CABIN-WHITE')
    ])
    const gx = h.gx()
    const all = [table, helm, salon, outlet]
    await waitFor(async () => (await gx.services()).length === 4, { what: '4 switch services' })
    await waitFor(() => all.every(l => l.connections), { what: 'the devices to be connected' })
    await sleep(1500)

    check('the GX reads a complete device the moment each service appears',
      h.appeared.length === 4 && h.appeared.every(a => a.ok && a.items >= 15), h.appeared)
    check('one connection per device (Above Helm is shared by both masters)',
      all.every(l => l.connections === 1 && l.sockets.size === 1), all.map(l => l.connections))

    // the smart plug
    check('outlet: one on/off switch on the GX', (await gx.get('lOutlet', '/SwitchableOutput/output_1/Settings/Type')) === 1 &&
      (await gx.get('lOutlet', '/SwitchableOutput/output_1/Settings/CustomName')) === 'Shore outlet' &&
      (await gx.get('lOutlet', '/SwitchableOutput/output_1/State')) === 0)
    await gx.set('lOutlet', '/SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => outlet.dps['1'] === true, { what: 'the outlet on' })
    check('outlet: GX on switches it on, other settings untouched', outlet.dps['38'] === 'on' && outlet.dps['40'] === false && outlet.received.every(r => Object.keys(r).join() === '1'), outlet.received)
    outlet.externalChange({ 1: false })
    await waitFor(async () => (await gx.get('lOutlet', '/SwitchableOutput/output_1/State')) === 0, { what: 'the GX to follow the outlet' })
    check('outlet: switched off from the app shows on the GX', true)
    check('Cabin has an RGB and a white switch', (await gx.get('m1', '/SwitchableOutput/output_1/Settings/Type')) === 11 &&
      (await gx.get('m1', '/SwitchableOutput/output_2/Settings/Type')) === 12 &&
      (await gx.get('m1', '/SwitchableOutput/output_2/Settings/CustomName')) === 'Cabin white')

    await gx.set('m1', '/SwitchableOutput/output_2/State', 'i', 1)
    await waitFor(() => t.mix(helm).mode === 5 && salon.dps['21'] === 'white', { what: 'white parts on' })
    check('Cabin white on: white parts on, Above Helm keeps its real colour (no defaults)',
      t.mix(helm).hue === 30 && t.mix(helm).rgbBri === 700 && t.mix(helm).whiteBri === 50 && t.mix(table).mode === 7, t.mix(helm))

    await gx.set('m1', '/SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => t.mix(helm).mode === 7 && salon.dps['21'] === 'colour', { what: 'RGB parts on' })
    await gx.set('m1', '/SwitchableOutput/output_1/LightControls', 'ai', [240, 100, 60, 0, 0])
    await waitFor(() => t.mix(helm).hue === 240 && t.mix(table).hue === 240, { what: 'the RGB colour' })
    check('Cabin RGB colour reaches the RGB parts only', t.mix(helm).whiteBri === 50 && t.mix(table).whiteBri === 300, [t.mix(helm), t.mix(table)])

    // 4350 K = temperature 500 on these lights (the GX showed 6500 K, so brightness and temperature both change)
    await gx.set('m1', '/SwitchableOutput/output_2/LightControls', 'ai', [0, 0, 80, 0, 4350])
    await waitFor(() => t.mix(helm).whiteBri === 800 && t.mix(helm).temp === 500 && salon.dps['22'] === 800 && salon.dps['23'] === 500, { what: 'the white CCT' })
    check('Cabin white CCT reaches the white parts only', t.mix(helm).rgbBri === 600 && t.mix(table).temp === 500, t.mix(helm))

    await gx.set('m2', '/SwitchableOutput/output_1/State', 'i', 1)
    await waitFor(() => outlet.dps['1'] === true, { what: 'the outlet on through the master' })
    check('a master switches the outlet together with a light', t.mix(helm).mode === 7, t.mix(helm))
    await gx.set('m2', '/SwitchableOutput/output_1/State', 'i', 0)
    await waitFor(() => t.mix(helm).mode === 6 && outlet.dps['1'] === false, { what: "Above Helm's white part and the outlet off" })
    await sleep(1000)
    check('the second master switches Above Helm\'s white part over the shared connection',
      helm.connections === 1, helm.connections)
    check('Cabin white stays on while Above Table\'s white part is on', (await gx.get('m1', '/SwitchableOutput/output_2/State')) === 1)

    const outputs = () => h.logCount(/\[debug:CABIN-/)
    const before = outputs()
    await sleep(5000)
    check('no master messages while nothing changes', outputs() === before, outputs() - before)
    check('still one connection per device', all.every(l => l.connections === 1), all.map(l => l.connections))
    check('no local key in the Node-RED log', !h.log.some(l => Object.values(t.LIGHTS).some(d => l.includes(d.key))))
  } finally {
    await lights.close()
  }
}
