  // ---- (3) library_detect: scan known tools/environments/toolchains and register them ----
  // Registers only existing candidates; installing missing ones requires an instruction
  // plus a per-item report (this tool only registers by default).
//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { builtinCandidateConflicts } from "../audit.js";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { declaredIdentity } from "../identity.js";
import { appendLog, candidatesFile, loadIndex, updateIndex } from "../library.js";
import { DETECT_CANDIDATES, allCandidates, loadLocalCandidates, normalizeCandidatePack, proposeCandidates, resolveCandidatePath, updateLocalCandidates } from "../local-packs.js";
import { makeId } from "../objects.js";
import { expandDeclared } from "../paths.js";
import fs from "node:fs";
import path from "node:path";

export function create(ctx, settings) {
  return defineTool({
    name: "library_detect",
    description:
      "Before looking for a tool, SDK, runtime, service or toolchain on this machine, come here: this answers with what is already known, each entry carrying its path and the product/version the file itself declares. That is the difference between one call and a filesystem- or registry-wide search. Registers the ones that exist into the Library (bootstraps the index on install/init; never installs anything). Scans the built-in list plus this machine's local candidate pack, so a private toolchain or service recorded once is recognised on every later scan. Locations are written in their owner's own words - a bare command name found on PATH, or a folder variable the OS or the toolchain declares (%ProgramFiles%, %GOROOT%, %ANDROID_HOME%, ~/${HOME} ...) - so nothing here assumes one machine's layout; the newest installed build is derived from disk where a location rotates with its version. Each existing result also carries `declared`: what the file itself states about itself (product/version/vendor, read from its own version resource, statically - the tool is never executed). op=list shows both lists; op=add/remove manage the local pack (built-ins always win, collisions are refused unless confirm:true); op=propose dir=<directory> only *proposes* executables found there for you to decide about. Proposing records nothing and no candidate is ever executed - a path is only recorded and checked for existence.",
    parameters: {
      op: { type: "string", description: "scan (default) | list | add | remove | propose" },
      force: { type: "boolean", description: "scan: re-register even if already present; default skips already-registered items" },
      cross: { type: "boolean", description: "scan: cross-check scanned items against known objects; list items not yet in the Library" },
      type: { type: "string", description: "add: tool | env" },
      name: { type: "string", description: "add/remove: candidate name" },
      path: { type: "string", description: "add: absolute path (or a URL for a service env)" },
      alts: { type: "array", items: { type: "string" }, description: "add: alternative paths across platforms (optional)" },
      desc: { type: "string", description: "add: what the tool/env is for" },
      dir: { type: "string", description: "propose: directory to look for executables/scripts" },
      maxFiles: { type: "number", description: "propose: max files to inspect; default 500" },
      confirm: { type: "boolean", description: "add: proceed despite a collision with a built-in candidate" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" }, op: { type: "string" }, file: { type: "string" }, note: { type: "string" },
          builtin: { type: "number" }, local: { type: "number" },
          candidates: { type: "array", items: { type: "object", additionalProperties: true } },
          proposals: { type: "array", items: { type: "object", additionalProperties: true } },
          conflicts: { type: "array", items: { type: "string" } },
          removed: { type: "number" },
          found: { type: "number" }, registered: { type: "number" },
          results: { type: "array", items: { type: "object", additionalProperties: true } },
          cross: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const op = String(args.op || "scan").toLowerCase();
      const file = candidatesFile();
      const pack = loadLocalCandidates();

      if (op === "list") {
        const list = allCandidates();
        return {
          ok: true, op, file, builtin: DETECT_CANDIDATES.length, local: pack.candidates.length,
          candidates: list.map((c) => ({ type: c.type, name: c.name, path: c.path, desc: c.desc, origin: c.origin, shadowed: !!c.shadowed })),
          note: fs.existsSync(file)
            ? `local candidate pack loaded; ${list.filter((c) => c.shadowed).length} local entr(ies) shadowed by built-ins`
            : "no local candidate pack yet (op=add or op=propose create one)",
        };
      }

      if (op === "add") {
        const type = args.type === "env" ? "env" : args.type === "tool" ? "tool" : null;
        if (!type) return { ok: false, op, file, note: 'add needs type: "tool" or "env"' };
        const name = String(args.name || "").trim();
        const p = String(args.path || "").trim();
        if (!name || !p) return { ok: false, op, file, note: "add needs name and path" };
        const conflicts = builtinCandidateConflicts({ type, name });
        if (conflicts.length && !args.confirm) {
          return { ok: false, op, file, conflicts, note: `refused: ${name} is already a built-in candidate - pass confirm:true only if you really want a local duplicate (the built-in still wins during scans)` };
        }
        const entry = {
          type, name, path: p,
          alts: (Array.isArray(args.alts) ? args.alts : []).map(String),
          desc: String(args.desc || "").slice(0, 300),
          createdAt: new Date().toISOString(),
        };
        const total = updateLocalCandidates((fresh) => {
          const n = normalizeCandidatePack(fresh);
          n.candidates = n.candidates.filter((c) => !(c.type === type && c.name.toLowerCase() === name.toLowerCase()));
          n.candidates.push(entry);
          return { pack: n, result: n.candidates.length };
        });
        appendLog({ op: "candidate-add", type, name, source: "local", disposition: null, detail: `local candidate recorded (exists now: ${fs.existsSync(p)})` });
        return {
          ok: true, op, file, builtin: DETECT_CANDIDATES.length, local: total, conflicts,
          note: `recorded ${type} ${name}${fs.existsSync(p) ? "" : " (path does not exist yet - scans will skip it until it does)"}`,
        };
      }

      if (op === "remove") {
        const name = String(args.name || "").trim().toLowerCase();
        if (!name) return { ok: false, op, file, note: "remove needs name" };
        const out = updateLocalCandidates((fresh) => {
          const n = normalizeCandidatePack(fresh);
          const before = n.candidates.length;
          n.candidates = n.candidates.filter((c) => c.name.toLowerCase() !== name);
          return { pack: n, result: { local: n.candidates.length, removed: before - n.candidates.length } };
        });
        return { ok: true, op, file, builtin: DETECT_CANDIDATES.length, local: out.local, removed: out.removed, note: `removed ${out.removed} local candidate(s)` };
      }

      if (op === "propose") {
        if (!args.dir) return { ok: false, op, note: "propose needs dir", proposals: [] };
        const proposals = proposeCandidates(args.dir, args.maxFiles || 500).map((g) => ({
          ext: g.ext, count: g.count, dirs: g.dirs,
          samples: g.samples,
          suggested: g.samples.slice(0, 3).map((s) => ({ type: "tool", name: path.basename(s).replace(/\.[^.]+$/, ""), path: s, desc: `found in ${path.dirname(s)}` })),
        }));
        return {
          ok: true, op, file, builtin: DETECT_CANDIDATES.length, local: pack.candidates.length, proposals,
          note: `${proposals.length} executable/script group(s) proposed; nothing was recorded - use op=add for the ones you want`,
        };
      }

      const force = !!args.force;
      const results = [];
      const conflicts = [];
      const resolvable = [];
      for (const c of allCandidates()) {
        if (c.shadowed) {
          conflicts.push(`${c.type} ${c.name} (local entry shadowed by the built-in of the same name)`);
          continue;
        }
        const resolved = resolveCandidatePath(c);
        const exists = !!resolved;
        // What the file says about itself (static read; the tool is never executed). A directory or a
        // service URL simply has nothing to declare.
        let declared = null;
        if (resolved) {
          try {
            if (fs.statSync(resolved).isFile()) declared = declaredIdentity(resolved);
          } catch { declared = null; }
        }
        // A miss reports the path that was actually looked for (the declared value expanded), so the
        // entry reads as a real location on this machine rather than as a variable name.
        results.push({ type: c.type, name: c.name, desc: c.desc, origin: c.origin, path: resolved || expandDeclared(c.path) || c.path, exists, declared });
        if (exists) resolvable.push({ candidate: c, resolved, declared });
      }
      // Register under the write lock, re-reading the index so a concurrent record is not lost.
      const registered = updateIndex((index) => {
        let n = 0;
        for (const { candidate: c, resolved, declared } of resolvable) {
          const dup = index.objects.find((o) => o.type === c.type && o.name === c.name && o.source === "detect");
          if (dup && !force) continue;
          const obj = {
            id: dup ? dup.id : makeId(c.type, "detect", c.name),
            type: c.type,
            name: c.name,
            source: "detect",
            path: resolved,
            description: c.desc,
            tags: ["tool", "env"].includes(c.type) ? [c.type, "detect", c.origin === "local" ? "local" : "builtin"] : ["detect"],
            // The tool's own words when the image carries them, so a later query can tell versions apart
            // without anyone re-typing them (and a mismatch against the recorded version stands out).
            summary: declared ? [declared.product, declared.version, declared.vendor].filter(Boolean).join(" ") : "",
            createdAt: new Date().toISOString(),
          };
          if (dup) index.objects[index.objects.indexOf(dup)] = obj;
          else index.objects.push(obj);
          n++;
        }
        return n;
      });
      appendLog({ op: "detect", type: null, name: null, source: "detect", disposition: null, detail: `scan complete, ${registered} existing items to register` });
      // Cross-check against known objects: scanned but not-yet-registered items, to remind the static map.
      const cross = [];
      if (args.cross) {
        const knownObjects = loadIndex().objects; // read-only view after the locked write
        const knownKeys = new Set(knownObjects.filter((o) => o.source === "detect").map((o) => `${o.type}::${o.name}`));
        for (const c of allCandidates()) {
          if (c.shadowed) continue;
          const resolved = resolveCandidatePath(c);
          if (resolved && !knownKeys.has(`${c.type}::${c.name}`)) {
            cross.push({ type: c.type, name: c.name, path: resolved, origin: c.origin, note: "scanned but not yet registered in Library (consider adding to workspace-map manually)" });
          }
        }
      }
      const found = results.filter((r) => r.exists).length;
      return {
        ok: true, op: "scan", file, builtin: DETECT_CANDIDATES.length, local: pack.candidates.length,
        found, registered, results, cross, conflicts,
        note: `${found} candidate(s) exist (${DETECT_CANDIDATES.length} built-in + ${pack.candidates.length} local), ${registered} to register${conflicts.length ? `, ${conflicts.length} shadowed by built-ins` : ""}`,
      };
    },
  });
}
