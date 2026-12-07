// The walk, the line count and the language rules: the layer everything else stands on.
//
// Language rules are data, not code: one record per language, naming its extensions and the regexes
// that pull module specifiers out of a source file. Adding a language means adding one record; the walk
// and the resolver are untouched.
//
// The language aliases and the compiled-language set live here rather than beside the advice that reads
// them: the advice and the rating both need them, and putting them anywhere else would make those two
// modules import each other.

import fs from "node:fs";
import path from "node:path";

export const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", "vendor",
  ".next", "coverage", ".cache", "__pycache__", ".venv", "venv", "bin", "obj",
]);

// The index this tool writes is not part of the project it describes. Letting it in makes every reading
// depend on the previous one - the file carries its own size, so the numbers move after every run even when
// nothing else did - and it defeats the freshness check that compares an index timestamp with an overview's,
// because the index would be newer than everything every time it is recomputed. The name is the one
// writeIndex produces, matched exactly: PROJECT INDEX-L<level>-<subject>.json.
const INDEX_ARTIFACT = /^PROJECT INDEX-L[0-9]-.*\.json$/;

export function isIndexArtifact(name) {
  return INDEX_ARTIFACT.test(name);
}

// One record per language: a name, the extensions it owns, and regexes whose capture group 1 is the module
// specifier. String-path loaders are listed on purpose - a source loaded by name at run time is still a
// dependency, and leaving them out makes a map that looks complete and is not.
const LANGUAGE_RULES = [
  {
    name: "js",
    extensions: [".mjs", ".js", ".cjs", ".mts", ".ts", ".tsx", ".jsx"],
    patterns: [
      /(?:^|[\s;])import\s+(?:[^"'`]*?\sfrom\s*)?["']([^"']+)["']/gm,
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

// Returns what the walk could not see, rather than only the files it saw. Two kinds are reported:
// `truncated` when the limit stopped it before the tree did, and `links` when it met a directory that is a
// symlink or a junction. Both are the same fault in different clothes - a map built from less than the tree
// that says nothing about the difference - and on a small repository neither ever fires, which is why both
// went unseen for as long as they did.
//
// A link is recorded and not followed. Following is tempting (a checkout whose subprojects are links then
// reads as a real repository, which is the whole point) but it makes one map answer about more than one
// project: the link can point at another drive, at a vendored tree, or back up the tree. Windows junctions
// are the case that forced this: measured on this machine, E:.DSH, E:.dsh-home and the eight sibling
// junctions all answer isDirectory() false AND isFile() false, because a reparse point is neither - so they
// were skipped in silence. A linked FILE is different and is followed: it costs one read and cannot loop.
function walkFiles(root, out, limit) {
  const stack = [root];
  const links = [];
  const skipped = { broken: 0 };
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= limit) return { truncated: true, links, broken: skipped.broken };
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        let st = null;
        try {
          st = fs.statSync(full);
        } catch {
          skipped.broken++;
          continue;
        }
        if (st.isFile()) {
          if (!isIndexArtifact(entry.name)) out.push(full);
        } else {
          links.push(path.relative(root, full).split(path.sep).join("/"));
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        if (isIndexArtifact(entry.name)) continue;
        out.push(full);
      }
    }
  }
  return { truncated: false, links, broken: skipped.broken };
}

// Counting newlines with indexOf rather than a charCodeAt loop: the search itself runs inside V8 as
// compiled code, while the loop ran one JS iteration per byte. Measured on the largest project here
// (kohane-index-desuno, 3582 nodes): the whole graph build was 49.8 s, and most of it was this function
// plus a second read of every file.
function countLinesOf(source) {
  if (!source) return 0;
  let lines = 1;
  let at = source.indexOf("\n");
  while (at !== -1) {
    lines += 1;
    at = source.indexOf("\n", at + 1);
  }
  return lines;
}

function countLines(file) {
  try {
    return countLinesOf(fs.readFileSync(file, "utf8"));
  } catch {
    return 0;
  }
}

// A test is a file under test/tests/spec/__tests__ or one whose name carries .test. / .spec. / _test.
export function isTest(relative) {
  const lower = relative.toLowerCase();
  if (/(^|\/)(test|tests|spec|__tests__)(\/|$)/.test(lower)) return true;
  if (/\.(test|spec)\.[a-z0-9]+$/.test(lower)) return true;
  if (/_test\.[a-z0-9]+$/.test(lower)) return true;
  // A check script counts too. This repository keeps its suites in scripts/ as check-*.mjs, verify-*.mjs and
  // selfcheck.mjs, and a dependency map that calls none of them a test tells half the story: those files are
  // exactly what breaks when a tool's contract moves.
  if (/^scripts\/(check-|verify-|selfcheck)/.test(lower)) return true;
  return false;
}

const RESOLVE_TAILS = [
  "", ".mjs", ".js", ".ts", ".hmoca", ".hmyr", ".h", ".c", ".py", ".rs", ".go",
  "/index.mjs", "/index.js", "/index.ts", "/mod.rs", "/__init__.py",
];

// Resolve a specifier to a path inside the project; anything that lands outside is an external dependency.
function resolveSpecifier(fromRelative, specifier, known, language) {
  if (language === "py") {
    const dots = specifier.match(/^\.+/)?.[0].length || 0;
    const modulePath = specifier.slice(dots).replace(/\./g, "/");
    let base = dots ? path.posix.dirname(fromRelative) : "";
    for (let i = 1; i < dots; i++) base = path.posix.dirname(base);
    const target = path.posix.join(base, modulePath);
    for (const tail of [".py", "/__init__.py"]) {
      if (known.has(target + tail)) return { internal: target + tail };
    }
    return { external: specifier };
  }
  const clean = String(specifier).replace(/\\/g, "/");
  if (clean.startsWith(".")) {
    const base = path.posix.dirname(fromRelative);
    const joined = path.posix.normalize(path.posix.join(base, clean));
    for (const tail of RESOLVE_TAILS) if (known.has(joined + tail)) return { internal: joined + tail };
    return { external: clean };
  }
  for (const tail of RESOLVE_TAILS) if (known.has(clean + tail)) return { internal: clean + tail };
  return { external: clean };
}

export function buildMap(root, options = {}) {
  const limit = Number(options.limit) || 20000;
  const files = [];
  // Carried through to every answer built from this map: how many files the walk was allowed to see,
  // whether it ran out of allowance before it ran out of tree, and which directories it could not enter
  // because they are links.
  const walked = walkFiles(root, files, limit);
  const relatives = files.map((p) => path.relative(root, p).split(path.sep).join("/"));
  const known = new Set(relatives);

  const nodes = new Map();
  for (let i = 0; i < relatives.length; i++) {
    const relative = relatives[i];
    const extension = path.extname(relative).toLowerCase();
    const rule = RULE_BY_EXTENSION.get(extension);
    const out = [];
    const externalOut = [];
    // One read per file, not two: the text is already here for the patterns, so the line count comes from
    // it instead of re-reading the file and decoding it again. A null source means no rule claimed this
    // extension, which is the only case that still needs countLines.
    let source = null;
    if (rule) {
      try {
        source = fs.readFileSync(files[i], "utf8");
      } catch {
        source = "";
      }
      for (const re of rule.patterns) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(source)) !== null) {
          // When there is a second capture group, append it to the first:
          // path.join(ROOT, "tools", "hmget.mjs") is two segments, while a specifier is one.
          // Every other pattern has a single group, so match[2] is undefined and this is a no-op.
          const specifier = match[2] === undefined ? match[1] : match[1] + "/" + match[2];
          const resolved = resolveSpecifier(relative, specifier, known, rule.name);
          if (resolved.internal) {
            if (resolved.internal !== relative && !out.includes(resolved.internal)) out.push(resolved.internal);
          } else if (resolved.external && !externalOut.includes(resolved.external)) {
            externalOut.push(resolved.external);
          }
        }
      }
    }
    nodes.set(relative, {
      relative,
      lines: source === null ? countLines(files[i]) : countLinesOf(source),
      extension,
      language: rule ? rule.name : null,
      out,
      external: externalOut,
      test: isTest(relative),
      in: [],
    });
  }
  for (const node of nodes.values()) {
    for (const dep of node.out) {
      const target = nodes.get(dep);
      if (target) target.in.push(node.relative);
    }
  }
  return { root, nodes, truncated: walked.truncated, limit, links: walked.links, brokenLinks: walked.broken };
}

export function summarise(map) {
  /** @type {Record<string, number>} */
  const byExtension = {};
  /** @type {Record<string, number>} */
  const byLanguage = {};
  // Lines per language, not only files. A language's weight in a project is what it costs to maintain,
  // and a hundred small helpers do not make a language the core - the same sentence this repository's
  // own LANGS.txt needed when a file count pointed at rewriting the test scaffolding. Files are kept
  // beside it because they answer the other question (how many places to touch).
  /** @type {Record<string, number>} */
  const byLanguageLines = {};
  let lines = 0;
  let tests = 0;
  let edges = 0;
  const external = new Set();
  for (const node of map.nodes.values()) {
    const extKey = node.extension || "(none)";
    byExtension[extKey] = (byExtension[extKey] || 0) + 1;
    const langKey = node.language || "(unrecognised)";
    byLanguage[langKey] = (byLanguage[langKey] || 0) + 1;
    byLanguageLines[langKey] = (byLanguageLines[langKey] || 0) + node.lines;
    lines += node.lines;
    edges += node.out.length;
    if (node.test) tests++;
    for (const e of node.external) external.add(e);
  }
  const mostDependedOn = [...map.nodes.values()]
    .filter((node) => !node.test)
    .sort((a, b) => b.in.length - a.in.length)
    .slice(0, 10)
    .map((node) => ({ file: node.relative, dependedOnBy: node.in.length }));
  // `files` is how many the walk saw; `truncated` says whether that was the whole tree. They travel
  // together because either one alone misleads: a count without the flag reads as a census, and the flag
  // without the count has nothing to qualify. `limit` is carried because "stopped at 20,000" and "stopped
  // at 500" are different situations, and the number is what lets a reader decide whether to raise it.
  return {
    files: map.nodes.size,
    lines,
    edges,
    tests,
    external: external.size,
    byExtension,
    byLanguage,
    byLanguageLines,
    mostDependedOn,
    truncated: !!map.truncated,
    limit: typeof map.limit === "number" ? map.limit : null,
    // Directories the walk could not enter because they are symlinks or junctions. Not following them is a
    // decision, and stating it is the difference between a map of this project and a map that looks like
    // one; the samples are relative so a reader can see which trees were left outside.
    links: Array.isArray(map.links) ? map.links.length : 0,
    linkSamples: (Array.isArray(map.links) ? map.links : []).slice(0, 5),
    brokenLinks: typeof map.brokenLinks === "number" ? map.brokenLinks : 0,
  };
}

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
