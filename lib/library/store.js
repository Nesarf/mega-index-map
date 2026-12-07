// The index: shards on disk, the in-memory copy, and the atomic write that puts one into the other.
//
// A branch of the Library gets its own shard file, and the single-file ceiling is where a branch stops
// spilling into parts. The cache lives here rather than in a caller because a reading that forgets what
// it just read would re-parse a large index on every record.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { candidatesFile, indexFile, libraryDir } from "./paths.js";
import { appendLog, ensureLibrary } from "./meta.js";
import { acquireLibraryLock, releaseLibraryLock, sleepSync } from "./lock.js";

// A whole-machine index does not fit in one JSON string. Node caps a single string at roughly
// 512 MB, and a record costs about 630 bytes, so the ceiling lands near 800k records - while this
// machine alone carries 2.2M files across five drives. Parsing a 1.3 GB index.json does not fail
// slowly; it throws. So records whose path starts with a drive letter live in index.<LETTER>.json,
// one file per drive, and index.json keeps the metadata plus every record that has no path at all
// (the session-mined ones carry addresses, not paths).
//
// loadIndex merges the shards back into one array, so every caller above this line - query, status,
// verify, rebuild, prune, the integrity checks - never has to know the split exists. saveIndex is
// the only place that has to.
export const SHARD_LETTER = /^([A-Za-z]):[\\/]/;

// One record costs about 630 bytes of formatted JSON. 150,000 of them is roughly 95 MB per shard,
// which leaves a wide margin under the single-string ceiling even if the records grow fatter.
export const SHARD_RECORDS = 150000;

// Below this the whole library stays in one index.json. That is not an optimisation: it is what
// keeps every reader (the self-check reads the file directly in fifteen places, the MCP server and
// the CLI open it too) correct without any of them learning that sharding exists. Sharding is a
// property of a library that has outgrown one string, not of every library.
export const SINGLE_FILE_BYTES = 200 * 1024 * 1024;

// The record count below which saveIndex may even attempt the single-file layout. It exists because
// asking "is the whole library under SINGLE_FILE_BYTES?" used to mean serialising the whole library
// first - and that string is exactly what V8 refuses once the library grows (the ceiling is near
// 512 MB, so a million records throw "Invalid string length"). The measurement killed the thing it
// was measuring, and sharding - the half written for exactly that growth - was never reached.
// 300,000 records is roughly 150 MiB of compact JSON at the ~500 bytes a record measures today,
// comfortably inside the 200 MiB threshold; past that the library shards without measuring anything.
export const SINGLE_FILE_RECORDS = 300000;

export function shardLetterFor(obj) {
  if (!obj || !obj.path) return null;
  const m = SHARD_LETTER.exec(String(obj.path));
  return m ? m[1].toUpperCase() : null;
}

export function shardFile(letter, part) {
  return path.join(libraryDir(), `index.${letter}.${part}.json`);
}

// Returns [{ letter, part, key, file }] sorted, so a caller can diff it against what it just wrote.
export function listShards() {
  let names = [];
  try {
    names = fs.readdirSync(libraryDir());
  } catch {
    return [];
  }
  return names
    .map((n) => /^index\.([A-Z])\.(\d+)\.json$/.exec(n))
    .filter(Boolean)
    .map((m) => ({ letter: m[1], part: Number(m[2]), key: `${m[1]}.${m[2]}`, file: path.join(libraryDir(), m[0]) }))
    .sort((a, b) => (a.letter === b.letter ? a.part - b.part : a.letter < b.letter ? -1 : 1));
}

export function readIndexFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// Reading the whole library costs a full parse of every shard - measured on this machine 2026-12-06 at
// 5.1 s and 814 MB across thirteen files, 1.65 million records. Every read-only tool paid that once per
// call, and the answer only changes when something writes. So the parsed library is kept and keyed by a
// stamp of the files it came from: a handful of stats instead of eight hundred megabytes, dropped the
// moment any file's mtime or size moves.
//
// The stamp is taken twice, before and after the read. A write landing during the read would otherwise be
// cached under the stamp of the files as they were beforehand - a cache that claims to be current and is
// wrong, which is the one failure worse than being slow. When the two stamps disagree nothing is cached.
//
// A caller on the read path gets the cached object itself and must not mutate it. That is not an unstated
// convention: every writer in this file already runs inside updateIndex, which bypasses the cache, so the
// only objects handed out are the ones nothing is going to change.
export let indexCache = null;

// mtime plus size per file. A writer that rewrites a shard always moves at least one of them, and this
// deliberately does not digest the bytes: the point is to avoid reading them, and a hash would read them.
export function indexStamp() {
  const parts = [];
  const files = [indexFile(), ...listShards().map((s) => s.file)];
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      parts.push(f + ":" + st.mtimeMs + ":" + st.size);
    } catch {
      parts.push(f + ":-");
    }
  }
  return parts.join("|");
}

export function loadIndex(opts) {
  const fresh = !!(opts && opts.fresh);
  const before = fresh ? null : indexStamp();
  if (!fresh && indexCache && indexCache.stamp === before) return indexCache.value;
  // A library directory that cannot be created must not make every read throw: if the index file
  // is already there and readable, reading it is the best answer we can give.
  try {
    ensureLibrary();
  } catch { /* fall through to a plain read attempt */ }
  const file = indexFile();
  let base = null;
  if (fs.existsSync(file)) {
    base = readIndexFile(file);
    if (!base) {
      // Corrupt library file: back it up before returning empty, so the next record
      // doesn't overwrite-and-lose the salvageable remnants.
      try {
        const bak = path.join(libraryDir(), `index.json.corrupt-${Date.now()}`);
        fs.copyFileSync(file, bak);
      } catch {}
    }
  }
  if (!base || typeof base !== "object") base = { version: 1, generatedAt: null, objects: [] };
  if (!Array.isArray(base.objects)) base.objects = [];
  // One unreadable shard must not hide the rest: a corrupt shard is backed up and skipped, and the
  // reason is logged, because a silently missing quarter of the library looks exactly like a
  // quarter that was never recorded.
  for (const s of listShards()) {
    const sh = readIndexFile(s.file);
    if (!sh || !Array.isArray(sh.objects)) {
      try {
        const bak = `${s.file}.corrupt-${Date.now()}`;
        fs.copyFileSync(s.file, bak);
      } catch {}
      try {
        appendLog({ op: "load", type: null, name: s.file, source: s.key, disposition: null, detail: "shard unreadable; backed it up and continued with the other shards" });
      } catch {}
      continue;
    }
    for (const o of sh.objects) base.objects.push(o);
  }
  if (!fresh) {
    const after = indexStamp();
    if (after === before) indexCache = { stamp: before, value: base };
  }
  return base;
}

// Atomic write shared by the main file and every shard: temp file plus rename, with the retry and
// the in-place fallback described below.
export function writeJsonAtomic(file, value, payload) {
  const tmp = `${file}.tmp-${process.pid}`;
  // A caller that already serialised the value passes it in: for a sharded save the same text is
  // measured once to choose the layout and then written, and serialising a half-million records
  // twice is pure cost.
  const text = payload === undefined ? JSON.stringify(value, null, 2) : payload;
  try {
    fs.writeFileSync(tmp, text, "utf8");
    // On Windows a rename over a file that another process holds open fails (EPERM/EBUSY/EACCES),
    // and readers here are deliberately lock-free, so a concurrent read can block the swap. Retry
    // briefly; if the swap still cannot happen, fall back to writing in place, because keeping the
    // record matters more than keeping the crash-safety of the rename.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (e) {
        const transient = ["EPERM", "EACCES", "EBUSY", "EAGAIN"].includes(e && e.code);
        if (!transient || attempt >= 9) {
          fs.writeFileSync(file, text, "utf8");
          appendLog({ op: "save", type: null, name: path.basename(file), source: null, disposition: null, detail: `atomic rename blocked (${String((e && e.code) || e)}); wrote it in place instead` });
          try { fs.rmSync(tmp, { force: true }); } catch {}
          break;
        }
        sleepSync(25 + attempt * 10);
      }
    }
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

export function saveIndex(index) {
  try {
    ensureLibrary();
  } catch (e) {
    throw new Error(`library is not writable at ${libraryDir()} (${String((e && e.code) || e)}): nothing was saved`);
  }
  const objs = Array.isArray(index.objects) ? index.objects : [];
  // Single file, or shards? This used to be decided by serialising the whole library and measuring
  // the result - a measurement that throws on exactly the libraries the sharded layout exists for
  // (V8 refuses a string near 512 MB, so a library past about a million records never reached the
  // branch below, and every later save died with "Invalid string length"). The count check comes
  // first now: under SINGLE_FILE_RECORDS the string is small enough to build and measure honestly,
  // and above it the library shards without ever building one.
  // A library that shrinks back under the threshold loses its segments, and the manifest has to go
  // with them: a digests list left in a single-file library would describe files that are not there.
  const plain = { ...index };
  delete plain.shardDigests;
  // A test needs to see the sharded path without writing 300,000 records to reach it. This switch can
  // only force sharding on, never off - a library above the real threshold stays sharded whatever it is
  // set to - so it narrows what a test exercises without being able to change what a real save does. It
  // is read here rather than into a module constant because a test sets it after this file is imported.
  const forceShards = process.env.MIM_FORCE_SHARDS === "1";
  let whole = null;
  if (!forceShards && objs.length <= SINGLE_FILE_RECORDS) {
    const candidate = JSON.stringify(plain, null, 2);
    if (candidate.length < SINGLE_FILE_BYTES) whole = candidate;
  }
  // Small library: one file, all of it. This is the layout every other reader already assumes -
  // the self-check parses index.json directly in fifteen places, and so do the MCP server and the
  // CLI - so the split only begins when the file it would need has outgrown a single JSON string.
  if (whole !== null) {
    writeJsonAtomic(indexFile(), plain, whole);
    for (const s of listShards()) {
      try { fs.rmSync(s.file, { force: true }); } catch {}
    }
    return indexFile();
  }
  // Large library: one file per drive, cut into segments of SHARD_RECORDS so that no single shard
  // can itself approach the ceiling. index.json keeps the metadata and the path-less records.
  const byShard = new Map();
  const rest = [];
  for (const o of objs) {
    const letter = shardLetterFor(o);
    if (!letter) { rest.push(o); continue; }
    if (!byShard.has(letter)) byShard.set(letter, []);
    byShard.get(letter).push(o);
  }
  const stamped = index.generatedAt || new Date().toISOString();
  // Which segments still say what they said last time? Measured on this machine 2026-12-06, on the
  // 1,652,882-record library: one segment is 77 MB and 150,000 records, writing all thirteen costs
  // 9.4 s, and of that 245 ms per segment is serialising and 476 ms is the write itself. A record
  // write changes one segment, so twelve of thirteen were being rewritten with bytes identical to
  // the ones already on disk.
  //
  // The digest is taken over the records alone, not over `generatedAt`: that field moves on every
  // save, so including it would make every digest differ and nothing would ever be skipped.
  const previous = index && index.shardDigests && typeof index.shardDigests === "object" ? index.shardDigests : {};
  const digests = {};
  const needed = new Set();
  const changed = [];
  let reused = 0;
  for (const [letter, list] of byShard) {
    for (let part = 0; part * SHARD_RECORDS < list.length; part++) {
      const slice = list.slice(part * SHARD_RECORDS, (part + 1) * SHARD_RECORDS);
      const key = `${letter}.${part}`;
      const body = JSON.stringify(slice);
      const digest = createHash("sha256").update(body).digest("hex");
      needed.add(key);
      digests[key] = digest;
      if (previous[key] === digest) { reused++; continue; }
      changed.push({ file: shardFile(letter, part), body });
    }
  }
  // Segments first, the manifest last. A save that dies after writing segments but before rewriting
  // index.json leaves the old digests in place, so the next save rewrites every segment - wasteful
  // and correct. The other order would leave the manifest saying a segment is current when it is not,
  // which is how a record goes missing without anyone seeing an error.
  for (const c of changed) {
    writeJsonAtomic(c.file, null, `{"version":1,"generatedAt":${JSON.stringify(stamped)},"objects":${c.body}}`);
  }
  writeJsonAtomic(indexFile(), { ...index, objects: rest, shardDigests: digests });
  if (reused > 0) {
    try { appendLog({ op: "save", type: null, name: path.basename(indexFile()), source: null, disposition: null, detail: `wrote ${changed.length} of ${changed.length + reused} segment(s); ${reused} unchanged and left alone` }); } catch {}
  }
  // A segment that no longer exists is removed rather than left behind: a shrinking library must
  // not keep claiming records it no longer has, and a stale shard would be read back as data.
  for (const s of listShards()) {
    if (needed.has(s.key)) continue;
    try { fs.rmSync(s.file, { force: true }); } catch {}
  }
  return indexFile();
}

// Every read-modify-write cycle on the index goes through here, so no writer is left unlocked.
export function updateIndex(mutator) {
  const lock = acquireLibraryLock();
  try {
    // fresh: this is the read half of a read-modify-write. A cached copy would be one another process may
    // already have moved past, and the mutator's changes would then be written over a record that arrived
    // in between - the cache is for readers, and this is not one.
    const index = loadIndex({ fresh: true });
    const result = mutator(index);
    index.generatedAt = new Date().toISOString();
    saveIndex(index);
    // The write just made every cached read stale. Replacing the cache with what was written is cheaper
    // than dropping it, and the two describe the same library by construction.
    indexCache = { stamp: indexStamp(), value: index };
    return result;
  } finally {
    releaseLibraryLock(lock);
  }
}

// The notice wants to say how much is already recorded, not to re-read the index on every step.
export let libraryCountsCache = null;

export function libraryCounts() {
  const now = Date.now();
  if (libraryCountsCache && now - libraryCountsCache.at < 60000) return libraryCountsCache.value;
  let objects = 0;
  let candidates = 0;
  try { objects = (JSON.parse(fs.readFileSync(indexFile(), "utf8")).objects || []).length; } catch { objects = 0; }
  try { candidates = (JSON.parse(fs.readFileSync(candidatesFile(), "utf8")).candidates || []).length; } catch { candidates = 0; }
  const value = { objects, candidates };
  libraryCountsCache = { at: now, value };
  return value;
}
