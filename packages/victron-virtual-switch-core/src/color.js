/**
 * Colour conversions between Venus OS LightControls (HSB, 0-360 / 0-100 / 0-100)
 * and RGB (0-255). hsbToRgb is adapted from node-red-contrib-victron
 * src/services/color-utils.js (MIT, Victron Energy BV).
 */

function clamp (v, min, max) {
  return Math.max(min, Math.min(max, v))
}

/**
 * @param {number} h Hue 0-360
 * @param {number} s Saturation 0-100
 * @param {number} b Brightness 0-100
 * @returns {number[]} [r, g, b], each 0-255
 */
function hsbToRgb (h, s, b) {
  h = ((Number(h) % 360) + 360) % 360
  s = clamp(Number(s), 0, 100) / 100
  b = clamp(Number(b), 0, 100) / 100

  const c = b * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = b - c

  let r, g, bl
  if (h < 60) [r, g, bl] = [c, x, 0]
  else if (h < 120) [r, g, bl] = [x, c, 0]
  else if (h < 180) [r, g, bl] = [0, c, x]
  else if (h < 240) [r, g, bl] = [0, x, c]
  else if (h < 300) [r, g, bl] = [x, 0, c]
  else [r, g, bl] = [c, 0, x]

  return [r, g, bl].map(v => Math.round((v + m) * 255))
}

/**
 * @param {number} r 0-255
 * @param {number} g 0-255
 * @param {number} b 0-255
 * @returns {number[]} [h 0-360, s 0-100, b 0-100], integers
 */
function rgbToHsb (r, g, b) {
  r = clamp(Number(r) || 0, 0, 255) / 255
  g = clamp(Number(g) || 0, 0, 255) / 255
  b = clamp(Number(b) || 0, 0, 255) / 255

  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min

  let h = 0
  if (d !== 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6)
    else if (max === g) h = 60 * ((b - r) / d + 2)
    else h = 60 * ((r - g) / d + 4)
  }
  if (h < 0) h += 360

  const s = max === 0 ? 0 : d / max
  return [Math.round(h) % 360, Math.round(s * 100), Math.round(max * 100)]
}

function rgbToHex (rgb) {
  return '#' + rgb.slice(0, 3).map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('')
}

function hexToRgb (hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

module.exports = { hsbToRgb, rgbToHsb, rgbToHex, hexToRgb, clamp }
