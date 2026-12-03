/** Small helpers shared by the Tuya light profiles. */
const { color } = require('@offgridgalaxy/victron-virtual-switch-core')
const { clamp } = color

/** Tuya 0-1000 → Venus 0-100 (integers). */
function to100 (v) {
  return clamp(Math.round((Number(v) || 0) / 10), 0, 100)
}

/** Venus 0-100 → Tuya 10-1000 (Tuya lights don't accept 0 brightness; use State to switch off). */
function to1000 (v, min = 10) {
  return clamp(Math.round(Number(v) * 10), min, 1000)
}

/** Tuya colour temperature 0-1000 (0 = warm) ↔ Kelvin over [minK, maxK]. */
function tempToKelvin (t, minK, maxK) {
  return Math.round(minK + clamp(Number(t) || 0, 0, 1000) * (maxK - minK) / 1000)
}

function kelvinToTemp (k, minK, maxK) {
  if (maxK === minK) return 0
  return clamp(Math.round((Number(k) - minK) * 1000 / (maxK - minK)), 0, 1000)
}

function kelvinRange (config) {
  const minK = Number(config?.kelvinMin) || 2200
  const maxK = Number(config?.kelvinMax) || 6500
  return minK < maxK ? [minK, maxK] : [2200, 6500]
}

/** Parse true/false/1/0/'on'/'off'/'toggle' → true | false | 'toggle' | undefined. */
function parseOnValue (v) {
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

function numberOr (v, fallback) {
  const n = Number(v)
  return v !== undefined && v !== null && Number.isFinite(n) ? n : fallback
}

module.exports = { clamp, to100, to1000, tempToKelvin, kelvinToTemp, kelvinRange, parseOnValue, numberOr }
