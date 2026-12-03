/**
 * victron-tuya-master ("Tuya Master Switch"): controls several Tuya devices from the GX, through
 * their Tuya Switch nodes or (for account devices without a node) a shared direct connection.
 *
 * Layouts:
 *   single  one GX switch (on/off, dimmer, RGB or CCT); on if any member's selected part is on
 *   split   two GX switches like an RGB + white Tuya Switch node: an RGB colour wheel for the
 *           members' RGB parts and a white CCT wheel for their white parts
 */
const { createSwitchDevice, MasterSwitch, masterOutput, MASTER_MODES } = require('@offgridgalaxy/victron-virtual-switch-core')
const members = require('../lib/members')
const { TuyaMemberSet } = require('../lib/master-members')

function parseMembers (v) {
  if (typeof v !== 'string') return Array.isArray(v) ? v : []
  try { return JSON.parse(v || '[]') } catch (e) { return [] }
}

function parseOn (v) {
  if (v === true || v === 1 || v === '1') return true
  if (v === false || v === 0 || v === '0') return false
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'on' || s === 'true') return true
    if (s === 'off' || s === 'false') return false
    if (s === 'toggle') return 'toggle'
  }
  return undefined
}

// whether Node-RED has finished starting the flows at least once (direct connections wait for
// that, so a Tuya Switch node in the same deploy gets the device's connection first)
let flowsStartedOnce = false

module.exports = function (RED) {
  function VictronTuyaMasterNode (config) {
    RED.nodes.createNode(this, config)
    const node = this
    const split = config.layout === 'split'
    const name = config.name || 'Tuya Master Switch'
    const set = new TuyaMemberSet(members, parseMembers(config.members), { getAccount: id => RED.nodes.getNode(id) })
    const entries = set.entries
    const common = { group: config.group, showUi: config.showUi }

    // one MasterSwitch per GX switch: [{ part, master, members, info, on }]
    const switches = []
    let device
    if (split) {
      const rgbOut = masterOutput('rgb', { ...common, name: config.output1Name || `${name} RGB` })
      const whiteOut = { ...masterOutput('cct', { ...common, name: config.output2Name || `${name} white` }), key: 'output_2' }
      device = createSwitchDevice(RED, { id: node.id, customName: name, serial: 'master', outputs: [rgbOut, whiteOut] })
      for (const [part, key, mode] of [['rgb', 'output_1', 'rgb'], ['white', 'output_2', 'cct']]) {
        const view = set.view(part)
        switches.push({ part, members: view, master: new MasterSwitch({ device, mode, key, members: view }) })
      }
    } else {
      const mode = MASTER_MODES[config.mode] !== undefined ? config.mode : 'toggle'
      device = createSwitchDevice(RED, { id: node.id, customName: name, serial: 'master', outputs: [masterOutput(mode, { ...common, name })] })
      switches.push({ part: null, members: set, master: new MasterSwitch({ device, mode, members: set }) })
    }
    for (const s of switches) s.info = { total: s.members.entries.length, missing: s.members.entries.length, lit: 0 }

    set.on('warning', msg => node.warn(msg))
    const onFlowsStarted = () => { flowsStartedOnce = true; set.startDirect() }
    RED.events.once('flows:started', onFlowsStarted)
    // a node added by a "modified nodes" deploy also gets the event; if flows are already
    // running and no event comes, start anyway
    const fallback = setTimeout(() => { if (flowsStartedOnce) set.startDirect() }, 3000)

    let venusReady = false
    function updateStatus () {
      if (!entries.length) return node.status({ fill: 'yellow', shape: 'ring', text: 'Add member devices' })
      if (!venusReady) return node.status({ fill: 'yellow', shape: 'ring', text: 'Waiting for Venus D-Bus' })
      const problems = set.problems()
      const missingAny = switches.some(s => s.info.missing)
      const allMissing = switches.every(s => s.info.missing === s.info.total)
      const parts = switches.map(s => {
        const present = s.info.total - s.info.missing
        const label = s.part === 'rgb' ? 'RGB ' : s.part === 'white' ? 'White ' : ''
        return `${label}${s.on ? 'on' : 'off'} ${s.info.lit}/${present}`
      })
      let extra = ''
      if (problems.length) extra = ` · ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1})` : ''}`
      else if (missingAny) extra = ' · connecting'
      node.status({
        fill: allMissing ? 'red' : (missingAny ? 'yellow' : 'green'),
        shape: switches.some(s => s.on) ? 'dot' : 'ring',
        text: `${parts.join(' · ')}${extra} (#${device.iface.DeviceInstance})`
      })
    }

    device.on('registered', () => { venusReady = true; updateStatus() })
    device.on('disconnected', () => { venusReady = false; updateStatus() })
    device.on('error', err => { node.debug(`Venus D-Bus: ${err.message}`); venusReady = device.registered; updateStatus() })
    device.on('warning', msg => node.warn(msg))
    set.on('change', () => updateStatus())

    // split masters have one output per switch (once saved with the new editor)
    const splitOutputs = split && Number(config.outputs) === 2
    switches.forEach((s, index) => {
      s.master.on('warning', msg => node.warn(msg))
      s.master.on('state', (payload, source, info) => {
        s.info = info
        s.on = payload.on
        updateStatus()
        const msg = { topic: s.part || name, payload, source, master: name }
        if (splitOutputs) {
          const out = [null, null]
          out[index] = msg
          node.send(out)
        } else {
          node.send(msg)
        }
      })
    })

    node.on('input', (msg, send, done) => {
      try {
        const topic = typeof msg.topic === 'string' ? msg.topic.trim().toLowerCase() : ''
        const target = split ? switches.find(s => s.part === topic) : null
        if (target) {
          target.master.handleInput(msg.payload)
        } else if (switches.length > 1 && parseOn(msg.payload) === 'toggle') {
          // toggling the whole master: off if anything is on, else on
          const on = !switches.some(s => s.master.isOn())
          for (const s of switches) s.master.handleInput(on)
        } else {
          for (const s of switches) s.master.handleInput(msg.payload)
        }
        done()
      } catch (err) {
        done(err)
      }
    })

    node.on('close', (removed, done) => {
      clearTimeout(fallback)
      RED.events.removeListener('flows:started', onFlowsStarted)
      for (const s of switches) {
        s.master.stop()
        if (s.members !== set && s.members.close) s.members.close()
      }
      set.close()
      device.close(removed).then(() => done(), () => done())
    })

    updateStatus()
    for (const s of switches) s.master.start()
  }

  RED.nodes.registerType('victron-tuya-master', VictronTuyaMasterNode)
}
