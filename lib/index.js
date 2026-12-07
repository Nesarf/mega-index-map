// mega-index-map - cross-workspace interop Library (DSH host plugin).
//
// Maintains a cross-workspace object library under $DSH_HOME/library and registers
// library_record / library_index / library_query / library_detect / library_sniff /
// library_decrypt / library_export / library_encoding / library_adb.

import { semanticsFindings } from "./audit.js";
import { PLUGIN_VERSION, clampInt, name } from "./values.js";
import fs from "node:fs";
import { decodeWorkspaceName, globalMap, opbStatus, piStatus, projectMap, renderOpbSkeleton, workspaceMap, writeIndex } from "./map/index.js";
import { registerTools } from "./tools/index.js";
import { durableMessage, buildLibraryPrompt } from "./notice.js";
import { DSH_ARTIFACTS, pathKind, assessFile } from "./artifacts.js";
import { zipBuffer, zipEntryNames } from "./binary.js";
import { collectDeps, resolveDraft } from "./refs.js";
import { sealWithPassphrase, unsealWithPassphrase } from "./seal.js";
import { REPORT_MAIL_TO, latestReportFile, reportDeliveryInstructions, runReportDialog } from "./report.js";
import { registerDefaultMediaProvider, mediaFingerprint, dialogShell, runAdb, ADB_ACTIONS } from "./toolchain.js";
import { loadLocalFormats, normalizeLocalPack, updateLocalFormats } from "./format-pack.js";
import { contentKind, readHeader, sniffFileType } from "./file-kind.js";
import { localPackCandidate, resolveCandidatePath, normalizeCandidatePack, loadLocalCandidates, allCandidates, proposeCandidates, updateLocalCandidates, walkFiles, sanitizePath, DETECT_CANDIDATES } from "./local-packs.js";
import { MINED_SOURCE, MINED_LEAD_MIN_HITS, timezoneInfo, readMiningState, writeMiningState, runSessionMining } from "./mining.js";
import { OBJ_TYPES, dispositionFor, fingerprint, EXT_FAMILY, SENSITIVE_PATTERNS, sensitiveHits, isSensitive, encryptSensitive, decryptSensitive, storeObject, commitRecord, hashFile, parseHexSig, commonPrefix, hexSig, makeId } from "./objects.js";
import { ZSTD_AVAILABLE, SESSION_ARCHIVE_MEMBER_RE, dshSessionsDir, zstdFrameOffsets, decodeSessionBuffer, sessionRecordText, sessionHeader, sessionTitle, listSessionSources, resolveSessionTarget, readSessionBuffer, zipReadEntry } from "./sessions.js";
import { libraryDir, indexFile, payloadDir, appendLog, candidatesFile, ensureLibrary, listShards, loadIndex, saveIndex, acquireLibraryLock, releaseLibraryLock, updateIndex, localFormatsFile, reportsDir, draftsDir, miningProgressFile, dshHomeDir, libraryPromptFile, libraryCounts } from "./library.js";
import { spawn } from "node:child_process";
import { INDICATIVE_ENCODING_HINTS, detectSystemEncoding } from "./encoding.js";
import { runSilent } from "./exec.js";
import { declaredIdentity } from "./identity.js";
import { LANGUAGE_CATALOG } from "./language-catalog.js";
import { scanLanguages } from "./languages.js";
import { declaredEnv, durablePathDirs, expandDeclared, pickNewest, resolveOnPath } from "./paths.js";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { defineTool } from "@deepseek-ai/dsh-tools";


// ---------- File signature recognition (magic bytes) ----------
// Identify a file's true type from its header bytes rather than a spoofable/changeable
// extension. Coverage: archives / common images / audio / video / executables / documents.
// Extend by appending entries to FILE_SIGNATURES.
// Note: signature table is compiled from public format specs and open-source recognition
// approaches (e.g. 7-Zip's 7zHeader.h); licenses are independent (see README).
import { FILE_SIGNATURES, TEXT_EXTENSIONS, ZIP_PACKAGE_FORMATS } from "./signatures.js";


// ---------- DSH-produced artifacts + declared-vs-actual (forgery) check ----------


// Paths, environment expansion and PATH resolution live in ./paths.js: they are the layer every
// candidate table and every tool lookup stands on, and keeping them here meant the largest file in
// the plugin was also the one everything else had to be read through.


// ---------- Local tool/env candidate pack: per-install personalisation ----------


// Key management (v2): derive an AES-256 key from a master secret + random salt via
// HKDF-SHA256, replacing v1's "raw hex key file". Even if the key file is copied away,
// it cannot be decrypted without the master secret.
// Master secret source priority: env DSH_LIBRARY_MASTER_KEY > .library.master file
// (generated alongside the library; v1 raw files remain readable for compatibility).
import { randomBytes, createCipheriv, createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { deflateRawSync, inflateRawSync, zstdDecompressSync } from "node:zlib";
import v8 from "node:v8";


// ---------- Local format pack: per-install personalisation of the format library ----------


// ---------- Format report: user-generated, user-delivered contribution ----------


// ---------- Format relationships (deps), user-level sanitising, passphrase sealing ----------
// Dependency collection records which formats reference which other formats. Only format
// names/extensions are kept (never paths or file names), so the result is format knowledge
// rather than user data; DLL names are opt-in. Paths, when a user asks for them, are the
// only user-level fields - they are sanitised by default and can be sealed with a
// passphrase the USER holds (they can open it again any time; nobody else can).


// ---------- Model-facing tools ----------

const inject = ["tools", "systemPrompt"];

// Register default media providers (ffprobe + MediaInfo).
registerDefaultMediaProvider();


// ---------- Session notice: ask the Library before walking the disk ----------

async function apply(ctx, config) {
  const settings = config && typeof config === "object" ? config : {};
  // First-run behaviour. "blocking" reads the whole session history before this Library registers its
  // tools (the default, so an installed Library is never half-indexed); "gate" starts it and lets the host
  // boot; "off" waits for an explicit op=bootstrap. Whichever it is, the pass is resumable, budgeted and
  // visible step by step in E:dsh-home/library/bootstrap-progress.jsonl.
  const bootstrapMode = ["off", "gate", "blocking"].includes(String(settings.bootstrap)) ? String(settings.bootstrap) : "blocking";
  const bootstrapBudgetMs = clampInt(settings.bootstrapBudgetMs, 300000, 1000, 3600000);
  const bootstrapMaxSessions = clampInt(settings.bootstrapMaxSessions, 0, 0, 100000);
  // Where the host's own session loader lives, for the runtime that cannot reach it by bare specifier.
  // That is machine layout, so it belongs in the local profile patch's config and never in this source:
  // empty means "try the specifiers, and say honestly that the check could not run if they are out of reach".
  const sessionLoaderDir = typeof settings.sessionLoaderDir === "string" ? settings.sessionLoaderDir.trim() : "";
  // ---- (4) Prevent waking outside DeepSeek Harness ----
  // Only register tools in a DSH host environment, identified by the DSH_HOME env var
  // (which the DSH host always sets). Outside DSH (bare node, other agent frameworks),
  // no library tools are registered, so the plugin cannot be woken externally.
  if (!process.env.DSH_HOME) {
    appendLog({ op: "gate", type: null, name: null, source: null, disposition: null, detail: "not a DSH host, refusing to register tools" });
    return;
  }

  // ---- First-run pass: mine the session history before claiming to be installed ----
  if (bootstrapMode !== "off") {
    const pass = async () => {
      try {
        const report = await runSessionMining({ budgetMs: bootstrapBudgetMs, maxSessions: bootstrapMaxSessions, log: ctx.logger });
        if (ctx.logger && typeof ctx.logger.info === "function") ctx.logger.info(`[mega-index-map] session mining ${report.phase} - ${report.note}`);
        return report;
      } catch (e) {
        // A pass that fails must not take the host down with it: the failure is recorded in the state file
        // and reported by library_sessions op=status, and the tools still come up.
        const detail = e && e.message ? e.message : String(e);
        writeMiningState({ phase: "failed", updatedAt: new Date().toISOString(), note: detail });
        if (ctx.logger && typeof ctx.logger.warn === "function") ctx.logger.warn(`[mega-index-map] session mining failed: ${detail}`);
        return null;
      }
    };
    if (bootstrapMode === "blocking") await pass();
    else pass();
    if (ctx.logger && typeof ctx.logger.info === "function") {
      ctx.logger.info(`[mega-index-map] first-run bootstrap mode: ${bootstrapMode}`);
    }
  }

  // ---- library_record: record one encountered object into the library ----
  // ---- The rule itself, placed ahead of every tool's own section ----
  // A tool description speaks only once the catalogue is open and the model is already weighing tools; by
  // then a call has often already reached for the filesystem. A prompt section at an order below the
  // tool-specific ones is read before them, so the question "did the Library already answer this?" is asked
  // first. The machine's shell tool does the same thing at TOOL_BASH for the same reason. This text is
  // assembled into every step, so it earns its place only by changing which tool a call reaches for - it
  // deliberately repeats none of the descriptions. Off with config promptSection:false.
  if (ctx && ctx.systemPrompt && typeof ctx.systemPrompt.section === "function" && settings.promptSection !== false) {
    try {
      const order = typeof ctx.systemPrompt.getSectionOrder === "function"
        ? ctx.systemPrompt.getSectionOrder("TOOL_BASH") - 10
        : 990;
      const sectionSpec = {
        name: "tool:library-first",
        order,
        text:
          "This machine keeps a Library of what has already been found and decided: files, tools, environments, formats, and what earlier sessions worked on. " +
          "Before walking a directory, reading a file's header bytes, or looking for a tool, SDK, runtime or service by hand, ask it first: " +
          "library_query for an object or a keyword, library_detect for a tool or an environment fact, library_sniff for what a file really is, " +
          "and library_index op=audit for whether a directory still matches its records. " +
          "Before writing code in a language, ask library_langs which languages this machine can build end to end - the one you already know is one " +
          "option among those rather than the default, and 'this machine cannot build that' is a checked answer instead of an assumption. " +
          "Before changing a project you have not mapped, ask library_project op=map for its shape, the language mix its files actually carry, and " +
          "whether each of those can be built here; op=affects names the tests a file you touched will move, so ask it rather than running the whole suite. " +
          "It is an index, not a guarantee: a recorded path may already be gone, so treat it as a starting point rather than proof. " +
          "Scan only when it has no answer, and record what the scan found with library_record so the next session does not pay for it again; " +
          "temporary files, caches and one-off build products are not worth recording.",
      };
      ctx.systemPrompt.section(sectionSpec);
      try {
        fs.mkdirSync(libraryDir(), { recursive: true });
        const receiptBody = { registered: true, order, textLength: sectionSpec.text.length, at: new Date().toISOString() };
        fs.writeFileSync(path.join(libraryDir(), "prompt-section.json"), JSON.stringify(receiptBody) + "\n", "utf8");
      } catch { /* the receipt is a convenience, never a reason to fail the load */ }
      if (ctx.logger && typeof ctx.logger.info === "function") ctx.logger.info("[mega-index-map] library-first prompt section registered (order " + order + ")");
    } catch (e) {
      try {
        fs.mkdirSync(libraryDir(), { recursive: true });
        fs.writeFileSync(path.join(libraryDir(), "prompt-section.json"), JSON.stringify({ registered: false, reason: String((e && e.message) || e).slice(0, 200), at: new Date().toISOString() }) + "\n", "utf8");
      } catch { /* same */ }
      if (ctx.logger && typeof ctx.logger.warn === "function") ctx.logger.warn("[mega-index-map] prompt section skipped: " + (e && e.message ? e.message : e));
    }
  } else {
    try {
      fs.mkdirSync(libraryDir(), { recursive: true });
      fs.writeFileSync(path.join(libraryDir(), "prompt-section.json"), JSON.stringify({ registered: false, reason: "systemPrompt service unavailable or promptSection:false", at: new Date().toISOString() }) + "\n", "utf8");
    } catch { /* same */ }
    if (ctx.logger && typeof ctx.logger.info === "function") {
      ctx.logger.info("[mega-index-map] prompt section not registered (systemPrompt service unavailable or promptSection:false)");
    }
  }

  registerTools(ctx, settings);

  // ---- library_index: rebuild the index, or reconcile it with a directory ----

// ---- library_index: the tool itself ----
// ---------- Directory reconciliation: disk reality against the Library ----------


  // ---- Optional: the Library-first notice, prepended to a session's first user message ----
  // Off by default, on purpose. The tool descriptions already carry the "come here first" wording, and
  // those are in context for free; a per-session injection is the sledgehammer for a host that keeps
  // reaching for the filesystem anyway. Turn it on with config injectPrompt:true, and replace the
  // wording wholesale by writing $DSH_HOME/mega-index-prompt.md.
  if (settings.injectPrompt === true && typeof ctx.on === "function") {
    let override = null;
    try {
      const file = libraryPromptFile();
      if (fs.existsSync(file)) override = String(fs.readFileSync(file, "utf8")).trim() || null;
    } catch { override = null; }
    const injected = new Set();
    try {
      ctx.on("agent/pre-step", async (payload, next) => {
        let decision = null;
        try {
          decision = await next();
          if (!decision || decision.kind !== "enter" || !Array.isArray(decision.messages) || decision.messages.length === 0) return decision;
          if (payload && payload.signal && payload.signal.aborted) return decision;
          const session = payload && payload.agent && payload.agent.session;
          if (session && session.header && session.header.origin === "subagent") return decision;
          const sid = (session && session.id) || "unknown";
          if (injected.has(sid)) return decision;
          const userMessages = decision.messages.filter((m) => m && m.source && m.source.kind === "user" && durableMessage(m));
          if (userMessages.length === 0) return decision;
          let seenUserEvents = 0;
          for (const e of (session && session.events) || []) if (e && e.type === "user/message") seenUserEvents++;
          if (seenUserEvents > 0) return decision;
          injected.add(sid);
          const text = override || buildLibraryPrompt();
          const first = userMessages[0];
          const messages = decision.messages.map((m) => (m === first ? { ...m, content: [{ type: "text", text }, ...(m.content || [])] } : m));
          if (ctx.logger && typeof ctx.logger.info === "function") {
            ctx.logger.info(`[mega-index-map] library-first notice injected into session ${sid} (${text.length} chars)`);
          }
          return { ...decision, messages };
        } catch (e) {
          if (ctx.logger && typeof ctx.logger.warn === "function") {
            ctx.logger.warn(`[mega-index-map] notice injection skipped: ${e && e.message ? e.message : e}`);
          }
          return decision;
        }
      });
    } catch (e) {
      if (ctx.logger && typeof ctx.logger.warn === "function") ctx.logger.warn(`[mega-index-map] could not register the notice hook: ${e && e.message ? e.message : e}`);
    }
  }


}


export { name, inject, apply, semanticsFindings };
