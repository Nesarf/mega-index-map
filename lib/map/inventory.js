// The full ledger - every file with its size, lines and dependents - and the outside paths the project
// reaches for.
//
// Reading a project's edges is a different question from reading its interior: one asks what leaves
// the tree, the other what is inside it.

import fs from "node:fs";
import path from "node:path";
import { SKIP_DIRS, isIndexArtifact, isTest } from "./build.js";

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
export const INVENTORY_OMIT = new Set([".git", "node_modules", ".cache"]);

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
