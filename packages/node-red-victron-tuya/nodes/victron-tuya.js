/**
 * victron-tuya: one node per Tuya Wi-Fi device. Publishes a Venus OS switch device whose
 * outputs come from a device profile, and keeps it in sync with the device over the local
 * Tuya protocol. No cloud is used for control; the cloud is only (optionally) contacted
 * from the editor, once, to read the device's id and local key.
 */
const QRCode = require('qrcode-svg')
const { createSwitchDevice } = require('@offgridgalaxy/victron-virtual-switch-core')
const { TuyaClient } = require('../lib/tuya-client')
const { TuyaVenusBridge } = require('../lib/bridge')
const { getProfile, detectProfile, listProfiles, allSignatureDps } = require('../lib/profiles')
const { discover } = require('../lib/discover')
const cloud = require('../lib/cloud-login')
const { LoginFlow } = require('../lib/login-flow')
const { Account } = require('../lib/account')
const members = require('../lib/members')
const { getDirect } = require('../lib/direct-member')

const PASSWORD_PLACEHOLDER = '__PWRD__'

function parseDpIds (v) {
  if (Array.isArray(v)) return v.map(String)
  return String(v || '').split(',').map(s => s.trim()).filter(Boolean)
}

module.exports = function (RED) {
  // running nodes by Tuya device id, so the editor's "Test" can reuse their connection
  const running = new Map()

  /**
   * Config node: a Smart Life account snapshot (device list + local keys from one QR login),
   * shared by every device node. No cloud tokens are stored.
   */
  function VictronTuyaAccountNode (config) {
    RED.nodes.createNode(this, config)
    this.name = config.name
    try {
      this.account = new Account(config.devices, this.credentials && this.credentials.keys)
    } catch (err) {
      this.account = null
      this.accountError = err.message
      this.warn(err.message)
    }
  }
  VictronTuyaAccountNode.prototype.getKey = function (deviceId) {
    return this.account ? this.account.getKey(deviceId) : null
  }

  RED.nodes.registerType('victron-tuya-account', VictronTuyaAccountNode, {
    credentials: { keys: { type: 'password' }, userCode: { type: 'text' } }
  })

  /** Local key for a device node's config: from its Smart Life account, or its own credential. */
  function resolveKey (config, credentials) {
    if (config.account) {
      const acct = RED.nodes.getNode(config.account)
      if (!acct) return { error: 'The Smart Life account node is missing' }
      if (acct.accountError) return { error: acct.accountError }
      const key = acct.getKey(config.deviceId)
      return key ? { key } : { error: 'Device not in the account; refresh the account from Smart Life' }
    }
    const key = credentials && credentials.localKey
    return key ? { key } : { error: 'Set device ID, local key and IP' }
  }

  function VictronTuyaNode (config) {
    RED.nodes.createNode(this, config)
    const node = this
    const profile = getProfile(config.profile)

    const fail = (text) => {
      node.status({ fill: 'red', shape: 'ring', text })
      node.on('input', (msg, send, done) => done(new Error(text)))
    }
    if (!profile) return fail('Choose a device profile')
    if (!config.deviceId || !config.ip) return fail('Set the device and its IP address')
    const { key, error } = resolveKey(config, node.credentials)
    if (error) return fail(error)

    const name = config.name || 'Tuya Switch'
    const num = v => v === undefined || v === null || String(v).trim() === '' ? undefined : Number(v) // blank = default
    const cfg = {
      name,
      group: config.group || '',
      showUi: Number(config.showUi ?? 1),
      dpIds: parseDpIds(config.dpIds),
      output1Name: config.output1Name,
      output2Name: config.output2Name,
      kelvinMin: Number(config.kelvinMin) || 2200,
      kelvinMax: Number(config.kelvinMax) || 6500,
      pollSeconds: num(config.pollSeconds) ?? 15, // energy plugs: how often to ask for the readings (0 = never)
      tempScale: config.tempScale || 'auto', // thermostats: device unit, 1 / 2 / 10 = °C × scale
      setpointMin: num(config.setpointMin),
      setpointMax: num(config.setpointMax),
      setpointStep: num(config.setpointStep)
    }

    let client
    try {
      client = new TuyaClient({ id: config.deviceId, key, ip: config.ip, port: Number(config.port) || 6668, version: config.version || 'auto', ensureDps: profile.signatureDps })
    } catch (err) {
      return fail(err.message)
    }
    const device = createSwitchDevice(RED, { id: node.id, customName: name, serial: config.deviceId, outputs: profile.outputs(cfg) })
    const bridge = new TuyaVenusBridge({ device, client, profile, config: cfg })
    running.set(config.deviceId, { client, nodeId: node.id })

    let venusReady = false
    let deviceOnline = false
    let waitingForState = false // connected, but the device hasn't sent its state yet
    let stateText = ''
    function updateStatus () {
      if (!deviceOnline && waitingForState) return node.status({ fill: 'yellow', shape: 'ring', text: "Connected, waiting for the device's state" })
      if (!deviceOnline) return node.status({ fill: 'red', shape: 'ring', text: `Device ${config.ip} offline, retrying` })
      if (!venusReady) return node.status({ fill: 'yellow', shape: 'ring', text: 'Waiting for Venus D-Bus' })
      node.status({ fill: 'green', shape: 'dot', text: `${stateText || 'Connected'} (#${device.iface.DeviceInstance})` })
    }

    device.on('registered', () => { venusReady = true; updateStatus() })
    device.on('disconnected', () => { venusReady = false; updateStatus() })
    device.on('error', err => { node.debug(`Venus D-Bus: ${err.message}`); venusReady = device.registered; updateStatus() })
    device.on('warning', msg => node.warn(msg))
    client.on('error', err => node.debug(`Tuya ${config.ip}: ${err.message}`))
    client.on('session', () => { waitingForState = true; updateStatus() })
    client.on('retrying', reason => { waitingForState = false; node.debug(`Tuya ${config.ip}: ${reason}, retrying`); updateStatus() })
    bridge.on('online', (online, version) => {
      deviceOnline = online
      waitingForState = false
      if (online) node.debug(`connected to ${config.ip} using protocol ${version}`)
      updateStatus()
    })
    bridge.on('warning', msg => node.warn(msg))
    // RGB + white: msg.topic picks the part on the input, and each part has its own output
    const partTopics = {}
    if (Array.isArray(profile.parts)) {
      for (const part of profile.parts) {
        partTopics[part] = String(config[`${part}Topic`] || part).trim()
      }
    }
    const partFor = (topic) => {
      if (typeof topic !== 'string') return undefined
      const t = topic.trim().toLowerCase()
      return Object.keys(partTopics).find(part => partTopics[part].toLowerCase() === t)
    }
    const splitOutputs = typeof profile.splitOutputs === 'function' && Number(config.outputs) === 2
    const lastPartJson = {}

    bridge.on('state', (payload, dps, source) => {
      stateText = profile.statusText(payload)
      updateStatus()
      if (!splitOutputs) return node.send({ topic: name, payload, dps, source })
      let any = false
      const msgs = profile.splitOutputs(payload).map(({ part, payload: partPayload }) => {
        const json = JSON.stringify(partPayload)
        if (lastPartJson[part] === json) return null
        lastPartJson[part] = json
        any = true
        return { topic: partTopics[part], payload: partPayload, light: name, dps, source }
      })
      if (any) node.send(msgs)
    })

    node.on('input', (msg, send, done) => {
      try {
        bridge.handleInput(msg.payload, partFor(msg.topic))
        done()
      } catch (err) {
        done(err)
      }
    })

    node.on('close', (removed, done) => {
      if (running.get(config.deviceId)?.nodeId === node.id) running.delete(config.deviceId)
      bridge.stop()
      client.stop()
      device.close(removed).then(() => done(), () => done())
    })

    updateStatus()
    // available to Tuya Master Switch nodes, which control it through this node's connection
    const member = {
      name,
      deviceId: config.deviceId,
      profileId: profile.id,
      parts: profile.parts || null,
      online: () => bridge.online,
      state: (part) => bridge.commonState(part),
      apply: (cmd, part) => bridge.applyCommon(cmd, part)
    }
    bridge.on('state', () => members.notify(node.id))
    bridge.on('online', () => members.notify(node.id))
    node.on('close', () => members.unregister(node.id, member))
    members.register(node.id, member)

    bridge.start()
  }

  RED.nodes.registerType('victron-tuya', VictronTuyaNode, {
    credentials: { localKey: { type: 'password' } }
  })

  // ---- editor helpers -------------------------------------------------------------
  // These can return local keys, so they need write permission.
  const perm = RED.auth.needsPermission('victron-tuya.write')
  const fail = (res, err, status = 400) => res.status(status).json({ error: err.message || String(err), code: err.code, retryable: !!err.retryable })
  const loginFlow = new LoginFlow()

  RED.httpAdmin.get('/victron-tuya/profiles', perm, (req, res) => res.json(listProfiles()))

  RED.httpAdmin.post('/victron-tuya/qr/start', perm, async (req, res) => {
    try {
      const { userCode, clientId, schema } = req.body || {}
      const { token, qrContent } = await cloud.startQrLogin({
        userCode,
        clientId: clientId || cloud.DEFAULT_CLIENT_ID,
        schema: schema || cloud.DEFAULT_SCHEMA
      })
      const svg = new QRCode({ content: qrContent, ecl: 'Q', padding: 2, width: 220, height: 220, join: true }).svg()
      res.json({ token, svg })
    } catch (err) {
      fail(res, err, 502)
    }
  })

  RED.httpAdmin.post('/victron-tuya/qr/poll', perm, async (req, res) => {
    try {
      const { token, userCode, clientId } = req.body || {}
      // logs the session out after listing; keeps it briefly if listing fails, for a retry
      res.json(await loginFlow.poll({ token, userCode, clientId: clientId || cloud.DEFAULT_CLIENT_ID }))
    } catch (err) {
      fail(res, err, 502)
    }
  })

  RED.httpAdmin.get('/victron-tuya/discover', perm, async (req, res) => {
    try {
      res.json(await discover({ timeoutMs: 6000 }))
    } catch (err) {
      fail(res, err, 500)
    }
  })

  /**
   * Pick a profile from the devices's live DPs plus the product's DP list from the cloud
   * (specDpIds, when the device came from the QR login).
   */
  function suggest (category, liveDps, specDpIds) {
    const live = Object.keys(liveDps || {})
    const spec = parseDpIds(specDpIds)
    const dpIds = [...new Set([...live, ...spec])].sort((a, b) => a - b)
    const values = { ...Object.fromEntries(dpIds.map(k => [k, undefined])), ...(liveDps || {}) }
    const best = detectProfile(category, values)
    const p = best && best.profile
    const suggestedConfig = p && typeof p.configFromDps === 'function' ? p.configFromDps(liveDps || {}) : {}
    return { dpIds, liveDpIds: live, specDpIds: spec, profile: p ? p.id : null, profileLabel: p ? p.label : null, suggestedConfig }
  }

  RED.httpAdmin.post('/victron-tuya/detect', perm, (req, res) => {
    const { category, dpIds } = req.body || {}
    res.json(suggest(category, {}, dpIds))
  })

  RED.httpAdmin.post('/victron-tuya/probe', perm, async (req, res) => {
    const { nodeId, deviceId, ip, port, version, category, specDpIds, accountId, accountKeys } = req.body || {}
    // key: typed in → account keys from the editor (account not deployed yet) → deployed
    // account → this node's stored credential
    let key = (req.body || {}).localKey
    if (!key || key === PASSWORD_PLACEHOLDER) {
      key = null
      if (accountKeys && accountKeys !== PASSWORD_PLACEHOLDER) {
        try { key = new Account([], accountKeys).getKey(deviceId) } catch (e) {}
      }
      if (!key && accountId) key = RED.nodes.getNode(accountId)?.getKey?.(deviceId) || null
      if (!key && nodeId) key = RED.nodes.getCredentials(nodeId)?.localKey || null
    }
    if (!key) return fail(res, new Error(accountId ? 'This device is not in the account (or the account is not deployed and was not refreshed in this editor). Refresh the account from Smart Life.' : 'Enter the local key'))
    // the device may accept only one local connection: reuse the deployed node's
    // …or a Tuya Master Switch's own connection to it
    const live = running.get(deviceId) || getDirect(deviceId)
    if (live && live.client && live.client.connected && Object.keys(live.client.dps).length) {
      // the running connection may not have every identifying DP yet (DP 51 only comes when asked)
      const missing = allSignatureDps().filter(k => !(k in live.client.dps))
      if (missing.length) {
        await live.client.requestDps(missing, 2000)
        await new Promise(resolve => setTimeout(resolve, 300))
      }
      const dps = { ...live.client.dps }
      return res.json({ version: live.client.activeVersion, dps, ...suggest(category, dps, specDpIds), fromRunningNode: true })
    }
    try {
      const r = await TuyaClient.probe({
        id: deviceId,
        key,
        ip,
        port: Number(port) || 6668,
        version: version || 'auto',
        timeoutMs: 6000,
        // devices may leave identifying DPs out of their reply, or answer in parts: the probe
        // merges every report and keeps asking until all of them are in (or 3 rounds are done)
        requestDps: allSignatureDps()
      })
      res.json({ ...r, ...suggest(category, r.dps, specDpIds) })
    } catch (err) {
      fail(res, err, 502)
    }
  })
}
