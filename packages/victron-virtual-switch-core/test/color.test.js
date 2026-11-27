const { hsbToRgb, rgbToHsb, rgbToHex, hexToRgb } = require('../src/color')

test('hsbToRgb primaries', () => {
  expect(hsbToRgb(0, 100, 100)).toEqual([255, 0, 0])
  expect(hsbToRgb(120, 100, 100)).toEqual([0, 255, 0])
  expect(hsbToRgb(240, 100, 100)).toEqual([0, 0, 255])
  expect(hsbToRgb(0, 0, 100)).toEqual([255, 255, 255])
  expect(hsbToRgb(360, 100, 100)).toEqual([255, 0, 0])
})

test('rgbToHsb returns integers and round-trips within 1 step', () => {
  for (let h = 0; h < 360; h += 7) {
    for (const s of [0, 30, 65, 100]) {
      const rgb = hsbToRgb(h, s, 100)
      const [h2, s2, b2] = rgbToHsb(...rgb)
      ;[h2, s2, b2].forEach(v => expect(Number.isInteger(v)).toBe(true))
      expect(b2).toBe(100)
      expect(Math.abs(s2 - s)).toBeLessThanOrEqual(1)
      if (s >= 30) {
        const dh = Math.min(Math.abs(h2 - h), 360 - Math.abs(h2 - h))
        expect(dh).toBeLessThanOrEqual(2)
      }
    }
  }
})

test('hex helpers', () => {
  expect(rgbToHex([255, 128, 0])).toBe('#ff8000')
  expect(hexToRgb('#FF8000')).toEqual([255, 128, 0])
  expect(hexToRgb('nope')).toBeNull()
})
