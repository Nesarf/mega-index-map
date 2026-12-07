// Paths and environment: where this machine says its own things live.
//
// A candidate may write a location with the value its owner publishes: %VAR% (Windows), ${VAR} or $VAR
// (POSIX) and ~ for the home directory. The OS declares its own folders, a toolchain declares its root,
// and both are read from the environment - no command substitution, nothing is executed to expand one.
// A reference to an unset variable resolves to nothing at all: a fabricated root would be worse than no
// candidate, because it could point at another user's or another product's tool.
//
// Split out of index.js once that file passed 6900 lines. Nothing here reaches into the Library,
// the catalogue or any tool: this is the layer everything else may depend on, and it depends on
// nothing but node's own fs/path/os plus one registry read through spawnSync.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function declaredEnv(name) {
  const direct = process.env[name];
  if (direct !== undefined && direct !== null && direct !== "") return direct;
  if (process.platform !== "win32") return null;
  const lower = name.toLowerCase();
  for (const k of Object.keys(process.env)) {
    if (k.toLowerCase() === lower && process.env[k]) return process.env[k];
  }
  return null;
}

export function expandDeclared(p) {
  if (typeof p !== "string" || !p) return null;
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    const home = os.homedir();
    if (!home) return null;
    const rest = p.slice(1).replace(/^[\\/]+/, "");
    return rest ? path.join(home, rest) : home;
  }
  let missing = null;
  const sub = (name) => {
    const v = declaredEnv(name);
    if (v === null || v === undefined || v === "") {
      missing = missing || name;
      return `%${name}%`;
    }
    return v;
  };
  const out = p
    .replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (_m, n) => sub(n))
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, n) => sub(n))
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, n) => sub(n));
  return missing ? null : out;
}

// A version-rotating folder (the WDK's 10.0.<build> include folder, a Visual Studio instance folder):
// read the folder that holds it and take the newest child that really carries what is wanted, so the
// version is learned from the disk rather than written down here.
export function pickNewest(base, mustHave) {
  let names;
  try { names = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return null; }
  const ranked = names
    .map((n) => ({ n, key: String(n).split(/[^0-9]+/).filter(Boolean).map((x) => Number(x)).filter((x) => Number.isFinite(x)) }))
    .sort((a, b) => {
      const len = Math.max(a.key.length, b.key.length);
      for (let i = 0; i < len; i++) {
        const d = (b.key[i] || 0) - (a.key[i] || 0);
        if (d) return d;
      }
      return a.n.localeCompare(b.n);
    });
  for (const { n } of ranked) {
    const candidate = path.join(base, n);
    if (!mustHave) return candidate;
    try {
      // `mustHave` both filters (only a build that really carries the piece counts) and completes the
      // path, so the seed can say "the newest driver-kit build's km folder" without naming a version.
      if (fs.existsSync(path.join(candidate, mustHave))) return path.join(candidate, mustHave);
    } catch { /* unreadable: try the next build */ }
  }
  return null;
}

// The durable PATH, as this machine declares it, alongside the one this process inherited.
//
// process.env.PATH is a snapshot taken when the host started. A toolchain installed afterwards - rustup
// writing its shims to %USERPROFILE%\.cargo\bin and appending that to the user PATH - stays invisible to
// it until the host is restarted, so a language that builds and runs reads as absent. On this machine
// that is exactly what happened: cargo 1.100.1 exists and builds a release binary, and library_langs
// answered "rust: absent" because that directory joined the user PATH after the host was running.
//
// The durable values are read from the two places Windows keeps them. Nothing is guessed about anyone's
// disk layout: these are the machine's own declarations, which is the difference between reading a
// record and inventing one.
//
// Cached, because resolveOnPath runs once per candidate per scan and a registry read per call would
// make the language scan the slowest thing in the plugin.
let durablePathCache = null;
export function durablePathDirs() {
  if (process.platform !== "win32") return [];
  const cacheKey = [process.env.USERPROFILE || "", process.env.USERNAME || ""].join("|");
  if (durablePathCache && durablePathCache.key === cacheKey) return durablePathCache.dirs;
  const dirs = [];
  const seen = new Set();
  for (const keyPath of [
    "HKCU\\Environment",
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  ]) {
    try {
      const r = spawnSync("reg", ["query", keyPath, "/v", "Path"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
      const text = String((r && r.stdout) || "");
      const m = /Path\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(text);
      if (!m) continue;
      for (const raw of m[1].split(path.delimiter)) {
        const dir = expandDeclared(raw.trim().replace(/^"|"$/g, ""));
        if (dir && !seen.has(dir)) { seen.add(dir); dirs.push(dir); }
      }
    } catch { /* a key that cannot be read leaves the process PATH as the whole answer */ }
  }
  durablePathCache = { key: cacheKey, dirs };
  return dirs;
}

// Resolve a bare command name from PATH. Used for the neutral seed above, so a tool installed the normal
// way is found without naming anyone's disk layout. Returns null for anything containing a separator.
export function resolveOnPath(name) {
  if (!name || /[\\/]/.test(name)) return null;
  const dirs = String(process.env.PATH || "")
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  // The durable PATH is searched too, and appended rather than prepended: what this process was given
  // still wins, and the machine's own declaration fills in whatever it never saw.
  for (const d of durablePathDirs()) if (!dirs.includes(d)) dirs.push(d);
  const suffixes = process.platform === "win32"
    ? (/\.[A-Za-z0-9]+$/.test(name) ? [""] : String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean))
    : [""];
  for (const d of dirs) {
    for (const s of suffixes) {
      const p = path.join(d, name + s);
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
      } catch { /* unreadable entry: try the next one */ }
    }
  }
  return null;
}