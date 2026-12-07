// Mining the session history for what this Library actually indexes.
//
// A conversation is mostly conversation; what a Library wants from it is the handful of facts about
// THIS machine that came up in passing. Split out of index.js: this layer reads sessions through
// ./sessions.js and writes records through ./objects.js, and it is the only place that decides what a
// transcript is allowed to contribute.

import { ensureLibrary, libraryDir, miningProgressFile, updateIndex } from "./library.js";
import { EXT_FAMILY, encryptSensitive, fingerprint, makeId, storeObject } from "./objects.js";
import { declaredEnv, resolveOnPath } from "./paths.js";
import { dshSessionsDir, listSessionSources, sessionArchiveLogs, sessionRecordText, zstdFrameOffsets } from "./sessions.js";
import { FILE_SIGNATURES } from "./signatures.js";
import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";

// A conversation is mostly conversation; what a Library wants from it is the handful of facts about THIS
// machine that came up in passing - a tool that was used and really exists here, a path that is real, a
// local endpoint, an environment variable that is set, a file format that appeared. Measured here: 246
// sessions decompress to 1,509 MB and 1,478,647 records, read in 70.8 s. Nothing like that volume can be
// stored, and it should not be: mining is existence-filtered, so a name that does not resolve on this
// machine is dropped rather than recorded, and every mined row carries source "session-mining" and a
// name derived from the fact itself - which makes a later pass replace the earlier one instead of piling up.
export const MINED_SOURCE = "session-mining";

// A format lead is a hint, so it must be evidence rather than a coincidence: an extension mentioned once in
// 1.5 million records is usually a hash or a token, while a real format recurs. Tools, paths, endpoints and
// variables are existence-checked, so they need no such threshold.
export const MINED_LEAD_MIN_HITS = 2;

export const MINED_PATH = /(?<![A-Za-z0-9_$])(?:[A-Za-z]:[\\/][^\s"'`<>|?*\[\]]+|\/(?:usr|opt|home|etc|var|srv|mnt)\/[^\s"'`<>|?*\[\]]+)/g;

export const MINED_EXEC = /\b([A-Za-z0-9_.+-]+\.(?:exe|cmd|bat|ps1|sh|bash|py|mjs|cjs|js|jar|lua|pl))\b/gi;

export const MINED_TICK = /`([A-Za-z0-9_.+-]{1,40})`/g;

export const MINED_ENDPOINT = /\b(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d{2,5})\b/g;

export const MINED_ENVVAR = /%([A-Za-z_][A-Za-z0-9_]*)%|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export const MINED_EXT_STEM = /\b(?![.\d])[A-Za-z0-9_][A-Za-z0-9_.+-]{0,40}\.([A-Za-z][A-Za-z0-9]{0,7})\b/g;

// A host name is not a file format: these read as extensions all the time.
export const MINED_TLD = new Set(["com", "net", "org", "edu", "gov", "info", "biz", "xyz", "top", "site", "online", "io", "ai", "co", "me", "tv", "app", "dev", "cn", "jp", "kr", "tw", "hk", "sg", "us", "uk", "de", "fr", "ru", "nl", "se", "it", "es", "br", "au", "ca", "in", "id", "th", "vn", "ph", "my"]);

export const MINED_EXT_TICK = /`\.([A-Za-z][A-Za-z0-9]{0,7})`/g;

// Names an installer leaves behind are real files and useless facts.
export const MINED_NOISE = /^(?:unins\d*|uninstall|uninstaller|setup|install|installer|remove|update|helper|crashpad_handler|elevate)$/i;

// Every timestamp this plugin writes is UTC ISO-8601 - markers, ordering and supersede decisions all
// compare on one ruler - but a report is read by a person on a local clock, so the host's UTC offset
// travels with the times instead of being guessed at.
// Never expires: the host's UTC offset does not change while the process runs.
export let timezoneInfoCache = null;

export function timezoneInfo() {
  if (timezoneInfoCache) return timezoneInfoCache;
  const offsetMinutes = -new Date().getTimezoneOffset();
  const abs = Math.abs(offsetMinutes);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const utcOffset = sign + String(Math.floor(abs / 60)).padStart(2, "0") + ":" + String(abs % 60).padStart(2, "0");
  let name = "";
  try { name = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { name = ""; }
  const localNow = new Date(Date.now() + offsetMinutes * 60000).toISOString().replace("Z", utcOffset);
  timezoneInfoCache = { offsetMinutes, name, utcOffset, localNow };
  return timezoneInfoCache;
}

export function miningStateFile() { return path.join(libraryDir(), "bootstrap-state.json"); }

export function readMiningState() {
  try { return JSON.parse(fs.readFileSync(miningStateFile(), "utf8")); } catch { return null; }
}

// Every step is a line, so progress is visible while it happens rather than only at the end.
export function writeMiningState(state) {
  try {
    ensureLibrary();
    // The state file also carries the resume marker, so a progress write must never drop \`seen\`: when the
    // caller's state does not have it, carry the one already on disk forward (regression: the closing
    // progress write used to erase the marker, which made every pass re-read the whole history).
    let seen = state.seen;
    if (!seen) {
      try {
        const prev = JSON.parse(fs.readFileSync(miningStateFile(), "utf8"));
        seen = (prev && prev.seen) || (prev && prev.last && prev.last.seen) || null;
      } catch { seen = null; }
    }
    const payload = seen ? { ...state, seen } : state;
    fs.writeFileSync(miningStateFile(), JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.appendFileSync(miningProgressFile(), JSON.stringify({ at: new Date().toISOString(), phase: state.phase, sessionsDone: state.sessionsDone, sessionsTotal: state.sessionsTotal, file: state.currentFile || null, records: state.records, found: state.found, added: state.added, updated: state.updated }) + "\n", "utf8");
  } catch { /* progress must never break the pass */ }
}

// Existence is what separates a fact from a mention: a path that is not on this machine, a name that does
// not resolve, a variable that is not set are all mentions, and mentions are dropped here.
export function mineSessionText(text, sink) {
  // One stat per path, cached, and the answer is the stat rather than a bare boolean: "it exists" is the
  // cheap half of "it is there and usable", and the size is the other half. No digest is taken here - this
  // pass re-learns a fact about a path, it does not re-read the file. upsertMined carries an earlier digest
  // forward instead, which is why a pass does not cost what an index does.
  const statOf = (candidate) => {
    if (sink.stat.has(candidate)) return sink.stat.get(candidate);
    let st = null;
    try { st = fs.statSync(candidate); } catch { st = null; }
    sink.stat.set(candidate, st);
    return st;
  };
  const add = (type, name, path_, desc, tag, size) => {
    const key = `${type}::${name}`;
    const known = sink.seen.get(key);
    if (known) { known.hits++; return; }
    const rec = { type, name, path: path_ || "", description: desc, tags: [tag, "mined"], hits: 1 };
    if (typeof size === "number") rec.size = size;
    sink.seen.set(key, rec);
    sink.records.push(rec);
  };
  for (const m of text.matchAll(MINED_PATH)) {
    // A path in a session arrives with its separators doubled (the host escapes them in JSON),
    // so normalise it: the Library should hold one canonical spelling of one fact.
    let p = m[0].replace(/[.,;:)\]]+$/, "").replace(/[\\/]{2,}/g, "\\");
    try { p = path.normalize(p); } catch { /* keep what we have */ }
    if (!p || MINED_NOISE.test(path.basename(p).replace(/\.[^.]+$/, ""))) continue;
    const st = statOf(p);
    if (!st) continue;
    const name = path.basename(p) || p;
    // A directory has no size worth recording; a file's size is the cheap evidence that it is whole.
    const size = st.isDirectory() ? undefined : st.size;
    if (st.isDirectory()) add("env", `${name} (directory)`, p, "directory seen in a session and present on this machine", "mined:dir");
    else if (/\.(exe|cmd|bat|ps1|sh|py|mjs|cjs|js|jar)$/i.test(p)) add("tool", name.replace(/\.[^.]+$/, ""), p, "executable seen in a session and present on this machine", "mined:tool", size);
    else add("file", name, p, "file seen in a session and present on this machine", "mined:file", size);
  }
  for (const m of text.matchAll(MINED_EXEC)) {
    const base = m[1];
    let resolved = null;
    try { if (fs.existsSync(m[0])) resolved = m[0]; } catch { resolved = null; }
    if (!resolved) resolved = resolveOnPath(base);
    if (!resolved) continue;
    if (MINED_NOISE.test(base.replace(/\.[^.]+$/, ""))) continue;
    add("tool", base.replace(/\.[^.]+$/, ""), resolved, `tool named in a session and resolvable on this machine (${base})`, "mined:tool");
  }
  for (const m of text.matchAll(MINED_TICK)) {
    const token = m[1];
    if (token.length < 2 || /[\\/]/.test(token) || !/^[A-Za-z][A-Za-z0-9_.+-]*$/.test(token)) continue;
    const resolved = resolveOnPath(token);
    if (!resolved) continue;
    if (MINED_NOISE.test(token.replace(/\.[^.]+$/, ""))) continue;
    add("tool", token.replace(/\.[^.]+$/, ""), resolved, "command named in a session and resolved from PATH", "mined:tool");
  }
  for (const m of text.matchAll(MINED_ENDPOINT)) {
    add("env", `localhost:${m[1]}`, `http://127.0.0.1:${m[1]}`, "local endpoint mentioned in a session (recorded, never probed: this plugin does no network I/O)", "mined:endpoint");
  }
  for (const m of text.matchAll(MINED_ENVVAR)) {
    const name = m[1] || m[2];
    if (!name) continue;
    const value = declaredEnv(name);
    if (value === null || value === undefined || value === "") continue;
    add("env", `%${name}%`, String(value).slice(0, 300), "environment variable mentioned in a session and set on this machine", "mined:env");
  }
  const lead = (ext) => {
    if (!ext || ext.length < 2 || !/[A-Za-z]/.test(ext) || MINED_TLD.has(ext)) return;
    // EXT_FAMILY is this plugin's own answer to "is this extension known" - text, ZIP packages and the
    // binary families - so a lead is only something that list does not already cover.
    if (EXT_FAMILY[ext] || FILE_SIGNATURES.some((s) => (s.ext || []).includes(ext))) return;
    add("reference", `.${ext}`, "", "file format mentioned in a session that this format library does not know yet - consider library_format op=propose or op=learn", "mined:ext");
  };
  // A stem before the dot (report.tfpk) or a backticked bare extension is a format mention; a bare
  // ".ext" in CSS or prose text is not - which is where the noise came from, so it is no longer accepted.
  for (const m of text.matchAll(MINED_EXT_STEM)) {
    const stem = m[0].slice(0, m[0].length - m[1].length - 1);
    if (!/[0-9_-]/.test(stem)) continue;      // a plain identifier is a code member, not a file name
    lead(m[1].toLowerCase());
  }
  for (const m of text.matchAll(MINED_EXT_TICK)) lead(m[1].toLowerCase());
}

export function mineSessionFile(file, sink) {
  let buf;
  // Two different faults, and they must not share a counter. A file that cannot be opened is worth
  // retrying: it may be locked right now and fine in a minute. Damage inside the bytes is not - the same
  // bytes give the same answer tomorrow. So `unreadable` is the verdict (do not mark it read) and `failed`
  // is a diagnostic (it was read; a line or a frame in it did not decode).
  try { buf = fs.readFileSync(file, null); } catch { return { records: 0, failed: 0, unreadable: 1 }; }
  let failed = 0;
  let records = 0;
  const mineText = (text) => {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { failed++; continue; }
      records++;
      const type = String(rec && rec.type || "");
      if (type === "tool/call" || type === "tool/result" || type === "user/message" || type === "assistant/message") {
        mineSessionText(sessionRecordText(rec), sink);
      }
    }
  };
  if (/\.zip$/i.test(file)) {
    try {
      for (const entry of sessionArchiveLogs(buf)) mineText(entry.toString("utf8"));
    } catch { failed++; }
  } else if (/\.zstd$/i.test(file)) {
    const offsets = zstdFrameOffsets(buf);
    if (offsets.length === 0) failed++;
    for (let k = 0; k < offsets.length; k++) {
      const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length;
      let text;
      try { text = zstdDecompressSync(buf.subarray(offsets[k], end)).toString("utf8"); } catch { failed++; continue; }
      mineText(text);
    }
  } else {
    mineText(buf.toString("utf8"));
  }
  return { records, failed, unreadable: 0 };
}

// Invalidate only the old JSONL/ZIP markers, which could claim success without reading anything.
export function miningStamp(file, stat) {
  const format = /\.(jsonl|zip)$/i.test(file) ? "jsonl-zip-v1:" : "";
  return `${format}${stat.size}:${Math.floor(stat.mtimeMs)}`;
}

// Replace by key, never pile up: the same type+name+source is the same fact learned again, so the newer
// knowledge wins and the older row is superseded (the index keeps the newest, the log keeps the change).
export function upsertMined(records) {
  const stamped = new Date().toISOString();
  return updateIndex((index) => {
    let added = 0;
    let updated = 0;
    let encrypted = 0;
    for (const rec of records) {
      if (rec.type === "reference" && rec.hits < MINED_LEAD_MIN_HITS) continue;
      const obj = {
        id: makeId(rec.type, MINED_SOURCE, rec.name),
        type: rec.type,
        name: rec.name,
        source: MINED_SOURCE,
        path: rec.path || "",
        description: rec.description,
        tags: rec.tags,
        hits: rec.hits,
        summary: `seen ${rec.hits} time(s) in the session history; mined ${stamped}`,
        createdAt: stamped,
      };
      // The size comes from this pass's own stat, so it is current every time. Only a file has one - a
      // directory's size is a storage detail, and an endpoint or an environment variable has no file at all.
      if (typeof rec.size === "number") obj.size = rec.size;
      const at = index.objects.findIndex((o) => o.type === rec.type && o.name === rec.name && o.source === MINED_SOURCE);
      const prev = at >= 0 ? index.objects[at] : null;

      // A pass re-learns a fact; it does not re-read the file. Dropping the digest because the row is being
      // rewritten made fingerprint coverage fall on every pass (97.5% to 58.9% in one boot), which then read
      // as an archive that had gone unverified. Carry it forward while the path is the same - and carry only
      // the digest, because the size above is newer than the one that came with it.
      if (prev && prev.sha256 && prev.path && prev.path === obj.path) {
        obj.sha256 = prev.sha256;
        obj.partial = prev.partial;
        obj.hashedAt = prev.hashedAt;
      }

      // A review is a decision a person made about this record, and a later pass must not silently undo it -
      // in either direction. Clearing a record and then watching the next boot encrypt it again (and drop the
      // marker with it) was the visible symptom; the dangerous direction is the other one, where a sealed
      // record whose path no longer appears in any session would be written back in the clear.
      if (prev && prev.sensitivityReview) {
        const decision = prev.sensitivityReview.decision;
        if (decision === "cleared") {
          obj.sensitivityReview = prev.sensitivityReview;
          if (at >= 0) index.objects.splice(at, 1);
          index.objects.push(obj);
          if (at >= 0) updated++; else added++;
          continue;
        }
        if (decision === "protected") {
          obj.sensitivityReview = prev.sensitivityReview;
          if (at >= 0) index.objects.splice(at, 1);
          index.objects.push({
            id: obj.id,
            type: obj.type,
            name: obj.name,
            source: obj.source,
            sensitive: true,
            createdAt: obj.createdAt,
            sensitivityReview: prev.sensitivityReview,
            __content: encryptSensitive(obj),
          });
          encrypted++;
          if (at >= 0) updated++; else added++;
          continue;
        }
      }

      // Every writer goes through the same door: a mined fact whose text trips the sensitive patterns is
      // encrypt-isolated like any other object, never pushed into the index in the clear. This writer used
      // to bypass storeObject, so the two writers disagreed about what to do with the same string.
      if (at >= 0) index.objects.splice(at, 1);
      if (storeObject(index, obj)) encrypted++;
      if (at >= 0) updated++; else added++;
    }
    return { added, updated, encrypted };
  });
}

// The pass itself. Every step writes its progress before the next one starts, it resumes from the marker,
// and it stops on a budget rather than holding the host open indefinitely.
export async function runSessionMining(opts) {
  const { budgetMs = 600000, maxSessions = 0, dir = dshSessionsDir(), log = null } = opts || {};
  const startedAt = Date.now();
  const state = readMiningState() || {};
  state.seen = (state.last && state.last.seen) || state.seen || {};
  const { live, archives } = listSessionSources(path.resolve(dir), 100000);
  const files = [...live, ...archives];
  const pending = files.filter((f) => {
    try { const st = fs.statSync(f); return state.seen[f] !== miningStamp(f, st); } catch { return false; }
  });
  const total = maxSessions > 0 ? Math.min(pending.length, maxSessions) : pending.length;
  const sink = { seen: new Map(), records: [], stat: new Map() };
  const base = {
    timezone: timezoneInfo(),
    phase: total ? "mining" : "complete",
    startedAt: new Date(startedAt).toISOString(),
    updatedAt: new Date().toISOString(),
    sessionsTotal: total,
    sessionsDone: 0,
    currentFile: null,
    budgetMs,
    records: 0,
    found: 0,
    added: 0,
    updated: 0,
  };
  writeMiningState(base);
  if (log && typeof log.info === "function") {
    log.info(`[mega-index-map] session mining: ${total} of ${files.length} session file(s) to read (budget ${Math.round(budgetMs / 1000)}s)`);
  }

  let stopped = null;
  let failed = 0;
  let unreadable = 0;
  let done = 0;
  const seen = { ...state.seen };
  for (let i = 0; i < total; i++) {
    if (Date.now() - startedAt > budgetMs) { stopped = "budget"; break; }
    const file = pending[i];
    base.currentFile = file;
    base.sessionsDone = i;
    writeMiningState(base);
    const res = mineSessionFile(file, sink);
    base.records += res.records;
    if (res.failed) failed++;
    // The marker follows whether the bytes could be OPENED, not whether they were perfect. A session with
    // a torn tail - the host was killed mid-write, which is the usual reason - gives up its good frames
    // today and the same good frames tomorrow, so re-reading it on every boot is a cost with no answer.
    // Before the two faults were split, one damaged line anywhere in the history held the pass at
    // "partial" for ever and made every start mine the whole store again.
    if (res.unreadable) unreadable++;
    else try { seen[file] = miningStamp(file, fs.statSync(file)); } catch { /* gone: leave it out */ }
    done++;
    // Hand the event loop back periodically: a long read must not look like a freeze.
    if (i % 20 === 19) await new Promise((resolve) => setImmediate(resolve));
    if (log && typeof log.info === "function" && (i === total - 1 || (i + 1) % 20 === 0)) {
      log.info(`[mega-index-map] session mining ${i + 1}/${total}: ${path.basename(path.dirname(file))} (${res.records} record(s), ${sink.records.length} candidate(s))`);
    }
  }
  const counted = upsertMined(sink.records);
  const finalState = {
    ...base,
    phase: stopped || unreadable ? "partial" : "complete",
    failed,
    unreadable,
    sessionsDone: done,
    currentFile: null,
    updatedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    tookMs: Date.now() - startedAt,
    searched: files.length,
    found: sink.records.length,
    added: counted.added,
    updated: counted.updated,
    encrypted: counted.encrypted,
    done: !stopped && unreadable === 0,
    note: stopped
      ? `stopped on the ${Math.round(budgetMs / 1000)}s budget after ${done} session(s); the next run continues with the rest`
      : `read ${done} session(s) and ${base.records} record(s); ${counted.added} new fact(s), ${counted.updated} replaced${failed ? `; ${failed} session(s) held lines or frames that did not decode (their good records were read, and re-reading the same bytes would say the same thing)` : ""}${unreadable ? `; ${unreadable} session file(s) could not be opened and will be retried` : ""}`,
  };
  // The marker keeps what makes the next run cheap (path -> size:mtime), bounded so a long history cannot
  // grow it without limit; the per-run numbers live in `last`.
  const seenKeys = Object.keys(seen);
  const bounded = seenKeys.length > 50000 ? Object.fromEntries(seenKeys.slice(-50000).map((k) => [k, seen[k]])) : seen;
  try {
    ensureLibrary();
    fs.writeFileSync(miningStateFile(), JSON.stringify({ seen: bounded, done: (state.done || 0) + done, last: finalState }, null, 2) + "\n", "utf8");
  } catch { /* the state file is a convenience, not the source of truth */ }
  writeMiningState(finalState);
  return finalState;
}