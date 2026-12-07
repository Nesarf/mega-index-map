  // ---- library_sniff: true type from magic bytes + declared-vs-actual (forgery) check ----
  // A file can claim to be something it is not: an unknown extension, or worse a name that
  // imitates DSH's own output (session/storage/attachment/config/temp). The declared
  // identity is compared with the magic-byte truth and any contradiction is flagged.
//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { defineTool } from "@deepseek-ai/dsh-tools";
import { assessFile } from "../artifacts.js";
import fs from "node:fs";
import path from "node:path";

export function create(ctx, settings) {
  return defineTool({
    name: "library_sniff",
    description:
      "Before opening, parsing or guessing about a file, ask this: the header bytes decide the true type, independent of a spoofable extension, and name/content contradictions are flagged (a file claiming to be JSON/YAML/an image or a DSH artifact whose bytes say otherwise). Cheaper and more honest than trying to read a file whose format you are not sure of. Pass `path` for one file, or `dir` to sweep a directory (temp/session/storage) for mismatches. For one file it returns {type, format, note, declared, artifact, kind, spoofed, flags}; for a directory it returns {scanned, mismatches, spoofed}. A missing path, a directory passed as `path` and a zero-byte file get distinct `kind` values instead of all reading as empty.",
    parameters: {
      path: { type: "string", description: "Absolute path of one file to identify" },
      dir: { type: "string", description: "Directory to sweep for mismatches (alternative to path)" },
      maxFiles: { type: "number", description: "Max files inspected in dir mode; default 500" },
      deep: { type: "boolean", description: "Recurse into subdirectories in dir mode; default true" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" }, detected: { type: "boolean" }, type: { type: "string" }, format: { type: "string" },
          note: { type: "string" }, declared: { type: "string" }, artifact: { type: "string" }, artifactNote: { type: "string" },
          path: { type: "string" }, kind: { type: "string" },
          sensitive: { type: "boolean" }, temp: { type: "boolean" }, spoofed: { type: "boolean" }, flags: { type: "array", items: { type: "string" } },
          scanned: { type: "number" }, mismatches: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      if (args.path) {
        const a = assessFile(args.path);
        return { ...a, ok: true, scanned: 1, mismatches: [] };
      }
      const dir = args.dir;
      if (!dir) return { ok: false, detected: false, type: "", format: "", note: "missing path or dir", spoofed: false, flags: [], scanned: 0, mismatches: [] };
      const max = Math.min(Math.max(args.maxFiles || 500, 1), 5000);
      const deep = args.deep !== false;
      const files = [];
      const walk = (d) => {
        if (files.length >= max) return;
        let ents;
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          if (files.length >= max) return;
          const p = path.join(d, e.name);
          if (e.isDirectory()) { if (deep) walk(p); continue; }
          if (e.isFile()) files.push(p);
        }
      };
      walk(dir);
      const mismatches = [];
      for (const f of files) {
        const a = assessFile(f);
        if (a.spoofed) mismatches.push({ path: a.path, declared: a.declared, artifact: a.artifact, type: a.type, format: a.format, flags: a.flags });
      }
      return {
        ok: true, detected: true, type: "", format: "", spoofed: mismatches.length > 0, flags: [],
        note: `${files.length} file(s) inspected${files.length >= max ? ` (capped at ${max})` : ""}, ${mismatches.length} mismatch(es)`,
        scanned: files.length, mismatches,
      };
    },
  });
}
