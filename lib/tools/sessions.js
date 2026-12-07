  // ---- library_sessions: read DSH's own conversation store, locally ----
  // The host writes every session to $DSH_HOME/sessions as one zstd frame per record; this decodes that
  // (and exported ZIP archives) so past conversations can be listed, read, tailed, searched and recorded.
  // Transcript text is only returned when a caller asks for it, and every op is bounded by default.
//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { semanticsFindings } from "../audit.js";
import { clampInt } from "../values.js";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { appendLog, miningProgressFile } from "../library.js";
import { readMiningState, runSessionMining, timezoneInfo } from "../mining.js";
import { OBJ_TYPES, commitRecord, makeId } from "../objects.js";
import { zipEntryNames } from "../binary.js";
import { SESSION_ARCHIVE_MEMBER_RE, ZSTD_AVAILABLE, decodeSessionBuffer, dshSessionsDir, listSessionSources, readSessionBuffer, resolveSessionTarget, sessionHeader, sessionRecordText, sessionTitle, zipReadEntry, zstdFrameOffsets } from "../sessions.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";

export function create(ctx, settings) {
  // Same reading the entry point uses: a trimmed string from the plugin settings, or nothing.
  const sessionLoaderDir = typeof settings.sessionLoaderDir === "string" ? settings.sessionLoaderDir.trim() : "";
  return defineTool({
    name: "library_sessions",
    description:
      "op=semantics checks the store against the rules the host enforces on it, using the host's own loader, and is read-only: it reports a missing or retired producer source, a role that disagrees with its event type, a missing role or id, content that is not an array, and a message id delivered twice (what a hook returning the transcript it observed looks like). Read this machine's own DSH sessions - the conversation store under $DSH_HOME/sessions, plus any exported session-log ZIP archives found there (DSH's own archive format: session*.jsonl at the root, subagents/<id>/..., attachments under media/ and files/). Use it to find what a past session decided, to resume where one left off, or to record a session into the Library. op=list enumerates sessions and archive members without reading transcripts (header and title only); op=read returns a structural summary unless content:true asks for the text (bounded); op=tail decodes only the last frames; op=search scans frames for a phrase and returns snippets; op=record writes a session into the Library as a log object (the sensitive-content rule still applies). Sessions are stored as one zstd frame per record, so frames are located by the zstd magic and decoded one at a time - a torn tail is counted, never guessed. Timestamps are UTC ISO-8601 and every response carries `timezone` (the host's UTC offset, its zone name and the current local time), so a local clock can be read straight off a report. op=bootstrap runs (or resumes) the first-run pass over the whole history, which mines what a Library actually indexes - tools that resolve on this machine, paths that exist, local endpoints, environment variables that are set, file formats this library does not know yet - replacing its own earlier rows rather than piling up; op=status reports that pass, step by step. Everything is a local read: nothing is uploaded, and no file is modified.",
    parameters: {
      op: { type: "string", description: "list (default) | read | tail | search | record | bootstrap | status | semantics" },
      target: { type: "string", description: "read/tail/record: a session file or directory, a ZIP archive, \"<zip>#<member>\", or a fragment of a session id" },
      dir: { type: "string", description: "list/search: directory to walk; default $DSH_HOME/sessions" },
      query: { type: "string", description: "search: the phrase to look for (case-insensitive)" },
      content: { type: "boolean", description: "read/record: include the actual message text, not only the structure; default false" },
      maxFiles: { type: "number", description: "list/search: how many sessions to look at; default 200 (list) / 40 (search), max 4000" },
      maxRecords: { type: "number", description: "read/tail: record ceiling; default 2000 (read) / 200 (tail), max 200000" },
      maxChars: { type: "number", description: "read/record: character ceiling for returned or recorded text; default 20000 (read) / 4000 (record), max 400000" },
      maxHits: { type: "number", description: "search: how many matches to return; default 40, max 500" },
      frames: { type: "number", description: "tail: how many trailing frames to decode; default 40, max 2000" },
      titles: { type: "boolean", description: "list: also read each session's title from its first frames; default true" },
      type: { type: "string", description: "record: object type for the recorded session; default log" },
      budgetMs: { type: "number", description: "bootstrap: time budget for the pass; default 300000, max 3600000" },
      maxSessions: { type: "number", description: "bootstrap: read at most this many sessions this run; default 0 (all pending)" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          op: { type: "string" },
          dir: { type: "string" },
          store: { type: "string" },
          sessions: { type: "number" },
          archives: { type: "number" },
          entries: { type: "array", items: { type: "object", additionalProperties: true } },
          target: { type: "string" },
          frames: { type: "number" },
          failed: { type: "number" },
          records: { type: "number" },
          truncated: { type: "boolean" },
          header: { type: "object", additionalProperties: true },
          title: { type: "string" },
          types: { type: "array", items: { type: "object", additionalProperties: true } },
          timeRange: { type: "object", additionalProperties: true },
          messages: { type: "array", items: { type: "object", additionalProperties: true } },
          query: { type: "string", description: "search: the phrase this result answers" },
          startedAt: { type: "string", description: "bootstrap: when the pass being reported started" },
          updatedAt: { type: "string", description: "bootstrap: when the marker was last written" },
          finishedAt: { oneOf: [{ type: "string" }, { type: "null" }], description: "bootstrap: when the pass finished, or null while it is still running" },
          currentFile: { oneOf: [{ type: "string" }, { type: "null" }], description: "bootstrap: the session file being read, or null between files" },
          budgetMs: { type: "number", description: "bootstrap: the time budget this pass was given" },
          hits: { type: "array", items: { type: "object", additionalProperties: true } },
          scanned: { type: "object", additionalProperties: true },
          recorded: { type: "object", additionalProperties: true },
          note: { type: "string" },
          phase: { type: "string" },
          timezone: { type: "object", additionalProperties: true },
          state: { type: "object", additionalProperties: true },
          marker: { type: "object", additionalProperties: true },
          progress: { type: "string" },
          sessionsTotal: { type: "number" },
          sessionsDone: { type: "number" },
          searched: { type: "number" },
          found: { type: "number" },
          added: { type: "number" },
          updated: { type: "number" },
          encrypted: { type: "number" },
          tookMs: { type: "number" },
          done: { type: "boolean" },
          unreadable: { type: "number", description: "bootstrap: session files that could not be opened at all, which the next pass retries (damage inside a file it did open is counted in `failed` and is not retried)" },
          loader: { type: "string", description: "semantics: real when the host's own loader answered, own when only the built-in decoder could be reached" },
          clean: { type: "boolean", description: "semantics: true when nothing in the store breaks a rule the host enforces" },
          nodes: { type: "number", description: "semantics: model-visible surface nodes examined" },
          derived: { type: "number", description: "semantics: messages derived from those nodes" },
          findings: { type: "object", additionalProperties: true },
          samples: { type: "object", additionalProperties: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const op = String((args && args.op) || "list").toLowerCase();
      const store = dshSessionsDir();
      // A runtime fact, stated up front: without a zstd decoder every frame would look unreadable, and a
      // silent zero would read as "no such session" rather than "this runtime cannot decode it".
      if (!ZSTD_AVAILABLE) {
        return { ok: false, op, store, note: "this runtime has no zstd decoder (node:zlib.zstdDecompressSync needs Node v23.8+, or v22.15+), and DSH writes its sessions compressed - the session store cannot be read here" };
      }

      // semantics: what a session log is allowed to contain, read the way the host reads it.
      //
      // Why this is not "parse the JSON and look at it": the host enforces these rules at append time and
      // again when a session is opened, and a violation is not a cosmetic problem - the session stops
      // opening, or the provider rejects the whole request ("format v4 message requires a producer-owned
      // source kind", 'session event at seq N message must have role "user"', "tool result has no matching
      // call"). A checker that trusts its own decoder would be marking its own homework, so this reaches for
      // the loader the host uses (dsh-session-persistence-jsonl + dsh-session's foldSurface/deriveEventMessage)
      // and says plainly which of the two answered. Read-only: nothing here writes, and the repairs stay with
      // the scripts that were verified for them.
      if (op === "semantics") {
        const root = String(args.dir || store);
        const budgetMs = clampInt(args.budgetMs, 60000, 500, 1800000);
        const maxSessions = clampInt(args.maxSessions, 0, 0, 100000);
        const started = Date.now();

        // What a session log is allowed to contain, as one pure function over its events and surface nodes.
//
// The host enforces these rules at append time and again on open, and a violation is not cosmetic: the
// session stops opening, or the provider rejects the request ("format v4 message requires a producer-owned
// source kind", 'session event at seq N message must have role "user"'). Keeping the rules here - rather
// than inline in the op - is what lets the self-check hold them with synthetic events: the host's own
// persistence loader refuses to list a synthetic store, so a check that could only run through the loader
// would be untestable on any machine but this one.
// The five event types whose role is fixed, plus what each finding means. ROLE_BY_TYPE mirrors the
        // host's own mapping: an event type that carries a message promises which role that message has.
        const ROLE_BY_TYPE = { "system/message": "system", "developer/message": "developer", "user/message": "user", "assistant/message": "assistant", "tool/result": "tool" };
        let findings = { source: 0, role: 0, mismatch: 0, id: 0, content: 0, repeat: 0, openFailed: 0 };
        let samples = { source: [], role: [], mismatch: [], id: [], content: [], repeat: [], openFailed: [] };

        let loader = "own";
        let snapshots = [];
        let readOne = null;

        // The host's own loader, if this runtime can reach it. Reaching it is the point; not reaching it is a
        // different answer, not a failure, and the report names which one it is.
        // How to reach the host's loader, in order: config, then the SDK directory derived from the peer this
        // plugin already resolves (dsh-tools sits in the same @deepseek-ai directory as dsh-session), then the
        // bare specifiers. Deriving it from our own peer keeps machine layout out of the source: no absolute
        // path is written down anywhere, and a host that moves its SDK still answers.
        const loaderDir = (() => {
          if (sessionLoaderDir) return sessionLoaderDir;
          try {
            const resolved = typeof import.meta.resolve === "function" ? import.meta.resolve("@deepseek-ai/dsh-tools") : "";
            // .../@deepseek-ai/<pkg>/lib/index.js -> the @deepseek-ai directory three levels up.
            if (resolved) return path.dirname(path.dirname(path.dirname(fileURLToPath(resolved))));
          } catch {
            /* no peer to derive from; the bare specifiers are still worth trying */
          }
          return "";
        })();
        const byDir = (pkg) => (loaderDir ? pathToFileURL(path.join(loaderDir, pkg, "lib", "index.js")).href : null);
        const load = (pkg, specifier) => import(byDir(pkg) || specifier);
        try {
          const [persistenceModule, sessionModule, cordisModule] = await Promise.all([
            load("dsh-session-persistence-jsonl", "@deepseek-ai/dsh-session-persistence-jsonl"),
            load("dsh-session", "@deepseek-ai/dsh-session"),
            load("cordis", "cordis"),
          ]);
          const JsonlPersistence = persistenceModule.default || persistenceModule.JsonlPersistence;
          const Context = cordisModule.Context || (cordisModule.default && cordisModule.default.Context);
          const persistence = new JsonlPersistence(new Context(), { root, compression: "zstd" });
          const foldSurface = sessionModule.foldSurface;
          const deriveEventMessage = sessionModule.deriveEventMessage;
          snapshots = await persistence.list();
          // One session, straight from the loader, returning its events and the fold the host would build.
          readOne = async (id) => {
            const stored = await persistence.requireStoredLog(id);
            const events = stored.events || [];
            const fold = foldSurface(events);
            return { events, fold, deriveEventMessage };
          };
          loader = "real";
        } catch (error) {
          loader = "own";
          snapshots = [];
        }

        let loaded = 0;
        let nodes = 0;
        let derived = 0;
        let examined = 0;
        const failed = [];

        if (loader === "real") {
          for (const snap of snapshots) {
            if (maxSessions > 0 && examined >= maxSessions) break;
            if (Date.now() - started > budgetMs) break;
            examined += 1;
            const id = (snap && snap.header && snap.header.id) || (snap && snap.id) || "(unknown)";
            try {
              const { events, fold, deriveEventMessage } = await readOne(id);
              // The rules themselves live in one pure function, so they can be held by checks with synthetic
              // events - the host's loader refuses to list a synthetic store, which is exactly why the rules
              // must not be testable only through it.
              const verdict = semanticsFindings({
                events,
                nodes: fold.nodes || [],
                projectedMessages: fold.projectedMessages,
                deriveEventMessage,
                session: id,
              });
              nodes += verdict.nodes;
              derived += verdict.derived;
              for (const key of Object.keys(findings)) findings[key] += verdict.findings[key] || 0;
              for (const key of Object.keys(samples)) {
                for (const entry of verdict.samples[key] || []) {
                  if (samples[key].length < 5) samples[key].push(entry);
                }
              }
              loaded += 1;
            } catch (error) {
              findings.openFailed += 1;
              failed.push({ id: String(id).slice(0, 60), reason: String((error && error.message) || error).split("\n")[0].slice(0, 200) });
              // Inline rather than through a helper: this line used to call an `addSample` that was never
              // defined anywhere, so the catch path threw instead of recording what it had just caught -
              // the one place where a failure would have become invisible.
              if (samples.openFailed.length < 5) samples.openFailed.push({ session: String(id).slice(0, 40), reason: String((error && error.message) || error).split("\n")[0].slice(0, 140) });
            }
          }
        }

        const total = Object.values(findings).reduce((a, b) => a + b, 0);
        // "Clean" has to mean "looked at everything and found nothing". Zero sessions examined is neither:
        // a store root holds one directory per workspace, and pointing this op at a single session directory
        // (or at an empty one) lists nothing - which an earlier version reported as clean, the exact kind of
        // number that reads as a pass while nothing was checked.
        const clean = loader === "real" && examined > 0 && total === 0 && failed.length === 0;
        return {
          ok: true,
          op,
          dir: root,
          loader,
          sessions: loader === "real" ? snapshots.length : 0,
          sessionsTotal: loader === "real" ? snapshots.length : 0,
          sessionsDone: loaded,
          nodes,
          derived,
          clean,
          findings,
          samples,
          failed: failed.length,
          budgetMs,
          tookMs: Date.now() - started,
          note: loader === "real"
            ? (examined === 0
              ? `no session was found under ${root}: a store root holds one directory per workspace, and each of those holds the session directories. Nothing was examined, so this is not a verdict.`
              : `${loaded} of ${examined} session(s) opened through the host's own loader: ${nodes} surface node(s), ${derived} derived message(s), ${total} finding(s). ${clean ? "Nothing here breaks a rule the host enforces." : "Each finding is a message the host would refuse at append time or on open - a missing or retired source kind, a role that disagrees with its event type, a missing role or id, content that is not an array - or a message id delivered twice, which is what a hook returning the transcript it observed leaves behind."}`)
            : `the host's own loader could not be reached from this runtime, so nothing was checked: measuring the store with a different reader would be marking our own homework. Run it where @deepseek-ai/dsh-session-persistence-jsonl and dsh-session resolve (inside the host), or use the store's acceptance script (verify-sessions-load.mjs, in this machine's shared scripts directory).`,
        };
      }

      // status: what the first-run pass has done so far, straight from its own state file.
      if (op === "status") {
        const state = readMiningState();
        const last = state && state.last ? state.last : state;
        return {
          ok: true, op, store,
          timezone: timezoneInfo(),
          state: last || { phase: "never-run" },
          marker: state ? { sessionsRemembered: Object.keys(state.seen || {}).length, sessionsMinedInTotal: state.done || 0 } : null,
          progress: miningProgressFile(),
          note: last
            ? `bootstrap phase "${last.phase}"${last.sessionsDone !== undefined ? `, ${last.sessionsDone}/${last.sessionsTotal} session(s)` : ""}${last.note ? ` - ${last.note}` : ""}; step-by-step lines are in ${miningProgressFile()}`
            : "the first-run pass has never run here",
        };
      }

      // bootstrap: run (or resume) the pass now. Blocking for this call, and safe to call again.
      if (op === "bootstrap") {
        const report = await runSessionMining({
          budgetMs: clampInt(args.budgetMs, 300000, 1000, 3600000),
          maxSessions: clampInt(args.maxSessions, 0, 0, 100000),
          dir: args.dir ? path.resolve(String(args.dir)) : store,
          log: ctx.logger,
        });
        return { ok: report.phase !== "failed", op, store, timezone: timezoneInfo(), ...report };
      }
      if (op !== "read" && op !== "tail" && op !== "record" && !fs.existsSync(store) && !args.dir) {
        return { ok: false, op, store, note: `no session store at ${store} - this host has no sessions directory, or DSH_HOME points elsewhere` };
      }

      if (op === "list") {
        const dir = path.resolve(args.dir ? String(args.dir) : store);
        if (!fs.existsSync(dir)) return { ok: false, op, dir, note: `not a directory: ${dir}` };
        const maxFiles = clampInt(args.maxFiles, 200, 1, 4000);
        const wantTitles = args.titles !== false;
        const { live, archives } = listSessionSources(dir, maxFiles);
        const entries = [];
        for (const file of live.slice(0, maxFiles)) {
          let st = null;
          try { st = fs.statSync(file); } catch { continue; }
          const head = fs.openSync(file, "r");
          let buf = null;
          try {
            const want = Math.min(st.size, 262144);
            buf = Buffer.alloc(want);
            const got = fs.readSync(head, buf, 0, want, 0);
            buf = buf.subarray(0, got);
          } catch { buf = null; } finally { fs.closeSync(head); }
          let header = {};
          let title = "";
          let frames = 0;
          let failed = 0;
          if (buf) {
            const decoded = decodeSessionBuffer(buf, { maxRecords: wantTitles ? 4000 : 1, maxChars: 4 * 1024 * 1024, tolerateCutTail: st.size > buf.length });
            frames = decoded.frames;
            failed = decoded.failed;
            const first = decoded.records.find((r) => r && r.type === "session");
            if (first) header = sessionHeader(first);
            if (wantTitles) title = sessionTitle(decoded.records);
          }
          entries.push({
            kind: "session",
            id: header.id || path.basename(path.dirname(file)),
            workspace: path.basename(path.dirname(path.dirname(file))),
            path: file,
            bytes: st.size,
            modifiedAt: new Date(st.mtimeMs).toISOString(),
            createdAt: header.createdAt || null,
            cwd: header.cwd || null,
            formatVersion: header.version === undefined ? null : header.version,
            agentPreset: header.agentPreset || null,
            frames,
            framesUnreadable: failed,
            title: title || null,
          });
        }
        for (const zip of archives.slice(0, maxFiles)) {
          let members = [];
          let st = null;
          try { st = fs.statSync(zip); members = zipEntryNames(fs.readFileSync(zip, null), 2000); } catch { members = []; }
          const logs = members.filter((m) => SESSION_ARCHIVE_MEMBER_RE.test(m));
          entries.push({
            kind: "archive",
            id: path.basename(zip).replace(/\.zip$/i, ""),
            path: zip,
            bytes: st ? st.size : null,
            modifiedAt: st ? new Date(st.mtimeMs).toISOString() : null,
            sessionLogs: logs,
            members: members.length,
            attachments: members.filter((m) => /^(media|files)\//.test(m)).length,
          });
        }
        appendLog({ op: "sessions-list", type: null, name: dir, source: dir, disposition: null, detail: `${live.length} session(s), ${archives.length} archive(s)` });
        return {
          ok: true, op, dir, store, timezone: timezoneInfo(), sessions: live.length, archives: archives.length, entries,
          note: `${live.length} session file(s) and ${archives.length} exported archive(s) under ${dir}${live.length > maxFiles || archives.length > maxFiles ? " (ceiling reached)" : ""}. Titles come from each session's own session/title record; nothing was decompressed beyond the head of each file.`,
        };
      }

      if (op === "read" || op === "tail" || op === "record") {
        const resolved = resolveSessionTarget(args.target);
        if (!resolved) return { ok: false, op, target: String(args.target || ""), note: "no such session: pass a session file, a session directory, a ZIP, \"<zip>#<member>\" or an id fragment" };
        if (resolved.kind === "archive") {
          const members = zipEntryNames(fs.readFileSync(resolved.path, null), 2000).filter((m) => SESSION_ARCHIVE_MEMBER_RE.test(m));
          return { ok: false, op, target: resolved.path, note: `that archive holds ${members.length} session log(s); name one as "<zip>#<member>"`, scanned: { members: members.slice(0, 20) } };
        }
        const { buf, member } = readSessionBuffer(resolved);
        const isTail = op === "tail";
        const maxRecords = clampInt(args.maxRecords, isTail ? 200 : 2000, 1, 200000);
        const maxChars = clampInt(args.maxChars, op === "record" ? 4000 : 20000, 1, 400000);
        const frames = clampInt(args.frames, 40, 1, 2000);
        const decoded = decodeSessionBuffer(buf, isTail ? { lastFrames: frames, maxRecords, maxChars: maxChars * 4 } : { maxRecords, maxChars: maxChars * 4 });
        const header = sessionHeader(decoded.records.find((r) => r && r.type === "session"));
        const title = sessionTitle(decoded.records);
        const histogram = new Map();
        for (const r of decoded.records) {
          const t = String((r && r.type) || "(none)");
          histogram.set(t, (histogram.get(t) || 0) + 1);
        }
        const times = decoded.records.map((r) => (r && typeof r.time === "number" ? r.time : null)).filter((t) => t !== null);
        const wantContent = args.content === true;
        const messages = [];
        let chars = 0;
        if (wantContent) {
          for (const r of decoded.records) {
            const t = String((r && r.type) || "");
            if (!/^(user\/message|system\/message|assistant\/message|agent\/inbox\/spliced|tool\/call|tool\/result)$/.test(t)) continue;
            const text = sessionRecordText(r);
            if (!text) continue;
            if (chars + text.length > maxChars) { messages.push({ seq: r.seq === undefined ? null : r.seq, type: t, text: `(${text.length} chars omitted - maxChars ${maxChars} reached)` }); break; }
            chars += text.length;
            messages.push({ seq: r.seq === undefined ? null : r.seq, type: t, text });
          }
        }
        const structure = {
          ok: true,
          timezone: timezoneInfo(),
          op,
          target: member ? `${resolved.path}#${member}` : resolved.path,
          frames: decoded.frames,
          failed: decoded.failed,
          records: decoded.records.length,
          truncated: decoded.truncated,
          header,
          title,
          types: [...histogram.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([type, count]) => ({ type, count })),
          timeRange: times.length ? { from: new Date(Math.min(...times)).toISOString(), to: new Date(Math.max(...times)).toISOString() } : {},
          messages,
        };
        if (op !== "record") {
          structure.note = `${decoded.frames} frame(s)${isTail ? ` (last ${frames})` : ""} decoded, ${decoded.records.length} record(s)${decoded.failed ? `, ${decoded.failed} frame(s) unreadable (a torn tail is the usual reason)` : ""}${wantContent ? "" : "; pass content:true for the message text"}.`;
          appendLog({ op: `sessions-${op}`, type: null, name: structure.target, source: "sessions", disposition: null, detail: `${decoded.records.length} record(s), content=${wantContent}` });
          return structure;
        }
        const type = args.type ? String(args.type) : "log";
        if (!OBJ_TYPES.has(type)) return { ok: false, op, note: `invalid type "${type}", allowed: ${[...OBJ_TYPES].join(", ")}` };
        const summaryLines = [
          `DSH session ${header.id || path.basename(path.dirname(resolved.path))}`,
          `records: ${decoded.records.length}, frames: ${decoded.frames}${decoded.failed ? `, unreadable frames: ${decoded.failed}` : ""}`,
          `types: ${structure.types.slice(0, 8).map((t) => `${t.type}=${t.count}`).join(" ")}`,
        ];
        if (structure.timeRange.from) summaryLines.push(`time: ${structure.timeRange.from} .. ${structure.timeRange.to}`);
        if (messages.length) summaryLines.push("", ...messages.map((m) => `[${m.type}] ${m.text}`));
        const obj = {
          id: makeId(type, "sessions", title || header.id || path.basename(resolved.path)),
          type,
          name: title || header.id || path.basename(path.dirname(resolved.path)),
          source: "sessions",
          path: member ? `${resolved.path}#${member}` : resolved.path,
          description: `DSH session recorded from library_sessions${header.cwd ? ` (cwd ${header.cwd})` : ""}`,
          tags: ["session", "dsh", ...(header.cwd ? [`ws:${path.basename(header.cwd)}`] : [])],
          summary: summaryLines.join("\n").slice(0, maxChars),
          createdAt: new Date().toISOString(),
        };
        const committed = commitRecord(obj, "confirm", `session recorded (${decoded.records.length} record(s), content=${wantContent})`);
        return {
          ok: true, op, timezone: timezoneInfo(), target: structure.target, frames: decoded.frames, failed: decoded.failed,
          records: decoded.records.length, truncated: decoded.truncated, header, title,
          types: structure.types, timeRange: structure.timeRange,
          recorded: { id: obj.id, type, name: obj.name, sensitive: !!committed.sensitive, content: wantContent, chars: summaryLines.join("\n").length },
          note: `recorded as ${type} "${obj.name}"${committed.sensitive ? " (sensitive content detected, stored encrypted)" : ""}${wantContent ? "" : "; pass content:true to include the message text"}.`,
        };
      }

      if (op === "search") {
        const query = String(args.query || "").trim();
        if (!query) return { ok: false, op, note: "search needs query=<phrase>" };
        const dir = path.resolve(args.dir ? String(args.dir) : store);
        const maxFiles = clampInt(args.maxFiles, 40, 1, 4000);
        const maxHits = clampInt(args.maxHits, 40, 1, 500);
        const { live, archives } = listSessionSources(dir, maxFiles);
        const needle = query.toLowerCase();
        const hits = [];
        let scannedFiles = 0;
        let scannedRecords = 0;
        let unreadable = 0;
        const scanText = (label, text) => {
          for (const line of text.split("\n")) {
            if (!line || hits.length >= maxHits) continue;
            if (!line.toLowerCase().includes(needle)) continue;
            let rec = null;
            try { rec = JSON.parse(line); } catch { rec = null; }
            const at = line.toLowerCase().indexOf(needle);
            const snippet = line.slice(Math.max(0, at - 80), Math.min(line.length, at + needle.length + 120)).replace(/\s+/g, " ");
            hits.push({ source: label, type: rec && rec.type ? rec.type : null, seq: rec && rec.seq !== undefined ? rec.seq : null, time: rec && typeof rec.time === "number" ? new Date(rec.time).toISOString() : null, snippet });
            if (hits.length >= maxHits) return;
          }
        };
        for (const file of live.slice(0, maxFiles)) {
          if (hits.length >= maxHits) break;
          let st = null;
          try { st = fs.statSync(file); } catch { continue; }
          if (st.size > 256 * 1024 * 1024) { unreadable++; continue; }
          scannedFiles++;
          let buf = null;
          try { buf = fs.readFileSync(file, null); } catch { unreadable++; continue; }
          const offsets = zstdFrameOffsets(buf);
          const total = offsets.length;
          for (let fi = 0; fi < total && hits.length < maxHits; fi++) {
            const start = offsets[fi];
            const end = fi + 1 < total ? offsets[fi + 1] : buf.length;
            let text = "";
            try { text = zstdDecompressSync(buf.subarray(start, end)).toString("utf8"); } catch { unreadable++; continue; }
            for (const line of text.split("\n")) if (line.trim()) scannedRecords++;
            scanText(path.relative(dir, file).replace(/\\/g, "/"), text);
          }
        }
        for (const zip of archives.slice(0, maxFiles)) {
          if (hits.length >= maxHits) break;
          let buf = null;
          try { buf = fs.readFileSync(zip, null); } catch { unreadable++; continue; }
          for (const name of zipEntryNames(buf, 500).filter((m) => SESSION_ARCHIVE_MEMBER_RE.test(m))) {
            if (hits.length >= maxHits) break;
            const entry = zipReadEntry(buf, name);
            if (!entry) continue;
            scannedFiles++;
            scanText(`${path.basename(zip)}#${name}`, entry.toString("utf8"));
          }
        }
        appendLog({ op: "sessions-search", type: null, name: query, source: "sessions", disposition: null, detail: `${hits.length} hit(s) across ${scannedFiles} file(s)` });
        return {
          ok: true, op, query, dir, timezone: timezoneInfo(), hits,
          scanned: { files: scannedFiles, records: scannedRecords, unreadableFramesOrFiles: unreadable, sessionsSeen: live.length, archivesSeen: archives.length },
          note: `${hits.length} hit(s) in ${scannedFiles} file(s)${hits.length >= maxHits ? " (maxHits reached)" : ""}; every frame of each file was decoded and discarded as it went, so nothing but the snippets above is held.`,
        };
      }

      return { ok: false, op, note: `unknown op "${op}": use list (default), read, tail, search or record` };
    },
  });
}
