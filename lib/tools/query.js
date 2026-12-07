  // ---- library_query: search the Library (index/use/research/learn) ----
//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { defineTool } from "@deepseek-ai/dsh-tools";
import { loadIndex } from "../library.js";
import { OBJ_TYPES } from "../objects.js";
import path from "node:path";

export function create(ctx, settings) {
  return defineTool({
    name: "library_query",
    description:
      "Ask the Library before researching anything again: what was recorded about a tool, a file, a service, a workspace, an environment fact or an earlier decision, across this machine's workspaces. Reach for this first whenever a task mentions something that may already exist - a path, a port, an endpoint, a toolchain, work from a previous session - instead of walking the filesystem or the other workspaces to find it. Searches name/description/summary/source by keyword, with type and tag filters and cursor pagination.",
    parameters: {
      query: { type: "string", description: "Free-text keyword" },
      type: { type: "string", description: "Filter by type: tool|plugin|env|file|product|knowledge|persona|image|document|table|audio|work_record|log|workspace|reference|other" },
      tags: {
        type: "array",
        items: { type: "string" },
        description: "Filter by tags",
      },
      limit: { type: "number", description: "Max results, default 20, max 100" },
      cursor: { type: "string", description: "Pagination cursor (pass previous nextCursor)" },
      pageSize: { type: "number", description: "Page size per page (defaults to limit)" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          count: { type: "number" },
          nextCursor: { type: "string" },
          results: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: true,
            },
          },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      if (args.type && !OBJ_TYPES.has(args.type)) {
        throw new Error(`library_query: invalid type "${args.type}", allowed: ${[...OBJ_TYPES].join(", ")}`);
      }
      const index = loadIndex();
      const q = (args.query || "").toLowerCase().trim();
      const limit = Math.min(Math.max(args.limit || 20, 1), 100);
      let results = index.objects;
      if (args.type && OBJ_TYPES.has(args.type)) {
        results = results.filter((o) => o.type === args.type);
      }
      if (Array.isArray(args.tags) && args.tags.length) {
        const tags = args.tags.map((t) => String(t).toLowerCase());
        results = results.filter((o) => tags.every((t) => (o.tags || []).some((x) => String(x).toLowerCase() === t)));
      }
      // A multi-word query means "find these things", not "find this exact phrase".
      //
      // This used to test `haystack.includes(q)` against the whole query string, so one word worked and
      // several words could never match anything. It failed *silently*: `count: 0` reads as "nothing is
      // recorded", which is indistinguishable from the truth. Measured on this machine - a topic
      // recorded minutes earlier returned 0 through a five-word query and 7 through one of its words.
      //
      // So terms are matched individually and results are ranked by how many terms they cover. A
      // one-term query is byte-for-byte the old behaviour. Splitting is Unicode-aware: a CJK query has
      // no spaces, so an ASCII-only splitter would shred it into empty pieces.
      const terms = q.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
      const haystack = (o) =>
        [o.name, o.description, o.summary, o.source, o.path, (o.tags || []).join(" ")]
          .join(" ")
          .toLowerCase();
      let relevance = null;
      if (terms.length <= 1) {
        results = results.filter((o) => haystack(o).includes(q));
      } else {
        const ranked = [];
        for (const o of results) {
          const h = haystack(o);
          let covered = 0;
          for (const t of terms) if (h.includes(t)) covered += 1;
          if (covered > 0) ranked.push({ o, covered });
        }
        // Ties keep their Library order, which is stable across calls.
        ranked.sort((a, b) => b.covered - a.covered);
        results = ranked.map((x) => x.o);
        relevance = new Map(results.map((o, i) => [o.id, i]));
      }
      // Sensitive objects expose only metadata (sensitive:true + public fields); no auto-decrypt
      // and no leaking of the __content cipher block.
      const safeAll = results
        .map((o) => {
          if (o.sensitive || o.sens === 1) {
            return { id: o.id, type: o.type, name: o.name, source: o.source, sensitive: true, createdAt: o.createdAt };
          }
          const { __content, ...rest } = o;
          return rest;
        })
        .sort((a, b) => {
          // When the query ranked by term coverage, that order wins: a ranking the next line reverses
          // is not a ranking. Otherwise the historical newest-first order is unchanged.
          if (relevance) {
            const ra = relevance.get(a.id);
            const rb = relevance.get(b.id);
            if (ra !== rb) return (ra || 0) - (rb || 0);
          }
          return String(b.createdAt).localeCompare(String(a.createdAt));
        });
      // Pagination cursor: stable-sorted safeAll, offset anchored by "items already fetched".
      // "" - never null - on the last page: the declared output schema types this field as a
      // string, and the harness refuses the entire call when a declared string arrives as null,
      // which made every single-page (i.e. narrow) query fail. "" stays falsy for callers.
      const pageSize = Math.min(Math.max(args.pageSize || limit, 1), 100);
      const offset = args.cursor ? parseInt(args.cursor, 10) || 0 : 0;
      const page = safeAll.slice(offset, offset + pageSize);
      const nextCursor = offset + pageSize < safeAll.length ? String(offset + pageSize) : "";
      return { count: safeAll.length, nextCursor, results: page };
    },
  });
}
