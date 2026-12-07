// Auditing a directory against the Library, and the shapes a tool checks against.
//
// op=audit reports both directions and writes nothing; op=index registers what is missing, and only
// with an explicit confirmation. An indexer that would happily walk a whole drive is the very scan
// this plugin exists to replace, so a drive root is refused outright.
//
// Extracted from index.js because the tool modules call all of it: a tool cannot import the entry
// point without a cycle, and this layer knows nothing about schemas or the host.

import { indexFile, loadIndex } from "./library.js";
import { DETECT_CANDIDATES } from "./local-packs.js";
import { contentKind, readHeader, sniffFileType } from "./file-kind.js";
import { fingerprint } from "./objects.js";
import { decodeWorkspaceName, globalMap } from "./map/index.js";
import { dshSessionsDir } from "./sessions.js";
import { FILE_SIGNATURES } from "./signatures.js";
import fs from "node:fs";
import path from "node:path";


// Built-in entries a candidate would collide with (same type + name).
export function builtinCandidateConflicts(c) {
  return DETECT_CANDIDATES
    .filter((b) => b.type === c.type && b.name.toLowerCase() === String(c.name || "").toLowerCase())
    .map((b) => `${b.type} ${b.name}`);
}

// Identity, not format: a sha256 answers "are these still the same bytes", which is a different question
// from the one library_sniff answers ("what is this?"). Above the cap a file is hashed by size plus a head
// and a tail slice, and the result says `partial: true` rather than passing itself off as a full digest.
// A recorded `path` can be an address rather than a filesystem path - the Library deliberately keeps
// service endpoints (http://127.0.0.1:8100, a provider endpoint) in the same field. There is nothing to
// fingerprint at an address, and calling one "gone" because stat() cannot reach it would be a wrong
// finding in the direction that wastes someone's afternoon chasing a deletion that never happened.
export const ADDRESS_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

// Built-in signatures a candidate prefix could collide with (either direction).
export function builtinSigConflicts(sig) {
  const hits = [];
  for (const entry of FILE_SIGNATURES) {
    const a = entry.sig;
    const n = Math.min(a.length, sig.length);
    let same = true;
    for (let i = 0; i < n; i++) if (a[i] !== sig[i]) { same = false; break; }
    if (same) hits.push(`${entry.format} (${a.map((b) => b.toString(16).padStart(2, "0")).join(" ")})`);
  }
  return [...new Set(hits)];
}

// Shared walker: files whose type the library cannot identify (binary only - plain text is
// already covered by the text path). Used by `scan` (local proposals, may carry sample
// paths) and `report` (contribution archive - never carries paths).
export function collectUnidentified(dir, maxFiles, maxSamples = 3, withPaths = true) {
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
  const groups = new Map();
  for (const f of files) {
    const base = path.basename(f);
    if (base.startsWith(".")) continue;
    const ext = path.extname(base).toLowerCase().replace(".", "");
    if (!ext) continue;
    if (sniffFileType(f)) continue;
    if (contentKind(f) === "text") continue;
    const g = groups.get(ext) || { ext, count: 0, sampleCount: 0, samples: [], heads: [] };
    g.count++;
    if (g.heads.length < maxSamples) {
      g.sampleCount++;
      if (withPaths) g.samples.push(f);
      const h = readHeader(f, 16);
      if (h) g.heads.push(h);
    }
    groups.set(ext, g);
  }
  return { scanned: files.length, groups };
}

// A library drifts from the disk it describes: things appear that were never recorded, and records
// point at paths that no longer exist (recorded is not the same as addressable). `library_index`
// op=audit reports both directions and writes nothing; op=index registers what is missing, and only
// with an explicit confirmation. An indexer that would happily walk a whole drive is the very scan
// this plugin exists to replace, so a drive root is refused outright.
export const AUDIT_SKIP = new Set(["node_modules", ".git", ".svn", ".hg", "$RECYCLE.BIN", "System Volume Information", "__pycache__", ".venv", "venv", ".cache"]);

export const INDEXABLE_TOOL = /\.(exe|cmd|bat|ps1|sh|bash|mjs|cjs|js|py|rb|pl|jar|lua|awk|sed)$/i;

export function auditKey(p) {
  const abs = path.resolve(String(p));
  // Windows paths are case-insensitive, so two records differing only in case are one location.
  return process.platform === "win32" ? abs.replace(/\\/g, "/").toLowerCase() : abs;
}

export function isDriveRoot(p) {
  const s = String(p == null ? "" : p).trim();
  if (!s) return true;
  try {
    const abs = path.resolve(s);
    return abs === path.parse(abs).root;
  } catch { return true; }
}

// Bounded walk: an explicit depth and an explicit entry ceiling, skipping the directories that are
// never the answer (dependency trees, VCS metadata, caches).
export function auditWalk(root, depth, maxFiles) {
  const out = [];
  let truncated = false;
  const walk = (dir, level) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= maxFiles) { truncated = true; return; }
      if (AUDIT_SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      out.push({ path: full, name: e.name, kind: e.isDirectory() ? "dir" : "file" });
      if (e.isDirectory() && !(typeof e.isSymbolicLink === "function" && e.isSymbolicLink()) && level < depth) walk(full, level + 1);
    }
  };
  walk(path.resolve(root), 1);
  return { entries: out, truncated };
}

// Both directions at once: on-disk entries with no record, and records under this root whose path is gone.
export function auditAgainstLibrary(root, depth, maxFiles) {
  const { entries, truncated } = auditWalk(root, depth, maxFiles);
  const index = loadIndex();
  const recorded = new Map();
  for (const o of index.objects) {
    if (!o.path) continue;
    recorded.set(auditKey(o.path), o);
  }
  const rootKey = auditKey(root);
  const missing = [];
  for (const e of entries) if (!recorded.has(auditKey(e.path))) missing.push(e);
  const dead = [];
  for (const o of index.objects) {
    if (!o.path) continue;
    const key = auditKey(o.path);
    if (key !== rootKey && !key.startsWith(rootKey.endsWith("/") ? rootKey : rootKey + "/")) continue;
    let alive = false;
    try { alive = fs.existsSync(o.path); } catch { alive = false; }
    if (!alive) dead.push({ type: o.type, name: o.name, source: o.source, path: o.path, createdAt: o.createdAt || null });
  }
  return {
    entries,
    truncated,
    scanned: { entries: entries.length, files: entries.filter((e) => e.kind === "file").length, dirs: entries.filter((e) => e.kind === "dir").length },
    missing,
    dead,
  };
}

// ---- library_project: the dependency map of one project ----
//
// Why it belongs here: the Library answers "what is on this machine"; this answers "what is inside one
// project". Same idea, different scale. The language rules live in lib/project-map.js as data, not code,
// so adding a language is one record rather than a change to the walk.
// Level 3 needs the list of workspaces this host has actually run in, and that list is measured rather
// than copied from a document: a DSH session directory is named after the directory its session ran
// in, encoded, so one readdir answers it without opening a single session body. Every decoded path is
// still held against the disk by globalMap - the encoding cannot distinguish a dash inside a directory
// name from a path separator, and the entries that fail that check are reported instead of believed.
export function workspacesFromSessions(directory) {
  const root = directory || dshSessionsDir();
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const decoded = decodeWorkspaceName(entry.name);
    if (!decoded) continue;
    let sessions = 0;
    try {
      sessions = fs.readdirSync(path.join(root, entry.name)).filter((n) => n.startsWith("session-")).length;
    } catch {
      sessions = 0;
    }
    rows.push({ path: decoded, sessions, encoded: entry.name });
  }
  return rows;
}

// A project the Library already recorded as a workspace still belongs on the level-3 map even when no
// session directory names its parent - that is what interop with the rest of the Library means here.
export function knownWorkspacePaths() {
  let index;
  try {
    index = JSON.parse(fs.readFileSync(indexFile(), "utf8"));
  } catch {
    return [];
  }
  const out = new Set();
  for (const object of Array.isArray(index.objects) ? index.objects : []) {
    if (!object || object.type !== "workspace") continue;
    if (typeof object.path === "string" && path.isAbsolute(object.path)) out.add(object.path);
  }
  return [...out];
}

export function semanticsFindings({ events, nodes, projectedMessages, deriveEventMessage, session }) {
  const ROLE_BY_TYPE = { "system/message": "system", "developer/message": "developer", "user/message": "user", "assistant/message": "assistant", "tool/result": "tool" };
  const findings = { source: 0, role: 0, mismatch: 0, id: 0, content: 0, repeat: 0, openFailed: 0 };
  const samples = { source: [], role: [], mismatch: [], id: [], content: [], repeat: [], openFailed: [] };
  const addSample = (kind, entry) => { if (samples[kind].length < 5) samples[kind].push(entry); };
  const seenIds = new Map();
  let examined = 0;
  let derived = 0;
  for (const seq of nodes) {
    const event = events[seq];
    if (!event) continue;
    examined += 1;
    let message;
    try {
      message = deriveEventMessage(event, projectedMessages);
    } catch (error) {
      findings.openFailed += 1;
      addSample("openFailed", { session: String(session).slice(0, 40), seq, reason: String((error && error.message) || error).slice(0, 140) });
      continue;
    }
    if (message === null || message === undefined) continue;
    derived += 1;
    const where = { session: String(session).slice(0, 40), seq, type: String(event.type || "") };
    const want = ROLE_BY_TYPE[event.type];
    if (want !== undefined && message.role !== want) { findings.mismatch += 1; addSample("mismatch", { ...where, role: String(message.role), want }); }
    else if (typeof message.role !== "string" || message.role === "") { findings.role += 1; addSample("role", where); }
    if (typeof message.id !== "string" || message.id === "") { findings.id += 1; addSample("id", where); }
    const source = message.source;
    if (!source || typeof source !== "object" || typeof source.kind !== "string" || source.kind === "" || source.kind === "plugin") {
      findings.source += 1;
      addSample("source", { ...where, kind: source && typeof source === "object" ? String(source.kind) : "(none)" });
    }
    if (!Array.isArray(message.content)) { findings.content += 1; addSample("content", where); }
    if (typeof message.id === "string" && message.id !== "") {
      if (seenIds.has(message.id)) {
        findings.repeat += 1;
        addSample("repeat", { ...where, id: message.id, firstSeq: seenIds.get(message.id) });
      } else seenIds.set(message.id, seq);
    }
  }
  return { findings, samples, nodes: examined, derived };
}
