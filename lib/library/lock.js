// One writer at a time, and the read-modify-write that needs the lock.
//
// The lock is a file whose mtime is the heartbeat: a lock older than staleMs is taken over rather than
// waited on, because a process that died holding it must not wedge the store. updateIndex is the only
// caller that both reads and writes, which is why it lives beside the lock that makes it safe.

import fs from "node:fs";
import path from "node:path";
import { libraryDir } from "./paths.js";
import { appendLog, ensureLibrary } from "./meta.js";

// The same $DSH_HOME/library can be open in several harnesses at once. Reads and writes are
// read-modify-write cycles, so two processes that interleave them lose one of the updates.
// The lock is deliberately forgiving: it is taken with an exclusive create, it takes over a lock
// whose owner died (older than staleMs), and if it still cannot get in within waitMs it writes
// anyway with a logged warning - a user's Library must never be blocked forever.
export function lockFile() {
  return path.join(libraryDir(), ".lock");
}

export function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* last-resort spin */ }
  }
}

export function acquireLibraryLock({ waitMs = 2000, staleMs = 30000 } = {}) {
  ensureLibrary();
  const file = lockFile();
  const started = Date.now();
  let announced = false;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      fs.closeSync(fd);
      return { ok: true, file, waitedMs: Date.now() - started };
    } catch (e) {
      if (e.code !== "EEXIST") return { ok: false, file, waitedMs: 0, reason: e.code || e.message };
    }
    // Someone holds it: is the holder gone?
    try {
      const age = Date.now() - fs.statSync(file).mtimeMs;
      if (age > staleMs) {
        appendLog({ op: "lock", type: null, name: null, source: null, disposition: null, detail: `taking over a stale lock (${Math.round(age / 1000)}s old)` });
        fs.rmSync(file, { force: true });
        continue;
      }
    } catch {
      continue; // vanished between the checks: try to create it again
    }
    if (Date.now() - started >= waitMs) {
      if (!announced) {
        announced = true;
        appendLog({ op: "lock", type: null, name: null, source: null, disposition: null, detail: `lock busy after ${waitMs}ms; writing anyway (last write wins)` });
      }
      return { ok: false, file, waitedMs: Date.now() - started, reason: "timeout" };
    }
    sleepSync(25);
  }
}

export function releaseLibraryLock(lock) {
  if (!lock || !lock.ok) return;
  try {
    fs.rmSync(lock.file, { force: true });
  } catch {}
}
