// library_project: given a project root, answer what it is made of, what imports what, and which tests a
// change touches.
//
// Why it lives in mega-index-map: the Library answers "what is on this machine", and this answers "what is
// inside one project". The same idea at a different scale.
//
// Language rules are data, not code: one record per language, naming its extensions and the regexes that pull
// module specifiers out of a source file. Adding a language means adding one record; the walk and the resolver
// are untouched.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createHash } from "node:crypto";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", "vendor",
  ".next", "coverage", ".cache", "__pycache__", ".venv", "venv", "bin", "obj",
]);

// The index this tool writes is not part of the project it describes. Letting it in makes every reading
// depend on the previous one - the file carries its own size, so the numbers move after every run even when
// nothing else did - and it defeats the freshness check that compares an index timestamp with an overview's,
// because the index would be newer than everything every time it is recomputed. The name is the one
// writeIndex produces, matched exactly: PROJECT INDEX-L<level>-<subject>.json.
const INDEX_ARTIFACT = /^PROJECT INDEX-L[0-9]-.*\.json$/;
function isIndexArtifact(name) {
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

const RULE_BY_EXTENSION = new Map();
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
function isTest(relative) {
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
const THIRD_PARTY_TOPS = new Set(["research", "external", "third_party", "thirdparty", "third-party"]);

export function assessProject(map, inv, out, plan, suggested) {
  const s = summarise(map);
  const because = [];
  const facts = {
    files: s.files,
    lines: s.lines,
    fileCoverage: inv.total ? Number((inv.mapped / inv.total).toFixed(3)) : 1,
    unmappedFiles: inv.unmapped,
    danglingReferences: out.missing.length,
    goals: plan && Array.isArray(plan.goals) ? plan.goals.length : 0,
    judgedGoals: plan && Array.isArray(plan.goals) ? plan.goals.filter((g) => g.tests.length > 0).length : 0,
    brokenRecords: plan && Array.isArray(plan.missing) ? plan.missing.length : null,
    declaredSections: plan && Array.isArray(plan.declaredSections) ? plan.declaredSections.length : 0,
    testShare: s.files ? Number((s.tests / s.files).toFixed(3)) : 0,
    // A sample is not a census. These two travel inside the facts so a reader who disagrees with the verdict
    // can see for themselves that the walk stopped before the tree did - without having to know that a
    // separate field over in the summary is the thing to look at.
    sampled: !!s.truncated,
    fileLimit: s.limit,
    // Named apart from `sampled`: a truncated walk saw the first N files of a tree it could not finish,
    // while an unfollowed link is a whole subtree that was never entered. Both make the numbers partial and
    // they need different answers, so they are not folded into one counter.
    unfollowedLinks: s.links || 0,
    brokenLinks: s.brokenLinks || 0,
  };

  if (facts.unmappedFiles > facts.files) {
    because.push(`${facts.unmappedFiles} of ${inv.total} file(s) sit outside the graph - build output, third-party trees, or sources nothing reaches`);
  }
  if (facts.danglingReferences) {
    because.push(`${facts.danglingReferences} outside reference(s) no longer resolve: ${out.missing.slice(0, 4).join(", ")}`);
  }
  if (facts.sampled) {
    because.push(`the walk stopped at its limit of ${facts.fileLimit} file(s), so every number here describes a sample of this project rather than all of it`);
  }
  if (facts.unfollowedLinks) {
    const shown = (s.linkSamples || []).join(", ");
    because.push(`${facts.unfollowedLinks} directory link(s) were not entered - a link can point at another drive or back up the tree, so following one would make this a map of more than one project: ${shown}${facts.unfollowedLinks > (s.linkSamples || []).length ? ", and more" : ""}`);
  }
  if (facts.brokenLinks) {
    because.push(`${facts.brokenLinks} link(s) point at nothing, so whatever they stood for is not in this map either`);
  }

  let verdict;
  let why;
  if (!plan) {
    verdict = "blank";
    why = "no plan file, so the map can only say what exists - not what it is for";
    because.push(why);
  } else if (facts.goals < 5 || facts.judgedGoals * 2 < facts.goals) {
    verdict = "thin";
    why = `${facts.goals} goal(s), ${facts.judgedGoals} of them naming a judge`;
    because.push("half or more of the goals name no suite, so a change cannot be routed to a judgement");
  } else if (facts.brokenRecords > 0 || facts.declaredSections < 6) {
    verdict = "developing";
    why = `${facts.goals} goal(s) with ${facts.judgedGoals} judged, but ${facts.brokenRecords} broken record(s) and ${facts.declaredSections}/6 section(s) declared`;
    because.push("a plan that is mostly there is where a broken record is easiest to miss");
  } else {
    verdict = "tracked";
    // The sentence states what was measured, not what the word "tracked" suggests. An earlier version
    // said "every one judged" while the branch only required half - a why-line that sounds stronger than
    // its condition is the same kind of broken record this map exists to catch: it reads as a fact and is
    // an assumption. Yunooka is the case: 59 of 68 judged passes the branch, and the line now says 59.
    why = `${facts.goals} goal(s), ${facts.judgedGoals} of them naming a judge, no broken record, all five sections declared`;
  }

  // The plan's language decision against the disk, judged once. This pushes the same sentence the op=map
  // answer carries as `languagePlan.agreement`; it must not be a second opinion. It used to rank the
  // languages again here and compare against the largest, while languageAgreement compared against the
  // middle-layer advice - two standards for one question, so one answer could hold both "agree" and a
  // drift sentence. The percentage is kept because a bare "declared c, measured js" tells a reader what
  // happened but not how much of the project is on the other side of the gap.
  if (plan && plan.languagePlan) {
    const onLanguage = languageAgreement(plan.languagePlan, suggested || suggestLanguagePlan(map, null, plan.languagePlan));
    if (onLanguage.state === "drift") {
      const primary = (suggested || {}).primary || null;
      because.push(primary
        ? `${onLanguage.why} - ${primary.language} carries ${Math.round((primary.share || 0) * 100)}% of the source lines this project owns`
        : onLanguage.why);
    }
  }

  // The five-band rating is a second and independent sentence. Agreement asks whether the plan
  // and the tree say the same thing; the rating asks whether the group is any good. A project
  // can agree with its own declaration and still be weak - the judge written in the core's own
  // language, a reason that cites nothing - so a band below the top earns a line of its own,
  // with the dimensions that keep it there named rather than summarised.
  if (suggested && suggested.rating && suggested.rating.band !== "confirmed") {
    because.push(`the language group rates ${suggested.rating.band} at ${suggested.rating.score} - ${suggested.rating.why}`);
  }

  // The verdict itself is kept as measured rather than downgraded to "unknown": a sample can still say what
  // shape the part it saw is in, and throwing that away would lose the answer. What changes is that the
  // sentence leads with the word "sample". A qualifier at the end of a sentence is one a reader skips, and
  // the whole fault being fixed is a number that was read as more than it was.
  if (facts.sampled) why = `sample of ${facts.fileLimit} file(s): ${why}`;

  return {
    verdict,
    why,
    facts,
    because,
    // Only languages, and only recognised ones: "(unrecognised)" collects data files, fonts and
    // documents the rules cannot classify, and on Himeyuri that bucket is 98% of the bytes. Counting it
    // as a language would make "the core is written in unrecognised" the honest-looking answer to a
    // question about what to write the project in.
    languages: (() => {
      const rows = Object.entries(s.byLanguageLines).filter(([language]) => language !== "(unrecognised)");
      const sum = rows.reduce((n, [, lines]) => n + lines, 0) || 1;
      return rows
        .sort((a, b) => b[1] - a[1])
        .map(([language, lines]) => ({ language, lines, share: Number((lines / sum).toFixed(3)) }));
    })(),
    unrecognisedLines: s.byLanguageLines["(unrecognised)"] || 0,
  };
}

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
const CATALOG_BY_MAP_LANGUAGE = { js: "javascript", ts: "typescript", c: "c", asm: "assembly", hmoca: "hmoca", py: "python", rs: "rust", go: "go", cs: "csharp", java: "java", kt: "kotlin", swift: "swift", rb: "ruby", php: "php", lua: "lua" };
const SCRIPTED_CORE = new Set(["js", "py"]);
const COMPILED_CANDIDATES = ["rust", "go", "cpp", "c", "zig"];
// A compiled language already doing work in this project is evidence that the gap is filled, even when a
// different compiled language would also fill it. Himeyuri is the case that forced this list: it is 49%
// JavaScript by lines, so the "scripted core" rule fires, and it also carries 22k lines of C doing the
// bytecode machine's job. Recommending Rust there would be advice to add a fourth machine to a project
// whose whole argument is that three independent machines are enough.
const COMPILED_LANGS = new Set(["c", "cpp", "rust", "go", "zig", "swift", "kotlin", "d", "nim", "csharp", "java"]);
const HEAVY_DIRS = ["vm", "dsp", "decode", "render", "kernel", "engine"];
const SPECIALISED_EXT = [".asm", ".s", ".ld", ".inc", ".hex"];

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

function languageId(name) {
  const key = String(name || "").trim().toLowerCase();
  return LANGUAGE_ALIASES[key] || key;
}

// Whether the written decision and the measured shape still describe the same project. Both halves live in
// the index because they answer different questions - the lines say what the project is, the block says what
// its author meant it to be - and the case worth a sentence is the one where they disagree.
function languageAgreement(declared, suggested) {
  if (!declared) return { state: "undeclared", why: "no languagePlan block in the plan; the measured core stands alone" };
  const declaredCore = declared.core && declared.core.language ? languageId(declared.core.language) : null;
  // Held against `primary` - the language carrying the most owned lines - and not against `middle`.
  // `middle` answers a different question: which language the compiled layer should be, given what is
  // already there. Those two coincide on a one-language project, which is why comparing against `middle`
  // looked right for so long. On Himeyuri they do not: primary is js at 49,131 lines and middle is c,
  // because 23,345 lines of C already carry the compiled layer. A plan declaring c as its core was then
  // told "agree, both say c" by this function while assessProject called the same declaration drift -
  // two standards for one question, in one answer. The declaration says what the project is; only
  // `primary` answers that.
  const primary = suggested && suggested.primary ? suggested.primary : null;
  const measuredCore = primary ? languageId(primary.catalogId || primary.language) : null;
  if (!declaredCore) return { state: "incomplete", why: "the declared plan names no core language" };
  if (!measuredCore) return { state: "unknown", why: "no source lines were measured, so there is nothing to compare the declaration with" };
  if (declaredCore === measuredCore) return { state: "agree", why: "both say " + declaredCore };
  return { state: "drift", why: "declared " + declaredCore + ", measured " + measuredCore };
}

export function suggestLanguagePlan(map, languages, declared = null, context = {}) {
  const s = summarise(map);
  const known = Array.isArray(languages) ? new Map(languages.map((l) => [l.id, l])) : null;
  const state = (id) => {
    if (!known) return "unknown";
    if (!known.has(id)) return "absent";
    return known.get(id).status === "ready" ? "ready" : "partial";
  };

  // The denominator is the lines of recognised languages, not the file total: "(unrecognised)" holds data,
  // fonts and documents, and letting it into the share makes every real language look minor.
  //
  // Third-party trees are counted apart. A map includes them - `research/` is not in SKIP_DIRS, and a
  // dependency inside a vendored reader is a real edge - but a language's WEIGHT in a project is what its
  // own authors maintain. KID is the case that forced this: 130,508 lines of C, of which 129,000 are
  // BambooTracker kept for study, so ranking by the total made "the core is written in C" the answer when
  // KID's core is JavaScript and Rust. `lines` stays the whole truth, `ownLines` decides, and
  // `externalLines` plus `directories` are reported so the difference is never hidden. The set lives
  // at module level, because the check in assessProject has to rank by the same measure.
  const split = new Map();
  for (const node of map.nodes.values()) {
    const lang = node.language || "(unrecognised)";
    if (lang === "(unrecognised)") continue;
    const rel = String(node.relative || "");
    const top = rel.includes("/") ? rel.split("/")[0] : "(root)";
    if (!split.has(lang)) split.set(lang, { own: 0, external: 0, dirs: new Map() });
    const row = split.get(lang);
    const lines = node.lines || 0;
    if (THIRD_PARTY_TOPS.has(top)) row.external += lines;
    else row.own += lines;
    row.dirs.set(top, (row.dirs.get(top) || 0) + lines);
  }

  const measured = [...split.entries()]
    .map(([language, row]) => {
      const catalogId = CATALOG_BY_MAP_LANGUAGE[language] || null;
      return {
        language,
        lines: row.own + row.external,
        ownLines: row.own,
        externalLines: row.external,
        share: 0,
        files: s.byLanguage[language] || 0,
        catalogId,
        installed: catalogId ? state(catalogId) : "unknown",
        directories: [...row.dirs.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([top, lines]) => ({ top, lines })),
      };
    })
    .sort((a, b) => b.ownLines - a.ownLines);
  const sourceLines = measured.reduce((n, r) => n + r.ownLines, 0) || 1;
  for (const row of measured) row.share = Number((row.ownLines / sourceLines).toFixed(3));
  const unrecognisedLines = s.byLanguageLines["(unrecognised)"] || 0;
  const primary = measured[0] || null;
  const suggested = { middle: null, light: null, specialised: [] };
  const gaps = [];

  // ---- the advice reads the target as well as the tree ----
  //
  // This section used to look at the tree alone. It counted how much of a compiled language was
  // already present and then said "that is the compiled layer doing its job, so nothing is
  // recommended" - treating the current shape as the conclusion. Himeyuri is the case that broke
  // it: the plan declares core=c and scaffold=hmoca while the tree is 49% js, and the plan that
  // says so is a file this layer could not read. The answer it gave was "keep what you have".
  //
  // So declared is the third input, and the wording forks three ways: a target already met, a
  // target with a distance to it, and no target at all. The third still reports only the tree -
  // that is not a compromise, it is a project that has not stated where it is going.
  const declaredCore = declared && declared.core && declared.core.language ? languageId(declared.core.language) : null;
  const declaredScaffold = declared && declared.scaffold && declared.scaffold.language ? languageId(declared.scaffold.language) : null;
  const heavyDirs = [...new Set([...map.nodes.keys()].map((rel) => rel.split("/")[0].toLowerCase()).filter((top) => HEAVY_DIRS.includes(top)))];
  const compiledPresent = measured.filter((r) => r.catalogId && COMPILED_LANGS.has(r.catalogId) && r.share >= 0.05);
  const coreTarget = declaredCore ? measured.find((r) => r.catalogId === declaredCore) || null : null;
  if (primary && SCRIPTED_CORE.has(primary.language) && primary.lines > 20000 && heavyDirs.length && !compiledPresent.length) {
    const pick = COMPILED_CANDIDATES.find((id) => state(id) === "ready") || COMPILED_CANDIDATES[0];
    suggested.middle = {
      catalogId: pick,
      installed: state(pick),
      why: `${primary.language} carries ${primary.ownLines} of ${sourceLines} source lines and ${heavyDirs.join(", ")} sit under it - that is where a scripted runtime is paid for, and no compiled language is carrying any of it`,
    };
    if (state(pick) !== "ready") gaps.push(`${pick} is ${state(pick)} on this machine - install it before making it the core`);
  } else if (declaredCore) {
    // A declared core: point at it, and say how far the tree is from it. That distance is the
    // migration measured, and it replaces the sentence that used to call the current shape good
    // enough. Drift is then a number rather than a verdict.
    const at = coreTarget ? Math.round(coreTarget.share * 100) : 0;
    suggested.middle = {
      catalogId: declaredCore,
      installed: state(declaredCore),
      why: declaredCore === (primary && primary.catalogId)
        ? `the plan declares ${declaredCore} for the core and the tree agrees - ${at}% of ${sourceLines} source lines are in it`
        : `the plan declares ${declaredCore} for the core; the tree has ${at}% of ${sourceLines} lines in it while ${primary.language} carries ${Math.round(primary.share * 100)}% - that distance is the migration, and keeping the current shape would mean the declaration is stale rather than the tree being right`,
    };
    if (declaredCore !== (primary && primary.catalogId) && state(declaredCore) !== "ready") {
      gaps.push(`${declaredCore} is ${state(declaredCore)} on this machine - the declared core cannot be built here until it is installed`);
    }
  } else if (primary) {
    const compiled = compiledPresent[0] || null;
    suggested.middle = compiled
      ? {
          catalogId: compiled.catalogId,
          installed: compiled.installed,
          why: `no core language is declared; the tree has ${primary.language} as the bulk at ${primary.ownLines} of ${sourceLines} source lines and ${compiled.catalogId} at ${Math.round(compiled.share * 100)}% - a plan that names its core would turn this reading into a target rather than a description`,
        }
      : {
          catalogId: primary.catalogId,
          installed: primary.installed,
          why: `no core language is declared, and only ${primary.language} is present at ${primary.ownLines} of ${sourceLines} source lines`,
        };
  }

  const testShare = s.files ? s.tests / s.files : 0;
  if (declaredScaffold) {
    // The judge layer follows the declaration too. Himeyuri declares hmoca here, and its core.why
    // says the judges belong to HMYR itself. The old wording said the scaffolding was small enough
    // to stay in the core's language - true about size, wrong about where it belongs. Size and
    // destination are different questions, and only the declaration answers the second.
    const at = measured.find((r) => r.catalogId === declaredScaffold) || null;
    suggested.light = {
      catalogId: declaredScaffold,
      installed: state(declaredScaffold),
      why: at && at.share > 0
        ? `the plan declares ${declaredScaffold} for the judge layer; ${Math.round(at.share * 100)}% of the source is already in it, and ${Math.round(testShare * 100)}% of the graph is test files`
        : `the plan declares ${declaredScaffold} for the judge layer and none of the source is in it yet - ${Math.round(testShare * 100)}% of the graph is test files, which is the layer that has to move`,
    };
  } else if (primary) {
    suggested.light = {
      catalogId: primary.catalogId,
      installed: primary.installed,
      why: testShare > 0.4
        ? `${Math.round(testShare * 100)}% of the graph is test files - the light layer is mostly the judge, which is where it belongs`
        : `test files are ${Math.round(testShare * 100)}% of the graph, and no judge language is declared; the scaffolding is small enough to stay in the same language as the core`,
    };
  }

  for (const ext of SPECIALISED_EXT) {
    if (s.byExtension[ext] !== undefined) {
      suggested.specialised.push({ extension: ext, files: s.byExtension[ext], why: "already present: this layer is staffed by extension, not by intention" });
    }
  }
  if (!suggested.specialised.length) {
    gaps.push("no .asm/.s/.ld/.inc/.hex: the specialised layer is empty, which is correct unless this project boots hardware");
  }

  // Every language the declaration names needs a build state, including the ones not on disk
  // yet: a blueprint can name a language this machine cannot build, and that is the first thing
  // the health dimension has to say.
  const declaredStates = {};
  const noteDeclared = (raw) => {
    if (!raw) return;
    const id = languageId(raw);
    if (id) declaredStates[id] = state(id);
  };
  noteDeclared(declared && declared.core && declared.core.language);
  noteDeclared(declared && declared.scaffold && declared.scaffold.language);
  if (declared && Array.isArray(declared.specialised)) {
    for (const row of declared.specialised) noteDeclared(row && row.language);
  }
  for (const row of measured) if (row.catalogId && declaredStates[row.catalogId] === undefined) declaredStates[row.catalogId] = row.installed;

  // The tree's own witness: every language the map actually measured. A declared language the
  // catalogue does not list is judged by this set, not by its absence from the catalogue.
  const measuredIds = new Set();
  for (const row of measured) {
    if (row.language) measuredIds.add(row.language);
    if (row.catalogId) measuredIds.add(row.catalogId);
  }

  return {
    measured,
    primary,
    suggested,
    gaps,
    sourceLines,
    unrecognisedLines,
    testShare: Number(testShare.toFixed(3)),
    rating: rateLanguagePlan(declared, declaredStates, primary, measuredIds, context),
  };
}

// ---- citations: what a why points at, and whether it is there ----
//
// A why that cites this project's own paths is the strongest sign a blueprint was made for this
// project rather than copied from a habit. But a citation can also be invented, and an invented
// one is worse than a generic sentence: it looks like evidence. So the citations are collected
// and then resolved against the tree - a relative path is tried at the root, then under design/
// and docs/, because a plan often names SELFRUN.txt when the file lives in design/.
//
// The match is narrow: paths with a slash, ALLCAPS .txt names, and a bare file name carrying a known
// source extension. A dotted identifier like structure.layout is a field name, not a file, and
// counting it as a citation would inflate the score with prose - but `selfcheck.mjs` at a repository
// root is a file anyone can open, and refusing it made a project that names its own judge read as one
// that cites nothing at all.
const CITE_PATTERN = /(?:^|[\s(\uFF08])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)|(?:^|[\s(\uFF08])([A-Z][A-Z0-9-]*\.txt)|(?:^|[\s(\uFF08])([A-Za-z0-9_-]+\.(?:mjs|cjs|js|asm|inc|hex|cpp|hpp|h|json|txt|ps1|md|rs|go|py|c|cs|java|sh|toml|ya?ml))/g;
const CITE_DIRS = ["", "design/", "docs/", "doc/"];

function citePaths(text) {
  const found = [];
  if (typeof text !== "string") return found;
  for (const m of text.matchAll(CITE_PATTERN)) {
    const rel = m[1] || m[2] || m[3];
    if (rel && !found.includes(rel)) found.push(rel);
  }
  return found;
}

function resolveCitation(root, rel) {
  if (!root) return null;
  for (const dir of CITE_DIRS) {
    const full = path.join(root, dir + rel);
    try {
      if (fs.existsSync(full)) return dir + rel;
    } catch {
      // a path that cannot even be asked about is not resolved
    }
  }
  return null;
}

// ---- the age of a blueprint ----
//
// The compromise dimension wants two things: how often a project kept old materials because
// re-examining them looked expensive, and how long it has been living with that. The first is
// countable from the plan itself (a rejected language turned down for cost). The second needs
// history, and the host this plugin runs in is node, so git is one spawnSync away - index.js
// already spawns for ffprobe and MediaInfo, and windowsHide keeps a console from flashing.
//
// What is measured is the age of the blueprint, not of the gap: a plan revised last week may be
// a migration in progress, while one untouched for a year with the same gap is a project that
// decided not to decide. That distinction is why the note says which one it is reporting.
function planAgeDays(root, relPath) {
  if (!root || !relPath) return null;
  try {
    const r = spawnSync("git", ["-C", root, "log", "-1", "--format=%at", "--", relPath], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (!r || r.status !== 0 || !r.stdout) return null;
    const at = Number(String(r.stdout).trim());
    if (!Number.isFinite(at) || at <= 0) return null;
    return Math.max(0, Math.round((Date.now() / 1000 - at) / 86400));
  } catch {
    return null;
  }
}

// ---- how long the declaration itself has existed ----
//
// The age of the blueprint says when a person last touched the file; the age of the declaration
// says when it first appeared. The second is the closer number for a drift: a gap can only exist
// since there was something to disagree with, so "core=c declared N days ago while the tree is
// still js" is a statement about the gap rather than about the file's mtime.
//
// git log -S finds the commits where the string was added or removed; the earliest of those is
// where the talk started. No git means no number, and the caller falls back to the blueprint age.
function declaredDays(root, relPath) {
  if (!root || !relPath) return null;
  try {
    const r = spawnSync("git", ["-C", root, "log", "--format=%at", "-S", "languagePlan", "--", relPath], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000,
    });
    if (!r || r.status !== 0 || !r.stdout) return null;
    const lines = String(r.stdout).trim().split("\n").filter(Boolean);
    if (!lines.length) return null;
    const at = Number(lines[lines.length - 1]);
    if (!Number.isFinite(at) || at <= 0) return null;
    return Math.max(0, Math.round((Date.now() / 1000 - at) / 86400));
  } catch {
    return null;
  }
}

// ---- the five-band rating of a language combination ----
//
// The advice above answers "what should this project use". This answers a different question:
// how good is the combination it uses. Five dimensions - health, rigour, layering, path
// dependence, compromise - three that add and two that subtract. Each scores 0..1, the total is
// their mean, and the bands are 0.2 apart.
//
// Three of them come from numbers the map already has. Two come from the text of the
// declaration, because "did this project think about its own materials" is not a number. Text
// scoring is a heuristic and says so out loud: it can tell a why that cites this project's own
// paths and line counts from one that only names generic virtues, and that is the difference
// between a blueprint and a habit. What it cannot tell is whether the choice is right.
//
// The top band is 1.0 exactly, so nothing reaches it by being merely good - every one of the
// five has to be full. That is the point: a first assessment that lands on it would mean the
// five dimensions are too easy to satisfy.
const BANDS = [
  { at: 1.0, band: "confirmed" },
  { at: 0.8, band: "excellent" },
  { at: 0.6, band: "good" },
  { at: 0.4, band: "fair" },
  { at: 0.0, band: "poor" },
];

// A why that never names this project is a why that would fit any project.
const LOCAL_FACT = /(\d[\d,]*\s*lines?)|([\w-]+\/[\w.-]+\.(?:mjs|c|h|cpp|hmoca|asm|txt|md|json|s|ld))|([A-Z][A-Z0-9-]+\.txt)/;
// Generic virtues are true of the language and say nothing about this project.
const GENERIC_VIRTUE = /(performance|ecosystem|mature|popular|widely used|type safety|community|easy to learn)/i;
// A language turned down for cost rather than for fit is a compromise written down in the plan.
const COST_REASON = /(expensive|too much (work|effort)|not worth|would take|costly|cheaper to keep)/i;
// "same as X" is path dependence when it is the whole reason.
const INHERITED = /(same as|consistent with|like the other|as before|we always)/i;

function scorableLanguagePlanText(plan) {
  const parts = [];
  for (const slot of ["core", "scaffold"]) {
    const row = plan && plan[slot];
    if (row && typeof row.why === "string") parts.push({ slot, why: row.why });
  }
  if (Array.isArray(plan && plan.specialised)) {
    for (const row of plan.specialised) {
      if (row && typeof row.why === "string") parts.push({ slot: "specialised", why: row.why });
    }
  }
  return parts;
}

export function rateLanguagePlan(plan, states, primary = null, measuredIds = new Set(), context = {}) {
  if (!plan) {
    return {
      score: 0,
      band: "poor",
      // The shape has to be the same on every path: a caller that reads rating.coverage is reading a
      // rating, and an early return that omits the field makes "nothing declared" crash the renderer
      // instead of printing "nothing declared".
      coverage: { verified: [], inferred: [], partial: [] },
      why: "no languagePlan block, so there is no blueprint to rate",
      dimensions: [],
    };
  }
  const whyRows = scorableLanguagePlanText(plan);
  const declaredLangs = [];
  if (plan.core && plan.core.language) declaredLangs.push(languageId(plan.core.language));
  if (plan.scaffold && plan.scaffold.language) declaredLangs.push(languageId(plan.scaffold.language));
  if (Array.isArray(plan.specialised)) {
    // A specialised row can say `kind: "tool"` - a linker script, a shader, a device tree. Those
    // sit in the same list because the layer is about narrow purposes, not about tongues, and the
    // health dimension should not ask whether a linker is installed. Declaring the kind turns the
    // reader's inference into the author's statement.
    for (const row of plan.specialised) {
      if (row && row.language && row.kind !== "tool") declaredLangs.push(languageId(row.language));
    }
  }

  // health: every language the blueprint names needs a build state, and the catalogue is not the
  // only witness. It lists what a distribution installs; a project can define its own source
  // language, and the evidence for that one is in the tree - a language the project carries
  // thousands of lines of is a language it clearly runs. So the question is asked twice: does the
  // catalogue know it, and failing that, is it in the measured mix.
  //
  // A name that is in neither is not scored at all. `linker` is the case that forced it: it sits
  // in specialised[].language because that field is called language, but a linker script is read
  // by a linker, not compiled by a compiler, so "is it installed" is not a question. Leaving it
  // out of the average and naming it in the note is honest; scoring it zero was not.
  const uniq = [...new Set(declaredLangs.filter(Boolean))];
  const knownHere = (id) => states[id] === "ready" || states[id] === "partial";
  const byTree = (id) => measuredIds.has(id);
  const toolRows = Array.isArray(plan.specialised) ? plan.specialised.filter((row) => row && row.kind === "tool").length : 0;
  const scored = uniq.filter((id) => knownHere(id) || byTree(id) || states[id] === "unknown" || states[id] === undefined);
  const unscored = uniq.filter((id) => !scored.includes(id));
  const healthOf = (id) => (states[id] === "ready" ? 1 : states[id] === "partial" ? 0.5 : byTree(id) ? 1 : states[id] === "unknown" || states[id] === undefined ? 0.5 : 0);
  const healthScores = scored.map(healthOf);
  const health = healthScores.length ? healthScores.reduce((a, b) => a + b, 0) / healthScores.length : 0;
  const healthUnknown = scored.filter((id) => states[id] === "unknown" || states[id] === undefined).length;

  // rigour: the judge must not be the same language as the thing judged, or it proves the
  // implementation agrees with itself. And a judge layer that is a sliver of the project cannot
  // be the thing that decides.
  const coreLang = plan.core && plan.core.language ? languageId(plan.core.language) : null;
  const judgeLang = plan.scaffold && plan.scaffold.language ? languageId(plan.scaffold.language) : null;
  const separated = coreLang && judgeLang && coreLang !== judgeLang ? 1 : coreLang && judgeLang ? 0.4 : 0;

  // layering: every slot answered. An empty specialised list is an answer when the project does
  // not boot hardware; an unanswered slot is not.
  const hasCore = !!(plan.core && plan.core.language);
  const hasJudge = !!(plan.scaffold && plan.scaffold.language);
  const hasSpecial = Array.isArray(plan.specialised);
  const layering = (hasCore ? 0.4 : 0) + (hasJudge ? 0.3 : 0) + (hasSpecial ? 0.3 : 0);

  // path dependence: a why that only says what the language is good for, in general, is a habit
  // wearing the clothes of a decision. Measured as the share of whys with no fact of this project.
  //
  // No reasons at all is not a full score. A blueprint that writes nothing down cannot be
  // distinguished from one that copied a habit, so it scores in the middle and the note says why.
  const generic = whyRows.filter((row) => GENERIC_VIRTUE.test(row.why) && !LOCAL_FACT.test(row.why)).length;
  const inherited = whyRows.filter((row) => INHERITED.test(row.why) && !LOCAL_FACT.test(row.why)).length;
  // Every path a why points at, resolved against the tree. An invented citation is worse than a
  // vague sentence: a vague one is only unhelpful, while an invented one looks like evidence.
  // So a missing citation costs a quarter and a citation that resolves costs nothing.
  const citations = [];
  for (const row of whyRows) {
    for (const rel of citePaths(row.why)) {
      if (citations.some((c) => c.rel === rel)) continue;
      citations.push({ rel, slot: row.slot, resolved: resolveCitation(context.root, rel) });
    }
  }
  const citeMiss = citations.filter((c) => !c.resolved).length;
  const citeCoverage = citations.length ? "verified" : "inferred";
  const pathDependence = whyRows.length
    ? Math.min(1, (generic + inherited) / whyRows.length + citeMiss * 0.25)
    : 0.5;

  // compromise: the times a project kept the old materials because re-examining them looked
  // expensive, weighted by how much damage it does to the project's ecosystem. Two things are
  // visible from a map. A rejected language whose stated reason is cost rather than fit is a
  // compromise the plan itself recorded - cheap to count, and it is the frequency this dimension
  // is named for. A declared core that the tree does not deliver is the damage: the group is
  // still the old one and the plan already knows.
  //
  // What a map cannot see is the age of that gap - a drift may be a migration three weeks in or
  // one nobody has revisited in a year. Age needs history, and this reading has no git log, so
  // the drift is charged a flat amount and the note says which half it is reporting.
  const costlyRejects = (Array.isArray(plan.rejected) ? plan.rejected : [])
    .filter((row) => row && typeof row.why === "string" && COST_REASON.test(row.why)).length;
  const drift = !!(coreLang && coreLang !== (primary && primary.catalogId));
  // The second half of compromise: how long the gap has stood. The declaration's age is the
  // closer measure - a gap can only exist since there was something to disagree with - and the
  // blueprint's age is the fallback when git cannot answer. Both are reported, because a number
  // whose meaning is not stated is the kind of number this whole dimension exists to catch.
  const age = Number.isFinite(context.planAgeDays) ? context.planAgeDays : null;
  const declared = Number.isFinite(context.declaredDays) ? context.declaredDays : null;
  const gapDays = declared === null ? age : declared;
  const driftCost = !drift ? 0 : gapDays === null ? 0.2 : gapDays > 180 ? 0.4 : gapDays > 90 ? 0.25 : 0.1;
  const compromise = Math.min(1, costlyRejects * 0.34 + driftCost);

  // A compiled core plus a judge in another language plus a specialised extension is the one
  // shape that answers three things at once: the hot path is compiled, the judges cannot simply
  // agree with the implementation, and the narrow layer stays narrow. That shape carries extra
  // weight, and only that shape does - a project with no compiled tier is not penalised for it,
  // it just does not collect the preference.
  const threeTiers = !!(hasCore && hasJudge && coreLang && judgeLang && coreLang !== judgeLang && COMPILED_LANGS.has(coreLang));

  // coverage says how much of each dimension is a field check rather than a reading of prose.
  // Three are read off numbers the map measured; path-dependence is a wording test; compromise
  // is half measurable and half not (the age of a drift needs history). A score without this
  // would let a reader take all five for the same kind of evidence.
  const dimensions = [
    { id: "health", weight: "+", score: health, coverage: "verified", note: scored.length ? `${scored.length} declared language(s), ${scored.filter((id) => states[id] === "ready").length} in the catalogue and ready, ${scored.filter((id) => byTree(id) && !knownHere(id)).length} unlisted but present in the tree${unscored.length ? `, ${unscored.join(", ")} left out (neither in the catalogue nor in the tree)` : ""}${toolRows ? `, ${toolRows} row(s) declared kind=tool and not scored` : ""}${healthUnknown ? `, ${healthUnknown} unreadable (no catalogue passed)` : ""}` : "no language is named" },
    { id: "rigour", weight: "+", score: separated, coverage: "verified", note: separated === 1 ? "the judge is a different language from the core" : separated === 0.4 ? "the judge is the same language as the core - it can only agree with itself" : "one of the two slots is unnamed" },
    { id: "layering", weight: "+", score: layering, coverage: "verified", note: `${hasCore ? "core" : "no core"}, ${hasJudge ? "judge" : "no judge"}, specialised ${hasSpecial ? "answered" : "missing"}${threeTiers ? " - three tiers with a compiled core, which carries the preference weight" : ""}` },
    { id: "path-dependence", weight: "-", score: pathDependence, coverage: citeCoverage, note: `${generic} of ${whyRows.length} reason(s) name only generic virtues, ${inherited} are inherited by resemblance${citations.length ? `; ${citations.length - citeMiss} of ${citations.length} citation(s) resolve in the tree${citeMiss ? `, and ${citations.filter((c) => !c.resolved).map((c) => c.rel).join(", ")} do not` : ""}` : " and no reason cites a path at all"}` },
    { id: "compromise", weight: "-", score: compromise, coverage: gapDays === null ? "partial" : "verified", note: `${costlyRejects} language(s) turned down for cost rather than fit; the declared core ${drift ? "is not the one the tree delivers" : "is the one the tree delivers"}${gapDays === null ? ", and how long that has been true needs history this reading does not have" : `, and the gap is ${gapDays} day(s) old (declaration first recorded ${declared === null ? "unknown" : declared + " day(s) ago"}, blueprint last revised ${age === null ? "unknown" : age + " day(s) ago"})`}` },
  ];
  // Weights: a fault costs more than a virtue earns, because a language group is chosen once and
  // lived with - so the two subtracting dimensions carry 1.5 against the three adding ones at 1.
  // The layering preference adds 1.25 on top when the three-tier shape is present.
  const WEIGHTS = { health: 1, rigour: 1, layering: threeTiers ? 1.25 : 1, "path-dependence": 1.5, compromise: 1.5 };
  const weightOf = (id) => WEIGHTS[id] || 1;
  const total = dimensions.reduce((sum, d) => {
    const value = d.weight === "-" ? 1 - d.score : d.score;
    return sum + value * weightOf(d.id);
  }, 0) / dimensions.reduce((sum, d) => sum + weightOf(d.id), 0);
  const score = Number(total.toFixed(3));
  const hit = BANDS.find((b) => score >= b.at) || BANDS[BANDS.length - 1];
  return {
    score,
    band: hit.band,
    coverage: {
      verified: dimensions.filter((d) => d.coverage === "verified").map((d) => d.id),
      inferred: dimensions.filter((d) => d.coverage === "inferred").map((d) => d.id),
      partial: dimensions.filter((d) => d.coverage === "partial").map((d) => d.id),
    },
    why: score >= 1
      ? "every dimension is full - no lower requirement anywhere in the blueprint"
      : `${dimensions.filter((d) => (d.weight === "-" ? d.score > 0 : d.score < 1)).map((d) => d.id).join(", ")} are what keep this off the top band`,
    dimensions,
  };
}


//
// SKIP_DIRS keeps compiled output and vendor trees out of the dependency graph on purpose. But a file
// that exists is a file somebody has to maintain or delete, so "the map" answered with only the
// reachable part is a report about the graph wearing the name of a report about the project. This
// inventory lists every file except .git and node_modules - the two that are genuinely not content -
// and marks each one with whether the graph reached it and, when it did not, which directory name in
// SKIP_DIRS explains that.
//
// Himeyuri is the case that forced this: its launcher lives in bin/hmyr.mjs, and bin is in SKIP_DIRS,
// so the one file a user runs first was absent from a map that said 694 files.
//
// Three directory names are folded rather than listed: the version store, installed dependencies and
// the run-time cache. They are not content - nobody maintains a cache entry - and on Himeyuri the
// cache alone is 6328 of 7022 files, which would bury the other 694 under a listing of its own
// leftovers. Everything else, dist and build and bin included, is listed one file at a time: those
// can hold something somebody has to account for, and 700 rows is a listing, not a flood.
const INVENTORY_OMIT = new Set([".git", "node_modules", ".cache"]);

function countFiles(dir) {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) n++;
    }
  }
  return n;
}

export function inventory(root, map) {
  const files = [];
  const omitted = [];
  const walk = (current, relative) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (INVENTORY_OMIT.has(entry.name)) omitted.push({ path: rel, files: countFiles(full) });
        else walk(full, rel);
      } else if (entry.isFile()) {
        if (isIndexArtifact(entry.name)) continue;
        const node = map.nodes.get(rel);
        const segments = rel.split("/");
        const skippedBy = segments.slice(0, -1).find((x) => SKIP_DIRS.has(x)) || null;
        let bytes = 0;
        try {
          bytes = fs.statSync(full).size;
        } catch {
          bytes = 0;
        }
        files.push({
          path: rel,
          bytes,
          // lines and language only for the files the graph read; null means "not analysed", which is
          // different from zero and must not be read as an empty file.
          lines: node ? node.lines : null,
          language: node ? node.language : null,
          test: node ? node.test : isTest(rel),
          dependedOnBy: node ? node.in.length : 0,
          mapped: Boolean(node),
          skippedBy,
        });
      }
    }
  };
  walk(root, "");
  files.sort((a, b) => a.path.localeCompare(b.path));
  const mapped = files.filter((f) => f.mapped).length;
  return {
    total: files.length,
    mapped,
    unmapped: files.length - mapped,
    bytes: files.reduce((n, f) => n + f.bytes, 0),
    omitted,
    files,
  };
}

// ---- what the project reaches for outside itself ----
//
// The graph already knows which specifiers it could not resolve inside the project, and until now that
// knowledge was collapsed into one number. It is the part an update has to watch most carefully: an
// outside path can be renamed, deleted or moved by somebody who has never heard of this repository,
// and nothing here would turn red. So each one is listed with its kind and, for the kinds where it
// makes sense, whether it is still there.
//
// Kinds are separated because the handling differs: builtin cannot be missing, package needs a
// resolution rule this map does not own, absolute and relative-outside can be stat'ed today.
function classifySpecifier(specifier, language) {
  const s = String(specifier);
  if (s.startsWith("node:")) return "builtin";
  // The language of the file doing the including says more than the name does. A C source includes
  // headers, and no reading of "stdio.h" can tell a system header from a project file - but the fact
  // that a .c file asked for it can. Same for a Python import: the standard library and a vendored
  // module look identical by name.
  if (language === "c") return "header";
  if (language === "py") return "python-module";
  if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("\\\\") || s.startsWith("/")) return "absolute";
  if (s.startsWith(".")) return "relative-outside";
  if (s.includes("/") || s.includes("\\")) return "path-like";
  return "package";
}

export function outbound(map) {
  const bySpecifier = new Map();
  for (const node of map.nodes.values()) {
    for (const specifier of node.external) {
      if (!bySpecifier.has(specifier)) {
        bySpecifier.set(specifier, {
          specifier,
          kind: classifySpecifier(specifier, node.language),
          from: [],
          fromTests: 0,
          resolved: null,
          exists: null,
        });
      }
      const row = bySpecifier.get(specifier);
      row.from.push(node.relative);
      // How many of the referring files are tests. A name that only a test mentions is usually a
      // fixture the test invented, and that is worth seeing before treating it as a real dependency.
      if (node.test) row.fromTests++;
    }
  }
  const list = [...bySpecifier.values()];
  for (const item of list) {
    // Is it actually inside the project? A path that exists relative to the root is not an outside
    // dependency at all - it is a file the graph could not reach, and the usual reason is that its
    // directory sits in the skip table. Himeyuri is the case: bin/ is skipped, so its launcher was
    // reported here as though it came from somewhere else. Saying "inside" separates a real outside
    // dependency from a blind spot of the walk.
    try {
      const isRelative = !/^[A-Za-z]:[\\/]/.test(item.specifier) && !item.specifier.startsWith("file://") && !item.specifier.startsWith("\\\\");
      item.insideProject = isRelative ? fs.existsSync(path.join(map.root, item.specifier)) : false;
    } catch {
      item.insideProject = false;
    }
    if (item.kind === "absolute" || item.kind === "relative-outside") {
      try {
        const base = path.dirname(path.join(map.root, item.from[0]));
        const abs = item.kind === "absolute" ? item.specifier : path.resolve(base, item.specifier);
        item.resolved = abs;
        item.exists = fs.existsSync(abs);
      } catch {
        item.exists = false;
      }
    }
  }
  list.sort((a, b) => (a.kind === b.kind ? a.specifier.localeCompare(b.specifier) : a.kind.localeCompare(b.kind)));
  /** @type {Record<string, number>} */
  const kinds = {};
  for (const item of list) kinds[item.kind] = (kinds[item.kind] || 0) + 1;
  // Reported as missing only when the project does not have it either. A specifier that resolves inside the
  // project is a file the walk could not reach - the comment above says so - and counting it as a broken
  // outside reference contradicts that reading. Measured on this repository: check-isolation.mjs names
  // .isolation.local.json, which is at the root rather than beside the script, so the relative resolution
  // failed while the file was there all along.
  const missing = list.filter((item) => item.exists === false && item.insideProject !== true).map((item) => item.specifier);
  return { total: list.length, kinds, missing, items: list };
}

// ---- the plan: what the project is trying to become ----
//
// A map of files answers what a project is made of. It cannot answer what the project is for, and those
// two questions get asked together by anyone deciding what to do next. So the map reads a plan file when
// the repository keeps one and turns it into the same kind of network the code gets: goals with parents
// and order, goals linked to the files they touch, goals linked to the suites that judge them.
//
// The plan is data in the repository, not a format parsed out of prose. Prose can say a hundred things,
// and every reading of it is an interpretation; a file with one record per goal can be checked. A goal
// naming a test that is not there, a directory that has been deleted, or a parent that does not exist is
// a broken record, and this reports it rather than smoothing it over.
//
// Three files are looked for, so a project can choose where to keep it: design/PLAN.json for a
// repository with a design directory, PLAN.json at the root, or .project-plan.json beside the sources.
// What a specialised layer looks like on disk. A `languagePlan.specialised` entry naming a language is a
// claim that the project contains that layer; when the map has seen no file of those extensions, the claim
// is empty and is reported. Only the layers whose files are recognisable by extension are listed here - a
// language this table does not know is a claim the reader cannot check, which is different from a false one,
// and it is left alone rather than guessed at.
const SPECIALISED_EXTENSIONS = {
  asm: [".asm", ".s", ".inc", ".nasm"],
  assembly: [".asm", ".s", ".inc", ".nasm"],
  nasm: [".asm", ".inc", ".nasm"],
  verilog: [".v", ".sv", ".svh", ".vh"],
  systemverilog: [".sv", ".svh"],
  vhdl: [".vhd", ".vhdl"],
  cuda: [".cu", ".cuh"],
  hlsl: [".hlsl", ".fx", ".fxh"],
  glsl: [".glsl", ".vert", ".frag", ".comp", ".geom"],
  wgsl: [".wgsl"],
  metal: [".metal"],
  opencl: [".cl"],
  linker: [".ld", ".lds", ".sct"],
};

const PLAN_FILES = ["design/PLAN.json", "PLAN.json", ".project-plan.json"];

// Whether one file can reach another through the import graph, forward (a test importing what it judges)
// or backward (what it judges importing it). An indirection of any length counts: a suite that imports a
// harness which imports the module is judging that module, and refusing to see that would call a real
// criterion weak.
function reaches(map, start, target, backward) {
  if (!map || !map.nodes) return false;
  if (!map.nodes.has(start) || !map.nodes.has(target)) return false;
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    const here = queue.shift();
    const node = map.nodes.get(here);
    if (!node) continue;
    const next = backward ? node.in : node.out;
    for (const step of next) {
      if (step === target) return true;
      if (seen.has(step)) continue;
      seen.add(step);
      queue.push(step);
    }
  }
  return false;
}

export function readPlan(root, map) {
  let file = null;
  for (const candidate of PLAN_FILES) {
    const full = path.join(root, candidate);
    if (fs.existsSync(full)) {
      file = full;
      break;
    }
  }
  if (!file) return null;
  const relative = path.relative(root, file).split(path.sep).join("/");
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { source: relative, error: "cannot read the plan: " + String((e && e.message) || e) };
  }

  const rows = Array.isArray(raw.goals) ? raw.goals : [];
  const languagePlan = raw.languagePlan && typeof raw.languagePlan === "object" ? raw.languagePlan : null;
  const byId = new Map();
  const missing = [];
  const edges = [];
  const goalFiles = [];

  const goals = rows.map((row, index) => {
    const id = String(row.id || "goal-" + index);
    const touches = Array.isArray(row.touches) ? row.touches.map(String) : [];
    const files = new Set();
    for (const touch of touches) {
      const clean = touch.split("\\").join("/").replace(/\/+$/, "");
      let stat = null;
      try {
        stat = fs.statSync(path.join(root, clean));
      } catch {
        stat = null;
      }
      if (!stat) {
        missing.push({ goal: id, kind: "touches", path: touch });
        continue;
      }
      if (stat.isDirectory()) {
        // A directory stands for everything under it that the graph knows about. Files that exist but
        // sit in a skipped directory are deliberately not pulled in: a goal naming a directory should
        // not silently grow to cover build output.
        const prefix = clean + "/";
        for (const rel of map.nodes.keys()) if (rel.startsWith(prefix)) files.add(rel);
      } else {
        files.add(clean);
      }
    }
    const verifiedBy = Array.isArray(row.verifiedBy) ? row.verifiedBy.map(String) : [];
    const tests = [];
    for (const t of verifiedBy) {
      const clean = t.split("\\").join("/");
      let exists = map.nodes.has(clean);
      if (!exists) {
        try {
          exists = fs.existsSync(path.join(root, clean));
        } catch {
          exists = false;
        }
      }
      if (exists) tests.push(clean);
      else missing.push({ goal: id, kind: "verifiedBy", path: t });
    }
    // A criterion that exists but cannot reach the goal is worse than a missing one: the file is there,
    // the suite runs, and nothing about this goal is exercised. The graph decides it rather than a reading
    // of titles. A test the graph never saw is reported apart instead of as a failure - it may sit in a
    // directory the walk skips, and calling that "does not reach" would be a guess wearing a verdict's
    // clothes.
    const weakTests = [];
    const unknownTests = [];
    if (map && map.nodes && files.size) {
      const owned = [...files];
      // A suite does not have to import what it judges: this repository's selfcheck spawns a node process
      // and loads the plugin there, so the import graph has no edge and the graph alone called every
      // criterion in this project weak - twenty of twenty, which is a signal with no discrimination. A
      // suite that names the file it runs is judging it, so the text is checked too. Only the relative
      // path counts; matching a bare file name would hit every index.js in the tree.
      const seenText = new Map();
      const names = (testPath, targetPath) => {
        let text = seenText.get(testPath);
        if (text === undefined) {
          try {
            text = fs.readFileSync(path.join(root, testPath), "utf8");
          } catch {
            text = "";
          }
          seenText.set(testPath, text);
        }
        return text !== "" && text.includes(targetPath);
      };
      for (const t of tests) {
        if (!map.nodes.has(t)) {
          unknownTests.push(t);
          continue;
        }
        if (!owned.some((f) => reaches(map, t, f, false) || names(t, f))) weakTests.push(t);
      }
    }
    const goal = {
      id,
      title: String(row.title || ""),
      scope: String(row.scope || "task"),
      status: String(row.status || "open"),
      parent: row.parent ? String(row.parent) : null,
      after: Array.isArray(row.after) ? row.after.map(String) : [],
      source: row.source ? String(row.source) : null,
      notes: row.notes ? String(row.notes) : null,
      files: [...files].sort(),
      tests,
      // What the plan claims to be judged by, held against the dependency graph. `weakTests` name files
      // that exist but cannot reach anything this goal owns; `unknownTests` name files the graph has no
      // node for. Both are observations, not failures: a goal whose work is a document has no code to
      // reach, and the reader knows that better than the graph does.
      weakTests,
      unknownTests,
    };
    for (const f of goal.files) goalFiles.push({ goal: id, file: f });
    if (goal.parent) edges.push({ from: goal.parent, to: id, kind: "parent" });
    for (const a of goal.after) edges.push({ from: a, to: id, kind: "after" });
    byId.set(id, goal);
    return goal;
  });

  // An edge pointing at a goal that is not in the file is the same kind of broken record as a test that
  // is not there: the network claims a relationship it cannot resolve.
  for (const edge of edges) {
    if (!byId.has(edge.from)) missing.push({ goal: edge.to, kind: edge.kind, path: edge.from });
  }

  // The plan contradicting itself: a third kind of broken record, and the one no file can settle.
  // `after` declares which goal has to come first and `status` declares what is already finished, so two
  // shapes make the two declarations impossible to hold at once. A cycle says neither of two goals can be
  // first; a goal marked done while one it was waiting for is not says the waiting did not happen. These
  // are kept apart from `missing` (a named path is gone) and from `unverified` (a path is there and does
  // not do the job) because their evidence is the file's own sentences rather than the disk: a reader who
  // sees one of these has to change the plan, and a reader who sees the other two has to change the code.
  // `blocked` and `active` both count as not done - a goal being worked on has not finished.
  const conflicts = [];
  {
    /** @type {Map<string, string[]>} */
    const afterAdj = new Map();
    for (const edge of edges) {
      if (edge.kind !== "after" || !byId.has(edge.from) || !byId.has(edge.to)) continue;
      const list = afterAdj.get(edge.from);
      if (list) list.push(edge.to);
      else afterAdj.set(edge.from, [edge.to]);
    }
    // Three colours rather than a repeated sweep: a cycle has to be reported as the ring it is, and the
    // ancestor stack is what turns "this id was seen before" into a path a reader can follow. A ring met
    // twice is reported once, by the closing text.
    const WHITE = 0;
    const GREY = 1;
    const BLACK = 2;
    const colour = new Map();
    for (const id of byId.keys()) colour.set(id, WHITE);
    const stack = [];
    const rings = new Set();
    const walk = (id) => {
      colour.set(id, GREY);
      stack.push(id);
      for (const next of afterAdj.get(id) || []) {
        const c = colour.get(next);
        if (c === GREY) {
          const at = stack.indexOf(next);
          const ring = (at >= 0 ? stack.slice(at) : [next]).concat([next]);
          const text = ring.join(" -> ");
          if (!rings.has(text)) {
            rings.add(text);
            conflicts.push({ kind: "afterCycle", goal: next, path: text });
          }
        } else if (c === WHITE) {
          walk(next);
        }
      }
      stack.pop();
      colour.set(id, BLACK);
    };
    for (const id of byId.keys()) if (colour.get(id) === WHITE) walk(id);
    for (const goal of goals) {
      if (goal.status !== "done") continue;
      for (const a of goal.after) {
        const before = byId.get(a);
        if (!before || before.status === "done") continue;
        conflicts.push({ kind: "afterOrder", goal: goal.id, path: a + " (" + before.status + ") before " + goal.id + " (done)" });
      }
    }
  }

  // A languagePlan names a decision, and a decision can point at nothing. `core.root` naming a directory
  // that is not there is the same broken record as a touched path that is gone: the file claims the
  // project is built in src/ and there is no src/. What this does NOT judge is whether the declared
  // language matches the lines - that is a judgement about the project rather than a missing path, and it
  // belongs to assessProject, which reads both sides. Keeping the two apart is why a plan can be honest
  // while a project is mid-migration.
  if (languagePlan) {
    const roots = [];
    if (languagePlan.core && languagePlan.core.root) roots.push(["core", languagePlan.core.root]);
    if (languagePlan.scaffold && languagePlan.scaffold.root) roots.push(["scaffold", languagePlan.scaffold.root]);
    for (const s of Array.isArray(languagePlan.specialised) ? languagePlan.specialised : []) {
      if (s && s.root) roots.push(["specialised:" + String(s.language || "?"), s.root]);
    }
    for (const [where, rel] of roots) {
      // The path is reported as written (only the separators normalised): a plan saying `src/` should be
      // echoed back as `src/`, so a reader can find the sentence in the file without translating it.
      const clean = String(rel).split("\\").join("/");
      let ok = false;
      try {
        ok = fs.existsSync(path.join(root, clean));
      } catch {
        ok = false;
      }
      if (!ok) missing.push({ goal: "(languagePlan)", kind: "languagePlan", path: `${clean} (${where}.root)` });
    }
    // One step further in: the root may exist and still hold nothing of that language. This holds the
    // declaration against the extensions the map actually saw, so "we have an assembly layer" is checked
    // against files rather than against a directory name that happens to exist.
    const seenExtensions = new Set();
    for (const node of map.nodes.values()) if (node.extension) seenExtensions.add(String(node.extension).toLowerCase());
    for (const s of Array.isArray(languagePlan.specialised) ? languagePlan.specialised : []) {
      if (!s || !s.language) continue;
      const key = String(s.language).toLowerCase().replace(/[^a-z]/g, "");
      const exts = SPECIALISED_EXTENSIONS[key];
      if (!exts) continue;
      if (!exts.some((ext) => seenExtensions.has(ext))) {
        missing.push({
          goal: "(languagePlan)",
          kind: "languagePlan",
          path: `${s.language} (specialised, but no ${exts.slice(0, 3).join("/")} file in the map)`,
        });
      }
    }
  }

  /** @type {Record<string, number>} */
  const byStatus = {};
  /** @type {Record<string, number>} */
  const byScope = {};
  for (const goal of goals) {
    byStatus[goal.status] = (byStatus[goal.status] || 0) + 1;
    byScope[goal.scope] = (byScope[goal.scope] || 0) + 1;
  }

  // The judged-but-unreachable list, flattened for the caller who wants it as one answer rather than as
  // one field per goal. Kept beside `missing` and deliberately not merged into it: `missing` means a path
  // the plan names is not there, this means a path is there and does not do what the plan says it does.
  const unverified = [];
  for (const goal of goals) {
    for (const test of goal.weakTests) unverified.push({ goal: goal.id, kind: "weakTest", path: test });
    for (const test of goal.unknownTests) unverified.push({ goal: goal.id, kind: "unknownTest", path: test });
  }

  // The five sections a project map is made of. Three live in this file next to the goals, two are
  // the goals themselves: `structure` is the layout convention (what lives where and why; the live
  // file/edge picture is what op=map computes), `units` is the detail per goal, `plan` is the goal
  // network, `status` is the overall state with its metrics, and `environment` is the world outside
  // the repository - tools, runtimes, borrowed pieces. A `sections` declaration says which of the
  // five this file covers; declaring one and then not writing it is a broken record like the rest.
  const SECTION_NAMES = ["structure", "units", "status", "plan", "environment", "conventions"];
  const covered = new Set();
  if (raw.status && typeof raw.status === "object") covered.add("status");
  if (raw.structure && typeof raw.structure === "object") covered.add("structure");
  if (raw.environment && typeof raw.environment === "object") covered.add("environment");
  // The conventions section is the one an incoming session needs most and can derive least: what is
  // true about this project but written down nowhere in its code. It counts as covered only when it
  // carries entries, so an empty object is an absent section rather than a satisfied one.
  if (raw.conventions && typeof raw.conventions === "object" && Array.isArray(raw.conventions.entries) && raw.conventions.entries.length) {
    covered.add("conventions");
  }
  if (goals.length) {
    covered.add("units");
    covered.add("plan");
  }
  let declaredSections = null;
  if (Array.isArray(raw.sections)) {
    declaredSections = [];
    for (const s of raw.sections.map(String)) {
      if (!SECTION_NAMES.includes(s)) {
        missing.push({ goal: "(sections)", kind: "sections", path: s });
        continue;
      }
      declaredSections.push(s);
      if (!covered.has(s)) missing.push({ goal: "(sections)", kind: "sections", path: s + " (declared but absent)" });
    }
  }
  // The structure section names directories in the repository, so those paths must exist; the
  // environment section describes the world outside and is carried through as written.
  if (raw.structure && raw.structure.entries && typeof raw.structure.entries === "object") {
    for (const dir of Object.keys(raw.structure.entries)) {
      const clean = dir.split("\\").join("/");
      if (!fs.existsSync(path.join(root, clean))) {
        missing.push({ goal: "(structure)", kind: "structure", path: clean });
      }
    }
  }
  // A convention's `where` names the files that make it true. If one of them is gone, the convention is
  // describing something that has already changed - the most dangerous kind of stale note, because it
  // still reads as current advice. Checked the same way the structure section's directories are.
  if (raw.conventions && Array.isArray(raw.conventions.entries)) {
    for (const entry of raw.conventions.entries) {
      const where = entry && Array.isArray(entry.where) ? entry.where : [];
      for (const p of where) {
        const clean = String(p).split("\\").join("/");
        if (!fs.existsSync(path.join(root, clean))) {
          missing.push({ goal: "(conventions)", kind: "conventions", path: clean });
        }
      }
    }
  }
  return {
    source: relative,
    title: raw.title ? String(raw.title) : null,
    total: goals.length,
    byStatus,
    byScope,
    goals,
    edges,
    goalFiles,
    missing,
    unverified,
    // The third list, beside the two above and deliberately not merged with either: these are claims in
    // the plan that cannot all be true of the plan itself, so the file is what has to change.
    conflicts,
    sections: [...covered].sort(),
    declaredSections,
    status: raw.status && typeof raw.status === "object" ? raw.status : null,
    structure: raw.structure && typeof raw.structure === "object" ? raw.structure : null,
    environment: raw.environment && typeof raw.environment === "object" ? raw.environment : null,
    // The conventions an incoming session cannot derive: a dispatch that hides an implementation, a
    // registration that must happen twice, a file that must not be rewritten by a tool. They are
    // carried through as written; whether their `where` paths still exist is checked below.
    conventions: raw.conventions && typeof raw.conventions === "object" ? raw.conventions : null,
    // The sixth block, and the only one that records a decision rather than a description: what this
    // project is written in and why. It is carried through exactly as written, and its roots are checked
    // for existence above; whether the declared language still matches the lines is assessProject's
    // question, not this reader's.
    languagePlan,
  };
}

// The blast radius: walk "who imports me" backwards and hand back the files that would move, split into the
// ones a test suite owns.
export function affectedBy(map, target) {
  const clean = String(target || "").split(path.sep).join("/");
  if (!map.nodes.has(clean)) return null;
  const seen = new Set([clean]);
  const queue = [clean];
  while (queue.length) {
    const current = queue.pop();
    for (const from of map.nodes.get(current).in) {
      if (!seen.has(from)) {
        seen.add(from);
        queue.push(from);
      }
    }
  }
  const all = [...seen];
  const rest = all.filter((x) => x !== clean);
  return {
    target: clean,
    changed: rest.length,
    files: rest,
    tests: rest.filter((x) => map.nodes.get(x).test),
    direct: map.nodes.get(clean).in,
  };
}

// The one entry point a tool needs: give it op and arguments, get back a shape that can be written out as is.
//
// The return type is deliberately a discriminated union on `ok` rather than one object with optional
// fields: every op either answers with a reading or refuses with a reason, never with half of both, and
// without the literal `true`/`false` a caller's `if (!view.ok)` narrows nothing - an earlier version
// widened to plain boolean across the five ops, so every consumer had to assert its way past the check
// it had just performed. The open index signature keeps the per-op fields unchecked, which is honest:
// this many op shapes are not worth a hand-maintained interface.
/** @typedef {Object<string, any> & { ok: true, root: string, op: string }} ProjectMapAnswer */
/** @typedef {Object<string, any> & { ok: false, root: string, op: string, error: string }} ProjectMapRefusal */
// The plan's goals are not copied into the level-1 index. Measured on this repository 2026-12-06: the
// `plan` block was 42,529 bytes of a 63,793-byte index, so two thirds of the artifact was a second copy
// of design/PLAN.json and a reader who opened the index paid for the same 27 goals twice. What the index
// needs from the plan is the judgement - how many goals, in what state, which records are broken - not
// the goals themselves.
//
// This is not a summary of the decision. The decision stays whole in PLAN.json, which is the only copy
// and the only place a person can edit it; the index says which file it read and what that file said in
// aggregate, so the index can be checked without being duplicated. op=plan is the reader for the goals.
function planDigest(plan) {
  if (!plan || typeof plan !== "object") return null;
  const goals = Array.isArray(plan.goals) ? plan.goals : [];
  return {
    source: plan.source || null,
    total: goals.length,
    byStatus: plan.byStatus || {},
    byScope: plan.byScope || null,
    // The three broken-record counts are a judgement about the plan rather than a copy of it, which is
    // what a reader came for, so they stay.
    broken: {
      missing: Array.isArray(plan.missing) ? plan.missing.length : 0,
      unverified: Array.isArray(plan.unverified) ? plan.unverified.length : 0,
      conflicts: Array.isArray(plan.conflicts) ? plan.conflicts.length : 0,
    },
    sections: plan.sections || [],
    readGoalsWith: "op=plan",
  };
}

/**
 * @param {string} root
 * @param {object} [options]
 * @returns {ProjectMapAnswer | ProjectMapRefusal}
 */
export function projectMap(root, options = {}) {
  // One artifact, one name, at every level: PROJECT INDEX-L1-<project> for one project,
  // PROJECT INDEX-L2-<workspace> for one workspace, PROJECT INDEX-L3-DSH for everything this host has
  // run in. The label travels with the reading so two maps can be compared, cached, filed or discussed
  // by the name they carry rather than by the order they happened to be produced in. It is derived from
  // the root rather than configured, so the same project always produces the same name.
  const label = "PROJECT INDEX-L1-" + (path.basename(root) || String(root));
  // A root that is not there is not an empty project. The difference matters because every reading below -
  // a blank verdict, zero files, no plan file - is exactly what an empty directory produces, so a typo in
  // the path answers with a sentence someone will believe. Measured on one: D:/himeyri instead of
  // D:/himeyuri returned ok:true, verdict blank and 0 files, and read as a repository without a plan.
  let rootStat = null;
  try {
    rootStat = fs.statSync(root);
  } catch {
    rootStat = null;
  }
  if (!rootStat || !rootStat.isDirectory()) {
    return { ok: false, label, root, op: options.op || "map", error: "not a directory: " + String(root) };
  }
  const map = buildMap(root, options);
  const op = options.op || "map";
  if (op === "affects") {
    // A change usually touches several files, and the question asked afterwards is which suites the set
    // makes necessary - not which one file does. So this takes a list, merges the blast radii, and keeps
    // the reason for each suite: the file whose change required it. A list without reasons invites
    // running everything "to be safe", which is the habit this map exists to replace.
    const targets = String(options.file || "")
      .split(",")
      .map((s) => s.trim().split("\\").join("/"))
      .filter(Boolean);
    if (!targets.length) {
      return { ok: false, label, root, op, error: "op=affects needs file=<path>; comma-separate it for several" };
    }
    const unknown = [];
    const each = [];
    for (const target of targets) {
      const one = affectedBy(map, target);
      if (!one) unknown.push(target);
      else each.push(one);
    }
    if (!each.length) {
      return { ok: false, label, root, op, error: "no such file in the project: " + unknown.join(", "), summary: summarise(map) };
    }
    const files = new Set();
    const direct = new Set();
    const reasons = new Map();
    for (const one of each) {
      for (const f of one.files) files.add(f);
      for (const d of one.direct) direct.add(d);
      for (const t of one.tests) {
        if (!reasons.has(t)) reasons.set(t, new Set());
        reasons.get(t).add(one.target);
      }
    }
    // The plan says which goals a set of files belongs to, and a goal whose files moved is a goal whose
    // judgement has to run. That is the link between "what I changed" and "what was this supposed to
    // achieve", and without it the suite list is complete but unexplained.
    const plan = readPlan(root, map);
    const goals = [];
    if (plan && Array.isArray(plan.goals)) {
      const touched = new Set([...targets, ...files]);
      for (const goal of plan.goals) {
        const hits = goal.files.filter((f) => touched.has(f));
        if (!hits.length) continue;
        goals.push({ id: goal.id, title: goal.title, status: goal.status, because: hits.slice(0, 12), tests: goal.tests });
      }
    }
    return {
      ok: true,
      label,
      root,
      op,
      targets,
      unknown,
      changed: files.size,
      files: [...files].sort(),
      direct: [...direct].sort(),
      tests: [...reasons.keys()].sort(),
      reasons: [...reasons.entries()]
        .map(([test, why]) => ({ test, because: [...why].sort() }))
        .sort((a, b) => a.test.localeCompare(b.test)),
      goals,
    };
  }
  const inv = inventory(root, map);
  const out = outbound(map);
  const plan = readPlan(root, map);
  // The language assessment belongs to the index, in both of its halves: what the lines say, and what the
  // plan declared. Keeping only the measured half would hide the migration case, and keeping only the
  // declared half would hide a plan nobody has revised since the code moved on.
  const suggestedLanguage = suggestLanguagePlan(map, options.languages, plan && plan.languagePlan, {
    planAgeDays: planAgeDays(root, plan && plan.source),
    declaredDays: declaredDays(root, plan && plan.source),
    root,
  });
  // The assessment rides on every reading that can carry it, because "what is this project like" is
  // asked together with "what is it made of" and "what is it for". It is computed from the same three
  // pieces, and it is handed the same suggestion the answer will carry, so the drift sentence and the
  // agreement field are one judgement rather than two that can disagree.
  const assessment = assessProject(map, inv, out, plan, suggestedLanguage);
  const declaredLanguage = plan && plan.languagePlan && typeof plan.languagePlan === "object" ? plan.languagePlan : null;
  // Three shapes, because the three uses differ. op=map is the glance: summary, the file count the graph
  // reached, the full list of what it did not reach, and the goals with their networks. op=inventory is
  // the ledger: every file with its size, lines and dependents, plus every outside path the project
  // reaches for - the thing to diff between two readings when asking what moved. op=plan is the goal
  // network alone, for when the question is what comes next rather than what exists.
  if (op === "inventory") {
    return { ok: true, label, root, op, inventory: inv, outbound: out, plan };
  }
  if (op === "plan") {
    return { ok: true, label, root, op, plan, assessment };
  }
  return {
    ok: true,
    label,
    root,
    op: "map",
    ...summarise(map),
    inventory: {
      total: inv.total,
      mapped: inv.mapped,
      unmapped: inv.unmapped,
      bytes: inv.bytes,
      omitted: inv.omitted,
      unmappedFiles: inv.files.filter((f) => !f.mapped).map((f) => ({ path: f.path, bytes: f.bytes, skippedBy: f.skippedBy })),
    },
    outbound: out,
    plan: planDigest(plan),
    assessment,
    languagePlan: {
      suggested: suggestedLanguage,
      declared: declaredLanguage,
      agreement: languageAgreement(declaredLanguage, suggestedLanguage),
      // The five-band rating of the combination itself. It answers a different question from
      // `agreement`: that one compares the declaration with the tree, this one scores the
      // blueprint on five dimensions - three that add, two that subtract.
      rating: suggestedLanguage.rating,
    },
  };
}

// ---------- the second level: every project one workspace answers for ----------
//
// Level 1 answers "what is inside this project". Level 2 answers "which projects does this workspace
// answer for, and what shape is each one in" - a different question, asked about many roots at once, so
// the cost model has to change with it.
//
// Measured on this machine (2026-11-28): a full depth reading of the six projects here costs 41 s,
// because KID alone is 7711 files whose dependencies get parsed (30 s) and himeyuri another 7149 (10 s).
// Plan-only plus a file count costs 1.8 s for the same six. Level 2 therefore reads the plan and counts
// files without opening any of them, and the expensive reading stays behind `deep` - the caller who asks
// for it has asked for it on purpose.
//
// The other thing this level has to get right is that a workspace does not have to contain its
// projects. Here the six live at the drive root while the workspace directory holds only session
// debris, which is exactly the arrangement the acceptance line cares about: the index has to be built
// from what is on disk, not from what the directory nesting suggests.

// Which of the three plan locations this project actually uses, or null. readPlan resolves the same
// list further up; level 2 asks the question far more often (once per project per call), so it gets a
// function of its own rather than repeating the loop at every call site.
function findPlanFile(root) {
  for (const candidate of PLAN_FILES) {
    const full = path.join(root, candidate);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // Absent is the normal case: most directories are not projects.
    }
  }
  return null;
}

function pathIsDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// .git is a file in a worktree and a directory in a clone, so both count as evidence.
function pathIsFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function hasGitMarker(root) {
  return fs.existsSync(path.join(root, ".git"));
}

// The plan alone, without the dependency graph: one small file per project, and the only field of it
// that level 2 needs at a glance is "how many goals, in what state".
function planSummary(root) {
  const file = findPlanFile(root);
  if (!file) return { present: false };
  const relative = path.relative(root, file).split(path.sep).join("/");
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { present: true, file: relative, error: "cannot read the plan: " + String((e && e.message) || e) };
  }
  const rows = Array.isArray(raw.goals) ? raw.goals : [];
  /** @type {Record<string, number>} */
  const byStatus = {};
  /** @type {Record<string, number>} */
  const byScope = {};
  for (const row of rows) {
    const status = String((row && row.status) || "unknown");
    const scope = String((row && row.scope) || "unknown");
    byStatus[status] = (byStatus[status] || 0) + 1;
    byScope[scope] = (byScope[scope] || 0) + 1;
  }
  return {
    present: true,
    file: relative,
    title: raw.title || null,
    goals: rows.length,
    byStatus,
    byScope,
    sections: Array.isArray(raw.sections) ? raw.sections.map(String) : [],
    conventions: raw.conventions && Array.isArray(raw.conventions.entries) ? raw.conventions.entries.length : 0,
    languagePlan: !!(raw.languagePlan && typeof raw.languagePlan === "object"),
  };
}

// Files and bytes, nothing else: no read of any file, no line counting, no import parsing. A symbolic
// link is counted as skipped rather than followed, for the same reason the graph skips it - a junction
// pointing at an ancestor would make this walk run until the stack gives out.
const COUNT_LIMIT = 200000;
function quickScan(root, options = {}) {
  const limit = Number(options.fileLimit) > 0 ? Number(options.fileLimit) : COUNT_LIMIT;
  let files = 0;
  let bytes = 0;
  let newest = 0;
  let oldest = 0;
  let skippedDirs = 0;
  let truncated = false;
  const walk = (dir) => {
    if (truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      // Resource accounting answers "how much disk does this project occupy", so it skips only what no
      // one would call the project's own: a repository's internals and a package cache. The dependency
      // graph's SKIP_DIRS is stricter (bin, dist, vendor), which is right for a graph and wrong here -
      // himeyuri's launcher lives in bin/, and a size reading that cannot see it understates the
      // project it is describing.
      if (INVENTORY_OMIT.has(entry.name)) {
        skippedDirs += 1;
        continue;
      }
      if (entry.isSymbolicLink()) {
        skippedDirs += 1;
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isIndexArtifact(entry.name)) continue;
      files += 1;
      if (files >= limit) {
        truncated = true;
        return;
      }
      try {
        const stat = fs.statSync(full);
        bytes += stat.size;
        if (stat.mtimeMs > newest) newest = stat.mtimeMs;
        if (oldest === 0 || stat.mtimeMs < oldest) oldest = stat.mtimeMs;
      } catch {
        // A file that vanished between readdir and stat is not an error worth failing the reading for.
      }
    }
  };
  walk(root);
  return { files, bytes, newest, oldest, skippedDirs, truncated };
}

// The directory that holds a project's plan is not itself a project. Measured: D:/Yunooka/design was
// reported as its own project with 68 goals, because design/PLAN.json is the very file that makes
// Yunooka a project - the scan found the plan one level down and took the container for the thing.
// A plan tree, a doc tree and a spec tree are metadata about a project, and a subproject is never kept
// inside one of them, so the walk does not descend into them.
const METADATA_DIRS = new Set(["design", "docs", "doc", "spec", "specs"]);

// Whether anything in this directory looks like work someone could have started: a source file in a
// language the graph knows, or a document. A folder of images is not a project anyone forgot to record, and
// reporting it on every reading is how a drift list stops being read. Measured on this machine: mim/derived
// holds icons and pose plates and was listed on every level-2 reading, which is correct and useless.
const DOCUMENT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".rst", ".adoc"]);
function hasSourceFile(root) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (RULE_BY_EXTENSION.has(ext) || DOCUMENT_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

// What makes a directory a project, in the order the evidence is worth trusting: a plan is a decision
// someone wrote down, a package manifest is a build, a repository is a history. Any one of them is
// enough; a directory with none of them is reported as unrecorded rather than silently dropped, because
// "this workspace also holds these" is the fact level 2 exists to surface - and it is only worth surfacing
// when there is something in it that looks like work.
function projectEvidence(root) {
  const hasPlan = findPlanFile(root) !== null;
  const hasPackage = pathIsFile(path.join(root, "package.json"));
  const git = hasGitMarker(root);
  return { hasPlan, hasPackage, git, hasSource: hasSourceFile(root) };
}

export function workspaceMap(root, options = {}) {
  const started = Date.now();
  const abs = path.resolve(root);
  // Level 2 names itself after the workspace, the same way level 1 names itself after the project.
  const label = "PROJECT INDEX-L2-" + (path.basename(abs) || abs);
  if (!pathIsDir(abs)) {
    return { ok: false, label, root: abs, op: "workspace", error: "not a directory: " + abs };
  }
  const deep = options.deep === true;
  const maxDepth = Number(options.depth) > 0 ? Math.min(Number(options.depth), 4) : 2;
  const ignore = new Set((Array.isArray(options.ignore) ? options.ignore : []).map((n) => String(n).toLowerCase()));

  const found = [];
  const seen = new Set();
  const unrecorded = [];
  const missingOnDisk = [];

  const add = (candidateRoot, name, evidence) => {
    const key = candidateRoot.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ name, root: candidateRoot, ...evidence });
  };

  // A workspace may answer for projects that are not under it. Those are given explicitly, and a path
  // that is named but absent is reported: a record of a project is not a project.
  for (const declared of Array.isArray(options.projects) ? options.projects : []) {
    const target = path.resolve(String(declared));
    if (!pathIsDir(target)) {
      missingOnDisk.push({ path: String(declared), reason: "declared for this workspace, not on disk" });
      continue;
    }
    add(target, path.basename(target), projectEvidence(target));
  }

  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.isSymbolicLink()) continue;
      if (SKIP_DIRS.has(entry.name) || ignore.has(entry.name.toLowerCase())) continue;
      if (entry.name.startsWith(".")) continue;
      if (METADATA_DIRS.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      const evidence = projectEvidence(full);
      const isProject = evidence.hasPlan || evidence.hasPackage || evidence.git;
      if (isProject) add(full, entry.name, evidence);
      // Keep descending even inside a project: a repository may hold a branch checkout or a subproject
      // of its own (YunookA lives inside Yunooka and carries its own plan), and a depth-limited walk
      // that stopped at the first project would never see it.
      if (depth + 1 < maxDepth) walk(full, depth + 1);
      else if (!isProject && evidence.hasSource) unrecorded.push({ name: entry.name, root: full });
    }
  };
  walk(abs, 0);

  const projects = [];
  for (const candidate of found) {
    const plan = planSummary(candidate.root);
    const size = quickScan(candidate.root, options);
    /** @type {{ [key: string]: any }} */
    const row = {
      name: candidate.name,
      root: candidate.root,
      inside: path.relative(abs, candidate.root).split(path.sep).join("/") || ".",
      hasPlan: candidate.hasPlan,
      hasPackage: candidate.hasPackage,
      git: candidate.git,
      plan,
      size,
    };
    if (deep) {
      // op=map rather than op=plan: the extra reading is what carries the language rating, and a
      // workspace's question is which of these projects has a language group worth reading. The
      // cost is the graph, and deep already said it would walk every file.
      const reading = projectMap(candidate.root, { op: "map", languages: options.languages || null });
      row.assessment = reading.ok ? reading.assessment : null;
      row.missing = reading.ok && reading.plan ? reading.plan.missing : [];
      row.rating = reading.ok && reading.languagePlan ? reading.languagePlan.rating : null;
      if (!reading.ok) row.readError = reading.error;
    }
    projects.push(row);
  }

  /** @type {Record<string, number>} */
  const byStatus = {};
  for (const row of projects) {
    for (const [status, count] of Object.entries(row.plan.byStatus || {})) {
      byStatus[status] = (byStatus[status] || 0) + count;
    }
  }
  const compact = (row) => ({ name: row.name, root: row.root, files: row.size.files, bytes: row.size.bytes, goals: row.plan.goals || 0 });
  const byBytes = [...projects].sort((a, b) => b.size.bytes - a.size.bytes);
  const byFiles = [...projects].sort((a, b) => b.size.files - a.size.files);
  const byNewest = [...projects].sort((a, b) => b.size.newest - a.size.newest);

  return {
    ok: true,
    label,
    root: abs,
    op: "workspace",
    deep,
    depth: maxDepth,
    projects,
    summary: {
      projects: projects.length,
      withPlan: projects.filter((p) => p.plan.present).length,
      withoutPlan: projects.filter((p) => !p.plan.present).length,
      files: projects.reduce((sum, p) => sum + p.size.files, 0),
      bytes: projects.reduce((sum, p) => sum + p.size.bytes, 0),
      goals: projects.reduce((sum, p) => sum + (p.plan.goals || 0), 0),
      byStatus,
    },
    resources: {
      largestByBytes: byBytes.slice(0, 5).map(compact),
      largestByFiles: byFiles.slice(0, 5).map(compact),
      newest: byNewest.slice(0, 5).map((row) => ({ ...compact(row), at: row.size.newest ? new Date(row.size.newest).toISOString() : null })),
    },
    drift: {
      unrecorded,
      missingOnDisk,
      unreadablePlans: projects.filter((p) => p.plan.error).map((p) => ({ root: p.root, error: p.plan.error })),
      truncatedScans: projects.filter((p) => p.size.truncated).map((p) => p.root),
    },
    tookMs: Date.now() - started,
  };
}

// ---------- the third level: every workspace this host has run in ----------
//
// The list of workspaces is measured, not copied. A DSH session directory is named after the directory
// the session ran in, encoded: `--D-~007EHarumi~007EDesuwa~007E--` decodes to `D:\~Harumi~Desuwa~`.
// Reading those names costs one readdir and needs no session body, which is the difference between a
// listing that is current and a hand-kept table that was accurate when it was written.
//
// Decoding is a guess about an encoding, so every result is held against the disk: a path that does not
// exist is reported rather than believed. The colon is the one place the encoding is lossy on purpose -
// a directory name containing a dash would be read as a path separator - so a failed check is the signal
// that the name should be read from a session body instead.
function decodeWorkspaceDirName(name) {
  let body = String(name);
  if (body.startsWith("--")) body = body.slice(2);
  if (body.endsWith("--")) body = body.slice(0, -2);
  if (!body) return null;
  body = body.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  // The drive letter is followed by the colon in every path this host has written, so the first dash is
  // that colon; every later dash was a backslash when the name was written.
  const firstDash = body.indexOf("-");
  if (firstDash < 1) return null;
  const drive = body.slice(0, firstDash);
  const rest = body.slice(firstDash + 1);
  if (!/^[A-Za-z]$/.test(drive)) return null;
  return drive.toUpperCase() + ":\\" + rest.split("-").join("\\");
}

export function decodeWorkspaceName(name) {
  return decodeWorkspaceDirName(name);
}

// The one function here that writes for output rather than for input. It lives in this module so that the
// file a reader finds and the file a writer produces come from the same place: the name is the label, so
// the caller decides the directory and nothing else, and a level can never be written under another
// level's name.
//
// Every write moves the file's timestamp, including a run that found nothing new. An earlier version tried
// to hold the timestamp still when the reading came out identical, so that the overview's freshness prompt
// would only fire when the numbers moved - and it could not be made honest: a reading carries what this
// machine can build, which is scanned rather than derived, so "identical" is not a property the writer can
// establish. The prompt below therefore fires on every re-measurement, and says so. That is the accurate
// reading of what the timestamps mean.
export function writeIndex(directory, reading) {
  const file = path.join(directory, String(reading.label) + ".json");
  const payload = { ...reading, generatedAt: new Date().toISOString(), generator: "mega-index-map" };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return file;
}

// ---------- the overview a reader needs before the index means anything ----------
//
// An index says what a project is made of; it does not say what the project is FOR. A session that reads
// only the index can list every file and still not know which of them matter, so committing a level-1
// index requires an OPB beside it: one page a person can read in a few minutes and disagree with.
//
// The format is Markdown on purpose. The index is for tools and its JSON is right; the overview is for
// people, and the property that matters for it is that a change to one sentence shows up as one line in
// a diff. A JSON overview would be re-serialised by every editor and reviewed as a wall; an HTML one
// would reflow. Markdown is the only candidate that stays line-oriented, renders everywhere, and can be
// validated by its own headings - which is why the five section names below are English even when the
// prose under them is not: the tool matches the heading, the reader reads the prose.
const OPB_FILE = "OPB.md";
const OPB_SECTIONS = [
  "What this is",
  "Blueprints",
  "Where it stands",
  // The one section the five original ones could not hold: what the project knows but never wrote
  // down. It is not "where it stands" (that is progress) and it is not "how it is judged" (that is
  // the suites) - it is the rules an incoming session cannot derive from the code. Adding it is a
  // migration: every page written before today now reads as missing it, which is the honest state.
  "Conventions",
  "How it is judged",
  "Where to start reading",
];

// A short, stable statement of which goals the plan holds. Deliberately not a timestamp: the overview
// lives inside the project it describes, so editing the page moves the index's numbers and a clock-based
// freshness check never converges - the note in opbStatus records that experiment. Sorted ids and a count
// change when and only when the plan's shape changes, which is the fact a reader of the overview needs:
// "the plan grew and nobody wrote a sentence about it".
function planFingerprint(plan) {
  if (!plan) return createHash("sha256").update("none").digest("hex").slice(0, 16);
  const goals = Array.isArray(plan.goals) ? plan.goals : null;
  if (goals) {
    const ids = goals.map((g) => String((g && g.id) || "")).filter(Boolean).sort();
    return createHash("sha256").update(`${ids.length}:${ids.join(",")}`).digest("hex").slice(0, 16);
  }
  // A digest keeps the plan's shape rather than its rows (see planDigest), and op=opb reads the digest
  // because the Blueprints section needs the rating that only the full reading carries. Reading
  // plan.goals alone therefore hashed the empty string on that path and the fingerprint never moved -
  // a plan could grow and the overview still said "match". Total plus the status split is the shape a
  // reader of the overview is being told about, so that is what the digest path fingerprints.
  const byStatus = plan.byStatus || {};
  const split = Object.keys(byStatus).sort().map((k) => `${k}=${byStatus[k]}`).join(",");
  return createHash("sha256").update(`digest:${plan.total || 0}:${split}`).digest("hex").slice(0, 16);
}

// What is in the overview, and which of the five parts are missing. A present file with the wrong
// headings is not an overview: it is a file whose name says OPB.md, which is exactly the kind of record
// this project exists to refuse.
export function opbStatus(root, plan, suggested = null) {
  const file = path.join(root, OPB_FILE);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { present: false, file: null, missing: [...OPB_SECTIONS], bytes: 0, fingerprint: { recorded: null, current: plan === undefined ? null : planFingerprint(plan), state: "absent" } };
  }
  const missing = OPB_SECTIONS.filter((section) => !new RegExp(`^##\\s+${section}\\s*$`, "mi").test(text));
  // Whether this page still describes the index it was written from is a question this reader cannot
  // answer directly, and an earlier version answered it anyway: it compared the two files' timestamps and
  // reported the overview as stale whenever the index was newer. That comparison never converges here,
  // because the overview lives inside the project it describes - writing the page moves the numbers in the
  // index, so re-measuring after every page edit keeps the index newer for ever. A prompt that is always
  // true is not a prompt.
  //
  // What converges is a fingerprint of the plan's shape, written into the page by the skeleton and
  // compared here. It changes when a goal is added or removed and at no other time, so "the plan changed
  // and the page was not rewritten" becomes a question with an answer. The comparison reports and never
  // repairs: rewriting the line without writing the sentences it stands for is exactly the drift it
  // exists to catch.
  const recorded = (() => {
    const m = /<!--\s*plan-fingerprint:\s*([0-9a-f]+)/i.exec(text);
    return m ? m[1].toLowerCase() : null;
  })();
  // A caller that did not pass the plan asked only "what is in this file", so the comparison is unknown
  // rather than drifting.
  const current = plan === undefined ? null : planFingerprint(plan);
  const state = current === null ? "unknown" : recorded === null ? "unrecorded" : recorded === current ? "match" : "drift";
  // The same convergence argument, applied to a different question: a page that says "excellent"
  // while the group has fallen to "good" is a drift a reader cannot see for themselves, because
  // the number and the prose sit on the same page and agree with each other. Recorded by the
  // skeleton, compared here, never repaired - the sentence has to change, and only a person can.
  const recordedGroup = (() => {
    const m = /<!--\s*language-group:\s*([a-z]+)\s+([0-9.]+)/i.exec(text);
    return m ? { band: m[1].toLowerCase(), score: Number(m[2]) } : null;
  })();
  const currentGroup = suggested && suggested.rating ? { band: suggested.rating.band, score: suggested.rating.score } : null;
  const groupState = currentGroup === null ? "unknown" : recordedGroup === null ? "unrecorded" : recordedGroup.band === currentGroup.band ? "match" : "drift";
  return { present: true, file, missing, bytes: Buffer.byteLength(text, "utf8"), fingerprint: { recorded, current, state }, languageGroup: { recorded: recordedGroup, current: currentGroup, state: groupState } };
}

// A starting page, never a finished one. It fills in what the plan already states - the title, the goals
// by status - and leaves the two parts no tool can know: why the project exists and what its blueprints
// are. Writing those is the work; this only removes the excuse that the file was not there yet.
export function renderOpbSkeleton(root, plan, suggested = null) {
  const title = (plan && plan.title) || path.basename(root);
  const goals = plan && Array.isArray(plan.goals) ? plan.goals : [];
  /** @type {Record<string, string[]>} */
  const byStatus = {};
  for (const goal of goals) {
    const status = String((goal && goal.status) || "unknown");
    if (!byStatus[status]) byStatus[status] = [];
    byStatus[status].push(String((goal && goal.title) || (goal && goal.id) || "unnamed goal"));
  }
  const lines = [];
  lines.push(`# ${title} - OPB`);
  lines.push("");
  lines.push("Overview of the Project and Blueprints. One page, read before the index.");
  lines.push("");
  lines.push("## What this is");
  lines.push("");
  lines.push("<!-- One paragraph. What it is, who it is for, and what it replaces. No adjectives. -->");
  lines.push("");
  lines.push("## Blueprints");
  lines.push("");
  lines.push("<!-- What is being built, layer by layer, and in what order. The index says what exists; this");
  lines.push("     says what it is meant to become. A blueprint that is not yet built belongs here too. -->");
  lines.push("");
  // The titles, not only the counts. A count is already in the status section, so a skeleton that repeats
  // it saves the author nothing - what takes the time is remembering which goals the plan holds. Listed
  // under their state they become the outline the page needs, and each line is where the sentence about
  // what was actually built goes.
  if (goals.length) {
    for (const status of Object.keys(byStatus).sort()) {
      lines.push(`**${status}** (${byStatus[status].length})`);
      lines.push("");
      for (const title of byStatus[status]) lines.push(`- ${title}`);
      lines.push("");
    }
  } else {
    lines.push("- no plan file, so no goal network to start from");
  }
  lines.push("");
  // The language group belongs to the blueprints, not to the status: it says what the project is
  // built out of and why, which is what a blueprint is. The index measures the band; this page is
  // where the decision behind it is read as prose, and where the two can be compared by a reader.
  const rating = suggested && suggested.rating;
  if (rating) {
    // The rating carries this on every path, and the fallback is for an object assembled by hand - a
    // fixture, a cached reading from an older version - rather than a reason to throw while rendering.
    const cov = rating.coverage || { verified: [], inferred: [], partial: [] };
    lines.push(`The language group rates **${rating.band}** at ${rating.score} - ${cov.verified.length} dimension(s) verified against the tree, ${cov.inferred.length} inferred from wording, ${cov.partial.length} partial.`);
    lines.push("");
  }
  lines.push("## Where it stands");
  lines.push("");
  lines.push("<!-- The honest paragraph: what works, what does not, and the next thing to be done. -->");
  lines.push("");
  lines.push("## Conventions");
  lines.push("");
  lines.push("<!-- What this project knows but never wrote down: the rules a newcomer cannot derive");
  lines.push("     from the code, the traps already hit, the choices that look arbitrary and are not.");
  lines.push("     A count of what the plan holds is given when it holds any; the sentences are yours. -->");
  if (plan && plan.conventions) {
    lines.push(`The plan records ${plan.conventions} convention(s) - this section is where they are read as prose, because a convention that lives only in JSON is one nobody opens.`);
    lines.push("");
  }
  lines.push("## How it is judged");
  lines.push("");
  lines.push("<!-- The suites and commands that decide whether a change is correct. Name them; do not");
  lines.push("     describe them in general terms. -->");
  lines.push("");
  lines.push("## Where to start reading");
  lines.push("");
  lines.push("<!-- Three to six files, in the order a newcomer should open them, each with one line on");
  lines.push("     why. This is the section that saves an hour per session. -->");
  lines.push("");
  // The one machine-written line in the page, and the reason a freshness check can exist at all: a
  // timestamp never converges (see opbStatus), a fingerprint does. Editing this line by hand without
  // writing the sentences it stands for is exactly the drift it is here to catch, so the tool reports a
  // mismatch and never repairs it.
  lines.push(`<!-- plan-fingerprint: ${planFingerprint(plan)} - which goals this page was written against.`);
  lines.push("     Leave it as it is when you edit the prose; the tool reports a plan that moved since. -->");
  if (rating) {
    lines.push(`<!-- language-group: ${rating.band} ${rating.score} - the band this page was written against.`);
    lines.push("     A band that no longer matches is reported, never rewritten: the sentence above it is the");
    lines.push("     thing that has to change, and only a person can change it. -->");
  }
  return lines.join("\n");
}

// The overview is written FROM the index, never before it. An OPB composed without one describes the
// project someone remembers rather than the one on disk, and it drifts from the first commit. So the
// order is fixed: a complete level-1 index first, the overview second - and "complete" means the full
// reading (summary, inventory, plan), not the plan-only glance, because a summary of the files and their
// sizes is exactly the part of the index the overview has to be true to.
export function piStatus(root) {
  const label = "PROJECT INDEX-L1-" + (path.basename(root) || String(root));
  const file = path.join(root, label + ".json");
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { present: false, complete: false, file, label, missing: ["the index file itself"], generatedAt: null, mtime: null };
  }
  const missing = [];
  // The map reading spreads the summary at the top level rather than nesting it under a key, so the
  // counts are checked where they actually live. An earlier version of this looked for `summary` and
  // reported every complete index as incomplete - the check was written from memory of the shape instead
  // of from the shape.
  if (typeof raw.files !== "number" || typeof raw.lines !== "number") missing.push("the file and line counts");
  if (!raw.inventory) missing.push("inventory");
  if (!raw.plan) missing.push("plan");
  // The file's own timestamp, not the one it recorded when it was written: the recorded one says when the
  // reading happened, the filesystem one says when the file last changed, and only the second can be
  // compared with another file's to answer "was this page written before or after that reading".
  let mtime = null;
  try {
    mtime = new Date(fs.statSync(file).mtimeMs).toISOString();
  } catch {
    mtime = null;
  }
  return {
    present: true,
    complete: missing.length === 0,
    file,
    label,
    missing,
    generatedAt: raw.generatedAt || null,
    mtime,
  };
}

export function globalMap(options = {}) {
  const started = Date.now();
  const declared = Array.isArray(options.workspaces) ? options.workspaces : [];
  const knownProjects = Array.isArray(options.knownProjects) ? options.knownProjects.map(String) : [];
  const rows = [];
  const seen = new Set();
  const claimed = new Set();

  const take = (workspacePath, sessions) => {
    const abs = path.resolve(workspacePath);
    const key = abs.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const exists = pathIsDir(abs);
    /** @type {{ [key: string]: any }} */
    const row = { path: abs, sessions: Number(sessions) || 0, exists };
    // A workspace path can be a link to another one, and then the same projects are listed twice with the
    // same numbers. Both rows stay - they are two places a session actually ran in - but a reader deserves
    // to be told why the map repeats itself. Measured on this machine: E:/DSH is a junction to D:/DSH, and
    // E:/~Sayori~Sleeping~ to D:/~Sayori~Sleeping~, which put ten duplicate project rows into a listing of
    // twenty-four.
    if (exists) {
      try {
        if (fs.lstatSync(abs).isSymbolicLink()) row.link = fs.realpathSync(abs);
      } catch {
        // No link, or a link that cannot be resolved: either way the row is still about this path.
      }
    }
    if (exists) {
      // Level 3 is an index, not an exhaustive sweep: it looks one level into each workspace, because a
      // workspace's projects live at its top. Measured on one workspace whose only two direct children
      // satisfy the evidence rule, a depth of 2 reported fifteen - the extra ten were repositories nested
      // inside those two, which are the project's own business rather than the workspace's. A caller who
      // wants them asks level 2 with a larger depth.
      const reading = workspaceMap(abs, { depth: options.depth || 1, deep: options.deep === true, ignore: options.ignore });
      if (reading.ok) {
        row.projects = reading.projects.map((p) => ({
          name: p.name,
          root: p.root,
          inside: p.inside,
          goals: p.plan.goals || 0,
          byStatus: p.plan.byStatus || {},
          files: p.size.files,
          bytes: p.size.bytes,
        }));
        row.summary = reading.summary;
        for (const p of reading.projects) claimed.add(p.root.toLowerCase());
      } else {
        row.error = reading.error;
      }
    }
    rows.push(row);
  };

  for (const item of declared) {
    if (typeof item === "string") take(item, 0);
    else if (item && typeof item === "object") take(item.path, item.sessions);
  }

  // A project the Library knows about but no workspace claimed still belongs on the map: it is on this
  // machine, it has a plan, and leaving it out because its directory was never used as a workspace is
  // how a map stops being a map.
  const standalone = [];
  for (const projectPath of knownProjects) {
    const abs = path.resolve(projectPath);
    if (claimed.has(abs.toLowerCase())) continue;
    if (!pathIsDir(abs)) {
      standalone.push({ path: abs, exists: false });
      continue;
    }
    const evidence = projectEvidence(abs);
    if (!evidence.hasPlan && !evidence.hasPackage && !evidence.git) continue;
    standalone.push({ path: abs, exists: true, name: path.basename(abs), plan: planSummary(abs), size: quickScan(abs, options) });
  }

  const totals = { workspaces: rows.filter((r) => r.exists).length, listed: rows.length, projects: 0, files: 0, bytes: 0, goals: 0 };
  for (const row of rows) {
    for (const p of row.projects || []) {
      totals.projects += 1;
      totals.files += p.files;
      totals.bytes += p.bytes;
      totals.goals += p.goals;
    }
  }
  for (const row of standalone) {
    if (!row.exists || !row.size) continue;
    totals.projects += 1;
    totals.files += row.size.files;
    totals.bytes += row.size.bytes;
    totals.goals += row.plan && row.plan.goals ? row.plan.goals : 0;
  }

  return {
    ok: true,
    // Level 3 is the only name that does not come from a path: it covers every workspace this host has
    // run in, so there is no directory to borrow a name from.
    label: "PROJECT INDEX-L3-DSH",
    op: "global",
    workspaces: rows,
    standalone,
    totals,
    interop: options.interop || null,
    tookMs: Date.now() - started,
  };
}
