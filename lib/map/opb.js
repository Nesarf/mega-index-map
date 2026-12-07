// The written overview: the OPB skeleton, the status line, and the index file this map writes down.
//
// OPB is the shape a reader outside this machine can consume, which is why it carries the plan's
// fingerprint rather than its text: two readings with the same fingerprint describe the same network.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

// ---------- the third level: every workspace this host has run in ----------
//
// The list of workspaces is measured, not copied. A DSH session directory is named after the directory
// the session ran in, encoded: `--D-~007EHarumi~007EDesuwa~007E--` decodes to `D:\~Harumi~Desuwa~`.
// Reading those names costs one readdir and needs no session body, which is the difference between a
// listing that is current and a hand-kept table that was accurate when it was written.
//
// Decoding is a guess about an encoding, so every result is held against the disk: a path that does not
// exist is reported rather than believed. The colon is the one place the encoding is lossy on purpose -
// a directory name containing a dash would be read as a path separator - so a failed check is the signal
// that the name should be read from a session body instead.
function decodeWorkspaceDirName(name) {
  let body = String(name);
  if (body.startsWith("--")) body = body.slice(2);
  if (body.endsWith("--")) body = body.slice(0, -2);
  if (!body) return null;
  body = body.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  // The drive letter is followed by the colon in every path this host has written, so the first dash is
  // that colon; every later dash was a backslash when the name was written.
  const firstDash = body.indexOf("-");
  if (firstDash < 1) return null;
  const drive = body.slice(0, firstDash);
  const rest = body.slice(firstDash + 1);
  if (!/^[A-Za-z]$/.test(drive)) return null;
  return drive.toUpperCase() + ":\\" + rest.split("-").join("\\");
}

export function decodeWorkspaceName(name) {
  return decodeWorkspaceDirName(name);
}

// The one function here that writes for output rather than for input. It lives in this module so that the
// file a reader finds and the file a writer produces come from the same place: the name is the label, so
// the caller decides the directory and nothing else, and a level can never be written under another
// level's name.
//
// Every write moves the file's timestamp, including a run that found nothing new. An earlier version tried
// to hold the timestamp still when the reading came out identical, so that the overview's freshness prompt
// would only fire when the numbers moved - and it could not be made honest: a reading carries what this
// machine can build, which is scanned rather than derived, so "identical" is not a property the writer can
// establish. The prompt below therefore fires on every re-measurement, and says so. That is the accurate
// reading of what the timestamps mean.
export function writeIndex(directory, reading) {
  const file = path.join(directory, String(reading.label) + ".json");
  const payload = { ...reading, generatedAt: new Date().toISOString(), generator: "mega-index-map" };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return file;
}

// ---------- the overview a reader needs before the index means anything ----------
//
// An index says what a project is made of; it does not say what the project is FOR. A session that reads
// only the index can list every file and still not know which of them matter, so committing a level-1
// index requires an OPB beside it: one page a person can read in a few minutes and disagree with.
//
// The format is Markdown on purpose. The index is for tools and its JSON is right; the overview is for
// people, and the property that matters for it is that a change to one sentence shows up as one line in
// a diff. A JSON overview would be re-serialised by every editor and reviewed as a wall; an HTML one
// would reflow. Markdown is the only candidate that stays line-oriented, renders everywhere, and can be
// validated by its own headings - which is why the five section names below are English even when the
// prose under them is not: the tool matches the heading, the reader reads the prose.
const OPB_FILE = "OPB.md";

const OPB_SECTIONS = [
  "What this is",
  "Blueprints",
  "Where it stands",
  // The one section the five original ones could not hold: what the project knows but never wrote
  // down. It is not "where it stands" (that is progress) and it is not "how it is judged" (that is
  // the suites) - it is the rules an incoming session cannot derive from the code. Adding it is a
  // migration: every page written before today now reads as missing it, which is the honest state.
  "Conventions",
  "How it is judged",
  "Where to start reading",
];

// A short, stable statement of which goals the plan holds. Deliberately not a timestamp: the overview
// lives inside the project it describes, so editing the page moves the index's numbers and a clock-based
// freshness check never converges - the note in opbStatus records that experiment. Sorted ids and a count
// change when and only when the plan's shape changes, which is the fact a reader of the overview needs:
// "the plan grew and nobody wrote a sentence about it".
function planFingerprint(plan) {
  if (!plan) return createHash("sha256").update("none").digest("hex").slice(0, 16);
  const goals = Array.isArray(plan.goals) ? plan.goals : null;
  if (goals) {
    const ids = goals.map((g) => String((g && g.id) || "")).filter(Boolean).sort();
    return createHash("sha256").update(`${ids.length}:${ids.join(",")}`).digest("hex").slice(0, 16);
  }
  // A digest keeps the plan's shape rather than its rows (see planDigest), and op=opb reads the digest
  // because the Blueprints section needs the rating that only the full reading carries. Reading
  // plan.goals alone therefore hashed the empty string on that path and the fingerprint never moved -
  // a plan could grow and the overview still said "match". Total plus the status split is the shape a
  // reader of the overview is being told about, so that is what the digest path fingerprints.
  const byStatus = plan.byStatus || {};
  const split = Object.keys(byStatus).sort().map((k) => `${k}=${byStatus[k]}`).join(",");
  return createHash("sha256").update(`digest:${plan.total || 0}:${split}`).digest("hex").slice(0, 16);
}

// What is in the overview, and which of the five parts are missing. A present file with the wrong
// headings is not an overview: it is a file whose name says OPB.md, which is exactly the kind of record
// this project exists to refuse.
export function opbStatus(root, plan, suggested = null) {
  const file = path.join(root, OPB_FILE);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { present: false, file: null, missing: [...OPB_SECTIONS], bytes: 0, fingerprint: { recorded: null, current: plan === undefined ? null : planFingerprint(plan), state: "absent" } };
  }
  const missing = OPB_SECTIONS.filter((section) => !new RegExp(`^##\\s+${section}\\s*$`, "mi").test(text));
  // Whether this page still describes the index it was written from is a question this reader cannot
  // answer directly, and an earlier version answered it anyway: it compared the two files' timestamps and
  // reported the overview as stale whenever the index was newer. That comparison never converges here,
  // because the overview lives inside the project it describes - writing the page moves the numbers in the
  // index, so re-measuring after every page edit keeps the index newer for ever. A prompt that is always
  // true is not a prompt.
  //
  // What converges is a fingerprint of the plan's shape, written into the page by the skeleton and
  // compared here. It changes when a goal is added or removed and at no other time, so "the plan changed
  // and the page was not rewritten" becomes a question with an answer. The comparison reports and never
  // repairs: rewriting the line without writing the sentences it stands for is exactly the drift it
  // exists to catch.
  const recorded = (() => {
    const m = /<!--\s*plan-fingerprint:\s*([0-9a-f]+)/i.exec(text);
    return m ? m[1].toLowerCase() : null;
  })();
  // A caller that did not pass the plan asked only "what is in this file", so the comparison is unknown
  // rather than drifting.
  const current = plan === undefined ? null : planFingerprint(plan);
  const state = current === null ? "unknown" : recorded === null ? "unrecorded" : recorded === current ? "match" : "drift";
  // The same convergence argument, applied to a different question: a page that says "excellent"
  // while the group has fallen to "good" is a drift a reader cannot see for themselves, because
  // the number and the prose sit on the same page and agree with each other. Recorded by the
  // skeleton, compared here, never repaired - the sentence has to change, and only a person can.
  const recordedGroup = (() => {
    const m = /<!--\s*language-group:\s*([a-z]+)\s+([0-9.]+)/i.exec(text);
    return m ? { band: m[1].toLowerCase(), score: Number(m[2]) } : null;
  })();
  const currentGroup = suggested && suggested.rating ? { band: suggested.rating.band, score: suggested.rating.score } : null;
  const groupState = currentGroup === null ? "unknown" : recordedGroup === null ? "unrecorded" : recordedGroup.band === currentGroup.band ? "match" : "drift";
  return { present: true, file, missing, bytes: Buffer.byteLength(text, "utf8"), fingerprint: { recorded, current, state }, languageGroup: { recorded: recordedGroup, current: currentGroup, state: groupState } };
}

// A starting page, never a finished one. It fills in what the plan already states - the title, the goals
// by status - and leaves the two parts no tool can know: why the project exists and what its blueprints
// are. Writing those is the work; this only removes the excuse that the file was not there yet.
export function renderOpbSkeleton(root, plan, suggested = null) {
  const title = (plan && plan.title) || path.basename(root);
  const goals = plan && Array.isArray(plan.goals) ? plan.goals : [];
  /** @type {Record<string, string[]>} */
  const byStatus = {};
  for (const goal of goals) {
    const status = String((goal && goal.status) || "unknown");
    if (!byStatus[status]) byStatus[status] = [];
    byStatus[status].push(String((goal && goal.title) || (goal && goal.id) || "unnamed goal"));
  }
  const lines = [];
  lines.push(`# ${title} - OPB`);
  lines.push("");
  lines.push("Overview of the Project and Blueprints. One page, read before the index.");
  lines.push("");
  lines.push("## What this is");
  lines.push("");
  lines.push("<!-- One paragraph. What it is, who it is for, and what it replaces. No adjectives. -->");
  lines.push("");
  lines.push("## Blueprints");
  lines.push("");
  lines.push("<!-- What is being built, layer by layer, and in what order. The index says what exists; this");
  lines.push("     says what it is meant to become. A blueprint that is not yet built belongs here too. -->");
  lines.push("");
  // The titles, not only the counts. A count is already in the status section, so a skeleton that repeats
  // it saves the author nothing - what takes the time is remembering which goals the plan holds. Listed
  // under their state they become the outline the page needs, and each line is where the sentence about
  // what was actually built goes.
  if (goals.length) {
    for (const status of Object.keys(byStatus).sort()) {
      lines.push(`**${status}** (${byStatus[status].length})`);
      lines.push("");
      for (const title of byStatus[status]) lines.push(`- ${title}`);
      lines.push("");
    }
  } else {
    lines.push("- no plan file, so no goal network to start from");
  }
  lines.push("");
  // The language group belongs to the blueprints, not to the status: it says what the project is
  // built out of and why, which is what a blueprint is. The index measures the band; this page is
  // where the decision behind it is read as prose, and where the two can be compared by a reader.
  const rating = suggested && suggested.rating;
  if (rating) {
    // The rating carries this on every path, and the fallback is for an object assembled by hand - a
    // fixture, a cached reading from an older version - rather than a reason to throw while rendering.
    const cov = rating.coverage || { verified: [], inferred: [], partial: [] };
    lines.push(`The language group rates **${rating.band}** at ${rating.score} - ${cov.verified.length} dimension(s) verified against the tree, ${cov.inferred.length} inferred from wording, ${cov.partial.length} partial.`);
    lines.push("");
  }
  lines.push("## Where it stands");
  lines.push("");
  lines.push("<!-- The honest paragraph: what works, what does not, and the next thing to be done. -->");
  lines.push("");
  lines.push("## Conventions");
  lines.push("");
  lines.push("<!-- What this project knows but never wrote down: the rules a newcomer cannot derive");
  lines.push("     from the code, the traps already hit, the choices that look arbitrary and are not.");
  lines.push("     A count of what the plan holds is given when it holds any; the sentences are yours. -->");
  if (plan && plan.conventions) {
    lines.push(`The plan records ${plan.conventions} convention(s) - this section is where they are read as prose, because a convention that lives only in JSON is one nobody opens.`);
    lines.push("");
  }
  lines.push("## How it is judged");
  lines.push("");
  lines.push("<!-- The suites and commands that decide whether a change is correct. Name them; do not");
  lines.push("     describe them in general terms. -->");
  lines.push("");
  lines.push("## Where to start reading");
  lines.push("");
  lines.push("<!-- Three to six files, in the order a newcomer should open them, each with one line on");
  lines.push("     why. This is the section that saves an hour per session. -->");
  lines.push("");
  // The one machine-written line in the page, and the reason a freshness check can exist at all: a
  // timestamp never converges (see opbStatus), a fingerprint does. Editing this line by hand without
  // writing the sentences it stands for is exactly the drift it is here to catch, so the tool reports a
  // mismatch and never repairs it.
  lines.push(`<!-- plan-fingerprint: ${planFingerprint(plan)} - which goals this page was written against.`);
  lines.push("     Leave it as it is when you edit the prose; the tool reports a plan that moved since. -->");
  if (rating) {
    lines.push(`<!-- language-group: ${rating.band} ${rating.score} - the band this page was written against.`);
    lines.push("     A band that no longer matches is reported, never rewritten: the sentence above it is the");
    lines.push("     thing that has to change, and only a person can change it. -->");
  }
  return lines.join("\n");
}

// The overview is written FROM the index, never before it. An OPB composed without one describes the
// project someone remembers rather than the one on disk, and it drifts from the first commit. So the
// order is fixed: a complete level-1 index first, the overview second - and "complete" means the full
// reading (summary, inventory, plan), not the plan-only glance, because a summary of the files and their
// sizes is exactly the part of the index the overview has to be true to.
export function piStatus(root) {
  const label = "PROJECT INDEX-L1-" + (path.basename(root) || String(root));
  const file = path.join(root, label + ".json");
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { present: false, complete: false, file, label, missing: ["the index file itself"], generatedAt: null, mtime: null };
  }
  const missing = [];
  // The map reading spreads the summary at the top level rather than nesting it under a key, so the
  // counts are checked where they actually live. An earlier version of this looked for `summary` and
  // reported every complete index as incomplete - the check was written from memory of the shape instead
  // of from the shape.
  if (typeof raw.files !== "number" || typeof raw.lines !== "number") missing.push("the file and line counts");
  if (!raw.inventory) missing.push("inventory");
  if (!raw.plan) missing.push("plan");
  // The file's own timestamp, not the one it recorded when it was written: the recorded one says when the
  // reading happened, the filesystem one says when the file last changed, and only the second can be
  // compared with another file's to answer "was this page written before or after that reading".
  let mtime = null;
  try {
    mtime = new Date(fs.statSync(file).mtimeMs).toISOString();
  } catch {
    mtime = null;
  }
  return {
    present: true,
    complete: missing.length === 0,
    file,
    label,
    missing,
    generatedAt: raw.generatedAt || null,
    mtime,
  };
}
