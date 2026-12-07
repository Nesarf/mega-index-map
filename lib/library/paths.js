// Where everything lives, and nothing else.
//
// Every path the Library uses is derived here from $DSH_HOME, so a test can point the whole store at a
// temporary directory by setting one variable. No caller builds a path by hand; that is the rule that
// keeps a relocated home working.

import os from "node:os";
import path from "node:path";

// DSH home: library storage root. node_modules may be read-only or cleaned on update,
// so the library always lives under DSH_HOME.
export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

export function libraryDir() {
  return path.join(dshHome(), "library");
}

// Index file: a JSON manifest + objects array.
export function indexFile() {
  return path.join(libraryDir(), "index.json");
}

// Directory for raw object payloads (optional; keeps index.json lean).
export function payloadDir() {
  return path.join(libraryDir(), "objects");
}

// DETECT_CANDIDATES above is a fixed list; every machine has its own toolchains, SDKs,
// runtimes and services (in-house CLIs, private engines, local daemons). The local pack
// records them so library_detect adapts to THIS installation, with the same invariants as the
// format pack: built-ins always win, conflicts are refused unless explicitly confirmed,
// proposing never records anything, and no candidate is ever executed - a path is only
// recorded and checked for existence.
export function candidatesFile() {
  return path.join(libraryDir(), "candidates.local.json");
}

// Built-in coverage is necessarily finite, while every machine carries its own formats
// (CAD/CAM, DAW, engine, in-house tooling). The local pack lets *this* installation teach
// itself what it actually meets, without patching the plugin: magic signatures, plain-text
// extensions and name rules, kept at $DSH_HOME/library/formats.local.json.
// Safety rules: built-ins are always matched first, so a local entry can never shadow a
// known format; conflicts are refused rather than merged. `library_format scan` only
// *proposes* candidates (with evidence) - nothing is learned without explicit samples,
// because a directory an intruder can write to must not be able to teach a fake format.
export function localFormatsFile() {
  return path.join(libraryDir(), "formats.local.json");
}

// The goal is to collect the formats real machines have that the library still cannot
// identify. The report is built and written locally; it carries no file names, no paths and
// no file contents; nothing in this path touches the network; and delivery is manual - by
// the user, after inspecting exactly what is inside. Nothing is ever sent automatically.
export function reportsDir() {
  return path.join(libraryDir(), "reports");
}

export function draftsDir() {
  return path.join(reportsDir(), "drafts");
}

export function miningProgressFile() { return path.join(libraryDir(), "bootstrap-progress.jsonl"); }

// A host that has no hint about this Library answers "where is tool X" by walking the filesystem -
// minutes of I/O and a great many tokens for something already recorded here. DSH lets a plugin
// prepend text to the first user message of a session; this is that notice, and it is the same
// mechanism the disk-guard plugin uses for its path discipline. Injected once per session, never into
// a subagent's session, never when the session already carries user messages, and never when the
// config turns it off.
//
// The default wording is English/ASCII, because this package ships ASCII-only text. Put your own
// wording - any language - in $DSH_HOME/mega-index-prompt.md and it replaces the default wholesale,
// the same override convention disk-guard uses.
export function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

export function libraryPromptFile() {
  return path.join(dshHomeDir(), "mega-index-prompt.md");
}
