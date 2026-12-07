// design/PLAN.json as a network: goals, their parents and order, the files they touch and the suites
// that judge them.
//
// `reaches` and `affectedBy` are the graph questions; `readPlan` is the reader. A plan that names a test,
// a directory or a parent that is not there is reported in `missing` rather than smoothed over.

import fs from "node:fs";
import path from "node:path";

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

export const PLAN_FILES = ["design/PLAN.json", "PLAN.json", ".project-plan.json"];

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
  // A suite that loads the plugin at run time is not an edge: the walk sees what a file imports and
  // nothing about what it loads, so scripts/selfcheck.mjs has no outgoing edge at all while being the
  // suite that exercises every tool. It can still name the path in its own text, and that is a weaker
  // claim than reaching it - reported apart, never merged into `files`, because a reader who cannot tell
  // "named" from "reaches" is being told half the truth in one number.
  const namedBy = [];
  for (const node of map.nodes.values()) {
    if (!node.test || seen.has(node.relative)) continue;
    let text = "";
    try {
      text = fs.readFileSync(path.join(map.root, node.relative), "utf8");
    } catch {
      continue;
    }
    if (text.includes(clean)) namedBy.push(node.relative);
  }
  return {
    target: clean,
    changed: rest.length,
    files: rest,
    tests: rest.filter((x) => map.nodes.get(x).test),
    direct: map.nodes.get(clean).in,
    namedBy,
  };
}

// The plan's goals are not copied into the level-1 index. Measured on this repository 2026-12-06: the
// `plan` block was 42,529 bytes of a 63,793-byte index, so two thirds of the artifact was a second copy
// of design/PLAN.json and a reader who opened the index paid for the same 27 goals twice. What the index
// needs from the plan is the judgement - how many goals, in what state, which records are broken - not
// the goals themselves.
//
// This is not a summary of the decision. The decision stays whole in PLAN.json, which is the only copy
// and the only place a person can edit it; the index says which file it read and what that file said in
// aggregate, so the index can be checked without being duplicated. op=plan is the reader for the goals.
export function planDigest(plan) {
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
