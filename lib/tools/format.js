  // ---- library_format: personalise THIS install's format library (local pack) ----
  // Built-in coverage is fixed and finite; every machine has its own formats. This tool
  // inspects the local pack, proposes unidentified types found on this machine, and
  // registers what the user confirms. Built-ins always win; conflicts are refused unless
  // explicitly confirmed, so nothing local can shadow or forge a known format.
//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { builtinSigConflicts, collectUnidentified } from "../audit.js";
import { PLUGIN_VERSION, clampInt, name } from "../values.js";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { DSH_ARTIFACTS } from "../artifacts.js";
import { appendLog, draftsDir, loadIndex, localFormatsFile, reportsDir, updateIndex } from "../library.js";
import { loadLocalFormats, normalizeLocalPack, updateLocalFormats } from "../format-pack.js";
import { readHeader, sniffFileType } from "../file-kind.js";
import { sanitizePath } from "../local-packs.js";
import { commonPrefix, encryptSensitive, hexSig, makeId, parseHexSig } from "../objects.js";
import { zipBuffer } from "../binary.js";
import { collectDeps, resolveDraft } from "../refs.js";
import { sealWithPassphrase, unsealWithPassphrase } from "../seal.js";
import { REPORT_MAIL_TO, latestReportFile, reportDeliveryInstructions, runReportDialog } from "../report.js";
import { zipReadEntry } from "../sessions.js";
import { FILE_SIGNATURES, TEXT_EXTENSIONS, ZIP_PACKAGE_FORMATS } from "../signatures.js";
import fs from "node:fs";
import path from "node:path";

export function create(ctx, settings) {
  return defineTool({
    name: "library_format",
    description:
      "Inspect and extend this installation's format library. op=list shows the local pack and the last report date; op=scan proposes file types the library cannot identify in a directory; op=learn registers a magic signature intersected from explicit sample files; op=add registers a signature, a plain-text extension, or a name rule by hand; op=remove drops a local entry; op=deps reports which formats reference which other formats (extensions only; DLL names opt-in); op=draft writes a reviewable checklist of candidates (optionally keeping the raw context locally, encrypted); op=report builds a small contribution archive from a directory or from selected draft items, and op=deliver shows such an archive in the platform's own window (a native dialog with a preview and Send by e-mail / Save a copy / Open folder / Delete buttons) so the USER decides whether it ever leaves the machine - pass headless:true on hosts without a desktop to get manual instructions instead. Paths are omitted by default, sanitised when requested, or sealed under a passphrase you hold (op=unseal reopens it). Built-ins are always matched first and conflicts are refused unless confirm:true. Scanning alone never learns anything and this tool performs no network I/O.",
    parameters: {
      op: { type: "string", required: true, description: "list | scan | learn | add | remove | draft | deps | report | deliver | unseal" },
      dir: { type: "string", description: "scan/report: directory to inspect" },
      maxFiles: { type: "number", description: "scan/report: max files to inspect; default 1000 (scan) / 1500 (report)" },
      out: { type: "string", description: "draft/report: output path; defaults to $DSH_HOME/library/reports[/drafts]/<kind>-<timestamp>.zip|json" },
      draft: { type: "string", description: "report: draft id or path to build the archive from (only the items you select)" },
      include: { type: "array", items: { type: "string" }, description: "report: item ids from the draft to include (e.g. [\"f1\",\"f3\"]); \"all\" or includeAll:true for every item" },
      includeAll: { type: "boolean", description: "report: include every item of the draft" },
      pathDetail: { type: "string", description: "draft/report: user-level path detail - none (default, no paths at all) | dirs (sanitised directory names) | full (sanitised paths)" },
      depth: { type: "number", description: "draft/report: directory depth kept in dirs mode; default 3" },
      excludeDir: { type: "array", items: { type: "string" }, description: "draft/report: literal strings to replace with <excluded> in any path" },
      deps: { type: "boolean", description: "report: collect format->format relationships; default true" },
      names: { type: "boolean", description: "deps/report: include imported DLL names (treated as user-level, sealable); default false" },
      seal: { type: "string", description: "report: passphrase to seal the user-level fields (paths, DLL names) with AES-256-GCM - you keep the passphrase and can reopen it locally with op=unseal" },
      passphrase: { type: "string", description: "unseal: the passphrase used when sealing" },
      file: { type: "string", description: "deliver: the report archive to show (defaults to the newest one); unseal: the archive containing a sealed layer" },
      ui: { type: "boolean", description: "report: after writing the archive, show it in the platform's own dialog so the user decides (mail / save / open / delete); never an automatic send" },
      headless: { type: "boolean", description: "report/deliver: skip the dialog and return manual delivery instructions instead (servers, SSH, no GUI)" },
      autoCloseMs: { type: "number", description: "report/deliver: close the dialog automatically after N ms (0 = wait for the user)" },
      selfTest: { type: "boolean", description: "deliver: open the dialog and close it after ~1.5 s to verify that the window works on this host" },
      keepLocal: { type: "boolean", description: "draft: also keep the RAW unredacted context locally as an encrypted Library object (open with library_decrypt)" },
      ext: { type: "string", description: "learn/add/remove: file extension without the dot" },
      paths: { type: "array", items: { type: "string" }, description: "learn: sample file paths of that type (2+ recommended; headers are intersected)" },
      bytes: { type: "number", description: "learn: how many leading bytes of the intersected prefix to store; default 8 (drops version/build fields), min 2 max 16" },
      format: { type: "string", description: "learn/add: format name to register (defaults to the extension)" },
      type: { type: "string", description: "learn/add: family - document|image|audio|video|archive|executable|database|font|model" },
      sig: { type: "string", description: "add: magic bytes as hex, e.g. \"50 4f 43 50\"" },
      textExtension: { type: "string", description: "add: register a plain-text extension instead (e.g. myext)" },
      nameRule: { type: "string", description: "add: regex matched against name/path, defining a local artifact role" },
      role: { type: "string", description: "add: role name used with nameRule" },
      expect: { type: "string", description: "add: expected family for nameRule (enables mismatch checks on it)" },
      note: { type: "string", description: "learn/add: short human note" },
      confirm: { type: "boolean", description: "learn/add: proceed despite a built-in conflict or an unusually short signature" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" }, op: { type: "string" }, file: { type: "string" }, note: { type: "string" },
          bytes: { type: "number" },
          lastReport: { type: "object", additionalProperties: true },
          entries: { type: "array", items: { type: "object", additionalProperties: true } },
          mail: { type: "object", additionalProperties: true },
          preview: { type: "string" },
          unidentifiedCount: { type: "number" },
          keptLocalId: { type: "string" },
          pathDetail: { type: "string" },
          deps: { type: "array", items: { type: "object", additionalProperties: true } },
          dllNames: { type: "array", items: { type: "string" } },
          sealed: { type: "object", additionalProperties: true },
          delivery: { type: "object", additionalProperties: true },
          action: { type: "string" },
          savedTo: { type: "string" },
          shell: { type: "string" },
          gui: { type: "boolean" },
          headless: { type: "boolean" },
          steps: { type: "array", items: { type: "string" } },
          builtin: { type: "object", additionalProperties: true },
          local: { type: "object", additionalProperties: true },
          learned: { type: "object", additionalProperties: true },
          scanned: { type: "number" },
          unidentified: { type: "array", items: { type: "object", additionalProperties: true } },
          conflicts: { type: "array", items: { type: "string" } },
          verified: { type: "array", items: { type: "object", additionalProperties: true } },
          removed: { type: "number" },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const op = String(args.op || "").toLowerCase();
      const packFile = localFormatsFile();
      const builtin = { signatures: FILE_SIGNATURES.length, textExtensions: TEXT_EXTENSIONS.length, zipPackages: Object.keys(ZIP_PACKAGE_FORMATS).length, dshArtifacts: DSH_ARTIFACTS.length };
      const summary = (p) => ({
        formats: p.formats.map((f) => ({ format: f.format, type: f.type, sig: hexSig(f.sig), bytes: f.sig.length, ext: f.ext, note: f.note })),
        textExtensions: p.textExtensions,
        nameRules: p.nameRules.map((r) => ({ re: String(r.re), role: r.role, expect: r.expect })),
        updatedAt: p.updatedAt,
      });
      const pack = loadLocalFormats();

      if (op === "list") {
        // Report cadence is a *reminder for the user*, never an automatic send.
        /** @type {{ at: string, daysSince: number, file: string | null, name: string | null, reminderDue?: boolean } | null} */
        let lastReport = null;
        const at = (ms) => ({ at: new Date(ms).toISOString(), daysSince: Math.floor((Date.now() - ms) / 86400000) });
        try {
          const recs = loadIndex().objects.filter((o) => Array.isArray(o.tags) && o.tags.includes("format-report"));
          recs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
          if (recs.length) {
            const t = Date.parse(recs[0].createdAt) || Date.now();
            lastReport = { file: recs[0].path || null, name: recs[0].name || null, ...at(t) };
          }
        } catch {}
        if (!lastReport) {
          try {
            const zips = fs.readdirSync(reportsDir()).filter((f) => f.endsWith(".zip")).sort();
            if (zips.length) {
              const newest = path.join(reportsDir(), zips[zips.length - 1]);
              lastReport = { file: newest, name: zips[zips.length - 1], ...at(fs.statSync(newest).mtimeMs) };
            }
          } catch {}
        }
        if (lastReport) lastReport.reminderDue = lastReport.daysSince >= 60;
        const hint = lastReport && lastReport.reminderDue
          ? ` - it has been ${lastReport.daysSince} days since the last format report; run op=report if you want to contribute again`
          : " - op=report builds a local format report you can choose to send (nothing is uploaded automatically)";
        // lastReport is omitted, not nulled, when this install has never built a report: the
        // declared output schema types it as an object, and the harness refuses the entire call
        // when a declared type arrives as null. Omitting keeps it falsy for callers.
        return {
          ok: true, op, file: packFile, builtin, local: summary(pack),
          ...(lastReport ? { lastReport } : {}),
          note: (fs.existsSync(packFile) ? "local pack loaded" : "no local pack yet (add/learn creates it)") + hint,
        };
      }

      if (op === "scan") {
        if (!args.dir) return { ok: false, op, note: "scan needs dir", scanned: 0, unidentified: [] };
        const { scanned, groups } = collectUnidentified(args.dir, args.maxFiles || 1000, 3, true);
        const unidentified = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 25).map((g) => {
          const prefix = commonPrefix(g.heads);
          const suggestion = prefix.slice(0, 8);
          return {
            ext: g.ext, count: g.count, sampleCount: g.sampleCount, samples: g.samples,
            commonPrefix: prefix.length ? hexSig(prefix) : null,
            prefixBytes: prefix.length,
            suggestedSig: suggestion.length ? hexSig(suggestion) : null,
            conflicts: suggestion.length >= 2 ? builtinSigConflicts(suggestion) : [],
          };
        });
        return { ok: true, op, file: packFile, builtin, scanned, unidentified, note: `${unidentified.length} unidentified type(s) proposed; nothing was learned - call op=learn with samples to register one` };
      }

      // ---- draft: a checklist of candidates the user reviews before anything is built ----
      if (op === "draft") {
        if (!args.dir) return { ok: false, op, note: "draft needs dir", scanned: 0, unidentified: [] };
        const pathMode = ["none", "dirs", "full"].includes(String(args.pathDetail || "").toLowerCase()) ? String(args.pathDetail).toLowerCase() : "none";
        const depth = clampInt(args.depth, 3, 1, 8);
        const excl = (Array.isArray(args.excludeDir) ? args.excludeDir : []).map(String);
        const { scanned, groups } = collectUnidentified(args.dir, args.maxFiles || 1500, 6, true);
        const items = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 200).map((g, i) => {
          const prefix = commonPrefix(g.heads);
          const suggestion = prefix.slice(0, 8);
          return {
            id: `f${i + 1}`,
            ext: g.ext, count: g.count, sampleCount: g.sampleCount,
            commonPrefix: prefix.length ? hexSig(prefix) : null,
            prefixBytes: prefix.length,
            suggestedSig: suggestion.length ? hexSig(suggestion) : null,
            conflicts: suggestion.length >= 2 ? builtinSigConflicts(suggestion) : [],
            dirs: pathMode === "none" ? [] : [...new Set(g.samples.map((s) => sanitizePath(s, "dirs", depth, excl)))].slice(0, 4),
            samplePaths: pathMode === "full" ? g.samples.map((s) => sanitizePath(s, "full", depth, excl)) : [],
          };
        });
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
        const draft = { version: 1, createdAt: new Date().toISOString(), source: args.dir, localOnly: "this draft file stays on this machine: it keeps the raw source path so a later op=report can re-scan for dependencies - share the archive, not the draft", scanned, pathDetail: pathMode, depth, excluded: excl, deps: args.deps !== false, items };
        const draftFile = args.out || path.join(draftsDir(), `draft-${stamp}.json`);
        if (args.out && fs.existsSync(args.out) && fs.statSync(args.out).isDirectory()) return { ok: false, op, note: "out is an existing directory: give the file to write (e.g. out=<dir>/draft.json)" };
        fs.mkdirSync(path.dirname(draftFile), { recursive: true });
        fs.writeFileSync(draftFile, JSON.stringify(draft, null, 2), "utf8");
        let keptLocalId = null;
        if (args.keepLocal) {
          // Preserve the RAW (unredacted) context locally, encrypted with this install's
          // library key: nothing is lost, and only this machine can open it.
          const raw = { draft, rawSamples: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 200).map((g, i) => ({ id: `f${i + 1}`, ext: g.ext, count: g.count, samples: g.samples })) };
          const id = makeId("knowledge", "local", `format-draft-${stamp}`);
          updateIndex((index) => {
            index.objects.push({
              id, type: "knowledge", name: `format draft (raw, encrypted) ${stamp}`, source: "local",
              description: `Unredacted format-draft context: ${items.length} unidentified type(s) with raw sample paths; encrypted with this install's library key - open with library_decrypt`,
              tags: ["format-draft", "local", "format"], summary: `mega-index-map ${PLUGIN_VERSION}`, sensitive: true,
              createdAt: new Date().toISOString(), __content: encryptSensitive(raw),
            });
          });
          keptLocalId = id;
        }
        return {
          ok: true, op, file: draftFile, scanned, unidentifiedCount: items.length, keptLocalId,
          entries: items.slice(0, 60).map((it) => ({ name: it.id, ext: it.ext, count: it.count })),
          preview: items.slice(0, 40).map((it) => `${it.id.padEnd(5)} .${it.ext.padEnd(9)} x${String(it.count).padEnd(6)} prefix=${it.commonPrefix ?? "(none)"}${it.dirs.length ? "  dirs=" + it.dirs.join(", ") : ""}`).join("\n"),
          note: `draft written locally: ${items.length} candidate(s), nothing sent - review, then op=report draft=${path.basename(draftFile)} include=<ids|all>${keptLocalId ? `; raw context kept encrypted as ${keptLocalId}` : ""}`,
        };
      }

      // ---- deps: which formats reference which other formats (no paths, opt-in DLL names) ----
      if (op === "deps") {
        if (!args.dir) return { ok: false, op, note: "deps needs dir" };
        const r = collectDeps(args.dir, args.maxFiles || 2000, !!args.names);
        return {
          ok: true, op, scanned: r.scanned,
          deps: r.edges, dllNames: args.names ? r.dllNames : [],
          preview: r.edges.slice(0, 40).map((e) => `${e.from} -> ${e.to}  x${e.count}`).join("\n"),
          note: `${r.edges.length} format relationship(s) from ${r.inspected} inspected file(s): extensions only${args.names ? ", plus DLL names (treat as user-level)" : ""}`,
        };
      }

      // ---- unseal: reopen a sealed layer locally with the user's own passphrase ----
      if (op === "unseal") {
        // `args.file` alone: this branch used to fall back to `args.path`, which this tool never
        // declares, so the fallback could not fire and read as though some caller could reach it.
        const file = args.file;
        if (!file) return { ok: false, op, note: "unseal needs file=<sealed archive>" };
        if (!fs.existsSync(file)) return { ok: false, op, note: `unseal: file not found: ${file}` };
        if (!fs.statSync(file).isFile()) return { ok: false, op, note: "unseal: that path is a directory, not an archive" };
        if (!args.passphrase) return { ok: false, op, note: "unseal needs passphrase (the one you sealed with)" };
        const entry = zipReadEntry(fs.readFileSync(file), "sealed.json");
        if (!entry) return { ok: false, op, note: "that archive has no sealed layer" };
        const plain = unsealWithPassphrase(args.passphrase, JSON.parse(entry.toString("utf8")));
        if (plain.__unsealError) return { ok: false, op, note: "wrong passphrase (or the sealed layer is corrupted)" };
        return { ok: true, op, file, preview: JSON.stringify(plain, null, 2).split("\n").slice(0, 40).join("\n"), note: "sealed layer opened locally; nothing left this machine" };
      }

      // ---- report: build a small, inspectable contribution archive (local, no network) ----
      if (op === "report") {
        let pathMode = ["none", "dirs", "full"].includes(String(args.pathDetail || "").toLowerCase()) ? String(args.pathDetail).toLowerCase() : "none";
        let depth = clampInt(args.depth, 3, 1, 8);
        let excl = (Array.isArray(args.excludeDir) ? args.excludeDir : []).map(String);
        let items, scanned, sourceDir = args.dir || null, prefDeps = true, fromDraft = null;
        if (args.draft) {
          const dp = resolveDraft(args.draft);
          if (!dp) return { ok: false, op, note: `draft not found: ${args.draft}` };
          const d = JSON.parse(fs.readFileSync(dp, "utf8"));
          fromDraft = dp;
          sourceDir = d.source || sourceDir;
          scanned = d.scanned || 0;
          prefDeps = d.deps !== false;
          // The draft already recorded how much path detail the user chose - keep it unless
          // this call overrides it explicitly.
          if (!args.pathDetail && ["none", "dirs", "full"].includes(String(d.pathDetail || ""))) pathMode = String(d.pathDetail);
          if (args.depth === undefined && d.depth) depth = Math.min(Math.max(parseInt(d.depth, 10) || 3, 1), 8);
          if (!args.excludeDir && Array.isArray(d.excluded) && d.excluded.length) excl = d.excluded.map(String);
          const want = Array.isArray(args.include) ? args.include.map(String) : String(args.include || "").split(",").map((s) => s.trim()).filter(Boolean);
          if (!want.length && args.includeAll !== true) {
            // Nothing preselected: return the checklist instead of quietly taking everything.
            return {
              ok: false, op, file: dp, unidentifiedCount: d.items.length,
              preview: d.items.slice(0, 40).map((it) => `${it.id.padEnd(5)} .${it.ext.padEnd(9)} x${String(it.count).padEnd(6)} prefix=${it.commonPrefix ?? "(none)"}`).join("\n"),
              note: "draft loaded - nothing was written. Choose what to include: include=[\"f1\",\"f3\"] (or includeAll:true), then run again",
            };
          }
          const all = want.includes("all") || args.includeAll === true;
          items = all ? d.items : d.items.filter((it) => want.includes(it.id));
          if (!items.length) return { ok: false, op, file: dp, note: "no matching ids in that draft (use include=f1,f3 or includeAll:true)" };
        } else {
          if (!args.dir) return { ok: false, op, note: "report needs dir (or draft)", scanned: 0, unidentified: [] };
          const fresh = collectUnidentified(args.dir, args.maxFiles || 1500, 6, pathMode !== "none");
          scanned = fresh.scanned;
          items = [...fresh.groups.values()].sort((a, b) => b.count - a.count).slice(0, 200).map((g, i) => {
            const prefix = commonPrefix(g.heads);
            const suggestion = prefix.slice(0, 8);
            return {
              id: `f${i + 1}`,
              ext: g.ext, count: g.count, sampleCount: g.sampleCount,
              commonPrefix: prefix.length ? hexSig(prefix) : null,
              prefixBytes: prefix.length,
              suggestedSig: suggestion.length ? hexSig(suggestion) : null,
              conflicts: suggestion.length >= 2 ? builtinSigConflicts(suggestion) : [],
              dirs: pathMode === "none" ? [] : [...new Set(g.samples.map((s) => sanitizePath(s, "dirs", depth, excl)))].slice(0, 4),
              samplePaths: pathMode === "full" ? g.samples.map((s) => sanitizePath(s, "full", depth, excl)) : [],
            };
          });
        }
        const unidentified = items.map((it) => ({
          ext: it.ext, count: it.count, sampleCount: it.sampleCount,
          commonPrefix: it.commonPrefix, prefixBytes: it.prefixBytes, suggestedSig: it.suggestedSig, conflicts: it.conflicts,
        }));
        // User-level fields: paths, and DLL names when asked for. Everything else is format knowledge.
        const userLevel = {};
        if (pathMode !== "none") {
          const dirs = [...new Set(items.flatMap((it) => it.dirs || []))].slice(0, 300);
          if (dirs.length) userLevel.dirs = dirs;
          if (pathMode === "full") {
            const sp = items.flatMap((it) => it.samplePaths || []).slice(0, 300);
            if (sp.length) userLevel.samplePaths = sp;
          }
        }
        const depsOn = args.deps !== undefined ? !!args.deps : prefDeps;
        let depsData = null;
        if (depsOn && sourceDir) {
          const dd = collectDeps(sourceDir, args.maxFiles || 1500, !!args.names);
          depsData = { edges: dd.edges.slice(0, 200), inspected: dd.inspected, dllCount: dd.dllNames.length };
          if (args.names && dd.dllNames.length) userLevel.dllNames = dd.dllNames;
        }
        const report = {
          report: "mega-index-map format report",
          reportVersion: 2,
          plugin: name,
          pluginVersion: PLUGIN_VERSION,
          generatedAt: new Date().toISOString(),
          pathDetail: pathMode,
          fromDraft: fromDraft ? path.basename(fromDraft) : null,
          privacy: "Collected: file extensions, magic-byte prefixes, counts, format->format relationships, plugin version, local pack entries (no notes). NOT collected: file contents and credentials. Directory information is user-level and controlled by you: omitted at pathDetail=none (default), sanitised with ...<drive>/<home>/<user>/<host>/<uuid>/<date>... placeholders at dirs (directory names only) or full (also sample file names), or sealed under your own passphrase. DLL names are user-level and opt-in.",
          scannedFiles: scanned,
          builtin,
          localPack: {
            formats: pack.formats.map((f) => ({ format: f.format, type: f.type, sig: hexSig(f.sig), ext: f.ext })),
            textExtensions: pack.textExtensions,
            nameRules: pack.nameRules.map((r) => ({ role: r.role, expect: r.expect })),
          },
          deps: depsData,
          unidentified,
        };
        const extraFiles = [];
        if (args.seal && Object.keys(userLevel).length) {
          const fieldCount = Object.values(userLevel).reduce((n, v) => n + v.length, 0);
          report.sealed = { fields: fieldCount, layers: Object.keys(userLevel), kdf: "hkdf-sha256/aes-256-gcm", howToOpen: "library_format op=unseal file=<this archive> passphrase=<yours>" };
          extraFiles.push({ name: "sealed.json", data: JSON.stringify(sealWithPassphrase(args.seal, { userLevel }), null, 2) });
        } else if (Object.keys(userLevel).length) {
          Object.assign(report, userLevel);
        }
        const manifest = [
          `${report.report} - v${report.reportVersion}`,
          `plugin       : ${report.plugin} ${report.pluginVersion}`,
          `generated at : ${report.generatedAt}`,
          `files scanned: ${scanned}`,
          `unidentified : ${unidentified.length} type(s)`,
          `path detail  : ${pathMode}${pathMode === "dirs" ? " (directory names only, sanitised: <drive>/<home>/<user>/<host>/<uuid>/<date>)" : pathMode === "full" ? " (sanitised paths incl. sample file names)" : " (no directory information at all)"}`,
          `dependencies : ${depsData ? `${depsData.edges.length} format relationship(s) - format names only` : "not collected"}`,
          report.sealed ? `sealed layer : ${report.sealed.fields} field(s) - sealed with YOUR passphrase, openable only by you (see below)` : null,
          "",
          "Contents of this archive:",
          "  report.json  - machine-readable summary (extensions, magic prefixes, counts, dependencies)",
          "  manifest.txt - this human-readable summary",
          report.sealed ? "  sealed.json  - AES-256-GCM layer you can reopen with op=unseal; cannot be read without your passphrase" : null,
          "",
          report.sealed ? "Your passphrase protects the user-level layer, so you can share the archive without sharing paths." : "NOT included, by design: file names, file contents, user name, host name, credentials.",
          pathMode === "none" ? "You chose paths=none, so no directory information is present at all." : "Directory information present is sanitised, but please read it before sending.",
          "",
          "How to send it (manual - your decision, after reading this):",
          `  to     : ${REPORT_MAIL_TO}`,
          `  subject: [format report] mega-index-map ${report.pluginVersion}`,
          "  attach : this .zip",
          "  (or upload it yourself to a file host of your choice and send the link)",
          "",
          "This plugin performs no network I/O for reports: nothing was uploaded or e-mailed for you.",
          "",
          "Top unidentified types:",
          ...unidentified.slice(0, 40).map((u) => `  .${u.ext}  x${String(u.count).padEnd(6)} samples=${u.sampleCount}  prefix=${u.commonPrefix ?? "(none)"}`),
          ...(depsData && depsData.edges.length ? ["", "Format relationships (top 20):", ...depsData.edges.slice(0, 20).map((e) => `  ${e.from} -> ${e.to}  x${e.count}`)] : []),
        ].filter((l) => l !== null).join("\n");
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
        const outFile = args.out || path.join(reportsDir(), `format-report-${stamp}.zip`);
        if (args.out && fs.existsSync(args.out) && fs.statSync(args.out).isDirectory()) return { ok: false, op, note: "out is an existing directory: give the file to write (e.g. out=<dir>/report.zip)" };
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        const reportJson = JSON.stringify(report, null, 2);
        // manifest gets a UTF-8 BOM so plain Windows tools (Notepad, mail preview) show it correctly.
        const buf = zipBuffer([{ name: "report.json", data: reportJson }, { name: "manifest.txt", data: "\uFEFF" + manifest }, ...extraFiles]);
        fs.writeFileSync(outFile, buf);
        // Record the produced archive in the Library (so library_query and the cadence
        // reminder can find it no matter where it was written).
        const obj = {
          id: makeId("file", "local", `format-report-${stamp}`),
          type: "file",
          name: `format report ${stamp}`,
          source: "local",
          path: outFile,
          description: `Format-library contribution archive: ${unidentified.length} unidentified type(s) out of ${scanned} scanned file(s); extensions, magic prefixes and format relationships; paths=${pathMode}${report.sealed ? `, ${report.sealed.fields} user-level field(s) sealed` : ""}; built locally, not sent`,
          tags: ["format-report", "local", "format"],
          summary: `mega-index-map ${PLUGIN_VERSION}, ${buf.length} bytes`,
          createdAt: new Date().toISOString(),
        };
        updateIndex((index) => {
          index.objects.push(obj);
        });
        appendLog({ op: "format-report", type: "format", name: null, source: "local", disposition: null, detail: `report written locally: ${unidentified.length} unidentified type(s), paths=${pathMode}${report.sealed ? ", sealed" : ""}, ${buf.length} bytes (not sent)` });
        // Optional: hand the archive to the user in a native window right away (their choice,
        // never an automatic send).
        let delivery = null;
        if (args.ui && args.headless !== true) {
          const d = await runReportDialog(outFile, { autoCloseMs: clampInt(args.autoCloseMs, 0, 0, 3600000), selfTest: !!args.selfTest });
          delivery = { action: d.action, savedTo: d.savedTo, gui: d.gui, note: d.note || "the user chose what to do with the archive" };
          appendLog({ op: "format-deliver", type: "format", name: null, source: "local", disposition: null, detail: `delivery dialog: action=${d.action}` });
        }
        return {
          ok: true, op, file: outFile, bytes: buf.length, scanned, unidentifiedCount: unidentified.length,
          pathDetail: pathMode,
          deps: depsData ? depsData.edges : [],
          dllNames: args.names ? userLevel.dllNames || [] : [],
          sealed: report.sealed || null,
          entries: [
            { name: "report.json", bytes: Buffer.byteLength(reportJson) },
            { name: "manifest.txt", bytes: Buffer.byteLength(manifest) },
            ...extraFiles.map((f) => ({ name: f.name, bytes: Buffer.byteLength(f.data) })),
          ],
          mail: { to: REPORT_MAIL_TO, subject: `[format report] mega-index-map ${PLUGIN_VERSION}`, attachment: outFile },
          delivery,
          preview: manifest.split("\n").slice(0, 28).join("\n"),
          note: `report written locally (${buf.length} bytes, ${unidentified.length} unidentified type(s), paths=${pathMode}${report.sealed ? `, ${report.sealed.fields} field(s) sealed with your passphrase` : ""}) - nothing was uploaded; ${delivery ? `the delivery dialog returned action=${delivery.action}` : "review manifest.txt, then send it yourself if you choose to"}`,
        };
      }

      // ---- deliver: show the report in a native window so the user decides what happens ----
      if (op === "deliver") {
        const file = args.file ? String(args.file) : latestReportFile();
        if (!file) return { ok: false, op, note: "no report archive found; run op=report first", steps: [] };
        if (!fs.existsSync(file)) return { ok: false, op, note: `report not found: ${file}`, steps: [] };
        if (!fs.statSync(file).isFile()) return { ok: false, op, note: `deliver: that path is a directory, not an archive: ${file}`, steps: [] };
        const instructions = reportDeliveryInstructions(file);
        if (args.headless) {
          return { ok: true, op, file, headless: true, gui: false, action: "instructions", ...instructions };
        }
        const d = await runReportDialog(file, { autoCloseMs: clampInt(args.autoCloseMs, 0, 0, 3600000), selfTest: !!args.selfTest });
        appendLog({ op: "format-deliver", type: "format", name: null, source: "local", disposition: null, detail: `delivery dialog: action=${d.action}${d.gui ? "" : " (no GUI available)"}` });
        const done = ["email", "save", "delete", "close", "folder", "selftest"].includes(d.action);
        return {
          ok: done || d.action === "timeout" || d.action === "pending",
          op, file, action: d.action, savedTo: d.savedTo, gui: d.gui, shell: d.shell || null,
          mail: instructions.mail,
          steps: d.gui ? [] : instructions.steps,
          preview: instructions.steps.slice(0, 1).join("\n"),
          note: d.gui
            ? `the user was asked in a native window and chose: ${d.action}${d.savedTo ? ` (saved to ${d.savedTo})` : ""} - the plugin transmitted nothing`
            : `no GUI was available (${d.action}); deliver it manually: ${instructions.mail.to}`,
        };
      }

      if (op === "learn") {
        const ext = String(args.ext || "").replace(/^\./, "").toLowerCase();
        const paths = (Array.isArray(args.paths) ? args.paths : []).filter((p) => typeof p === "string");
        if (!ext || !paths.length) return { ok: false, op, note: "learn needs ext and at least one sample path", conflicts: [] };
        const heads = paths.filter((p) => fs.existsSync(p)).map((p) => readHeader(p, 16)).filter(Boolean);
        if (!heads.length) return { ok: false, op, note: "no readable sample path", conflicts: [] };
        const prefix = commonPrefix(heads);
        // The intersected prefix often includes version/build fields, so only the first
        // `bytes` bytes (default 8) are stored - a signature that also matches the next
        // release of the same format. Everything is reported for review.
        const wantBytes = clampInt(args.bytes, 8, 2, 16);
        const sig = prefix.slice(0, wantBytes);
        const truncated = prefix.length > sig.length;
        const conflicts = builtinSigConflicts(sig);
        const short = sig.length < 4;
        if (heads.length < 2) conflicts.push("only one sample: a shared prefix is not evidence (use 2+ files)");
        if ((conflicts.length || short) && !args.confirm) {
          return { ok: false, op, file: packFile, conflicts, learned: { samplePrefix: hexSig(prefix), bytes: prefix.length, stored: hexSig(sig), storedBytes: sig.length }, note: `refused: ${short ? "signature shorter than 4 bytes" : "signature collides with a built-in format"} - pass confirm:true to override` };
        }
        const format = String(args.format || ext).slice(0, 40);
        const entry = { format, type: String(args.type || "document"), sig, ext: [ext], note: String(args.note || `locally learned (.${ext})`).slice(0, 200), createdAt: new Date().toISOString() };
        updateLocalFormats((fresh) => ({
          pack: normalizeLocalPack({ ...fresh, formats: [...fresh.formats.filter((f) => f.format !== format && !f.ext.includes(ext)), entry] }),
        }));
        const verified = paths.filter((p) => fs.existsSync(p)).map((p) => {
          const r = sniffFileType(p);
          return { path: p, format: r ? r.format : null, ok: !!(r && r.format === format) };
        });
        appendLog({ op: "format-learn", type: "format", name: format, source: "local", disposition: null, detail: `learned ${hexSig(sig)} for .${ext} from ${heads.length} sample(s)` });
        return { ok: true, op, file: packFile, builtin, local: summary(loadLocalFormats()), conflicts, verified, learned: { samplePrefix: hexSig(prefix), bytes: prefix.length, stored: hexSig(sig), storedBytes: sig.length, truncated }, note: `learned ${format} = ${hexSig(sig)} (.${ext})${truncated ? ` - intersected prefix was ${prefix.length} bytes, stored first ${sig.length} for version tolerance` : ""}; verified on ${verified.filter((v) => v.ok).length}/${verified.length} sample(s)` };
      }

      if (op === "add") {
        const conflicts = [];
        let what = "";
        // Build the change as an intent instead of mutating the copy read before the lock: the intent
        // is re-applied to the freshest pack inside the lock, so a concurrent add cannot be lost.
        let mutate = null;
        if (args.textExtension) {
          const e = String(args.textExtension).replace(/^\./, "").toLowerCase();
          if (!e) return { ok: false, op, note: "empty textExtension" };
          if (TEXT_EXTENSIONS.includes(e)) conflicts.push(`.${e} is already a built-in text extension`);
          if (conflicts.length && !args.confirm) return { ok: false, op, conflicts, note: "redundant with a built-in (pass confirm:true to keep it anyway)" };
          mutate = (fresh) => {
            const n = normalizeLocalPack(fresh);
            if (!n.textExtensions.includes(e)) n.textExtensions.push(e);
            return n;
          };
          what = `text extension .${e}`;
        } else if (args.nameRule) {
          let re;
          try { re = new RegExp(String(args.nameRule), "i"); } catch (err) { return { ok: false, op, note: `invalid nameRule regex: ${err.message}` }; }
          const rule = { re, source: String(args.nameRule), role: String(args.role || "local"), expect: args.expect || null, note: String(args.note || "").slice(0, 200) };
          mutate = (fresh) => {
            const n = normalizeLocalPack(fresh);
            n.nameRules.push(rule);
            return n;
          };
          what = `name rule /${re.source}/ role=${args.role || "local"}`;
        } else {
          const sig = parseHexSig(args.sig);
          if (!sig) return { ok: false, op, note: "add needs sig (hex bytes), textExtension, or nameRule" };
          const format = String(args.format || "").slice(0, 40);
          if (!format) return { ok: false, op, note: "add with sig needs format" };
          conflicts.push(...builtinSigConflicts(sig));
          if (sig.length < 4) conflicts.push("prefix shorter than 4 bytes");
          if (conflicts.length && !args.confirm) return { ok: false, op, conflicts, note: "refused (pass confirm:true to override)" };
          const ext = String(args.ext || "").replace(/^\./, "").toLowerCase();
          const entry = { format, type: String(args.type || "document"), sig, ext: ext ? [ext] : [], note: String(args.note || "").slice(0, 200), createdAt: new Date().toISOString() };
          mutate = (fresh) => {
            const n = normalizeLocalPack(fresh);
            n.formats = n.formats.filter((f) => f.format !== format);
            n.formats.push(entry);
            return n;
          };
          what = `signature ${format} = ${hexSig(sig)}`;
        }
        updateLocalFormats((fresh) => ({ pack: mutate(fresh) }));
        appendLog({ op: "format-add", type: "format", name: args.format || args.textExtension || args.role || null, source: "local", disposition: null, detail: what });
        return { ok: true, op, file: packFile, local: summary(loadLocalFormats()), conflicts, note: `added ${what}` };
      }

      if (op === "remove") {
        const ext = String(args.ext || "").replace(/^\./, "").toLowerCase();
        const format = String(args.format || "");
        if (!ext && !format) return { ok: false, op, note: "remove needs ext or format" };
        const gone = updateLocalFormats((fresh) => {
          const n = normalizeLocalPack(fresh);
          const before = n.formats.length + n.textExtensions.length + n.nameRules.length;
          n.formats = n.formats.filter((f) => f.format !== format && !(ext && f.ext.includes(ext)));
          n.textExtensions = n.textExtensions.filter((e) => e !== ext);
          n.nameRules = n.nameRules.filter((r) => r.role !== format);
          const after = n.formats.length + n.textExtensions.length + n.nameRules.length;
          return { pack: n, result: { removed: before - after } };
        });
        return { ok: true, op, file: packFile, removed: gone.removed, local: summary(loadLocalFormats()), note: `removed ${gone.removed} local entr(ies)` };
      }

      return { ok: false, op, note: `unknown op "${args.op}", allowed: list, scan, learn, add, remove, draft, deps, report, deliver, unseal` };
    },
  });
}
