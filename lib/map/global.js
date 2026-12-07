// Level three: every workspace this host has run in, named from the session store rather than from a
// document.
//
// A declared workspace that is not on disk is reported, never silently believed - and the list that
// could not be resolved is reported too.

import fs from "node:fs";
import path from "node:path";
import { pathIsDir } from "./levels.js";
import { planSummary, projectEvidence, quickScan, workspaceMap } from "./workspace.js";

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
