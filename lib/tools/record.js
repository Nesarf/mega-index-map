//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { clampField } from "../values.js";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { appendLog, loadIndex } from "../library.js";
import { OBJ_TYPES, commitRecord, decryptSensitive, dispositionFor, fingerprint, makeId } from "../objects.js";
import { mediaFingerprint } from "../toolchain.js";
import path from "node:path";

export function create(ctx, settings) {
  return defineTool({
    name: "library_record",
    description:
      "Record a tool/file/env/product/knowledge/work record into the cross-workspace Library, so no later session has to look for it again. Use it whenever something reusable turns up - a tool or script found on this machine, a built artifact, an environment fact (endpoint, port, path), a research conclusion, a work record - and whenever a recorded object has changed (the same key is fingerprinted, so the change is routed, and the newest version supersedes the older one). One object per call; type and source are required.",
    parameters: {
      type: {
        type: "string",
        required: true,
        description: "Object type: tool|plugin|env|file|product|knowledge|persona|image|document|table|audio|work_record|log|workspace|reference|other",
      },
      name: { type: "string", required: true, description: "Object name" },
      source: { type: "string", required: true, description: "Source workspace/directory" },
      path: { type: "string", description: "Absolute path of the object, or an address for env/port" },
      description: { type: "string", description: "One-line purpose/description" },
      tags: {
        type: "array",
        items: { type: "string" },
        description: "Filter/retrieval tags",
      },
      summary: { type: "string", description: "Extra structured summary (may be multiline)" },
      links: {
        type: "array",
        items: { type: "string" },
        description: "Associate related objects: ids or 'type:name:source' keys",
      },
      confirm: {
        type: "boolean",
        description:
          "Confirm a change to an immutable-class object (knowledge/reference and the rest of the confirm list), which is otherwise refused. Requires reason; the confirmation is written to the append-only log.",
      },
      reason: {
        type: "string",
        description:
          "What the user decided and why. Required with confirm=true, and recorded in the log as the trace of who allowed the change.",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          ok: { type: "boolean" },
          count: { type: "number" },
          changed: { type: "boolean" },
          disposition: { type: "string" },
          sensitive: { type: "boolean" },
          message: { type: "string" },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
    },
    async execute(args) {
      if (!OBJ_TYPES.has(args.type)) {
        throw new Error(`library_record: invalid type "${args.type}", allowed: ${[...OBJ_TYPES].join(", ")}`);
      }
      if (!args.name || !args.source) {
        throw new Error("library_record: name and source are required");
      }
      const index = loadIndex();
      const name = clampField(args.name, "name");
      const source = clampField(args.source, "source");
      const path = clampField(args.path || "", "path");
      const description = clampField(args.description || "", "description");
      const tags = (args.tags || []).filter((t) => typeof t === "string");
      const summary = clampField(args.summary || "", "summary");
      const related = (args.links || []).filter((l) => typeof l === "string");

      // Change detection: find the same-key existing object (type+name+source). A sensitive
      // object is stored as an encrypted meta, so decrypt it before fingerprinting, otherwise
      // comparison would be wrong (sensitive objects would be repeatedly misjudged as changed).
      const rawExisting = index.objects.find(
        (o) => o.type === args.type && o.name === name && o.source === source
      );
      const existing = rawExisting && rawExisting.__content
        ? decryptSensitive(rawExisting.__content)
        : rawExisting;
      const newFp = fingerprint({ path, description, summary, tags, related });
      const disposition = dispositionFor(args.type);

      if (existing && fingerprint(existing) !== newFp) {
        // Content changed -> route by type.
        if (disposition === "verify") {
          // Auto-verifiable (tool/plugin/env): record the change, notify DSH to check and report to the user.
          const obj = {
            id: makeId(args.type, source, name),
            type: args.type,
            name,
            source,
            path,
            description,
            tags,
            summary,
            related,
            createdAt: new Date().toISOString(),
            changedAt: new Date().toISOString(),
          };
          const committed = commitRecord(obj, disposition, "content changed, recorded and notify DSH to check");
          return {
            id: obj.id,
            ok: true,
            count: committed.count,
            changed: true,
            disposition: "verify",
            message: `"${name}" differs from the last indexed result; a new version was recorded${committed.sensitive ? " (sensitive content detected, stored encrypted)" : ""}. Please have DSH check the object's actual state (path/service/version consistency) and report the result to the user.`,
          };
        }
        // Immutable-file class: do not auto-overwrite; force user confirmation.
        // (1) Media evidence: for media-type immutable files, probe metadata via silent
        // ffprobe/MediaInfo and attach the evidence for the user to judge.
        const MEDIA_TYPES = new Set(["image", "audio", "video", "document", "file"]);
        let mediaNote = "";
        if (MEDIA_TYPES.has(args.type) && path) {
          const mf = await mediaFingerprint(path);
          if (mf.ok) mediaNote = `\nMedia evidence: ${mf.detail}`;
          else mediaNote = `\nMedia evidence: unavailable (${mf.detail})`;
        }
        // (2) The confirmation route. This guard exists so that a knowledge record cannot be *silently*
        // rewritten, not so that a wrongly recorded one can never be repaired - and a record can be
        // wrong for a reason that has nothing to do with its author, as happened when a rule for
        // sensitive content matched the ordinary word for a token and encrypted two harmless records.
        // A caller that has asked the user and been told to proceed passes confirm=true with reason,
        // and the change is written with the explanation in the append-only log. Without a reason it is
        // refused, because a confirmation that leaves no trace is indistinguishable from the silent
        // overwrite this guard was built to prevent.
        if (args.confirm === true) {
          if (!args.reason || !String(args.reason).trim()) {
            throw new Error(
              "library_record: confirm=true requires reason (what the user decided, and why) - an unexplained confirmation is not a trace",
            );
          }
          const confirmed = {
            id: makeId(args.type, source, name),
            type: args.type,
            name,
            source,
            path,
            description,
            tags,
            summary,
            related,
            createdAt: new Date().toISOString(),
            changedAt: new Date().toISOString(),
          };
          const committed = commitRecord(confirmed, disposition, "content changed, confirmed by the user");
          appendLog({
            op: "record-confirm",
            type: args.type,
            name,
            source,
            disposition,
            detail: `user confirmed the change: ${String(args.reason).trim().slice(0, 300)}${mediaNote ? ` (with media evidence)` : ""}`,
          });
          return {
            id: confirmed.id,
            ok: true,
            count: committed.count,
            changed: true,
            disposition,
            sensitive: committed.sensitive,
            message: `"${name}" changed and was recorded with the user's confirmation; the explanation is in the log as record-confirm. Run library_index to let the newest version supersede the one it replaces.`,
          };
        }
        appendLog({ op: "record", type: args.type, name, source, disposition, detail: "content changed, awaiting user confirmation" + (mediaNote ? " (with media evidence)" : "") });
        return {
          id: existing.id,
          ok: false,
          count: index.objects.length,
          changed: true,
          disposition: "confirm",
          message: `"${name}" differs from the last indexed result (immutable-file class). Not auto-overwriting; the user must confirm the change or explain it before it is written/discarded.${mediaNote}Ask the user, then call again with confirm=true and reason="<what they decided>". Report the judgment to the user.`,
        };
      }

      // Unchanged or first record.
      if (existing) {
        // Already exists and unchanged -> do not rewrite or duplicate; just return.
        appendLog({ op: "record", type: args.type, name, source, disposition, detail: "unchanged (not re-recorded)" });
        return { id: existing.id, ok: true, count: index.objects.length, changed: false, disposition, sensitive: !!(rawExisting && rawExisting.__content) };
      }
      // First record: write.
      const obj = {
        id: makeId(args.type, source, name),
        type: args.type,
        name,
        source,
        path,
        description,
        tags,
        summary,
        related,
        createdAt: new Date().toISOString(),
      };
      const committed = commitRecord(obj, disposition, "first record");
      return { id: obj.id, ok: true, count: committed.count, changed: false, disposition, sensitive: committed.sensitive };
    },
  });
}
