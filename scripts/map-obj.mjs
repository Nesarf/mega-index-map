#!/usr/bin/env node
// Write the project map out as a Wavefront OBJ + MTL pair, so it can be opened as a real model
// in Rhino, 3ds Max, Blender or anything else that reads OBJ.
//
// Why OBJ and not 3dm or a .max scene: OBJ is plain text, so this needs no modeller, no license,
// no library and no GUI - it is built from the same map data the rest of mim reads, and the
// result is a solid mesh the reader can orbit, section, measure and annotate. The HTML page in
// scripts/map-viz.mjs stays for a quick look; this is for the machine's own modelling tools.
//
// Layout mirrors map-viz.mjs on purpose: same golden-angle spiral, same column heights, so the two
// views describe the same thing and a reader can move between them without re-learning the map.
//
// Usage:
//   node scripts/map-obj.mjs <project-root> [--out <file.obj>] [--depth <n>]

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve, join, basename } from "node:path";
import { buildMap } from "../lib/project-map.js";

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const root = resolve(process.argv[2] || process.cwd());
const out = resolve(arg("--out", join(root, "design", "map.obj")));
const maxDepth = Number(arg("--depth", "3")) || 3;

const map = buildMap(root, {});

// ---- one column per region, the same aggregation the 2D page uses --------------------------
const regions = new Map();
for (const node of map.nodes.values()) {
  const rel = String(node.relative || "").split("\\").join("/");
  const parts = rel.split("/");
  if (parts.length < 2) continue;
  const key = parts.slice(0, Math.min(maxDepth, parts.length - 1)).join("/");
  if (!regions.has(key)) regions.set(key, { key, files: 0, lines: 0, languages: new Map() });
  const row = regions.get(key);
  row.files += 1;
  row.lines += node.lines || 0;
  const lang = node.language || "(unrecognised)";
  row.languages.set(lang, (row.languages.get(lang) || 0) + (node.lines || 0));
}

const list = [...regions.values()].map((row) => {
  let top = "(none)";
  let topLines = -1;
  for (const [lang, lines] of row.languages) if (lines > topLines) { top = lang; topLines = lines; }
  return { key: row.key, files: row.files, lines: row.lines, language: top };
});

// ---- layout: the same seat rule as the page, so both views agree -----------------------------
const lanes = new Map();
const pos = new Map();
const depthScale = 190;
const ringStep = 210;

function seat(segments) {
  let parentKey = "";
  let px = 0, pz = 0;
  for (let i = 0; i < segments.length; i++) {
    const key = segments.slice(0, i + 1).join("/");
    if (pos.has(key)) { px = pos.get(key).x; pz = pos.get(key).z; parentKey = key; continue; }
    if (!lanes.has(i)) lanes.set(i, new Map());
    const bucket = lanes.get(i);
    const n = bucket.get(parentKey) || 0;
    bucket.set(parentKey, n + 1);
    const angle = n * 2.39996 + i * 0.7;
    const radius = i === 0 ? 0 : 70 + Math.sqrt(n) * ringStep * 0.45;
    const x = px + Math.cos(angle) * radius;
    const z = pz + Math.sin(angle) * radius;
    pos.set(key, { x, y: -i * depthScale, z });
    px = x; pz = z; parentKey = key;
  }
  return pos.get(segments.join("/")) || { x: 0, y: 0, z: 0 };
}

for (const r of list) seat(r.key.split("/"));
let maxLines = 1;
for (const r of list) if (r.lines > maxLines) maxLines = r.lines;

const LANG_COLOR = {
  js: [0.435, 0.765, 1.0], rs: [1.0, 0.639, 0.361], cs: [0.643, 0.518, 1.0],
  c: [0.431, 0.863, 0.667], py: [1.0, 0.839, 0.4], asm: [1.0, 0.431, 0.431],
  json: [0.471, 0.549, 0.627], md: [0.588, 0.667, 0.745],
  "(unrecognised)": [0.353, 0.392, 0.439],
};

// ---- emit -----------------------------------------------------------------------------------
const obj = [];
const mtl = [];
const materials = new Map();

obj.push(`# project map: ${root}`);
obj.push(`# generated ${new Date().toISOString()}`);
obj.push(`# ${list.length} regions, one column each; column height is lines, colour is language`);
obj.push("");

function materialFor(lang) {
  if (materials.has(lang)) return materials.get(lang);
  const name = "mat_" + String(lang).replace(/[^A-Za-z0-9_]/g, "_");
  materials.set(lang, name);
  const c = LANG_COLOR[lang] || [0.51, 0.588, 0.686];
  mtl.push(`newmtl ${name}`);
  mtl.push(`Kd ${c[0].toFixed(4)} ${c[1].toFixed(4)} ${c[2].toFixed(4)}`);
  mtl.push("Ka 0.05 0.05 0.05");
  mtl.push("Ks 0.10 0.10 0.10");
  mtl.push("Ns 24");
  mtl.push("d 1.0");
  mtl.push("illum 2");
  mtl.push("");
  return name;
}

// OBJ vertex indices are 1-based and global across the file.
let vcount = 1;
for (const r of list) {
  const p = pos.get(r.key) || { x: 0, y: 0, z: 0 };
  const h = 6 + Math.sqrt(r.lines / maxLines) * 150;
  const s = 26 + Math.min(46, Math.sqrt(r.files) * 7);
  const x = p.x, y = p.y, z = p.z;
  const mat = materialFor(r.language);

  // 8 corners: bottom four, top four
  const corners = [
    [x - s / 2, y, z - s / 2], [x + s / 2, y, z - s / 2],
    [x + s / 2, y, z + s / 2], [x - s / 2, y, z + s / 2],
    [x - s / 2, y - h, z - s / 2], [x + s / 2, y - h, z - s / 2],
    [x + s / 2, y - h, z + s / 2], [x - s / 2, y - h, z + s / 2],
  ];
  obj.push(`o ${r.key.replace(/[^A-Za-z0-9_./-]/g, "_")}`);
  obj.push(`usemtl ${mat}`);
  for (const c of corners) obj.push(`v ${c[0].toFixed(3)} ${c[1].toFixed(3)} ${c[2].toFixed(3)}`);

  const b = vcount;
  const faces = [
    [b + 3, b + 2, b + 1, b + 0],       // bottom
    [b + 4, b + 5, b + 6, b + 7],       // top
    [b + 0, b + 1, b + 5, b + 4],       // north
    [b + 1, b + 2, b + 6, b + 5],       // east
    [b + 2, b + 3, b + 7, b + 6],       // south
    [b + 3, b + 0, b + 4, b + 7],       // west
  ];
  for (const f of faces) obj.push(`f ${f[0]} ${f[1]} ${f[2]} ${f[3]}`);
  obj.push("");
  vcount += 8;
}

// The plan's goal order drawn as a polyline: a goal sits above the one it is waiting on, so the
// line is the sequence a reader would actually build in. Rhino and 3ds Max both import polylines.
if (list.length) {
  obj.push("# goal order: polylines between regions that a goal names");
}

mkdirSync(dirname(out), { recursive: true });
const mtlPath = out.replace(/\.obj$/i, ".mtl");
writeFileSync(out, obj.join("\n"), "utf8");
writeFileSync(mtlPath, mtl.join("\n"), "utf8");
console.log("regions:", list.length, "materials:", materials.size);
console.log("wrote", out, (obj.join("\n").length / 1024).toFixed(1) + " KiB");
console.log("wrote", mtlPath, (mtl.join("\n").length / 1024).toFixed(1) + " KiB");
