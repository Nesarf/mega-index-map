// The candidate tools: the built-in seed, the per-install additions, and the file walk they share.
//
// The seed is deliberately machine-neutral: a path with no separator is a command name resolved from
// PATH, an env entry names a location in its owner's words, and a location that rotates with its
// version is derived from the disk rather than pinned. Anything specific to THIS machine belongs in the
// local pack, which is created with op=propose plus op=add and is never shipped.

import { acquireLibraryLock, candidatesFile, ensureLibrary, localFormatsFile, releaseLibraryLock } from "./library.js";
import { expandDeclared, pickNewest, resolveOnPath } from "./paths.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sniffFileType } from "./file-kind.js";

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
