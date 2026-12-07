// The binary containers a format report travels in: a ZIP, and the import table of a PE.
//
// Nothing here knows what a report is. crc32 and zipBuffer build a container, readCapped bounds how much
// of a file is looked at, and zipEntryNames and peImports answer what a container names. They sit apart
// from the delivery path that uses them so a second caller can appear without touching the report.

import fs from "node:fs";
import { deflateRawSync } from "node:zlib";

// CRC-32 (required by ZIP) - tiny table-driven version, no dependency.
export const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// Minimal ZIP writer (deflate, UTF-8 names) so the report opens everywhere, dependency-free.
export function zipBuffer(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = Buffer.from(e.data, "utf8");
    const packed = deflateRawSync(data);
    const useDeflate = packed.length < data.length;
    const body = useDeflate ? packed : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

export function readCapped(filePath, maxBytes) {
  try {
    const fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    const n = Math.min(size, maxBytes);
    const b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, 0);
    fs.closeSync(fd);
    return b;
  } catch {
    return null;
  }
}

// Entry names inside a ZIP/OPC container (local file headers).
export function zipEntryNames(buf, max = 400) {
  const out = [];
  let i = 0;
  while (i + 30 <= buf.length && out.length < max) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x03 && buf[i + 3] === 0x04) {
      const compSize = buf.readUInt32LE(i + 18);
      const nameLen = buf.readUInt16LE(i + 26);
      const extraLen = buf.readUInt16LE(i + 28);
      if (i + 30 + nameLen <= buf.length) {
        const nm = buf.subarray(i + 30, i + 30 + nameLen).toString("utf8");
        if (nm) out.push(nm);
        i += 30 + nameLen + extraLen + compSize;
        continue;
      }
    }
    i++;
  }
  return out;
}

// PE import table: the DLL names an executable/library depends on (Windows side of a
// dependency graph). Bounded and defensive - any malformed header returns null.
export function peImports(buf, maxDlls = 64) {
  try {
    if (!buf || buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) return null;
    const peOff = buf.readUInt32LE(0x3c);
    if (peOff + 24 > buf.length || buf.readUInt32LE(peOff) !== 0x00004550) return null;
    const coff = peOff + 4;
    const numSections = buf.readUInt16LE(coff + 2);
    const optSize = buf.readUInt16LE(coff + 16);
    const opt = coff + 20;
    const ddOff = opt + (buf.readUInt16LE(opt) === 0x20b ? 112 : 96);
    if (ddOff + 16 > buf.length) return null;
    const importRva = buf.readUInt32LE(ddOff + 8);
    if (!importRva) return null;
    const secOff = opt + optSize;
    const sections = [];
    for (let i = 0; i < numSections && i < 96; i++) {
      const s = secOff + i * 40;
      if (s + 40 > buf.length) break;
      sections.push({ va: buf.readUInt32LE(s + 12), vsize: buf.readUInt32LE(s + 8), raw: buf.readUInt32LE(s + 20), rawSize: buf.readUInt32LE(s + 16) });
    }
    const rva2off = (rva) => {
      for (const s of sections) if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rawSize)) return s.raw + (rva - s.va);
      return null;
    };
    const desc = rva2off(importRva);
    if (desc == null) return null;
    const out = [];
    for (let i = 0; i < 256; i++) {
      const d = desc + i * 20;
      if (d + 20 > buf.length) break;
      const nameRva = buf.readUInt32LE(d + 12);
      if (!nameRva) break;
      const no = rva2off(nameRva);
      if (no == null || no >= buf.length) break;
      let end = no;
      while (end < buf.length && buf[end] !== 0 && end - no < 260) end++;
      const nm = buf.subarray(no, end).toString("latin1").trim();
      if (nm) out.push(nm);
      if (out.length >= maxDlls) break;
    }
    return out;
  } catch {
    return null;
  }
}
