/**
 * victron-tuya-master ("Tuya Master Switch"): one Venus OS switch that controls several
 * Tuya Switch nodes, through their own connections. On if any member (part) is on.
 */
const { createSwitchDevice, MasterSwitch, MemberSet, masterOutput, MASTER_MODES } = require('victron-virtual-switch-core')
const members = require('../lib/members')

function parseMembers (v) {
  let list = v
  if (typeof v === 'string') {
    try { list = JSON.parse(v || '[]') } catch (e) { list = [] }
  }
  return (Array.isArray(list) ? list : [])
    .filter(m => m && typeof m.node === 'string' && m.node)
    .map(m => ({ node: m.node, part: ['rgb', 'white'].includes(m.part) ? m.part : 'both' }))
}

module.exports = function (RED) {
  function VictronTuyaMasterNode (config) {
    RED.nodes.createNode(this, config)
    const node = this
    const mode = MASTER_MODES[config.mode] !== undefined ? config.mode : 'toggle'
    const name = config.name || 'Tuya Master Switch'
    const entries = parseMembers(config.members)

    const device = createSwitchDevice(RED, {
      id: node.id,
      customName: name,
      serial: 'master',
      outputs: [masterOutput(mode, { name, group: config.group, showUi: config.showUi })]
    })
    const set = new MemberSet(members, entries)
    const master = new MasterSwitch({ device, mode, members: set })

    let venusReady = false
    let info = { total: entries.length, missing: entries.length, lit: 0 }
    let on = false
    function updateStatus () {
      if (!entries.length) return node.status({ fill: 'yellow', shape: 'ring', text: 'Add member devices' })
      if (!venusReady) return node.status({ fill: 'yellow', shape: 'ring', text: 'Waiting for Venus D-Bus' })
      const present = info.total - info.missing
      const missing = info.missing ? ` · ${info.missing} missing` : ''
      node.status({
        fill: info.missing === info.total ? 'red' : (info.missing ? 'yellow' : 'green'),
        shape: on ? 'dot' : 'ring',
        text: `${on ? 'On' : 'Off'} · ${info.lit}/${present} on${missing} (#${device.iface.DeviceInstance})`
      })
    }

    device.on('registered', () => { venusReady = true; updateStatus() })
    device.on('disconnected', () => { venusReady = false; updateStatus() })
    device.on('error', err => { node.debug(`Venus D-Bus: ${err.message}`); venusReady = device.registered; updateStatus() })
    device.on('warning', msg => node.warn(msg))
    master.on('warning', msg => node.warn(msg))
    master.on('state', (payload, source, i) => {
      info = i
      on = payload.on
      updateStatus()
      node.send({ topic: name, payload, source })
    })

    node.on('input', (msg, send, done) => {
      try {
        master.handleInput(msg.payload)
        done()
      } catch (err) {
        done(err)
      }
    })

    node.on('close', (removed, done) => {
      master.stop()
      set.close()
      device.close(removed).then(() => done(), () => done())
    })

    updateStatus()
    master.start()
  }

  RED.nodes.registerType('victron-tuya-master', VictronTuyaMasterNode)
}
