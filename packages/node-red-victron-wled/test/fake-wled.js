/**
 * A small fake WLED: HTTP /json/state, /json/info, /presets.json and a /ws WebSocket that
 * pushes { state, info } after every change, like real WLED firmware.
 */
const http = require('http')
const { WebSocketServer } = require('ws')

function createFakeWled ({
  rgbw = false,
  presets = {
    0: {},
    1: { n: 'Aurora', bri: 80, fx: 38, pal: 50 },
    3: { n: 'Porch', bri: 200, fx: 0, col: [255, 160, 60] } // a "solid colour" preset
  }
} = {}) {
  const fake = {
    received: [],
    presets,
    info: { name: 'Fake WLED', ver: '0.15.0', mac: 'aabbccddeeff', leds: { count: 60, lc: rgbw ? 3 : 1 } },
    state: {
      on: false,
      bri: 128,
      ps: -1,
      mainseg: 0,
      seg: [{ id: 0, sel: true, fx: 0, pal: 0, col: [rgbw ? [255, 0, 0, 0] : [255, 0, 0], [0, 0, 0], [0, 0, 0]] }]
    }
  }

  /** Apply a command the way WLED would (subset). */
  fake.apply = (cmd) => {
    const s = fake.state
    const preset = cmd.ps > 0 ? fake.presets[cmd.ps] : null
    // Like real WLED: any state change that isn't a preset load clears the current preset,
    // including on/off and brightness. The effect itself keeps running.
    if (!preset && ['on', 'bri', 'seg'].some(k => cmd[k] !== undefined)) s.ps = -1
    if (preset) {
      s.ps = cmd.ps
      s.on = true
      if (preset.bri) s.bri = preset.bri
      s.seg[0].fx = preset.fx ?? 9
      s.seg[0].pal = preset.pal ?? 0
      if (preset.col) s.seg[0].col[0] = preset.col
    }
    if (cmd.on === 't') s.on = !s.on
    else if (cmd.on !== undefined) s.on = !!cmd.on
    if (cmd.bri !== undefined) s.bri = cmd.bri
    if (cmd.seg) {
      const seg = Array.isArray(cmd.seg) ? cmd.seg[0] : cmd.seg
      if (seg.col) s.seg[0].col[0] = seg.col[0]
      if (seg.fx !== undefined) s.seg[0].fx = seg.fx
      if (seg.sx !== undefined) s.seg[0].sx = seg.sx
    }
  }

  fake.broadcast = () => {
    const msg = JSON.stringify({ state: fake.state, info: fake.info })
    for (const c of fake.wss.clients) c.send(msg)
  }

  /** Simulate a change made in the WLED app. */
  fake.externalChange = (cmd) => {
    fake.apply(cmd)
    fake.broadcast()
  }

  const server = http.createServer((req, res) => {
    const send = (obj) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)) }
    if (req.url === '/json/info') return send(fake.info)
    if (req.url === '/presets.json') return send(fake.presets)
    if (req.url === '/json/state' && req.method === 'POST') {
      let body = ''
      req.on('data', d => { body += d })
      req.on('end', () => {
        const cmd = JSON.parse(body)
        fake.received.push(cmd)
        fake.apply(cmd)
        fake.broadcast()
        send({ success: true })
      })
      return
    }
    if (req.url === '/json/state') return send(fake.state)
    res.statusCode = 404
    res.end()
  })

  fake.wss = new WebSocketServer({ server, path: '/ws' })
  fake.wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ state: fake.state, info: fake.info }))
    ws.on('message', (data) => {
      const cmd = JSON.parse(data.toString())
      if (cmd.v) return ws.send(JSON.stringify({ state: fake.state, info: fake.info }))
      fake.received.push(cmd)
      fake.apply(cmd)
      fake.broadcast()
    })
  })

  fake.listen = () => new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    fake.host = `127.0.0.1:${server.address().port}`
    resolve(fake)
  }))
  fake.close = () => new Promise(resolve => {
    for (const c of fake.wss.clients) c.terminate()
    fake.wss.close()
    server.close(() => resolve())
  })
  /** Drop all WebSocket connections (simulates WLED rebooting / Wi-Fi drop). */
  fake.dropClients = () => { for (const c of fake.wss.clients) c.terminate() }
  return fake
}

module.exports = { createFakeWled }
