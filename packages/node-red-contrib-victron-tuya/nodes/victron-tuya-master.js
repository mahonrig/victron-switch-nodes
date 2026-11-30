/**
 * victron-tuya-master ("Tuya Master Switch"): one Venus OS switch that controls several
 * Tuya Switch nodes, through their own connections. On if any member (part) is on.
 */
const { createSwitchDevice, MasterSwitch, masterOutput, MASTER_MODES } = require('victron-virtual-switch-core')
const members = require('../lib/members')
const { TuyaMemberSet } = require('../lib/master-members')

function parseMembers (v) {
  if (typeof v !== 'string') return Array.isArray(v) ? v : []
  try { return JSON.parse(v || '[]') } catch (e) { return [] }
}

// whether Node-RED has finished starting the flows at least once (direct connections wait for
// that, so a Tuya Switch node in the same deploy gets the device's connection first)
let flowsStartedOnce = false

module.exports = function (RED) {
  function VictronTuyaMasterNode (config) {
    RED.nodes.createNode(this, config)
    const node = this
    const mode = MASTER_MODES[config.mode] !== undefined ? config.mode : 'toggle'
    const name = config.name || 'Tuya Master Switch'
    const set = new TuyaMemberSet(members, parseMembers(config.members), { getAccount: id => RED.nodes.getNode(id) })
    const entries = set.entries

    const device = createSwitchDevice(RED, {
      id: node.id,
      customName: name,
      serial: 'master',
      outputs: [masterOutput(mode, { name, group: config.group, showUi: config.showUi })]
    })
    const master = new MasterSwitch({ device, mode, members: set })
    set.on('warning', msg => node.warn(msg))
    const onFlowsStarted = () => { flowsStartedOnce = true; set.startDirect() }
    RED.events.once('flows:started', onFlowsStarted)
    // a node added by a "modified nodes" deploy also gets the event; if flows are already
    // running and no event comes, start anyway
    const fallback = setTimeout(() => { if (flowsStartedOnce) set.startDirect() }, 3000)

    let venusReady = false
    let info = { total: entries.length, missing: entries.length, lit: 0 }
    let on = false
    function updateStatus () {
      if (!entries.length) return node.status({ fill: 'yellow', shape: 'ring', text: 'Add member devices' })
      if (!venusReady) return node.status({ fill: 'yellow', shape: 'ring', text: 'Waiting for Venus D-Bus' })
      const present = info.total - info.missing
      const problems = set.problems()
      let missing = ''
      if (problems.length) missing = ` · ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1})` : ''}`
      else if (info.missing) missing = ` · ${info.missing} connecting`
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
    set.on('change', () => updateStatus())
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
      clearTimeout(fallback)
      RED.events.removeListener('flows:started', onFlowsStarted)
      master.stop()
      set.close()
      device.close(removed).then(() => done(), () => done())
    })

    updateStatus()
    master.start()
  }

  RED.nodes.registerType('victron-tuya-master', VictronTuyaMasterNode)
}
