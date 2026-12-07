// Declared identity: what a tool says about itself, read statically.
//
// Split out of index.js with the language catalogue. Every word here comes out of a file's own version
// resource by reading bytes: nothing is executed, so asking a compiler who it is cannot run it.

import fs from "node:fs";

// The same discipline a plugin catalogue uses on a binary: read the file's own headers and resources,
// and never load, link, register or execute it. A Windows image that carries a VS_VERSIONINFO resource
// states its own ProductName / ProductVersion / CompanyName, so a scan can report the tool's own words
// instead of a description typed here by hand - which is the only description that stays true as
// versions move. Every read is bounded to the exact byte range needed, every field access is
// bounds-checked, and anything absent, truncated or unreadable yields null: a failed read must never
// turn into a guess. Only images with such a resource can answer (Windows .exe/.dll); on other
// platforms this simply reports nothing.
function readAt(fd, offset, length) {
  if (offset < 0 || length <= 0 || length > (1 << 20)) return null;
  try {
    const b = Buffer.alloc(length);
    const got = fs.readSync(fd, b, 0, length, offset);
    return got === length ? b : b.subarray(0, got);
  } catch { return null; }
}
const u16 = (b, o) => (b && o + 2 <= b.length ? b.readUInt16LE(o) : null);
const u32 = (b, o) => (b && o + 4 <= b.length ? b.readUInt32LE(o) : null);

// Walk a VS_VERSIONINFO node: {wLength, wValueLength, wType, szKey, value, children}. Bounded depth and
// child count, and a UTF-16 read that stops at the first NUL.
function peVersionNode(buf, off, end, depth) {
  if (depth > 4 || off + 6 > end) return null;
  const wLength = u16(buf, off);
  const wValueLength = u16(buf, off + 2);
  const wType = u16(buf, off + 4);
  if (!wLength || off + wLength > end) return null;
  // szKey: UTF-16LE, NUL-terminated, then padded to a 4-byte boundary.
  let key = "";
  for (let i = off + 6; i + 1 < off + wLength && key.length < 128; i += 2) {
    const c = u16(buf, i);
    if (c === null || c === 0) break;
    key += String.fromCharCode(c);
  }
  const keyBytes = (key.length + 1) * 2;
  const valueStart = off + 6 + keyBytes + ((4 - ((6 + keyBytes) % 4)) % 4);
  const valueBytes = wType === 1 ? wValueLength * 2 : wValueLength;   // type 1 = text: length in characters
  const value = valueBytes > 0 && valueStart + valueBytes <= off + wLength ? buf.subarray(valueStart, valueStart + valueBytes) : null;
  const childrenStart = valueStart + valueBytes + ((4 - (valueBytes % 4)) % 4);
  const children = [];
  let cursor = childrenStart;
  while (cursor + 6 <= off + wLength && children.length < 64) {
    const child = peVersionNode(buf, cursor, off + wLength, depth + 1);
    if (!child || !child.length) break;
    children.push(child);
    cursor += child.length + ((4 - (child.length % 4)) % 4);
  }
  return { length: wLength, key, value, children };
}
function utf16Text(buf) {
  if (!buf) return "";
  let s = "";
  for (let i = 0; i + 1 < buf.length && s.length < 256; i += 2) {
    const c = buf.readUInt16LE(i);
    if (!c) break;
    s += String.fromCharCode(c);
  }
  return s.trim();
}

export function declaredIdentity(filePath) {
  let fd = null;
  try {
    let st;
    try { st = fs.statSync(filePath); } catch { return null; }
    if (!st.isFile() || st.size < 0x40 || st.size > 0x7FFFFFFF) return null;   // 2 GiB: a real cap, and 1<<31 would be negative
    fd = fs.openSync(filePath, "r");
    const dos = readAt(fd, 0, 0x40);
    if (!dos || u16(dos, 0) !== 0x5A4D) return null;                       // "MZ"
    const peOff = u32(dos, 0x3C);
    if (peOff === null || peOff <= 0) return null;
    const head = readAt(fd, peOff, 24);
    if (!head || head.toString("latin1", 0, 4) !== "PE\u0000\u0000") return null;
    const numSections = u16(head, 6);
    const optSize = u16(head, 20);
    if (!numSections || !optSize || numSections > 96) return null;
    const opt = readAt(fd, peOff + 24, optSize);
    if (!opt) return null;
    const magic = u16(opt, 0);
    const dirBase = magic === 0x20B ? 112 : magic === 0x10B ? 96 : null;
    if (dirBase === null || optSize < dirBase + 16) return null;
    const rsrcRva = u32(opt, dirBase + 8 * 2);                             // data directory 2 = resources
    const rsrcSize = u32(opt, dirBase + 8 * 2 + 4);
    if (!rsrcRva || !rsrcSize) return null;
    const sections = readAt(fd, peOff + 24 + optSize, Math.min(numSections, 96) * 40);
    if (!sections) return null;
    let rsrcRaw = null;
    for (let i = 0; i < numSections; i++) {
      const s = i * 40;
      const va = u32(sections, s + 12);
      const rawSize = u32(sections, s + 16);
      const raw = u32(sections, s + 20);
      if (va === null || raw === null) break;
      if (rsrcRva >= va && rsrcRva < va + Math.max(rawSize || 0, 1)) { rsrcRaw = raw + (rsrcRva - va); break; }
    }
    if (rsrcRaw === null) return null;
    // Directory walk: type RT_VERSION (16) -> name/id 1 -> first language -> data entry.
    const dirHeader = readAt(fd, rsrcRaw, 16);
    if (!dirHeader) return null;
    const walk = (base, want) => {
      const h = base === rsrcRaw ? dirHeader : readAt(fd, base, 16);
      if (!h) return null;
      const named = u16(h, 12) || 0;
      const ids = u16(h, 14) || 0;
      const total = Math.min(named + ids, 512);
      const entries = readAt(fd, base + 16, total * 8);
      if (!entries) return null;
      for (let i = 0; i < total; i++) {
        const id = u32(entries, i * 8);
        const off = u32(entries, i * 8 + 4);
        if (id === null || off === null) continue;
        if (want === null || id === want) return { id, off };
      }
      return null;
    };
    const typeEntry = walk(rsrcRaw, 16);
    if (!typeEntry || !(typeEntry.off & 0x80000000)) return null;
    const nameEntry = walk(rsrcRaw + (typeEntry.off & 0x7FFFFFFF), 1);
    if (!nameEntry || !(nameEntry.off & 0x80000000)) return null;
    // Third level: the language directory. Take its first entry, which is a DATA entry whose offset is
    // relative to the resource base (a set high bit would mean another directory, which is not expected
    // for RT_VERSION).
    const langBase = rsrcRaw + (nameEntry.off & 0x7FFFFFFF);
    const langHead = readAt(fd, langBase, 24);
    if (!langHead) return null;
    if (!((u16(langHead, 12) || 0) + (u16(langHead, 14) || 0))) return null;
    const langFirst = u32(langHead, 20);
    if (langFirst === null || (langFirst & 0x80000000)) return null;
    const dataEntry = readAt(fd, rsrcRaw + langFirst, 16);
    if (!dataEntry) return null;
    const dataRva = u32(dataEntry, 0);
    const dataSize = u32(dataEntry, 4);
    if (!dataRva || !dataSize || dataRva < rsrcRva) return null;
    const dataOff = rsrcRaw + (dataRva - rsrcRva);
    const vbuf = readAt(fd, dataOff, Math.min(dataSize, 64 * 1024));
    if (!vbuf) return null;
    const root = peVersionNode(vbuf, 0, vbuf.length, 0);
    if (!root || root.key !== "VS_VERSION_INFO") return null;
    const info = { product: "", version: "", productVersion: "", fileVersion: "", fixedFileVersion: "", vendor: "", description: "" };
    // VS_FIXEDFILEINFO sits in the root value: dwFileVersionMS/LS give a version when no string does.
    let fixed = "";
    if (root.value && root.value.length >= 16) {
      const ms = u32(root.value, 8);
      const ls = u32(root.value, 12);
      if (ms !== null && ls !== null) fixed = `${ms >>> 16}.${ms & 0xFFFF}.${ls >>> 16}.${ls & 0xFFFF}`;
    }
    for (const sfi of root.children.filter((c) => c.key === "StringFileInfo")) {
      for (const table of sfi.children) {
        for (const entry of table.children) {
          const text = utf16Text(entry.value);
          if (!text) continue;
          const k = entry.key.toLowerCase();
          if (k === "productname" && !info.product) info.product = text;
          else if (k === "productversion" && !info.productVersion) info.productVersion = text;
          else if (k === "fileversion" && !info.fileVersion) info.fileVersion = text;
          else if (k === "companyname" && !info.vendor) info.vendor = text;
          else if (k === "filedescription" && !info.description) info.description = text;
        }
      }
    }
    // The fields stay apart on purpose: a product version and a file version are different claims, and
    // the fixed-file-info copy can disagree with both. `version` is the one to show, not the only one kept.
    info.fixedFileVersion = fixed;
    info.version = info.productVersion || info.fileVersion || fixed;
    const any = info.product || info.version || info.vendor || info.description;
    if (!any) return null;
    return { ...info, note: "read from the image's own version resource; the file was not executed" };
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already gone */ } }
  }
}