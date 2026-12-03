/**
 * Pure mapping functions between WLED JSON state and Venus OS switch values.
 *
 * Venus side:
 *   output_1 (light): State 0/1, LightControls [Hue 0-360, Sat 0-100, Bri 0-100, White 0-100, CT K]
 *   output_2 (dropdown): Dimming = index into ['Solid', ...preset names]
 * WLED side: https://kno.wled.ge/interfaces/json-api/
 */
const { color } = require('@offgridgalaxy/victron-virtual-switch-core')
const { hsbToRgb, rgbToHsb, rgbToHex, hexToRgb, clamp } = color

const SOLID_LABEL = 'Solid'

/** Venus brightness 0-100 → WLED bri 1-255 (0 would switch WLED off, use State for that). */
function toWledBri (b) {
  return clamp(Math.round(Number(b) * 255 / 100), 1, 255)
}

/** WLED bri 0-255 → Venus 0-100, never 0 for a non-zero bri. */
function toVenusBri (bri) {
  const v = Number(bri) || 0
  return v > 0 ? clamp(Math.round(v * 100 / 255), 1, 100) : 0
}

/** The segment WLED's own UI controls: the main segment, else the first selected, else the first. */
function mainSegment (state) {
  const segs = Array.isArray(state?.seg) ? state.seg : (state?.seg ? [state.seg] : [])
  return segs.find(s => s && s.id === state.mainseg) || segs.find(s => s && s.sel) || segs[0] || {}
}

const EFFECT_KEYS = ['fx', 'pal', 'sx', 'ix', 'c1', 'c2', 'c3', 'o1', 'o2', 'o3', 'col']

/**
 * Fingerprint of what the strip is showing, ignoring on/off and brightness.
 * WLED resets `ps` to -1 on any change (including on/off and brightness), so this is used
 * to tell whether the last applied preset is still what's running.
 */
function effectSignature (state) {
  const segs = Array.isArray(state?.seg) ? state.seg : (state?.seg ? [state.seg] : [])
  return JSON.stringify(segs.map(seg => EFFECT_KEYS.map(k => seg?.[k] ?? null)))
}

/** True if the WLED device has a white channel (RGBW strips). */
function hasWhiteChannel (info) {
  const leds = info?.leds
  if (!leds) return false
  if (leds.rgbw === true) return true
  return typeof leds.lc === 'number' && (leds.lc & 0x02) !== 0
}

/** presets.json → [{ id, name }] sorted by id, without the empty slot 0 / deleted entries. */
function parsePresets (json) {
  if (!json || typeof json !== 'object') return []
  return Object.entries(json)
    .map(([id, p]) => ({ id: Number(id), p }))
    .filter(({ id, p }) => id > 0 && p && typeof p === 'object' && Object.keys(p).length > 0)
    .sort((a, b) => a.id - b.id)
    .map(({ id, p }) => ({ id, name: (typeof p.n === 'string' && p.n.trim()) ? p.n.trim() : `Preset ${id}` }))
}

function presetLabels (presets) {
  return [SOLID_LABEL, ...presets.map(p => p.name)]
}

/**
 * WLED state → Venus values.
 * @param {object} state WLED /json/state
 * @param {object} ctx { presets, rgbw, previous: previous LightControls }
 * @returns {{ State, LightControls, presetIndex, unknownPreset }}
 */
function wledToVenus (state, { presets = [], rgbw = false, previous } = {}) {
  const prev = Array.isArray(previous) && previous.length === 5 ? previous : [0, 0, 0, 0, 0]
  const seg = mainSegment(state)
  const col = Array.isArray(seg.col?.[0]) ? seg.col[0] : [0, 0, 0, 0]
  const [r, g, b] = col
  let h, s
  if (!r && !g && !b) {
    // black has no hue; keep what Venus had
    [h, s] = prev
  } else {
    [h, s] = rgbToHsb(r, g, b)
  }
  const w = rgbw ? clamp(Math.round((Number(col[3]) || 0) * 100 / 255), 0, 100) : 0
  const lightControls = [h, s, toVenusBri(state?.bri), w, prev[4] || 0]

  const ps = Number(state?.ps)
  let presetIndex = 0
  let unknownPreset = false
  if (ps > 0) {
    const idx = presets.findIndex(p => p.id === ps)
    if (idx >= 0) presetIndex = idx + 1
    else unknownPreset = true
  }
  return { State: state?.on ? 1 : 0, LightControls: lightControls, presetIndex, unknownPreset }
}

/** LightControls that differ only by conversion rounding are treated as equal. */
function nearlyEqualLightControls (a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 5 || b.length !== 5) return false
  const dh = Math.min(Math.abs(a[0] - b[0]), 360 - Math.abs(a[0] - b[0]))
  return dh <= 2 && Math.abs(a[1] - b[1]) <= 2 && Math.abs(a[2] - b[2]) <= 1 &&
    Math.abs(a[3] - b[3]) <= 1 && a[4] === b[4]
}

function colourCommand (h, s, w, rgbw) {
  const rgb = hsbToRgb(h, s, 100)
  return rgbw ? [...rgb, clamp(Math.round(Number(w) * 255 / 100), 0, 255)] : rgb
}

/**
 * Venus light output change → WLED command.
 * @param {object} changes { State?, LightControls? }
 * @param {object} ctx { previous: LightControls before the change, rgbw, effectActive }
 * @returns {object} WLED state patch (possibly empty)
 */
function venusLightToWled (changes, { previous, rgbw = false, effectActive = false } = {}) {
  const cmd = {}
  if (changes.State !== undefined) cmd.on = !!changes.State
  const lc = changes.LightControls
  if (Array.isArray(lc) && lc.length >= 4) {
    const prev = Array.isArray(previous) ? previous : []
    const [h, s, b, w] = lc
    if (b !== prev[2]) cmd.bri = toWledBri(b)
    const colourChanged = h !== prev[0] || s !== prev[1] || (rgbw && w !== prev[3])
    if (colourChanged) {
      cmd.seg = { col: [colourCommand(h, s, w, rgbw)] }
      // picking a colour while an effect/preset runs means "go solid"
      if (effectActive) cmd.seg.fx = 0
    }
  }
  return cmd
}

/**
 * Venus dropdown index → WLED command. Index 0 is "Solid" (stop the effect, keep colour).
 * @returns {object|null}
 */
function venusPresetToWled (index, presets = []) {
  const i = Number(index)
  if (!Number.isInteger(i) || i < 0) return null
  if (i === 0) return { seg: { fx: 0 } }
  const preset = presets[i - 1]
  return preset ? { ps: preset.id, on: true } : null
}

function parseOnValue (v) {
  if (v === true || v === 1 || v === '1') return true
  if (v === false || v === 0 || v === '0') return false
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'on' || s === 'true') return true
    if (s === 'off' || s === 'false') return false
    if (s === 'toggle' || s === 't') return 't'
  }
  return undefined
}

/**
 * Node input msg.payload → WLED command.
 * Accepts true/false/0/1/'on'/'off'/'toggle', or an object:
 *   { on, brightness (0-100), color ('#rrggbb' | [r,g,b]), white (0-100), preset (name | id | 'Solid'), wled: {raw WLED state} }
 * @returns {{ cmd: object, error?: string }}
 */
function inputToWled (payload, { presets = [], rgbw = false } = {}) {
  const simple = parseOnValue(payload)
  if (simple !== undefined) return { cmd: { on: simple } }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { cmd: {}, error: 'Unsupported payload: expected boolean, "on"/"off"/"toggle" or an object' }
  }

  const cmd = {}
  if (payload.on !== undefined) {
    const on = parseOnValue(payload.on)
    if (on === undefined) return { cmd: {}, error: `Invalid on value: ${JSON.stringify(payload.on)}` }
    cmd.on = on
  }
  if (payload.brightness !== undefined) {
    const b = Number(payload.brightness)
    if (!Number.isFinite(b)) return { cmd: {}, error: 'brightness must be a number 0-100' }
    if (b <= 0) cmd.on = false
    else cmd.bri = toWledBri(b)
  }
  if (payload.color !== undefined || payload.white !== undefined) {
    let rgb = null
    if (payload.color !== undefined) {
      rgb = Array.isArray(payload.color) ? payload.color.slice(0, 3).map(Number) : hexToRgb(payload.color)
      if (!rgb || rgb.length !== 3 || rgb.some(v => !Number.isFinite(v))) {
        return { cmd: {}, error: 'color must be "#rrggbb" or [r, g, b]' }
      }
      rgb = rgb.map(v => clamp(Math.round(v), 0, 255))
    }
    const col = rgb ? [...rgb] : []
    if (rgbw && payload.white !== undefined) {
      if (!rgb) return { cmd: {}, error: 'white needs color as well' }
      col[3] = clamp(Math.round(Number(payload.white) * 255 / 100), 0, 255)
    }
    if (col.length) cmd.seg = { col: [col], fx: 0 }
  }
  if (payload.preset !== undefined) {
    const p = payload.preset
    if (p === 0 || (typeof p === 'string' && p.trim().toLowerCase() === SOLID_LABEL.toLowerCase())) {
      cmd.seg = { ...(cmd.seg || {}), fx: 0 }
    } else {
      const byId = presets.find(x => x.id === Number(p))
      const byName = presets.find(x => typeof p === 'string' && x.name.toLowerCase() === p.trim().toLowerCase())
      const preset = byName || byId
      if (!preset) return { cmd: {}, error: `Unknown preset: ${JSON.stringify(p)}` }
      cmd.ps = preset.id
      if (cmd.on === undefined) cmd.on = true
    }
  }
  if (payload.wled && typeof payload.wled === 'object') Object.assign(cmd, payload.wled)
  return { cmd }
}

/** WLED state → the node's output payload. */
function normalisedState (state, { presets = [], rgbw = false } = {}) {
  const seg = mainSegment(state)
  const col = Array.isArray(seg.col?.[0]) ? seg.col[0] : [0, 0, 0]
  const ps = Number(state?.ps)
  const preset = ps > 0 ? presets.find(p => p.id === ps) : null
  const out = {
    on: !!state?.on,
    brightness: toVenusBri(state?.bri),
    color: rgbToHex(col),
    preset: ps > 0 ? (preset ? preset.name : `Preset ${ps}`) : null,
    presetId: ps > 0 ? ps : null,
    effect: seg.fx ?? null,
    palette: seg.pal ?? null
  }
  if (rgbw) out.white = clamp(Math.round((Number(col[3]) || 0) * 100 / 255), 0, 100)
  return out
}

module.exports = {
  SOLID_LABEL,
  toWledBri,
  toVenusBri,
  mainSegment,
  effectSignature,
  hasWhiteChannel,
  parsePresets,
  presetLabels,
  wledToVenus,
  nearlyEqualLightControls,
  venusLightToWled,
  venusPresetToWled,
  inputToWled,
  normalisedState
}
