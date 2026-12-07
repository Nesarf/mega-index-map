  // Where each level's file lives, because an index nobody can find is not an index: level 1 in the
  // project's own root, level 2 in the workspace root, level 3 in the host home. The name comes from the
  // label, so a directory holding several indexes can be read without opening any of them. Written only
  // when the caller asks (write=true): every other reading stays read-only, which is what lets a map be
  // taken of a project this session has no business changing.
//
// Extract of lib/index.js: one tool per module. create(ctx) returns the definition, so a tool that
// needs the host - library_sessions passes ctx.logger into the mining pass - still receives it.

import { knownWorkspacePaths, workspacesFromSessions } from "../audit.js";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { scanLanguages } from "../languages.js";
import { dshHomeDir, libraryCounts } from "../library.js";
import { globalMap, opbStatus, piStatus, projectMap, renderOpbSkeleton, workspaceMap, writeIndex } from "../project-map.js";
import fs from "node:fs";
import path from "node:path";

export function create(ctx, settings) {
  return defineTool({
    name: "library_project",
    description:
      "Build a project index, named PROJECT INDEX-L<level>-<subject>: L1-<project> for one project, L2-<workspace> for one workspace, L3-DSH for everything this host has run in. The three levels answer different questions and are meant to be read together - level 3 names the workspaces, level 2 says which projects each answers for and how each one is doing, level 1 says what is inside one of them. Levels 2 and 3 (op=workspace, op=global) read plans and count files without opening them: 1.8 s for the six projects on this machine, against 41 s for the full reading behind deep. They also report what does not line up - a declared project that is not on disk, a directory that looks like a project but has no plan, a workspace whose decoded session directory names nothing that exists. op=global takes its workspace list from the session store rather than from a document, so it stays current; the list it could not resolve is reported rather than believed. Level 1 (op=map | inventory | plan | affects) answers what one project is made of. Every level can be written to disk with write=true, as <label>.json where an index nobody can find is not an index: level 1 in the project root, level 2 in the workspace root, level 3 in the host home - so a directory states which index covers it by holding the file. op=map: what it is made of - file and line counts, the dependency graph, every file that exists but the graph did not reach (each with the directory name in the skip table that explains it), every outside path the project reaches for, and the goal network when the repository keeps a plan. op=inventory: the full ledger - every file with size, lines and dependents, plus every outside path with its kind and whether it still exists; diff two readings of this to see what moved. op=plan: the goal network alone - goals with parents, order, the files they touch and the suites that judge them - for when the question is what comes next rather than what exists. op=affects: names every file and test that transitively imports the given one. Plan data lives in design/PLAN.json (or PLAN.json at the root); a goal naming a test, directory or parent that is not there is reported in `missing` rather than smoothed over. A project map is made of five sections - structure (the layout convention, with its entries checked for existence), units (the per-goal detail), status (the overall state with its metrics), plan (the goal network), and environment (the world outside, carried through as written) - and a `sections` declaration says which the file covers; declaring one without writing it is reported too. Language rules are data (js/ts, c/cpp, hmoca/hmyr, py, rs, go) and include string-path loaders such as loadUnit, so dynamically loaded sources are counted too. Development habit: do not run the whole suite after every change - ask op=affects for the file you touched, then run only the tests it names. Assessment: every reading that can carry one also reports what shape the project is in - verdict blank / thin / developing / tracked, with the facts that produced it, so a disagreement can be made against a fact. op=map adds a language plan derived from the lines each language actually carries rather than from a preference, and checks every candidate against what this machine can build (the same catalogue library_langs answers from), so 'write it in X' arrives with the reason and with whether X is installed. A PLAN.json may record that decision in a `languagePlan` block; op=map holds it against the disk rather than believing it. Pass assess:false to read the tree without either.",
    parameters: {
      op: { type: "string", description: "map | inventory | plan | affects | opb (level 1, default map) | workspace (level 2) | global (level 3)" },
      root: { type: "string", description: "Project root; defaults to the current working directory" },
      file: { type: "string", description: "File to analyse (op=affects), relative to root; comma-separate several to merge one change" },
      limit: { type: "number", description: "Maximum files to walk (default 20000)" },
      assess: { type: "boolean", description: "Attach the project assessment and the language plan (default true); false reads the tree alone" },
      projects: { type: "string", description: "op=workspace | op=global: comma-separated project roots this workspace answers for. Needed because a workspace does not have to contain its projects - on this machine all six live at the drive root while the workspace directory holds only session debris. A declared path that is not on disk is reported, never silently believed" },
      depth: { type: "number", description: "op=workspace | op=global: how many directory levels to search for projects. Level 2 defaults to 2 so a nested checkout is found; level 3 defaults to 1, because a workspace's projects live at its top and the deeper reading reports a project's own subprojects as the workspace's" },
      deep: { type: "boolean", description: "op=workspace | op=global: also read each project's assessment, which walks and parses every file. Measured here: 41 s for the six projects against 1.8 s for the default reading, because KID alone is 7711 files" },
      sessionsDir: { type: "string", description: "op=global: the session store to read workspace names from; defaults to the host's sessions directory" },
      write: { type: "boolean", description: "Write the index to disk as <label>.json: level 1 into the project root, level 2 into the workspace root, level 3 into the host home. Off by default, so every other reading stays read-only; the reply names the file it wrote. For level 1 use op=map, which is the full reading - the overview is written from it, so a plan-only index is not enough to base one on" },
      force: { type: "boolean", description: "op=opb write: overwrite an existing OPB.md instead of refusing" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: true,
        properties: {
          ok: { type: "boolean" },
          root: { type: "string" },
          op: { type: "string" },
          // files and tests have different shapes in the two branches: op=map returns counts
          // (numbers) while op=affects returns lists (string arrays). No type is declared here -
          // declaring a number would make affects fail validation forever, and that branch is
          // the reason this map exists. additionalProperties is already open, so leaving it out
          // allows both.
          lines: { type: "number" },
          edges: { type: "number" },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const op = String(args.op || "map").toLowerCase();
      const declared = String(args.projects || "").split(",").map((s) => s.trim()).filter(Boolean);
      // op=global is the only reading that is not about one directory: it covers every workspace this
      // host has run in, so it takes its workspace list from the session store and its known projects
      // from the Library, and says which of the two named each row.
      if (op === "global") {
        const reading = globalMap({
          workspaces: workspacesFromSessions(args.sessionsDir),
          knownProjects: declared.length ? declared : knownWorkspacePaths(),
          depth: args.depth,
          deep: args.deep === true,
          interop: { library: libraryCounts(), projectsSource: declared.length ? "caller" : "library" },
        });
        if (args.write !== true || !reading.ok) return reading;
        // Level 3 lives with the host, not with any project: it covers every workspace this host has run
        // in, so the host home is the one directory that is always an ancestor of all of them.
        return { ...reading, written: writeIndex(dshHomeDir(), reading) };
      }
      const root = path.resolve(args.root || process.cwd());
      // op=workspace is level 2: one workspace, every project it answers for. Projects are found under
      // the root and may also be declared, because a workspace does not have to contain its projects -
      // here all six live at the drive root while the workspace directory holds only session debris.
      if (op === "workspace") {
        const reading = workspaceMap(root, {
          projects: declared,
          depth: args.depth,
          deep: args.deep === true,
        });
        if (args.write !== true || !reading.ok) return reading;
        return { ...reading, written: writeIndex(root, reading) };
      }
      // The overview is written FROM the index, never before it: an OPB composed without one describes the
      // project someone remembers, and it drifts from the first commit. So the order is fixed - a complete
      // level-1 index first, then this - and "complete" means the full reading, not the plan-only glance.
      // The refusal names what is missing and how to produce it, because a refusal that does not say what
      // to do next is a wall.
      if (op === "opb") {
        const index = piStatus(root);
        if (!index.complete) {
          return {
            ok: false,
            label: index.label,
            root,
            op,
            error: `refusing to write an OPB: ${index.present ? "the level-1 index is incomplete (missing " + index.missing.join(", ") + ")" : "there is no level-1 index here yet"}. An overview written before the index describes the project someone remembers rather than the one on disk. Run op=map write=true first - that is the full reading - then write the OPB from it`,
            pi: index,
          };
        }
        // op=map rather than op=plan: the overview's Blueprints section carries the language group,
        // and that rating only exists in the full reading. The catalogue is passed for the same
        // reason as below - project-map stays a reader, this stays a caller.
        const reading = projectMap(root, { op: "map", languages: scanLanguages() });
        if (!reading.ok) return reading;
        const suggested = reading.languagePlan ? reading.languagePlan.suggested : null;
        const skeleton = renderOpbSkeleton(root, reading.plan, suggested);
        const status = opbStatus(root, reading.plan, suggested);
        if (args.write !== true) {
          return { ok: true, label: reading.label, root, op, pi: index, opb: status, skeleton, note: "op=opb write=true creates OPB.md; the skeleton stops where the author has to think" };
        }
        const file = path.join(root, "OPB.md");
        if (status.present && args.force !== true) {
          return { ok: false, label: reading.label, root, op, error: "OPB.md already exists; pass force=true to overwrite it", opb: status };
        }
        fs.writeFileSync(file, skeleton, "utf8");
        return { ok: true, label: reading.label, root, op, written: file, opb: opbStatus(root, reading.plan, suggested) };
      }
      // The catalogue of what this machine can build belongs to library_langs, so it is passed in rather
      // than looked up here: project-map.js stays a reader of a directory, and this stays a caller.
      const reading = projectMap(root, {
        op,
        file: args.file,
        limit: args.limit,
        languages: args.assess === false ? null : scanLanguages(),
      });
      if (args.write !== true || !reading.ok) return reading;
      // Level 1 goes in the project's own root, which is the directory the reading describes. No overview
      // is required here: the OPB is written FROM this file, so demanding one first would be a cycle.
      return { ...reading, written: writeIndex(root, reading), opb: opbStatus(root) };
    },
  });
}
