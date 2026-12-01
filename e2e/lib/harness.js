/**
 * E2E harness: a private D-Bus daemon (TCP, anonymous, like a GX with D-Bus over TCP), a stand-in
 * for Venus's localsettings service, and a real Node-RED that loads this repo's nodes straight
 * from packages/ (settings.nodesDir). Everything lives in a temp directory and is torn down by
 * stop().
 */
const fs = require('fs')
const os = require('os')
const net = require('net')
const path = require('path')
const { spawn } = require('child_process')

const REPO = path.resolve(__dirname, '..', '..')
const dbus = require(path.join(REPO, 'node_modules', 'dbus-native-victron'))

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function freePort () {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

async function waitFor (fn, { timeout = 10000, interval = 50, what = 'condition' } = {}) {
  const start = Date.now()
  for (;;) {
    let ok = false
    try { ok = await fn() } catch (e) {}
    if (ok) return ok
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${what}`)
    await sleep(interval)
  }
}

function busConfig (port) {
  return `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>tcp:host=127.0.0.1,port=${port}</listen>
  <auth>ANONYMOUS</auth>
  <allow_anonymous/>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
    <allow user="*"/>
  </policy>
</busconfig>
`
}

class Harness {
  constructor ({ verbose = false } = {}) {
    this.verbose = verbose
    this.procs = []
    this.buses = []
    this.log = []
    this.appeared = [] // services as a GUI sees them the moment they appear (see watchServices)
  }

  /** Start D-Bus, localsettings stand-in and Node-RED (with no flows). */
  async start () {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsw-e2e-'))
    this.dbusPort = await freePort()
    const conf = path.join(this.dir, 'bus.conf')
    fs.writeFileSync(conf, busConfig(this.dbusPort))
    this._spawn('dbus-daemon', ['--nofork', `--config-file=${conf}`], 'dbus')
    await waitFor(() => new Promise(resolve => {
      const s = net.connect(this.dbusPort, '127.0.0.1', () => { s.end(); resolve(true) })
      s.on('error', () => resolve(false))
    }), { what: 'dbus-daemon (is it installed? sudo apt install dbus)' })
    this._startFakeSettings()
    this.watchServices()
    await this._startNodeRed()
    return this
  }

  _spawn (cmd, args, name, opts = {}) {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts })
    p.on('error', err => this.log.push(`[${name}] spawn error: ${err.message}`))
    for (const stream of [p.stdout, p.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', chunk => {
        for (const line of chunk.split('\n').filter(Boolean)) {
          this.log.push(`[${name}] ${line}`)
          if (this.verbose) console.log(`  [${name}] ${line}`)
        }
      })
    }
    this.procs.push(p)
    return p
  }

  bus () {
    const b = dbus.createClient({ busAddress: `tcp:host=127.0.0.1,port=${this.dbusPort}`, authMethods: ['ANONYMOUS'] })
    b.connection.on('error', () => {})
    this.buses.push(b)
    return b
  }

  /** Answers AddSettings like Venus's localsettings (one VRM instance per settings path). */
  _startFakeSettings () {
    const b = this.bus()
    const instances = new Map()
    let next = 100
    b.requestName('com.victronenergy.settings', 0, () => {})
    b.exportInterface({
      AddSettings (settings) {
        return settings.map(s => {
          const p = s.find(([k]) => k === 'path')[1][1][0]
          if (!instances.has(p)) instances.set(p, `switch:${next++}`)
          return [['path', ['s', p]], ['error', ['i', 0]], ['value', ['s', instances.get(p)]]]
        })
      },
      RemoveSettings () { return [0] }
    }, '/', { name: 'com.victronenergy.Settings', methods: { AddSettings: ['aa{sv}', 'aa{sv}', [], []], RemoveSettings: ['as', 'ai', [], []] } })
  }

  /** Record what a GUI would read (GetItems on /) the moment a vsw_ service appears. */
  watchServices () {
    const b = this.bus()
    b.addMatch("type='signal',interface='org.freedesktop.DBus',member='NameOwnerChanged'", () => {})
    b.connection.on('message', msg => {
      if (msg.member !== 'NameOwnerChanged') return
      const [name, , owner] = msg.body
      if (!owner || !name.startsWith('com.victronenergy.switch.vsw_')) return
      b.invoke({ destination: name, path: '/', interface: 'com.victronenergy.BusItem', member: 'GetItems' }, (err, items) => {
        this.appeared.push({ name, ok: !err, items: err ? 0 : items.length })
      })
    })
  }

  async _startNodeRed () {
    this.nodeRedPort = await freePort()
    this.userDir = path.join(this.dir, 'nodered')
    fs.mkdirSync(this.userDir)
    fs.writeFileSync(path.join(this.userDir, 'flows.json'), '[]')
    const settings = path.join(this.userDir, 'settings.js')
    fs.writeFileSync(settings, `module.exports = ${JSON.stringify({
      uiPort: this.nodeRedPort,
      uiHost: '127.0.0.1',
      userDir: this.userDir,
      flowFile: 'flows.json',
      credentialSecret: 'e2e-only',
      nodesDir: [
        path.join(REPO, 'packages', 'node-red-contrib-victron-wled'),
        path.join(REPO, 'packages', 'node-red-contrib-victron-tuya')
      ],
      logging: { console: { level: 'info' } },
      editorTheme: { tours: false }
    }, null, 2)}\n`)
    const red = require.resolve('node-red/red.js')
    this._spawn(process.execPath, [red, '-u', this.userDir, '-s', settings], 'node-red', {
      env: { ...process.env, NODE_RED_DBUS_ADDRESS: `127.0.0.1:${this.dbusPort}` }
    })
    this.url = `http://127.0.0.1:${this.nodeRedPort}`
    await waitFor(() => this.log.some(l => l.includes('Started flows')), { timeout: 30000, what: 'Node-RED to start' })
  }

  /** Full deploy of a flow (array of nodes, credentials inline), like the editor does. */
  async deploy (flows) {
    const before = this.logCount(/Started flows/)
    const res = await fetch(`${this.url}/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Node-RED-API-Version': 'v2', 'Node-RED-Deployment-Type': 'full' },
      body: JSON.stringify({ flows })
    })
    if (!res.ok) throw new Error(`deploy failed: HTTP ${res.status} ${await res.text()}`)
    await waitFor(() => this.logCount(/Started flows/) > before, { timeout: 15000, what: 'the deploy' })
  }

  async post (urlPath, body) {
    const res = await fetch(`${this.url}${urlPath}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return res.json()
  }

  /** Plays the GX GUI over D-Bus. */
  gx () {
    const b = this.gxBus || (this.gxBus = this.bus())
    const call = m => new Promise((resolve, reject) => b.invoke(m, (e, r) => e ? reject(e) : resolve(r)))
    const svc = id => `com.victronenergy.switch.vsw_${id}`
    return {
      services: () => new Promise(resolve => b.listNames((e, n) => resolve((n || []).filter(x => x.startsWith('com.victronenergy.switch.vsw_'))))),
      get: async (id, p) => (await call({ destination: svc(id), path: p, interface: 'com.victronenergy.BusItem', member: 'GetValue' }))[1][0],
      set: (id, p, type, value) => call({ destination: svc(id), path: p, interface: 'com.victronenergy.BusItem', member: 'SetValue', signature: 'v', body: [[type, value]] })
    }
  }

  logCount (re) {
    return this.log.filter(l => re.test(l)).length
  }

  async stop () {
    for (const b of this.buses) { try { b.connection.end() } catch (e) {} }
    for (const p of this.procs.reverse()) {
      try { p.kill() } catch (e) {}
    }
    await sleep(300)
    try { fs.rmSync(this.dir, { recursive: true, force: true }) } catch (e) {}
  }
}

module.exports = { Harness, waitFor, sleep, REPO }
