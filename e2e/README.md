# End-to-end tests

These tests run the nodes in a **real Node-RED** connected to a **real D-Bus**, with fake devices on your machine.
No GX, WLED or Tuya light is needed. They complement the unit and integration tests (`npm test` in the repo
root), which use an in-memory D-Bus.

| Scenario | What it checks |
|---|---|
| `wled` | WLED Switch against a fake WLED: the GX device and its presets, both sync directions, the preset kept after off/on |
| `tuya` | An RGB + white Tuya Master Switch over a light behind a Tuya Switch node plus two lights from the account, and a second master sharing one of them: one connection per light, part-by-part control, no status churn, no keys in the log |
| `tuya-devices` | An energy-monitoring plug, a dimmer and a half-degree thermostat (fakes built from published layouts): GX switch types, control both ways, setpoint scaling, the plug's polled readings on the node output |
| `editor` | The **Node-RED editor** in headless Chrome: master rows (detection, hand-picked types, parts, layouts, saving), the Tuya Switch node's account picker and Test, and the account's QR flow (Tuya's replies are faked in the browser, so no real login happens) |

Every scenario also checks that the GX reads a complete device the moment its D-Bus service appears.

## Setup (once)

You need Linux or WSL with:

- **Node.js 18 or newer**, plus `npm install` in the repo root
- **dbus-daemon** (`sudo apt install dbus` if `which dbus-daemon` finds nothing)
- for the `editor` scenario only: Chrome's system libraries
  ```
  sudo apt install libnss3 libnspr4 libasound2t64     # Ubuntu 24.04 / WSL; on older Ubuntu: libasound2
  ```

Then, in this folder:

```
npm install                 # Node-RED and Puppeteer, for these tests only
npm run install-browser     # headless Chrome (about 150 MB), into ~/.cache/puppeteer
```

`npm run install-browser` is a separate step because npm 11 no longer runs Puppeteer's own download script
during `npm install`.

## Running

```
npm run all                 # every scenario
npm run tuya                # or one: wled | tuya | tuya-devices | editor
node run.js tuya --verbose  # also print the D-Bus / Node-RED logs
```

Each scenario starts its own private `dbus-daemon` (TCP, anonymous, like a GX with D-Bus over TCP) and a stand-in
for Venus's settings service. It also starts a Node-RED that loads the nodes straight from `../packages` (no
install needed), and fake devices from `../packages/*/test/`. Everything goes into a temp folder and is removed
afterwards. The output is one `PASS`/`FAIL` line per check, and the exit code is 0 only if all pass.

## Notes

- **Stopped mid-run:** if you stop a run with Ctrl-C, a `dbus-daemon` or Node-RED may be left running; check
  `pkill -f vsw-e2e-` (all their files are in a temp folder named like that).
- **Another browser:** set `CHROME_PATH` to use a different Chrome or chrome-headless-shell.
- **Clicking in the editor:** scripts click buttons with jQuery (`$(sel).trigger('click')`), because a headless
  click can land on Node-RED's `red-ui-shade` overlay instead of the button.
- **Editable lists:** `editableList('items')` returns jQuery objects; loop with `.each`, not `.eq`.
