const { Account, fromCloudDevices } = require('../lib/account')

const cloudList = [
  { id: 'dev2', name: 'Salon strip', localKey: 'b'.repeat(16), category: 'dj', productId: 'p2', homeName: 'Boat', dpIds: ['20', '21', '22', '23', '24'], online: true },
  { id: 'dev1', name: 'Galley table', localKey: 'a'.repeat(16), category: 'xdd', productId: 'p1', homeName: 'Boat', dpIds: ['20', '51'] },
  { id: 'hub', name: 'Hub', localKey: '', category: 'wg2' },
  { id: 'bad', name: 'Short key', localKey: 'abc' }
]

test('fromCloudDevices keeps devices with keys, sorted by name, without secrets in the list', () => {
  const { devices, keys } = fromCloudDevices(cloudList)
  expect(devices).toEqual([
    { id: 'dev1', name: 'Galley table', category: 'xdd', productId: 'p1', homeName: 'Boat', dpIds: ['20', '51'] },
    { id: 'dev2', name: 'Salon strip', category: 'dj', productId: 'p2', homeName: 'Boat', dpIds: ['20', '21', '22', '23', '24'] }
  ])
  expect(keys).toEqual({ dev1: 'a'.repeat(16), dev2: 'b'.repeat(16) })
  expect(JSON.stringify(devices)).not.toContain('aaaa')
})

test('Account round trip through JSON strings, as stored in the config node', () => {
  const { devices, keys } = fromCloudDevices(cloudList)
  const acc = new Account(JSON.stringify(devices), JSON.stringify(keys))
  expect(acc.devices.map(d => d.id)).toEqual(['dev1', 'dev2'])
  expect(acc.getKey('dev1')).toBe('a'.repeat(16))
  expect(acc.getKey('nope')).toBeNull()
  expect(acc.getDevice('dev2').category).toBe('dj')
  expect(acc.getDevice('nope')).toBeNull()
})

test('empty and malformed values', () => {
  expect(new Account('', undefined).devices).toEqual([])
  expect(new Account([], {}).getKey('x')).toBeNull()
  expect(() => new Account('{nope', '{}')).toThrow(/devices are not valid JSON/)
  expect(() => new Account('[]', 'nope')).toThrow(/keys are not valid JSON/)
  expect(() => new Account('{}', '{}')).toThrow(/malformed/)
})
