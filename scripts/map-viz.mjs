#!/usr/bin/env node
// Render a project map as a self-contained HTML page: an isometric 3D view of the directory
// tree, with the plan's goals laid over it.
//
// Why a file instead of a plugin: this runs where the map already runs, needs no bundle step and
// no host restart, and the output is one page the reader can open. The data is embedded, so the
// page works offline and keeps working after the map changes underneath it.
//
// Usage:
//   node scripts/map-viz.mjs <project-root> [--out <file>] [--depth <n>]
//
// The unit drawn is a directory, not a file. A map of 3,579 files is a wall of bricks; a map of
// the regions those files live in is what answers "where is this thing and where does the next
// one go". Per-file weight is aggregated into its region, and the heaviest regions keep their
// individual children up to --detail (default 40).

import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve, relative, join } from "node:path";
import { buildMap, projectMap } from "../lib/project-map.js";

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const root = resolve(process.argv[2] || process.cwd());
const out = resolve(arg("--out", join(root, "design", "map.html")));
const maxDepth = Number(arg("--depth", "3")) || 3;
const detailLimit = Number(arg("--detail", "40")) || 40;
// Upwards, to the level-2 or level-3 page this project sits under. The page has to be named by the caller
// rather than guessed here: this file lives inside a project and cannot tell which workspace above it
// claims the project, and a link to the wrong map is worse than no link at all. A path that is not there is
// dropped rather than linked, so --up listing three pages and two of them rendered gives two working links.
const upPages = String(arg("--up", "")).split(",").map((s) => s.trim()).filter(Boolean)
  .map((p) => resolve(p)).filter((p) => existsSync(p));

const map = buildMap(root, {});
/** @type {any} */
const view = projectMap(root, { op: "map" });
if (!view.ok) {
  console.error("map failed:", view.error);
  process.exit(1);
}

// ---- regions: aggregate the file graph up to maxDepth segments of each path ----
const regions = new Map();
for (const node of map.nodes.values()) {
  const rel = String(node.relative || "").split("\\").join("/");
  const parts = rel.split("/");
  if (parts.length < 2) continue; // a root-level file has no region of its own
  const key = parts.slice(0, Math.min(maxDepth, parts.length - 1)).join("/");
  if (!regions.has(key)) {
    regions.set(key, { key, files: 0, lines: 0, languages: new Map(), tests: 0, bytes: 0, children: [] });
  }
  const row = regions.get(key);
  row.files += 1;
  row.lines += node.lines || 0;
  row.tests += node.test ? 1 : 0;
  row.bytes += node.bytes || 0;
  // The individual files under this region, kept so a heavy block can be opened up below. A region is a
  // claim about where code lives; --detail is the question of what is inside the heaviest ones, and that
  // question cannot be answered from an aggregate.
  row.children.push({ rel, lines: node.lines || 0, bytes: node.bytes || 0, test: !!node.test });
  const lang = node.language || "(unrecognised)";
  row.languages.set(lang, (row.languages.get(lang) || 0) + (node.lines || 0));
}

// A region is only opened up when it is heavy enough for the inside to matter. The bar is a share of the
// heaviest region rather than a fixed line count, because a threshold that reads well on one project is
// wrong on the next one: what makes a block worth opening is that it is big beside its neighbours.
const HEAVY_SHARE = 0.12;
let maxRegionLines = 1;
for (const row of regions.values()) if (row.lines > maxRegionLines) maxRegionLines = row.lines;

const regionList = [...regions.values()].map((row) => {
  let top = "(none)";
  let topLines = -1;
  for (const [lang, lines] of row.languages) {
    if (lines > topLines) { top = lang; topLines = lines; }
  }
  // --detail is the answer to "what is inside this block": the heaviest regions carry their own children
  // up to this many, largest first. Truncation is reported rather than hidden - a block drawn from 40 of
  // its 900 files looks exactly like a block that has 40, unless the page says so.
  const heavy = row.lines >= maxRegionLines * HEAVY_SHARE;
  const kept = heavy
    ? row.children.slice().sort((a, b) => b.lines - a.lines || (a.rel < b.rel ? -1 : 1)).slice(0, detailLimit)
    : [];
  return {
    key: row.key,
    depth: row.key.split("/").length,
    files: row.files,
    lines: row.lines,
    tests: row.tests,
    language: top,
    languages: [...row.languages.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
    fragments: kept.map((c) => ({
      name: c.rel.split("/").slice(-1)[0],
      lines: c.lines,
      test: c.test,
      share: row.lines ? c.lines / row.lines : 0,
    })),
    hidden: heavy ? row.children.length - kept.length : 0,
  };
});

// ---- edges between regions: a dependency crossing two regions is a road between them ----
const regionOf = new Map();
for (const node of map.nodes.values()) {
  const rel = String(node.relative || "").split("\\").join("/");
  const parts = rel.split("/");
  if (parts.length < 2) continue;
  regionOf.set(rel, parts.slice(0, Math.min(maxDepth, parts.length - 1)).join("/"));
}
const edgeCount = new Map();
for (const node of map.nodes.values()) {
  const from = regionOf.get(String(node.relative || "").split("\\").join("/"));
  if (!from) continue;
  for (const dep of node.out || []) {
    const to = regionOf.get(String(dep).split("\\").join("/"));
    if (!to || to === from) continue;
    const k = from + "\u0000" + to;
    edgeCount.set(k, (edgeCount.get(k) || 0) + 1);
  }
}
const edges = [...edgeCount.entries()]
  .map(([k, n]) => { const [a, b] = k.split("\u0000"); return { a, b, n }; })
  .sort((x, y) => y.n - x.n)
  .slice(0, 1200);

// ---- goals: the plan's own hierarchy, carried through as it is ----
// op=map stopped copying the plan - that block was two thirds of the index and a second copy of the same
// file - so the page asks op=plan for the goals, which is the reader that owns them. The two ops answer
// with different shapes now, and the assertion says which one this is rather than leaving the checker to
// union them into something neither of them is.
const planned = projectMap(root, { op: "plan" });
/** @type {any} */
const plan = (planned && planned.plan) || {};
const goals = (plan.goals || []).map((g) => ({
  id: g.id,
  title: g.title || g.id,
  status: g.status || "?",
  parent: g.parent || null,
  after: g.after || [],
  scope: g.scope || null,
  files: (g.files || []).map((f) => String(f).split("\\").join("/")),
}));

// What can be started now: a goal that is not done and whose every declared predecessor has finished. This
// is the question an incoming session actually asks, and the plan already answers it. It is computed here
// rather than in the page for one reason beyond tidiness: a statement about the plan has to be checkable
// without a browser, and scripts/check-viz.mjs holds this list against the same rule from the outside. A
// goal that is already active sorts first - it is the one to pick up, not a new one.
const goalById = new Map(goals.map((g) => [g.id, g]));
const doneIds = new Set(goals.filter((g) => g.status === "done").map((g) => g.id));
const waitingOn = (g) => g.after.filter((a) => goalById.has(a) && !doneIds.has(a));
const readyGoals = goals
  .filter((g) => g.status !== "done" && waitingOn(g).length === 0)
  .sort((a, b) => (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1))
  .map((g) => ({ id: g.id, title: g.title, status: g.status, files: g.files.length }));

// Which goals touch which block. The page already dims a block when one of its goals is picked; this is
// the other direction, so a hover can say what a block is *for* and not only how big it is. The rule is the
// same prefix rule the click handler applies, kept in one place by being computed once, here.
const touches = (goal, key) => (key === "." || key === ""
  ? goal.files.some((f) => !f.includes("/"))
  : goal.files.some((f) => f === key || f.startsWith(key + "/")));
const regionGoals = {};
for (const row of regionList) {
  const owners = goals.filter((g) => touches(g, row.key));
  if (owners.length) regionGoals[row.key] = owners.map((g) => g.id);
}

// A goal on the drawing needs a place. It does not get a coordinate of its own - that would be a second
// layout claiming to be the same picture - it stands on the heaviest block it owns, so a goal and the code
// it touches are drawn in one place. A goal that names no existing file gets no anchor and is listed in the
// panel only, which is itself the fact worth seeing.
const anchorOf = new Map();
for (const goal of goals) {
  const owned = regionList.filter((row) => touches(goal, row.key)).sort((a, b) => b.lines - a.lines);
  if (owned.length) anchorOf.set(goal.id, owned[0].key);
}
const goalState = new Map(goals.map((g) => [g.id, g.status]));
// The declared ordering, restricted to the pairs both of which can be drawn. A dependency whose other end
// is not on the drawing belongs in the panel, not in a line to nowhere.
const goalArcs = (plan.edges || [])
  .filter((e) => e.kind === "after" && anchorOf.has(e.from) && anchorOf.has(e.to))
  .map((e) => ({ from: e.from, to: e.to, fromKey: anchorOf.get(e.from), toKey: anchorOf.get(e.to) }));

const payload = {
  root,
  generatedAt: new Date().toISOString(),
  counts: { files: view.files, lines: view.lines, edges: view.edges, tests: view.tests },
  // What --detail actually did, so the flag can be held against its own promise from outside the page:
  // how many blocks were opened, how many children were drawn, and how many were left out.
  detail: {
    limit: detailLimit,
    regions: regionList.filter((r) => r.fragments.length).length,
    fragments: regionList.reduce((n, r) => n + r.fragments.length, 0),
    hidden: regionList.reduce((n, r) => n + r.hidden, 0),
  },
  assessment: view.assessment ? {
    verdict: view.assessment.verdict,
    why: view.assessment.why || [],
    because: view.assessment.because || [],
  } : null,
  regions: regionList.sort((a, b) => b.lines - a.lines),
  edges,
  goals,
  ready: readyGoals,
  // The plan drawn onto the code: which goals stand on which block, and the ordering lines between them.
  // Both are carried rather than recomputed in the page so the same facts can be checked without a browser.
  regionGoals,
  goalArcs,
  goalState: Object.fromEntries(goalState),
  goalAnchor: Object.fromEntries(anchorOf),
  up: upPages.map((p) => ({
    label: String(p).split(/[\\/]/).pop(),
    href: relative(dirname(out), p).split("\\").join("/"),
  })),
  unmapped: (view.inventory && view.inventory.unmappedFiles) || [],
};

// ---- one page, no network, no bundle step ----
const html = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>${escapeHtml(relative(root, root) || root)} - project map</title>
<style>
  :root {
    --bg: #0c1016; --panel: #121a24; --line: #24303f; --text: #c9d6e4;
    --dim: #6b7c90; --accent: #6fc3ff; --warn: #ffb35c; --dead: #ff6b6b;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); }
  body { font: 13px/1.5 "Segoe UI", system-ui, sans-serif; display: flex; }
  #stage { flex: 1; position: relative; overflow: hidden; }
  canvas { display: block; width: 100%; height: 100%; cursor: grab; }
  canvas:active { cursor: grabbing; }
  #panel {
    width: 320px; background: var(--panel); border-left: 1px solid var(--line);
    overflow-y: auto; padding: 14px; font-size: 12px;
  }
  #panel h1 { font-size: 13px; margin: 0 0 8px; color: var(--accent); font-weight: 600; }
  #up { margin-bottom: 10px; display: flex; flex-wrap: wrap; gap: 4px 12px; }
  #up a { color: var(--accent); text-decoration: none; font-size: 11.5px; }
  #up a:hover { text-decoration: underline; }
  #panel h2 { font-size: 11px; margin: 16px 0 6px; color: var(--dim); text-transform: uppercase; letter-spacing: .08em; }
  .kv { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; }
  .kv span:last-child { color: var(--text); font-variant-numeric: tabular-nums; }
  .kv span:first-child { color: var(--dim); }
  .goal { padding: 4px 6px; border-left: 2px solid var(--line); margin: 3px 0; cursor: pointer; }
  .goal[data-status="done"] { border-left-color: #4ec9a0; }
  .goal[data-status="active"] { border-left-color: var(--accent); }
  .goal[data-status="blocked"] { border-left-color: var(--dead); }
  .goal[data-status="open"] { border-left-color: var(--warn); }
  .goal:hover, .goal.sel { background: #1a2430; }
  .goal b { display: block; font-weight: 600; color: var(--text); }
  .goal small { color: var(--dim); }
  .goal[data-status="done"] b { color: var(--dim); font-weight: 400; }
  #hint {
    position: absolute; left: 12px; bottom: 10px; color: var(--dim); font-size: 11px;
    pointer-events: none; text-shadow: 0 1px 2px #000;
  }
  #tip {
    position: absolute; padding: 4px 7px; background: #0a0f16; border: 1px solid var(--line);
    border-radius: 3px; font-size: 11px; pointer-events: none; display: none; white-space: pre;
    z-index: 5;
  }
</style>
</head>
<body>
<div id="stage">
  <canvas id="c"></canvas>
  <div id="tip"></div>
  <div id="hint">drag to turn - wheel to zoom - hover a block for its region and its goals</div>
</div>
<div id="panel">
  <div id="up"></div>
  <h1 id="title"></h1>
  <div id="summary"></div>
  <h2>Next</h2>
  <div id="next"></div>
  <h2>Plan</h2>
  <div id="goals"></div>
  <h2>Verdict</h2>
  <div id="verdict"></div>
</div>
<script id="data" type="application/json">${JSON.stringify(payload).replace(/</g, "\\u003c")}</script>
<script>
"use strict";
const DATA = JSON.parse(document.getElementById("data").textContent);
const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
const tip = document.getElementById("tip");
const stage = document.getElementById("stage");

let W = 0, H = 0, DPR = 1;
function resize() {
  DPR = window.devicePixelRatio || 1;
  W = stage.clientWidth; H = stage.clientHeight;
  canvas.width = Math.floor(W * DPR);
  canvas.height = Math.floor(H * DPR);
  canvas.style.width = W + "px";
  canvas.style.height = H + "px";
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  draw();
}
window.addEventListener("resize", resize);

// ---- layout: a region's seat is decided by its path, so the same project always looks the same
// The plan is a hierarchy; so is a directory tree. Both are placed by the same rule: an item sits
// above its parent, and siblings are spread around the parent's axis.
const lanes = new Map(); // depth -> Map(parentKey -> count)
const pos = new Map();
const depthScale = 190;   // vertical gap between levels
const ringStep = 210;     // horizontal spread per sibling

function seat(segments) {
  // Walk down the path, placing each level around its parent's axis at an increasing radius.
  let parentKey = "";
  let px = 0, pz = 0;
  for (let i = 0; i < segments.length; i++) {
    const key = segments.slice(0, i + 1).join("/");
    if (pos.has(key)) { px = pos.get(key).x; pz = pos.get(key).z; parentKey = key; continue; }
    if (!lanes.has(i)) lanes.set(i, new Map());
    const bucket = lanes.get(i);
    const n = bucket.get(parentKey) || 0;
    bucket.set(parentKey, n + 1);
    // Golden-angle spiral: siblings spread evenly without needing to know the total in advance.
    const angle = n * 2.39996 + i * 0.7;
    const radius = i === 0 ? 0 : 70 + Math.sqrt(n) * ringStep * 0.45;
    const x = px + Math.cos(angle) * radius;
    const z = pz + Math.sin(angle) * radius;
    pos.set(key, { x, y: -i * depthScale, z });
    px = x; pz = z; parentKey = key;
  }
  return pos.get(segments.join("/")) || { x: 0, y: 0, z: 0 };
}

for (const r of DATA.regions) seat(r.key.split("/"));

// A region's height is its weight: square root, so the biggest region does not dwarf every other.
let maxLines = 1;
for (const r of DATA.regions) if (r.lines > maxLines) maxLines = r.lines;
const maxTall = 150;
for (const r of DATA.regions) {
  const p = pos.get(r.key);
  r.x = p.x; r.y = p.y; r.z = p.z;
  r.h = 6 + Math.sqrt(r.lines / maxLines) * maxTall;
  r.w = 26 + Math.min(46, Math.sqrt(r.files) * 7);
}

// ---- projection: yaw around the vertical axis, then a fixed pitch ----
let yaw = -0.55, pitch = 0.62, zoom = 1, panX = 0, panY = 0;

function project(x, y, z) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const rx = x * cy - z * sy;
  const rz = x * sy + z * cy;
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const ry = y * cp - rz * sp;
  const depth = y * sp + rz * cp;
  return { x: rx * zoom + W / 2 + panX, y: ry * zoom + H / 2 + panY, d: depth };
}

const LANG_COLOR = {
  js: [111, 195, 255], rs: [255, 163, 92], cs: [164, 132, 255], c: [110, 220, 170],
  py: [255, 214, 102], asm: [255, 110, 110], json: [120, 140, 160], md: [150, 170, 190],
  "(unrecognised)": [90, 100, 112],
};
function colorOf(lang) {
  const c = LANG_COLOR[lang] || [130, 150, 175];
  return c;
}
function shade(rgb, f) {
  return "rgb(" + Math.round(rgb[0] * f) + "," + Math.round(rgb[1] * f) + "," + Math.round(rgb[2] * f) + ")";
}

// ---- draw ----
let hitBoxes = [];
// The region keys the selected goal touches, or null when nothing is selected.
let lit = null;

const regionByKey = new Map(DATA.regions.map((r) => [r.key, r]));

// The four states a plan writes, and a neutral for anything else. This map is the reason the stylesheet
// rule below is written against the names plans actually use rather than against a guess.
const STATE_COLOR = { done: "#4ec9a0", active: "#6fc3ff", blocked: "#ff6b6b", open: "#ffb35c" };
function stateColor(s) { return STATE_COLOR[s] || "#8b9bb0"; }

function draw() {
  ctx.clearRect(0, 0, W, H);

  // background grid: a floor at the deepest level, so "where am I" has an answer
  const deepY = -(maxDepthSeen()) * depthScale;
  drawFloor(deepY);

  const order = DATA.regions.slice().sort((a, b) => {
    const pa = project(a.x, a.y, a.z), pb = project(b.x, b.y, b.z);
    return pa.d - pb.d;
  });

  // roads first, so blocks sit on top of them
  ctx.lineWidth = 1;
  for (const e of DATA.edges) {
    const A = regionByKey.get(e.a), B = regionByKey.get(e.b);
    if (!A || !B) continue;
    const a = project(A.x, A.y + A.h * 0.5, A.z);
    const b = project(B.x, B.y + B.h * 0.5, B.z);
    const alpha = Math.min(0.5, 0.05 + Math.sqrt(e.n) * 0.035);
    ctx.strokeStyle = "rgba(111,195,255," + alpha.toFixed(3) + ")";
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  // The plan's own ordering, drawn as arcs above the code. A dependency is an intent line rather than a
  // structural one, so it is curved and coloured by state instead of sharing the roads the imports use.
  if (zoom > LABEL_ZOOM) {
    for (const arc of DATA.goalArcs) {
      const A = regionByKey.get(arc.fromKey), B = regionByKey.get(arc.toKey);
      if (!A || !B) continue;
      const a = project(A.x, A.y - A.h, A.z);
      const b = project(B.x, B.y - B.h, B.z);
      const lift = 18 + Math.min(70, Math.hypot(b.x - a.x, b.y - a.y) * 0.16);
      const dim = lit && !(lit.has(arc.fromKey) || lit.has(arc.toKey));
      ctx.strokeStyle = dim ? "rgba(90,104,120,0.25)" : stateColor(DATA.goalState[arc.from] || "?");
      ctx.globalAlpha = dim ? 1 : 0.55;
      ctx.lineWidth = dim ? 0.8 : 1.3;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo((a.x + b.x) / 2, (a.y + b.y) / 2 - lift, b.x, b.y);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  hitBoxes = [];
  for (const r of order) {
    drawBlock(r);
  }

  // Flags last, so a goal is never hidden behind the block it stands on.
  if (zoom > LABEL_ZOOM) {
    for (const r of order) {
      const owners = DATA.regionGoals[r.key];
      if (!owners || !owners.length) continue;
      const on = !lit || lit.has(r.key);
      const top = project(r.x, r.y - r.h, r.z);
      owners.forEach((id, i) => {
        const state = DATA.goalState[id] || "?";
        const bx = top.x + i * 5 - (owners.length - 1) * 2.5;
        const poleH = 16 + i * 7;
        ctx.strokeStyle = on ? stateColor(state) : "rgba(90,104,120,0.4)";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(bx, top.y);
        ctx.lineTo(bx, top.y - poleH);
        ctx.stroke();
        ctx.fillStyle = on ? stateColor(state) : "rgba(90,104,120,0.4)";
        ctx.beginPath();
        ctx.moveTo(bx, top.y - poleH);
        ctx.lineTo(bx + 9, top.y - poleH + 4);
        ctx.lineTo(bx, top.y - poleH + 8);
        ctx.closePath();
        ctx.fill();
      });
    }
  }
}

let _maxDepth = 0;
function maxDepthSeen() {
  if (_maxDepth) return _maxDepth;
  for (const r of DATA.regions) if (r.depth > _maxDepth) _maxDepth = r.depth;
  return _maxDepth;
}

function drawFloor(y) {
  const S = 1400;
  const pts = [];
  for (const [x, z] of [[-S, -S], [S, -S], [S, S], [-S, S]]) pts.push(project(x, y, z));
  ctx.fillStyle = "rgba(255,255,255,0.015)";
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = "rgba(255,255,255,0.04)";
  for (let g = -S; g <= S; g += 140) {
    const a = project(g, y, -S), b = project(g, y, S);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    const c = project(-S, y, g), d = project(S, y, g);
    ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.stroke();
  }
}

// One box in the isometric view. Both a region slab and the --detail columns standing on its roof are
// drawn by this, so a fragment cannot end up in a different projection from its parent.
function drawBox(x, y, z, w, d, h, rgb, stroke) {
  // the four bottom corners and the four top ones, projected
  const B = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) =>
    project(x + sx * w / 2, y, z + sz * d / 2));
  const T = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) =>
    project(x + sx * w / 2, y - h, z + sz * d / 2));

  // pick the two visible sides by comparing projected spread
  const faces = [
    { q: [0, 1], f: 0.55 }, { q: [1, 2], f: 0.40 },
    { q: [2, 3], f: 0.75 }, { q: [3, 0], f: 0.30 },
  ];
  for (const face of faces) {
    const [i, j] = face.q;
    ctx.fillStyle = shade(rgb, face.f);
    ctx.beginPath();
    ctx.moveTo(B[i].x, B[i].y);
    ctx.lineTo(B[j].x, B[j].y);
    ctx.lineTo(T[j].x, T[j].y);
    ctx.lineTo(T[i].x, T[i].y);
    ctx.closePath();
    ctx.fill();
  }
  // top face, brightest
  ctx.fillStyle = shade(rgb, 1.0);
  ctx.beginPath();
  ctx.moveTo(T[0].x, T[0].y);
  for (let i = 1; i < 4; i++) ctx.lineTo(T[i].x, T[i].y);
  ctx.closePath();
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    ctx.stroke();
  }
  return { cx: (T[0].x + T[2].x) / 2, cy: (T[0].y + T[2].y) / 2 };
}

// A column is only worth drawing once the view is close enough for it to be more than a smudge. That is
// what makes this a level of detail rather than a drawing that happens to be dense at every distance.
const DETAIL_ZOOM = 0.45;
const LABEL_ZOOM = 0.3;

function drawBlock(r) {
  // A selected goal dims everything it does not touch, so "which of these blocks are mine" is answered by
  // looking rather than by reading a path list. lit is null until something is chosen.
  const on = !lit || lit.has(r.key);
  const rgb = on ? colorOf(r.language) : [34, 42, 52];
  const h = r.h, w = r.w, d = r.w;
  const mine = !!(lit && lit.has(r.key));
  const { cx, cy } = drawBox(r.x, r.y, r.z, w, d, h, rgb,
    { color: mine ? "#ffd479" : "rgba(0,0,0,0.35)", width: mine ? 1.8 : 0.7 });

  // --detail: a heavy block carries its own children as columns on the roof, tallest first. Without this
  // the flag promised an inside view and drew nothing, which is worse than not offering the flag.
  if (on && r.fragments && r.fragments.length && zoom > DETAIL_ZOOM) {
    const n = r.fragments.length;
    const span = d * 0.78;
    const slot = span / n;
    const cw = Math.max(1.5, Math.min(w * 0.62, slot * 0.72));
    for (let i = 0; i < n; i++) {
      const f = r.fragments[i];
      const cz = r.z - span / 2 + slot * (i + 0.5);
      const ch = 2 + f.share * h * 0.85;
      drawBox(r.x, r.y - h, cz, cw, slot * 0.78, ch, f.test ? [78, 201, 160] : rgb, null);
    }
  }

  hitBoxes.push({ r, x0: cx - w / 2, y0: cy - h, x1: cx + w / 2, y1: cy + 10, cx, cy });

  // a label only where it stays readable: the heavy regions, and only while the view is close enough
  if (r.lines > maxLines * 0.18 && zoom > LABEL_ZOOM) {
    ctx.fillStyle = "rgba(10,15,22,0.85)";
    ctx.font = "11px 'Segoe UI', system-ui, sans-serif";
    const label = r.key.split("/").slice(-1)[0];
    const tw = ctx.measureText(label).width;
    ctx.fillRect(cx - tw / 2 - 3, cy - 16, tw + 6, 14);
    ctx.fillStyle = "#e8f0f8";
    ctx.fillText(label, cx - tw / 2, cy - 5);
  }
}

// ---- interaction ----
let dragging = false, lastX = 0, lastY = 0;
canvas.addEventListener("mousedown", (e) => { dragging = true; lastX = e.clientX; lastY = e.clientY; });
window.addEventListener("mouseup", () => { dragging = false; });
window.addEventListener("mousemove", (e) => {
  if (dragging) {
    yaw += (e.clientX - lastX) * 0.008;
    pitch = Math.max(0.12, Math.min(1.35, pitch + (e.clientY - lastY) * 0.005));
    lastX = e.clientX; lastY = e.clientY;
    draw();
    return;
  }
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  let found = null;
  for (const b of hitBoxes) {
    if (mx >= b.x0 && mx <= b.x1 && my >= b.y0 && my <= b.y1) found = b;
  }
  if (found) {
    const r = found.r;
    let text = r.key + "\\n" + r.files + " files - " + r.lines.toLocaleString() + " lines"
      + (r.tests ? " - " + r.tests + " tests" : "") + "\\n"
      + r.languages.slice(0, 3).map(([l, n]) => l + " " + n).join(", ");
    const owners = DATA.regionGoals[r.key] || [];
    if (owners.length) {
      text += "\\n" + owners.slice(0, 4).map((id) => id + " (" + (DATA.goalState[id] || "?") + ")").join(", ")
        + (owners.length > 4 ? " +" + (owners.length - 4) : "");
    }
    if (r.hidden) {
      text += "\\n" + r.fragments.length + " of " + (r.fragments.length + r.hidden)
        + " file(s) drawn, biggest " + r.fragments[0].name + " at " + Math.round(r.fragments[0].share * 100) + "%";
    }
    tip.style.display = "block";
    tip.style.left = (mx + 14) + "px";
    tip.style.top = (my + 10) + "px";
    tip.textContent = text;
  } else {
    tip.style.display = "none";
  }
});
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  zoom = Math.max(0.15, Math.min(4, zoom * (e.deltaY < 0 ? 1.1 : 0.9)));
  draw();
}, { passive: false });

// ---- panel ----
document.getElementById("title").textContent = "map: " + (DATA.root.split(/[\\\\/]/).slice(-1)[0]);
document.getElementById("up").innerHTML = DATA.up.map((u) =>
  '<a href="' + esc(u.href) + '">up: ' + esc(u.label) + "</a>").join("");
const c = DATA.counts;
document.getElementById("summary").innerHTML = [
  ["files", c.files], ["lines", c.lines.toLocaleString()], ["edges", c.edges], ["tests", c.tests],
  ["regions", DATA.regions.length], ["goal files unmapped", DATA.unmapped.length],
  ["blocks opened", DATA.detail.regions], ["columns drawn", DATA.detail.fragments],
  ["files left out", DATA.detail.hidden],
].map(([k, v]) => '<div class="kv"><span>' + k + '</span><span>' + v + '</span></div>').join("");

const byStatus = {};
for (const g of DATA.goals) byStatus[g.status] = (byStatus[g.status] || 0) + 1;

// The unblocked list is computed in Node and carried in the payload, so this page only draws it. The two
// helpers below stay because the plan list further down still needs them.
const goalById = new Map(DATA.goals.map((g) => [g.id, g]));
const doneIds = new Set(DATA.goals.filter((g) => g.status === "done").map((g) => g.id));
const waitingOn = (g) => g.after.filter((a) => goalById.has(a) && !doneIds.has(a));

const goalRow = (g, note) => '<div class="goal" data-goal="' + esc(g.id) + '" data-status="' + esc(g.status) + '">'
  + '<b>' + esc(g.title) + '</b><small>' + esc(g.id) + " - " + esc(g.status) + (note ? " - " + note : "") + '</small></div>';

document.getElementById("next").innerHTML = DATA.ready.length
  ? DATA.ready.slice(0, 20).map((g) => goalRow(g, g.files ? g.files + " files" : "")).join("")
  : '<div class="kv"><span>nothing unblocked</span><span>0</span></div>';

const goalEl = document.getElementById("goals");
goalEl.innerHTML = Object.entries(byStatus).map(([s, n]) =>
  '<div class="kv"><span>' + s + '</span><span>' + n + '</span></div>').join("")
  + DATA.goals.map((g) => {
    const waits = waitingOn(g);
    return goalRow(g, waits.length ? "after " + waits.slice(0, 3).join(", ") : (g.files.length ? g.files.length + " files" : ""));
  }).join("");

// Which blocks a goal owns. A goal names files; a block is a region key. The match is a path prefix, and
// the root region takes the files that sit at the top with no directory of their own.
function regionKeysFor(goal) {
  const keys = new Set();
  for (const r of DATA.regions) {
    if (r.key === "." || r.key === "") {
      if (goal.files.some((f) => !f.includes("/"))) keys.add(r.key);
      continue;
    }
    if (goal.files.some((f) => f === r.key || f.startsWith(r.key + "/"))) keys.add(r.key);
  }
  return keys;
}

let selected = null;
document.getElementById("panel").addEventListener("click", (e) => {
  const el = e.target.closest(".goal");
  if (!el || !el.dataset.goal) return;
  const goal = goalById.get(el.dataset.goal);
  if (!goal) return;
  if (selected === goal.id) {
    selected = null;
    lit = null;
  } else {
    selected = goal.id;
    lit = regionKeysFor(goal);
  }
  for (const node of document.querySelectorAll(".goal")) node.classList.toggle("sel", node.dataset.goal === selected);
  draw();
});

document.getElementById("verdict").innerHTML = DATA.assessment
  ? '<div class="kv"><span>verdict</span><span>' + esc(DATA.assessment.verdict) + '</span></div>'
    + DATA.assessment.because.map((b) => '<div class="kv"><span></span><span>' + esc(b) + '</span></div>').join("")
  : "";

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

resize();
</script>
</body>
</html>
`;

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html, "utf8");
console.log("regions:", regionList.length, "edges:", edges.length, "goals:", goals.length);
console.log("wrote", out, (html.length / 1024).toFixed(1) + " KiB");
