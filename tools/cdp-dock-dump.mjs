// Dump the real composer dock at a phone viewport: flattened boxes, computed
// styles, row grouping and a screenshot. Session must already be open.
import fs from 'node:fs'

const CDP = 'http://127.0.0.1:9333'
const OUT_PNG = process.argv[2] ?? 'C:/tmp/dock-phone.png'
const WIDTH = Number(process.env.DOCK_W ?? 400)
const HEIGHT = Number(process.env.DOCK_H ?? 900)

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

await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 3, mobile: true })
await sleep(2500)

const dump = `(() => {
  const dock = document.querySelector('[data-composer-dock]')
  if (!dock) return { error: 'no dock' }
  const cs = getComputedStyle(dock)
  const info = (el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return {
      tag: el.tagName,
      cls: String(el.className ?? '').slice(0, 46),
      display: s.display,
      fontSize: s.fontSize,
      lineHeight: s.lineHeight,
      alignSelf: s.alignSelf,
      verticalAlign: s.verticalAlign,
      padding: s.padding,
      x: +r.x.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1), cy: +((r.top + r.bottom) / 2).toFixed(1),
      text: (el.children.length === 0 ? (el.textContent || '') : '').trim().slice(0, 34),
    }
  }
  const walk = (root, depth = 0, out = []) => {
    for (const el of root.children) {
      const s = getComputedStyle(el)
      if (s.display === 'none') continue
      out.push({ depth, ...info(el), stat: el.getAttribute('data-composer-stat'), build: el.getAttribute('data-quota-build') })
      if (s.display !== 'contents') walk(el, depth + 1, out)
      else walk(el, depth + 1, out)
    }
    return out
  }
  const flat = walk(dock)
  // group into rows by vertical overlap of the leaf boxes
  const leaves = flat.filter((n) => n.text)
  const rows = []
  for (const leaf of leaves) {
    const row = rows.find((r) => Math.abs(r.cy - leaf.cy) < 8)
    if (row) row.items.push(leaf); else rows.push({ cy: leaf.cy, items: [leaf] })
  }
  return {
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio, small: matchMedia('(max-width: 700px)').matches },
    dock: { ...info(dock), flexWrap: cs.flexWrap, alignItems: cs.alignItems, justifyContent: cs.justifyContent, columnGap: cs.columnGap, rowGap: cs.rowGap },
    flat,
    rows: rows.map((r) => ({ cy: r.cy, items: r.items.map((i) => ({ text: i.text, cy: i.cy, top: i.top, bottom: i.bottom, fontSize: i.fontSize, tag: i.tag })) })),
    build: (document.querySelector('[data-quota-build]') || { getAttribute: () => null }).getAttribute('data-quota-build'),
  }
})()`
const value = await evaluate(dump)
fs.writeFileSync('C:/tmp/dock-phone.json', JSON.stringify(value, null, 2))
if (value?.rows) {
  console.log('viewport', value.viewport)
  console.log('dock', value.dock.display, 'align-items:', value.dock.alignItems, 'gap:', value.dock.columnGap, '/', value.dock.rowGap, 'build:', value.build)
  for (const row of value.rows) {
    console.log(`row cy=${row.cy}`)
    for (const item of row.items) console.log('   ', JSON.stringify(item))
  }
} else {
  console.log(JSON.stringify(value, null, 2))
}
const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
if (shot.result?.data) {
  fs.writeFileSync(OUT_PNG, Buffer.from(shot.result.data, 'base64'))
  console.log('screenshot:', OUT_PNG)
}
ws.close()
