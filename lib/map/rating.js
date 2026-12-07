// The five bands and the five dimensions, held against what the plan actually wrote.
//
// A rating is a reading of a declaration, not of a project: it scores the sentences in the languagePlan
// block against the measured shape. That is why it can be answered from the plan file alone.

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { COMPILED_LANGS, languageId } from "./language-rules.js";

// ---- citations: what a why points at, and whether it is there ----
//
// A why that cites this project's own paths is the strongest sign a blueprint was made for this
// project rather than copied from a habit. But a citation can also be invented, and an invented
// one is worse than a generic sentence: it looks like evidence. So the citations are collected
// and then resolved against the tree - a relative path is tried at the root, then under design/
// and docs/, because a plan often names SELFRUN.txt when the file lives in design/.
//
// The match is narrow: paths with a slash, ALLCAPS .txt names, and a bare file name carrying a known
// source extension. A dotted identifier like structure.layout is a field name, not a file, and
// counting it as a citation would inflate the score with prose - but `selfcheck.mjs` at a repository
// root is a file anyone can open, and refusing it made a project that names its own judge read as one
// that cites nothing at all.
const CITE_PATTERN = /(?:^|[\s(\uFF08])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)|(?:^|[\s(\uFF08])([A-Z][A-Z0-9-]*\.txt)|(?:^|[\s(\uFF08])([A-Za-z0-9_-]+\.(?:mjs|cjs|js|asm|inc|hex|cpp|hpp|h|json|txt|ps1|md|rs|go|py|c|cs|java|sh|toml|ya?ml))/g;

const CITE_DIRS = ["", "design/", "docs/", "doc/"];

function citePaths(text) {
  const found = [];
  if (typeof text !== "string") return found;
  for (const m of text.matchAll(CITE_PATTERN)) {
    const rel = m[1] || m[2] || m[3];
    if (rel && !found.includes(rel)) found.push(rel);
  }
  return found;
}

function resolveCitation(root, rel) {
  if (!root) return null;
  for (const dir of CITE_DIRS) {
    const full = path.join(root, dir + rel);
    try {
      if (fs.existsSync(full)) return dir + rel;
    } catch {
      // a path that cannot even be asked about is not resolved
    }
  }
  return null;
}

// ---- the age of a blueprint ----
//
// The compromise dimension wants two things: how often a project kept old materials because
// re-examining them looked expensive, and how long it has been living with that. The first is
// countable from the plan itself (a rejected language turned down for cost). The second needs
// history, and the host this plugin runs in is node, so git is one spawnSync away - index.js
// already spawns for ffprobe and MediaInfo, and windowsHide keeps a console from flashing.
//
// What is measured is the age of the blueprint, not of the gap: a plan revised last week may be
// a migration in progress, while one untouched for a year with the same gap is a project that
// decided not to decide. That distinction is why the note says which one it is reporting.
export function planAgeDays(root, relPath) {
  if (!root || !relPath) return null;
  try {
    const r = spawnSync("git", ["-C", root, "log", "-1", "--format=%at", "--", relPath], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (!r || r.status !== 0 || !r.stdout) return null;
    const at = Number(String(r.stdout).trim());
    if (!Number.isFinite(at) || at <= 0) return null;
    return Math.max(0, Math.round((Date.now() / 1000 - at) / 86400));
  } catch {
    return null;
  }
}

// ---- how long the declaration itself has existed ----
//
// The age of the blueprint says when a person last touched the file; the age of the declaration
// says when it first appeared. The second is the closer number for a drift: a gap can only exist
// since there was something to disagree with, so "core=c declared N days ago while the tree is
// still js" is a statement about the gap rather than about the file's mtime.
//
// git log -S finds the commits where the string was added or removed; the earliest of those is
// where the talk started. No git means no number, and the caller falls back to the blueprint age.
export function declaredDays(root, relPath) {
  if (!root || !relPath) return null;
  try {
    const r = spawnSync("git", ["-C", root, "log", "--format=%at", "-S", "languagePlan", "--", relPath], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000,
    });
    if (!r || r.status !== 0 || !r.stdout) return null;
    const lines = String(r.stdout).trim().split("\n").filter(Boolean);
    if (!lines.length) return null;
    const at = Number(lines[lines.length - 1]);
    if (!Number.isFinite(at) || at <= 0) return null;
    return Math.max(0, Math.round((Date.now() / 1000 - at) / 86400));
  } catch {
    return null;
  }
}

// ---- the five-band rating of a language combination ----
//
// The advice above answers "what should this project use". This answers a different question:
// how good is the combination it uses. Five dimensions - health, rigour, layering, path
// dependence, compromise - three that add and two that subtract. Each scores 0..1, the total is
// their mean, and the bands are 0.2 apart.
//
// Three of them come from numbers the map already has. Two come from the text of the
// declaration, because "did this project think about its own materials" is not a number. Text
// scoring is a heuristic and says so out loud: it can tell a why that cites this project's own
// paths and line counts from one that only names generic virtues, and that is the difference
// between a blueprint and a habit. What it cannot tell is whether the choice is right.
//
// The top band is 1.0 exactly, so nothing reaches it by being merely good - every one of the
// five has to be full. That is the point: a first assessment that lands on it would mean the
// five dimensions are too easy to satisfy.
const BANDS = [
  { at: 1.0, band: "confirmed" },
  { at: 0.8, band: "excellent" },
  { at: 0.6, band: "good" },
  { at: 0.4, band: "fair" },
  { at: 0.0, band: "poor" },
];

// A why that never names this project is a why that would fit any project.
const LOCAL_FACT = /(\d[\d,]*\s*lines?)|([\w-]+\/[\w.-]+\.(?:mjs|c|h|cpp|hmoca|asm|txt|md|json|s|ld))|([A-Z][A-Z0-9-]+\.txt)/;

// Generic virtues are true of the language and say nothing about this project.
const GENERIC_VIRTUE = /(performance|ecosystem|mature|popular|widely used|type safety|community|easy to learn)/i;

// A language turned down for cost rather than for fit is a compromise written down in the plan.
const COST_REASON = /(expensive|too much (work|effort)|not worth|would take|costly|cheaper to keep)/i;

// "same as X" is path dependence when it is the whole reason.
const INHERITED = /(same as|consistent with|like the other|as before|we always)/i;

function scorableLanguagePlanText(plan) {
  const parts = [];
  for (const slot of ["core", "scaffold"]) {
    const row = plan && plan[slot];
    if (row && typeof row.why === "string") parts.push({ slot, why: row.why });
  }
  if (Array.isArray(plan && plan.specialised)) {
    for (const row of plan.specialised) {
      if (row && typeof row.why === "string") parts.push({ slot: "specialised", why: row.why });
    }
  }
  return parts;
}

export function rateLanguagePlan(plan, states, primary = null, measuredIds = new Set(), context = {}) {
  if (!plan) {
    return {
      score: 0,
      band: "poor",
      // The shape has to be the same on every path: a caller that reads rating.coverage is reading a
      // rating, and an early return that omits the field makes "nothing declared" crash the renderer
      // instead of printing "nothing declared".
      coverage: { verified: [], inferred: [], partial: [] },
      why: "no languagePlan block, so there is no blueprint to rate",
      dimensions: [],
    };
  }
  const whyRows = scorableLanguagePlanText(plan);
  const declaredLangs = [];
  if (plan.core && plan.core.language) declaredLangs.push(languageId(plan.core.language));
  if (plan.scaffold && plan.scaffold.language) declaredLangs.push(languageId(plan.scaffold.language));
  if (Array.isArray(plan.specialised)) {
    // A specialised row can say `kind: "tool"` - a linker script, a shader, a device tree. Those
    // sit in the same list because the layer is about narrow purposes, not about tongues, and the
    // health dimension should not ask whether a linker is installed. Declaring the kind turns the
    // reader's inference into the author's statement.
    for (const row of plan.specialised) {
      if (row && row.language && row.kind !== "tool") declaredLangs.push(languageId(row.language));
    }
  }

  // health: every language the blueprint names needs a build state, and the catalogue is not the
  // only witness. It lists what a distribution installs; a project can define its own source
  // language, and the evidence for that one is in the tree - a language the project carries
  // thousands of lines of is a language it clearly runs. So the question is asked twice: does the
  // catalogue know it, and failing that, is it in the measured mix.
  //
  // A name that is in neither is not scored at all. `linker` is the case that forced it: it sits
  // in specialised[].language because that field is called language, but a linker script is read
  // by a linker, not compiled by a compiler, so "is it installed" is not a question. Leaving it
  // out of the average and naming it in the note is honest; scoring it zero was not.
  const uniq = [...new Set(declaredLangs.filter(Boolean))];
  const knownHere = (id) => states[id] === "ready" || states[id] === "partial";
  const byTree = (id) => measuredIds.has(id);
  const toolRows = Array.isArray(plan.specialised) ? plan.specialised.filter((row) => row && row.kind === "tool").length : 0;
  const scored = uniq.filter((id) => knownHere(id) || byTree(id) || states[id] === "unknown" || states[id] === undefined);
  const unscored = uniq.filter((id) => !scored.includes(id));
  const healthOf = (id) => (states[id] === "ready" ? 1 : states[id] === "partial" ? 0.5 : byTree(id) ? 1 : states[id] === "unknown" || states[id] === undefined ? 0.5 : 0);
  const healthScores = scored.map(healthOf);
  const health = healthScores.length ? healthScores.reduce((a, b) => a + b, 0) / healthScores.length : 0;
  const healthUnknown = scored.filter((id) => states[id] === "unknown" || states[id] === undefined).length;

  // rigour: the judge must not be the same language as the thing judged, or it proves the
  // implementation agrees with itself. And a judge layer that is a sliver of the project cannot
  // be the thing that decides.
  const coreLang = plan.core && plan.core.language ? languageId(plan.core.language) : null;
  const judgeLang = plan.scaffold && plan.scaffold.language ? languageId(plan.scaffold.language) : null;
  const separated = coreLang && judgeLang && coreLang !== judgeLang ? 1 : coreLang && judgeLang ? 0.4 : 0;

  // layering: every slot answered. An empty specialised list is an answer when the project does
  // not boot hardware; an unanswered slot is not.
  const hasCore = !!(plan.core && plan.core.language);
  const hasJudge = !!(plan.scaffold && plan.scaffold.language);
  const hasSpecial = Array.isArray(plan.specialised);
  const layering = (hasCore ? 0.4 : 0) + (hasJudge ? 0.3 : 0) + (hasSpecial ? 0.3 : 0);

  // path dependence: a why that only says what the language is good for, in general, is a habit
  // wearing the clothes of a decision. Measured as the share of whys with no fact of this project.
  //
  // No reasons at all is not a full score. A blueprint that writes nothing down cannot be
  // distinguished from one that copied a habit, so it scores in the middle and the note says why.
  const generic = whyRows.filter((row) => GENERIC_VIRTUE.test(row.why) && !LOCAL_FACT.test(row.why)).length;
  const inherited = whyRows.filter((row) => INHERITED.test(row.why) && !LOCAL_FACT.test(row.why)).length;
  // Every path a why points at, resolved against the tree. An invented citation is worse than a
  // vague sentence: a vague one is only unhelpful, while an invented one looks like evidence.
  // So a missing citation costs a quarter and a citation that resolves costs nothing.
  const citations = [];
  for (const row of whyRows) {
    for (const rel of citePaths(row.why)) {
      if (citations.some((c) => c.rel === rel)) continue;
      citations.push({ rel, slot: row.slot, resolved: resolveCitation(context.root, rel) });
    }
  }
  const citeMiss = citations.filter((c) => !c.resolved).length;
  const citeCoverage = citations.length ? "verified" : "inferred";
  const pathDependence = whyRows.length
    ? Math.min(1, (generic + inherited) / whyRows.length + citeMiss * 0.25)
    : 0.5;

  // compromise: the times a project kept the old materials because re-examining them looked
  // expensive, weighted by how much damage it does to the project's ecosystem. Two things are
  // visible from a map. A rejected language whose stated reason is cost rather than fit is a
  // compromise the plan itself recorded - cheap to count, and it is the frequency this dimension
  // is named for. A declared core that the tree does not deliver is the damage: the group is
  // still the old one and the plan already knows.
  //
  // What a map cannot see is the age of that gap - a drift may be a migration three weeks in or
  // one nobody has revisited in a year. Age needs history, and this reading has no git log, so
  // the drift is charged a flat amount and the note says which half it is reporting.
  const costlyRejects = (Array.isArray(plan.rejected) ? plan.rejected : [])
    .filter((row) => row && typeof row.why === "string" && COST_REASON.test(row.why)).length;
  const drift = !!(coreLang && coreLang !== (primary && primary.catalogId));
  // The second half of compromise: how long the gap has stood. The declaration's age is the
  // closer measure - a gap can only exist since there was something to disagree with - and the
  // blueprint's age is the fallback when git cannot answer. Both are reported, because a number
  // whose meaning is not stated is the kind of number this whole dimension exists to catch.
  const age = Number.isFinite(context.planAgeDays) ? context.planAgeDays : null;
  const declared = Number.isFinite(context.declaredDays) ? context.declaredDays : null;
  const gapDays = declared === null ? age : declared;
  const driftCost = !drift ? 0 : gapDays === null ? 0.2 : gapDays > 180 ? 0.4 : gapDays > 90 ? 0.25 : 0.1;
  const compromise = Math.min(1, costlyRejects * 0.34 + driftCost);

  // A compiled core plus a judge in another language plus a specialised extension is the one
  // shape that answers three things at once: the hot path is compiled, the judges cannot simply
  // agree with the implementation, and the narrow layer stays narrow. That shape carries extra
  // weight, and only that shape does - a project with no compiled tier is not penalised for it,
  // it just does not collect the preference.
  const threeTiers = !!(hasCore && hasJudge && coreLang && judgeLang && coreLang !== judgeLang && COMPILED_LANGS.has(coreLang));

  // coverage says how much of each dimension is a field check rather than a reading of prose.
  // Three are read off numbers the map measured; path-dependence is a wording test; compromise
  // is half measurable and half not (the age of a drift needs history). A score without this
  // would let a reader take all five for the same kind of evidence.
  const dimensions = [
    { id: "health", weight: "+", score: health, coverage: "verified", note: scored.length ? `${scored.length} declared language(s), ${scored.filter((id) => states[id] === "ready").length} in the catalogue and ready, ${scored.filter((id) => byTree(id) && !knownHere(id)).length} unlisted but present in the tree${unscored.length ? `, ${unscored.join(", ")} left out (neither in the catalogue nor in the tree)` : ""}${toolRows ? `, ${toolRows} row(s) declared kind=tool and not scored` : ""}${healthUnknown ? `, ${healthUnknown} unreadable (no catalogue passed)` : ""}` : "no language is named" },
    { id: "rigour", weight: "+", score: separated, coverage: "verified", note: separated === 1 ? "the judge is a different language from the core" : separated === 0.4 ? "the judge is the same language as the core - it can only agree with itself" : "one of the two slots is unnamed" },
    { id: "layering", weight: "+", score: layering, coverage: "verified", note: `${hasCore ? "core" : "no core"}, ${hasJudge ? "judge" : "no judge"}, specialised ${hasSpecial ? "answered" : "missing"}${threeTiers ? " - three tiers with a compiled core, which carries the preference weight" : ""}` },
    { id: "path-dependence", weight: "-", score: pathDependence, coverage: citeCoverage, note: `${generic} of ${whyRows.length} reason(s) name only generic virtues, ${inherited} are inherited by resemblance${citations.length ? `; ${citations.length - citeMiss} of ${citations.length} citation(s) resolve in the tree${citeMiss ? `, and ${citations.filter((c) => !c.resolved).map((c) => c.rel).join(", ")} do not` : ""}` : " and no reason cites a path at all"}` },
    { id: "compromise", weight: "-", score: compromise, coverage: gapDays === null ? "partial" : "verified", note: `${costlyRejects} language(s) turned down for cost rather than fit; the declared core ${drift ? "is not the one the tree delivers" : "is the one the tree delivers"}${gapDays === null ? ", and how long that has been true needs history this reading does not have" : `, and the gap is ${gapDays} day(s) old (declaration first recorded ${declared === null ? "unknown" : declared + " day(s) ago"}, blueprint last revised ${age === null ? "unknown" : age + " day(s) ago"})`}` },
  ];
  // Weights: a fault costs more than a virtue earns, because a language group is chosen once and
  // lived with - so the two subtracting dimensions carry 1.5 against the three adding ones at 1.
  // The layering preference adds 1.25 on top when the three-tier shape is present.
  const WEIGHTS = { health: 1, rigour: 1, layering: threeTiers ? 1.25 : 1, "path-dependence": 1.5, compromise: 1.5 };
  const weightOf = (id) => WEIGHTS[id] || 1;
  const total = dimensions.reduce((sum, d) => {
    const value = d.weight === "-" ? 1 - d.score : d.score;
    return sum + value * weightOf(d.id);
  }, 0) / dimensions.reduce((sum, d) => sum + weightOf(d.id), 0);
  const score = Number(total.toFixed(3));
  const hit = BANDS.find((b) => score >= b.at) || BANDS[BANDS.length - 1];
  return {
    score,
    band: hit.band,
    coverage: {
      verified: dimensions.filter((d) => d.coverage === "verified").map((d) => d.id),
      inferred: dimensions.filter((d) => d.coverage === "inferred").map((d) => d.id),
      partial: dimensions.filter((d) => d.coverage === "partial").map((d) => d.id),
    },
    why: score >= 1
      ? "every dimension is full - no lower requirement anywhere in the blueprint"
      : `${dimensions.filter((d) => (d.weight === "-" ? d.score > 0 : d.score < 1)).map((d) => d.id).join(", ")} are what keep this off the top band`,
    dimensions,
  };
}
