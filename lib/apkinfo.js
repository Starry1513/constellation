// 读 APK 里的包名、版本号、应用名（不用 aapt）：APK 是 zip，取出二进制的 AndroidManifest.xml，解析 <manifest package versionCode versionName>
const fs = require('fs');
const zlib = require('zlib');

function zipEntry(buf, name) {
  // 从末尾找中央目录
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('不是 zip');
  let off = buf.readUInt32LE(eocd + 16), n = buf.readUInt16LE(eocd + 10);
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10), csize = buf.readUInt32LE(off + 20), nlen = buf.readUInt16LE(off + 28), xlen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32), lho = buf.readUInt32LE(off + 42);
    const fname = buf.toString('utf8', off + 46, off + 46 + nlen);
    if (fname === name) {
      const ln = buf.readUInt16LE(lho + 26), lx = buf.readUInt16LE(lho + 28), start = lho + 30 + ln + lx, data = buf.subarray(start, start + csize);
      return method === 0 ? data : zlib.inflateRawSync(data);
    }
    off += 46 + nlen + xlen + clen;
  }
  throw new Error('APK 里没有 ' + name);
}

// 二进制 XML（AXML）：字符串池 + 资源 id 表 + 元素；只读第一个 <manifest> 元素的属性
function parseManifest(x) {
  let strings = [], p = 8;
  const str = i => (i >= 0 && i < strings.length ? strings[i] : null);
  while (p < x.length) {
    const type = x.readUInt16LE(p), hsize = x.readUInt16LE(p + 2), size = x.readUInt32LE(p + 4);
    if (type === 0x0001) {   // 字符串池
      const count = x.readUInt32LE(p + 8), flags = x.readUInt32LE(p + 16), sStart = x.readUInt32LE(p + 20), utf8 = !!(flags & 0x100);
      for (let i = 0; i < count; i++) {
        let q = p + sStart + x.readUInt32LE(p + 28 + i * 4);
        if (utf8) {
          let l = x[q++]; if (l & 0x80) q++;           // utf16 长度
          let b = x[q++]; if (b & 0x80) b = ((b & 0x7f) << 8) | x[q++];
          strings.push(x.toString('utf8', q, q + b));
        } else {
          let l = x.readUInt16LE(q); q += 2; if (l & 0x8000) { l = ((l & 0x7fff) << 16) | x.readUInt16LE(q); q += 2; }
          strings.push(x.toString('utf16le', q, q + l * 2));
        }
      }
    } else if (type === 0x0102) {   // 元素开始
      const name = str(x.readInt32LE(p + 20));
      if (name === 'manifest') {
        const aStart = x.readUInt16LE(p + 24), aSize = x.readUInt16LE(p + 26), aCount = x.readUInt16LE(p + 28), out = {};
        for (let i = 0; i < aCount; i++) {
          const a = p + 16 + aStart + i * aSize, an = str(x.readInt32LE(a + 4)), raw = x.readInt32LE(a + 8), dtype = x[a + 15], data = x.readInt32LE(a + 16);
          out[an] = raw >= 0 ? str(raw) : (dtype === 0x10 || dtype === 0x11 ? data : str(data));
        }
        return { package: out.package, versionCode: +out.versionCode || 0, versionName: out.versionName != null ? String(out.versionName) : '' };
      }
    }
    p += size || hsize || 8;
  }
  throw new Error('manifest 里没找到 <manifest>');
}

function apkInfo(file) { return parseManifest(zipEntry(fs.readFileSync(file), 'AndroidManifest.xml')); }
module.exports = { apkInfo };
