/**
 * Fake Tuya lights and flow builders shared by the Tuya scenarios. The lights speak protocol 3.5
 * and accept one local connection, like the real ones:
 *   Above Table  RGB + white light, behind a Tuya Switch node
 *   Above Helm   RGB + white light from the account; leaves DP 51 out of its query reply
 *   Salon        standard light from the account
 *   Shore outlet smart plug with the DPs of the real outlet (1, 9, 38, 40, 43; 41/42 in the cloud list)
 * and devices built from make-all/tuya-local's published layouts (no real one tested yet):
 *   Heater plug  energy-monitoring plug, v2 layout (DPs 17-20), 1503.7 W
 *   Saloon dim   wall dimmer (category tgq), DP 2 brightness 10-1000
 *   Cabin heat   thermostat (category wk) in half degrees, like the Beca BHT-002: 21 °C is 42
 */
const path = require('path')
const { REPO } = require('./harness')

const TUYA = path.join(REPO, 'packages', 'node-red-contrib-victron-tuya')
const { createFakeTuyaDevice } = require(path.join(TUYA, 'test', 'fake-tuya-device'))
const dual = require(path.join(TUYA, 'lib', 'profiles', 'dual-rgb-white-51'))

const LIGHTS = {
  table: { id: 'devTABLExxxxxxxxxxxxxx', name: 'Above Table', key: 'aaaaaaaaaaaaaaaa', category: 'xdd', dpIds: ['20', '51'], dps: { 20: true, 51: dual.encode51({ mode: 7, hue: 120, sat: 1000, rgbBri: 500, whiteBri: 300, temp: 1000 }) } },
  helm: { id: 'devHELMxxxxxxxxxxxxxxx', name: 'Above Helm', key: 'bbbbbbbbbbbbbbbb', category: 'xdd', dpIds: ['20', '51'], dps: { 20: false, 51: dual.encode51({ mode: 4, hue: 30, sat: 800, rgbBri: 700, whiteBri: 50, temp: 0 }) }, queryOmits: ['51'] },
  salon: { id: 'devSALONxxxxxxxxxxxxxx', name: 'Salon', key: 'cccccccccccccccc', category: 'dj', dpIds: ['20', '21', '22', '23', '24'], dps: { 20: true, 21: 'colour', 22: 500, 23: 0, 24: '00f003e801f4' } },
  outlet: { id: 'devOUTLETxxxxxxxxxxxxx', name: 'Shore outlet', key: 'dddddddddddddddd', category: 'cz', dpIds: ['1', '9', '38', '40', '41', '42', '43'], dps: { 1: false, 9: 0, 38: 'on', 40: false, 43: '' } },
  heatplug: { id: 'devHEATPLUGxxxxxxxxxxx', name: 'Heater plug', key: 'eeeeeeeeeeeeeeee', category: 'cz', dpIds: ['1', '9', '17', '18', '19', '20', '21', '22', '23', '24', '25', '26'], dps: { 1: true, 9: 0, 17: 5, 18: 6312, 19: 15037, 20: 1203, 26: 0 } },
  dimmer: { id: 'devDIMMERxxxxxxxxxxxxx', name: 'Saloon dim', key: 'ffffffffffffffff', category: 'tgq', dpIds: ['1', '2', '3', '4', '5', '6'], dps: { 1: true, 2: 500, 3: 10, 4: 'led', 5: 1000, 6: 0 } },
  thermo: { id: 'devTHERMOxxxxxxxxxxxxx', name: 'Cabin heat', key: 'gggggggggggggggg', category: 'wk', dpIds: ['1', '2', '3', '4', '6'], dps: { 1: false, 2: 42, 3: 39, 4: '1', 6: false } }
}

async function startLights () {
  const lights = {}
  for (const [k, def] of Object.entries(LIGHTS)) {
    lights[k] = await createFakeTuyaDevice({ id: def.id, localKey: def.key, dps: def.dps, queryOmits: def.queryOmits || [] }).listen()
    lights[k].def = def
  }
  lights.close = () => Promise.all(Object.keys(LIGHTS).map(k => lights[k].close()))
  return lights
}

const mix = light => dual.decode51(light.dps['51'])

function accountNode (id = 'acct1') {
  const devices = Object.values(LIGHTS).map(d => ({ id: d.id, name: d.name, category: d.category, dpIds: d.dpIds }))
  const keys = Object.fromEntries(Object.values(LIGHTS).map(d => [d.id, d.key]))
  return { id, type: 'victron-tuya-account', name: 'Boat', devices: JSON.stringify(devices), fetchedAt: '2026-12-01T00:00:00Z', credentials: { keys: JSON.stringify(keys) } }
}

/** A Tuya Switch node for a light, taking its key from the account. */
function switchNode (id, light, extra = {}) {
  const d = light.def
  return {
    id,
    type: 'victron-tuya',
    z: 'f1',
    name: d.name,
    account: 'acct1',
    deviceId: d.id,
    ip: '127.0.0.1',
    port: light.port,
    version: 'auto',
    profile: 'dual-rgb-white-51',
    dpIds: d.dpIds.join(','),
    category: d.category,
    group: 'Lighting',
    showUi: 1,
    outputs: 2,
    x: 300,
    y: 80,
    wires: [[], []],
    ...extra
  }
}

/** A master row for a light taken straight from the account. */
function accountRow (light, extra = {}) {
  const d = light.def
  return { account: 'acct1', deviceId: d.id, name: d.name, ip: '127.0.0.1', port: light.port, version: 'auto', dpIds: d.dpIds, category: d.category, part: 'both', ...extra }
}

function masterNode (id, name, members, extra = {}) {
  return { id, type: 'victron-tuya-master', z: 'f1', name, layout: 'single', mode: 'toggle', members: JSON.stringify(members), group: 'Lighting', showUi: 1, outputs: 1, x: 500, y: 120, wires: [[]], ...extra }
}

function debugNode (id, name) {
  return { id, type: 'debug', z: 'f1', name, active: true, tosidebar: false, console: true, complete: 'true', targetType: 'full', x: 700, y: 120, wires: [] }
}

const tab = { id: 'f1', type: 'tab', label: 'e2e' }

module.exports = { LIGHTS, startLights, mix, accountNode, switchNode, accountRow, masterNode, debugNode, tab, dual }
