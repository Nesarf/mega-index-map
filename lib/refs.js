// From one known format to the formats it names: the edges a report is built out of.
//
// The filter is the whole point. Source code is full of dotted member access (Console.WriteLine,
// .ActiveCfg, Microsoft.NET.Sdk) that would otherwise look like a reference to a "writeline",
// "activecfg" or "net" format, so only extensions this plugin actually knows count as an edge.

import { draftsDir, reportsDir } from "./library.js";
import { contentKind, readHeader, sniffFileType } from "./file-kind.js";
import { walkFiles } from "./local-packs.js";
import { EXT_FAMILY } from "./objects.js";
import fs from "node:fs";
import path from "node:path";
import { peImports, readCapped, zipEntryNames } from "./binary.js";

// Extensions referenced by a text file (project/source/markup) - format->format edges only.
// Single-letter extensions are real (.h/.c/.s/.m), but prose abbreviations ("e.g", "i.e.")
// are not, so those are filtered out.
export const SINGLE_LETTER_EXTS = new Set(["h", "c", "s", "m", "f", "r", "o", "a", "d", "i"]);

// Only *known* extensions count as references: source code is full of dotted member access
// (Console.WriteLine, .ActiveCfg, Microsoft.NET.Sdk) that would otherwise look like a
// reference to a "writeline"/"activecfg"/"net" format.
export const LINKABLE_EXTS = new Set(["dll", "exe", "lib", "obj", "res", "o", "so", "dylib", "pyd", "map", "il", "class", "pch", "idb", "exp"]);

export function refsFromText(text) {
  const out = new Set();
  for (const m of text.matchAll(/[A-Za-z0-9_\-.]{1,120}?\.([A-Za-z][A-Za-z0-9]{0,9})\b/g)) {
    const e = m[1].toLowerCase();
    if (e.length === 1 && !SINGLE_LETTER_EXTS.has(e)) continue;
    if (!EXT_FAMILY[e] && !LINKABLE_EXTS.has(e)) continue;
    out.add(e);
  }
  return out;
}

// Dependency aggregation over a directory: format -> format edges. Paths never enter the
// result; DLL names only when explicitly requested.
export function collectDeps(dir, maxFiles, wantNames) {
  const files = walkFiles(dir, maxFiles);
  const edges = new Map();
  const dllNames = new Set();
  let inspected = 0;
  for (const f of files) {
    const head = readHeader(f, 4);
    if (!head || head.length < 4) continue;
    let from = path.extname(f).toLowerCase().replace(".", "");
    if (!from) continue;
    const sn = sniffFileType(f);
    if (sn && sn.format) from = sn.format;
    let refs = [];
    const isZip = head[0] === 0x50 && head[1] === 0x4b;
    const isPE = head[0] === 0x4d && head[1] === 0x5a;
    try {
      if (isZip) {
        const buf = readCapped(f, 4 * 1024 * 1024);
        if (buf) refs = [...new Set(zipEntryNames(buf).map((n) => path.extname(n).toLowerCase().replace(".", "")).filter(Boolean))];
      } else if (isPE) {
        const dlls = peImports(readCapped(f, 16 * 1024 * 1024));
        if (dlls && dlls.length) {
          refs = ["dll"];
          if (wantNames) dlls.forEach((d) => dllNames.add(d));
        }
      } else if (contentKind(f) === "text") {
        const buf = readCapped(f, 512 * 1024);
        if (buf) refs = [...refsFromText(buf.toString("utf8"))];
      }
    } catch {}
    if (!refs.length) continue;
    inspected++;
    for (const to of refs.slice(0, 30)) {
      if (!to || to === from) continue;
      const k = `${from}->${to}`;
      edges.set(k, (edges.get(k) || 0) + 1);
    }
  }
  const list = [...edges.entries()]
    .map(([k, count]) => {
      const idx = k.indexOf("->");
      return { from: k.slice(0, idx), to: k.slice(idx + 2), count };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 300);
  return { scanned: files.length, inspected, edges: list, dllNames: [...dllNames].sort().slice(0, 200) };
}

export function resolveDraft(idOrPath) {
  const raw = String(idOrPath || "");
  if (raw && fs.existsSync(raw) && fs.statSync(raw).isFile()) return raw;
  try {
    const hits = fs.readdirSync(draftsDir()).filter((f) => f.includes(raw)).sort();
    if (hits.length) return path.join(draftsDir(), hits[hits.length - 1]);
  } catch {}
  return null;
}
