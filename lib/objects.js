// What an object is: its types, its id, its fingerprint, its family, when it is sensitive and how
// a sensitive one is encrypted.
//
// Split out of index.js. This is the vocabulary the Library is written in, and it holds the one
// region of shipped source where CJK characters are functional rather than decorative:
// SENSITIVE_PATTERNS has to recognise Chinese sensitive content, so the ASCII invariant allows it
// here and nowhere else in lib/.

import fs from "node:fs";
import path from "node:path";
import { randomBytes, createCipheriv, createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { FILE_SIGNATURES, TEXT_EXTENSIONS, ZIP_PACKAGE_FORMATS } from "./signatures.js";
import { appendLog, libraryDir, updateIndex } from "./library.js";

// Allowed object types (enum-like set, prevents arbitrary strings polluting schema).
export const OBJ_TYPES = new Set([
  "tool",          // executable tool / script / program
  "plugin",        // DSH plugin / extension
  "env",           // environment fact (path, variable, service, port)
  "file",          // file / folder (artifact, output dir)
  "product",       // product / deliverable (build, release)
  "knowledge",     // knowledge (doc, note, conclusion)
  "persona",       // persona / character card (immutable file)
  "image",         // image (immutable file)
  "document",      // document (immutable file)
  "table",         // table (immutable file)
  "audio",         // audio (immutable file)
  "work_record",   // work record (session, log, daily report, runtime state)
  "log",           // log (immutable file)
  "workspace",     // a workspace itself
  "reference",     // external reference / dependency (cross-directory external object)
  "other",         // fallback
]);

// Type -> change-disposition policy:
//   "verify"  : auto-verifiable (tool/plugin/env). On content change, record it and
//               notify DSH to check, outputting the result to the user.
//   "confirm" : immutable-file class (persona/image/document/table/audio/work_record/
//               log/file). On content change, do NOT auto-overwrite; force the user to
//               confirm the change or explain it.
export const DISPOSITION = {
  tool: "verify",
  plugin: "verify",
  env: "verify",
  persona: "confirm",
  image: "confirm",
  document: "confirm",
  table: "confirm",
  audio: "confirm",
  work_record: "confirm",
  log: "confirm",
  file: "confirm",
  product: "confirm",
  knowledge: "confirm",
  workspace: "confirm",
  reference: "confirm",
  other: "confirm",
};

export function dispositionFor(type) {
  return DISPOSITION[type] || "confirm";
}

// Change detection: fingerprint the substantive fields (everything except type/name/source).
export function fingerprint(o) {
  return JSON.stringify([o.path || "", o.description || "", o.summary || "", (o.tags || []).slice().sort(), (o.related || []).slice().sort()]);
}

export const NO_EXPECT = new Set(["tmp", "temp", "part", "partial", "crdownload", "download", "bak", "orig", "swp", "swo", "pid"]);

// Family the *name* claims, per extension: from the text whitelist and the ZIP package
// table, plus the binary families. Used to decide "does the content contradict the name".
export const EXT_FAMILY = (() => {
  const m = {};
  for (const e of TEXT_EXTENSIONS) if (!NO_EXPECT.has(e)) m[e] = "document";
  for (const [e, meta] of Object.entries(ZIP_PACKAGE_FORMATS)) m[e] = meta[0];
  Object.assign(m, {
    png: "image", jpg: "image", jpeg: "image", gif: "image", bmp: "image", webp: "image", tga: "image", tif: "image", tiff: "image", psd: "image", dds: "image", ico: "image", cur: "image", exr: "image", heic: "image", avif: "image", xcf: "image", djvu: "image", wmf: "image", emf: "image",
    mp3: "audio", wav: "audio", flac: "audio", ogg: "audio", m4a: "audio", aac: "audio", ac3: "audio", dts: "audio", dsf: "audio", mid: "audio", midi: "audio", sf2: "audio", ape: "audio", rex2: "audio",
    mp4: "video", mkv: "video", webm: "video", avi: "video", mov: "video", wmv: "video", flv: "video", mxf: "video", asf: "video", rmvb: "video",
    zip: "archive", "7z": "archive", rar: "archive", gz: "archive", tar: "archive", xz: "archive", bz2: "archive", zst: "archive", zstd: "archive", cab: "archive", iso: "archive", rpm: "archive", wim: "archive",
    exe: "executable", dll: "executable", sys: "executable", so: "executable", dylib: "executable", pyd: "executable", ocx: "executable", cpl: "executable", scr: "executable", com: "executable", tlb: "executable", olb: "executable", pdb: "executable", winmd: "executable",
    db: "database", sqlite: "database", sqlite3: "database", accdb: "database", accde: "database", mdb: "database", "db-wal": "database", "db-shm": "database", wal: "database", shm: "database",
    ttf: "font", otf: "font", woff: "font", woff2: "font", ttc: "font",
    doc: "document", xls: "document", ppt: "document", pub: "document", msi: "document", msg: "document", one: "document", onetoc2: "document", chm: "document", pdf: "document", rtf: "document", ole2: "document",
    pmx: "model", pmd: "model", glb: "model", onnx: "model", gguf: "model", ggml: "model", hdf5: "model",
  });
  return m;
})();

// Dangerous/sensitive markers (keywords). The CJK terms are kept intentionally: they are
// functional regexes that match Chinese sensitive content, not translatable prose. They are
// also the ONLY non-ASCII content in this file - everything else is plain ASCII English, so
// the plugin's own output stays readable on the legacy consoles it warns about.
export const SENSITIVE_PATTERNS = [
  /(勒索|ransom)/i, /(木马|trojan)/i, /(病毒|virus|worm)/i, /(后门|backdoor)/i,
  /(键盘记录|keylog)/i, /(窃取|steal|exfil)/i, /(恶意|malware)/i,
  // `token` is matched only with a qualifier or a separator, deliberately: the bare word is ordinary
  // technical prose ("the shingle text", "text without word spaces is one word"), and matching it
  // encrypted two harmless library records before this was narrowed. Credential-shaped tokens -
  // access_token, refresh token, bearer, `token: value` - still match, and `secret` stays
  // unconditional because the five-stage selfcheck depends on it.
  /(api[_-]?key|secret|(?:access|refresh|bearer|auth|session|api|csrf|xsrf|id)[\s_-]?token|token["']?\s*[:=]|password|passwd|credential)/i,
  /(银行卡|身份证|passport|ssn|社保)/i,
  /(凭证|私钥|private[_-]?key)/i,
  // A sample inside a quarantine store is material by definition, and nothing else on its path says so: a
  // quarantined sample is usually named after its own hash, with no "virus" and no "malware" anywhere in it
  // (2026-10-11: exactly such a record was found readable). The pattern is deliberately about the *file in
  // the store*, not about the word quarantine alone: matching the bare word also caught a unit test named
  // test_quarantine.py and the fetcher scripts that live beside the store, and sealing those would be
  // nonsense. "sample"/"samples" is deliberately absent too - this machine has over a thousand readable
  // binary and archive records under directories that merely use that word, so adding it would encrypt a
  // working archive to catch one file. op=review decision=protect remains the answer for anything the
  // words still miss.
  // The blob this list is matched against joins its fields with spaces, so a path is never at the end of
  // the string and an anchored $ after it can never match (that mistake hid here for one round: the pattern
  // looked right and matched a bare path in isolation, but never inside the real blob). Anchor on a
  // whitespace-or-end boundary, and keep the file-name part from running into the next field.
  /(quarantine|隔离区)[\\/][^\s]*\.(zip|rar|7z|bin|exe|dll|dat|iso)(?=\s|$)/i,
];

// Which patterns match, not just whether one does: "is this sensitive" and "why is this sensitive" are
// different questions, and only the second one can be argued with.
export function sensitiveHits(obj) {
  const blob = [obj.name, obj.description, obj.summary, obj.path, (obj.tags || []).join(" ")].join(" ");
  return SENSITIVE_PATTERNS.map((re, i) => (re.test(blob) ? i : -1)).filter((i) => i >= 0);
}

export function isSensitive(obj) {
  return sensitiveHits(obj).length > 0;
}

// v2 key file: {v:2, salt, info}. v1 legacy format is a raw hex string (kept for compat).
export function keyFile() {
  return path.join(libraryDir(), ".library.key");
}

export function masterFile() {
  return path.join(libraryDir(), ".library.master");
}

export function getMasterSecret() {
  // Env var first; otherwise .library.master (generated on first use: random 32 bytes, base64).
  if (process.env.DSH_LIBRARY_MASTER_KEY) return Buffer.from(process.env.DSH_LIBRARY_MASTER_KEY, "utf8");
  const mf = masterFile();
  if (fs.existsSync(mf)) return Buffer.from(fs.readFileSync(mf, "utf8").trim(), "base64");
  const m = randomBytes(32);
  // 0600 on POSIX: the master secret must not be world-readable. Windows ignores the mode and
  // relies on the profile ACL instead.
  fs.writeFileSync(mf, m.toString("base64"), { encoding: "utf8", mode: 0o600 });
  return m;
}

export function getOrCreateKey() {
  const kf = keyFile();
  // v1 compat: a raw 64-hex file is used directly as the key.
  if (fs.existsSync(kf)) {
    const raw = fs.readFileSync(kf, "utf8").trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex"); // v1 raw hex
    try {
      const j = JSON.parse(raw);
      if (j && j.v === 2) {
        // v2: derive via HKDF-SHA256 from [master secret + salt].
        const master = getMasterSecret();
        const salt = Buffer.from(j.salt, "hex");
        const derived = hkdfSync("sha256", master, salt, Buffer.from(j.info || "mega-index-map:v2", "utf8"), 32);
        return derived;
      }
    } catch {}
  }
  // First run: generate a v2 key file.
  const salt = randomBytes(16);
  const info = Buffer.from("mega-index-map:v2", "utf8");
  const derived = hkdfSync("sha256", getMasterSecret(), salt, info, 32);
  fs.writeFileSync(kf, JSON.stringify({ v: 2, salt: salt.toString("hex"), info: info.toString("utf8") }), { encoding: "utf8", mode: 0o600 });
  return derived;
}

// Encrypt-isolate a sensitive object as {sens:1, iv, tag, ct}; plaintext never enters the library.
export function encryptSensitive(obj) {
  const key = getOrCreateKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plain = JSON.stringify(obj);
  let ct = cipher.update(plain, "utf8", "hex");
  ct += cipher.final("hex");
  const tag = cipher.getAuthTag();
  return { sens: 1, iv: iv.toString("hex"), tag: tag.toString("hex"), ct };
}

export function decryptSensitive(record) {
  if (!record || record.sens !== 1) return record;
  try {
    const key = getOrCreateKey();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(record.iv, "hex"));
    decipher.setAuthTag(Buffer.from(record.tag, "hex"));
    let plain = decipher.update(record.ct, "hex", "utf8");
    plain += decipher.final("utf8");
    return JSON.parse(plain);
  } catch {
    return { __decryptError: true };
  }
}

// Store an object: sensitive -> encrypt-isolate (plaintext never stored), else store as-is.
// Sensitive objects expose only {type, name, source, sensitive:true, createdAt, __content}.
export function storeObject(index, obj) {
  if (isSensitive(obj)) {
    const cipherObj = encryptSensitive(obj);
    const meta = {
      id: obj.id,
      type: obj.type,
      name: obj.name,
      source: obj.source,
      sensitive: true,
      createdAt: obj.createdAt,
      __content: cipherObj,
    };
    index.objects.push(meta);
    return true;
  }
  index.objects.push(obj);
  return false;
}

// Commit one record under the write lock: store the object, persist it, then log it.
// Returns { sensitive, count }; the count comes from the locked write, so it includes updates
// made by another process in the meantime.
export function commitRecord(obj, disposition, detail) {
  const out = updateIndex((index) => {
    const sensitive = storeObject(index, obj);
    return { sensitive, count: index.objects.length };
  });
  appendLog({ op: "record", type: obj.type, name: obj.name, source: obj.source, disposition, detail: detail + (out.sensitive ? " (sensitive, encrypted)" : "") });
  return out;
}

export function hashFile(p, maxBytes) {
  const st = fs.statSync(p);
  if (!st.isFile()) return { kind: "not-a-file", size: st.size, sha256: null, partial: false };
  // Clamped here rather than through the tool-scoped helper: this function sits at module scope, where
  // that helper is not visible (found the hard way - see PROOFREADING round 14).
  const asked = Number(maxBytes);
  const cap = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 4096), 1024 * 1024 * 1024) : 16 * 1024 * 1024;
  if (st.size <= cap) {
    const whole = fs.readFileSync(p, null);
    return { kind: "file", size: st.size, sha256: createHash("sha256").update(whole).digest("hex"), partial: false };
  }
  const h = createHash("sha256");
  const fd = fs.openSync(p, "r");
  try {
    const headLen = Math.min(Math.floor(cap / 2), st.size);
    const head = Buffer.alloc(headLen);
    fs.readSync(fd, head, 0, headLen, 0);
    h.update(head);
    const tailLen = Math.min(Math.floor(cap / 2), st.size - headLen);
    if (tailLen > 0) {
      const tail = Buffer.alloc(tailLen);
      fs.readSync(fd, tail, 0, tailLen, st.size - tailLen);
      h.update(tail);
    }
  } finally {
    fs.closeSync(fd);
  }
  h.update(Buffer.from(String(st.size), "utf8"));
  return { kind: "file", size: st.size, sha256: h.digest("hex"), partial: true };
}

export function parseHexSig(v) {
  if (Array.isArray(v)) {
    const out = v.map(Number);
    return out.length && out.length <= 32 && out.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? out : null;
  }
  const parts = String(v || "").trim().replace(/0x/gi, "").replace(/[,\s]+/g, " ").split(" ").filter(Boolean);
  if (!parts.length || parts.length > 32) return null;
  const out = [];
  for (const p of parts) {
    if (!/^[0-9a-f]{1,2}$/i.test(p.replace(/^0x/i, "").trim() || p)) return null;
    const n = parseInt(p.replace(/^0x/i, ""), 16);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

// Longest common byte prefix across the sample headers (capped at 16 bytes).
export function commonPrefix(bufs) {
  const list = bufs.filter((b) => b && b.length);
  if (!list.length) return [];
  const min = Math.min(16, ...list.map((b) => b.length));
  const out = [];
  for (let i = 0; i < min; i++) {
    const b = list[0][i];
    if (list.every((x) => x[i] === b)) out.push(b);
    else break;
  }
  return out;
}

export function hexSig(arr) {
  return arr.map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

export function makeId(type, sourceWorkspace, name) {
  const slug = String(name || "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  // Time base + random suffix to avoid same-millisecond collisions for identical type+name.
  const stamp = Date.now().toString(36) + "-" + randomBytes(4).toString("hex");
  return `${type}-${slug || "obj"}-${stamp}`;
}