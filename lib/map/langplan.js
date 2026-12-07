// What the middle layer should be, and whether the written decision still describes the project.
//
// Two answers, one module: the suggestion ranks the languages that are actually present, and the
// agreement holds the declared core against that ranking. They share a vocabulary, and keeping them
// together is what stops a second standard for the same question from growing back.

import { CATALOG_BY_MAP_LANGUAGE, COMPILED_CANDIDATES, COMPILED_LANGS, HEAVY_DIRS, SCRIPTED_CORE, SPECIALISED_EXT, THIRD_PARTY_TOPS, languageId } from "./language-rules.js";
import { summarise } from "./build.js";
import { rateLanguagePlan } from "./rating.js";

// Whether the written decision and the measured shape still describe the same project. Both halves live in
// the index because they answer different questions - the lines say what the project is, the block says what
// its author meant it to be - and the case worth a sentence is the one where they disagree.
export function languageAgreement(declared, suggested) {
  if (!declared) return { state: "undeclared", why: "no languagePlan block in the plan; the measured core stands alone" };
  const declaredCore = declared.core && declared.core.language ? languageId(declared.core.language) : null;
  // Held against `primary` - the language carrying the most owned lines - and not against `middle`.
  // `middle` answers a different question: which language the compiled layer should be, given what is
  // already there. Those two coincide on a one-language project, which is why comparing against `middle`
  // looked right for so long. On Himeyuri they do not: primary is js at 49,131 lines and middle is c,
  // because 23,345 lines of C already carry the compiled layer. A plan declaring c as its core was then
  // told "agree, both say c" by this function while assessProject called the same declaration drift -
  // two standards for one question, in one answer. The declaration says what the project is; only
  // `primary` answers that.
  const primary = suggested && suggested.primary ? suggested.primary : null;
  const measuredCore = primary ? languageId(primary.catalogId || primary.language) : null;
  if (!declaredCore) return { state: "incomplete", why: "the declared plan names no core language" };
  if (!measuredCore) return { state: "unknown", why: "no source lines were measured, so there is nothing to compare the declaration with" };
  if (declaredCore === measuredCore) return { state: "agree", why: "both say " + declaredCore };
  return { state: "drift", why: "declared " + declaredCore + ", measured " + measuredCore };
}

export function suggestLanguagePlan(map, languages, declared = null, context = {}) {
  const s = summarise(map);
  const known = Array.isArray(languages) ? new Map(languages.map((l) => [l.id, l])) : null;
  const state = (id) => {
    if (!known) return "unknown";
    if (!known.has(id)) return "absent";
    return known.get(id).status === "ready" ? "ready" : "partial";
  };

  // The denominator is the lines of recognised languages, not the file total: "(unrecognised)" holds data,
  // fonts and documents, and letting it into the share makes every real language look minor.
  //
  // Third-party trees are counted apart. A map includes them - `research/` is not in SKIP_DIRS, and a
  // dependency inside a vendored reader is a real edge - but a language's WEIGHT in a project is what its
  // own authors maintain. KID is the case that forced this: 130,508 lines of C, of which 129,000 are
  // BambooTracker kept for study, so ranking by the total made "the core is written in C" the answer when
  // KID's core is JavaScript and Rust. `lines` stays the whole truth, `ownLines` decides, and
  // `externalLines` plus `directories` are reported so the difference is never hidden. The set lives
  // at module level, because the check in assessProject has to rank by the same measure.
  const split = new Map();
  for (const node of map.nodes.values()) {
    const lang = node.language || "(unrecognised)";
    if (lang === "(unrecognised)") continue;
    const rel = String(node.relative || "");
    const top = rel.includes("/") ? rel.split("/")[0] : "(root)";
    if (!split.has(lang)) split.set(lang, { own: 0, external: 0, dirs: new Map() });
    const row = split.get(lang);
    const lines = node.lines || 0;
    if (THIRD_PARTY_TOPS.has(top)) row.external += lines;
    else row.own += lines;
    row.dirs.set(top, (row.dirs.get(top) || 0) + lines);
  }

  const measured = [...split.entries()]
    .map(([language, row]) => {
      const catalogId = CATALOG_BY_MAP_LANGUAGE[language] || null;
      return {
        language,
        lines: row.own + row.external,
        ownLines: row.own,
        externalLines: row.external,
        share: 0,
        files: s.byLanguage[language] || 0,
        catalogId,
        installed: catalogId ? state(catalogId) : "unknown",
        directories: [...row.dirs.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([top, lines]) => ({ top, lines })),
      };
    })
    .sort((a, b) => b.ownLines - a.ownLines);
  const sourceLines = measured.reduce((n, r) => n + r.ownLines, 0) || 1;
  for (const row of measured) row.share = Number((row.ownLines / sourceLines).toFixed(3));
  const unrecognisedLines = s.byLanguageLines["(unrecognised)"] || 0;
  const primary = measured[0] || null;
  const suggested = { middle: null, light: null, specialised: [] };
  const gaps = [];

  // ---- the advice reads the target as well as the tree ----
  //
  // This section used to look at the tree alone. It counted how much of a compiled language was
  // already present and then said "that is the compiled layer doing its job, so nothing is
  // recommended" - treating the current shape as the conclusion. Himeyuri is the case that broke
  // it: the plan declares core=c and scaffold=hmoca while the tree is 49% js, and the plan that
  // says so is a file this layer could not read. The answer it gave was "keep what you have".
  //
  // So declared is the third input, and the wording forks three ways: a target already met, a
  // target with a distance to it, and no target at all. The third still reports only the tree -
  // that is not a compromise, it is a project that has not stated where it is going.
  const declaredCore = declared && declared.core && declared.core.language ? languageId(declared.core.language) : null;
  const declaredScaffold = declared && declared.scaffold && declared.scaffold.language ? languageId(declared.scaffold.language) : null;
  const heavyDirs = [...new Set([...map.nodes.keys()].map((rel) => rel.split("/")[0].toLowerCase()).filter((top) => HEAVY_DIRS.includes(top)))];
  const compiledPresent = measured.filter((r) => r.catalogId && COMPILED_LANGS.has(r.catalogId) && r.share >= 0.05);
  const coreTarget = declaredCore ? measured.find((r) => r.catalogId === declaredCore) || null : null;
  if (primary && SCRIPTED_CORE.has(primary.language) && primary.lines > 20000 && heavyDirs.length && !compiledPresent.length) {
    const pick = COMPILED_CANDIDATES.find((id) => state(id) === "ready") || COMPILED_CANDIDATES[0];
    suggested.middle = {
      catalogId: pick,
      installed: state(pick),
      why: `${primary.language} carries ${primary.ownLines} of ${sourceLines} source lines and ${heavyDirs.join(", ")} sit under it - that is where a scripted runtime is paid for, and no compiled language is carrying any of it`,
    };
    if (state(pick) !== "ready") gaps.push(`${pick} is ${state(pick)} on this machine - install it before making it the core`);
  } else if (declaredCore) {
    // A declared core: point at it, and say how far the tree is from it. That distance is the
    // migration measured, and it replaces the sentence that used to call the current shape good
    // enough. Drift is then a number rather than a verdict.
    const at = coreTarget ? Math.round(coreTarget.share * 100) : 0;
    suggested.middle = {
      catalogId: declaredCore,
      installed: state(declaredCore),
      why: declaredCore === (primary && primary.catalogId)
        ? `the plan declares ${declaredCore} for the core and the tree agrees - ${at}% of ${sourceLines} source lines are in it`
        : `the plan declares ${declaredCore} for the core; the tree has ${at}% of ${sourceLines} lines in it while ${primary.language} carries ${Math.round(primary.share * 100)}% - that distance is the migration, and keeping the current shape would mean the declaration is stale rather than the tree being right`,
    };
    if (declaredCore !== (primary && primary.catalogId) && state(declaredCore) !== "ready") {
      gaps.push(`${declaredCore} is ${state(declaredCore)} on this machine - the declared core cannot be built here until it is installed`);
    }
  } else if (primary) {
    const compiled = compiledPresent[0] || null;
    suggested.middle = compiled
      ? {
          catalogId: compiled.catalogId,
          installed: compiled.installed,
          why: `no core language is declared; the tree has ${primary.language} as the bulk at ${primary.ownLines} of ${sourceLines} source lines and ${compiled.catalogId} at ${Math.round(compiled.share * 100)}% - a plan that names its core would turn this reading into a target rather than a description`,
        }
      : {
          catalogId: primary.catalogId,
          installed: primary.installed,
          why: `no core language is declared, and only ${primary.language} is present at ${primary.ownLines} of ${sourceLines} source lines`,
        };
  }

  const testShare = s.files ? s.tests / s.files : 0;
  if (declaredScaffold) {
    // The judge layer follows the declaration too. Himeyuri declares hmoca here, and its core.why
    // says the judges belong to HMYR itself. The old wording said the scaffolding was small enough
    // to stay in the core's language - true about size, wrong about where it belongs. Size and
    // destination are different questions, and only the declaration answers the second.
    const at = measured.find((r) => r.catalogId === declaredScaffold) || null;
    suggested.light = {
      catalogId: declaredScaffold,
      installed: state(declaredScaffold),
      why: at && at.share > 0
        ? `the plan declares ${declaredScaffold} for the judge layer; ${Math.round(at.share * 100)}% of the source is already in it, and ${Math.round(testShare * 100)}% of the graph is test files`
        : `the plan declares ${declaredScaffold} for the judge layer and none of the source is in it yet - ${Math.round(testShare * 100)}% of the graph is test files, which is the layer that has to move`,
    };
  } else if (primary) {
    suggested.light = {
      catalogId: primary.catalogId,
      installed: primary.installed,
      why: testShare > 0.4
        ? `${Math.round(testShare * 100)}% of the graph is test files - the light layer is mostly the judge, which is where it belongs`
        : `test files are ${Math.round(testShare * 100)}% of the graph, and no judge language is declared; the scaffolding is small enough to stay in the same language as the core`,
    };
  }

  for (const ext of SPECIALISED_EXT) {
    if (s.byExtension[ext] !== undefined) {
      suggested.specialised.push({ extension: ext, files: s.byExtension[ext], why: "already present: this layer is staffed by extension, not by intention" });
    }
  }
  if (!suggested.specialised.length) {
    gaps.push("no .asm/.s/.ld/.inc/.hex: the specialised layer is empty, which is correct unless this project boots hardware");
  }

  // Every language the declaration names needs a build state, including the ones not on disk
  // yet: a blueprint can name a language this machine cannot build, and that is the first thing
  // the health dimension has to say.
  const declaredStates = {};
  const noteDeclared = (raw) => {
    if (!raw) return;
    const id = languageId(raw);
    if (id) declaredStates[id] = state(id);
  };
  noteDeclared(declared && declared.core && declared.core.language);
  noteDeclared(declared && declared.scaffold && declared.scaffold.language);
  if (declared && Array.isArray(declared.specialised)) {
    for (const row of declared.specialised) noteDeclared(row && row.language);
  }
  for (const row of measured) if (row.catalogId && declaredStates[row.catalogId] === undefined) declaredStates[row.catalogId] = row.installed;

  // The tree's own witness: every language the map actually measured. A declared language the
  // catalogue does not list is judged by this set, not by its absence from the catalogue.
  const measuredIds = new Set();
  for (const row of measured) {
    if (row.language) measuredIds.add(row.language);
    if (row.catalogId) measuredIds.add(row.catalogId);
  }

  return {
    measured,
    primary,
    suggested,
    gaps,
    sourceLines,
    unrecognisedLines,
    testShare: Number(testShare.toFixed(3)),
    rating: rateLanguagePlan(declared, declaredStates, primary, measuredIds, context),
  };
}
