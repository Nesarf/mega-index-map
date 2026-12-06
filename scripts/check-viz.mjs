#!/usr/bin/env node
// Judge the page the renderer produces, not the data behind it.
//
// The renderer has been wrong twice in ways that neither a successful run nor a plausible-looking page
// revealed. Its stylesheet matched the states `doing` and `todo`, which no plan writes, so a goal that was
// active or open got the neutral border. And its goal rows carried no `data-goal`, so clicking one could
// never have highlighted anything. Both were found by opening the output and looking at it; this file is
// the same looking, done on every run of `npm run check`.
//
// It renders into a temporary directory and reads the page back, so what it asserts about is the artifact
// a reader would actually get. Nothing here reaches into the renderer's internals.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { projectMap } from "../lib/project-map.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "mega-viz-check-"));
const page = path.join(outDir, "map.html");

try {
  const run = spawnSync(process.execPath, [path.join(ROOT, "scripts", "map-viz.mjs"), ROOT, "--out", page], { encoding: "utf8" });
  assert.equal(run.status, 0, "the renderer exits cleanly: " + String(run.stderr || "").slice(0, 400));
  assert.ok(fs.existsSync(page), "and writes the page it was asked for");

  const html = fs.readFileSync(page, "utf8");

  // The data block is the whole of what the page knows, so a check can be about the page and still be
  // exact: every row a reader sees is derived from this one object.
  const open = html.indexOf('<script id="data" type="application/json">');
  assert.ok(open >= 0, "the page carries its data in one block");
  const start = html.indexOf(">", open) + 1;
  const end = html.indexOf("</script>", start);
  assert.ok(end > start, "and the block is closed");
  const DATA = JSON.parse(html.slice(start, end).replace(/\\u003c/g, "<"));

  // Every goal in the plan reaches the page. An earlier version sliced the list at sixty, which is
  // invisible on a project with nineteen goals and silently wrong on one with sixty-eight.
  const reading = projectMap(ROOT, { op: "plan" });
  assert.equal(reading.ok, true, "the plan reads");
  assert.equal(DATA.goals.length, reading.plan.total, "every goal in the plan reaches the page");

  // A state the plan uses and the stylesheet does not know is a goal drawn in the neutral colour, which is
  // the fault this file exists for. Written as an exec loop rather than matchAll so the check does not
  // depend on a language level the rest of the repository does not need.
  const styled = new Set();
  const rule = /\.goal\[data-status="([^"]+)"\]/g;
  let hit = rule.exec(html);
  while (hit) {
    styled.add(hit[1]);
    hit = rule.exec(html);
  }
  const used = new Set();
  for (const goal of DATA.goals) used.add(goal.status);
  for (const state of used) {
    assert.ok(styled.has(state), "a state the plan uses has a colour rule: " + state);
  }

  // The unblocked list is carried in the payload rather than computed in the page, so it can be held
  // against the rule it claims to implement - which is the other half of why it moved out of the browser.
  const byId = new Map(DATA.goals.map((g) => [g.id, g]));
  const done = new Set(DATA.goals.filter((g) => g.status === "done").map((g) => g.id));
  const expectedReady = DATA.goals
    .filter((g) => g.status !== "done" && g.after.filter((a) => byId.has(a) && !done.has(a)).length === 0)
    .map((g) => g.id)
    .sort();
  const carried = DATA.ready.map((g) => g.id).sort();
  assert.deepEqual(carried, expectedReady,
    "the unblocked list is every goal whose declared predecessors have finished");
  for (const goal of DATA.ready) {
    assert.ok(byId.has(goal.id), "every unblocked goal is a goal: " + goal.id);
    assert.notEqual(goal.status, "done", "and none of them is finished: " + goal.id);
  }

  // --detail used to be read into a variable and never used: the flag promised an inside view and drew
  // nothing. It is now held against its own promise from outside the page, because a parameter that does
  // nothing is worse than no parameter - it makes a reader believe they saw inside the block.
  function renderAt(args, target) {
    const run = spawnSync(process.execPath, [path.join(ROOT, "scripts", "map-viz.mjs"), ROOT, ...args, "--out", target], { encoding: "utf8" });
    assert.equal(run.status, 0, "the renderer exits cleanly with " + args.join(" ") + ": " + String(run.stderr || "").slice(0, 400));
    const page = fs.readFileSync(target, "utf8");
    const open = page.indexOf('<script id="data" type="application/json">');
    const from = page.indexOf(">", open) + 1;
    const to = page.indexOf("</script>", from);
    return JSON.parse(page.slice(from, to).replace(/\\u003c/g, "<"));
  }

  const narrow = renderAt(["--detail", "3"], path.join(outDir, "detail3.html"));
  assert.ok(DATA.detail && typeof DATA.detail.limit === "number", "the page reports what --detail did");
  assert.equal(narrow.detail.limit, 3, "a smaller limit reaches the page");
  assert.ok(narrow.detail.fragments < DATA.detail.fragments,
    "and draws fewer columns than the default limit does");
  assert.ok(narrow.detail.hidden > 0, "the files it left out are counted rather than silently dropped");
  for (const region of DATA.regions) {
    assert.ok(region.fragments.length <= DATA.detail.limit,
      "no block draws more children than the limit allows: " + region.key);
    if (region.hidden > 0) {
      assert.ok(region.fragments.length === DATA.detail.limit,
        "a block that left something out filled the limit first: " + region.key);
    }
  }
  // The sum is carried as well, and the two have to agree with the rows they were summed from.
  assert.equal(DATA.detail.fragments, DATA.regions.reduce((n, r) => n + r.fragments.length, 0),
    "the column count is the sum of the columns each block carries");
  assert.equal(DATA.detail.hidden, DATA.regions.reduce((n, r) => n + (r.hidden || 0), 0),
    "and so is the count of what was left out");

  // Goals are drawn now, not only listed. An arrow between two goals that cannot be placed would be a line
  // to nowhere, so both ends are checked, and every goal that stands somewhere has to stand on a real block.
  const regionKeys = new Set(DATA.regions.map((r) => r.key));
  for (const [goalId, key] of Object.entries(DATA.goalAnchor)) {
    assert.ok(byId.has(goalId), "a placed goal is a goal: " + goalId);
    assert.ok(regionKeys.has(key), "and it stands on a block that exists: " + goalId + " @ " + key);
  }
  for (const arc of DATA.goalArcs) {
    assert.ok(DATA.goalAnchor[arc.from] && DATA.goalAnchor[arc.to],
      "both ends of an ordering arc are placed: " + arc.from + " after " + arc.to);
  }
  assert.ok(DATA.goalArcs.every((a) => a.from !== a.to), "no goal waits on itself");
  for (const [key, owners] of Object.entries(DATA.regionGoals)) {
    assert.ok(regionKeys.has(key), "a block carrying goals is a block: " + key);
    for (const id of owners) assert.ok(byId.has(id), "and every goal it carries is a goal: " + id);
  }
  // A page that draws a state with a colour nobody defined would be the fault this file exists for, one
  // level down. The drawing colours by the status carried per goal, so that map has to be the plan's own.
  assert.equal(Object.keys(DATA.goalState || {}).length, DATA.goals.length,
    "every goal carries the state that colours it");
  for (const goal of DATA.goals) {
    assert.equal(DATA.goalState[goal.id], goal.status, "and it is the status the plan gives: " + goal.id);
  }

  // The containers the panel writes into, and the data block itself. A page that lost one of them would
  // still parse, still open, and still be useless.
  for (const id of ["data", "next", "goals", "summary", "verdict"]) {
    assert.ok(html.includes('id="' + id + '"'), "the page has the " + id + " element");
  }

  // Levels 2 and 3 render cards rather than regions, and nothing had checked them either. The fixture is
  // two projects with one finished goal each, so the card count is the project count and nothing has to be
  // guessed from the machine this runs on.
  function render(script, args, target) {
    const run = spawnSync(process.execPath, [path.join(ROOT, "scripts", script), ...args, "--out", target], { encoding: "utf8" });
    assert.equal(run.status, 0, script + " exits cleanly: " + String(run.stderr || "").slice(0, 400));
    assert.ok(fs.existsSync(target), script + " writes the page it was asked for");
    return fs.readFileSync(target, "utf8");
  }

  const workspace = path.join(outDir, "workspace");
  for (const name of ["one", "two"]) {
    fs.mkdirSync(path.join(workspace, name, "design"), { recursive: true });
    fs.writeFileSync(path.join(workspace, name, "index.js"), "export default 1;\n", "utf8");
    fs.writeFileSync(path.join(workspace, name, "design", "PLAN.json"),
      JSON.stringify({ title: name, goals: [{ id: "a", title: "A", status: "done" }] }), "utf8");
  }
  const emptySessions = path.join(outDir, "sessions");
  fs.mkdirSync(emptySessions, { recursive: true });
  const cards = (page) => (page.match(/<article class="card">/g) || []).length;

  const level2 = render("map-level.mjs", ["--level", "2", workspace], path.join(outDir, "l2.html"));
  assert.equal(cards(level2), 2, "level 2 draws one card per project under the workspace");
  assert.ok(level2.includes("PROJECT INDEX-L2-"), "and names itself after the workspace");
  assert.ok(level2.includes("<h2>"), "each group carries a heading");

  const twoProjects = path.join(workspace, "one") + "," + path.join(workspace, "two");
  const level3 = render("map-level.mjs", ["--level", "3", "--sessions-dir", emptySessions, "--projects", twoProjects], path.join(outDir, "l3.html"));
  assert.equal(cards(level3), 2, "level 3 draws the projects no workspace claims");
  assert.ok(level3.includes("no workspace claims these"), "and says which group they are in");
  assert.ok(level3.includes("PROJECT INDEX-L3-DSH"), "level 3 is named from the host, not from a path");

  // The notice is the whole point of the third page's refusal to look half-empty in silence.
  const bare = render("map-level.mjs", ["--level", "3", "--sessions-dir", emptySessions], path.join(outDir, "l3bare.html"));
  assert.ok(bare.includes('class="notice"'), "a level-3 page with nothing declared says what is missing and how to add it");

  // Three levels answer three questions, and until now a reader standing on one of them could not reach the
  // others. The fixture renders a level-1 page for one project and leaves the other without one, so a single
  // pass checks both halves of the rule: link where the page exists, say so where it does not.
  const oneRoot = path.join(workspace, "one");
  const oneMap = path.join(oneRoot, "design", "map.html");
  const madeL1 = spawnSync(process.execPath, [path.join(ROOT, "scripts", "map-viz.mjs"), oneRoot, "--out", oneMap], { encoding: "utf8" });
  assert.equal(madeL1.status, 0, "a level-1 page renders for the fixture project: " + String(madeL1.stderr || "").slice(0, 300));

  const linked2 = render("map-level.mjs", ["--level", "2", workspace], path.join(outDir, "l2linked.html"));
  assert.ok(/<a class="open" href="[^"]*one\/design\/map\.html"/.test(linked2),
    "a card links to the level-1 page of its own project");
  assert.ok(linked2.includes('class="miss"'),
    "a project whose level-1 page was never rendered says so instead of linking into nothing");
  assert.ok(linked2.includes("level 3 - this host"),
    "level 2 offers the way up to level 3, present or not");
  assert.ok(linked2.includes("PROJECT INDEX-L3-DSH.html"),
    "and names the file it would be rather than inventing a route");

  // The upward link is given to the level-1 page by the caller, and a path that is not there is dropped:
  // naming a page that does not exist beside it must not produce a link.
  const upward = path.join(workspace, "one", "design", "map.html");
  const madeUp = spawnSync(process.execPath, [
    path.join(ROOT, "scripts", "map-viz.mjs"), oneRoot, "--out", upward,
    "--up", path.join(outDir, "l2linked.html"), path.join(outDir, "never-rendered.html"),
  ], { encoding: "utf8" });
  assert.equal(madeUp.status, 0, "the level-1 page renders with an upward link");
  // The links are drawn from the data block at run time, so the data block is where they are asserted - a
  // check that looked for the rendered text would pass only if the page had been given static markup.
  const upHtml = fs.readFileSync(upward, "utf8");
  const upOpen = upHtml.indexOf('<script id="data" type="application/json">');
  const upFrom = upHtml.indexOf(">", upOpen) + 1;
  const upData = JSON.parse(upHtml.slice(upFrom, upHtml.indexOf("</script>", upFrom)).replace(/\\u003c/g, "<"));
  assert.equal(upData.up.length, 1, "only the upward page that exists is carried");
  assert.ok(upData.up[0].href.endsWith("l2linked.html"), "and it points at that page: " + upData.up[0].href);
  assert.ok(!upData.up.some((u) => String(u.href).includes("never-rendered")),
    "the named page that is not there is dropped rather than promised");

  // The container that holds the upward links, so a page cannot silently lose them.
  assert.ok(html.includes('id="up"'), "the level-1 page has the element its upward links go into");

  console.log("viz check OK - " + DATA.goals.length + " goal(s), " + DATA.ready.length + " unblocked, " +
    used.size + " state(s) styled, " + DATA.regions.length + " region(s), " +
    (html.length / 1024).toFixed(1) + " KiB; levels 2 and 3 draw " + cards(level2) + " and " + cards(level3) + " card(s)");
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
