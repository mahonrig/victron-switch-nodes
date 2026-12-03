/**
 * Local-only Tuya client: one persistent TCP connection per device via tuyapi (protocol
 * 3.1-3.5), merged DP state, coalesced writes and automatic reconnect.
 *
 * Events: 'connected' (version), 'disconnected', 'dps' (changed dps, full dps), 'error'
 * The local key is never included in events or log output.
 */
const { EventEmitter } = require('events')
const debug = require('debug')('victron-tuya:client')

const AUTO_VERSIONS = ['3.5', '3.4', '3.3']
const IP_RE = /^[A-Za-z0-9.-]+$/

/** Fully drop a TuyAPI instance. Its disconnect() is a no-op before the session is up, so
 * destroy the socket too: many devices accept only one local client. */
function destroyDevice (dev) {
  if (!dev) return
  dev.removeAllListeners()
  dev.on('error', () => {})
  try { dev.disconnect() } catch (e) {}
  try { if (dev.client) dev.client.destroy() } catch (e) {}
}

/** dev.refresh() for some DPs, bounded: tuyapi waits forever if the light never answers. */
function requestRefresh (dev, ids, timeoutMs) {
  let timer
  return Promise.race([
    dev.refresh({ requestedDPS: ids.map(Number) }),
    new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) })
  ]).catch(err => debug(`refresh failed: ${err && err.message ? err.message : err}`))
    .finally(() => clearTimeout(timer))
}

function validate ({ id, key, ip }) {
  if (!id || typeof id !== 'string') throw new Error('Device ID is required')
  if (typeof key !== 'string' || key.length !== 16) throw new Error('Local key must be 16 characters')
  if (!ip || !IP_RE.test(ip)) throw new Error('A valid device IP address is required')
}

class TuyaClient extends EventEmitter {
  constructor ({
    id,
    key,
    ip,
    port = 6668,
    version = 'auto',
    TuyAPI = require('tuyapi'),
    throttleMs = 100,
    minBackoffMs = 1000,
    maxBackoffMs = 30000,
    connectTimeoutMs = 8000,
    ensureDps = []
  }) {
    super()
    validate({ id, key, ip })
    this.connectTimeoutMs = connectTimeoutMs
    this.ensureDps = (ensureDps || []).map(String)
    this.id = id
    this.ip = ip
    this.port = Number(port) || 6668
    this.version = String(version || 'auto')
    this._key = key
    this.TuyAPI = TuyAPI
    this.throttleMs = throttleMs
    this.minBackoffMs = minBackoffMs
    this.maxBackoffMs = maxBackoffMs

    this.dps = {}
    this.connected = false
    this.activeVersion = null
    this.stopped = true
    this._dev = null
    this._autoIndex = 0
    this._backoff = minBackoffMs
    this._reconnectTimer = null
    this._pending = null
    this._flushTimer = null
    this._lastSentAt = 0
  }

  /** Candidate versions to try, in order. */
  _versions () {
    return this.version === 'auto' ? AUTO_VERSIONS : [this.version]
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
    this._reconnectTimer = this._flushTimer = null
    this._pending = null
    this._teardown()
  }

  _teardown () {
    const dev = this._dev
    this._dev = null
    destroyDevice(dev)
    if (this.connected) {
      this.connected = false
      this.emit('disconnected')
    }
  }

  _open () {
    if (this.stopped) return
    const versions = this._versions()
    const version = versions[this._autoIndex % versions.length]
    debug(`connecting ${this.id} at ${this.ip}:${this.port} (protocol ${version})`)
    let dev
    try {
      dev = new this.TuyAPI({
        id: this.id,
        key: this._key,
        ip: this.ip,
        port: this.port,
        version,
        issueGetOnConnect: false
      })
    } catch (err) {
      this.emit('error', err)
      return
    }
    this._dev = dev

    const onPayload = (payload) => {
      if (this._dev !== dev || !payload || typeof payload !== 'object' || !payload.dps) return
      this._merge(payload.dps)
    }
    dev.on('data', onPayload)
    dev.on('dp-refresh', onPayload)
    dev.on('error', (err) => {
      if (this._dev !== dev) return
      debug(`device error: ${err && err.message ? err.message : err}`)
    })
    dev.on('disconnected', () => {
      if (this._dev !== dev) return
      this._dev = null
      destroyDevice(dev)
      if (this.connected) {
        this.connected = false
        this.emit('disconnected')
      }
      this._scheduleReconnect()
    })

    // A wrong protocol version makes the device drop the socket after TCP connect; tuyapi then
    // never settles connect(), so bound it ourselves.
    let connectTimer
    const timeout = new Promise((resolve, reject) => {
      connectTimer = setTimeout(() => reject(new Error(`no session within ${this.connectTimeoutMs}ms`)), this.connectTimeoutMs)
    })
    Promise.race([dev.connect(), timeout])
      .finally(() => clearTimeout(connectTimer))
      .then(() => {
        if (this._dev !== dev) return
        this.connected = true
        this.activeVersion = version
        this._backoff = this.minBackoffMs
        debug(`connected ${this.id} (protocol ${version})`)
        this.emit('connected', version)
        if (this._pending) this._flush()
        // full state after every (re)connect is always passed on, even if unchanged
        return dev.get({ schema: true }).then(payload => {
          if (this._dev !== dev) return
          if (payload && payload.dps) this._merge(payload.dps, true)
          // some lights leave DPs out of the query reply (the galley light omits 51): ask for them
          const missing = this.ensureDps.filter(k => !(k in this.dps))
          if (missing.length) return this.requestDps(missing)
        })
      })
      .catch((err) => {
        if (this._dev !== dev) return
        debug(`connect/get failed: ${err && err.message ? err.message : err}`)
        if (!this.connected) {
          // try the next protocol version in auto mode
          this._autoIndex++
          this._dev = null
          destroyDevice(dev)
          this._scheduleReconnect()
        }
      })
  }

  _merge (changed, always = false) {
    const diff = {}
    for (const [k, v] of Object.entries(changed)) {
      if (JSON.stringify(this.dps[k]) !== JSON.stringify(v)) diff[k] = v
      this.dps[k] = v
    }
    if (always || Object.keys(diff).length) this.emit('dps', diff, { ...this.dps })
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

  /**
   * Ask the light to report specific DPs (DP_REFRESH, tinytuya's updatedps). The answer arrives
   * as a normal status push. Best effort: not every light supports it.
   */
  requestDps (ids, timeoutMs = 3000) {
    const dev = this._dev
    if (!dev || !this.connected || !ids || !ids.length) return Promise.resolve()
    debug(`requesting DPs ${ids.join(',')}`)
    return requestRefresh(dev, ids, timeoutMs)
  }

  /** Queue DPs to send. Writes within throttleMs are merged; sent once connected. */
  set (dps) {
    if (!dps || Object.keys(dps).length === 0) return
    this._pending = { ...(this._pending || {}), ...dps }
    if (!this.connected || this._flushTimer) return
    const wait = Math.max(0, this._lastSentAt + this.throttleMs - Date.now())
    if (wait === 0) this._flush()
    else this._flushTimer = setTimeout(() => { this._flushTimer = null; this._flush() }, wait)
  }

  _flush () {
    const data = this._pending
    if (!data || !this._dev || !this.connected) return
    this._pending = null
    this._lastSentAt = Date.now()
    debug('set', data)
    this._dev.set({ multiple: true, data, shouldWaitForResponse: false }).catch(err => {
      debug(`set failed: ${err && err.message ? err.message : err}`)
      this.emit('error', new Error('Could not send command to the device'))
    })
  }

  /** One-off: connect, read all DPs, disconnect. Used by the editor's "Test" button. */
  /**
   * One-off: connect, read the device's DPs, disconnect. Used by the editors' "Test"/detection.
   *
   * Lights don't always answer in one go: a query reply can be partial, an unsolicited status
   * push can be taken as the reply (tuyapi matches replies by sequence number), and some DPs
   * (e.g. 51) only come when asked for. So every report during the probe is merged, and up to
   * `rounds` rounds of "query + ask for missing DPs" run until `isComplete(dps)` is true.
   *
   * @param {string[]} [requestDps] DPs to ask for if they're missing
   * @param {function} [isComplete] (dps) → true once enough is known (default: all requestDps present)
   * @returns {Promise<{ version, dps, rounds }>}
   */
  static async probe ({
    id, key, ip, port = 6668, version = 'auto', TuyAPI = require('tuyapi'),
    timeoutMs = 8000, requestDps = [], isComplete, rounds: maxRounds = 3, roundMs = 1500
  }) {
    validate({ id, key, ip })
    const versions = version === 'auto' ? AUTO_VERSIONS : [String(version)]
    const wanted = requestDps.map(String)
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
    const within = (promise, ms, what) => {
      let timer
      return Promise.race([
        promise,
        new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms) })
      ]).finally(() => clearTimeout(timer))
    }
    let lastErr
    for (const v of versions) {
      const dev = new TuyAPI({ id, key, ip, port, version: v, issueGetOnConnect: false })
      dev.on('error', () => {})
      const dps = {}
      const collect = payload => {
        if (payload && typeof payload === 'object' && payload.dps && typeof payload.dps === 'object') Object.assign(dps, payload.dps)
      }
      dev.on('data', collect)
      dev.on('dp-refresh', collect)
      const complete = () => isComplete ? !!isComplete({ ...dps }) : wanted.every(k => k in dps)
      try {
        await within(dev.connect(), timeoutMs, 'connect')
        const deadline = Date.now() + timeoutMs
        let rounds = 0
        while (rounds < maxRounds && Date.now() < deadline) {
          rounds++
          collect(await within(dev.get({ schema: true }), roundMs, 'query').catch(() => null))
          if (complete()) break
          const missing = wanted.filter(k => !(k in dps))
          if (missing.length) await requestRefresh(dev, missing, roundMs)
          await sleep(300) // a status push follows the refresh ack
          if (complete()) break
        }
        if (Object.keys(dps).length) return { version: v, dps, rounds }
        lastErr = new Error('Device returned no data points')
      } catch (err) {
        lastErr = err
      } finally {
        destroyDevice(dev)
        // let the device release the socket before trying the next version
        await sleep(200)
      }
    }
    throw new Error(`Could not read the device (${lastErr ? lastErr.message : 'unknown error'}). Check the IP, the local key, and that no other app holds the device's local connection.`)
  }
}

module.exports = { TuyaClient, AUTO_VERSIONS }
