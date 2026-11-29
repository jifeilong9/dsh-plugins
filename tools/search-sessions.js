// Search DSH v4 session logs (multi-frame zstd jsonl) for a regex.
// usage: node search-sessions.js <regexp> [root]
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const os = require('os');

const re = new RegExp(process.argv[2], 'i');
const root = process.argv[3] || path.join(os.homedir(), '.dsh', 'sessions');
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decompressFrames(file) {
  const b = fs.readFileSync(file);
  const starts = [];
  let i = 0;
  while ((i = b.indexOf(MAGIC, i)) !== -1) { starts.push(i); i += 4; }
  const parts = [];
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : undefined;
    try {
      parts.push(zlib.zstdDecompressSync(b.subarray(starts[k], end)));
    } catch (e) {
      /* skip bad frame */
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

function walk(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/session\.v\d+\.jsonl(\.zstd)?$/.test(ent.name)) out.push(p);
  }
  return out;
}

const files = walk(root, []);
let hits = 0;
for (const file of files) {
  let text;
  try { text = decompressFrames(file); } catch { continue; }
  if (!re.test(text)) continue;
  const lines = text.split('\n');
  for (let ln = 0; ln < lines.length; ln++) {
    if (!re.test(lines[ln])) continue;
    hits++;
    console.log('=== ' + file + ' line ' + (ln + 1));
    console.log(lines[ln].slice(0, 1200));
    if (hits >= 60) { console.log('... hit cap'); process.exit(0); }
  }
}
console.log('hits:', hits, 'files:', files.length);
