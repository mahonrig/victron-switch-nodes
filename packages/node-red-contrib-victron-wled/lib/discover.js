/**
 * mDNS discovery of WLED devices (_wled._tcp.local), as in node-red-contrib-wled2's discover.
 * Each answering address is confirmed via /json/info.
 */
const debug = require('debug')('victron-wled:discover')

async function discover ({ timeoutMs = 3000, mdnsFactory, fetch = globalThis.fetch } = {}) {
  const mdns = (mdnsFactory || require('multicast-dns'))()
  const addresses = new Set()

  await new Promise(resolve => {
    mdns.on('response', (response) => {
      for (const rec of [...(response.answers || []), ...(response.additionals || [])]) {
        if (rec.type === 'A' && typeof rec.data === 'string') addresses.add(rec.data)
      }
    })
    mdns.on('error', err => debug('mdns error', err.message))
    mdns.query({ questions: [{ name: '_wled._tcp.local', type: 'PTR' }] })
    setTimeout(resolve, timeoutMs)
  })
  try { mdns.destroy() } catch (e) {}

  const devices = await Promise.all([...addresses].map(async address => {
    try {
      const res = await fetch(`http://${address}/json/info`, { signal: AbortSignal.timeout(2000) })
      if (!res.ok) return null
      const info = await res.json()
      if (!info || typeof info.ver !== 'string') return null // not a WLED
      return { address, name: info.name || address, version: info.ver }
    } catch (e) {
      return null
    }
  }))
  return devices.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name))
}

module.exports = { discover }
