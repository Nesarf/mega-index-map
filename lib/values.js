// Field and number clamping: the two helpers every tool schema uses.
//
// Extracted from index.js when the tools became modules of their own - a tool cannot import from the
// entry point without a cycle, and these have no dependency to speak of. MAX_LEN is the length cap per
// library field; clampInt is the bound for a numeric argument.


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
