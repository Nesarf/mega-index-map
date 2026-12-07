// What this machine has, learned locally: the per-install tool and environment candidate pack, the
// per-install format pack, the magic-byte reader that consults them, and the walker that proposes
// candidates from a directory.
//
// These reach each other in a circle - the reader reads the format pack, and the pack writers verify
// what they learn by reading - so they are one module rather than three. Split out of index.js.

import { acquireLibraryLock, candidatesFile, ensureLibrary, localFormatsFile, releaseLibraryLock } from "./library.js";
import { fingerprint, parseHexSig } from "./objects.js";
import { expandDeclared, pickNewest, resolveOnPath } from "./paths.js";
import { FILE_SIGNATURES, TEXT_EXTENSIONS, ZIP_PACKAGE_FORMATS } from "./signatures.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A tool installed at a machine-specific location belongs in the local candidate pack, so the built-in
// lists can stay machine-neutral. Matches the entry whose name equals the wanted word, or that contains
// it as a whole word ("MediaInfo CLI", "adb (platform-tools)"). Existence checking only - never executed.
export function localPackCandidate(want) {
  const key = String(want || "").toLowerCase();
  if (!key) return null;
  let pack = null;
  try { pack = loadLocalCandidates(); } catch { return null; }
  const entries = (pack && pack.candidates) || [];
  const words = (n) => String(n || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const entry = entries.find((x) => String(x.name || "").toLowerCase() === key) ||
    entries.find((x) => words(x.name).includes(key));
  if (!entry) return null;
  try { return resolveCandidatePath(entry); } catch { return null; }
}

// Read the first N bytes (default 8) of a file; returns a Buffer or null on failure.
export function readHeader(filePath, len = 8) {
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(len);
    const read = fs.readSync(fd, buf, 0, len, 0);
    fs.closeSync(fd);
    return read > 0 ? buf.subarray(0, read) : null;
  } catch {
    return null;
  }
}

// Match header bytes against the signature table; returns { type, format, note } or null.
export function sniffFileType(filePath) {
  const head = readHeader(filePath, 128);
  if (!head) return null;
  const ext = path.extname(filePath).toLowerCase().replace(".", "");
  for (const entry of FILE_SIGNATURES) {
    const sigLen = entry.sig.length;
    if (sigLen > head.length) continue;
    let match = true;
    for (let i = 0; i < sigLen; i++) {
      if (head[i] !== entry.sig[i]) { match = false; break; }
    }
    if (!match) continue;
    // ZIP-based (OPC/OOXML) packages: disambiguate by extension (they all start with PK).
    if (entry.format === "zip") {
      const pkg = ZIP_PACKAGE_FORMATS[ext];
      if (pkg) return { type: pkg[0], format: ext, note: `ZIP-based package (${pkg[1]})` };
    }
    // GZIP-based project: Ableton Live Set (.als) is gzip-compressed XML.
    if (entry.format === "gzip" && ext === "als") {
      return { type: "audio", format: "ableton", note: "Ableton Live Set (gzip-compressed XML)" };
    }
    return { type: entry.type, format: entry.format, note: entry.note };
  }
  // RIFF special-case: bytes 8-11 WAVE->audio/wav, AVI->video/avi, NIKS->NKS sample.
  if (head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46) {
    const kind = head.slice(8, 12).toString("latin1");
    if (kind === "WAVE") return { type: "audio", format: "wav", note: "RIFF-WAVE audio" };
    if (kind === "AVI ") return { type: "video", format: "avi", note: "RIFF-AVI video" };
    if (kind === "NIKS") return { type: "audio", format: "nks", note: "Native Instruments NKS sample (RIFF NIKS)" };
    if (kind === "WEBP") return { type: "image", format: "webp", note: "WebP (RIFF WEBP)" };
    if (kind === "sfbk") return { type: "audio", format: "sf2", note: "SoundFont 2 (RIFF sfbk)" };
    if (kind.startsWith("CDR")) return { type: "image", format: "cdr", note: `CorelDRAW (RIFF ${kind.trim()})` };
    return { type: "audio", format: "riff", note: "RIFF container (unrecognized sub-type)" };
  }
  // AIFF special-case: FORM + AIFF/AIFC at bytes 8-11.
  if (head.length >= 12 && head[0] === 0x46 && head[1] === 0x4F && head[2] === 0x52 && head[3] === 0x4D) {
    const kind = head.slice(8, 12).toString("latin1");
    if (kind === "AIFF" || kind === "AIFC") return { type: "audio", format: "aiff", note: "AIFF audio (FORM + AIFF/AIFC)" };
  }
  // MP4/QuickTime ftyp special-case: 'ftyp' at offset 4. AVIF (AV1 still image) shares
  // the ftyp box but is an image, not video - disambiguate by the major brand.
  if (head.length >= 8 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
    const brand = head.slice(8, 12).toString("latin1");
    if (brand === "avif" || brand === "avis") {
      return { type: "image", format: "avif", note: `AVIF (AV1 image, ftyp ${brand})` };
    }
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1", "hevm", "heim", "heis"].includes(brand)) {
      return { type: "image", format: "heic", note: `HEIC/HEIF image (ftyp ${brand})` };
    }
    return { type: "video", format: "mp4", note: `MP4 (ftyp${brand ? ` ${brand}` : ""})` };
  }
  // Vocaloid DB index special-case: 'DBSe' at offset 8.
  if (head.length >= 12 && head[8] === 0x44 && head[9] === 0x42 && head[10] === 0x53 && head[11] === 0x65) {
    return { type: "audio", format: "vocaloid-db-index", note: "Vocaloid DB index (DBSe at offset 8)" };
  }
  // MOBI/AZW ebook: "BOOKMOBI" or "TEXtREAd" at offset 60.
  if (head.length >= 68) {
    const mtag = head.slice(60, 68).toString("latin1");
    if (mtag === "BOOKMOBI" || mtag === "TEXtREAd") {
      return { type: "document", format: "mobi", note: "Mobipocket/Kindle ebook (MOBI/AZW)" };
    }
  }
  // zlib deflate stream: CMF=0x78 with valid (CMF<<8 | FLG) checksum.
  if (head.length >= 2 && head[0] === 0x78 && (((head[0] << 8) | head[1]) % 31 === 0)) {
    return { type: "archive", format: "zlib", note: "zlib deflate stream" };
  }
  // Mach-O (macOS/iOS executable/library): four magic variants (32/64-bit x endian).
  if (head.length >= 4) {
    const mh = head.slice(0, 4).toString("hex");
    if (mh === "cffaedfe" || mh === "cefaedfe" || mh === "feedfacf" || mh === "feedface") {
      return { type: "executable", format: "macho", note: "Mach-O (macOS/iOS executable/library)" };
    }
  }
  // 3DS (3D Studio): 'MM' (0x4D4D main chunk) at offset 0 + '==' (0x3D3D version chunk)
  // at offset 6 - avoids matching text files that merely start with "MM".
  if (head.length >= 8 && head[0] === 0x4D && head[1] === 0x4D && head[6] === 0x3D && head[7] === 0x3D) {
    return { type: "document", format: "3ds", note: "3D Studio 3DS (MM + 3D 3D version)" };
  }
  // Cursor (CUR): 00 00 02 00 + a plausible image count (bytes 4-5). Kept out of the
  // signature table because TGA image-type 2 files also begin with 00 00 02 00.
  if (head.length >= 6 && head[0] === 0 && head[1] === 0 && head[2] === 2 && head[3] === 0 && ext !== "tga") {
    const count = head[4] | (head[5] << 8);
    if (count >= 1 && count <= 32) return { type: "image", format: "cur", note: "Windows cursor (CUR)" };
  }
  // TGA (Truevision) image: no leading magic - identify by header fields (image-type
  // at byte 2, pixel-depth at byte 16, color-map-type at byte 1).
  if (head.length >= 18 && [0, 1].includes(head[1]) && [0, 1, 2, 3, 9, 10, 11].includes(head[2]) && [8, 15, 16, 24, 32].includes(head[16])) {
    return { type: "image", format: "tga", note: "Truevision TGA image" };
  }
  // Visual Studio solution (.sln): plain text that may be preceded by a BOM or a blank
  // line, so locate the format marker instead of matching a fixed offset.
  if (ext === "sln" && head.indexOf("Microsoft Visual Studio Solution File") !== -1) {
    return { type: "document", format: "sln", note: "Visual Studio solution (text)" };
  }
  // Local (per-install) signatures are matched last: a locally learned format may only
  // fill a gap, it can never shadow a built-in format.
  const local = loadLocalFormats();
  for (const lf of local.formats) {
    if (lf.sig.length > head.length) continue;
    if (lf.sig.every((b, i) => head[i] === b)) {
      return { type: lf.type, format: lf.format, note: `${lf.note || "locally learned format"} (local pack)` };
    }
  }
  // Plain-text heuristic. A BOM is a strong text signal independent of extension (it
  // covers JSON stored as .db, UTF-16 Windows/Office/VS resources, extensionless text,
  // etc.) and never misclassifies binary files, so it is checked before the whitelist.
  // Go module metadata: .mod/.sum are ambiguous extensions (ProTracker modules also use
  // .mod), so match the well-known file names instead of the extension.
  const base = path.basename(filePath).toLowerCase();
  if (base === "go.mod" || base === "go.sum") {
    return { type: "document", format: base.replace(".", "-"), note: `Go module metadata (${base}, text)` };
  }
  if (head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF) {
    return { type: "document", format: ext || "text", note: `UTF-8 text (BOM${ext ? `, .${ext}` : ", no extension"})` };
  }
  // UTF-16 BOM (FF FE little-endian / FE FF big-endian): common for Windows toolchain
  // resources (.rc/.tt/.psd1/.pkgdef) where every ASCII byte is NUL-padded.
  if (head.length >= 2 && ((head[0] === 0xFF && head[1] === 0xFE) || (head[0] === 0xFE && head[1] === 0xFF))) {
    return { type: "document", format: ext || "text", note: `UTF-16 text (BOM${ext ? `, .${ext}` : ", no extension"})` };
  }
  // Extensionless plain-ASCII metadata (e.g. VRChat __info cache entries, version
  // stamps): every byte is printable ASCII/whitespace - a strong text signal that
  // never matches binary blobs (which contain control bytes).
  if (!ext && head.length > 0 && head.every((b) => b === 0x09 || b === 0x0A || b === 0x0D || (b >= 0x20 && b <= 0x7E))) {
    return { type: "document", format: "text", note: "extensionless plain text" };
  }
  if (TEXT_EXTENSIONS.includes(ext) || local.textExtensions.includes(ext)) {
    const looksText = head.every((b, i) => i === 0 ? true : (b === 0x09 || b === 0x0A || b === 0x0D || (b >= 0x20 && b <= 0x7E) || b >= 0x80));
    if (looksText) return { type: "document", format: ext, note: `plain text / script (${ext})` };
  }
  return null;
}

// Assess one file: what it claims to be (name/extension, DSH artifact role) versus what
// its bytes actually are. Any contradiction becomes a flag -> spoofed: true.
// Byte-level text/binary verdict, independent of the extension. Needed because the
// strongest forgery signal is often "no signature matched at all": a .png whose bytes are
// plain ASCII, or a .json holding raw binary, must still be catchable.
export function contentKind(filePath) {
  const h = readHeader(filePath, 128);
  if (!h || h.length === 0) return "empty";
  if (h[0] === 0xEF && h[1] === 0xBB && h[2] === 0xBF) return "text";
  if ((h[0] === 0xFF && h[1] === 0xFE) || (h[0] === 0xFE && h[1] === 0xFF)) return "text";
  const printable = h.every((b, i) => i === 0 ? true : (b === 0x09 || b === 0x0A || b === 0x0D || (b >= 0x20 && b <= 0x7E) || b >= 0x80));
  return printable ? "text" : "binary";
}

// (3) Known handy tools/environments/toolchains (registered on scan; installing missing ones requires
// an instruction + report). Deliberately machine-neutral:
//   - a `path` with no separator is a COMMAND NAME and is resolved from PATH (with `alts` covering the
//     conventional per-OS locations), so a normal installation is found wherever the user put it;
//   - an `env` entry may name a location in the owner's own words - the folder variables the OS
//     publishes (%ProgramFiles%, %ProgramFiles(x86)%, %ProgramW6432%, %CommonProgramFiles%,
//     %LOCALAPPDATA%, %APPDATA%, %USERPROFILE%, %SystemRoot%) or a root a toolchain publishes about
//     itself (%GOROOT%, %JAVA_HOME%, %ANDROID_HOME%, %ANDROID_SDK_ROOT%, %UV_INSTALL_DIR%, %GOPATH%,
//     %CARGO_HOME%, %CONDA_PREFIX%, %VSINSTALLDIR%), or the POSIX equivalents (~/${HOME}, ${XDG_*}).
//     Nothing here names a literal absolute layout: the OS and each tool are asked where they put
//     themselves, which is also the only way a localised or relocated Windows stays correct;
//   - a location that rotates with its version - the WDK's 10.0.<build> folder, a Visual Studio
//     instance folder - is declared as the folder that holds it plus `pick: "newest"` (optionally
//     `mustHave` a subfolder), so the newest installed one is derived from the disk instead of a
//     version literal that rots;
//   - anything specific to THIS machine belongs in the local candidate pack (below), which is
//     per-install and is seeded with `library_detect op=propose` plus `op:add`.
// A path that does not exist - or whose declared variable is unset - is skipped by
// resolveCandidatePath(), so an entry that never applies costs nothing. FFPROBE_PATH /
// MEDIAINFO_PATH / ADB_PATH override the media and device engines.
export const DETECT_CANDIDATES = [
  { type: "tool", name: "MediaInfo", path: "mediainfo", alts: ["/usr/bin/mediainfo", "/usr/local/bin/mediainfo", "/opt/homebrew/bin/mediainfo", "/opt/local/bin/mediainfo", "/snap/bin/mediainfo"], desc: "media metadata analysis (CLI)" },
  { type: "tool", name: "ffmpeg", path: "ffmpeg", alts: ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg", "/opt/local/bin/ffmpeg", "/snap/bin/ffmpeg"], desc: "transcoding / media processing" },
  { type: "tool", name: "ffprobe", path: "ffprobe", alts: ["/usr/bin/ffprobe", "/usr/local/bin/ffprobe", "/opt/homebrew/bin/ffprobe", "/opt/local/bin/ffprobe", "/snap/bin/ffprobe"], desc: "media probing (alternative fingerprint source)" },
  { type: "tool", name: "uv", path: "uv", alts: ["${UV_INSTALL_DIR}/uv", "~/.local/bin/uv", "%USERPROFILE%\\.local\\bin\\uv.exe", "/usr/local/bin/uv", "/opt/homebrew/bin/uv", "/opt/local/bin/uv", "/snap/bin/uv"], desc: "Python package/interpreter manager" },
  { type: "tool", name: "Go", path: "go", alts: ["%GOROOT%\\bin\\go.exe", "${GOROOT}/bin/go", "/usr/local/go/bin/go", "/opt/homebrew/bin/go", "/opt/local/bin/go", "/snap/bin/go"], desc: "Go toolchain" },
  { type: "tool", name: "Git", path: "git", alts: ["%ProgramFiles%\\Git\\cmd\\git.exe", "/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git", "/opt/local/bin/git", "/snap/bin/git"], desc: "Git" },
  { type: "tool", name: "Node.js", path: "node", alts: ["%ProgramFiles%\\nodejs\\node.exe", "/usr/local/bin/node", "/opt/homebrew/bin/node"], desc: "Node.js runtime" },
  { type: "tool", name: "Python", path: "python3", alts: ["%LOCALAPPDATA%\\Programs\\Python\\python.exe", "python", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"], desc: "Python runtime" },
  { type: "tool", name: "adb", path: "adb", alts: ["%ANDROID_HOME%\\platform-tools\\adb.exe", "%ANDROID_SDK_ROOT%\\platform-tools\\adb.exe", "%LOCALAPPDATA%\\Android\\Sdk\\platform-tools\\adb.exe", "${ANDROID_HOME}/platform-tools/adb", "${ANDROID_SDK_ROOT}/platform-tools/adb", "${HOME}/Android/Sdk/platform-tools/adb", "~/.local/bin/adb", "/usr/bin/adb", "/usr/local/bin/adb", "/opt/homebrew/bin/adb", "/opt/local/bin/adb", "/snap/bin/adb"], desc: "Android platform tools" },
  { type: "env", name: "DSH_HOME", path: process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), desc: "DSH home directory (host navigation)" },
  { type: "env", name: "DSH temp dir", path: process.env.TEMP || process.env.TMP || os.tmpdir(), desc: "DSH/Windows scratch area: per-run .tmpXXXXXX dirs, payload/log/err files (library_sniff dir mode can sweep it)" },
  { type: "env", name: "Windows SDK", path: "%ProgramFiles(x86)%\\Windows Kits\\10", alts: ["%ProgramFiles%\\Windows Kits\\10"], desc: "Windows development SDK (the location the OS itself declares)" },
  { type: "env", name: "WDK (Windows Driver Kit)", path: "%ProgramFiles(x86)%\\Windows Kits\\10\\Include", pick: "newest", mustHave: "km", alts: ["%ProgramFiles%\\Windows Kits\\10\\Include"], desc: "WDK: km/wdf headers, wdf libs, Inf2Cat/stampinf (the newest driver-kit build on this machine, derived from the include folder)" },
  { type: "env", name: "Microsoft Office (ClickToRun)", path: "%ProgramFiles%\\Microsoft Office\\root\\Office16", alts: ["%ProgramFiles(x86)%\\Microsoft Office\\root\\Office16", "%CommonProgramFiles%\\Microsoft Shared\\OFFICE16"], desc: "Office ClickToRun install: Word/Excel/PowerPoint/Access/Outlook/Publisher/OneNote (COM automation; ACE DB engine for accdb/mdb)" },
  { type: "env", name: "Visual Studio 2022", path: "%ProgramFiles%\\Microsoft Visual Studio\\2022\\Community", alts: ["%VSINSTALLDIR%", "%ProgramFiles%\\Microsoft Visual Studio\\2022\\Professional", "%ProgramFiles%\\Microsoft Visual Studio\\2022\\Enterprise", "%ProgramFiles%\\Microsoft Visual Studio\\2022\\BuildTools"], desc: "Visual Studio 2022 (any edition, the vendor's default location; VSINSTALLDIR honoured when it is set)" },
  { type: "env", name: "Visual Studio 2026", path: "%ProgramFiles%\\Microsoft Visual Studio\\18\\Community", alts: ["%ProgramFiles%\\Microsoft Visual Studio\\18\\Professional", "%ProgramFiles%\\Microsoft Visual Studio\\18\\Enterprise", "%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools"], desc: "Visual Studio 2026 / 18.x (any edition, the vendor's default location)" },
];

// Resolve a DETECT candidate's actual existing path across path + alts.
export function resolveCandidatePath(c) {
  const declared = [c.path, ...(c.alts || [])].filter(Boolean).map(expandDeclared);
  for (const p of declared) {
    if (!p) continue;                      // a declared value that is unavailable: skip, never guess
    if (!/[\\/]/.test(p)) {
      const onPath = resolveOnPath(p);
      if (onPath) return onPath;
      continue;
    }
    if (c.pick === "newest") {
      const newest = pickNewest(p, c.mustHave);
      if (newest) return newest;
      continue;
    }
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function emptyCandidatePack() {
  return { version: 1, updatedAt: null, candidates: [] };
}

export function normalizeCandidatePack(raw) {
  const d = emptyCandidatePack();
  if (!raw || typeof raw !== "object") return d;
  d.updatedAt = raw.updatedAt || null;
  for (const c of Array.isArray(raw.candidates) ? raw.candidates : []) {
    const type = c && c.type === "env" ? "env" : c && c.type === "tool" ? "tool" : null;
    const name = String((c && c.name) || "").trim();
    const p = String((c && c.path) || "").trim();
    if (!type || !name || !p) continue;
    d.candidates.push({
      type,
      name: name.slice(0, 120),
      path: p.slice(0, 400),
      alts: (Array.isArray(c.alts) ? c.alts : []).map((a) => String(a).slice(0, 400)).slice(0, 20),
      desc: String((c && c.desc) || "").slice(0, 300),
      createdAt: (c && c.createdAt) || null,
    });
  }
  return d;
}

export let _candPack = { key: null, data: null };

export function loadLocalCandidates() {
  let key = "absent";
  try {
    const st = fs.statSync(candidatesFile());
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    key = "absent";
  }
  if (_candPack.data && _candPack.key === key) return _candPack.data;
  let data = emptyCandidatePack();
  if (key !== "absent") {
    try {
      data = normalizeCandidatePack(JSON.parse(fs.readFileSync(candidatesFile(), "utf8")));
    } catch {
      data = emptyCandidatePack();
    }
  }
  _candPack = { key, data };
  return data;
}

export function saveLocalCandidates(pack) {
  ensureLibrary();
  pack.version = 1;
  pack.updatedAt = new Date().toISOString();
  fs.writeFileSync(candidatesFile(), JSON.stringify(pack, null, 2), "utf8");
  _candPack = { key: null, data: null };
  return candidatesFile();
}

// Built-ins first, then local entries; a local entry with a built-in's key never shadows it.
export function allCandidates() {
  const local = loadLocalCandidates().candidates;
  const builtinKeys = new Set(DETECT_CANDIDATES.map((b) => `${b.type}::${b.name.toLowerCase()}`));
  return [
    ...DETECT_CANDIDATES.map((c) => ({ ...c, origin: "builtin" })),
    ...local.map((c) => ({ ...c, origin: "local", shadowed: builtinKeys.has(`${c.type}::${c.name.toLowerCase()}`) })),
  ];
}

// Executables/scripts found in a directory - proposals only, nothing is recorded.
export const PROPOSAL_EXTS = new Set(["exe", "bat", "cmd", "ps1", "sh", "mjs", "cjs", "py", "jar"]);

export function proposeCandidates(dir, maxFiles = 500) {
  const groups = new Map();
  for (const f of walkFiles(dir, maxFiles)) {
    const ext = path.extname(f).toLowerCase().replace(".", "");
    if (!PROPOSAL_EXTS.has(ext)) {
      const s = sniffFileType(f);
      if (!(s && s.type === "executable")) continue;
    }
    const key = ext || "no-ext";
    const g = groups.get(key) || { ext: key, count: 0, samples: [], dirs: [] };
    g.count++;
    if (g.samples.length < 5) {
      g.samples.push(f);
      const d = sanitizePath(path.dirname(f), "dirs", 3, []);
      if (!g.dirs.includes(d)) g.dirs.push(d);
    }
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 40);
}

export function emptyLocalPack() {
  return { version: 1, updatedAt: null, formats: [], textExtensions: [], nameRules: [] };
}

export function normalizeLocalPack(raw) {
  const d = emptyLocalPack();
  if (!raw || typeof raw !== "object") return d;
  d.updatedAt = raw.updatedAt || null;
  for (const f of Array.isArray(raw.formats) ? raw.formats : []) {
    const sig = parseHexSig(f && f.sig);
    if (!sig || !f.format) continue;
    d.formats.push({
      format: String(f.format).slice(0, 40),
      type: String(f.type || "document"),
      sig,
      ext: (Array.isArray(f.ext) ? f.ext : []).map((e) => String(e).toLowerCase().replace(/^\./, "")).filter(Boolean),
      note: String(f.note || "").slice(0, 200),
      createdAt: f.createdAt || null,
    });
  }
  for (const e of Array.isArray(raw.textExtensions) ? raw.textExtensions : []) {
    const s = String(e).toLowerCase().replace(/^\./, "");
    if (s) d.textExtensions.push(s);
  }
  for (const r of Array.isArray(raw.nameRules) ? raw.nameRules : []) {
    // A name rule must come from a pattern STRING. A live RegExp serialises to {} and would turn
    // into the wildly permissive /[object Object]/i, so anything unrepresentable is dropped
    // rather than silently matching unrelated files.
    const source = typeof r?.source === "string" ? r.source : typeof r?.re === "string" ? r.re : null;
    if (!source) continue;
    let re;
    try {
      re = new RegExp(source, "i");
    } catch {
      continue; // unrepresentable pattern: skip it instead of matching everything
    }
    d.nameRules.push({ re, source, role: String(r.role || "local"), expect: r.expect || null, note: String(r.note || "").slice(0, 200) });
  }
  return d;
}

export let _localPack = { key: null, data: null };

// Cached by file mtime+size, so a hand-edited pack is picked up without a restart.
export function loadLocalFormats() {
  let key = "absent";
  try {
    const st = fs.statSync(localFormatsFile());
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    key = "absent";
  }
  if (_localPack.data && _localPack.key === key) return _localPack.data;
  let data = emptyLocalPack();
  if (key !== "absent") {
    try {
      data = normalizeLocalPack(JSON.parse(fs.readFileSync(localFormatsFile(), "utf8")));
    } catch {
      data = emptyLocalPack();
      data.__corrupt = true;
    }
  }
  _localPack = { key, data };
  return data;
}

export function saveLocalFormats(pack) {
  ensureLibrary();
  pack.version = 1;
  pack.updatedAt = new Date().toISOString();
  // Canonical on-disk shape: name rules keep their pattern SOURCE (plus flags), never a live
  // RegExp - RegExp objects serialise to {} and reload as a match-everything pattern.
  const onDisk = {
    version: pack.version,
    updatedAt: pack.updatedAt,
    formats: pack.formats,
    textExtensions: pack.textExtensions,
    nameRules: pack.nameRules.map((r) => ({ source: String(r.source || r.re?.source || ""), flags: "i", role: r.role, expect: r.expect ?? null, note: r.note ?? "" })),
  };
  fs.writeFileSync(localFormatsFile(), JSON.stringify(onDisk, null, 2), "utf8");
  _localPack = { key: null, data: null };
  return localFormatsFile();
}

// A pack write is a read-modify-write cycle exactly like an index write, so it takes the same
// cross-process lock and re-reads the pack inside it. Without that, two processes that each read,
// add an entry and write would silently lose one of the additions: a pack has no per-entry merge.
// `mutate` receives a freshly read pack and returns { pack, result }; returning no pack means the
// call only validated and nothing is written.
export function updateLocalFormats(mutate) {
  const lock = acquireLibraryLock();
  try {
    _localPack = { key: null, data: null }; // the cached copy may predate another process's write
    const out = mutate(loadLocalFormats()) || {};
    if (out.pack) saveLocalFormats(out.pack);
    return out.result;
  } finally {
    releaseLibraryLock(lock);
  }
}

export function updateLocalCandidates(mutate) {
  const lock = acquireLibraryLock();
  try {
    _candPack = { key: null, data: null };
    const out = mutate(loadLocalCandidates()) || {};
    if (out.pack) saveLocalCandidates(out.pack);
    return out.result;
  } finally {
    releaseLibraryLock(lock);
  }
}

export function walkFiles(dir, maxFiles) {
  const max = Math.min(Math.max(maxFiles || 1000, 1), 20000);
  const files = [];
  const walk = (d) => {
    if (files.length >= max) return;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (files.length >= max) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (e.isFile()) files.push(p);
    }
  };
  walk(dir);
  return files;
}

export function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Replace user/host/date identifiers with placeholders so a path carries structure but not
// identity. `dirs` keeps only the directory part, `full` keeps the whole sanitised path.
export function sanitizePath(p, mode = "full", depth = 3, extra = []) {
  let s = String(p || "").replace(/\\/g, "/");
  s = s.replace(/^[A-Za-z]:/, "<drive>");
  s = s.replace(/\/Users\/[^/]+/gi, "/<user>").replace(/\/home\/[^/]+/gi, "/<user>");
  s = s.replace(/\/(AppData)\/[^/]+\/[^/]+/gi, "/$1/<user>");
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>");
  s = s.replace(/\b(?:session|tmp|\.tmp)-?[A-Za-z0-9_-]{4,}/gi, "<id>");
  s = s.replace(/\b\d{4}-\d{2}-\d{2}(?:[T_]\d{2}[-:]\d{2}[-:]\d{2})?\b/g, "<date>");
  for (const [needle, tag] of [[os.homedir(), "<home>"], [os.hostname(), "<host>"], [os.userInfo().username, "<user>"], ...extra.map((e) => [e, "<excluded>"])]) {
    if (needle && String(needle).length > 2) s = s.replace(new RegExp(escapeRe(String(needle).replace(/\\/g, "/")), "gi"), tag);
  }
  if (mode === "dirs") {
    const parts = path.posix.dirname(s).split("/").filter(Boolean);
    return "<root>/" + parts.slice(-Math.max(1, depth)).join("/");
  }
  return s;
}