// The two entry points a tool calls before touching anything: make sure the store exists, and append
// one line to the log.
//
// Both are thin on purpose. A tool that has to remember how to prepare the directory is a tool that
// will one day forget.

import fs from "node:fs";
import path from "node:path";
import { libraryDir, payloadDir } from "./paths.js";

// JSONL append log (generic, greppable, non-growing). Line shape: {ts, op, type, name, source, disposition, detail}
export function appendLog(entry) {
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
    fs.appendFileSync(path.join(libraryDir(), "log.jsonl"), line, "utf8");
  } catch {}
}

export function ensureLibrary() {
  const dir = libraryDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(payloadDir(), { recursive: true });
  return dir;
}
