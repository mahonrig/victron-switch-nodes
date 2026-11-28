/**
 * Server side of the editor's "Get ID and key from Smart Life" panel.
 *
 * The QR token can only be exchanged for a session once, so when listing the devices fails after
 * the user has confirmed in the app (e.g. a network hiccup), the session is kept for a few minutes
 * and the next poll for the same token retries the listing instead of asking for a new scan.
 * Sessions are logged out after a successful listing or when they expire.
 */
const defaultCloud = require('./cloud-login')

class LoginFlow {
  constructor ({ cloud = defaultCloud, ttlMs = 5 * 60 * 1000, fetch } = {}) {
    this.cloud = cloud
    this.ttlMs = ttlMs
    this.fetch = fetch // undefined → cloud-login's default (global fetch)
    this.sessions = new Map() // qr token → { session, at }
  }

  _opts () {
    return this.fetch ? { fetch: this.fetch } : {}
  }

  _purge () {
    const now = Date.now()
    for (const [token, entry] of this.sessions) {
      if (now - entry.at > this.ttlMs) {
        this.sessions.delete(token)
        this.cloud.logout(entry.session, this._opts()).catch(() => {})
      }
    }
  }

  /**
   * @returns {Promise<{ done: false, warning? } | { done: true, devices }>}
   * @throws with `retryable: true` when the login succeeded but listing failed (poll again to retry)
   */
  async poll ({ token, userCode, clientId }) {
    this._purge()
    let entry = this.sessions.get(token)
    if (!entry) {
      const r = await this.cloud.pollQrLogin({ token, userCode, clientId, ...this._opts() })
      if (!r.done) return r
      entry = { session: r.session, at: Date.now() }
      this.sessions.set(token, entry)
    }
    try {
      const devices = await this.cloud.listDevices(entry.session, { ...this._opts(), keepSession: true })
      this.sessions.delete(token)
      this.cloud.logout(entry.session, this._opts()).catch(() => {})
      return { done: true, devices }
    } catch (err) {
      err.retryable = true
      err.message = `Logged in, but ${err.message}. Press Retry (no new scan needed).`
      throw err
    }
  }

  /** Log out all kept sessions (node shutdown). */
  close () {
    for (const { session } of this.sessions.values()) this.cloud.logout(session, this._opts()).catch(() => {})
    this.sessions.clear()
  }
}

module.exports = { LoginFlow }
