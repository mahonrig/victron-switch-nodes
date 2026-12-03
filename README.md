# victron-switch-nodes

These Node-RED packages make smart devices appear as Victron Venus OS switches, with two-way sync.
Users install only the device packages they need.

| Package | What it is |
|---|---|
| [`@offgridgalaxy/node-red-victron-wled`](packages/node-red-victron-wled) | WLED controller → switch with an RGB(W) light and a preset dropdown |
| [`@offgridgalaxy/node-red-victron-tuya`](packages/node-red-victron-tuya) | *Tuya Switch*: Tuya Wi-Fi lights, smart plugs (incl. energy monitoring), power strips, dimmers and thermostats → switches, local control only, optional one-time QR key fetch. *Tuya Master Switch*: one GX switch for several of them |
| [`@offgridgalaxy/victron-virtual-switch-core`](packages/victron-virtual-switch-core) | Shared library the device packages use: Venus D-Bus switch device, persistence, cleanup (installed automatically) |

## Install

In Node-RED (on a GX with Venus OS Large, or anywhere that can reach the GX D-Bus): **Manage palette → Install**,
search for `node-red-victron-tuya` or `node-red-victron-wled`. Or `npm install @offgridgalaxy/node-red-victron-tuya`
in the Node-RED user directory (`/data/home/nodered/.node-red` on Venus OS Large) and restart Node-RED.

Not affiliated with or endorsed by Victron Energy or Tuya.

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
npm install --install-links <repo>/packages/victron-virtual-switch-core <repo>/packages/node-red-victron-wled
NODE_RED_DBUS_ADDRESS=<gx-ip>:78 node-red
```

Use `--install-links` so the packages are copied rather than symlinked. Otherwise Node-RED resolves
dependencies from the repo instead of `~/.node-red`.

### Installing an unpublished build on the GX

```
npm pack -w @offgridgalaxy/victron-virtual-switch-core -w @offgridgalaxy/node-red-victron-wled -w @offgridgalaxy/node-red-victron-tuya
scp *.tgz root@<gx-ip>:/data/home/nodered/.node-red/
ssh root@<gx-ip> 'cd /data/home/nodered/.node-red && npm install ./offgridgalaxy-victron-virtual-switch-core-*.tgz ./offgridgalaxy-node-red-victron-tuya-*.tgz && svc -t /service/node-red-venus'
```

### Moving from the early tarball installs

Before the packages were published they were installed from tarballs as `node-red-contrib-victron-tuya`,
`node-red-contrib-victron-wled` and `victron-virtual-switch-core`. The palette manager won't remove a package whose
nodes are in use, so swap them from a shell with Node-RED stopped. The node types are the same, so flows, the
account's keys and the GX state are kept:

```
svc -d /service/node-red-venus      # Venus OS; elsewhere stop Node-RED your usual way
cd /data/home/nodered/.node-red     # the Node-RED user directory
npm uninstall node-red-contrib-victron-tuya node-red-contrib-victron-wled victron-virtual-switch-core
npm install @offgridgalaxy/node-red-victron-tuya @offgridgalaxy/node-red-victron-wled
svc -u /service/node-red-venus
```

### Checking on the GX

```
dbus-spy                       # look for "Virtual switch" / com.victronenergy.switch.vsw_*
dbus -y com.victronenergy.switch.vsw_<id> /SwitchableOutput/output_1/State GetValue
```

## Releasing

Packages are published by hand from a machine logged in to npm (`npm login`, account with 2FA).

1. Bump `version` in the package(s) that changed. When the core changes in a way a device package needs, raise
   that package's `@offgridgalaxy/victron-virtual-switch-core` range too. Keep the core on `0.1.x` for
   compatible changes so older device packages keep working.
2. `npm test && npm run lint && npm run e2e`
3. Check what goes in: `npm pack --dry-run -w <package name>`
4. Publish, **core first** (the device packages install it from npm):
   ```
   npm publish -w @offgridgalaxy/victron-virtual-switch-core
   npm publish -w @offgridgalaxy/node-red-victron-wled
   npm publish -w @offgridgalaxy/node-red-victron-tuya
   ```
   (only the ones whose version changed; npm asks for a 2FA code each time).
5. Tag and push: `git tag tuya-v0.7.0 && git push --tags` (`core-v…`, `wled-v…`, `tuya-v…`).
6. Node-RED Flow Library (flows.nodered.org, sign in with GitHub): a new package is added once with
   *Add a node*; after each new version, press *request refresh* on the node's page. The Flow Library doesn't pick
   up npm releases by itself. The core library is not listed there: it is not a node.
