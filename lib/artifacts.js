// DSH-produced artifacts, and the declared-versus-actual check that catches a forgery.
//
// DSH writes session transcripts, storage state, content-addressed attachment blobs, config and temp
// scratch while it works. Knowing the shape each is supposed to have is what lets a planted file - one
// that merely claims to be DSH output by its name - be caught: the identity a name implies is compared
// against the magic-byte truth. Split out of index.js; the check needs the local format pack, which is
// already a module of its own.

import { loadLocalFormats } from "./format-pack.js";
import { contentKind, readHeader, sniffFileType } from "./file-kind.js";
import { EXT_FAMILY } from "./objects.js";
import fs from "node:fs";
import path from "node:path";

// DSH writes the files below while working: session transcripts, storage state,
// content-addressed attachment blobs, config, temp scratch. Knowing their expected shape
// means a planted file that merely *claims* to be DSH output gets caught - the identity
// implied by its name/extension is compared against the magic-byte truth.
export const DSH_ARTIFACTS = [
  { re: /^session\..+\.(zstd|jsonl)$/i, role: "dsh-session", note: "DSH session transcript (JSONL, zstd-compressed)", expect: "archive" },
  { re: /^settings\.ya?ml$/i, role: "dsh-settings", note: "DSH settings", expect: "document" },
  { re: /^cordis\.patch\.ya?ml$/i, role: "dsh-plugin-patch", note: "DSH plugin patch manifest", expect: "document" },
  { re: /^disk-guard\.ya?ml$/i, role: "dsh-disk-guard", note: "DSH disk guard config", expect: "document" },
  { re: /^\.credentials\.ya?ml$/i, role: "dsh-credentials", note: "DSH credentials (sensitive)", expect: "document", sensitive: true },
  { re: /^\.anonymous-user-id$/i, role: "dsh-anonymous-id", note: "DSH anonymous user id", expect: "document" },
  { re: /^\.dshw-(size|usage)\.json$/i, role: "dsh-usage", note: "DSH web usage/size counters", expect: "document" },
  { re: /[\\/]attachments[\\/]v1[\\/]objects[\\/]/i, role: "dsh-attachment", note: "DSH attachment blob (content-addressed sha256 name; type comes from content only)" },
  { re: /[\\/]storages[\\/][^\\/]+\.json$/i, role: "dsh-storage", note: "DSH storage state", expect: "document" },
  { re: /[\\/]library[\\/]index\.json$/i, role: "library-index", note: "Library index", expect: "document" },
  { re: /[\\/]library[\\/][^\\/]+\.ndjson$/i, role: "library-log", note: "Library operation log (NDJSON)", expect: "document" },
];

// Scratch/temp names promise nothing about content, so they are recognised but never
// used as an expectation (a temp file legitimately holds anything).
export const TEMP_NAME_RE = /\.(tmp|temp|part|partial|crdownload|download|bak|orig|swp|swo|pid)$/i;

export function dshArtifactOf(filePath) {
  const base = path.basename(filePath);
  for (const a of DSH_ARTIFACTS) if (a.re.test(base) || a.re.test(filePath)) return a;
  // Locally taught name rules (the user's own artifact roles) come after the built-ins.
  for (const a of loadLocalFormats().nameRules) if (a.re.test(base) || a.re.test(filePath)) return { ...a, local: true };
  return null;
}

// Declared family for an extension: local pack first for locally known formats, then the
// built-in table (built-ins still win inside sniffFileType itself).
export function declaredFamily(ext) {
  if (!ext) return null;
  const local = loadLocalFormats();
  for (const lf of local.formats) if (lf.ext.includes(ext)) return lf.type;
  if (local.textExtensions.includes(ext)) return "document";
  return EXT_FAMILY[ext] || null;
}

// A zero-byte file and a path that does not exist are NOT the same finding, and neither is a
// directory passed where a file was expected: readHeader() returns no bytes in all three cases,
// so contentKind() alone would report every one of them as "empty". Check the path first.
export function pathKind(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (st.isDirectory()) return { kind: "directory", note: "path is a directory, not a file" };
    if (!st.isFile()) return { kind: "special", note: "path is not a regular file (device, socket or pipe)" };
    if (st.size === 0) return { kind: "empty", note: "file is empty (0 bytes)" };
    return null; // a real, non-empty file: let the bytes decide
  } catch (e) {
    if (e && e.code === "ENOENT") return { kind: "missing", note: "path does not exist" };
    return { kind: "unreadable", note: `path cannot be read (${String((e && e.code) || "error")})` };
  }
}

// Families whose members are never plain text, and formats that are (in practice) always
// text - used to flag contradictions that carry no magic signature at all. `.log` is
// deliberately NOT in the text set: Office diagnostic logs are binary on this machine.
export const BINARY_FAMILIES = new Set(["image", "audio", "video", "archive", "executable", "database", "font", "model"]);

export const ALWAYS_TEXT_EXTS = new Set(["json", "jsonl", "ndjson", "yaml", "yml", "txt", "md", "csv", "ini", "env", "sln", "xml", "html", "htm"]);

export function assessFile(filePath) {
  const base = path.basename(filePath);
  const ext = path.extname(base).toLowerCase().replace(".", "");
  const pre = pathKind(filePath);
  const sniff = pre ? null : sniffFileType(filePath);
  const declared = declaredFamily(ext);
  const artifact = dshArtifactOf(filePath);
  const kind = pre ? pre.kind : contentKind(filePath);
  const flags = [];
  if (sniff && declared && sniff.type !== declared) flags.push(`name claims ${declared} (.${ext}) but content is ${sniff.type}/${sniff.format}`);
  if (sniff && artifact && artifact.expect && sniff.type !== artifact.expect) flags.push(`DSH role "${artifact.role}" expects ${artifact.expect} but content is ${sniff.type}/${sniff.format}`);
  if (sniff && artifact && !artifact.expect && sniff.type === "executable") flags.push(`executable content inside DSH artifact role "${artifact.role}"`);
  // No signature matched: fall back to the raw text/binary verdict.
  if (!sniff && kind === "text" && declared && BINARY_FAMILIES.has(declared)) flags.push(`name claims ${declared} (.${ext}) but content is plain text`);
  if (!sniff && kind === "binary" && ALWAYS_TEXT_EXTS.has(ext)) flags.push(`name claims text (.${ext}) but content is binary and matches no known signature`);
  // These five are declared strings in the output schema, and the harness refuses the entire
  // call when a declared string arrives as null - so "nothing matched" reads as "" here.
  return {
    path: filePath,
    declared: declared ?? "",
    artifact: artifact ? artifact.role : "",
    artifactNote: artifact ? artifact.note : "",
    sensitive: !!(artifact && artifact.sensitive),
    temp: TEMP_NAME_RE.test(base),
    kind,
    detected: !!sniff,
    type: sniff ? sniff.type : "",
    format: sniff ? sniff.format : "",
    note: pre ? pre.note : sniff ? sniff.note : "no known signature matched",
    spoofed: flags.length > 0,
    flags,
  };
}