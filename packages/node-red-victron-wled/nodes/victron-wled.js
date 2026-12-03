/**
 * victron-wled: one node per WLED controller. Publishes a Venus OS switch device with
 *   output_1: RGB (or RGB+W) light - on/off, colour, brightness
 *   output_2: preset dropdown ("Solid" + the presets stored on the WLED), optional
 * and keeps both sides in sync over WLED's WebSocket.
 */
const { createSwitchDevice, SWITCH_TYPE } = require('@offgridgalaxy/victron-virtual-switch-core')
const { WledClient, normaliseHost } = require('../lib/wled-client')
const { WledVenusBridge } = require('../lib/bridge')
const { hasWhiteChannel } = require('../lib/mapping')
const { discover } = require('../lib/discover')

module.exports = function (RED) {
  function VictronWledNode (config) {
    RED.nodes.createNode(this, config)
    const node = this

    let host
    try {
      host = normaliseHost(config.address)
    } catch (err) {
      node.status({ fill: 'red', shape: 'ring', text: 'Set a valid WLED address' })
      node.on('input', (msg, send, done) => done(new Error('No valid WLED address configured')))
      return
    }

    const name = config.name || 'WLED'
    const group = config.group || ''
    const showUi = Number(config.showUi ?? 1)
    const lightType = ['rgb', 'rgbw', 'auto'].includes(config.lightType) ? config.lightType : 'auto'
    const presetsEnabled = config.presets !== false
    const lightTypeFor = { rgb: SWITCH_TYPE.RGB_COLOR_WHEEL, rgbw: SWITCH_TYPE.RGB_WHITE_DIMMER, auto: SWITCH_TYPE.RGB_WHITE_DIMMER }

    const outputs = [{
      key: 'output_1',
      type: lightTypeFor[lightType],
      validTypes: lightType === 'auto' ? [SWITCH_TYPE.RGB_COLOR_WHEEL, SWITCH_TYPE.RGB_WHITE_DIMMER] : [lightTypeFor[lightType]],
      customName: config.lightName || name,
      group,
      showUi
    }]
    if (presetsEnabled) {
      outputs.push({
        key: 'output_2',
        type: SWITCH_TYPE.DROPDOWN,
        labels: ['Solid'],
        customName: config.presetName || `${name} preset`,
        group,
        showUi
      })
    }

    const device = createSwitchDevice(RED, { id: node.id, customName: name, serial: host, outputs })
    const client = new WledClient({ host })
    const bridge = new WledVenusBridge({ device, client, presets: presetsEnabled, lightType })

    let venusReady = false
    let wledOnline = false
    let lastStateText = ''
    function updateStatus () {
      if (!wledOnline) return node.status({ fill: 'red', shape: 'ring', text: `WLED ${host} offline` })
      if (!venusReady) return node.status({ fill: 'yellow', shape: 'ring', text: 'Waiting for Venus D-Bus' })
      node.status({ fill: 'green', shape: 'dot', text: `${lastStateText} (#${device.iface.DeviceInstance})` })
    }

    device.on('registered', () => { venusReady = true; updateStatus() })
    device.on('disconnected', () => { venusReady = false; updateStatus() })
    device.on('error', err => { node.debug(`Venus D-Bus: ${err.message}`); venusReady = device.registered; updateStatus() })
    device.on('warning', msg => node.warn(msg))
    client.on('error', err => node.debug(`WLED ${host}: ${err.message}`))
    bridge.on('online', online => { wledOnline = online; updateStatus() })
    bridge.on('warning', msg => node.warn(msg))
    bridge.on('state', (payload, source) => {
      lastStateText = payload.on
        ? `On · ${payload.brightness}%${payload.preset ? ' · ' + payload.preset : ''}`
        : 'Off'
      updateStatus()
      node.send({ topic: name, payload, source })
    })

    node.on('input', (msg, send, done) => {
      try {
        bridge.handleInput(msg.payload)
        done()
      } catch (err) {
        done(err)
      }
    })

    node.on('close', (removed, done) => {
      bridge.stop()
      client.stop()
      device.close(removed).then(() => done(), () => done())
    })

    updateStatus()
    bridge.start()
  }

  RED.nodes.registerType('victron-wled', VictronWledNode)

  // ---- editor helpers -------------------------------------------------------

  const perm = RED.auth.needsPermission('victron-wled.read')

  RED.httpAdmin.get('/victron-wled/info', perm, async (req, res) => {
    let host
    try {
      host = normaliseHost(req.query.address)
    } catch (err) {
      return res.status(400).json({ error: err.message })
    }
    try {
      const client = new WledClient({ host })
      const info = await client.fetchInfo()
      res.json({
        name: info.name,
        version: info.ver,
        leds: info.leds?.count,
        rgbw: hasWhiteChannel(info),
        mac: info.mac
      })
    } catch (err) {
      res.status(502).json({ error: `Could not reach WLED at ${host}: ${err.message}` })
    }
  })

  RED.httpAdmin.get('/victron-wled/discover', perm, async (req, res) => {
    try {
      res.json(await discover({ timeoutMs: 3000 }))
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })
}
