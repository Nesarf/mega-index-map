//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { ADDRESS_RE, INDEXABLE_TOOL, auditAgainstLibrary, auditKey, auditWalk, isDriveRoot } from "../audit.js";
import { clampInt } from "../values.js";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { pathKind } from "../artifacts.js";
import { appendLog, indexFile, libraryDir, listShards, loadIndex, saveIndex, updateIndex } from "../library.js";
import { MINED_LEAD_MIN_HITS, MINED_SOURCE } from "../mining.js";
import { OBJ_TYPES, SENSITIVE_PATTERNS, decryptSensitive, encryptSensitive, fingerprint, hashFile, isSensitive, makeId, sensitiveHits } from "../objects.js";
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";

export function create(ctx, settings) {
  return defineTool({
    name: "library_index",
    description:
      "Use op=audit before walking a directory by hand to see what is in it, or to check whether the records still match the disk: this is the three-jobs tool on the Library index. op=rebuild (default): dedupe by type+name+source, sort by createdAt, rewrite index.json - when a key holds several versions the newest survives and the dropped ones are reported (and kept in the append-only log), so a rebuild never rolls a record back. op=audit dir=<path>: read-only reconciliation of a directory against the Library, in both directions - entries on disk with no record, and records under that root whose path no longer exists (recorded is not the same as addressable); nothing is written. op=index dir=<path> confirm=true: register the missing entries as records, with a bounded depth, an entry ceiling, an optional type and the sensitive-content rule applied (a sensitive name is skipped, never bulk-encrypted); a drive root is refused, because an indexer that walks a whole disk is the scan this Library exists to replace. op=prune confirm=true drops records: what=leads (default) removes derived rows that no longer qualify - mined format leads seen fewer than keepHits times - so a tightened rule can be applied to what is already recorded, what=dead removes records whose recorded path no longer exists (an address is not a path and a locked file is not a missing one, so neither is dropped, and a sensitive record has no visible path to stat and survives), and what=hollow removes records that carry a name and nothing else - no path, no description, no summary, no tags, no body, no fingerprint - which is what a write bug leaves behind rather than anything somebody meant to keep. op=status answers what this Library holds right now in one read-only read - object counts by type and source, how many records are encrypted and how many were cleared by a review, fingerprint coverage, recorded paths versus addresses, internal consistency (duplicate keys, missing fields, a sensitive flag without a blob) - and reports the last disk-side findings (verify, dead-prune, audit, review) from the append-only log with their timestamps instead of walking the disk again. op=review what=sealed is the other half: read-only, it lists the encrypted records that carry no review marker, which are exactly the ones a pattern sealed without anyone judging them (some are the material the rule exists for, some are a toolchain that merely mentions credentials). op=review what=candidates is read-only and answers what the current patterns would seal among the records that are readable right now - the check to run after any change to those patterns, because a rule that can see a path (or a new rule) can make an old record look sensitive in hindsight. op=review is the honest answer to a record that trips the sensitive patterns for a good reason - a scanner, a rule set, a password vault: with an id, a decision (clear|revoke) and a reason it either makes one encrypted body readable or puts the rule back, per object, never by name or pattern, always logged, and a cleared object carries the review that let it through. It is for records about software that describes a domain, never for the material itself. op=verify checks identity rather than existence: for every record that points at a regular file it recomputes a sha256 and reports unchanged / changed / gone / never fingerprinted, read-only unless confirm:true also records the observed fingerprints (which is how a baseline is established or refreshed), with a time budget and an `after` cursor so a large library walks in slices.",
    parameters: {
      op: { type: "string", description: "rebuild (default) | status | audit | index | verify | review | prune" },
      id: { type: "string", description: "review: the object to act on; omit it to list every object that carries a sensitivity review" },
      decision: { type: "string", description: "review: clear (make the encrypted body readable) | revoke (put the rule back)" },
      what: { type: "string", description: "prune: leads (default, derived rows below keepHits) | dead (records whose recorded path no longer exists) | hollow (records that carry a name and no content at all); review: candidates (read-only: which readable records the current patterns would seal, and by which pattern) | sealed (read-only: which encrypted records carry no review, i.e. were sealed automatically and never judged)" },
      after: { type: "string", description: "verify / prune what=dead: cursor - the id the previous call returned as nextAfter; the next call continues after it, and a record that has since vanished is skipped rather than restarting the walk" },
      maxHashBytes: { type: "number", description: "verify/index: up to this size a file is hashed whole, above it by size plus head and tail; default 16 MiB" },
      // Declared because execute() reads it. The output schema already described it while the input
      // schema did not, so the documented budget could not be set by any caller that trusted the tool
      // contract - the parameter existed only in the code and in the reply.
      budgetMs: { type: "number", description: "verify / prune what=dead: time budget for one bounded pass, in milliseconds (prune default 8000, max 600000)" },
      skipFingerprint: { type: "boolean", description: "index: register records without hashing each file; default false. A drive-wide walk reads every byte otherwise, and the fingerprint only matters to op=verify, so a bulk pass can defer it" },
      source: { type: "string", description: "prune: which source to drop from; default session-mining" },
      keepHits: { type: "number", description: "prune: keep rows seen at least this many times; default 2" },
      dir: { type: "string", description: "audit/index: absolute directory to reconcile" },
      depth: { type: "number", description: "audit/index: how many levels below dir to walk; default 2, max 36 (a device pack unpacks several levels deeper than a source tree); reparse points are reported but never recursed into, so a link that points back up cannot loop" },
      maxFiles: { type: "number", description: "audit/index: entry ceiling; default 200 (audit) / 500 (index); prune what=dead: records to stat this call, default 500, max 20000. The ceiling bounds one call; a tree larger than it needs a bigger ceiling, because the walk always starts at the same head" },
      type: { type: "string", description: "index: force one object type; default: a tool for a script/executable by extension, a file otherwise" },
      includeDirs: { type: "boolean", description: "index: also register directories (as type workspace); default false" }, onlyDirs: { type: "boolean", description: "index: register only the directory structure and none of the files; overrides includeDirs. Use it for a toolchain root, where the shape is the fact worth keeping and the extracted sources are not" },
      confirm: { type: "boolean", description: "index: required - a bulk write is a decision, so it is never implicit" },
      reason: { type: "string", description: "index: what the confirmation was for; recorded in the append-only log" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          op: { type: "string" },
          count: { type: "number" },
          store: { type: "string" },
          superseded: { type: "number" },
          conflicts: { type: "array", items: { type: "object", additionalProperties: true } },
          dir: { type: "string" },
          scanned: { type: "object", additionalProperties: true },
          truncated: { type: "boolean" },
          recorded: { type: "number" },
          missing: { type: "number" },
          dead: { type: "number" },
          registered: { type: "number" },
          skippedSensitive: { type: "number" },
          samples: { type: "object", additionalProperties: true },
          checked: { type: "number" },
          unchanged: { type: "number" },
          changed: { type: "number" },
          neverHashed: { type: "number" },
          marked: { type: "number", description: "verify: path(s) this pass found to be a directory and recorded as such" },
          unreadable: { type: "number" },
          addressOnly: { type: "number" },
          skipped: { type: "number" },
          partial: { type: "number" },
          written: { type: "number" },
          notPaths: { type: "number" },
          nextAfter: { oneOf: [{ type: "string" }, { type: "null" }], description: "verify / prune what=dead: the id to continue after, or null when the walk reached the end" },
          remaining: { type: "number" },
          budgetMs: { type: "number", description: "verify / prune what=dead: time budget for one bounded pass, in milliseconds (prune default 8000, max 600000)" },
          // verify: what this call cost and what the rest of the walk would cost at the same rate. Declared
          // rather than left to additionalProperties, because a projection nobody promised is one the next
          // change can silently drop.
          cost: {
            type: "object",
            additionalProperties: false,
            description: "verify: candidates this call could reach, what it actually moved, which bound stopped it, and how many more calls the rest would take at that rate",
            properties: {
              candidates: { type: "number" },
              maxFiles: { type: "number" },
              budgetMs: { type: "number" },
              thisCall: { type: "number" },
              elapsedMs: { type: "number" },
              bound: { oneOf: [{ type: "string" }, { type: "null" }], description: "maxFiles, budget, or null when the walk reached the end" },
              rounds: { oneOf: [{ type: "number" }, { type: "null" }], description: "more call(s) needed at this call's rate, or null when no call has moved anything yet" },
              projectedMs: { oneOf: [{ type: "number" }, { type: "null" }] },
            },
          },
          what: { type: "string" },
          hollow: { type: "number" },
          decision: { type: "string" },
          reviewed: { type: "number" },
          candidates: { type: "number" },
          sealed: { type: "number" },
          byPattern: { type: "object", additionalProperties: true },
          objects: { type: "object", additionalProperties: true },
          sensitive: { type: "object", additionalProperties: true },
          fingerprints: { type: "object", additionalProperties: true },
          paths: { type: "object", additionalProperties: true },
          integrity: { type: "object", additionalProperties: true },
          capacity: { type: "object", additionalProperties: true },
          lastReported: { type: "object", additionalProperties: true },
          log: { type: "object", additionalProperties: true },
          // `dead` is declared once, beside `missing`. It was listed a second time here with an
          // identical shape: JavaScript silently keeps the last one, so it changed no behaviour, but a
          // reader had to compare the two to find that out.
          dropped: { type: "number" },
          keepHits: { type: "number" },
          type: { oneOf: [{ type: "string" }, { type: "null" }], description: "the scope this op was limited to, or null when it covered every type" },
          source: { oneOf: [{ type: "string" }, { type: "null" }], description: "the source scope, or null when it covered every source" },
          note: { type: "string" },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const op = String((args && args.op) || "rebuild").toLowerCase();
      const dir = args && args.dir ? String(args.dir) : "";

      if (op === "audit" || op === "index") {
        if (!dir) return { ok: false, op, note: `${op} needs dir=<absolute directory>` };
        const abs = path.resolve(dir);
        if (isDriveRoot(abs)) {
          // A drive root used to be refused outright. It is allowed now, but only when the caller
          // states the ceiling: walking a whole disk is legitimate for a one-off reindex, and
          // silently defaulting the ceiling to 500 is how that same walk produces a truncated
          // answer that looks complete. Both halves are required, so nobody arrives here by
          // accident.
          const explicit = Number(args.maxFiles);
          if (args.confirm !== true || !Number.isFinite(explicit) || explicit <= 0) {
            return { ok: false, op, dir: abs, note: "refused: a drive root needs confirm:true AND an explicit maxFiles - a whole disk is indexed on purpose or not at all, and a defaulted ceiling would report a truncated scan as a complete one" };
          }
        }
        let isDir = false;
        try { isDir = fs.statSync(abs).isDirectory(); } catch { isDir = false; }
        if (!isDir) return { ok: false, op, dir: abs, note: `not a directory: ${abs}` };
        const depth = clampInt(args.depth, 2, 1, 36);
        // The ceiling used to stop at 40,000 because the library was one JSON string. It is sharded
        // now (see saveIndex), so the ceiling follows memory rather than the string limit: three
        // million entries is roughly 600 MB of live objects for auditWalk, which is the point where
        // a walk stops being "slow" and starts being a bad idea.
        const ceiling = op === "audit" ? clampInt(args.maxFiles, 200, 1, 3000000) : clampInt(args.maxFiles, 500, 1, 3000000);
        const report = auditAgainstLibrary(abs, depth, ceiling);
        const samples = {
          missing: report.missing.slice(0, 20).map((e) => ({ kind: e.kind, path: e.path })),
          dead: report.dead.slice(0, 20),
        };
        if (op === "audit") {
          appendLog({ op: "audit", type: null, name: abs, source: abs, disposition: null, detail: `${report.missing.length} unrecorded, ${report.dead.length} dead path(s), ${report.scanned.entries} entr(ies) scanned` });
          return {
            ok: true, op, dir: abs, scanned: report.scanned, truncated: report.truncated,
            recorded: report.scanned.entries - report.missing.length, missing: report.missing.length, dead: report.dead.length,
            samples,
            note: `${report.missing.length} of ${report.scanned.entries} entr(ies) under this root are not recorded; ${report.dead.length} record(s) under it point at a path that no longer exists. Nothing was written - run op=index with confirm:true to register the missing ones.`,
          };
        }
        // op=index: a bulk registration is a decision, so it takes an explicit confirmation, and the
        // sensitive-content rule still decides what may be stored in the clear.
        if (args.confirm !== true) {
          return {
            ok: false, op, dir: abs, scanned: report.scanned, truncated: report.truncated,
            missing: report.missing.length, dead: report.dead.length, samples,
            note: "refused: op=index needs confirm:true (and a reason) - this would write records; run op=audit first to see what it would register",
          };
        }
        const forcedType = args.type ? String(args.type) : "";
        if (forcedType && !OBJ_TYPES.has(forcedType)) return { ok: false, op, dir: abs, note: `invalid type "${forcedType}", allowed: ${[...OBJ_TYPES].join(", ")}` };
        const includeDirs = args.includeDirs === true;
        const onlyDirs = args.onlyDirs === true;
        // A whole-machine reindex touches two million files. Hashing each one means reading every
        // byte on the disk, which turns a ten-minute walk into a ten-hour read - and the fingerprint
        // is not what the index is for (it exists so op=verify can answer identity later). The
        // default stays as it was; this switch exists for the walk that covers a drive.
        const skipFingerprint = args.skipFingerprint === true;
          const wanted = report.missing.filter((e) => (onlyDirs ? e.kind === "dir" : e.kind === "file" || includeDirs));
        const stamped = new Date().toISOString();
        let skippedSensitive = 0;
        const toAdd = [];
        for (const e of wanted) {
          const name = e.kind === "file" ? e.name.replace(/\.[^.]+$/, "") || e.name : e.name;
          const type = forcedType || (e.kind === "dir" ? "workspace" : INDEXABLE_TOOL.test(e.name) ? "tool" : "file");
          // A file gets a fingerprint while we are already standing on it, so identity comes for free
          // later (op=verify). Directories and anything unreadable simply carry no fingerprint.
          let fingerprint = null;
          if (e.kind === "file" && !skipFingerprint) {
            try { fingerprint = hashFile(e.path, args.maxHashBytes); } catch { fingerprint = null; }
          }
          const obj = {
            id: makeId(type, abs, name), type, name, source: abs, path: e.path,
            description: `${e.kind === "dir" ? "directory" : "file"} indexed under ${abs}`,
            tags: ["indexed", "audit", e.kind === "dir" ? "dir" : "file"], summary: "", createdAt: stamped,
            ...(fingerprint && fingerprint.sha256 ? { sha256: fingerprint.sha256, size: fingerprint.size, partial: fingerprint.partial, hashedAt: stamped } : {}),
          };
          if (isSensitive(obj)) { skippedSensitive++; continue; }
          toAdd.push(obj);
        }
        const registered = updateIndex((index) => {
          // A Set built once, rather than a linear scan of index.objects per new record. The old
          // shape was O(objects x additions): fine at ten thousand records, and hopeless during a
          // drive-wide walk, where the library is already large and a single directory can add tens
          // of thousands. The key is the same triple the de-duplication has always used.
          const key = (o) => `${o.type}\u0000${o.name}\u0000${o.source}`;
          const seen = new Set();
          for (const o of index.objects) seen.add(key(o));
          let n = 0;
          for (const obj of toAdd) {
            const k = key(obj);
            if (seen.has(k)) continue;
            seen.add(k);
            index.objects.push(obj);
            n++;
          }
          return n;
        });
        appendLog({ op: "index-audit", type: null, name: abs, source: abs, disposition: "confirm", detail: `registered ${registered} of ${report.missing.length} unrecorded entr(ies)${skippedSensitive ? `, skipped ${skippedSensitive} sensitive name(s)` : ""}${args.reason ? ` - reason: ${String(args.reason).slice(0, 200)}` : ""}` });
        return {
          ok: true, op, dir: abs, scanned: report.scanned, truncated: report.truncated,
          missing: report.missing.length, dead: report.dead.length, registered, skippedSensitive,
          samples: { missing: samples.missing, dead: samples.dead },
          note: `registered ${registered} new record(s) from ${report.missing.length} unrecorded entr(ies)${skippedSensitive ? `; ${skippedSensitive} name(s) matched the sensitive rule and were left out` : ""}${report.dead.length ? `; ${report.dead.length} recorded path(s) under this root are dead and were left as they are - record a new version with library_record if the object moved` : ""}`,
        };
      }

      if (op === "verify") {
        // The other half of reconciliation: op=audit asks whether a recorded path still exists, op=verify
        // asks whether it is still the same file. Read-only by default; confirm:true also writes the
        // observed fingerprints back, which is how a baseline gets established or refreshed. Bounded by
        // maxFiles and a time budget, with `after` as a cursor so a large library walks in slices.
        const onlyType = args.type ? String(args.type) : "";
        // A whole-library verify is 1.07 million records at 5,000 a call, and every call reloads the
        // index. dir narrows it to one subtree, which is what makes "give the six projects their
        // fingerprints" one command instead of two hundred: the point of a fingerprint is identity,
        // and identity matters most exactly where the source lives.
        const onlyDir = args.dir ? auditKey(path.resolve(String(args.dir))) : "";
        const maxFiles = clampInt(args.maxFiles, 200, 1, 5000);
        const budgetMs = clampInt(args.budgetMs, 8000, 500, 600000);
        const after = String(args.after || "");
        const index = loadIndex();
        const withPath = index.objects.filter((o) => {
          if (typeof o.path !== "string" || !o.path) return false;
          if (onlyType && o.type !== onlyType) return false;
          if (!onlyDir) return true;
          const k = auditKey(o.path);
          return k === onlyDir || k.startsWith(onlyDir.endsWith("/") ? onlyDir : onlyDir + "/");
        });
        const startAt = after ? withPath.findIndex((o) => o.id === after) + 1 : 0;
        // What this call is walking into, measured before it walks into it. A caller who is about to spend
        // four minutes should learn the size of the job from the first reply rather than from the last one:
        // the number that answers "how many calls is this" exists before the first hash is taken, and
        // withholding it until the caller is already thirty calls deep is what makes a cost surprising.
        const candidates = Math.max(0, withPath.length - startAt);
        const started = Date.now();
        const changed = [];
        const missing = [];
        const never = [];
        const unreadable = [];
        const addressOnly = [];
        const updates = [];
        let unchanged = 0;
        let skipped = 0;
        let partial = 0;
        let checked = 0;
        let lastIdx = startAt - 1;
        // Which of the two bounds stopped the pass, named rather than inferred later: a pass that ended
        // because the clock ran out and one that ended because the cursor reached the end look identical in
        // the counts, and they mean opposite things to the caller.
        let bound = null;
        if (startAt > withPath.length) {
          return { ok: true, op, type: onlyType || null, checked: 0, unchanged: 0, changed: 0, missing: 0, neverHashed: 0, skipped: 0, partial: 0, written: 0, nextAfter: null, remaining: 0, budgetMs, candidates: 0, cost: { candidates: 0, rounds: 0, thisCall: 0, elapsedMs: 0, projectedMs: 0, bound: null }, samples: { changed: [], missing: [], neverHashed: [] }, note: "cursor is past the end: nothing left to verify" };
        }
        for (let i = startAt; i < withPath.length; i++) {
          if (checked >= maxFiles) { bound = "maxFiles"; break; }
          if (Date.now() - started > budgetMs) { bound = "budget"; break; }
          const o = withPath[i];
          lastIdx = i;
          if (ADDRESS_RE.test(o.path)) { addressOnly.push({ id: o.id, name: o.name, path: o.path }); continue; }
          let info = null;
          try {
            info = hashFile(o.path, args.maxHashBytes);
          } catch (err) {
            // "gone" and "there but unreadable" are different findings: a locked or permission-denied file
            // must not be reported as missing, or the report would be wrong in the direction that matters.
            const code = err && err.code;
            if (code === "ENOENT" || code === "ENOTDIR") {
              missing.push({ id: o.id, name: o.name, path: o.path });
            } else {
              unreadable.push({ id: o.id, name: o.name, path: o.path, error: String((err && err.message) || err).slice(0, 140) });
            }
            checked++;
            continue;
          }
          if (info.kind !== "file") {
            skipped++;
            // This pass already paid for a stat, so it writes down what it found: a path that is a
            // directory is not an un-fingerprinted file, and leaving it in the denominator made coverage
            // read as a gap that no pass could ever close (status never touches the disk to find out).
            // hashFile answers "not a file" for a directory and for a device alike, so ask the filesystem
            // which one this is - only for the paths that are not regular files, which is a few thousand
            // stats next to a walk that already stat'ed every one of them.
            if (o.pathKind !== "directory") {
              try {
                if (fs.statSync(o.path).isDirectory()) updates.push({ id: o.id, pathKind: "directory" });
              } catch {
                /* it vanished between the two reads; the next pass decides */
              }
            }
            continue;
          }
          checked++;
          if (info.partial) partial++;
          if (!o.sha256) {
            never.push({ id: o.id, name: o.name, path: o.path, sha256: info.sha256, partial: info.partial });
            updates.push({ id: o.id, sha256: info.sha256, size: info.size, partial: info.partial });
            continue;
          }
          if (o.sha256 === info.sha256 && (typeof o.size !== "number" || o.size === info.size)) { unchanged++; continue; }
          changed.push({ id: o.id, name: o.name, path: o.path, was: o.sha256, now: info.sha256, wasSize: o.size, size: info.size, partial: info.partial });
          updates.push({ id: o.id, sha256: info.sha256, size: info.size, partial: info.partial });
        }
        const walked = lastIdx >= startAt;
        const nextAfter = walked && lastIdx < withPath.length - 1 ? withPath[lastIdx].id : null;
        const remaining = Math.max(0, withPath.length - (lastIdx + 1));
        // The cost block: what this call cost, and what the rest of the walk would cost at the same rate.
        // It rides in the same reply as the work, so a projection never has to be assembled from a log line
        // after the fact. `rounds` is derived from what this call actually moved rather than from maxFiles,
        // because a pass stopped by the clock moves fewer records per call than one that filled the cap - and
        // a projection that quietly assumes the cap is the number that makes a cost surprising.
        const elapsedMs = Date.now() - started;
        const thisCall = walked ? lastIdx + 1 - startAt : 0;
        const rounds = thisCall > 0 ? Math.ceil(remaining / thisCall) : (remaining > 0 ? null : 0);
        const cost = {
          candidates, maxFiles, budgetMs, thisCall, elapsedMs, bound, rounds,
          projectedMs: rounds === null ? null : rounds * elapsedMs,
        };
        let written = 0;
        // Counted apart from the fingerprints: a marked directory path is a fact the pass recorded, not a
        // digest it took, and reporting them as one number would misstate both.
        let marked = 0;
        if (args.confirm === true && updates.length) {
          const stamped = new Date().toISOString();
          updateIndex((ix) => {
            let n = 0;
            for (const u of updates) {
              const o = ix.objects.find((x) => x.id === u.id);
              if (!o) continue;
              if (u.pathKind) {
                o.pathKind = u.pathKind;
              } else {
                o.sha256 = u.sha256;
                o.size = u.size;
                o.partial = u.partial;
                o.hashedAt = stamped;
              }
              n++;
            }
            return n;
          });
          marked = updates.filter((u) => u.pathKind).length;
          written = updates.length - marked;
          appendLog({ op: "verify", type: onlyType || null, name: `fingerprints:${written}`, source: "library", disposition: "confirm", detail: `recorded ${written} fingerprint(s)${args.reason ? ` - reason: ${String(args.reason).slice(0, 160)}` : ""}` });
        }
        return {
          ok: true, op, type: onlyType || null, checked, unchanged, changed: changed.length, missing: missing.length,
          neverHashed: never.length, skipped, partial, written, marked, nextAfter, remaining, budgetMs,
          candidates, cost,
          unreadable: unreadable.length,
          addressOnly: addressOnly.length,
          samples: { changed: changed.slice(0, 10), missing: missing.slice(0, 10), neverHashed: never.slice(0, 10), unreadable: unreadable.slice(0, 10), addressOnly: addressOnly.slice(0, 10) },
          note: `${checked} file(s) checked against their recorded fingerprint: ${unchanged} unchanged, ${changed.length} changed, ${missing.length} gone, ${never.length} never fingerprinted${unreadable.length ? `, ${unreadable.length} unreadable` : ""}${addressOnly.length ? `, ${addressOnly.length} address(es) rather than paths` : ""}${skipped ? `, ${skipped} not a regular file${marked ? ` (${marked} directory path(s) marked as such)` : ""}` : ""}${partial ? ` (${partial} above the size cap, hashed by size plus head and tail)` : ""}${written ? `; ${written} fingerprint(s) recorded` : args.confirm === true ? "" : "; nothing was written - pass confirm:true (and a reason) to record the observed fingerprints"}${nextAfter ? `; continue with after=${nextAfter} (${remaining} left, ${rounds} more call(s) at this rate)` : ""}`,
        };
      }

      if (op === "status") {
        // Whole-library observation in one read: what the index holds, how much of it is protected, how
        // much is fingerprinted, and whether the file is internally consistent. It deliberately does NOT
        // walk the disk - op=audit, op=verify and op=prune do that - and instead reports the last disk-side
        // findings from the append-only log with their timestamps, so the whole picture costs one read.
        const index = loadIndex();
        const objects = Array.isArray(index.objects) ? index.objects : [];
        const byType = {};
        const bySource = {};
        const keys = new Set();
        const integrity = { duplicateKey: 0, missingId: 0, missingType: 0, missingName: 0, sensitiveWithoutBlob: 0, hashWithoutSize: 0 };
        // cleared and protected are opposite decisions and must not be added together under one label:
        // "9 cleared by review" when four of them were sealed is a number nobody can act on.
        const sensitive = { encrypted: 0, clearedByReview: 0, protectedByReview: 0, withoutBlob: 0 };
        const fingerprints = { fingerprinted: 0, partial: 0, newestAt: null };
        const paths = { recorded: 0, addresses: 0, directories: 0, none: 0 };
        const DIR_TAG = /^(dir|mined:dir)$/;
        for (const o of objects) {
          if (!o) continue;
          byType[o.type || "(none)"] = (byType[o.type || "(none)"] || 0) + 1;
          bySource[o.source || "(none)"] = (bySource[o.source || "(none)"] || 0) + 1;
          if (!o.id) integrity.missingId++;
          else {
            const k = `${o.type}|${o.name}|${o.source}`;
            if (keys.has(k)) integrity.duplicateKey++; else keys.add(k);
          }
          if (!o.type) integrity.missingType++;
          if (!o.name) integrity.missingName++;
          if (o.sensitive) {
            sensitive.encrypted++;
            if (!o.__content || o.__content.sens !== 1) { sensitive.withoutBlob++; integrity.sensitiveWithoutBlob++; }
          }
          if (o.sensitivityReview && o.sensitivityReview.decision === "cleared") sensitive.clearedByReview++;
          if (o.sensitivityReview && o.sensitivityReview.decision === "protected") sensitive.protectedByReview++;
          if (typeof o.sha256 === "string" && o.sha256) {
            fingerprints.fingerprinted++;
            if (o.partial) fingerprints.partial++;
            if (o.hashedAt && (!fingerprints.newestAt || o.hashedAt > fingerprints.newestAt)) fingerprints.newestAt = o.hashedAt;
            if (typeof o.size !== "number") integrity.hashWithoutSize++;
          }
          if (typeof o.path === "string" && o.path) {
            paths.recorded++;
            if (ADDRESS_RE.test(o.path)) paths.addresses++;
            // A directory cannot be fingerprinted, so it must not sit in the denominator and make the
            // coverage look like a gap. Rows say so themselves (tags from op=index and from mining); a
            // directory that does not say so can only be recognised by stat(), which this op does not do.
            // Three ways a record says it is a directory: a tag written by op=index or by mining, a
            // workspace record, or the marker op=verify leaves behind after it stats the path. The third
            // is what closes the gap for rows mined before the tag existed (a mined directory record such
            // as DSH_HOME carries neither), because status itself never touches the disk.
            else if ((o.tags || []).some((x) => DIR_TAG.test(String(x))) || o.type === "workspace" || o.pathKind === "directory") paths.directories++;
          } else paths.none++;
        }
        const top = (m, n) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ key: k, count: v }));
        const fingerprintable = Math.max(0, paths.recorded - paths.addresses - paths.directories);
        const coveragePct = fingerprintable ? Math.round((fingerprints.fingerprinted / fingerprintable) * 1000) / 10 : 0;
        const lastReported = { verify: null, deadPrune: null, audit: null, review: null };
        const logInfo = { entries: 0, lastAt: null, tailBytes: 0 };
        try {
          const logPath = path.join(libraryDir(), "log.jsonl");
          const st = fs.statSync(logPath);
          const tailBytes = Math.min(st.size, 262144);
          const fd = fs.openSync(logPath, "r");
          let text = "";
          try {
            const buf = Buffer.alloc(tailBytes);
            fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
            text = buf.toString("utf8");
          } finally {
            fs.closeSync(fd);
          }
          const lines = text.split("\n").filter(Boolean);
          if (st.size > tailBytes && lines.length) lines.shift();
          for (const line of lines) {
            let e = null;
            try { e = JSON.parse(line); } catch { continue; }
            logInfo.entries++;
            if (e.ts) logInfo.lastAt = e.ts;
            const entry = { at: e.ts || null, detail: e.detail || null };
            if (e.op === "verify") lastReported.verify = entry;
            else if (e.op === "prune" && typeof e.name === "string" && e.name.startsWith("dead:")) lastReported.deadPrune = entry;
            else if (e.op === "audit") lastReported.audit = entry;
            else if (e.op === "sensitivity-review") lastReported.review = entry;
          }
          logInfo.tailBytes = tailBytes;
        } catch { /* no log yet: the index alone is still worth reporting */ }
        let indexBytes = 0;
        try { indexBytes = fs.statSync(indexFile()).size; } catch { indexBytes = 0; }
        // A sharded library's size is main file plus every shard. Reporting only index.json would
        // describe a library of two million records as a few hundred kilobytes, which is worse than
        // reporting nothing: it looks like an answer.
        let shardCount = 0;
        for (const s of listShards()) {
          try { indexBytes += fs.statSync(s.file).size; shardCount++; } catch {}
        }
        const problems = Object.entries(integrity).filter(([, v]) => v > 0);
        // How much more fits. The question a person asks first is "how big can this library get", and
        // the answer is a division rather than an opinion: measured on this machine 2026-12-06, one
        // record costs about 1106 bytes of V8 heap once parsed, against about 492 bytes on disk. The
        // ceiling is not a property of the library - it belongs to the process that launched the
        // harness: 4.19 GiB by default here, 16.19 GiB with --max-old-space-size=16384, 64.19 GiB with
        // 65536. This plugin cannot raise its own ceiling, so the block names the flag that does,
        // because the honest answer to "can I record more" is sometimes "ask whoever starts the host".
        const heap = v8.getHeapStatistics();
        const perRecordHeap = 1106;
        const recordsThatFit = Math.floor(heap.heap_size_limit / perRecordHeap);
        const capacity = {
          heapLimitBytes: heap.heap_size_limit,
          heapLimitGiB: Number((heap.heap_size_limit / 1073741824).toFixed(2)),
          heapUsedBytes: heap.used_heap_size,
          bytesPerRecordHeap: perRecordHeap,
          bytesPerRecordDisk: objects.length ? Math.round(indexBytes / objects.length) : null,
          recordsNow: objects.length,
          recordsThatFit,
          headroom: Math.max(0, recordsThatFit - objects.length),
          raisedBy: "node --max-old-space-size=<MiB> when starting the harness; this plugin cannot raise its own ceiling",
        };
        return {
          ok: true, op,
          objects: { total: objects.length, byType: top(byType, 12), bySourceTop: top(bySource, 8) },
          sensitive,
          fingerprints: { ...fingerprints, coveragePct, fingerprintable },
          paths,
          integrity: { ...integrity, indexBytes, shards: shardCount, indexVersion: index.version || null, generatedAt: index.generatedAt || null },
          capacity,
          lastReported,
          log: logInfo,
          note: `${objects.length} object(s): ${sensitive.encrypted} encrypted (${sensitive.protectedByReview} of them sealed by a review), ${sensitive.clearedByReview} cleared by review, ${fingerprints.fingerprinted} fingerprinted (${coveragePct}% of ${fingerprintable} fingerprintable path(s)), ${paths.addresses} address(es), ${paths.directories} directory/ies. Integrity: ${problems.length ? problems.map(([k, v]) => `${k}=${v}`).join(", ") : "clean"}.${lastReported.verify ? ` Last disk-side verify ${lastReported.verify.at}.` : " No disk-side pass yet (op=verify / op=audit / op=prune)."}${lastReported.review ? ` Last review ${lastReported.review.at}.` : ""} Capacity: ${objects.length} of about ${recordsThatFit} records fit in this process's ${capacity.heapLimitGiB} GiB heap.`,
        };
      }

      if (op === "review") {
        // The honest alternative to phrasing around the patterns: a person decides, per object, that the
        // content is not the material the rule protects - a record about a virus scanner is not a record
        // about malware. Four guardrails, and each answers a specific way this could go wrong: it is per
        // object (never a name and never a pattern change), it requires a reason, it goes to the
        // append-only log, and a cleared object carries a visible marker so later readers can see that it
        // was let through on purpose rather than never having matched.
        //
        // Two directions, because a review can be wrong: clear makes the body readable, revoke puts the
        // rule back (re-applying the patterns; if they no longer match, only the marker is removed).
        const index = loadIndex();
        const reviewed = index.objects.filter((o) => o && o.sensitivityReview);

        // what=candidates: read-only. Now that the patterns can see a path, a rule change can make records
        // that were written in the clear look sensitive in hindsight (or stop looking sensitive). Answering
        // "what would the current rule seal" is how that gets checked instead of guessed - and it is the
        // same list a reviewer works from when deciding what to protect.
        if (args.what === "candidates") {
          const scopeType = args.type ? String(args.type) : "";
          const open = index.objects.filter((o) => o && !o.sensitive && (!scopeType || o.type === scopeType));
          const hits = [];
          /** @type {Record<string, number>} */
          const byPattern = {};
          for (const o of open) {
            const matched = sensitiveHits(o);
            if (!matched.length) continue;
            hits.push({ id: o.id, type: o.type, name: o.name, source: o.source, path: o.path || null, patterns: matched.map((i) => SENSITIVE_PATTERNS[i].source.slice(0, 48)) });
            for (const i of matched) byPattern[SENSITIVE_PATTERNS[i].source.slice(0, 48)] = (byPattern[SENSITIVE_PATTERNS[i].source.slice(0, 48)] || 0) + 1;
          }
          return {
            ok: true, op, what: "candidates", reviewed: reviewed.length,
            candidates: hits.length, byPattern,
            samples: { candidates: hits.slice(0, 25), reviewed: reviewed.slice(0, 20).map((o) => ({ id: o.id, name: o.name, decision: o.sensitivityReview.decision })) },
            note: hits.length
              ? `readable object(s) the current patterns would seal: ${hits.length}${scopeType ? ` of type ${scopeType}` : ""}. Judging them is the point - a record about a credential store is not a record about a package called credential-provider-env - so op=review id=<id> decision=protect seals the ones that are material, and leaving the rest readable is a decision too.`
              : `readable object(s) the current patterns would seal: 0${scopeType ? ` of type ${scopeType}` : ""} - the records on this machine agree with the rules as they stand.`,
          };
        }

        // what=sealed: the other half of what=candidates. A review leaves a marker, so an encrypted record
        // that carries no marker was sealed by the patterns alone and no person has judged it. That is where
        // the toolchain noise hid (a Windows component, an npm package called credential-provider-env, a
        // login icon), and it is also the list where a record that really is material should be confirmed
        // rather than assumed - both directions matter, and only one of them was visible before.
        if (args.what === "sealed") {
          const scopeType = args.type ? String(args.type) : "";
          const sealedRows = index.objects.filter((o) => o && o.sensitive && !o.sensitivityReview && (!scopeType || o.type === scopeType));
          return {
            ok: true, op, what: "sealed", reviewed: reviewed.length,
            sealed: sealedRows.length,
            samples: { sealed: sealedRows.slice(0, 25).map((o) => ({ id: o.id, type: o.type, name: o.name, source: o.source })), reviewed: reviewed.slice(0, 20).map((o) => ({ id: o.id, name: o.name, decision: o.sensitivityReview.decision })) },
            note: sealedRows.length
              ? `encrypted record(s) no person has judged: ${sealedRows.length}${scopeType ? ` of type ${scopeType}` : ""}. Each one was matched by a word or a path and then sealed automatically - some are material that should stay sealed, and some are a toolchain that merely mentions credentials. op=review id=<id> decision=clear opens the ones that are not material, decision=revoke re-applies the patterns, and a record that is material should be left exactly as it is.`
              : `encrypted record(s) no person has judged: 0${scopeType ? ` of type ${scopeType}` : ""} - every sealed record on this machine carries a review.`,
          };
        }

        if (!args.id) {
          return {
            ok: true, op, reviewed: reviewed.length,
            samples: { reviewed: reviewed.slice(0, 20).map((o) => ({ id: o.id, name: o.name, at: o.sensitivityReview.at, reason: o.sensitivityReview.reason })) },
            note: `${reviewed.length} object(s) carry a sensitivity review on this machine${reviewed.length ? "" : " - nothing has been cleared"}; op=review id=<id> decision=clear|revoke reason=<why>`,
          };
        }
        const target = index.objects.find((o) => o.id === args.id);
        if (!target) return { ok: false, op, reviewed: reviewed.length, note: `no object with id ${args.id}` };
        const decision = String(args.decision || "").toLowerCase();
        // protect is checked before clear's "not encrypted" guard, so the three decisions stay independent.
        const reason = String(args.reason || "").trim();
        if (decision !== "clear" && decision !== "revoke" && decision !== "protect") {
          return { ok: false, op, reviewed: reviewed.length, note: 'review needs decision: "clear" (make the body readable), "revoke" (put the rule back) or "protect" (encrypt something the words missed)' };
        }
        if (!reason) return { ok: false, op, decision, reviewed: reviewed.length, note: "review needs a reason - a decision without one is not auditable" };
        const stamped = new Date().toISOString();
        if (decision === "protect") {
          // The other direction, and the reason it exists: the patterns are words, so a record can carry
          // material without using any of them - a quarantined sample named after its own hash says nothing
          // a pattern can catch. A person can then say so, per object, with the same guardrails as clearing.
          if (target.sensitive) {
            return { ok: false, op, decision, reviewed: reviewed.length, note: `${target.name} is already encrypted` };
          }
          const stampedProtect = new Date().toISOString();
          const sealed = { ...target, sensitivityReview: { decision: "protected", reason: reason.slice(0, 200), at: stampedProtect } };
          updateIndex((ix) => {
            const at = ix.objects.findIndex((o) => o.id === args.id);
            if (at < 0) return ix.objects.length;
            ix.objects[at] = {
              id: sealed.id,
              type: sealed.type,
              name: sealed.name,
              source: sealed.source,
              sensitive: true,
              createdAt: sealed.createdAt,
              sensitivityReview: sealed.sensitivityReview,
              __content: encryptSensitive(sealed),
            };
            return ix.objects.length;
          });
          appendLog({ op: "sensitivity-review", type: sealed.type, name: sealed.name, source: sealed.source, disposition: "confirm", detail: `protected id=${args.id} - reason: ${reason.slice(0, 160)}` });
          return {
            ok: true, op, decision, reviewed: reviewed.length + 1,
            note: `${sealed.name} is encrypted now: its path, tags, description and summary are inside the blob and only library_decrypt returns them. It is not readable in queries any more, and the review that sealed it is on the object and in the log.`,
          };
        }

        if (decision === "clear") {
          if (!target.sensitive || !target.__content) {
            return { ok: false, op, decision, reviewed: reviewed.length, note: `${target.name} is not encrypted, so there is nothing to clear` };
          }
          const plain = decryptSensitive(target.__content);
          if (!plain || plain.__decryptError) {
            return { ok: false, op, decision, reviewed: reviewed.length, note: "decrypt failed (key mismatch or corrupted data); nothing was changed" };
          }
          const restored = { ...plain };
          delete restored.__content;
          delete restored.sensitive;
          restored.sensitivityReview = { decision: "cleared", reason: reason.slice(0, 200), at: stamped };
          restored.updatedAt = stamped;
          updateIndex((ix) => {
            const at = ix.objects.findIndex((o) => o.id === args.id);
            if (at >= 0) ix.objects[at] = restored;
            return ix.objects.length;
          });
          appendLog({ op: "sensitivity-review", type: restored.type, name: restored.name, source: restored.source, disposition: "confirm", detail: `cleared id=${args.id} - reason: ${reason.slice(0, 160)}` });
          return {
            ok: true, op, decision, reviewed: reviewed.length + 1,
            note: `${restored.name} is readable from now on: path, tags, description and summary are back in the clear, the object carries the review that let it through, and the decision is in the log. Use it for records about software (a scanner, a rule set, a vault), never for the material itself - a sample, a key or a credential path stays encrypted. op=review id=${args.id} decision=revoke reason=<why> puts the rule back.`,
          };
        }
        if (!target.sensitivityReview) {
          return { ok: false, op, decision, reviewed: reviewed.length, note: `${target.name} was not reviewed, so there is nothing to revoke` };
        }
        // Recover the plaintext first. A protected object kept its fields inside the blob, so revoking it
        // without decrypting would write back a hollow record carrying nothing but its name - which is
        // exactly what happened once, before this line existed (round 21).
        let revokeFrom = target;
        if (target.sensitive && target.__content) {
          const recovered = decryptSensitive(target.__content);
          if (!recovered || recovered.__decryptError) {
            return { ok: false, op, decision, reviewed: reviewed.length, note: "decrypt failed (key mismatch or corrupted data); nothing was changed" };
          }
          revokeFrom = { ...recovered };
        }
        const stripped = { ...revokeFrom };
        delete stripped.sensitivityReview;
        delete stripped.__content;
        delete stripped.sensitive;
        const reEncrypt = isSensitive(stripped);
        updateIndex((ix) => {
          const at = ix.objects.findIndex((o) => o.id === args.id);
          if (at < 0) return ix.objects.length;
          ix.objects[at] = reEncrypt
            ? { id: stripped.id, type: stripped.type, name: stripped.name, source: stripped.source, sensitive: true, createdAt: stripped.createdAt, __content: encryptSensitive(stripped) }
            : stripped;
          return ix.objects.length;
        });
        appendLog({ op: "sensitivity-review", type: stripped.type, name: stripped.name, source: stripped.source, disposition: "confirm", detail: `revoked id=${args.id} (${reEncrypt ? "re-encrypted" : "no pattern match, marker removed"}) - reason: ${reason.slice(0, 160)}` });
        return {
          ok: true, op, decision, reviewed: Math.max(0, reviewed.length - 1),
          note: reEncrypt
            ? `${stripped.name} is encrypted again - the body is back behind library_decrypt.`
            : `${stripped.name} does not match the sensitive patterns, so only the review marker was removed.`,
        };
      }

      if (op === "prune") {
        const what = args.what === "dead" ? "dead" : args.what === "hollow" ? "hollow" : "leads";

        // what=hollow: a record that carries a name and nothing else - no path, no description, no summary,
        // no tags, no encrypted body, no fingerprint. Every writer in this plugin sets at least one of
        // those, so a record like this is not a record anybody meant to keep: it is what a write bug leaves
        // behind (one did, by revoking a protected object without decrypting it first - round 21). Being
        // strict about the definition is the point: this must not become a general delete-by-anything.
        if (what === "hollow") {
          const scopeType = args.type ? String(args.type) : "";
          const index = loadIndex();
          const hollow = index.objects.filter((o) => o && o.name && (!scopeType || o.type === scopeType)
            && !o.path && !o.description && !o.summary && !o.sensitive && !o.__content && !o.sha256
            && !(Array.isArray(o.tags) && o.tags.length) && !o.sensitivityReview);
          if (args.confirm !== true) {
            return { ok: false, op, what, hollow: hollow.length, samples: { hollow: hollow.slice(0, 20).map((o) => ({ id: o.id, type: o.type, name: o.name, source: o.source })) }, note: `refused: ${hollow.length} record(s) carry a name and nothing else; pruning is a deletion, so it takes confirm:true (and a reason)` };
          }
          const ids = new Set(hollow.map((o) => o.id));
          const kept = updateIndex((ix) => {
            ix.objects = ix.objects.filter((o) => !ids.has(o.id));
            return ix.objects.length;
          });
          appendLog({ op: "prune", type: scopeType || null, name: `hollow:${hollow.length}`, source: "library", disposition: "confirm", detail: `dropped ${hollow.length} record(s) that carried a name and no content at all${args.reason ? ` - reason: ${String(args.reason).slice(0, 160)}` : ""}` });
          return { ok: true, op, what, hollow: hollow.length, dropped: hollow.length, count: kept, samples: { hollow: hollow.slice(0, 20).map((o) => ({ id: o.id, type: o.type, name: o.name, source: o.source })) }, note: `dropped ${hollow.length} empty record(s); ${kept} object(s) remain. Re-record what they were meant to describe - a name is not a record.` };
        }

        // what=dead: records whose recorded path no longer exists. Three boundaries matter, and each is a
        // wrong finding avoided rather than a nicety: an address is not a path (there is nothing missing at
        // http://...), "unreadable" is not "gone" (a locked file is still there), and a sensitive record has
        // no path to stat at all - its path is inside the encrypted blob - so it survives by construction
        // rather than being deleted on evidence nobody can see.
        if (what === "dead") {
          const scopeType = args.type ? String(args.type) : "";
          const scopeSource = args.source ? String(args.source) : "";
          const maxFiles = clampInt(args.maxFiles, 500, 1, 20000);
          const budgetMs = clampInt(args.budgetMs, 8000, 500, 600000);
          const after = String(args.after || "");
          const index = loadIndex();
          // Sorted by id, with the cursor compared as an id rather than as an array position. A bounded pass
          // has to be resumable, and positions move whenever the index changes - a rebuild drops superseded
          // rows, an index run adds thousands - so position-based resumption silently re-walks the head. That
          // was measured: two consecutive default calls examined the same 500 records and "remaining" never
          // fell, while the note told the caller to run it again to continue. Comparing ids is stable under
          // exactly that churn, which is the property the cursor needs.
          // An address is not a path, and neither is a recorded *value* that merely lives in the path field: an
          // environment record can hold a PATH list, a user name, or an unexpanded %VARIABLE%. stat() fails on
          // those for the same reason it fails on a deleted file, so they were being reported as dead - and the
          // moment the cursor made this pass able to reach them, confirm:true would have deleted three true
          // facts. Four narrow clauses, each of which only ever *skips* a candidate: a value with a semicolon is
          // a list, a value with a percent sign is unexpanded, a value with no separator at all is a name, and a
          // value starting with a forward slash is a POSIX absolute path. That last one is here because this
          // pass runs on Windows: /usr/bin/ksh always fails to stat there while being a real tool inside the
          // WSL distribution, so "not reachable from here" was being read as "gone". URLs need no clause here
          // because ADDRESS_RE already keeps them out of the candidate set.
          // The count of what this skipped is returned as notPaths rather than being filtered away in silence.
          const shaped = index.objects
            .filter((o) => typeof o.path === "string" && o.path && !ADDRESS_RE.test(o.path) && (!scopeType || o.type === scopeType) && (!scopeSource || o.source === scopeSource));
          const looksLikePath = (p) =>
            !p.includes(";") && !p.includes("%") && !p.startsWith("/") && (p.includes("\\") || p.includes("/"));
          const notPaths = shaped.filter((o) => !looksLikePath(o.path)).length;
          const candidates = shaped
            .filter((o) => looksLikePath(o.path))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          const dead = [];
          const unreadable = [];
          let checked = 0;
          let lastCheckedId = null;
          const started = Date.now();
          let startAt = 0;
          if (after) {
            const exact = candidates.findIndex((o) => o.id === after);
            // The cursor's own record can be gone - pruned by an earlier slice, or superseded by a rebuild - so
            // resume at the first candidate that sorts after it rather than starting over from the head.
            startAt = exact >= 0 ? exact + 1 : candidates.findIndex((o) => o.id > after);
            if (startAt < 0) startAt = candidates.length;
          }
          for (let i = startAt; i < candidates.length; i += 1) {
            if (checked >= maxFiles) break;
            if (Date.now() - started > budgetMs) break;
            const o = candidates[i];
            try {
              fs.statSync(o.path);
            } catch (err) {
              const code = err && err.code;
              if (code === "ENOENT" || code === "ENOTDIR") dead.push({ id: o.id, type: o.type, name: o.name, path: o.path });
              else unreadable.push({ id: o.id, name: o.name, path: o.path, error: String((err && err.message) || err).slice(0, 140) });
            }
            checked++;
            lastCheckedId = o.id;
          }
          const left = Math.max(0, candidates.length - (startAt + checked));
          const nextAfter = left > 0 && lastCheckedId ? lastCheckedId : null;
          const more = left > 0 ? `; ${left} not examined (bounded) - this call stopped at ${checked} of ${candidates.length}; pass after: "${nextAfter}" to continue` : "";
          const skipped = notPaths > 0 ? `; ${notPaths} record(s) were not examined because the value in their path field is not a path` : "";
          if (args.confirm !== true) {
            return { ok: false, op, what, type: scopeType || null, source: scopeSource || null, checked, dead: dead.length, unreadable: unreadable.length, notPaths, remaining: left, nextAfter, samples: { dead: dead.slice(0, 20), unreadable: unreadable.slice(0, 10) }, note: `refused: ${dead.length} of ${checked} examined record(s) point at a path that no longer exists; pruning is a deletion, so it takes confirm:true (and a reason). Run it without confirm to see the list.${more}${skipped}` };
          }
          const droppedIds = new Set(dead.map((d) => d.id));
          const kept = updateIndex((ix) => {
            const keep = ix.objects.filter((o) => !droppedIds.has(o.id));
            ix.objects = keep;
            return keep.length;
          });
          appendLog({ op: "prune", type: scopeType || null, name: `dead:${dead.length}`, source: scopeSource || "library", disposition: "confirm", detail: `dropped ${dead.length} record(s) whose recorded path no longer exists${args.reason ? ` - reason: ${String(args.reason).slice(0, 160)}` : ""}` });
          return { ok: true, op, what, type: scopeType || null, source: scopeSource || null, checked, dead: dead.length, unreadable: unreadable.length, notPaths, dropped: dead.length, count: kept, remaining: left, nextAfter, samples: { dead: dead.slice(0, 20), unreadable: unreadable.slice(0, 10) }, note: `dropped ${dead.length} record(s) whose path is gone; ${kept} object(s) remain${unreadable.length ? `; ${unreadable.length} could not be read and were kept (a locked file is not a missing one)` : ""}${more}${skipped}` };
        }

        // Derived rows can stop qualifying when a rule is tightened (mined format leads, for instance), and
        // removing them by editing the index by hand is exactly what this plugin tells people not to do.
        // Deletion, so it takes an explicit confirmation, and it is scoped by source and type.
        const source = String(args.source || MINED_SOURCE);
        const dropType = args.type ? String(args.type) : "";
        const keepHits = clampInt(args.keepHits, MINED_LEAD_MIN_HITS, 1, 1000000);
        if (args.confirm !== true) {
          return { ok: false, op, what, source, type: dropType || null, keepHits, note: "prune deletes records: pass confirm:true (scope it with source/type/keepHits - the default drops only derived rows that fell below the rule)" };
        }
        const dropped = [];
        const remaining = updateIndex((index) => {
          const keep = [];
          for (const o of index.objects) {
            // Rows written before the hits field existed carry the count in their summary instead.
            const hits = typeof o.hits === "number" ? o.hits : Number((String(o.summary || "").match(/seen (\d+) time/) || [])[1]);
            const below = Number.isFinite(hits) && hits < keepHits;
            if (o.source === source && below && (!dropType || o.type === dropType)) {
              dropped.push({ id: o.id, type: o.type, name: o.name, hits });
            } else {
              keep.push(o);
            }
          }
          index.objects = keep;
          return keep.length;
        });
        appendLog({ op: "prune", type: dropType || null, name: source, source, disposition: "confirm", detail: "dropped " + dropped.length + " row(s) below " + keepHits + " hit(s)" + (args.reason ? " - reason: " + String(args.reason).slice(0, 200) : "") });
        return { ok: true, op, source, type: dropType || null, keepHits, dropped: dropped.length, count: remaining, samples: { dropped: dropped.slice(0, 20) }, note: "dropped " + dropped.length + " record(s) from " + source + (dropType ? " of type " + dropType : "") + " that were seen fewer than " + keepHits + " time(s); " + remaining + " object(s) remain" };
      }

      const seen = new Map();
      const conflicts = [];
      const superseded = [];
      // The whole read-modify-write runs under the lock: a rebuild must not overwrite a record
      // that another process wrote while this one was deduping.
      const count = updateIndex((index) => {
        // Guard against old objects with missing fields polluting the dedupe key or losing objects.
        // Same key can hold several versions (the verify route appends a new one), so the NEWEST
        // version survives - keeping the oldest would silently roll a record back.
        for (const o of index.objects) {
          const key = [o.type, o.name, o.source].map((v) => String(v ?? "")).join("::");
          const prev = seen.get(key);
          if (!prev) {
            seen.set(key, o);
            continue;
          }
          const prevAt = String(prev.createdAt ?? "");
          const curAt = String(o.createdAt ?? "");
          const newer = curAt > prevAt;
          const keep = newer ? o : prev;
          const drop = newer ? prev : o;
          if (fingerprint(keep) !== fingerprint(drop)) {
            conflicts.push({ key, kept: keep.id, dropped: drop.id });
          }
          superseded.push({ key, kept: keep.id, dropped: drop.id, droppedAt: drop.createdAt ?? null });
          seen.set(key, keep);
        }
        const dedup = [...seen.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
        index.objects = dedup;
        return dedup.length;
      });
      appendLog({ op: "index", type: null, name: null, source: null, disposition: null, detail: `rebuilt index, ${count} objects, ${conflicts.length} conflicts` });
      // A superseded version leaves the index here, so keep its identity in the append-only log:
      // that is what makes a change traceable afterwards.
      for (const s of superseded.slice(0, 200)) {
        appendLog({ op: "index-supersede", type: null, name: s.key, source: null, disposition: null, detail: `kept ${s.kept}, dropped ${s.dropped} (createdAt ${s.droppedAt})` });
      }
      return { ok: true, op: "rebuild", count, store: indexFile(), conflicts, superseded: superseded.length };
    },
  });
}
