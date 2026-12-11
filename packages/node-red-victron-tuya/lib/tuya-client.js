/**
 * Local-only Tuya client: one persistent TCP connection per device via tuyapi (protocol
 * 3.1-3.5), merged DP state, coalesced writes and automatic reconnect.
 *
 * Events: 'session' (version: socket open, waiting for the device's first data), 'connected' (version),
 * 'disconnected', 'retrying' (reason: an attempt failed before the device sent data),
 * 'dps' (changed dps, full dps), 'error'
 * The local key is never included in events or log output.
 *
 * A connection only counts ('connected') once the device has sent data. With protocol 3.1-3.3
 * tuyapi reports a connection as soon as the TCP socket opens, before the device has accepted
 * anything: a 3.5 device then drops it. Counting that as connected reset the backoff and kept the
 * wrong version, so the client reconnected every second forever (seen after GX reboots, when the
 * Detect mode had rotated to 3.3 while the light was still unreachable).
 */
const { EventEmitter } = require('events')
const debug = require('debug')('victron-tuya:client')

const AUTO_VERSIONS = ['3.5', '3.4', '3.3']
// Detect mode: once a version has worked, retry it this many times before trying the others
const KEEP_GOOD_VERSION_ATTEMPTS = 3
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
    stateTimeoutMs = 10000,
    ensureDps = []
  }) {
    super()
    validate({ id, key, ip })
    this.connectTimeoutMs = connectTimeoutMs
    this.stateTimeoutMs = stateTimeoutMs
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
    this._socketUp = false // TCP/session open, but no data from the device yet (see above)
    this._version = null // version of the current attempt
    this._goodVersion = null // Detect mode: the last version that delivered data
    this._goodFailures = 0 // failed attempts in a row on _goodVersion
    this._attempt = 0
    this._stateTimer = null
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

  /** Version for the next attempt: the configured one; in Detect mode the last one that worked
   * (for a few attempts: the device may just be unreachable for a while), else the next in turn. */
  _nextVersion () {
    if (this.version !== 'auto') return this.version
    if (this._goodVersion && this._goodFailures < KEEP_GOOD_VERSION_ATTEMPTS) return this._goodVersion
    return AUTO_VERSIONS[this._autoIndex % AUTO_VERSIONS.length]
  }

  /** An attempt ended without the device sending data: move on (Detect mode) and back off. */
  _attemptFailed (reason) {
    debug(`${this.id}: attempt ${this._attempt} (protocol ${this._version}) failed: ${reason}`)
    if (this.version === 'auto') {
      if (this._goodVersion && this._version === this._goodVersion && this._goodFailures < KEEP_GOOD_VERSION_ATTEMPTS) {
        this._goodFailures++
        if (this._goodFailures >= KEEP_GOOD_VERSION_ATTEMPTS) this._autoIndex = AUTO_VERSIONS.indexOf(this._goodVersion) + 1
      } else {
        this._autoIndex++
      }
    }
    this.emit('retrying', reason)
    this._scheduleReconnect()
  }

  /** The device sent data on this connection: it really works. */
  _confirm () {
    if (this.connected || !this._socketUp) return
    clearTimeout(this._stateTimer)
    this._stateTimer = null
    this.connected = true
    this.activeVersion = this._version
    this._backoff = this.minBackoffMs
    if (this.version === 'auto') {
      this._goodVersion = this._version
      this._goodFailures = 0
      this._autoIndex = AUTO_VERSIONS.indexOf(this._version)
    }
    debug(`connected ${this.id} (protocol ${this._version})`)
    this.emit('connected', this._version)
    if (this._pending) this._flush()
    const missing = this.ensureDps.filter(k => !(k in this.dps))
    if (missing.length) this.requestDps(missing)
  }

  /** No data yet after connecting: ask again, then give up on this connection. */
  _watchState (dev, round = 1) {
    clearTimeout(this._stateTimer)
    this._stateTimer = setTimeout(() => {
      this._stateTimer = null
      if (this._dev !== dev || this.connected) return
      if (round === 1) {
        debug(`${this.id}: no state ${this.stateTimeoutMs} ms after connecting, asking again`)
        this._query(dev)
        this._watchState(dev, 2)
        return
      }
      this._dev = null
      this._socketUp = false
      destroyDevice(dev)
      this._attemptFailed('the device sent no data')
    }, this.stateTimeoutMs)
    if (this._stateTimer.unref) this._stateTimer.unref()
  }

  /** Ask for the full state (and the DPs some devices leave out of it). */
  _query (dev) {
    dev.get({ schema: true }).then(payload => {
      if (this._dev !== dev) return
      if (payload && payload.dps) this._merge(payload.dps, true)
    }).catch(err => {
      if (this._dev === dev) debug(`${this.id}: query failed: ${err && err.message ? err.message : err}`)
    })
    if (this.ensureDps.length) requestRefresh(dev, this.ensureDps, 3000)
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
    clearTimeout(this._stateTimer)
    this._reconnectTimer = this._flushTimer = this._stateTimer = null
    this._pending = null
    this._teardown()
  }

  _teardown () {
    const dev = this._dev
    this._dev = null
    this._socketUp = false
    destroyDevice(dev)
    if (this.connected) {
      this.connected = false
      this.emit('disconnected')
    }
  }

  _open () {
    if (this.stopped) return
    const version = this._nextVersion()
    this._version = version
    this._attempt++
    debug(`connecting ${this.id} at ${this.ip}:${this.port} (protocol ${version}, attempt ${this._attempt})`)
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
      this._attemptFailed(err.message)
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
      this._socketUp = false
      clearTimeout(this._stateTimer)
      destroyDevice(dev)
      if (this.connected) {
        this.connected = false
        this.emit('disconnected')
        this._scheduleReconnect()
      } else {
        // dropped before sending anything, e.g. a protocol version the device doesn't speak
        this._attemptFailed('closed before sending data')
      }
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
        this._socketUp = true
        debug(`socket open to ${this.id} (protocol ${version}), waiting for data`)
        this.emit('session', version)
        this._watchState(dev)
        // full state after every (re)connect is always passed on, even if unchanged
        this._query(dev)
      })
      .catch((err) => {
        if (this._dev !== dev || this._socketUp) return
        this._dev = null
        destroyDevice(dev)
        this._attemptFailed(err && err.message ? err.message : String(err))
      })
  }

  _merge (changed, always = false) {
    this._confirm()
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
    if (!dev || !this._socketUp || !ids || !ids.length) return Promise.resolve()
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
