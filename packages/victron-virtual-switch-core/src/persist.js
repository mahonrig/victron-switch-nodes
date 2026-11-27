/**
 * Persists the 'persist: true' properties of a switch device to a JSON file per node id,
 * so the GX shows the last known state after a Node-RED restart. Based on the approach in
 * node-red-contrib-victron src/nodes/persist.js (MIT, Victron Energy BV), simplified to a
 * debounced writer.
 */
const fs = require('fs')
const path = require('path')
const debug = require('debug')('victron-virtual-switch-core:persist')

function getPersistDir (RED, env = process.env) {
  if (RED?.settings?.victronSwitchCore?.persistLocation) return RED.settings.victronSwitchCore.persistLocation
  if (env.VICTRON_SWITCH_CORE_PERSIST_DIR) return env.VICTRON_SWITCH_CORE_PERSIST_DIR
  return path.join(RED?.settings?.userDir || process.cwd(), '.victron-switch-core')
}

function fileFor (dir, id) {
  return path.join(dir, `${String(id).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`)
}

/** Copy persisted values into iface, only for keys that are declared with persist. */
function loadState (dir, id, iface, ifaceDesc) {
  const fname = fileFor(dir, id)
  if (!fs.existsSync(fname)) return false
  try {
    const { state } = JSON.parse(fs.readFileSync(fname, 'utf8'))
    for (const key of Object.keys(state || {})) {
      if (ifaceDesc.properties[key]?.persist && state[key] !== undefined) iface[key] = state[key]
    }
    debug(`loaded state for ${id}`)
    return true
  } catch (err) {
    debug(`failed to load ${fname}: ${err.message}`)
    return false
  }
}

function saveState (dir, id, iface, ifaceDesc) {
  const state = {}
  for (const [key, desc] of Object.entries(ifaceDesc.properties)) {
    if (desc.persist && iface[key] !== undefined) state[key] = iface[key]
  }
  const fname = fileFor(dir, id)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(fname + '.tmp', JSON.stringify({ state }, null, 2), 'utf8')
    fs.renameSync(fname + '.tmp', fname)
  } catch (err) {
    debug(`failed to save ${fname}: ${err.message}`)
  }
}

function removeState (dir, id) {
  try { fs.unlinkSync(fileFor(dir, id)) } catch (e) {}
}

/** Returns { schedule(), flush(), cancel() } that saves at most once per delayMs. */
function createSaver (dir, id, iface, ifaceDesc, delayMs = 2000) {
  let timer = null
  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = null
    saveState(dir, id, iface, ifaceDesc)
  }
  return {
    schedule () {
      if (!timer) timer = setTimeout(flush, delayMs)
    },
    flush () { if (timer) flush() },
    cancel () { if (timer) clearTimeout(timer); timer = null }
  }
}

module.exports = { getPersistDir, loadState, saveState, removeState, createSaver, fileFor }
