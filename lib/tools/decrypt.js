  // ---- library_decrypt: manually decrypt a sensitive object (never auto-decrypt) ----
//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { defineTool } from "@deepseek-ai/dsh-tools";
import { appendLog, loadIndex } from "../library.js";
import { decryptSensitive } from "../objects.js";

export function create(ctx, settings) {
  return defineTool({
    name: "library_decrypt",
    description:
      "Manually decrypt an encrypted-isolated sensitive object (sensitive:true). Call only when the user explicitly needs to read its content; never auto-decrypt in queries. Returns the decrypted object (or as-is if not sensitive).",
    parameters: {
      id: { type: "string", required: true, description: "Object id of a sensitive item (from library_query)" },
      reason: { type: "string", description: "why the body is being read; recorded in the append-only log. Keep it short and put no secrets in it - the reason is written in the clear" },
    },
    output: {
      schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, object: { type: "object", additionalProperties: true }, message: { type: "string" } } },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const index = loadIndex();
      const rec = index.objects.find((o) => o.id === args.id);
      if (!rec) throw new Error(`library_decrypt: object id "${args.id}" not found`);
      // A sensitive object is stored as {..., __content: cipherObj}; only decrypt if __content exists.
      if (rec.__content && rec.__content.sens === 1) {
        const plain = decryptSensitive(rec.__content);
        if (plain && plain.__decryptError) {
          appendLog({ op: "decrypt", type: null, name: null, source: null, disposition: null, detail: `decrypt failed id=${args.id}${args.reason ? ` - reason: ${String(args.reason).slice(0, 160)}` : ""}` });
          return { ok: false, object: null, message: "decrypt failed (key mismatch or corrupted data)" };
        }
        appendLog({ op: "decrypt", type: null, name: null, source: null, disposition: null, detail: `manual decrypt id=${args.id}${args.reason ? ` - reason: ${String(args.reason).slice(0, 160)}` : ""}` });
        return { ok: true, object: plain };
      }
      return { ok: true, object: rec };
    },
  });
}
