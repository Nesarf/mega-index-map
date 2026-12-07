#!/usr/bin/env node
// Render levels 2 and 3 of the project index as one self-contained page.
//
// Level 1 already has a drawing of its own (scripts/map-viz.mjs): one project, the regions its files live
// in, its goals laid over them. The other two levels ask different questions - which projects does this
// workspace answer for, and which workspaces does this host have - and a 3D view of directories would
// answer neither. So this renders a page of cards: one per project, carrying what a session needs before
// it walks anything. How big the project is, how far along its plan is, whether its index and its overview
// are there, and what the workspace declared that is not on disk.
//
// Usage:
//   node scripts/map-level.mjs --level 2 <workspace-root> [--out file] [--depth n] [--projects a,b]
//   node scripts/map-level.mjs --level 3 [--sessions-dir dir] [--out file] [--projects a,b]
//
// Nothing is executed and no source file of a project is opened: level 2 reads a plan and counts files,
// which is the same cost model the tool uses. --deep asks for the full reading, which is the expensive one.
//
// The cards are the point. A list of names does not say which project is nearly finished and which has not
// started, and that difference is what decides where the next hour goes.

import { writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { dirname, resolve, join, basename, relative } from "node:path";
import { decodeWorkspaceName, globalMap, opbStatus, piStatus, workspaceMap } from "../lib/project-map.js";

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// The first word that is not a flag or a flag's value. Written as a scan rather than argv[2] because the
// level can come before the directory and then argv[2] is "--level".
function positional() {
  for (let i = 2; i < process.argv.length; i++) {
    const value = process.argv[i];
    if (value.startsWith("--")) {
      i += 1;
      continue;
    }
    return value;
  }
  return null;
}

const level = Number(arg("--level", "2")) || 2;
const declared = String(arg("--projects", "")).split(",").map((s) => s.trim()).filter(Boolean);
const deep = process.argv.includes("--deep");
const depth = Number(arg("--depth", level === 3 ? "1" : "2")) || (level === 3 ? 1 : 2);

const STATE_COLOURS = {
  done: "#4ec9a0",
  active: "#6fc3ff",
  open: "#ffb35c",
  blocked: "#ff6b6b",
};
const OTHER_COLOUR = "#6b7c90";

function human(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return (unit === 0 ? String(value) : value.toFixed(value >= 10 ? 0 : 1)) + " " + units[unit];
}

function stateSegments(byStatus) {
  const entries = Object.entries(byStatus || {}).filter(([, n]) => n > 0);
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([state, count]) => ({
      state,
      count,
      share: total ? count / total : 0,
      colour: STATE_COLOURS[state] || OTHER_COLOUR,
    }));
}

// The state of a project's two filed artifacts, read the same way the tool reads them. A card that says
// "index complete, no overview" is telling the reader what to run, which is the whole reason to show it.
function artifacts(root) {
  const index = piStatus(root);
  const opb = opbStatus(root);
  return {
    indexPresent: index.present,
    indexComplete: index.present && index.complete,
    indexMissing: index.missing,
    opbPresent: opb.present,
    opbComplete: opb.present && opb.missing.length === 0,
    opbMissing: opb.missing,
  };
}

function cardFromLevel2(project) {
  const plan = project.plan || {};
  return {
    name: project.name,
    root: project.root,
    inside: project.inside,
    files: project.size ? project.size.files : 0,
    bytes: project.size ? project.size.bytes : 0,
    goals: plan.goals || 0,
    segments: stateSegments(plan.byStatus || {}),
    hasPlan: Boolean(project.hasPlan),
    conventions: plan.conventions || 0,
    broken: Array.isArray(project.missing) ? project.missing.length : null,
    // The five-band rating, present only under --deep: it is the one card field that needs the full
    // reading, and a card that displayed a band it had not measured would be worse than no field.
    rating: project.rating ? { band: project.rating.band, score: project.rating.score } : null,
    ...artifacts(project.root),
  };
}

// Level 3 hands back two shapes: a project inside a workspace has `root`, and one carried in from a declared
// path has `path`. Both are the same fact, so the card takes whichever is there rather than the caller
// deciding which group it came from.
function cardFromLevel3(project) {
  const root = project.root || project.path;
  return {
    name: project.name || basename(root),
    root,
    inside: project.inside || ".",
    files: project.files || (project.size ? project.size.files : 0),
    bytes: project.bytes || (project.size ? project.size.bytes : 0),
    goals: project.goals || (project.plan ? project.plan.goals : 0) || 0,
    segments: stateSegments(project.byStatus || (project.plan ? project.plan.byStatus : {}) || {}),
    hasPlan: Boolean(project.goals || (project.plan && project.plan.present)),
    conventions: 0,
    broken: null,
    rating: project.rating ? { band: project.rating.band, score: project.rating.score } : null,
    ...artifacts(root),
  };
}

function summarise(cards) {
  return {
    projects: cards.length,
    files: cards.reduce((sum, c) => sum + c.files, 0),
    bytes: cards.reduce((sum, c) => sum + c.bytes, 0),
    goals: cards.reduce((sum, c) => sum + c.goals, 0),
    withIndex: cards.filter((c) => c.indexComplete).length,
    withOverview: cards.filter((c) => c.opbComplete).length,
  };
}

// Level 3 takes its workspace list from the session store, exactly as the tool does: a session directory is
// named after the directory the session ran in. A workspace that ran more than once has one directory per
// run, and the count is worth keeping - it is the difference between a place that was used and one that was
// tried once. Decoding is a guess about an encoding, so globalMap checks every result against the disk and
// reports the ones that are not there rather than believing them.
function workspacesFromSessions(dir) {
  const counted = new Map();
  if (!dir) return counted;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return counted;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const decoded = decodeWorkspaceName(entry.name);
    if (!decoded) continue;
    counted.set(decoded, (counted.get(decoded) || 0) + 1);
  }
  return counted;
}

let pageTitle;
let subject;
let groups;
let drift = null;
let notice = null;

if (level === 3) {
  const counted = workspacesFromSessions(arg("--sessions-dir", null));
  const reading = globalMap({
    workspaces: [...counted.entries()].map(([workspacePath, sessions]) => ({ path: workspacePath, sessions })),
    knownProjects: declared,
    depth,
    deep,
  });
  if (!reading.ok) {
    console.error("level 3 failed:", reading.error);
    process.exit(1);
  }
  subject = "DSH";
  pageTitle = "PROJECT INDEX-L3-DSH";
  groups = reading.workspaces
    .filter((row) => row.exists && (row.projects || []).length)
    .map((row) => ({
      title: row.path,
      note: row.projects.length + " project(s) - " + row.sessions + " session(s)"
        + (row.link ? " - a link to " + row.link + ", so the same projects are listed there too" : "")
        + (row.error ? " - " + row.error : ""),
      projects: row.projects.map(cardFromLevel3),
    }));
  const unattached = (reading.standalone || []).filter((p) => p.exists && p.size);
  if (unattached.length) {
    groups.push({
      title: "(no workspace claims these)",
      note: "on this machine, with a plan, and never used as a workspace",
      projects: unattached.map(cardFromLevel3),
    });
  } else {
    // A page missing half its map with no sentence about why is the failure this notice exists for. The
    // projects that live in their own directory at a drive root are not under any workspace path, so the
    // session store cannot name them - the caller has to, and this says so where the reader will see it.
    notice = "No project outside a workspace is listed here. Projects that sit in their own directory at a "
      + "drive root are not under any workspace path, so nothing under the session store points at them. "
      + "Pass --projects with their comma-separated roots to bring them onto this page.";
  }
  drift = {
    unreadable: reading.workspaces.filter((row) => !row.exists).map((row) => row.path),
    missing: (reading.standalone || []).filter((p) => !p.exists).map((p) => p.path),
  };
} else {
  const root = resolve(positional() || process.cwd());
  const reading = workspaceMap(root, { projects: declared, depth, deep });
  if (!reading.ok) {
    console.error("level 2 failed:", reading.error);
    process.exit(1);
  }
  subject = basename(root) || root;
  pageTitle = "PROJECT INDEX-L2-" + subject;
  groups = [{
    title: root,
    note: reading.summary.projects + " project(s) under this root",
    projects: reading.projects.map(cardFromLevel2),
  }];
  drift = {
    unrecorded: (reading.drift.unrecorded || []).map((d) => d.root),
    missing: (reading.drift.missingOnDisk || []).map((d) => d.path + " (" + d.reason + ")"),
    unreadable: (reading.drift.unreadablePlans || []).map((d) => d.root + " (" + d.error + ")"),
    truncated: reading.drift.truncatedScans || [],
  };
}

const allCards = groups.flatMap((g) => g.projects);
const totals = summarise(allCards);
const generatedAt = new Date().toISOString();
// The destination has to be known before the page is built, not after: every cross-level link on this page
// is written relative to where this file lands.
const out = resolve(arg("--out", join(process.cwd(), pageTitle + ".html")));
const OUT_DIR = dirname(out);

// A link is written only to a page that is actually there. A card pointing at a level-1 page nobody has
// rendered yet is a dead end dressed as a feature, so the absence is stated instead: "not rendered" is a
// fact a reader can act on, and a broken href is a fact they have to discover by clicking.
function pageLink(target, label, cls) {
  const rel = relative(OUT_DIR, target).split("\\").join("/");
  if (!existsSync(target)) return '<span class="miss" data-target="' + esc(rel) + '">' + esc(label) + " not rendered</span>";
  return '<a class="' + (cls || "open") + '" href="' + esc(rel) + '">' + esc(label) + "</a>";
}

function esc(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function flag(label, ok, note) {
  return '<span class="flag ' + (ok ? "yes" : "no") + '">' + esc(label) + (note ? ": " + esc(note) : "") + "</span>";
}

function cardHtml(card) {
  const bar = card.segments.length
    ? card.segments.map((s) => '<i style="width:' + (s.share * 100).toFixed(2) + "%;background:" + s.colour + '" title="' + esc(s.state + " " + s.count) + '"></i>').join("")
    : '<i class="empty" style="width:100%"></i>';
  const legend = card.segments.length
    ? card.segments.map((s) => '<span class="lg"><b style="background:' + s.colour + '"></b>' + esc(s.state + " " + s.count) + "</span>").join("")
    : '<span class="lg">no goal network</span>';
  return '<article class="card">'
    + "<h3>" + esc(card.name) + "</h3>"
    + '<p class="path">' + esc(card.inside || ".") + "</p>"
    + '<div class="nums"><span>' + card.files + " files</span><span>" + human(card.bytes) + "</span><span>" + card.goals + " goals</span></div>"
    + '<div class="bar">' + bar + "</div>"
    + '<div class="legend">' + legend + "</div>"
    + '<div class="flags">'
    + flag("index", card.indexComplete, card.indexPresent ? (card.indexMissing.length ? card.indexMissing.join(", ") : "") : "absent")
    + flag("overview", card.opbComplete, card.opbPresent ? (card.opbMissing.length ? card.opbMissing.length + " section(s) missing" : "") : "absent")
    + (card.hasPlan ? "" : flag("plan", false, "no design/PLAN.json"))
    + (card.broken ? flag("broken records", card.broken === 0, String(card.broken)) : "")
    + "</div>"
    // Downwards, to the page that answers "what is inside this project". A card is a summary; the level-1
    // page is where the regions and the goals on them actually are.
    + '<div class="links">' + pageLink(join(card.root, "design", "map.html"), "level 1 - regions and goals") + "</div>"
    + "</article>";
}

const driftRows = drift
  ? Object.entries(drift).flatMap(([kind, list]) => (list || []).map((item) => ({ kind, item })))
  : [];

// The three levels answer three different questions, and a reader standing on one can only use the other two
// if there is a way to get there. Level 1 is entered from the cards below; this is the upward half. A level
// that has not been rendered beside this page is named as missing rather than linked to nothing.
const navLinks = [];
if (level === 2) {
  navLinks.push(pageLink(join(OUT_DIR, "PROJECT INDEX-L3-DSH.html"), "level 3 - this host", "nav"));
}
if (level === 3) {
  for (const g of groups) {
    if (!/^([A-Za-z]:[\\/]|[\\/])/.test(g.title)) continue;
    navLinks.push(pageLink(join(g.title, "PROJECT INDEX-L2-" + basename(g.title) + ".html"), "level 2 - " + basename(g.title), "nav"));
  }
}

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(pageTitle)}</title>
<style>
  :root {
    --bg: #0c1016; --panel: #121a24; --line: #24303f; --text: #c9d6e4;
    --dim: #6b7c90; --accent: #6fc3ff; --warn: #ffb35c; --dead: #ff6b6b;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--bg); color: var(--text); }
  body { font: 13px/1.55 "Segoe UI", system-ui, sans-serif; padding: 22px 26px 40px; }
  header h1 { font-size: 15px; margin: 0 0 4px; color: var(--accent); font-weight: 600; letter-spacing: .01em; }
  header p { margin: 0; color: var(--dim); font-size: 12px; }
  .totals { display: flex; flex-wrap: wrap; gap: 6px 22px; margin: 14px 0 4px; }
  .totals div { color: var(--dim); font-size: 12px; }
  .totals b { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; margin-left: 6px; }
  .notice { margin: 16px 0 0; padding: 9px 12px; border-left: 2px solid var(--warn); background: #161d28; color: var(--text); font-size: 12px; max-width: 760px; }
  section { margin-top: 26px; }
  section > h2 { font-size: 12px; margin: 0 0 2px; color: var(--text); font-weight: 600; }
  section > p { margin: 0 0 12px; color: var(--dim); font-size: 11.5px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(268px, 1fr)); gap: 12px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 11px 12px; }
  .card h3 { font-size: 13px; margin: 0; font-weight: 600; }
  .card .path { margin: 1px 0 8px; color: var(--dim); font-size: 11px; word-break: break-all; }
  .card .nums { display: flex; gap: 12px; color: var(--dim); font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .bar { display: flex; height: 5px; margin: 8px 0 6px; border-radius: 3px; overflow: hidden; background: #1a2430; }
  .bar i { display: block; height: 100%; }
  .bar i.empty { background: #1e2833; }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 10px; color: var(--dim); font-size: 11px; }
  .legend .lg b { display: inline-block; width: 7px; height: 7px; border-radius: 2px; margin-right: 4px; }
  .flags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
  .flag { font-size: 10.5px; padding: 1px 6px; border-radius: 9px; border: 1px solid var(--line); color: var(--dim); }
  .flag.yes { color: #4ec9a0; border-color: #2f5a4c; }
  .flag.no { color: var(--warn); border-color: #5a4527; }
  .nav { margin-top: 7px; display: flex; flex-wrap: wrap; gap: 6px 16px; }
  .links { margin-top: 7px; }
  .nav a, .links a { color: var(--accent); text-decoration: none; font-size: 11.5px; }
  .nav a:hover, .links a:hover { text-decoration: underline; }
  .miss { color: var(--dim); font-size: 11px; opacity: .65; }
  table { border-collapse: collapse; font-size: 11.5px; margin-top: 8px; }
  th, td { text-align: left; padding: 3px 12px 3px 0; vertical-align: top; }
  th { color: var(--dim); font-weight: 500; }
  td { color: var(--text); word-break: break-all; }
  td.k { color: var(--dead); white-space: nowrap; }
  footer { margin-top: 30px; color: var(--dim); font-size: 11px; }
</style>
</head>
<body>
<header>
  <h1>${esc(pageTitle)}</h1>
  <p>${level === 3 ? "every workspace this host has run in" : "one workspace, every project it answers for"} - generated ${esc(generatedAt)}</p>
  ${navLinks.length ? `<div class="nav">${navLinks.join("")}</div>` : ""}
</header>
<div class="totals">
  <div>projects<b>${totals.projects}</b></div>
  <div>files<b>${totals.files}</b></div>
  <div>size<b>${human(totals.bytes)}</b></div>
  <div>goals<b>${totals.goals}</b></div>
  <div>complete index<b>${totals.withIndex}</b></div>
  <div>complete overview<b>${totals.withOverview}</b></div>
</div>
${notice ? `<p class="notice">${esc(notice)}</p>` : ""}
${groups.map((g) => `<section>
  <h2>${esc(g.title)}</h2>
  <p>${esc(g.note)}</p>
  <div class="grid">${g.projects.map(cardHtml).join("")}</div>
</section>`).join("")}
${driftRows.length ? `<section>
  <h2>What the record and the disk disagree about</h2>
  <p>Reported, not repaired: a declared path that is gone and a directory nobody recorded are both facts about the workspace.</p>
  <table><thead><tr><th>kind</th><th>path</th></tr></thead><tbody>
  ${driftRows.map((r) => `<tr><td class="k">${esc(r.kind)}</td><td>${esc(r.item)}</td></tr>`).join("")}
  </tbody></table>
</section>` : ""}
<footer>${esc(subject)} - no network, no bundle step, no host restart. The data is this page; regenerate it instead of editing it.</footer>
</body>
</html>
`;

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html, "utf8");
console.log("level", level, "-", totals.projects, "project(s),", totals.files, "file(s),", totals.goals, "goal(s)");
if (driftRows.length) console.log("drift:", driftRows.length, "row(s)");
console.log("wrote", out, (html.length / 1024).toFixed(1) + " KiB");
