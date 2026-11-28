const crypto = require('crypto')
const { MessageParser } = require('tuyapi/lib/message-parser')
const { parseBroadcast, UDP_KEY } = require('../lib/discover')

const info = { ip: '192.168.10.183', gwId: 'eb0f1973b555fb4020tco2', active: 2, ability: 0, encrypt: true, productKey: 'e1n24gd0', version: '3.5' }

function broadcast35 (obj, withRetCode = false) {
  const plain = Buffer.concat([withRetCode ? Buffer.alloc(4) : Buffer.alloc(0), Buffer.from(JSON.stringify(obj))])
  const header = Buffer.alloc(18)
  header.writeUInt32BE(0x00006699, 0)
  header.writeUInt32BE(0, 6)
  header.writeUInt32BE(0x13, 10)
  header.writeUInt32BE(plain.length + 28, 14)
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-128-gcm', UDP_KEY, iv)
  c.setAAD(header.subarray(4, 18))
  const ct = Buffer.concat([c.update(plain), c.final()])
  return Buffer.concat([header, iv, ct, c.getAuthTag(), Buffer.from([0, 0, 0x99, 0x66])])
}

test('decodes protocol 3.5 broadcasts (0x6699 framing)', () => {
  expect(parseBroadcast(broadcast35(info))).toEqual({ id: info.gwId, ip: info.ip, version: '3.5', productKey: 'e1n24gd0' })
  expect(parseBroadcast(broadcast35(info, true))).toMatchObject({ id: info.gwId })
})

test('decodes protocol 3.3 broadcasts (0x55AA, AES-ECB)', () => {
  const msg = new MessageParser({ key: UDP_KEY, version: '3.3' }).encode({ data: { ...info, version: '3.3' }, commandByte: 19, sequenceN: 0 })
  expect(parseBroadcast(msg)).toMatchObject({ id: info.gwId, ip: info.ip, version: '3.3' })
})

test('ignores garbage', () => {
  expect(parseBroadcast(Buffer.from('hello world, this is not tuya'))).toBeNull()
  expect(parseBroadcast(Buffer.alloc(10))).toBeNull()
})
