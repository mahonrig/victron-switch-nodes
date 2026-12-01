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
    const { table, helm, salon } = lights
    await h.deploy([
      t.tab,
      t.accountNode(),
      t.switchNode('lTable', table),
      t.masterNode('m1', 'Cabin', [
        { node: 'lTable', part: 'both' },
        t.accountRow(helm, { profile: 'dual-rgb-white-51', profileManual: true }),
        t.accountRow(salon, { profile: 'standard-light', profileManual: true })
      ], { layout: 'split', outputs: 2, wires: [['dbgRgb'], ['dbgWhite']] }),
      t.masterNode('m2', 'Helm white', [t.accountRow(helm, { profile: 'dual-rgb-white-51', profileManual: true, part: 'white' })]),
      t.debugNode('dbgRgb', 'CABIN-RGB'),
      t.debugNode('dbgWhite', 'CABIN-WHITE')
    ])
    const gx = h.gx()
    await waitFor(async () => (await gx.services()).length === 3, { what: '3 switch services' })
    await waitFor(() => Object.values(lights).filter(l => l.connections).length === 3, { what: 'the lights to be connected' })
    await sleep(1500)

    check('the GX reads a complete device the moment each service appears',
      h.appeared.length === 3 && h.appeared.every(a => a.ok && a.items >= 15), h.appeared)
    check('one connection per light (Above Helm is shared by both masters)',
      [table, helm, salon].every(l => l.connections === 1 && l.sockets.size === 1), [table, helm, salon].map(l => l.connections))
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

    await gx.set('m2', '/SwitchableOutput/output_1/State', 'i', 0)
    await waitFor(() => t.mix(helm).mode === 6, { what: "Above Helm's white part off" })
    await sleep(1000)
    check('the second master switches Above Helm\'s white part over the shared connection',
      helm.connections === 1, helm.connections)
    check('Cabin white stays on while Above Table\'s white part is on', (await gx.get('m1', '/SwitchableOutput/output_2/State')) === 1)

    const outputs = () => h.logCount(/\[debug:CABIN-/)
    const before = outputs()
    await sleep(5000)
    check('no master messages while nothing changes', outputs() === before, outputs() - before)
    check('still one connection per light', [table, helm, salon].every(l => l.connections === 1), [table, helm, salon].map(l => l.connections))
    check('no local key in the Node-RED log', !h.log.some(l => Object.values(t.LIGHTS).some(d => l.includes(d.key))))
  } finally {
    await lights.close()
  }
}
