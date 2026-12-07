// Which languages this map knows, and what a file of each is.
//
// Data, not code: one record per language naming the extensions it owns and the regexes that pull
// module specifiers out of its source. Adding a language means adding one record; the walk and the
// resolver read this table and are never touched. The aliases and the compiled-language set live here
// too, because both the middle-layer advice and the rating need them and putting them anywhere else
// would make those two modules import each other.

import path from "node:path";

// One record per language: a name, the extensions it owns, and regexes whose capture group 1 is the module
// specifier. String-path loaders are listed on purpose - a source loaded by name at run time is still a
// dependency, and leaving them out makes a map that looks complete and is not.
const LANGUAGE_RULES = [
  {
    name: "js",
    extensions: [".mjs", ".js", ".cjs", ".mts", ".ts", ".tsx", ".jsx"],
    patterns: [
      /(?:^|[\s;])import\s+(?:[^"'`]*?\sfrom\s*)?["']([^"']+)["']/gm,
      // A re-export is a dependency too: a file that writes `export { x } from "./y.js"` cannot be loaded
      // without y. Without this pattern a barrel (lib/map/index.js, lib/library.js) was invisible as a
      // node - the graph saw who imports it and never what it imports - so every blast radius that
      // crossed one was short, and a goal whose files moved behind a barrel read as unverified.
      /(?:^|[\s;])export\s+(?:\*|\{[^}]*\})\s*from\s*["']([^"']+)["']/gm,
      /\brequire\(\s*["']([^"']+)["']\s*\)/g,
      /\bimport\(\s*["']([^"']+)["']\s*\)/g,
      /\b(?:loadUnit|loadFile|compileFile|runFile|readUnit|loadModule)\([^)]*?["']([^"']+)["']/g,
      // A suite writes the source it compiles into a command-line argument:
      //   spawnSync(node, ["bin/hmyr.mjs", "--compile", "self/x.hmoca", ...])
      // That is a real dependency: change that source and this suite goes red. It lives in .mjs,
      // so the rule belongs to this language rather than to hmoca - rules are chosen by the
      // extension of the file being scanned, and the first version put it in the wrong place on
      // 2026-11-02, raising the edge count by 5 while self/curve.hmoca's blast radius did not
      // grow at all. The quote and the comma sit between --compile and the path, not a space.
      /--(?:compile|run)["']?\s*,\s*["']([\w./\\-]+\.(?:hmoca|hmyr))/g,
      // A suite also writes tool scripts into command-line arguments:
      //   spawnSync(node, ["tools/curve-batch.mjs"], ...)
      // No import there, and it is still a real dependency: change that probe and this suite
      // goes red. Merged in from D:\himeyuri\tools\impact.mjs on 2026-11-02, same origin as
      // the rule above.
      /["']((?:tools|bin|src|test|vm)\/[A-Za-z0-9_./-]+\.mjs)["']/g,
      // The same file written the other way: path.join(ROOT, "tools", "hmget.mjs"), two
      // segments. The rule above wants one string starting with a directory name, so it cannot
      // see a split one - and that shape has been in D:\himeyuri all along
      // (test/hmget.test.mjs), just never measured.
      /path\.join\(\s*ROOT\s*,\s*["']([^"']+)["']\s*,\s*["']([^"']+\.mjs)["']\s*\)/g,
      // A test also reads documents by name: path.join(ROOT, "README.md"), path.join(ROOT, "design/PLAN.json").
      // Those are dependencies in the sense that matters here - change README.md and the suite that counts
      // its numbers has to run - and the rule above cannot see them, because it requires two path segments
      // and a .mjs tail. Himeyuri made it visible: asking which suites a change to README.md needs returned
      // an empty list, while readme.test.mjs would have gone red.
      /path\.join\(\s*ROOT\s*,\s*["']([A-Za-z0-9_./-]+\.(?:md|txt|json))["']\s*\)/g,
    ],
  },
  {
    // C and C++ are two languages, and a map that folds one into the other cannot say which one a
    // directory is written in. The first version listed the C++ extensions under c, so Himeyuri read
    // as "23,345 lines of C" while 106 of them were baselib's C++. That is small there and wrong in
    // the direction that matters: a large C++ project would have been reported as C in full.
    name: "c",
    extensions: [".c", ".h"],
    patterns: [/^\s*#\s*include\s*["<]([^">]+)[">]/gm],
  },
  {
    name: "cpp",
    extensions: [".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx", ".ipp", ".tpp"],
    // The same include rule as C: the preprocessor does not care which of the two a header belongs to,
    // and a header included by a .cpp is a real dependency of that .cpp.
    patterns: [/^\s*#\s*include\s*["<]([^">]+)[">]/gm],
  },
  {
    name: "asm",
    extensions: [".asm", ".s", ".S", ".inc", ".nasm"],
    // No patterns, on purpose. An assembler's includes are preprocessor-level and `%include` names a file
    // by a path the writer chose, so a rule here would add edges that are true but not useful; the map's
    // job for this layer is to say the layer exists and how large it is. Without this entry the largest
    // language in Yunooka was "(unrecognised)", and a language plan that cannot see the assembly reports
    // the JS tooling as the core of a project written in NASM.
    patterns: [],
  },
  {
    name: "hmoca",
    extensions: [".hmoca", ".hmyr"],
    // Both spellings are recognised: the HMYR sources now write their import keyword in Han
    // characters (renamed on 2026-11-02), while this map used to look for the Latin word only -
    // so fifty-four .hmoca dependencies vanished silently and the edge count fell from 681 to 627.
    // A dependency the map cannot see is worse than no map: it makes a file look as though
    // nothing depends on it.
    //
    // The last two patterns were merged in from D:\himeyuri\tools\impact.mjs on 2026-11-02
    // (that repository's own map recognises both loading styles, while this one only read
    // import lines):
    //   loadUnit(path.join(ROOT, "self/x.hmoca")) - a loader call
    //
    // The command-line pattern (--compile plus a source path) sits under js, because it appears
    // in .mjs, and rules are chosen by the extension of the file being scanned.
    //
    // What was NOT merged is that map's third, loose pattern (any quoted .hmoca path). It is
    // right there: that side asks "which suites should I run after touching this file", and one
    // extra suite is just one wasted run. This side is a dependency graph, where a false edge
    // distorts "who depends on me" - the two uses tolerate false positives differently, so only
    // the exact half of both was merged.
    patterns: [
      /^\s*(?:import|\u5f15\u5165)\s+["']([^"']+)["']/gm,
      /\b(?:loadUnit|loadFile|compileFile|readUnit|loadModule)\s*\([^)]*?["']([^"']+)["']/g,
    ],
  },
  {
    name: "py",
    extensions: [".py"],
    patterns: [/^\s*from\s+([\w.]+)\s+import/gm, /^\s*import\s+([\w.]+)/gm],
  },
  {
    name: "rs",
    extensions: [".rs"],
    patterns: [/^\s*use\s+([\w:]+)/gm, /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm],
  },
  {
    name: "go",
    extensions: [".go"],
    patterns: [/^\s*import\s+(?:\(\s*)?["']([^"']+)["']/gm],
  },
  // Languages the map counts but draws no edges for. Their unit of composition is a namespace, a package
  // or a project file rather than a path, so a rule reading their import lines would produce specifiers
  // that name nothing on disk - and an edge to a specifier that is not a file fails resolution and lands
  // in `missing` as noise. Counting them is worth it on its own: before these entries a C# project's own
  // code sat in "(unrecognised)", and a language plan that cannot see it ranks third-party trees above
  // the code the project is actually written in.
  { name: "cs", extensions: [".cs"], patterns: [] },
  { name: "java", extensions: [".java"], patterns: [] },
  { name: "kt", extensions: [".kt", ".kts"], patterns: [] },
  { name: "swift", extensions: [".swift"], patterns: [] },
  { name: "rb", extensions: [".rb"], patterns: [] },
  { name: "php", extensions: [".php"], patterns: [] },
  { name: "lua", extensions: [".lua"], patterns: [] },
];

export const RULE_BY_EXTENSION = new Map();
for (const rule of LANGUAGE_RULES) for (const ext of rule.extensions) RULE_BY_EXTENSION.set(ext, rule);

// ---- the assessment: what the map says about the shape the project is in ----
//
// A map of files is a description. The question asked next is a judgement - is this project tracked
// or only documented, is the plan load-bearing or decoration - and a judgement is only useful if the
// facts behind it are named, so a reader can disagree by arguing with a fact rather than with a mood.
//
// Four verdicts, and the boundaries are the point:
//   blank       no plan file at all: the map can say what exists, not what it is for
//   thin        a plan exists but half or more of its goals name no judge, so a change cannot be
//               routed to a judgement
//   developing  the goals are judged, but broken records or undeclared sections remain - the state
//               where a broken record is easiest to miss, because the plan looks finished
//   tracked     at least half the goals judged, no broken record, all five sections declared
//
// The verdict says nothing about whether the project is any good. A tracked project can be doing the
// wrong thing with excellent bookkeeping; that is a different question, and this does not pretend to
// answer it.
// The top-level directories whose language weight belongs to somebody else.
//
// A map includes them - research/ is not in SKIP_DIRS, and a dependency inside a vendored reader is a
// real edge - but a language's WEIGHT in a project is what its own authors maintain. suggestLanguagePlan
// ranks by ownLines and reports externalLines beside it, so KID - 130,508 lines of C of which nearly all
// is BambooTracker kept for study - reads as a JavaScript and Rust project rather than as a C one. True
// about the tree and false about the project is exactly the confident-but-wrong sentence the assessment
// exists to avoid, which is why there is one ranking and it is done on owned lines.
export const THIRD_PARTY_TOPS = new Set(["research", "external", "third_party", "thirdparty", "third-party"]);

// ---- the language plan: what this project should be written in, argued from what it already is ----
//
// The advice is derived, not preferred. Every sentence below is a rule with a condition that can be
// checked against the map, and each answer names the fact it used:
//
//   1. The primary language is the one with the most LINES. A file count says how many places to
//      touch; lines say what the maintenance cost is, and a hundred small helpers do not make a
//      language the core.
//   2. A scripted core above 20k lines with a heavy directory (vm, dsp, decode, render, kernel,
//      engine) gets one compiled candidate named for that directory - that is where a scripted
//      runtime is paid for, and it is the one place a rewrite buys something.
//   3. A compiled language already carrying the core takes no advice: the rule fires on a gap, and
//      "add Rust" to a project already written in Rust is noise.
//   4. The specialised layer is recognised by extension, not by intention: .asm/.s/.ld/.inc/.hex
//      present means it is already staffed, and its absence is correct in a project that does not
//      boot hardware.
//   5. A test share above 40 percent is recorded, not advised - it says the light layer is mostly the
//      judge, which is a finding about where the lines are rather than a problem to fix.
//
// When the caller passes library_langs' answer, every candidate is checked against it: naming a
// language this machine cannot build fails on the first build and is worse than no advice at all.
// "unknown" means nobody passed that answer, not that the language is missing.
export const CATALOG_BY_MAP_LANGUAGE = { js: "javascript", ts: "typescript", c: "c", asm: "assembly", hmoca: "hmoca", py: "python", rs: "rust", go: "go", cs: "csharp", java: "java", kt: "kotlin", swift: "swift", rb: "ruby", php: "php", lua: "lua" };

export const SCRIPTED_CORE = new Set(["js", "py"]);

export const COMPILED_CANDIDATES = ["rust", "go", "cpp", "c", "zig"];

// A compiled language already doing work in this project is evidence that the gap is filled, even when a
// different compiled language would also fill it. Himeyuri is the case that forced this list: it is 49%
// JavaScript by lines, so the "scripted core" rule fires, and it also carries 22k lines of C doing the
// bytecode machine's job. Recommending Rust there would be advice to add a fourth machine to a project
// whose whole argument is that three independent machines are enough.
export const COMPILED_LANGS = new Set(["c", "cpp", "rust", "go", "zig", "swift", "kotlin", "d", "nim", "csharp", "java"]);

export const HEAVY_DIRS = ["vm", "dsp", "decode", "render", "kernel", "engine"];

export const SPECIALISED_EXT = [".asm", ".s", ".ld", ".inc", ".hex"];

// The same language under two names: the catalogue speaks in ids (javascript, jvm, csharp) while a plan is
// written by a person who says js, java, c#. Comparing the two without this table made every declared plan
// look like drift.
const LANGUAGE_ALIASES = {
  js: "javascript", node: "javascript", javascript: "javascript",
  ts: "typescript", typescript: "typescript",
  cc: "cpp", cxx: "cpp", "c++": "cpp",
  cs: "csharp", "c#": "csharp", dotnet: "csharp",
  java: "jvm", jvm: "jvm", kt: "jvm", kotlin: "jvm", scala: "jvm", groovy: "jvm",
  py: "python", python: "python",
  rb: "ruby", ruby: "ruby",
  rs: "rust", rust: "rust",
  asm: "assembly", nasm: "assembly", assembly: "assembly",
};

export function languageId(name) {
  const key = String(name || "").trim().toLowerCase();
  return LANGUAGE_ALIASES[key] || key;
}
