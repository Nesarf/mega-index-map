// The walk, the line count, the specifier resolver and the map itself.
//
// A reading of one project's interior: which files exist, what imports what, and what the walk could
// not see. The language rules the resolver reads are the table next door.

import fs from "node:fs";
import path from "node:path";
import { RULE_BY_EXTENSION } from "./language-rules.js";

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
  // A check script counts too. This repository keeps its suites in scripts/ as check-*.mjs, verify-*.mjs,
  // test-*.mjs and selfcheck.mjs, and a dependency map that calls none of them a test tells half the story:
  // those files are exactly what breaks when a tool's contract moves. test- was missing from this list
  // until 2026-12-06, which made scripts/test-regressions.mjs - the regression suite itself - read as
  // ordinary code and disappear from every blast radius that a tool contract change should have hit.
  if (/^scripts\/(check-|verify-|test-|selfcheck)/.test(lower)) return true;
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
