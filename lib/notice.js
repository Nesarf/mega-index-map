// The notice this plugin injects, and the message guard that makes injecting it legal.
//
// The paragraph exists to replace a habit: an agent that knows a language, or a disk, reaches for it
// without asking. Injected at the top of the system prompt, it points at the Library first and says what
// each tool answers, so a scan becomes the second move rather than the first.
//
// The guard is not decoration. A format-v4 message is durable only when its source carries a
// producer-owned kind; a malformed one is left exactly as it arrived instead of being spread onward.

import { libraryCounts, libraryDir } from "./library.js";
import path from "node:path";

// A durable format-v4 message. The host refuses to persist a message whose source is missing or carries
// no producer-owned kind (a missing/empty kind, or the retired literal "plugin"), and the refusal lands at
// append time - after a hook has already returned. Mega creates no message of its own, so this guard only
// decides which existing message the notice may be prepended to: a message the host itself wrote always
// satisfies it, while anything malformed is left exactly as it arrived instead of being spread onward.
export function durableMessage(m) {
  if (!m || typeof m !== "object") return false;
  if (typeof m.role !== "string" || m.role.length === 0) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  const source = m.source;
  if (!source || typeof source !== "object") return false;
  return typeof source.kind === "string" && source.kind.length > 0 && source.kind !== "plugin";
}

export function buildLibraryPrompt() {
  const { objects, candidates } = libraryCounts();
  return [
    "[mega-index-map - consult the Library first] Injected by the plugin; it replaces a filesystem scan.",
    `1. This machine's Library: ${libraryDir()} - ${objects} record(s) and ${candidates} tool/environment candidate(s), with paths and the versions the tools state about themselves.`,
    "2. Looking for a tool, SDK, runtime, service or environment fact? -> library_detect op=list first (op=scan refreshes). Only if that misses, search the disk.",
    "3. About to write code in a language? -> library_langs first. A hundred languages are catalogued and each answers ready, partial or absent, so 'this machine cannot build that' is a checked answer rather than an assumption - and the language you already know is one option among those, not the default.",
    "4. Looking for an object, a keyword, or what a workspace used before? -> library_query (keyword/type/tags/source).",
    "5. What is this file really, is the name lying? -> library_sniff. Extending the format library -> library_format. Do not read header bytes by hand.",
    "6. Is a directory fully recorded, or has the disk drifted from the records? -> library_index op=audit dir=<path> (read-only), then op=index confirm=true to register what is missing.",
    "7. A recorded path is meant to be used as it stands. If the object has moved, record the new version with library_record: the newest version supersedes the older one.",
    "8. Record what you find worth reusing (tool/file/env/knowledge/work record) with library_record, so no later session has to look again.",
    "9. The Library has no answer only then: scan as a last resort, and record what the scan found - that is what makes this cost a one-off instead of a habit.",
    "This notice is off unless config injectPrompt is true. Point $DSH_HOME/mega-index-prompt.md at your own text to replace it.",
  ].join("\n");
}