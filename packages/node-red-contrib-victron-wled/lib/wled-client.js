/**
 * WLED client: keeps a WebSocket open to ws://<host>/ws, which WLED uses to push the full
 * { state, info } after every change from any source (app, buttons, schedules, us).
 * Commands go over the same socket, coalesced so slider drags don't flood the ESP.
 * Falls back to HTTP POST /json/state when the socket is not open.
 */
const { EventEmitter } = require('events')
const debug = require('debug')('victron-wled:client')
const { parsePresets } = require('./mapping')

const HOST_RE = /^[A-Za-z0-9.-]+(:\d{1,5})?$/

function normaliseHost (address) {
  const host = String(address || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!HOST_RE.test(host)) throw new Error(`Invalid WLED address: ${address}`)
  return host
}

/** Shallow merge, but merge `seg` objects so { seg: {col} } + { seg: {fx} } keeps both. */
function mergeCommands (a, b) {
  if (!a) return { ...b }
  const out = { ...a, ...b }
  if (a.seg && b.seg && !Array.isArray(a.seg) && !Array.isArray(b.seg)) out.seg = { ...a.seg, ...b.seg }
  return out
}

class WledClient extends EventEmitter {
  constructor ({
    host,
    WebSocket = require('ws'),
    fetch = globalThis.fetch,
    minBackoffMs = 1000,
    maxBackoffMs = 30000,
    pingIntervalMs = 15000,
    throttleMs = 100,
    requestTimeoutMs = 5000
  }) {
    super()
    this.host = normaliseHost(host)
    this.WebSocket = WebSocket
    this.fetch = fetch
    this.minBackoffMs = minBackoffMs
    this.maxBackoffMs = maxBackoffMs
    this.pingIntervalMs = pingIntervalMs
    this.throttleMs = throttleMs
    this.requestTimeoutMs = requestTimeoutMs

    this.ws = null
    this.connected = false
    this.stopped = true
    this.state = null
    this.info = null
    this._backoff = minBackoffMs
    this._reconnectTimer = null
    this._pingTimer = null
    this._lastSeen = 0
    this._pending = null
    this._flushTimer = null
    this._lastSentAt = 0
  }

  start () {
    if (!this.stopped) return
    this.stopped = false
    this._open()
  }

  stop () {
    this.stopped = true
    clearTimeout(this._reconnectTimer)
    clearTimeout(this._flushTimer)
    clearInterval(this._pingTimer)
    this._reconnectTimer = this._flushTimer = this._pingTimer = null
    this._pending = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.removeAllListeners()
      ws.on('error', () => {})
      try { ws.terminate ? ws.terminate() : ws.close() } catch (e) {}
    }
    if (this.connected) {
      this.connected = false
      this.emit('disconnected')
    }
  }

  _open () {
    if (this.stopped) return
    const url = `ws://${this.host}/ws`
    debug(`connecting ${url}`)
    let ws
    try {
      ws = new this.WebSocket(url, { handshakeTimeout: this.requestTimeoutMs })
    } catch (err) {
      this.emit('error', err)
      this._scheduleReconnect()
      return
    }
    this.ws = ws

    ws.on('open', () => {
      if (this.ws !== ws) return
      this._backoff = this.minBackoffMs
      this._lastSeen = Date.now()
      this.connected = true
      debug('connected')
      this.emit('connected')
      // WLED pushes state on connect, but ask explicitly in case of older firmware
      this._sendRaw({ v: true })
      this._startPing(ws)
      if (this._pending) this._flush()
    })
    ws.on('message', (data, isBinary) => {
      if (this.ws !== ws) return
      this._lastSeen = Date.now()
      if (isBinary) return
      let msg
      try { msg = JSON.parse(data.toString()) } catch (e) { return }
      if (msg && msg.info) this.info = msg.info
      if (msg && msg.state) {
        this.state = msg.state
        this.emit('state', msg.state, msg.info || this.info)
      }
    })
    ws.on('pong', () => { this._lastSeen = Date.now() })
    ws.on('error', (err) => {
      if (this.ws !== ws) return
      debug('ws error', err.message)
      this.emit('error', err)
    })
    ws.on('close', () => {
      if (this.ws !== ws) return
      clearInterval(this._pingTimer)
      this._pingTimer = null
      this.ws = null
      if (this.connected) {
        this.connected = false
        this.emit('disconnected')
      }
      this._scheduleReconnect()
    })
  }

  _startPing (ws) {
    clearInterval(this._pingTimer)
    this._pingTimer = setInterval(() => {
      if (Date.now() - this._lastSeen > 2 * this.pingIntervalMs) {
        debug('no response from WLED, dropping connection')
        try { ws.terminate() } catch (e) {}
        return
      }
      try { ws.ping() } catch (e) {}
    }, this.pingIntervalMs)
  }

  _scheduleReconnect () {
    if (this.stopped || this._reconnectTimer) return
    const delay = this._backoff
    this._backoff = Math.min(this._backoff * 2, this.maxBackoffMs)
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      this._open()
    }, delay)
  }

  _isOpen () {
    return this.ws && this.ws.readyState === 1
  }

  _sendRaw (obj) {
    if (!this._isOpen()) return false
    this.ws.send(JSON.stringify(obj))
    return true
  }

  /** Queue a state patch. Patches within throttleMs are merged and sent together. */
  queue (cmd) {
    if (!cmd || Object.keys(cmd).length === 0) return
    this._pending = mergeCommands(this._pending, cmd)
    if (this._flushTimer) return
    const wait = Math.max(0, this._lastSentAt + this.throttleMs - Date.now())
    if (wait === 0) this._flush()
    else this._flushTimer = setTimeout(() => { this._flushTimer = null; this._flush() }, wait)
  }

  _flush () {
    const cmd = this._pending
    if (!cmd) return
    this._pending = null
    this._lastSentAt = Date.now()
    debug('send', cmd)
    if (this._sendRaw(cmd)) return
    this.postState(cmd).catch(err => this.emit('error', err))
  }

  async _get (path) {
    const res = await this.fetch(`http://${this.host}${path}`, { signal: AbortSignal.timeout(this.requestTimeoutMs) })
    if (!res.ok) throw new Error(`GET ${path} failed: HTTP ${res.status}`)
    return res.json()
  }

  async postState (cmd) {
    const res = await this.fetch(`http://${this.host}/json/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(this.requestTimeoutMs)
    })
    if (!res.ok) throw new Error(`POST /json/state failed: HTTP ${res.status}`)
  }

  async fetchPresets () {
    return parsePresets(await this._get('/presets.json'))
  }

  async fetchInfo () {
    return this._get('/json/info')
  }
}

module.exports = { WledClient, normaliseHost, mergeCommands }
