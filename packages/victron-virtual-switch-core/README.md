# @offgridgalaxy/victron-virtual-switch-core

A library for Node-RED node packages that publish a smart device as a **Victron Venus OS switch
device**. It is not a Node-RED node itself. It handles the Venus side, so a device package
(WLED, Tuya, …) only has to map device state to switch values.

It does the following:

- Registers `com.victronenergy.switch.vsw_<node id>` on D-Bus. This uses the system bus on a GX,
  or `NODE_RED_DBUS_ADDRESS=host:port` over TCP.
- Supports **several outputs per device** (`SwitchableOutput/output_1`, `output_2`, …), using the
  toggle, dimmable, temperature setpoint, dropdown, slider and RGB/CCT/RGBW switch types.
- Reconnects to D-Bus and retries while localsettings is starting up.
- Saves state across restarts (`<userDir>/.victron-switch-core`).
- Suppresses echoes: device-side writes via `set()` never come back as `userChange`.
- Removes orphaned `vsw_*` settings left by deleted nodes. It never touches node-red-contrib-victron's
  `virtual_*` devices.

The D-Bus handling is adapted from
[node-red-contrib-victron](https://github.com/victronenergy/node-red-contrib-victron) (MIT) and
uses its libraries, `dbus-victron-virtual` and `dbus-native-victron`.

## API

```js
const { createSwitchDevice, SWITCH_TYPE, SWITCH_STATUS, color } = require('@offgridgalaxy/victron-virtual-switch-core')

const device = createSwitchDevice(RED, {
  id: node.id,                    // stable id, normally the Node-RED node id
  customName: 'Galley table',
  serial: '192.168.1.50',
  outputs: [
    { key: 'output_1', type: SWITCH_TYPE.RGB_COLOR_WHEEL, customName: 'Galley RGB', group: 'Lighting' },
    { key: 'output_2', type: SWITCH_TYPE.CCT_WHEEL, customName: 'Galley white', group: 'Lighting' },
    { key: 'output_3', type: SWITCH_TYPE.DROPDOWN, labels: ['A', 'B'], customName: 'Scene' }
  ]
})

device.on('registered', ({ deviceInstance }) => {})
device.on('disconnected', () => {})
device.on('error', err => {})

// GX / VRM user changed something → send it to the device
device.on('userChange', (outputKey, changes) => {
  // e.g. ('output_1', { State: 1 }) or ('output_1', { LightControls: [h, s, b, w, ct] })
})

// device reported new state → show it on the GX (no userChange is emitted)
device.set('output_1', { State: 1, LightControls: [120, 100, 80, 0, 0] })
device.setLabels('output_3', ['A', 'B', 'C'])
device.setOnline('output_1', false)   // Status = output fault
device.get('output_1', 'State')

node.on('close', (removed, done) => device.close(removed).then(done))
```

`LightControls` is `[Hue 0-360, Saturation 0-100, Brightness 0-100, White 0-100, ColorTemperature 0-6500 K]`.
All values must be integers. `color.hsbToRgb` and `color.rgbToHsb` convert to and from RGB.

## Testing without a GX

`test/fake-bus.js` is an in-memory D-Bus that the real `dbus-victron-virtual` runs on.
`gxSetValue(path, type, value)` simulates a write from the GX GUI.

---

Not affiliated with or endorsed by Victron Energy. Victron, Venus OS and GX are trademarks of Victron Energy BV.
