// Level two: which projects a workspace answers for, and what shape each one is in.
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

import fs from "node:fs";
import path from "node:path";
import { RULE_BY_EXTENSION } from "./language-rules.js";
import { SKIP_DIRS, buildMap, isIndexArtifact, summarise } from "./build.js";
import { INVENTORY_OMIT, inventory, outbound } from "./inventory.js";
import { findPlanFile, hasGitMarker, pathIsDir, pathIsFile, projectMap } from "./levels.js";

// The plan alone, without the dependency graph: one small file per project, and the only field of it
// that level 2 needs at a glance is "how many goals, in what state".
export function planSummary(root) {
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

export function quickScan(root, options = {}) {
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
export function projectEvidence(root) {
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
