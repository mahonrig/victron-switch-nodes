/**
 * Builds the D-Bus property declarations (ifaceDesc.properties) and initial values (iface)
 * for a switch device with one or more SwitchableOutput/<key> outputs.
 *
 * Generalised from createSwitchProperties in node-red-contrib-victron
 * src/services/virtual-switch.js (MIT, Victron Energy BV), which only supports output_1.
 */
const { SWITCH_TYPE, SWITCH_TYPE_NAMES, LIGHT_TYPES, STATUS_BIT_NAMES } = require('./constants')

const LIGHT_TYPE_BITMASK_NAMES = {
  [SWITCH_TYPE.RGB_COLOR_WHEEL]: 'RGB wheel',
  [SWITCH_TYPE.CCT_WHEEL]: 'CCT wheel',
  [SWITCH_TYPE.RGB_WHITE_DIMMER]: 'RGB+W dimmer'
}

function statusFormat (v) {
  if (v == null || v === 0) return 'Off'
  if (v === 0x09) return 'On'
  return STATUS_BIT_NAMES.filter((_, i) => v & (1 << i)).join(', ') || String(v)
}

function showUiFormat (v) {
  if (v === 0) return 'Hidden'
  const parts = []
  if (v & 0b001) parts.push('All UIs')
  if (v & 0b010) parts.push('Local UI')
  if (v & 0b100) parts.push('Remote UIs')
  return parts.length ? parts.join(' + ') : 'Hidden'
}

const OUTPUT_KEY_RE = /^[A-Za-z0-9_]+$/

/**
 * Normalise and validate an output definition.
 * @param {object} output { key, type, customName, group, showUi, validTypes, labels, min, max, step, unit,
 *   measurement } (measurement: temperature setpoint outputs also publish a Measurement in °C)
 */
function normaliseOutput (output) {
  if (!output || !OUTPUT_KEY_RE.test(output.key || '')) {
    throw new Error(`Invalid output key: ${output && output.key}`)
  }
  const type = Number(output.type ?? SWITCH_TYPE.TOGGLE)
  if (SWITCH_TYPE_NAMES[type] === undefined) {
    throw new Error(`Unsupported switch type ${type} for ${output.key}`)
  }
  let validTypes = Array.isArray(output.validTypes) && output.validTypes.length ? output.validTypes.map(Number) : [type]
  if (!validTypes.includes(type)) validTypes = [type, ...validTypes]
  return {
    key: output.key,
    type,
    customName: output.customName || '',
    group: output.group || '',
    showUi: Number(output.showUi ?? 1),
    validTypes,
    labels: Array.isArray(output.labels) ? output.labels.map(String) : [],
    min: output.min,
    max: output.max,
    step: output.step,
    unit: output.unit || '',
    measurement: !!output.measurement
  }
}

/** 'SwitchableOutput/output_1/State' */
function outputPath (key, prop) {
  return `SwitchableOutput/${key}/${prop}`
}

/** 'SwitchableOutput/output_1/State' → { key: 'output_1', prop: 'State' } */
function parseOutputPath (path) {
  const m = /^\/?SwitchableOutput\/([^/]+)\/(.+)$/.exec(path)
  return m ? { key: m[1], prop: m[2] } : null
}

function addOutputProperties (output, ifaceDesc, iface) {
  const o = normaliseOutput(output)
  const p = (prop) => outputPath(o.key, prop)
  const declare = (prop, desc, value) => {
    ifaceDesc.properties[p(prop)] = desc
    iface[p(prop)] = value
  }

  declare('State', { type: 'i', format: v => ({ 0: 'Off', 1: 'On' }[v] || 'unknown'), persist: true }, 0)
  declare('Status', { type: 'i', format: statusFormat }, 0)
  declare('Name', { type: 's' }, SWITCH_TYPE_NAMES[o.type])
  declare('Settings/Group', { type: 's' }, o.group)
  declare('Settings/CustomName', { type: 's' }, o.customName)
  declare('Settings/Type', { type: 'i', format: v => SWITCH_TYPE_NAMES[v] || 'unknown', persist: true }, o.type)
  declare('Settings/ShowUIControl', { type: 'i', min: 0, max: 6, format: showUiFormat }, o.showUi)
  // 0 = names/groups are read-only in the GX UI; they are owned by the Node-RED flow
  declare('Settings/Adjustable', { type: 'i', format: v => v === 0 ? 'Read-only' : 'Writable' }, 0)

  let validTypes = 0
  for (const t of o.validTypes) validTypes |= (1 << t)
  declare('Settings/ValidTypes', {
    type: 'i',
    format: v => Object.entries(LIGHT_TYPE_BITMASK_NAMES)
      .filter(([bit]) => v & (1 << bit)).map(([, n]) => n).join(', ') || String(v)
  }, validTypes)

  if (o.type === SWITCH_TYPE.DIMMABLE) {
    declare('Dimming', { type: 'd', min: 0, max: 100, format: v => v != null ? v.toFixed(1) + '%' : '', persist: true }, 0)
  }

  if (o.type === SWITCH_TYPE.BASIC_SLIDER) {
    const min = Number(o.min ?? 0)
    const max = Number(o.max ?? 100)
    declare('Dimming', { type: 'd', min, max, format: v => v != null ? v.toFixed(1) : '', persist: true }, min)
    declare('Settings/DimmingMin', { type: 'd' }, min)
    declare('Settings/DimmingMax', { type: 'd' }, max)
    declare('Settings/StepSize', { type: 'd' }, 1)
    declare('Settings/Unit', { type: 's' }, o.unit)
  }

  if (o.type === SWITCH_TYPE.TEMPERATURE_SETPOINT) {
    // The GX shows a setpoint slider (Dimming, °C) and, when present, the measured temperature
    // beside it. It has no on/off control: State stays unused.
    const min = Number(o.min ?? 5)
    const max = Number(o.max ?? 35)
    const step = Number(o.step ?? 0.5)
    declare('Dimming', { type: 'd', min, max, format: v => v != null ? v.toFixed(1) + '°C' : '', persist: true }, min)
    declare('Settings/DimmingMin', { type: 'd' }, min)
    declare('Settings/DimmingMax', { type: 'd' }, max)
    declare('Settings/StepSize', { type: 'd' }, step)
    if (o.measurement) declare('Measurement', { type: 'd', format: v => v != null ? v.toFixed(1) + '°C' : '' }, null)
  }

  if (o.type === SWITCH_TYPE.DROPDOWN) {
    const labelsKey = p('Settings/Labels')
    declare('Dimming', {
      type: 'i',
      min: 0,
      format: v => (iface[labelsKey] || [])[v] ?? String(v ?? ''),
      persist: true
    }, 0)
    declare('Settings/Labels', { type: 'as', format: v => JSON.stringify(v || []), persist: true }, o.labels)
  }

  if (LIGHT_TYPES.includes(o.type)) {
    // [Hue 0-360, Saturation 0-100, Brightness 0-100, White 0-100, ColorTemperature 0-6500K]
    declare('LightControls', {
      type: 'ai',
      format: v => Array.isArray(v) && v.length >= 5
        ? `H:${v[0]}° S:${v[1]}% B:${v[2]}% W:${v[3]}% CT:${v[4]}K`
        : String(v ?? ''),
      persist: true
    }, [0, 0, 0, 0, 0])
  }

  return o
}

/**
 * @param {object} opts { customName, serial, outputs: [...] }
 * @param {string} interfaceName D-Bus service/interface name
 * @returns {{ ifaceDesc, iface, outputs }}
 */
function buildSwitchInterface (opts, interfaceName) {
  if (!Array.isArray(opts.outputs) || opts.outputs.length === 0) {
    throw new Error('At least one output is required')
  }
  const keys = new Set()
  const ifaceDesc = { name: interfaceName, methods: {}, properties: {}, signals: {} }
  const iface = {}

  ifaceDesc.properties.CustomName = { type: 's', persist: true }
  iface.CustomName = opts.customName || 'Virtual switch'
  ifaceDesc.properties.State = { type: 'i' }
  iface.State = 0x100 // module state: connected
  ifaceDesc.properties.DeviceInstance = { type: 'i' }
  iface.DeviceInstance = 0
  ifaceDesc.properties.Serial = { type: 's' }
  iface.Serial = opts.serial || '-'

  const outputs = opts.outputs.map(output => {
    if (keys.has(output.key)) throw new Error(`Duplicate output key: ${output.key}`)
    keys.add(output.key)
    return addOutputProperties(output, ifaceDesc, iface)
  })

  return { ifaceDesc, iface, outputs }
}

module.exports = { buildSwitchInterface, outputPath, parseOutputPath, normaliseOutput, statusFormat }
