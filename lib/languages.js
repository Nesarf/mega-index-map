// Whether each catalogue language is usable on THIS machine, and which piece of each is missing.
//
// The table itself is language-catalog.js next door; this file reads it against PATH. The question it
// answers is "which languages work end to end", which is what the decision "what do I write this in"
// needs - a list of binaries on PATH answers a different one.
//
// Nothing here is executed. A name is looked up on PATH and its existence is checked; no --version is run
// and no build is started. A version is only reported when the file name or the path already carries one
// (python3.12, jdk-21), which is a fact on disk rather than something a program answered. Running a
// candidate to ask its version would turn a static read into an execution, and the first tool to do that
// teaches the next one to.
//
// A tool role marked `essential` is what the language needs to be usable rather than merely present: a
// compiler for C, an interpreter for Python, build-or-package where the language has one. A language with
// only a language server on PATH is installed far enough to confuse a search and not far enough to build
// with - that difference is the whole point of grouping by language instead of listing binaries.

import fs from "node:fs";
import path from "node:path";
import { LANGUAGE_CATALOG } from "./language-catalog.js";

// A version, when the file name or its folder already states one: python3.12, jdk-21, node-v20.
// This is a read of what is written on disk, never the answer to an executed --version.
function versionFromPath(p) {
  const m = String(p || "").match(/(?:^|[\\/_\-.v])(\d+(?:\.\d+){1,3})(?:[\\/_.-]|$)/);
  return m ? m[1] : null;
}

// A catalogue this size must not stat its way through PATH once per name: a hundred languages times four
// names times every folder on PATH is tens of thousands of stat calls, and that would make the tool
// expensive at exactly the moment it is supposed to be free. One readdir per PATH folder builds a
// case-folded name index instead, and every lookup after that is a map hit - same answer, and cheap
// enough that asking before writing code is not a decision anybody has to weigh.
// The cache lives at module scope, not as a property hung on the function. Both work at runtime, but a
// function that carries its own state needs a type assertion at every read site, and there were eight of
// them; a module-level binding says the same thing without one.
let pathIndexCache = null;
function pathIndex() {
  const now = Date.now();
  if (pathIndexCache && now - pathIndexCache.at < 120000) return pathIndexCache.map;
  const map = new Map();
  const dirs = String(process.env.PATH || "").split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
  for (const d of dirs) {
    let names;
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      const key = n.toLowerCase();
      if (!map.has(key)) map.set(key, path.join(d, n));
    }
  }
  pathIndexCache = { at: now, map };
  return map;
}

// The suffixes a bare command name may carry on this platform, folded to match the index above.
function commandSuffixes() {
  if (process.platform !== "win32") return [""];
  return ["", ...String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean).map((s) => s.toLowerCase())];
}

function lookupCommand(map, names) {
  const suffixes = commandSuffixes();
  for (const n of names) {
    const lower = n.toLowerCase();
    for (const sfx of suffixes) {
      const hit = map.get(lower + sfx);
      if (hit) return { name: n, path: hit };
    }
  }
  return null;
}

// One language's toolchain, resolved against this machine.
// What the world says about a language, read once from data/language-adoption.json and shipped with the
// plugin. mim does no network I/O, so these counts were collected while developing and are kept as data
// beside the date they were read: a number without its date is a rumour by the next release.
//
// A language with no entry reports null rather than zero. "Nobody counted it" and "nobody uses it" are
// different claims, and only one of them is worth acting on.
//
// The tier names count repositories and nothing else. The lowest one is called `sparse` rather than `niche`
// on purpose: COBOL, Erlang and VHDL count few public repositories and run banks, exchanges and silicon.
// A thin sample is a thin sample - it is not evidence that the language is small, and a name that says
// otherwise would make the record the thing that misleads.
//
// What the tier decides is whether this catalogue carries the language by default. A count of a thousand
// or more earns a row. Below that, a language is added only with a stated reason - that its users asked,
// or that it is load-bearing somewhere the repository count does not reach - and a user who wants one
// recorded anyway is not stopped: `library_record` takes anything, and the catalogue is a default rather
// than a gate.
const ADOPTION_TIERS = [
  { tier: "mainstream", minRepositories: 500000 },
  { tier: "established", minRepositories: 10000 },
  { tier: "emerging", minRepositories: 1000, caveat: "fewer than 10000 public repositories: a small sample rather than a verdict" },
  { tier: "sparse", minRepositories: 0, caveat: "fewer than 1000 public repositories counted: a thin sample, which says nothing about whether the language matters" },
];

let adoptionCache = null;
function adoptionData() {
  if (adoptionCache) return adoptionCache;
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(new URL("../data/language-adoption.json", import.meta.url), "utf8")); } catch { raw = null; }
  adoptionCache = {
    collectedAt: raw && raw.collectedAt ? String(raw.collectedAt) : null,
    source: raw && raw.source ? String(raw.source) : null,
    counts: raw && raw.counts && typeof raw.counts === "object" ? raw.counts : {},
  };
  return adoptionCache;
}

function adoptionOf(id) {
  const data = adoptionData();
  const count = data.counts[id];
  if (typeof count !== "number" || !Number.isFinite(count)) return null;
  const band = ADOPTION_TIERS.find((t) => count >= t.minRepositories) || ADOPTION_TIERS[ADOPTION_TIERS.length - 1];
  const record = { repositories: count, tier: band.tier, collectedAt: data.collectedAt };
  if (band.caveat) record.caveat = band.caveat;
  return record;
}

function scanLanguage(lang, map) {
  const found = [];
  const missing = [];
  for (const t of lang.tools) {
    const hit = lookupCommand(map, t.names);
    if (hit) found.push({ role: t.role, name: hit.name, path: hit.path, essential: !!t.essential, version: versionFromPath(hit.path) });
    else if (t.essential) missing.push(t.role);
  }
  const status = found.length === 0 ? "absent" : missing.length ? "partial" : "ready";
  return { id: lang.id, name: lang.name, kind: lang.kind, status, tools: found, missingRoles: missing, adoption: adoptionOf(lang.id) };
}

// Cached for a minute: the answer changes only when something is installed, and the call is meant to be
// cheap enough that it happens before writing code rather than after.
let scanLanguagesCache = null;
export function scanLanguages() {
  const now = Date.now();
  if (scanLanguagesCache && now - scanLanguagesCache.at < 60000) return scanLanguagesCache.value;
  const map = pathIndex();
  const value = LANGUAGE_CATALOG.map((l) => scanLanguage(l, map));
  scanLanguagesCache = { at: now, value };
  return value;
}