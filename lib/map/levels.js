// Level one: what is inside one project, with the file predicates it asks along the way.
//
// The answer is a reading rather than a summary - files, lines, the dependency graph, the paths that
// leave the tree, the plan's goals, and the verdict those facts produce. Everything here is measured
// from disk on the call that asks, and nothing is remembered from a previous one.

import fs from "node:fs";
import path from "node:path";
import { RULE_BY_EXTENSION } from "./language-rules.js";
import { SKIP_DIRS, buildMap, isIndexArtifact, summarise } from "./build.js";
import { declaredDays, planAgeDays } from "./rating.js";
import { languageAgreement, suggestLanguagePlan } from "./langplan.js";
import { assessProject } from "./assess.js";
import { INVENTORY_OMIT, inventory, outbound } from "./inventory.js";
import { PLAN_FILES, affectedBy, planDigest, readPlan } from "./plan.js";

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
    const namedBy = new Set();
    const reasons = new Map();
    for (const one of each) {
      for (const f of one.files) files.add(f);
      for (const d of one.direct) direct.add(d);
      for (const n of one.namedBy || []) namedBy.add(n);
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
      namedBy: [...namedBy].sort(),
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

// Which of the three plan locations this project actually uses, or null. readPlan resolves the same
// list further up; level 2 asks the question far more often (once per project per call), so it gets a
// function of its own rather than repeating the loop at every call site.
export function findPlanFile(root) {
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

export function pathIsDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// .git is a file in a worktree and a directory in a clone, so both count as evidence.
export function pathIsFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function hasGitMarker(root) {
  return fs.existsSync(path.join(root, ".git"));
}
