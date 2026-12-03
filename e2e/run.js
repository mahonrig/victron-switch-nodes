#!/usr/bin/env node
/**
 * Runs end-to-end scenarios: node run.js [wled] [tuya] [tuya-devices] [editor] [--verbose]
 * Each scenario gets a fresh D-Bus daemon, localsettings stand-in and Node-RED.
 */
const { Harness } = require('./lib/harness')

const SCENARIOS = {
  wled: require('./scenarios/wled'),
  tuya: require('./scenarios/tuya'),
  'tuya-devices': require('./scenarios/tuya-devices'),
  editor: require('./scenarios/editor')
}

async function main () {
  const args = process.argv.slice(2)
  const verbose = args.includes('--verbose')
  const names = args.filter(a => !a.startsWith('--'))
  const run = names.length ? names : ['wled', 'tuya', 'tuya-devices', 'editor']
  for (const n of run) if (!SCENARIOS[n]) throw new Error(`Unknown scenario "${n}". Choose from: ${Object.keys(SCENARIOS).join(', ')}`)

  let failed = 0
  let total = 0
  for (const name of run) {
    console.log(`\n=== ${name} ===`)
    const h = new Harness({ verbose })
    const check = (label, ok, detail) => {
      total++
      if (!ok) failed++
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === undefined ? '' : '   → ' + JSON.stringify(detail)}`)
    }
    try {
      await h.start()
      await SCENARIOS[name](h, check)
    } catch (err) {
      failed++
      total++
      console.log(`FAIL  ${name} aborted: ${err.message}`)
      if (!verbose) console.log('      (run with --verbose to see the D-Bus/Node-RED logs)')
    } finally {
      const problems = h.log.filter(l => /\[(error)\]|TypeError|ReferenceError/.test(l))
      if (problems.length) console.log('Node-RED errors:\n  ' + problems.slice(0, 10).join('\n  '))
      await h.stop()
    }
  }
  console.log(`\n${total - failed}/${total} checks passed`)
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(2) })
