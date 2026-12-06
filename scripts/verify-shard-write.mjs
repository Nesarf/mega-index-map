#!/usr/bin/env node
// One-off measurement on a real library: does a save now rewrite only the segments whose records moved?
// Run with MIM_HOME pointing at the DSH home that holds the library. Not part of `npm run check`.
import fs from "node:fs";
import path from "node:path";

const home = process.env.MIM_HOME;
if (!home) {
  console.error("set MIM_HOME to the DSH home that holds the library");
  process.exit(2);
}
process.env.DSH_HOME = home;
const dir = path.join(home, "library");

const plugin = await import("../lib/index.js");
const registered = new Map();
await plugin.apply({
  tools: { register: (t) => registered.set(t.name, t) },
  logger: { info: () => {}, warn: () => {} },
}, { bootstrap: "off" });
const call = async (name, args) => {
  const tool = registered.get(name);
  if (!tool) throw new Error(`${name} is not registered`);
  return tool.execute(args);
};

const files = () => fs.readdirSync(dir).filter((f) => /^index\.[A-Z]\.\d+\.json$/.test(f));
const snap = () => Object.fromEntries(files().map((f) => [f, fs.statSync(path.join(dir, f)).mtimeMs]));
const bytes = (list) => list.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);

const before = snap();
const names = Object.keys(before);
console.log("segments:", names.length, "| bytes:", bytes(names).toLocaleString());

const started = Date.now();
const result = await call("library_record", {
  type: "work_record",
  name: "mim-incremental-shard-write",
  source: "mega-index-map",
  description: "A save writes only the segments whose records changed",
  summary: "Before: thirteen segments of about 77 MB were all rewritten on every save, 9.4 s measured, twelve of them with bytes identical to what was already on disk. Now a digest per segment is kept in the manifest and an unchanged one is not touched.",
});
const elapsed = Date.now() - started;
const after = snap();
const touched = Object.keys(after).filter((f) => after[f] !== before[f]);
console.log("library_record returned", result && result.ok ? "ok" : String(result && result.error), "in", elapsed, "ms");
console.log("segments rewritten:", touched.length, touched.length ? touched.join(", ") : "(none)");
