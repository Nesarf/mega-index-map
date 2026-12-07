// Reading DSH's own sessions: the host's conversation store, decoded locally.
//
// Split out of index.js. This is the one place that knows what a session store looks like on disk -
// one directory per session, one zstd frame per record - and it knows nothing about the Library, the
// tools or the index. A caller hands it a directory or an archive and gets records back.

import fs from "node:fs";
import path from "node:path";
import { inflateRawSync, zstdDecompressSync } from "node:zlib";
import { dshHomeDir } from "./library.js";

// Read one entry out of a ZIP built by zipBuffer (used to reopen a sealed layer).
export function zipReadEntry(buf, wantName) {
  let i = 0;
  while (i + 30 <= buf.length) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x03 && buf[i + 3] === 0x04) {
      const method = buf.readUInt16LE(i + 8);
      const compSize = buf.readUInt32LE(i + 18);
      const nameLen = buf.readUInt16LE(i + 26);
      const extraLen = buf.readUInt16LE(i + 28);
      if (i + 30 + nameLen <= buf.length) {
        const nm = buf.subarray(i + 30, i + 30 + nameLen).toString("utf8");
        const dataStart = i + 30 + nameLen + extraLen;
        if (nm === wantName) {
          const data = buf.subarray(dataStart, dataStart + compSize);
          try { return method === 8 ? inflateRawSync(data) : data; } catch { return null; }
        }
        i = dataStart + compSize;
        continue;
      }
    }
    i++;
  }
  return null;
}

// DSH keeps one directory per session under $DSH_HOME/sessions/<workspace>/<session-id>/ and writes
// session.jsonl.zstd: an append-only stream in which every record is its own zstd frame. That detail
// decides how this has to be read. A public zstd decoder stops at the first frame - measured on a 56 MB
// session it decoded exactly one record - whereas locating frames by the zstd magic and decoding them
// one at a time read all 162,050 of them (111.7 MB of JSONL, ~7 s). The host's own persistence carries a
// private multi-frame decoder for the same reason. A session that was exported ("Download this Session
// log as a ZIP") is read the other way: the archive is a ZIP whose root holds session*.jsonl, subagent
// logs sit under subagents/<id>/, and attachments under media/ and files/ (listed, never decoded).
//
// Everything here is a local read under $DSH_HOME: no network, no execution, and the transcript text is
// returned only when a caller explicitly asks for it. A frame that will not decode is counted, never
// guessed at - a torn tail is the usual reason, and the host repairs those itself on the next open.
export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

// Node gained a zstd decoder in v23.8; on an older runtime the session reader says so instead of
// reporting every frame as unreadable.
export const ZSTD_AVAILABLE = typeof zstdDecompressSync === "function";

export const SESSION_FILE_RE = /^session(\.[vV]\d+)?\.jsonl(\.zstd)?$/;

export const SESSION_ARCHIVE_MEMBER_RE = /(^|\/)session(\.[vV]\d+)?\.jsonl$/;

export function dshSessionsDir() {
  return path.join(dshHomeDir(), "sessions");
}

export function zstdFrameOffsets(buf) {
  const offsets = [];
  let i = 0;
  while ((i = buf.indexOf(ZSTD_MAGIC, i)) !== -1) {
    offsets.push(i);
    i += ZSTD_MAGIC.length;
  }
  return offsets;
}

// Decode a whole plain-text JSONL body, or the frames of a zstd stream, into records - bounded by a
// record count, a character budget and optionally a window of frames (the head or the tail).
export function decodeSessionBuffer(buf, opts) {
  const { firstFrames = 0, lastFrames = 0, maxRecords = 0, maxChars = 0, tolerateCutTail = false } = opts || {};
  const zstd = buf.length > 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC);
  let pieces;
  let frames = 1;
  let failed = 0;
  // Declared at function scope, not inside the zstd branch: the return below reads it on both paths, and
  // a `let` scoped to that branch left the plain-JSONL path reading a name declared nowhere. That read
  // was a `typeof`, so it did not throw - it silently reported "no cut tail" for every branch it missed.
  let cutTail = false;
  if (zstd) {
    const offsets = zstdFrameOffsets(buf);
    frames = offsets.length;
    let index = offsets.map((_, i) => i);
    if (firstFrames || lastFrames) {
      const keep = new Set();
      for (let i = 0; i < Math.min(firstFrames || 0, offsets.length); i++) keep.add(i);
      for (let i = Math.max(0, offsets.length - (lastFrames || 0)); i < offsets.length; i++) keep.add(i);
      index = [...keep].sort((a, b) => a - b);
    }
    pieces = [];
    for (let k = 0; k < index.length; k++) {
      const fi = index[k];
      const start = offsets[fi];
      const end = fi + 1 < offsets.length ? offsets[fi + 1] : buf.length;
      try {
        pieces.push(zstdDecompressSync(buf.subarray(start, end)).toString("utf8"));
      } catch {
        // A caller that read only the head of a file hands us a buffer that ends mid-frame; that last
        // frame is cut off, not corrupt, and must not be reported as an unreadable one.
        if (tolerateCutTail && k === index.length - 1) cutTail = true;
        else failed++;
      }
    }
  } else {
    pieces = [buf.toString("utf8")];
  }
  const records = [];
  let chars = 0;
  let truncated = false;
  for (const piece of pieces) {
    for (const line of piece.split("\n")) {
      if (!line.trim()) continue;
      if (maxRecords && records.length >= maxRecords) { truncated = true; break; }
      if (maxChars && chars + line.length > maxChars) { truncated = true; break; }
      chars += line.length;
      let obj = null;
      try { obj = JSON.parse(line); } catch { obj = { type: "(unparsed)" }; }
      records.push(obj);
    }
    if (truncated) break;
  }
  return { frames, failed, cutTail, records, chars, truncated, zstd };
}

// The text of one record, across the shapes DSH writes: user/message holds blocks in data.content,
// assistant/message, system/message and tool/result hold a message object, tool/call holds a name and
// arguments, and agent/inbox/spliced holds the delivered messages in data.inserted. The last two slots
// were added for the format v4 generation this host writes today: a message the inbox delivered is a real
// message even before (or without) a user/message row materializing it, and a runtime-context snapshot is
// part of what the session was told. Reading only the v3 slots silently returned an empty transcript for
// a session whose turns never completed.
export function sessionBlocksText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(sessionBlocksText).filter(Boolean).join("\n");
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (value.content !== undefined) return sessionBlocksText(value.content);
  }
  return "";
}

export function sessionRecordText(rec) {
  const d = (rec && rec.data) || {};
  const type = String((rec && rec.type) || "");
  if (type === "user/message") return sessionBlocksText(d.content);
  if (type === "assistant/message") return sessionBlocksText(d.message && d.message.content !== undefined ? d.message.content : d.message);
  if (type === "system/message") return sessionBlocksText(d.message && d.message.content !== undefined ? d.message.content : d.message);
  if (type === "agent/inbox/spliced") return (Array.isArray(d.inserted) ? d.inserted : []).map((m) => sessionBlocksText(m && m.content !== undefined ? m.content : m)).filter(Boolean).join("\n");
  if (type === "tool/result") return sessionBlocksText(d.message && d.message.content !== undefined ? d.message.content : d.message);
  if (type === "tool/call") {
    const arg = typeof d.arguments === "string" ? d.arguments : JSON.stringify(d.arguments === undefined ? {} : d.arguments);
    return `${d.name || "tool"}(${String(arg).slice(0, 400)})`;
  }
  return "";
}

// The session header is the first record; its fields sit on the record itself in the versions seen so
// far, with a data wrapper in others - accept both rather than guessing one and reading nulls.
export function sessionHeader(rec) {
  if (!rec) return {};
  const out = {};
  for (const [k, v] of Object.entries(rec)) if (k !== "data") out[k] = v;
  if (rec.data && typeof rec.data === "object") for (const [k, v] of Object.entries(rec.data)) if (out[k] === undefined) out[k] = v;
  return out;
}

export function sessionTitle(records) {
  for (const rec of records) {
    if (rec && rec.type === "session/title" && rec.data && typeof rec.data.title === "string") return rec.data.title;
  }
  return "";
}

// A bounded walk of the session store: directories holding session files, and exported ZIP archives.
export function listSessionSources(dir, maxFiles) {
  const live = [];
  const archives = [];
  const walk = (d, depth) => {
    if (live.length + archives.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (live.length + archives.length >= maxFiles) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 6) walk(full, depth + 1); continue; }
      if (SESSION_FILE_RE.test(e.name)) live.push(full);
      else if (/\.zip$/i.test(e.name)) archives.push(full);
    }
  };
  walk(path.resolve(dir), 0);
  return { live, archives };
}

// Resolve what a caller names as a session: a session file, a session directory, a ZIP, a ZIP member
// ("<zip>#<member>"), or a fragment of a session id.
export function resolveSessionTarget(target) {
  const raw = String(target || "").trim();
  if (!raw) return null;
  const hash = raw.indexOf("#");
  if (hash > 0) {
    const zip = path.resolve(raw.slice(0, hash));
    const member = raw.slice(hash + 1);
    if (!fs.existsSync(zip)) return null;
    const buf = fs.readFileSync(zip, null);
    const entry = zipReadEntry(buf, member);
    if (!entry) return null;
    return { kind: "archive-member", path: zip, member, buf: entry, size: entry.length };
  }
  const abs = path.resolve(raw);
  if (fs.existsSync(abs)) {
    const st = fs.statSync(abs);
    if (st.isFile()) {
      if (/\.zip$/i.test(abs)) return { kind: "archive", path: abs, size: st.size };
      return { kind: "file", path: abs, size: st.size };
    }
    if (st.isDirectory()) {
      const { live } = listSessionSources(abs, 8);
      if (live.length) {
        const newest = live.map((f) => ({ f, m: fs.statSync(f).mtimeMs })).sort((a, b) => b.m - a.m)[0].f;
        return { kind: "file", path: newest, size: fs.statSync(newest).size };
      }
      for (const e of fs.readdirSync(abs)) if (/\.zip$/i.test(e)) return { kind: "archive", path: path.join(abs, e), size: fs.statSync(path.join(abs, e)).size };
      return null;
    }
  }
  // A fragment of an id: search the session store for the first directory or file that contains it.
  const { live, archives } = listSessionSources(dshSessionsDir(), 4000);
  const hit = live.find((f) => f.toLowerCase().includes(raw.toLowerCase()));
  if (hit) return { kind: "file", path: hit, size: fs.statSync(hit).size };
  const zip = archives.find((f) => f.toLowerCase().includes(raw.toLowerCase()));
  if (zip) return { kind: "archive", path: zip, size: fs.statSync(zip).size };
  return null;
}

export function readSessionBuffer(resolved) {
  if (resolved.kind === "archive-member") return { buf: resolved.buf, member: resolved.member };
  return { buf: fs.readFileSync(resolved.path, null), member: null };
}

// Streaming ZIP writers (including the host exporter) leave local sizes unset.
// Read sizes and local offsets from the central directory instead.
export function* sessionArchiveLogs(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buf.length) throw new Error("invalid session ZIP directory");
  const count = buf.readUInt16LE(end + 10);
  let offset = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) throw new Error("invalid session ZIP entry");
    const method = buf.readUInt16LE(offset + 10);
    const size = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const local = buf.readUInt32LE(offset + 42);
    const next = offset + 46 + nameLen + extraLen + commentLen;
    if (next > buf.length) throw new Error("truncated session ZIP directory");
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset = next;
    if (!SESSION_ARCHIVE_MEMBER_RE.test(name)) continue;
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error("invalid session ZIP local entry");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + size > buf.length) throw new Error("truncated session ZIP payload");
    const data = buf.subarray(start, start + size);
    if (method === 0) yield data;
    else if (method === 8) yield inflateRawSync(data);
    else throw new Error("unsupported session ZIP compression");
  }
}
