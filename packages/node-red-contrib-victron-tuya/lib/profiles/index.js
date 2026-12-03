/**
 * Device profile registry. A profile maps one family of Tuya DP layouts to Venus outputs.
 * See dual-rgb-white-51.js for the interface.
 */
const profiles = [
  require('./dual-rgb-white-51'),
  require('./standard-light'),
  require('./switch-plug'),
  require('./dimmer'),
  require('./thermostat')
]

function getProfile (id) {
  return profiles.find(p => p.id === id) || null
}

/**
 * Best profile for a device.
 * @param {string} category Tuya category, e.g. 'xdd', 'dj', 'cz', 'tgq', 'wk' (optional; the dimmer and
 *   thermostat profiles rely on it)
 * @param {object|string[]} dps live DP values ({ '20': true, ... }) or a list of DP ids
 * @returns {{ profile, score }|null}
 */
function detectProfile (category, dps) {
  const ids = Array.isArray(dps) ? dps.map(String) : Object.keys(dps || {})
  const values = Array.isArray(dps) ? {} : (dps || {})
  let best = null
  for (const p of profiles) {
    const score = p.detect(category, ids, values)
    if (score > 0 && (!best || score > best.score)) best = { profile: p, score }
  }
  return best
}

function listProfiles () {
  return profiles.map(p => ({ id: p.id, label: p.label, signatureDps: p.signatureDps, usesDpIds: !!p.usesDpIds, polls: typeof p.pollDps === 'function', settings: p.settings || [] }))
}

/** Union of every profile's signature DPs: what to ask a light for when identifying it. */
function allSignatureDps () {
  return [...new Set(profiles.flatMap(p => p.signatureDps))].sort((a, b) => a - b)
}

module.exports = { getProfile, detectProfile, listProfiles, allSignatureDps, profiles }
