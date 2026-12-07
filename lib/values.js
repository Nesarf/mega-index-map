// Values the plugin is: its name, its version, and the clamps every tool schema uses.
//
// Extracted from index.js when the tools became modules of their own - a tool cannot import from the entry
// point without a cycle, and none of this has a dependency to speak of. The version is the one exception:
// it is read from package.json once, at load, so a report says which build produced it.
//
// MAX_LEN is the length cap per library field; clampInt is the bound for a numeric argument.

import fs from "node:fs";

export const PLUGIN_VERSION = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "unknown");
  } catch {
    return "unknown";
  }
})();

// Field length caps: guard against overlong/malformed input polluting the library
// (applies to name/description/summary/source/path).
export const MAX_LEN = { name: 200, source: 300, path: 500, description: 1000, summary: 4000 };

export function clampField(v, key) {
  if (typeof v !== "string") return "";
  const max = MAX_LEN[key] || 500;
  return v.length > max ? v.slice(0, max) : v;
}

// A caller-supplied number, clamped: a tool argument is user input, so it never sets its own bounds.
export function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

// The plugin registers under this name; every tool description that mentions itself uses it.
export const name = "mega-index-map";
