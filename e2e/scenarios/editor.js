/**
 * Drives the real Node-RED editor in headless Chrome (Puppeteer) and checks the Tuya editors'
 * behaviour: the master's member rows (detection, manual types, parts, layout, saving), the Tuya
 * Switch node's account picker + Test, and the account's QR flow (the Tuya cloud's replies are
 * canned inside the browser; no real login happens).
 *
 * Needs: npm install (in e2e/) and `npm run install-browser`. CHROME_PATH overrides the browser.
 */
/* global RED, $ */ // used inside page.evaluate(), which runs in the browser
const { sleep } = require('../lib/harness')
const t = require('../lib/tuya-setup')

function loadPuppeteer () {
  try {
    return require('puppeteer')
  } catch (e) {
    throw new Error('Puppeteer is not installed: run `npm install` and `npm run install-browser` in e2e/')
  }
}

module.exports = async function (h, check) {
  const puppeteer = loadPuppeteer()
  const lights = await t.startLights()
  const { table, helm, salon, outlet, thermo } = lights
  // Above Helm saved with the wrong, detected type (as the cloud's DP list would give it);
  // Salon with a type chosen by hand
  await h.deploy([
    t.tab,
    t.accountNode(),
    t.switchNode('lTable', table),
    // saved with the wrong profile and no DP list: Test has to find the plug and keep its DPs
    t.switchNode('lOutlet', outlet, { profile: 'standard-light', dpIds: '', outputs: 1, wires: [[]] }),
    // a half-degree thermostat saved as a plug: Test has to find the thermostat and its unit
    t.switchNode('lThermo', thermo, { profile: 'switch-plug', dpIds: '', outputs: 1, tempScale: 'auto', y: 200, wires: [[]] }),
    t.masterNode('m1', 'Cabin', [
      { node: 'lTable', part: 'both' },
      t.accountRow(helm, { profile: 'standard-light', dpIds: ['20', '21', '22', '23', '24'] }),
      t.accountRow(salon, { profile: 'standard-light', profileManual: true })
    ], { layout: 'split', outputs: 2, wires: [[], []] })
  ])
  await sleep(3000)

  let browser
  try {
    browser = await puppeteer.launch({ headless: 'shell', executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] })
  } catch (err) {
    throw new Error(`Chrome didn't start (${err.message.split('\n')[0]}). Run \`npm run install-browser\` in e2e/; on Ubuntu/WSL also: sudo apt install libnss3 libnspr4 libasound2t64`)
  }
  try {
    const p = await browser.newPage()
    await p.setViewport({ width: 1400, height: 1000 })
    p.on('pageerror', e => check(`no page error (${e.message})`, false))
    let delayProfiles = 0
    await p.setRequestInterception(true)
    p.on('request', async req => {
      const u = req.url()
      if (u.endsWith('/victron-tuya/qr/start')) {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ token: 't1', svg: '<svg id="fakeqr"></svg>' }) })
      }
      if (u.endsWith('/victron-tuya/qr/poll')) {
        return req.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            done: true,
            devices: [
              { id: 'devNEW1', name: 'Deck light', localKey: 'nnnnnnnnnnnnnnnn', category: 'dj', dpIds: ['20', '21', '22', '23', '24'], homeName: 'Boat' },
              { id: 'devHUB', name: 'Hub', localKey: '', category: 'wg2' }
            ]
          })
        })
      }
      if (u.endsWith('/victron-tuya/profiles') && delayProfiles) await sleep(delayProfiles)
      req.continue()
    })

    await p.goto(h.url, { waitUntil: 'networkidle2' })
    await p.waitForFunction(() => window.RED && RED.nodes && RED.nodes.node('m1'), { timeout: 30000 })

    // headless clicks can land on Node-RED's shade overlay: click through jQuery instead
    const click = sel => p.evaluate(s => $(s).trigger('click'), sel)
    const closeTray = async (button = '#node-dialog-ok') => { await click(button); await sleep(600) }
    // editableList('items') holds jQuery objects: address rows with .each, not .eq
    const setRow = (index, cls, value) => p.evaluate((index, cls, value) => {
      $('#node-input-members-container').editableList('items').each(function (i) {
        if (i === index) $(this).find(cls).val(value).trigger('change')
      })
    }, index, cls, value)
    const masterRows = () => p.evaluate(() => $('#node-input-members-container').editableList('items').map(function () {
      const r = $(this)
      return {
        device: r.find('.victron-tuya-master-device option:selected').text(),
        type: r.find('.victron-tuya-master-profile').val() || '(detect)',
        partVisible: r.find('.victron-tuya-master-part').is(':visible'),
        part: r.find('.victron-tuya-master-part').val(),
        notes: r.find('.victron-tuya-master-profile').parent().find('div div').map(function () { return $(this).text() }).get().filter(Boolean),
        retry: r.find('button:contains("Retry")').is(':visible')
      }
    }).get())

    // 1. master editor
    await p.evaluate(() => RED.editor.edit(RED.nodes.node('m1')))
    await p.waitForSelector('.victron-tuya-master-device', { timeout: 15000 })
    await sleep(5000) // rows test their lights
    let rows = await masterRows()
    const [tableRow, helmRow, salonRow] = rows
    check('master: node row shows the Tuya Switch node', tableRow && tableRow.device === 'Above Table', tableRow)
    check('master: a wrongly saved row is detected as RGB + white', helmRow && /Detected: RGB \+ white/.test(helmRow.notes.join(' ')), helmRow)
    check('master: the detected RGB + white row shows the part choice', helmRow && helmRow.partVisible, helmRow)
    check('master: a type chosen by hand stays selected', salonRow && salonRow.type === 'standard-light', salonRow)
    check('master: its note says "chosen by hand"', salonRow && /chosen by hand/i.test(salonRow.notes.join(' ')), salonRow)
    check('master: no Retry button when detection worked', rows.every(r => !r.retry), rows.map(r => r.retry))
    const layout = await p.evaluate(() => ({ value: $('#node-input-layout').val(), split: $('.victron-tuya-master-split').is(':visible'), single: $('.victron-tuya-master-single').is(':visible') }))
    check('master: RGB + white layout shows the switch names, hides Control', layout.value === 'split' && layout.split && !layout.single, layout)
    check('master: RGB + white layout shows the part choice on every row', rows.every(r => r.partVisible), rows.map(r => r.partVisible))
    await setRow(1, '.victron-tuya-master-part', 'white')
    await closeTray()
    let saved = await p.evaluate(() => ({ members: JSON.parse(RED.nodes.node('m1').members), outputs: RED.nodes.node('m1').outputs }))
    check('master: Done keeps all members', saved.members.length === 3, saved.members)
    check('master: Done saves the detected type', saved.members[1].profile === 'dual-rgb-white-51' && !saved.members[1].profileManual, saved.members[1])
    check('master: Done saves the chosen part', saved.members[1].part === 'white', saved.members[1])
    check('master: Done keeps the hand-picked type', saved.members[2].profile === 'standard-light' && saved.members[2].profileManual === true, saved.members[2])
    check("master: Done keeps each row's port", saved.members[1].port === helm.port && saved.members[2].port === salon.port, saved.members.map(m => m.port))
    check('master: RGB + white layout has two outputs', saved.outputs === 2, saved.outputs)

    // 2. reopen, switch to one switch
    await p.evaluate(() => RED.editor.edit(RED.nodes.node('m1')))
    await p.waitForSelector('.victron-tuya-master-device', { timeout: 15000 })
    await sleep(1500)
    rows = await masterRows()
    check('master reopened: hand-picked type still selected', rows[2] && rows[2].type === 'standard-light', rows[2])
    check('master reopened: part still "white"', rows[1] && rows[1].part === 'white', rows[1])
    await p.evaluate(() => $('#node-input-layout').val('single').trigger('change'))
    await sleep(300)
    rows = await masterRows()
    check('master one-switch layout: part choice only on RGB + white lights', !rows[2].partVisible && rows[1].partVisible, rows.map(r => r.partVisible))
    await closeTray()
    saved = await p.evaluate(() => ({ outputs: RED.nodes.node('m1').outputs, layout: RED.nodes.node('m1').layout }))
    check('master one-switch layout has one output', saved.layout === 'single' && saved.outputs === 1, saved)

    // 3. closing before the rows are built keeps the list
    delayProfiles = 4000
    const before = await p.evaluate(() => RED.nodes.node('m1').members)
    await p.evaluate(() => RED.editor.edit(RED.nodes.node('m1')))
    await sleep(800)
    await closeTray()
    delayProfiles = 0
    const after = await p.evaluate(() => RED.nodes.node('m1').members)
    check('master: Done before the rows appear keeps the member list', before === after && JSON.parse(after).length === 3, { before, after })
    await sleep(4000)

    // 4. Tuya Switch node: account picker and Test
    await p.evaluate(() => RED.editor.edit(RED.nodes.node('lTable')))
    await p.waitForSelector('#victron-tuya-device-pick', { timeout: 15000 })
    await sleep(800)
    const pick = await p.evaluate(() => ({
      visible: $('#victron-tuya-device-pick').is(':visible'),
      options: $('#victron-tuya-device-pick option').map(function () { return $(this).text() }).get(),
      selected: $('#victron-tuya-device-pick').val(),
      keyHidden: !$('#node-input-localKey').is(':visible')
    }))
    check('switch node: the light picker lists the account\'s devices', pick.visible && pick.options.some(o => /Above Helm/.test(o)), pick)
    check('switch node: its device is selected and the key field hidden', pick.selected === table.def.id && pick.keyHidden, pick)
    await p.evaluate(() => $('#node-input-profile').val('standard-light').trigger('change'))
    await click('#victron-tuya-test')
    await p.waitForFunction(() => /OK, protocol|Could not/.test($('#victron-tuya-test-result').text()), { timeout: 20000 })
    const test = await p.evaluate(() => ({ result: $('#victron-tuya-test-result').text(), profile: $('#node-input-profile').val() }))
    check('switch node: Test detects RGB + white', test.profile === 'dual-rgb-white-51', test)
    await closeTray()
    saved = await p.evaluate(() => ({ outputs: RED.nodes.node('lTable').outputs, profile: RED.nodes.node('lTable').profile }))
    check('switch node: RGB + white saves two outputs', saved.outputs === 2 && saved.profile === 'dual-rgb-white-51', saved)

    // 4b. Tuya Switch node for the smart plug
    await p.evaluate(() => RED.editor.edit(RED.nodes.node('lOutlet')))
    await p.waitForSelector('#victron-tuya-test', { timeout: 15000 })
    await sleep(800)
    await click('#victron-tuya-test')
    await p.waitForFunction(() => /OK, protocol|Could not/.test($('#victron-tuya-test-result').text()), { timeout: 20000 })
    const plugTest = await p.evaluate(() => ({
      result: $('#victron-tuya-test-result').text(),
      profile: $('#node-input-profile').val(),
      dpIds: $('#node-input-dpIds').val(),
      dpRowVisible: $('#node-input-dpIds').is(':visible'),
      pollVisible: $('#node-input-pollSeconds').is(':visible'),
      kelvinHidden: !$('#node-input-kelvinMin').is(':visible')
    }))
    check('switch node: Test detects the smart plug', plugTest.profile === 'switch-plug', plugTest)
    check('switch node: the plug keeps its DP list (and shows it)', plugTest.dpRowVisible && plugTest.dpIds.split(',').includes('38') && plugTest.dpIds.split(',').includes('1'), plugTest)
    check('switch node: a plug shows the readings interval, not the white range', plugTest.pollVisible && plugTest.kelvinHidden, plugTest)
    await closeTray()
    saved = await p.evaluate(() => ({ outputs: RED.nodes.node('lOutlet').outputs, profile: RED.nodes.node('lOutlet').profile, dpIds: RED.nodes.node('lOutlet').dpIds }))
    check('switch node: the plug saves one output and its DPs', saved.outputs === 1 && saved.profile === 'switch-plug' && saved.dpIds.includes('38'), saved)

    // 4c. Tuya Switch node for a thermostat saved as a plug
    await p.evaluate(() => RED.editor.edit(RED.nodes.node('lThermo')))
    await p.waitForSelector('#victron-tuya-test', { timeout: 15000 })
    await sleep(800)
    await click('#victron-tuya-test')
    await p.waitForFunction(() => /OK, protocol|Could not/.test($('#victron-tuya-test-result').text()), { timeout: 20000 })
    const thermoTest = await p.evaluate(() => ({
      result: $('#victron-tuya-test-result').text(),
      profile: $('#node-input-profile').val(),
      tempScale: $('#node-input-tempScale').val(),
      unitVisible: $('#node-input-tempScale').is(':visible'),
      rangeVisible: $('#node-input-setpointMin').is(':visible'),
      pollHidden: !$('#node-input-pollSeconds').is(':visible')
    }))
    check('switch node: Test detects the thermostat (category wk)', thermoTest.profile === 'thermostat', thermoTest)
    check('switch node: Test fills in the half-degree unit and says so', thermoTest.tempScale === '2' && /Temperature unit: Half/.test(thermoTest.result), thermoTest)
    check('switch node: thermostat settings shown, plug readings hidden', thermoTest.unitVisible && thermoTest.rangeVisible && thermoTest.pollHidden, thermoTest)
    await closeTray()
    saved = await p.evaluate(() => { const n = RED.nodes.node('lThermo'); return { profile: n.profile, tempScale: n.tempScale, setpointMin: n.setpointMin, outputs: n.outputs } })
    check('switch node: the thermostat saves its profile and unit', saved.profile === 'thermostat' && saved.tempScale === '2' && saved.outputs === 1, saved)

    // 5. account: QR flow (canned cloud replies)
    await p.evaluate(() => RED.editor.editConfig('', 'victron-tuya-account', 'acct1'))
    await p.waitForSelector('#victron-tuya-qr-start', { timeout: 15000 })
    await p.type('#node-config-input-userCode', 'abc123')
    await click('#victron-tuya-qr-start')
    await p.waitForSelector('#fakeqr', { timeout: 10000 })
    check('account: QR code shown', true)
    await p.waitForFunction(() => /Logged in and out again/.test($('#victron-tuya-qr-status').text()), { timeout: 15000 })
    const acct = await p.evaluate(() => ({
      list: $('#victron-tuya-account-devices').text(),
      devices: JSON.parse($('#node-config-input-devices').val()),
      keys: JSON.parse($('#node-config-input-keys').val())
    }))
    check('account: devices with a key are listed, the hub without one skipped', acct.devices.length === 1 && acct.devices[0].id === 'devNEW1' && /Deck light/.test(acct.list), acct)
    check('account: the key goes into the credential field', acct.keys.devNEW1 === 'nnnnnnnnnnnnnnnn' && !('devHUB' in acct.keys), acct.keys)
    await closeTray('#node-config-dialog-ok')
    const acctSaved = await p.evaluate(() => { const n = RED.nodes.node('acct1'); return { devices: JSON.parse(n.devices), keyInDevices: n.devices.includes('nnnnnnnnnnnnnnnn') } })
    check('account: Update saves the device list', acctSaved.devices.length === 1 && acctSaved.devices[0].name === 'Deck light', acctSaved)
    check("account: the key is not in the flow's device list", !acctSaved.keyInDevices, acctSaved)

    // 6. the user code is remembered: reopen, deploy, reload the editor
    const userCodeShown = async () => {
      await p.evaluate(() => RED.editor.editConfig('', 'victron-tuya-account', 'acct1'))
      await p.waitForSelector('#node-config-input-userCode', { timeout: 15000 })
      await sleep(500)
      const v = await p.evaluate(() => $('#node-config-input-userCode').val())
      await click('#node-config-dialog-cancel')
      await sleep(500)
      return v
    }
    check('account: the user code is filled in when reopened', (await userCodeShown()) === 'abc123')
    const deployed = await p.evaluate(() => new Promise(resolve => {
      RED.events.on('deploy', () => resolve(true))
      RED.deploy.save ? RED.deploy.save() : $('#red-ui-header-button-deploy').trigger('click')
      setTimeout(() => resolve(false), 10000)
    }))
    check('editor: deploy', deployed)
    await sleep(1500)
    await p.reload({ waitUntil: 'networkidle2' })
    await p.waitForFunction(() => window.RED && RED.nodes && RED.nodes.node('acct1'), { timeout: 30000 })
    check('account: the user code is still filled in after deploy and reload', (await userCodeShown()) === 'abc123')
    const flowsText = await p.evaluate(() => fetch('flows', { headers: { 'Node-RED-API-Version': 'v2' } }).then(r => r.text()))
    check('account: the user code is not in the flow (credentials only)', !flowsText.includes('abc123'))

    // 7. output label and a new node's account
    const labels = await p.evaluate(() => {
      const def = RED.nodes.getType('victron-tuya')
      return {
        plug: def.outputLabels.call({ profile: 'switch-plug' }, 0),
        standard: def.outputLabels.call({ profile: 'standard-light' }, 0),
        dual: [0, 1].map(i => def.outputLabels.call({ profile: 'dual-rgb-white-51' }, i))
      }
    })
    check('switch node: output label is "state" (RGB/white for RGB + white lights)', labels.plug === 'state' && labels.standard === 'state' && labels.dual.join() === 'RGB,white', labels)
    const newNode = await p.evaluate(() => {
      // like dropping a new node from the palette: defaults applied, no account, no device yet
      const r = RED.nodes.import([{ id: 'newTuya', type: 'victron-tuya', z: RED.workspaces.active(), x: 200, y: 300, wires: [[]] }], { applyNodeDefaults: true, markChanged: true })
      RED.view.redraw(true)
      return !!r && !!RED.nodes.node('newTuya')
    })
    await sleep(500)
    await p.evaluate(() => RED.editor.edit(RED.nodes.node('newTuya')))
    await p.waitForSelector('#victron-tuya-device-pick', { timeout: 15000 })
    await sleep(800)
    const fresh = await p.evaluate(() => ({
      account: $('#node-input-account').val(),
      pickerVisible: $('#victron-tuya-device-pick').is(':visible'),
      keyHidden: !$('#node-input-localKey').is(':visible')
    }))
    check('switch node: a new node gets the first account', newNode && fresh.account === 'acct1' && fresh.pickerVisible && fresh.keyHidden, fresh)
    await click('#node-dialog-cancel')
    await sleep(500)
    await p.evaluate(() => {
      RED.nodes.import([{ id: 'manualTuya', type: 'victron-tuya', z: RED.workspaces.active(), name: 'Manual', account: '', deviceId: 'devMANUALxxxxxxxxxxxxx', ip: '127.0.0.1', profile: 'switch-plug', x: 200, y: 360, wires: [[]] }], { applyNodeDefaults: true, markChanged: true })
      RED.view.redraw(true)
    })
    await sleep(500)
    await p.evaluate(() => RED.editor.edit(RED.nodes.node('manualTuya')))
    await p.waitForSelector('#node-input-localKey', { timeout: 15000 })
    await sleep(800)
    const manual = await p.evaluate(() => ({ account: $('#node-input-account').val(), keyVisible: $('#node-input-localKey').is(':visible') }))
    check('switch node: a saved node with a manual key keeps it (no account forced)', (manual.account === '_ADD_' || !manual.account) && manual.keyVisible, manual)
    await click('#node-dialog-cancel')
  } finally {
    await browser.close()
    await lights.close()
  }
}
