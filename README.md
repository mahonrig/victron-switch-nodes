# victron-switch-nodes

These Node-RED packages make smart devices appear as Victron Venus OS switches, with two-way sync.
Users install only the device packages they need.

| Package | What it is |
|---|---|
| [`victron-virtual-switch-core`](packages/victron-virtual-switch-core) | Shared library: Venus D-Bus switch device, persistence, cleanup |
| [`node-red-contrib-victron-wled`](packages/node-red-contrib-victron-wled) | WLED controller → switch with an RGB(W) light and a preset dropdown |
| [`node-red-contrib-victron-tuya`](packages/node-red-contrib-victron-tuya) | *Tuya Switch*: Tuya Wi-Fi lights, smart plugs (incl. energy monitoring), power strips, dimmers and thermostats → switches, local control only, optional one-time QR key fetch. *Tuya Master Switch*: one GX switch for several of them |

## Development

```
npm install         # installs all workspaces, linked
npm test            # jest: unit tests and fake-WLED/fake-D-Bus integration tests
npm run lint        # standard
```

### End-to-end tests

Real Node-RED + a private D-Bus + fake devices, and a headless-browser test of the editors: see
[e2e/README.md](e2e/README.md). One-time setup there, then `npm run e2e`.

### Trying it in Node-RED

```
cd ~/.node-red
npm install --install-links <repo>/packages/victron-virtual-switch-core <repo>/packages/node-red-contrib-victron-wled
NODE_RED_DBUS_ADDRESS=<gx-ip>:78 node-red
```

Use `--install-links` so the packages are copied rather than symlinked. Otherwise Node-RED resolves
dependencies from the repo instead of `~/.node-red`.

### Installing on the GX before publishing

```
npm pack -w victron-virtual-switch-core -w node-red-contrib-victron-wled -w node-red-contrib-victron-tuya
scp *.tgz root@<gx-ip>:/data/home/nodered/.node-red/
ssh root@<gx-ip> 'cd /data/home/nodered/.node-red && npm install ./victron-virtual-switch-core-*.tgz ./node-red-contrib-victron-wled-*.tgz && svc -t /service/node-red-venus'
```

### Checking on the GX

```
dbus-spy                       # look for "Virtual switch" / com.victronenergy.switch.vsw_*
dbus -y com.victronenergy.switch.vsw_<id> /SwitchableOutput/output_1/State GetValue
```

### Publishing

Publish `victron-virtual-switch-core` first. Device packages depend on it by version.
