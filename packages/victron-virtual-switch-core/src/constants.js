/**
 * Venus OS switch constants.
 * Adapted from node-red-contrib-victron src/nodes/victron-virtual-constants.js (MIT, Victron Energy BV).
 */

const SWITCH_TYPE = {
  MOMENTARY: 0,
  TOGGLE: 1,
  DIMMABLE: 2,
  TEMPERATURE_SETPOINT: 3,
  DROPDOWN: 6,
  BASIC_SLIDER: 7,
  RGB_COLOR_WHEEL: 11,
  CCT_WHEEL: 12,
  RGB_WHITE_DIMMER: 13
}

const SWITCH_TYPE_NAMES = {
  [SWITCH_TYPE.MOMENTARY]: 'Momentary',
  [SWITCH_TYPE.TOGGLE]: 'Toggle',
  [SWITCH_TYPE.DIMMABLE]: 'Dimmable',
  [SWITCH_TYPE.TEMPERATURE_SETPOINT]: 'Temperature setpoint',
  [SWITCH_TYPE.DROPDOWN]: 'Dropdown',
  [SWITCH_TYPE.BASIC_SLIDER]: 'Basic slider',
  [SWITCH_TYPE.RGB_COLOR_WHEEL]: 'RGB control',
  [SWITCH_TYPE.CCT_WHEEL]: 'RGB control',
  [SWITCH_TYPE.RGB_WHITE_DIMMER]: 'RGB control'
}

const LIGHT_TYPES = [SWITCH_TYPE.RGB_COLOR_WHEEL, SWITCH_TYPE.CCT_WHEEL, SWITCH_TYPE.RGB_WHITE_DIMMER]

/**
 * SwitchableOutput/x/Status values, see Venus OS dbus documentation.
 * 0x00 is Off and 0x09 is On; the other values are fault bits.
 */
const SWITCH_STATUS = {
  OFF: 0x00,
  POWERED: 0x01,
  TRIPPED: 0x02,
  OVER_TEMPERATURE: 0x04,
  OUTPUT_FAULT: 0x08,
  ON: 0x09,
  SHORT_FAULT: 0x10,
  DISABLED: 0x20,
  BYPASSED: 0x40,
  EXTERNAL_CONTROL: 0x80
}

const STATUS_BIT_NAMES = [
  'Powered', 'Tripped', 'Over temperature', 'Output fault',
  'Short fault', 'Disabled', 'Bypassed', 'Ext. control'
]

/** Prefix for our service names and settings entries. Distinct from node-red-contrib-victron's
 * 'virtual_' and 'vindic_' so neither package's cleanup removes the other's devices. */
const DEVICE_PREFIX = 'vsw_'

module.exports = {
  SWITCH_TYPE,
  SWITCH_TYPE_NAMES,
  LIGHT_TYPES,
  SWITCH_STATUS,
  STATUS_BIT_NAMES,
  DEVICE_PREFIX
}
