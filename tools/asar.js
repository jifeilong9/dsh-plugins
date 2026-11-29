// Read/extract files from an Electron app.asar without Electron.
// usage:
//   node asar.js list <substr> [substr2 ...]
//   node asar.js get  <outDir> <substr> [substr2 ...]
//   node asar.js cat  <exactPath>
//   node asar.js grep <regex> [<substr> ...]
const fs = require('fs');
const path = require('path');

const CANDIDATES = [
  'D:/DeepSeek Harness/resources/app.asar',
  'C:/Program Files/DeepSeek Harness/resources/app.asar',
  path.join(process.env.LOCALAPPDATA || '', 'Programs/DeepSeek Harness/resources/app.asar'),
];
const ASAR = process.env.DSH_ASAR
  || CANDIDATES.find((candidate) => { try { return fs.existsSync(candidate); } catch { return false; } })
  || CANDIDATES[0];

function readHeader() {
  const fd = fs.openSync(ASAR, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const headerSize = head.readUInt32LE(4);
  const jsonSize = head.readUInt32LE(8);
  const raw = Buffer.alloc(jsonSize);
  fs.readSync(fd, raw, 0, jsonSize, 16);
  const text = raw.toString('utf8');
  const header = JSON.parse(text.slice(0, text.lastIndexOf('}') + 1));
  const dataStart = 8 + headerSize;
  const files = [];
  (function walk(node, prefix) {
    for (const [name, val] of Object.entries(node.files || {})) {
      const p = prefix ? prefix + '/' + name : name;
      if (val.files) walk(val, p);
      else files.push({ p, size: val.size, offset: val.offset === undefined ? undefined : parseInt(String(val.offset), 10), unpacked: Boolean(val.unpacked) });
    }
  })(header, '');
  return { fd, dataStart, files };
}

function readFile(data, f) {
  if (f.unpacked || f.offset === undefined) return null;
  const b = Buffer.alloc(f.size);
  fs.readSync(data.fd, b, 0, f.size, data.dataStart + f.offset);
  return b;
}

const [, , cmd, ...args] = process.argv;
const data = readHeader();
try {
  if (cmd === 'list') {
    const filters = args;
    const hits = data.files.filter((f) => !filters.length || filters.some((w) => f.p.includes(w)));
    for (const f of hits) console.log(f.size + '\t' + f.p + (f.unpacked ? '\tUNPACKED' : ''));
    console.log('total:', hits.length);
  } else if (cmd === 'get') {
    const [outDir, ...filters] = args;
    let n = 0;
    for (const f of data.files) {
      if (!filters.some((w) => f.p.includes(w))) continue;
      const b = readFile(data, f);
      if (!b) { console.log('SKIP unpacked:', f.p); continue; }
      const rel = f.p.replace(/[\\/]/g, '__');
      const dest = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, b);
      n++;
    }
    console.log('extracted:', n);
  } else if (cmd === 'cat') {
    const target = data.files.find((f) => f.p === args[0]);
    if (!target) { console.error('MISSING', args[0]); process.exitCode = 2; }
    else { const b = readFile(data, target); process.stdout.write(b ? b.toString('utf8') : '(unpacked)'); }
  } else if (cmd === 'grep') {
    const re = new RegExp(args[0]);
    const filters = args.slice(1);
    let hits = 0;
    for (const f of data.files) {
      if (filters.length && !filters.some((w) => f.p.includes(w))) continue;
      if (f.size > 4_000_000) continue;
      if (!/\.(ts|js|mjs|cjs|json|md|yml|yaml|txt)$/.test(f.p)) continue;
      const b = readFile(data, f);
      if (!b) continue;
      const lines = b.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) { console.log(f.p + ':' + (i + 1) + ': ' + lines[i].slice(0, 300)); hits++; if (hits > 400) { console.log('...diffuse'); process.exit(0); } }
      }
    }
    console.log('hits:', hits);
  } else {
    console.error('unknown command', cmd);
    process.exitCode = 1;
  }
} finally {
  fs.closeSync(data.fd);
}
