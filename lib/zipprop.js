// 不解压整个 zip，只读出里面某个小文件（比如模块的 module.prop）。零依赖。
const fs = require('fs');
const zlib = require('zlib');

function readEntry(zipPath, name) {
  const buf = fs.readFileSync(zipPath);
  // 找 "中央目录结束" 记录
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip');
  let p = buf.readUInt32LE(eocd + 16);
  const n = buf.readUInt16LE(eocd + 10);
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const fname = buf.toString('utf8', p + 46, p + 46 + nl);
    if (fname === name || fname.endsWith('/' + name)) {
      const lnl = buf.readUInt16LE(local + 26), lel = buf.readUInt16LE(local + 28);
      const data = buf.subarray(local + 30 + lnl + lel, local + 30 + lnl + lel + csize);
      return (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    }
    p += 46 + nl + el + cl;
  }
  return null;
}

// module.prop → { id, name, version, versionCode, ... }
function moduleProp(zipPath) {
  const t = readEntry(zipPath, 'module.prop');
  return t ? parseProp(t) : null;
}
function parseProp(t) {
  const o = {};
  for (const line of String(t).split(/\r?\n/)) { const m = line.match(/^([\w.]+)=(.*)$/); if (m) o[m[1]] = m[2].trim(); }
  return o;
}

module.exports = { readEntry, moduleProp, parseProp };
