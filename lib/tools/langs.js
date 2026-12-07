  // ---- library_langs: which languages this machine can build in, and what each is missing ----
  // The habit this exists to break is a specific one: an agent that knows JavaScript writes JavaScript
  // everywhere - not because it decided to, but because it never asked what else is here. The answer is
  // cheap (a few dozen PATH lookups) and it belongs before the first line of code, so the tool is built to
  // be called early and to say what is usable rather than to be exhaustive.
//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { defineTool } from "@deepseek-ai/dsh-tools";
import { LANGUAGE_CATALOG } from "../language-catalog.js";
import { scanLanguages } from "../languages.js";

export function create(ctx, settings) {
  return defineTool({
    name: "library_langs",
    description:
      "Before you write code in a language, ask this: which languages this machine can actually build in, and which piece of each is missing. A compiler with no build system is not a toolchain, and a language server on its own is installed far enough to confuse a search and not far enough to build with. The unit here is a language and the rows are its toolchain roles (compiler, interpreter, runtime, build, package, formatter, linter, LSP, debug, test), so the answer reads as 'Rust is ready, Go has a compiler but no module proxy, Zig is absent' rather than 'some binary exists'. Nothing is executed: each name is looked up on PATH and its existence checked, so a version appears only when the file name or folder already carries one. This tool exists to break one habit in particular - reaching for the language you already know without asking what else the machine has. Call it before choosing a language, not after. op=scan (default) checks the catalogue against PATH; op=list shows the catalogue without touching the disk; language=<id> asks about one; only=all includes the absent ones.",
    parameters: {
      op: { type: "string", description: "scan (default) | list" },
      language: { type: "string", description: "scan: check one language id (c, cpp, rust, python, java, csharp, javascript, ...)" },
      kind: { type: "string", description: "scan: filter by kind - compiled | vm | interpreted | transpiled | scripting | bytecode | hdl | gpu" },
      only: { type: "string", description: "scan: which rows to return - available (default) | ready | all" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" }, op: { type: "string" },
          catalogued: { type: "number" }, checked: { type: "number" },
          available: { type: "number" }, ready: { type: "number" },
          kinds: { type: "array", items: { type: "string" } },
          languages: { type: "array", items: { type: "object", additionalProperties: true } },
          summary: { type: "string" }, note: { type: "string" },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const op = String(args.op || "scan").toLowerCase();
      if (op === "list") {
        return {
          ok: true, op,
          catalogued: LANGUAGE_CATALOG.length,
          kinds: [...new Set(LANGUAGE_CATALOG.map((l) => l.kind))].sort(),
          languages: LANGUAGE_CATALOG.map((l) => ({ id: l.id, name: l.name, kind: l.kind, roles: l.tools.map((t) => (t.essential ? t.role + "*" : t.role)) })),
          note: "This is the catalogue, not this machine: op=scan resolves every essential role against PATH. A role marked with * is one the language needs in order to be usable rather than merely present.",
        };
      }
      const only = String(args.only || "available").toLowerCase();
      const wanted = args.language ? String(args.language).toLowerCase() : null;
      const wantedKind = args.kind ? String(args.kind).toLowerCase() : null;
      let rows = scanLanguages();
      if (wanted) rows = rows.filter((r) => r.id === wanted);
      if (wantedKind) rows = rows.filter((r) => r.kind === wantedKind);
      const present = rows.filter((r) => r.status !== "absent");
      const ready = rows.filter((r) => r.status === "ready");
      const shown = only === "all" ? rows : only === "ready" ? ready : present;
      return {
        ok: true, op: "scan",
        catalogued: LANGUAGE_CATALOG.length,
        checked: rows.length,
        available: present.length,
        ready: ready.length,
        languages: shown,
        summary: ready.length
          ? `${ready.length} of ${rows.length} checked language(s) are usable end to end here: ${ready.map((r) => r.name).join(", ")}.`
          : `none of the ${rows.length} checked language(s) is usable end to end on this machine.`,
        note: "Nothing was executed: every name was looked up on PATH and its existence checked, so a version appears only where the file name already carries one. only=all includes the absent ones; language=<id> narrows to one. If the language you were about to reach for is not here, that is the answer - pick one that is, or say plainly that this machine cannot build it.",
      };
    },
  });
}
