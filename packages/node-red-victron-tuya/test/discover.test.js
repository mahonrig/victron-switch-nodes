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

test('ignores app requests and uses the source address when the payload has no ip', () => {
  const { encode6699 } = require('../lib/discover')
  expect(parseBroadcast(encode6699({ from: 'app', ip: '10.0.0.2' }))).toBeNull()
  const { ip, ...noIp } = info
  expect(ip).toBeDefined()
  expect(parseBroadcast(broadcast35(noIp), { address: '10.0.0.9' })).toMatchObject({ ip: '10.0.0.9' })
})

test('discover asks 3.5 devices to identify themselves and collects their answer', async () => {
  const dgram = require('dgram')
  const { discover, decode6699 } = require('../lib/discover')
  const freePort = () => new Promise(resolve => {
    const s = dgram.createSocket('udp4')
    s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  const listenPort = await freePort()
  // a fake 3.5 light: answers REQ_DEVINFO requests on its "port 7000"
  const light = dgram.createSocket('udp4')
  const requests = []
  light.on('message', (msg, rinfo) => {
    const req = decode6699(msg)
    requests.push({ cmd: msg.readUInt32BE(10), req })
    if (req.from === 'app') light.send(broadcast35({ ...info, ip: undefined }), listenPort, '127.0.0.1')
  })
  await new Promise(resolve => light.bind(0, '127.0.0.1', resolve))

  const res = await discover({
    timeoutMs: 600,
    requestIntervalMs: 200,
    ports: [listenPort],
    requestPort: light.address().port,
    interfaces: [{ address: '127.0.0.1', broadcast: '127.0.0.1' }]
  })
  light.close()
  expect(requests[0]).toEqual({ cmd: 0x25, req: { from: 'app', ip: '127.0.0.1' } })
  expect(res.errors).toEqual([])
  expect(res.devices).toEqual([{ id: info.gwId, ip: '127.0.0.1', version: '3.5', productKey: 'e1n24gd0' }])
})

test('ignores garbage', () => {
  expect(parseBroadcast(Buffer.from('hello world, this is not tuya'))).toBeNull()
  expect(parseBroadcast(Buffer.alloc(10))).toBeNull()
})
