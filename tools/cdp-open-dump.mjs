// Open the running conversation, then dump the composer dock at an arbitrary
// viewport width. Usage: node tools/cdp-open-dump.mjs <tokenUrl> <width> [png]
import fs from 'node:fs'

const CDP = 'http://127.0.0.1:9333'
const TOKEN_URL = process.argv[2]
const WIDTH = Number(process.argv[3] ?? 1095)
const OUT_PNG = process.argv[4] ?? `C:/tmp/dock-${WIDTH}.png`
const HEIGHT = Number(process.env.DOCK_H ?? 760)

const pages = await (await fetch(`${CDP}/json/list`)).json()
const target = pages.find((p) => p.type === 'page')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }) })
let seq = 0
const pending = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
function send(method, params) {
  const id = ++seq
  ws.send(JSON.stringify({ id, method, params }))
  return new Promise((r) => pending.set(id, r))
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) return { exception: r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text }
  return r.result?.result?.value
}

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.navigate', { url: TOKEN_URL })
await sleep(9000)
const open = await evaluate(`(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms))
  const rows = [...document.querySelectorAll('[role="treeitem"]')]
  const row = rows.find(r => (r.textContent || '').includes('模型限额'))
  if (row) row.click()
  await sleep(4000)
  const dock = document.querySelector('[data-composer-dock]')
  return { clicked: Boolean(row), kids: dock ? dock.children.length : -1, text: dock ? (dock.textContent || '').trim().slice(0, 80) : null }
})()`)
console.log('open:', JSON.stringify(open))

await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false })
await sleep(2500)

const dump = `(() => {
  const dock = document.querySelector('[data-composer-dock]')
  if (!dock) return { error: 'no dock' }
  const cs = getComputedStyle(dock)
  const items = [...dock.querySelectorAll('*')].filter((el) => (el.textContent || '').trim() && el.children.length === 0)
  const boxes = items.map((el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return { text: (el.textContent || '').trim().slice(0, 30), x: +r.x.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), top: +r.top.toFixed(1), cy: +((r.top + r.bottom) / 2).toFixed(1), fontSize: s.fontSize, display: s.display }
  })
  const rows = []
  for (const b of boxes) {
    const row = rows.find((r) => Math.abs(r.cy - b.cy) < 8)
    if (row) row.items.push(b); else rows.push({ cy: b.cy, items: [b] })
  }
  const pill = document.querySelector('.quota-resume-pill')
  const pillRect = pill ? pill.getBoundingClientRect() : null
  return {
    viewport: { w: innerWidth, dpr: devicePixelRatio, small: matchMedia('(max-width: 700px)').matches },
    dock: { display: cs.display, alignItems: cs.alignItems, columnGap: cs.columnGap, width: +dock.getBoundingClientRect().width.toFixed(1) },
    pill: pillRect ? { x: +pillRect.x.toFixed(1), w: +pillRect.width.toFixed(1), h: +pillRect.height.toFixed(1), display: getComputedStyle(pill).display, build: pill.getAttribute('data-quota-build'), text: (pill.textContent || '').replace(/\\s+/g, ' ').slice(0, 60) } : null,
    rows: rows.map((r) => ({ cy: r.cy, items: r.items.map((i) => i.text) })),
    build: (document.querySelector('[data-quota-build]') || { getAttribute: () => null }).getAttribute('data-quota-build'),
  }
})()`
const value = await evaluate(dump)
console.log(JSON.stringify(value, null, 2))
const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
if (shot.result?.data) {
  fs.writeFileSync(OUT_PNG, Buffer.from(shot.result.data, 'base64'))
  console.log('screenshot:', OUT_PNG)
}
ws.close()
