#!/usr/bin/env node
// Focused regression checks for public tool behavior. Run with:
//   MEGA_DSH_TOOLS=/path/to/@deepseek-ai/dsh-tools/lib/index.js node scripts/test-regressions.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zstdCompressSync, deflateRawSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const peer = process.env.MEGA_DSH_TOOLS;
if (peer) {
const peerUrl = pathToFileURL(path.resolve(peer)).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@deepseek-ai/dsh-tools") return { url: peerUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), "mega-regressions-"));
process.env.DSH_HOME = home;

const crcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < table.length; n++) {
    let value = n;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value;
  }
  return table;
})();
function crc32(buf) {
  let value = -1;
  for (const byte of buf) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ -1) >>> 0;
}
function zipStored(entries, streaming = false) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.data, "utf8");
    const compressed = streaming ? deflateRawSync(data) : data;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(streaming ? 8 : 0, 6);
    header.writeUInt16LE(streaming ? 8 : 0, 8);
    header.writeUInt32LE(streaming ? 0 : crc32(data), 14);
    header.writeUInt32LE(streaming ? 0 : compressed.length, 18);
    header.writeUInt32LE(streaming ? 0 : data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt32LE(crc32(data), 16);
    directory.writeUInt16LE(streaming ? 8 : 0, 8);
    directory.writeUInt16LE(streaming ? 8 : 0, 10);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42);
    const descriptor = Buffer.alloc(streaming ? 16 : 0);
    if (streaming) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc32(data), 4);
      descriptor.writeUInt32LE(compressed.length, 8);
      descriptor.writeUInt32LE(data.length, 12);
    }
    local.push(header, name, compressed, descriptor);
    central.push(directory, name);
    offset += header.length + name.length + compressed.length + descriptor.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

async function loadTools() {
  const { validateJsonSchemaValue } = await import("@deepseek-ai/dsh-tools");
  // A literal specifier rather than pathToFileURL(path.join(ROOT, ...)): the specifier resolves to the same
  // file, and it lets the dependency graph see the edge. The dynamic form is kept because registerHooks has
  // to run first - a static import would be hoisted above it and load the plugin without the peer hook.
  const plugin = await import("../lib/index.js");
  const registered = new Map();
  await plugin.apply({
    tools: { register: (tool) => registered.set(tool.name, tool) },
    logger: { info: () => {}, warn: () => {} },
  }, { bootstrap: "off" });
  const call = async (name, args) => {
    const tool = registered.get(name);
    assert.ok(tool && typeof tool.execute === "function", `${name} is publicly registered`);
    const result = await tool.execute(args);
    const violations = validateJsonSchemaValue(tool.output.schema, result);
    assert.deepEqual(violations, [], `${name} output matches its declared schema`);
    return result;
  };
  return { call };
}

try {
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const record = JSON.stringify({ type: "user/message", data: { content: [{ type: "text", text: "localhost:8123" }] } }) + "\n";
  fs.writeFileSync(path.join(sessions, "session.jsonl"), record, "utf8");
  fs.writeFileSync(path.join(sessions, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(record, "utf8")));
  const archive = path.join(sessions, "export.zip");
  fs.writeFileSync(archive, zipStored([
    { name: "session.jsonl", data: record },
    { name: "subagents/worker/session.jsonl", data: record },
  ]));
  fs.writeFileSync(path.join(sessions, "streaming.zip"), zipStored([
    { name: "session.v4.jsonl", data: record },
    { name: "subagents/worker/session.v4.jsonl", data: record },
  ], true));
  const empty = path.join(sessions, "session.v5.jsonl");
  fs.writeFileSync(empty, "", "utf8");
  const broken = path.join(sessions, "session.v6.jsonl.zstd");
  fs.writeFileSync(broken, Buffer.from("incomplete compressed log", "utf8"));

  const { call } = await loadTools();
  const legacySeen = {};
  for (const file of [path.join(sessions, "session.jsonl"), archive]) {
    const stat = fs.statSync(file);
    legacySeen[file] = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  }
  fs.writeFileSync(path.join(home, "library", "bootstrap-state.json"), JSON.stringify({ seen: legacySeen }), "utf8");
  const first = await call("library_sessions", { op: "bootstrap", dir: sessions, budgetMs: 60000 });
  assert.equal(first.records, 6, "plain, zstd, stored and streaming ZIP members are read despite legacy markers");
  // 2026-11-17: these four assertions used to demand that a damaged session keep the whole pass at
  // partial and stay out of the marker. That turned out to be the bug rather than the requirement: a
  // torn last frame is how a real session ends when the host is killed mid-write, so re-reading the
  // same bytes at every boot bought nothing and held the pass at partial for ever. Damage inside a
  // file that OPENED is now a diagnostic; only a file that could not be opened at all is retried.
  // `broken` here is the first kind - a .zstd name over bytes that are not zstd.
  assert.equal(first.phase, "complete", "damage inside a file that opened does not hold the pass back");
  assert.ok(first.found >= 1, "decoded records reached mining");

  const statePath = path.join(home, "library", "bootstrap-state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.ok(state.seen[broken], "a file that opened but did not decode still gets its marker");
  assert.ok(state.seen[empty], "a valid empty session has a success marker");
  assert.ok(state.seen[archive].startsWith("jsonl-zip-v1:"), "ZIP marker uses the corrected reader format");

  // The other kind - listed, then unopenable - has no fixture here on purpose: making one on Windows
  // means ACL work, and that would turn this suite into a permissions suite. Its behaviour is the
  // catch around readFileSync in mineSessionFile, and the self-check covers the split from the other
  // side by asserting unreadable is zero while failed is not. Stated rather than quietly skipped.
  const second = await call("library_sessions", { op: "bootstrap", dir: sessions, budgetMs: 60000 });
  assert.equal(second.sessionsTotal, 0, "nothing is retried when every file could be opened");
  assert.equal(second.phase, "complete", "and the pass stays complete");

  fs.writeFileSync(broken, zstdCompressSync(Buffer.from(record, "utf8")));
  const repaired = await call("library_sessions", { op: "bootstrap", dir: sessions });
  assert.equal(repaired.phase, "complete", "a repaired session completes on the next pass");
  assert.equal(repaired.records, 1);

  const project = path.join(home, "project");
  fs.mkdirSync(path.join(project, "pkg"), { recursive: true });
  fs.mkdirSync(path.join(project, "tests"), { recursive: true });
  fs.writeFileSync(path.join(project, "pkg", "__init__.py"), "", "utf8");
  fs.writeFileSync(path.join(project, "pkg", "util.py"), "def f():\n    return 1\n", "utf8");
  fs.writeFileSync(path.join(project, "pkg", "consumer.py"), "from .util import f\n", "utf8");
  fs.writeFileSync(path.join(project, "tests", "test_absolute.py"), "from pkg.util import f\n", "utf8");
  fs.writeFileSync(path.join(project, "tests", "keep.mjs"), "import value from '../pkg/util.js';\n", "utf8");
  fs.writeFileSync(path.join(project, "pkg", "util.js"), "export default 1;\n", "utf8");
  const python = await call("library_project", { op: "affects", root: project, file: "pkg/util.py" });
  assert.equal(python.ok, true);
  assert.ok(python.files.includes("tests/test_absolute.py"), "Python absolute package import is internal");
  assert.ok(python.files.includes("pkg/consumer.py"), "Python explicit relative import is internal");
  const javascript = await call("library_project", { op: "affects", root: project, file: "pkg/util.js" });
  assert.equal(javascript.ok, true);
  assert.ok(javascript.files.includes("tests/keep.mjs"), "JavaScript relative import remains internal");

  // op=plan and op=map had no regression check at all until now, while three repositories on this
  // machine keep a design/PLAN.json that this reader is the only way in to. A reader nobody tests,
  // pointed at maps that decide what gets built next, is the wrong way round.
  //
  // The fixture rides on the tree the affects checks above already built, so it costs one file.
  fs.mkdirSync(path.join(project, "design"), { recursive: true });
  fs.writeFileSync(path.join(project, "design", "PLAN.json"), JSON.stringify({
    title: "fixture",
    goals: [
      { id: "root", title: "the root", scope: "project", status: "active", parent: null, after: [], touches: ["pkg"], verifiedBy: ["tests/keep.mjs"] },
      { id: "child", title: "a child", scope: "task", status: "open", parent: "root", after: ["root"], touches: ["pkg/util.py", "pkg/gone.py"], verifiedBy: ["tests/none.mjs", "tests/test_absolute.py"] },
      { id: "orphan", title: "a goal whose edges go nowhere", scope: "task", status: "open", parent: "ghost", after: ["ghost"], touches: [], verifiedBy: [] },
    ],
  }, null, 2), "utf8");

  const plan = await call("library_project", { op: "plan", root: project });
  assert.equal(plan.ok, true);
  assert.equal(plan.plan.source, "design/PLAN.json", "the file it read is named in the answer");
  assert.equal(plan.plan.total, 3, "three goals are read");
  assert.deepEqual(plan.plan.byStatus, { active: 1, open: 2 }, "statuses are counted");

  const rootGoal = plan.plan.goals.find((g) => g.id === "root");
  // A directory stands for the files the graph knows under it - not for the directory, and not for
  // everything on disk. This is the shape three repositories rely on: goals name src/, self/, boot/.
  assert.ok(rootGoal.files.includes("pkg/util.py"), "a directory in touches stands for files under it");
  assert.ok(rootGoal.files.includes("pkg/consumer.py"), "and for more than the first of them");
  assert.deepEqual(rootGoal.tests, ["tests/keep.mjs"], "a verifiedBy path that exists is kept");

  // One broken record per kind. A missing report that reported nothing would let a stale plan look
  // healthy, which is precisely the failure this reader exists to catch in somebody else's repository.
  const missing = plan.plan.missing.map((m) => m.kind + ":" + m.path).sort();
  assert.ok(missing.includes("touches:pkg/gone.py"), "a touched path that is not there is reported");
  assert.ok(missing.includes("verifiedBy:tests/none.mjs"), "a judge that is not there is reported");
  assert.ok(missing.includes("parent:ghost"), "a parent that is not there is reported");
  assert.ok(missing.includes("after:ghost"), "an ordering edge that is not there is reported");

  const cleanPlan = path.join(home, "clean-project");
  fs.mkdirSync(path.join(cleanPlan, "design"), { recursive: true });
  fs.writeFileSync(path.join(cleanPlan, "a.js"), "export default 1;\n", "utf8");
  fs.writeFileSync(path.join(cleanPlan, "tests.mjs"), "import a from './a.js';\n", "utf8");
  fs.writeFileSync(path.join(cleanPlan, "design", "PLAN.json"), JSON.stringify({
    goals: [{ id: "only", title: "a healthy plan", scope: "task", status: "done", parent: null, after: [], touches: ["a.js"], verifiedBy: ["tests.mjs"] }],
  }), "utf8");
  const healthy = await call("library_project", { op: "plan", root: cleanPlan });
  assert.deepEqual(healthy.plan.missing, [], "a plan whose every path exists reports nothing missing");
  assert.deepEqual(healthy.plan.conflicts, [], "and one in order reports nothing conflicting");

  // The plan contradicting itself: `after` says which goal comes first and `status` says what is
  // finished, so two shapes make both claims impossible at once. No file can settle either one, which
  // is why they are reported under `conflicts` rather than `missing` or `unverified` - the answer here
  // is a change to the plan, and the other two ask for a change to the code.
  let contradictionCase = 0;
  const contradiction = (goals) => {
    const where = path.join(home, "contradiction-" + (contradictionCase += 1));
    fs.mkdirSync(path.join(where, "design"), { recursive: true });
    fs.writeFileSync(path.join(where, "design", "PLAN.json"), JSON.stringify({ title: "fixture", goals }), "utf8");
    return where;
  };
  const ring = await call("library_project", { op: "plan", root: contradiction([
    { id: "a", title: "A", status: "open", after: ["b"] },
    { id: "b", title: "B", status: "open", after: ["a"] },
  ]) });
  assert.deepEqual(ring.plan.conflicts, [{ kind: "afterCycle", goal: "a", path: "a -> b -> a" }],
    "an ordering cycle is reported once, as the ring a reader can follow");

  const outOfOrder = await call("library_project", { op: "plan", root: contradiction([
    { id: "first", title: "F", status: "blocked" },
    { id: "second", title: "S", status: "done", after: ["first"] },
  ]) });
  assert.deepEqual(outOfOrder.plan.conflicts, [{ kind: "afterOrder", goal: "second", path: "first (blocked) before second (done)" }],
    "a goal finished while the one it waited for is not is reported");

  // A goal that is only being worked on has not finished, so it is not a conflict. Without this case the
  // two above would also pass if the check simply reported every ordering edge.
  const stillGoing = await call("library_project", { op: "plan", root: contradiction([
    { id: "first", title: "F", status: "done" },
    { id: "second", title: "S", status: "active", after: ["first"] },
    { id: "third", title: "T", status: "open", after: ["second"] },
  ]) });
  assert.deepEqual(stillGoing.plan.conflicts, [], "work in progress behind finished work is in order");

  // The templates are judged the same way a real plan is: each one must land in a fresh repository
  // and read back with an empty missing list, or the template itself is a broken record.
  const templateHome = path.join(home, "template-fixture");
  for (const file of [
    "README.md", "package.json", "scripts/selfcheck.mjs", "src/index.js", "src/convert.js",
    "docs/SPEC.md", "docs/NOTES.md", "tests/crosscheck.mjs",
  ]) {
    fs.mkdirSync(path.dirname(path.join(templateHome, file)), { recursive: true });
    fs.writeFileSync(path.join(templateHome, file), "// fixture\n", "utf8");
  }
  fs.mkdirSync(path.join(templateHome, "design"), { recursive: true });
  const templateDir = path.join(ROOT, "templates");
  const templateFiles = fs.readdirSync(templateDir).filter((n) => n.startsWith("PLAN.") && n.endsWith(".json")).sort();
  // Asserted by full relative path rather than by bare file name: the list then says which directory it is
  // about, and a reader - or a static checker - can see that these are the files under templates/. The bare
  // names come from a readdir, which is a fine way to enumerate a directory and a blind spot for anything
  // that has to find a path in the source text.
  assert.deepEqual(templateFiles.map((n) => "templates/" + n), [
    "templates/PLAN.capability.json", "templates/PLAN.environment.json", "templates/PLAN.languages.json",
    "templates/PLAN.migration.json", "templates/PLAN.minimal.json", "templates/PLAN.plan.json",
    "templates/PLAN.sections.json", "templates/PLAN.spec.json", "templates/PLAN.status.json",
    "templates/PLAN.structure.json", "templates/PLAN.units.json",
  ], "the eleven template kinds are all present");
  assert.ok(fs.existsSync(path.join(templateDir, "README.md")), "the template dictionary ships with them");
  for (const name of templateFiles) {
    const raw = JSON.parse(fs.readFileSync(path.join(templateDir, name), "utf8"));
    assert.ok(Array.isArray(raw.goals) || raw.goals === undefined, `${name} has goals or none`);
    for (const g of raw.goals || []) {
      assert.ok(g.id && g.title && g.status, `${name}: every goal carries id, title and status`);
    }
    fs.copyFileSync(path.join(templateDir, name), path.join(templateHome, "design", "PLAN.json"));
    const read = await call("library_project", { op: "plan", root: templateHome });
    assert.equal(read.ok, true, `${name} is read back`);
    assert.deepEqual(read.plan.missing, [], `${name} lands with an empty missing list`);
    assert.equal(read.plan.total, raw.goals ? raw.goals.length : 0, `${name} keeps all its goals`);
    const expected = Array.isArray(raw.sections) ? [...raw.sections].sort() : raw.goals ? ["plan", "units"] : ["environment", "status", "structure"].filter((s) => raw[s]);
    assert.deepEqual(read.plan.sections, expected.sort(), `${name} covers the sections it claims`);
  }

  // The two new refusals: a section declared but never written, and a structure entry that is not
  // there. Both are broken records, reported like a touched path or a judge that is not there.
  fs.writeFileSync(path.join(templateHome, "design", "PLAN.json"), JSON.stringify({
    title: "fixture",
    sections: ["status"],
    goals: [{ id: "only", title: "a goal", scope: "task", status: "done", parent: null, after: [], touches: ["README.md"], verifiedBy: ["scripts/selfcheck.mjs"] }],
  }), "utf8");
  const declaredAbsent = await call("library_project", { op: "plan", root: templateHome });
  assert.ok(declaredAbsent.plan.missing.some((m) => m.kind === "sections" && m.path === "status (declared but absent)"),
    "a section declared but never written is reported");

  fs.writeFileSync(path.join(templateHome, "design", "PLAN.json"), JSON.stringify({
    title: "fixture",
    sections: ["nope"],
    structure: { layout: "x", entries: { "gone-dir/": "role" } },
  }), "utf8");
  const badSections = await call("library_project", { op: "plan", root: templateHome });
  assert.ok(badSections.plan.missing.some((m) => m.kind === "sections" && m.path === "nope"),
    "a section name outside the five is reported");
  assert.ok(badSections.plan.missing.some((m) => m.kind === "structure" && m.path === "gone-dir/"),
    "a structure entry that is not there is reported");

  // The languagePlan block: a root that is not there is a broken record, and the block is carried through
  // as written. The declared language is deliberately NOT judged by the reader - a project can honestly be
  // mid-migration - so that finding belongs to op=map's assessment, and it is asserted further down.
  const languagePlanFixture = (core, extra) => JSON.stringify({
    title: "fixture",
    sections: ["units", "plan"],
    goals: [{ id: "only", title: "a goal", scope: "task", status: "done", parent: null, after: [], touches: ["README.md"], verifiedBy: ["scripts/selfcheck.mjs"] }],
    languagePlan: Object.assign({ core }, extra || {}),
  });
  fs.writeFileSync(path.join(templateHome, "design", "PLAN.json"),
    languagePlanFixture({ language: "js", root: "gone-core/", why: "w" }, { specialised: [{ language: "asm", root: "src/", why: "w" }] }), "utf8");
  const badLanguagePlan = await call("library_project", { op: "plan", root: templateHome });
  assert.deepEqual(badLanguagePlan.plan.missing.filter((m) => m.kind === "languagePlan").map((m) => m.path),
    ["gone-core/ (core.root)", "asm (specialised, but no .asm/.s/.inc file in the map)"],
    "a root that is not there is reported, and so is a specialised layer with no files behind it");
  assert.equal(badLanguagePlan.plan.languagePlan.core.language, "js", "the languagePlan block is carried through as written");

  fs.writeFileSync(path.join(templateHome, "design", "PLAN.json"),
    languagePlanFixture({ language: "rust", root: "src/", why: "w" }), "utf8");
  const drifted = await call("library_project", { op: "map", root: templateHome, limit: 500 });
  assert.equal(drifted.assessment.verdict, "thin", "one goal naming a judge is a thin plan");
  // The sentence and the agreement field are one judgement: both come from languageAgreement, so the
  // assessment cannot call a declaration drift while the answer calls it agreement. Before this, the two
  // ranked the languages separately and could disagree on the same read.
  assert.ok(drifted.assessment.because.some((b) => b.includes("declared rust, measured")),
    "a declared core that is not the language carrying the lines is reported by op=map");
  assert.equal(drifted.languagePlan.agreement.state, "drift",
    "and the agreement field says the same thing the assessment does");
  assert.equal(drifted.assessment.because.filter((b) => b.includes("declared rust")).length, 1,
    "the drift is stated once, not once per reader");

  // The full five-section shape reads back with every block carried through.
  fs.writeFileSync(path.join(templateHome, "design", "PLAN.json"), JSON.stringify({
    title: "fixture",
    sections: ["structure", "units", "status", "plan", "environment"],
    structure: { layout: "l", entries: { "src/": "code" } },
    status: { summary: "s", asOf: "2026-11-22", metrics: { done: 1 } },
    environment: { tools: ["ffmpeg"], runtimes: [], borrowed: [] },
    goals: [{ id: "only", title: "a goal", scope: "task", status: "done", parent: null, after: [], touches: ["README.md"], verifiedBy: ["scripts/selfcheck.mjs"] }],
  }), "utf8");
  const full = await call("library_project", { op: "plan", root: templateHome });
  assert.deepEqual(full.plan.missing, [], "the full five-section shape is healthy");
  assert.deepEqual(full.plan.sections, ["environment", "plan", "status", "structure", "units"],
    "all five sections are covered");
  assert.equal(full.plan.status.summary, "s", "the status block is carried through");
  assert.equal(full.plan.environment.tools[0], "ffmpeg", "the environment block is carried through");
  assert.equal(full.plan.structure.entries["src/"], "code", "the structure block is carried through");

  const mapped = await call("library_project", { op: "map", root: project });
  assert.equal(mapped.ok, true);
  assert.ok(mapped.files > 0, "op=map counts files");
  assert.equal(mapped.plan && mapped.plan.total, 3, "op=map carries the plan's goal count");
  // The block that used to be here was a full copy of PLAN.json - 42,529 of a 63,793-byte index on this
  // repository, so two thirds of the artifact was the same 27 goals read twice. The index keeps the
  // judgement and points at the file for the goals; op=plan is the reader that owns them.
  assert.equal(mapped.plan.goals, undefined, "and does not copy the goals themselves");
  assert.equal(mapped.plan.readGoalsWith, "op=plan", "it says where the goals are read from");
  // The counts are the judgement, so they stay - and they must be the same numbers op=plan reports,
  // not a second count taken somewhere else. That equality is the thing worth holding down; a literal
  // here would pin the fixture instead of the behaviour.
  const planned = await call("library_project", { op: "plan", root: project });
  assert.deepEqual(mapped.plan.broken, {
    missing: planned.plan.missing.length,
    unverified: planned.plan.unverified.length,
    conflicts: planned.plan.conflicts.length,
  }, "the broken-record counts are the ones op=plan reports, not a second count");
  assert.ok(Array.isArray(mapped.inventory.unmappedFiles), "op=map says what it could not reach");

  // A specifier that resolves inside the project is a file the walk could not reach, not an outside
  // reference that went missing. Relative resolution starts at the referring file's own directory, so a
  // root-level file named by a script one level down fails that resolution while being right there - which
  // is exactly how check-isolation.mjs names this repository's own .isolation.local.json.
  //
  // The specifier is ./package.json rather than an invented name for a second reason: this very file is in
  // the project, so whatever it names is read back as a reference from it. A name that only existed in the
  // fixture would leave this repository reporting an unresolved path of its own making.
  fs.mkdirSync(path.join(project, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(project, "scripts", "judge.mjs"), 'loadFile("./package.json");\n', "utf8");
  fs.writeFileSync(path.join(project, "package.json"), "{}\n", "utf8");
  const declared = await call("library_project", { op: "map", root: project, limit: 500 });
  const inside = declared.outbound.items.find((i) => i.specifier === "./package.json");
  assert.ok(inside, "the declaration is read as an outside-facing specifier");
  assert.equal(inside.insideProject, true, "and it resolves at the project root");
  assert.equal(inside.exists, false, "while resolving from the script's directory fails");
  assert.deepEqual(declared.outbound.missing, [],
    "a file the project has is not reported as an outside reference that went missing");

  // Level 2 and level 3, and the overview that is written FROM the index. The six exports these cover -
  // workspaceMap, globalMap, writeIndex, piStatus, opbStatus, renderOpbSkeleton - were written for the
  // three-level map and had no regression check at all, which is the wrong way round for code whose
  // whole job is to answer "what is in this repository" without being believed on its own word.
  const workspaceDir = path.join(home, "workspace");
  const alpha = path.join(workspaceDir, "alpha");
  const beta = path.join(workspaceDir, "beta");
  const plant = (root, goals) => {
    fs.mkdirSync(path.join(root, "design"), { recursive: true });
    fs.writeFileSync(path.join(root, "index.js"), "export default 1;\n", "utf8");
    fs.writeFileSync(path.join(root, "design", "PLAN.json"), JSON.stringify({ title: path.basename(root), goals }), "utf8");
  };
  plant(alpha, [{ id: "one", title: "1", status: "done" }]);
  plant(beta, [{ id: "two", title: "2", status: "open" }, { id: "three", title: "3", status: "active", after: ["two"] }]);

  const level2 = await call("library_project", { op: "workspace", root: workspaceDir });
  assert.equal(level2.ok, true);
  assert.equal(level2.label, "PROJECT INDEX-L2-workspace", "level 2 names itself after the workspace");
  assert.deepEqual(level2.projects.map((p) => p.name).sort(), ["alpha", "beta"], "both projects under the root are found");
  assert.equal(level2.summary.projects, 2);
  assert.equal(level2.summary.goals, 3, "goal counts are summed from the plans");
  assert.deepEqual(level2.summary.byStatus, { done: 1, open: 1, active: 1 }, "and split by state");
  // The workspace directory was never a project itself: design/ is metadata, so the walk does not read
  // it as one. Measured on a real repository where design/ was reported as its own project with 68 goals.
  assert.equal(level2.projects.some((p) => p.name === "design"), false, "a metadata directory is not a project");

  const level2Written = await call("library_project", { op: "workspace", root: workspaceDir, write: true });
  assert.equal(level2Written.written, path.join(workspaceDir, "PROJECT INDEX-L2-workspace.json"), "level 2 writes under its own label");
  const written2 = JSON.parse(fs.readFileSync(level2Written.written, "utf8"));
  assert.equal(written2.op, "workspace", "the filed copy carries the reading it came from");
  assert.ok(written2.generatedAt, "and a timestamp, so two readings can be told apart");

  // A declared project that is not there is a record without a project, and it is reported rather than
  // dropped: the workspace would otherwise look healthy while answering for something that is gone.
  const level2Gaps = await call("library_project", { op: "workspace", root: workspaceDir, projects: path.join(home, "gone-project") });
  assert.equal(level2Gaps.drift.missingOnDisk.length, 1, "a declared project that is not on disk is reported");

  // A directory is reported as unrecorded only when there is work inside it that nobody recorded. A folder
  // of images is not a project someone forgot, and a gap reported on every reading stops being read - the
  // entries that matter go with it. The three directories below differ only in what they hold, and the
  // depth of 1 puts each of them at the level where the decision is made.
  fs.mkdirSync(path.join(workspaceDir, "gallery"), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, "manual"), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "gallery", "cover.png"), "PNG", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "gallery", "plate.webp"), "RIFF", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "drafts", "notes.mjs"), "export default 1;\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "manual", "README.md"), "# notes\n", "utf8");
  const shallow = await call("library_project", { op: "workspace", root: workspaceDir, depth: 1 });
  assert.deepEqual(shallow.drift.unrecorded.map((d) => d.name).sort(), ["drafts", "manual"],
    "source and documents count as work, images do not");

  // Level 3 takes its workspace list from the session directory names. Decoding is a guess about an
  // encoding - the dash that separates path components is the same character as a dash in a directory
  // name - so a path that does not exist is reported rather than believed. Q: is not a drive here.
  const encodedSessions = path.join(home, "encoded-sessions");
  fs.mkdirSync(path.join(encodedSessions, "--Q-no-such-workspace--"), { recursive: true });
  const level3 = await call("library_project", {
    op: "global",
    sessionsDir: encodedSessions,
    projects: alpha,
  });
  assert.equal(level3.ok, true);
  assert.equal(level3.label, "PROJECT INDEX-L3-DSH", "level 3 is the only name that comes from no path");
  assert.equal(level3.workspaces.length, 1, "the session store names one workspace");
  assert.equal(level3.workspaces[0].exists, false, "a decoded path that is not on disk is not believed");
  // A project the Library knows and no workspace claimed still belongs on the map, which is the branch
  // that keeps a real machine's projects visible when their directory was never used as a workspace.
  assert.deepEqual(level3.standalone.map((p) => p.name).filter(Boolean), ["alpha"], "an unclaimed project is carried as standalone");
  assert.equal(level3.totals.projects, 1, "and counted in the totals");

  const level3Written = await call("library_project", { op: "global", sessionsDir: encodedSessions, projects: alpha, write: true });
  assert.equal(level3Written.written, path.join(home, "PROJECT INDEX-L3-DSH.json"), "level 3 is filed with the host, not with a project");

  // The order the two artifacts are produced in is the point of this block: an overview written before
  // the index describes the project someone remembers, so the refusal comes first and it says what to do.
  const tooEarly = await call("library_project", { op: "opb", root: alpha });
  assert.equal(tooEarly.ok, false, "an OPB is refused before there is a complete index");
  assert.match(tooEarly.error, /op=map write=true/, "and the refusal names the command that produces one");

  const indexed = await call("library_project", { op: "map", root: alpha, write: true });
  assert.equal(indexed.ok, true);
  assert.equal(indexed.written, path.join(alpha, "PROJECT INDEX-L1-alpha.json"), "level 1 is filed in the project's own root");
  assert.equal(indexed.opb.present, false, "no overview yet");

  const plannedOpb = await call("library_project", { op: "opb", root: alpha });
  assert.equal(plannedOpb.ok, true);
  assert.equal(plannedOpb.pi.complete, true, "the file the map just wrote reads back as complete");
  assert.deepEqual(plannedOpb.pi.missing, []);
  for (const section of ["What this is", "Blueprints", "Where it stands", "How it is judged", "Where to start reading"]) {
    assert.ok(plannedOpb.skeleton.includes("## " + section), `the skeleton carries the ${section} heading`);
  }
  assert.ok(plannedOpb.skeleton.includes("done"), "the skeleton counts the goals the plan already states");

  const wroteOpb = await call("library_project", { op: "opb", root: alpha, write: true });
  assert.equal(wroteOpb.written, path.join(alpha, "OPB.md"));
  assert.deepEqual(wroteOpb.opb.missing, [], "the file it just wrote is a complete overview");
  assert.ok(wroteOpb.opb.bytes > 0);

  const overwrite = await call("library_project", { op: "opb", root: alpha, write: true });
  assert.equal(overwrite.ok, false, "an existing overview is not replaced without being asked");
  const forced = await call("library_project", { op: "opb", root: alpha, write: true, force: true });
  assert.equal(forced.ok, true, "and force=true replaces it");

  // The overview and the plan can drift apart, and unlike the timestamp comparison this replaced, a
  // fingerprint converges: the skeleton writes a digest of the plan's shape into the page and op=opb
  // compares it with the plan on disk. A plan that grew without a sentence being written about it is the
  // drift worth naming. The tool reports it and never repairs the line - rewriting the line without the
  // sentence is the drift itself.
  assert.match(plannedOpb.skeleton, /plan-fingerprint: [0-9a-f]{16}/, "the skeleton records the plan it was written against");
  assert.equal(wroteOpb.opb.fingerprint.state, "match", "a page the tool just wrote matches the plan");
  assert.equal(wroteOpb.opb.fingerprint.recorded, wroteOpb.opb.fingerprint.current);

  plant(alpha, [{ id: "one", title: "1", status: "done" }, { id: "four", title: "4", status: "open" }]);
  const driftedOpb = await call("library_project", { op: "opb", root: alpha });
  assert.equal(driftedOpb.opb.fingerprint.state, "drift", "a plan that grew is reported as drift");
  assert.notEqual(driftedOpb.opb.fingerprint.recorded, driftedOpb.opb.fingerprint.current, "with both fingerprints named");

  plant(alpha, [{ id: "one", title: "1", status: "done" }]);
  const restored = await call("library_project", { op: "opb", root: alpha });
  assert.equal(restored.opb.fingerprint.state, "match", "and it converges once the plan is the one the page describes");

  // A page written by hand, or by an older version, has no line to compare. That is its own answer rather
  // than a silent pass: "unrecorded" says the question cannot be asked of this file.
  const opbFile = path.join(alpha, "OPB.md");
  fs.writeFileSync(opbFile, fs.readFileSync(opbFile, "utf8").replace(/<!--\s*plan-fingerprint:[\s\S]*?-->/, ""), "utf8");
  const handwritten = await call("library_project", { op: "opb", root: alpha });
  assert.equal(handwritten.opb.fingerprint.state, "unrecorded", "a page without the line says so instead of claiming a match");

  // The index reports when it was written, from the filesystem rather than from the field it recorded: the
  // recorded time says when the reading was taken, the file's own time says when it last changed, and only
  // the second can be compared with another file to say which came first. Whether that makes the overview
  // out of date is the reader's judgement - this tool stopped making it, because the page lives inside the
  // project it describes and every page edit changes the numbers in the index.
  const timed = await call("library_project", { op: "opb", root: alpha });
  assert.match(timed.pi.mtime, /^\d{4}-\d{2}-\d{2}T/, "the index reports its own timestamp");
  assert.equal(JSON.stringify(timed.opb).includes("stale"), false, "and no verdict on freshness is offered");

  // The index is not part of the project it describes, so it is not counted in its own reading. Without
  // that, the file would carry its own size, every re-measurement would move the numbers, and the file
  // count would grow by one the first time the tool was run in a repository.
  const counted = await call("library_project", { op: "map", root: alpha });
  assert.equal(counted.files, 3, "the index file is not counted as one of the project's files");
  const ledger = await call("library_project", { op: "inventory", root: alpha });
  assert.equal(ledger.inventory.files.some((f) => f.path.startsWith("PROJECT INDEX-")), false,
    "and it does not appear in the ledger either");

  // An index that is present but plan-only is the shape the gate exists to catch: the file opens, the
  // plan is in it, and the file and line counts are missing, which is exactly what a glance produces.
  fs.writeFileSync(path.join(alpha, "PROJECT INDEX-L1-alpha.json"), JSON.stringify({ plan: { total: 1 } }), "utf8");
  const partial = await call("library_project", { op: "opb", root: alpha });
  assert.equal(partial.ok, false, "plan-only is not complete enough to write an overview from");
  assert.equal(partial.pi.present, true, "but the file is reported as present rather than absent");
  assert.ok(partial.pi.missing.includes("the file and line counts"), "and the refusal names the missing part");

  // The language assessment has two halves and both belong to the index: what the lines say, and what the
  // plan declared. The state worth a test is the one where they disagree, because that is the state a
  // migration passes through and a stale plan never leaves.
  // C and C++ are two languages, and the split is worth a test because folding them back together
  // reads a C++ project as a C one. The first version listed .cpp under c, and Himeyuri's 106 lines
  // of baselib C++ disappeared into a 23,345-line C bucket without anything going red.
  const clangHome = path.join(home, "clang-fixture");
  fs.mkdirSync(clangHome, { recursive: true });
  fs.writeFileSync(path.join(clangHome, "a.c"), "#include \"h.h\"\nint main(void) { return 0; }\n", "utf8");
  fs.writeFileSync(path.join(clangHome, "b.cpp"), "#include \"h.h\"\nint f() { return 1; }\n", "utf8");
  fs.writeFileSync(path.join(clangHome, "h.h"), "int f(void);\n", "utf8");
  const mixedLang = await call("library_project", { op: "map", root: clangHome, limit: 100 });
  assert.equal(mixedLang.byLanguage.c, 2, "the .c file and its header are C");
  assert.equal(mixedLang.byLanguage.cpp, 1, "the .cpp file is C++ rather than folded into C");
  assert.equal(mixedLang.byLanguageLines.cpp, 3, "and its lines are counted there, not in c");

  const languageHome = path.join(home, "language-fixture");
  fs.mkdirSync(path.join(languageHome, "design"), { recursive: true });
  for (const name of ["a.py", "b.py", "c.py"]) fs.writeFileSync(path.join(languageHome, name), "print(1)\n".repeat(20), "utf8");
  const declare = (language) => fs.writeFileSync(path.join(languageHome, "design", "PLAN.json"), JSON.stringify({
    title: "language fixture",
    languagePlan: { core: { language, root: ".", why: "because" } },
    goals: [],
  }), "utf8");

  declare("python");
  const agreed = await call("library_project", { op: "map", root: languageHome, limit: 100 });
  assert.equal(agreed.languagePlan.agreement.state, "agree", "a declaration matching the lines is reported as agreement");
  assert.equal(agreed.languagePlan.declared.core.language, "python", "and the declaration is carried through as written");
  assert.equal(agreed.languagePlan.suggested.suggested.middle.catalogId, "python", "beside the measured core");

  declare("rust");
  const driftedLanguage = await call("library_project", { op: "map", root: languageHome, limit: 100 });
  assert.equal(driftedLanguage.languagePlan.agreement.state, "drift", "a declaration the lines no longer match is reported");
  assert.match(driftedLanguage.languagePlan.agreement.why, /declared rust, measured python/,
    "and the sentence names both halves");

  // A plan with no block is not a drift - it is a project that never wrote the decision down, which is a
  // different thing and stays its own state.
  fs.writeFileSync(path.join(languageHome, "design", "PLAN.json"), JSON.stringify({ title: "language fixture", goals: [] }), "utf8");
  const undeclaredLanguage = await call("library_project", { op: "map", root: languageHome, limit: 100 });
  assert.equal(undeclaredLanguage.languagePlan.agreement.state, "undeclared", "no block at all is its own state");
  assert.equal(undeclaredLanguage.languagePlan.declared, null);

  // The library is read through a cache keyed by a stamp of the files it came from - without it every
  // read-only call re-parsed the whole library, measured at 5.1 s for 814 MB on this machine. A cache on a
  // read-modify-write store is only safe if nothing can be read stale, so both directions are checked here:
  // a write through the tool, and a write made straight to the file the way another process makes it.
  const status = await call("library_index", { op: "status" });
  // The capacity block answers "how big can this library get" with a division rather than an opinion.
  // One record costs about 1106 bytes of V8 heap once parsed; the ceiling belongs to the process that
  // started the harness rather than to the library, so it is read from the runtime and reported with
  // the flag that would raise it, because this plugin cannot raise its own.
  assert.equal(typeof status.capacity.heapLimitBytes, "number", "the status reports a heap ceiling");
  assert.ok(status.capacity.heapLimitBytes > 0, "and it is a real number of bytes");
  assert.equal(status.capacity.bytesPerRecordHeap, 1106, "with the measured per-record cost");
  assert.equal(status.capacity.recordsNow, status.objects.total, "counting the records the library holds");
  assert.equal(status.capacity.recordsThatFit,
    Math.floor(status.capacity.heapLimitBytes / status.capacity.bytesPerRecordHeap),
    "the ceiling is that division, not a second estimate");
  assert.ok(status.capacity.headroom >= 0, "headroom never reads as negative");
  assert.match(status.note, /Capacity: \d+ of about \d+ records fit/, "and the sentence says it in words");
  const ownWrite = await call("library_record", {
    type: "knowledge", name: "cache-warm-write", source: "cache-test",
    summary: "written after a read had already cached the library",
  });
  assert.equal(ownWrite.ok, true, "a record is written after the cache is warm");
  const sawOwnWrite = await call("library_query", { query: "cache-warm-write" });
  assert.equal(sawOwnWrite.count, 1, "and the very next read sees it rather than the cached answer");

  const diskIndex = path.join(home, "library", "index.json");
  assert.ok(fs.existsSync(diskIndex), "the fixture library is a single file at this size");
  const onDisk = JSON.parse(fs.readFileSync(diskIndex, "utf8"));
  onDisk.objects.push({
    id: "knowledge-outside-marker", type: "knowledge", name: "outside-writer", source: "cache-test",
    description: "zzoutside", createdAt: new Date().toISOString(),
  });
  fs.writeFileSync(diskIndex, JSON.stringify(onDisk, null, 2), "utf8");
  const sawOutside = await call("library_query", { query: "zzoutside" });
  // The stamp is the whole point: mtime plus size per file, so a write this process never saw still moves
  // it. A cache that failed this case would be the failure mode worse than being slow.
  assert.equal(sawOutside.count, 1, "a record put in the library file by another process is not hidden by the cache");

  // A segment whose records did not change is left alone. Measured on the 1,652,882-record library on this
  // machine 2026-12-06: thirteen segments of 77 MB, and one record write used to rewrite all thirteen -
  // 9.4 s, of which the twelve unchanged ones were most of it. Writing 300,000 records to reach the real
  // threshold would dominate this suite, so the sharded path is forced on a small fixture instead. The
  // switch can only force sharding on, never off, so it cannot change what a real save does.
  const shardHome = fs.mkdtempSync(path.join(os.tmpdir(), "mega-shards-"));
  const homeBefore = process.env.DSH_HOME;
  process.env.DSH_HOME = shardHome;
  process.env.MIM_FORCE_SHARDS = "1";
  try {
    await call("library_record", { type: "file", name: "zzsharda", source: "shard-test", path: "C:\\shard\\one.txt" });
    await call("library_record", { type: "file", name: "zzshardb", source: "shard-test", path: "D:\\shard\\two.txt" });
    const lib = path.join(shardHome, "library");
    const cFile = path.join(lib, "index.C.0.json");
    const dFile = path.join(lib, "index.D.0.json");
    assert.ok(fs.existsSync(cFile) && fs.existsSync(dFile), "one segment per drive letter is written");
    const manifest = JSON.parse(fs.readFileSync(path.join(lib, "index.json"), "utf8"));
    assert.ok(manifest.shardDigests && manifest.shardDigests["C.0"] && manifest.shardDigests["D.0"],
      "the manifest records a digest for every segment it wrote");
    assert.equal(manifest.objects.length, 0, "path-less records stay in the manifest, not in a segment");

    const cBefore = fs.statSync(cFile).mtimeMs;
    const dBefore = fs.statSync(dFile).mtimeMs;
    await new Promise((r) => setTimeout(r, 25));
    await call("library_record", { type: "file", name: "zzshardc", source: "shard-test", path: "C:\\shard\\three.txt" });

    assert.notEqual(fs.statSync(cFile).mtimeMs, cBefore, "the segment whose records changed is rewritten");
    assert.equal(fs.statSync(dFile).mtimeMs, dBefore, "the segment that did not change is not touched");
    const after = JSON.parse(fs.readFileSync(path.join(lib, "index.json"), "utf8"));
    assert.equal(after.shardDigests["D.0"], manifest.shardDigests["D.0"], "and its digest still matches");
    assert.notEqual(after.shardDigests["C.0"], manifest.shardDigests["C.0"], "while the changed one moved");
    // One token with no hyphen: the query splits on punctuation, so "on-d" would also match "on-c".
    const back = await call("library_query", { query: "zzshardb" });
    assert.equal(back.count, 1, "the untouched segment still reads back");
  } finally {
    delete process.env.MIM_FORCE_SHARDS;
    process.env.DSH_HOME = homeBefore;
    try { fs.rmSync(shardHome, { recursive: true, force: true }); } catch {}
  }

  // A barrel is a node in the graph, not a signpost. lib/map/index.js and lib/library.js exist only to
  // re-export, and `export { x } from "./y.js"` was not read as a dependency at all - the graph saw who
  // imports the barrel and never what it imports. Every blast radius that crossed one stopped at the
  // barrel, and a goal whose files moved behind one came out unverified with nothing pointing at the
  // cause. The fixture is three files written for exactly that shape.
  const barrelRoot = path.join(home, "barrel-project");
  fs.mkdirSync(path.join(barrelRoot, "lib"), { recursive: true });
  fs.mkdirSync(path.join(barrelRoot, "design"), { recursive: true });
  fs.writeFileSync(path.join(barrelRoot, "lib", "a.js"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(barrelRoot, "lib", "b.js"), 'export { a } from "./a.js";\n', "utf8");
  fs.writeFileSync(path.join(barrelRoot, "lib", "c.js"), 'import { a } from "./b.js";\nconsole.log(a);\n', "utf8");
  fs.writeFileSync(path.join(barrelRoot, "design", "PLAN.json"), JSON.stringify({ title: "barrel fixture", goals: [] }), "utf8");

  const blast = await call("library_project", { op: "affects", root: barrelRoot, file: "lib/a.js" });
  assert.equal(blast.changed, 2, "a re-export is a dependency: changing a.js reaches the barrel and then its importer");
  assert.deepEqual(blast.files.slice().sort(), ["lib/b.js", "lib/c.js"], "and both of them are named in the blast radius");

  // scripts/test-regressions.mjs was not counted as a test until 2026-12-06: isTest knew check-*.mjs,
  // verify-*.mjs and selfcheck.mjs, and the regression suite itself fell through as ordinary code. A map
  // that leaves out the suite judging the change answers the wrong question, so the fixture puts a
  // test- script in and requires it in the blast radius. The same fixture separates the two weaker
  // shapes: a check script that imports the target is reached, and one that only writes its path in a
  // string is reported apart as namedBy - never merged into files, because "named" must not pass for
  // "reaches".
  const suiteRoot = path.join(home, "suite-fixture");
  fs.mkdirSync(path.join(suiteRoot, "lib"), { recursive: true });
  fs.mkdirSync(path.join(suiteRoot, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(suiteRoot, "design"), { recursive: true });
  fs.writeFileSync(path.join(suiteRoot, "lib", "core.js"), "export const x = 1;\n", "utf8");
  fs.writeFileSync(path.join(suiteRoot, "scripts", "test-suite.mjs"), 'import { x } from "../lib/core.js";\nconsole.log(x);\n', "utf8");
  fs.writeFileSync(path.join(suiteRoot, "scripts", "check-text.mjs"), 'const target = "lib/core.js";\nconsole.log(target);\n', "utf8");
  fs.writeFileSync(path.join(suiteRoot, "design", "PLAN.json"), JSON.stringify({ title: "suite fixture", goals: [] }), "utf8");

  const suiteMap = await call("library_project", { op: "map", root: suiteRoot });
  assert.equal(suiteMap.tests, 2, "scripts/test-*.mjs and scripts/check-*.mjs are both tests");
  const suiteBlast = await call("library_project", { op: "affects", root: suiteRoot, file: "lib/core.js" });
  assert.ok(suiteBlast.tests.includes("scripts/test-suite.mjs"), "a test- suite that imports the target is in the blast radius");
  assert.ok(suiteBlast.namedBy.includes("scripts/check-text.mjs"), "a check that only names the path is reported apart");
  assert.ok(!suiteBlast.files.includes("scripts/check-text.mjs"), "and is never merged into the files the graph reached");

  // A walk that stopped at its limit used to look exactly like a walk that finished: buildMap threw away the
  // return of walkFiles and every number in the answer came out unqualified. The fault is invisible on any
  // project a test would normally build - a small fixture never reaches 20,000 files - which is precisely why
  // it survived this long. So the fixture stays tiny and the limit is put below it on purpose.
  const truncatedRoot = path.join(home, "truncated-project");
  fs.mkdirSync(path.join(truncatedRoot, "design"), { recursive: true });
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(truncatedRoot, "f" + i + ".js"), "x\n".repeat(3), "utf8");
  fs.writeFileSync(path.join(truncatedRoot, "design", "PLAN.json"), JSON.stringify({ title: "truncated fixture", goals: [] }), "utf8");

  const cut = await call("library_project", { op: "map", root: truncatedRoot, limit: 5 });
  assert.equal(cut.truncated, true, "a walk stopped at its limit says so instead of reporting a census");
  assert.equal(cut.limit, 5, "and carries the limit that stopped it");
  assert.equal(cut.files, 5, "the file count is what the walk actually saw");
  assert.equal(cut.assessment.facts.sampled, true, "the assessment knows it judged a sample");
  assert.ok(cut.assessment.because.some((line) => line.includes("sample")), "and says so in a sentence among the reasons");
  assert.match(cut.assessment.why, /^sample of 5 file\(s\): /,
    "the verdict leads with the qualification rather than burying it at the end");

  const wholeTree = await call("library_project", { op: "map", root: truncatedRoot, limit: 500 });
  assert.equal(wholeTree.truncated, false, "a walk that finished does not claim to be a sample");
  assert.equal(wholeTree.limit, 500, "the limit is reported either way, because the walk had one");
  assert.equal(wholeTree.assessment.facts.sampled, false);
  assert.ok(!/^sample of/.test(wholeTree.assessment.why), "and its verdict carries no sample qualifier");

  // A directory that is a junction answers neither isDirectory nor isFile, so before this the walk skipped
  // it without a word: measured on this machine, all nine junctions at a drive root answer both false, and a
  // tree whose subprojects are links read as an almost empty project. Following them is not the fix - a link
  // can point at another drive or back up the tree, which would make one map answer about two projects - so
  // they are counted and named instead, and the files behind them stay out of the numbers.
  const linkHome = path.join(home, "link-project");
  const linkOutside = path.join(home, "link-outside");
  fs.mkdirSync(path.join(linkHome, "design"), { recursive: true });
  fs.mkdirSync(linkOutside, { recursive: true });
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(linkOutside, "asset" + i + ".js"), "x\n".repeat(4), "utf8");
  for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(linkHome, "own" + i + ".js"), "y\n".repeat(4), "utf8");
  fs.writeFileSync(path.join(linkHome, "design", "PLAN.json"), JSON.stringify({ title: "link fixture", goals: [] }), "utf8");
  let linked = false;
  try {
    fs.symlinkSync(linkOutside, path.join(linkHome, "linked"), "junction");
    linked = true;
  } catch {
    // A platform or a policy that refuses to create one is stated rather than faked: an assertion that
    // only ever runs on the author's machine is worse than one that says it was skipped.
    console.log("regressions: junction case skipped - this platform refused to create one");
  }
  if (linked) {
    const linkedMap = await call("library_project", { op: "map", root: linkHome, limit: 5000 });
    assert.equal(linkedMap.links, 1, "a directory link is counted rather than walked into");
    assert.deepEqual(linkedMap.linkSamples, ["linked"], "and named, so a reader can see which tree is outside");
    assert.equal(linkedMap.files, 3, "the files behind the link are not counted as this project's own");
    assert.equal(linkedMap.assessment.facts.unfollowedLinks, 1, "the assessment knows the map is partial");
    assert.ok(linkedMap.assessment.because.some((b) => b.includes("directory link")),
      "and says so in a sentence rather than in a field only a tool reads");
  }

  console.log("regressions OK");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
