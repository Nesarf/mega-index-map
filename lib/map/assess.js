// The verdict: blank, thin, developing or tracked, with the facts that produced it.
//
// Every sentence here states what was measured. A verdict word that sounds stronger than its own
// branch is the same kind of broken record this map exists to catch.

import { summarise } from "./build.js";
import { languageAgreement, suggestLanguagePlan } from "./langplan.js";

export function assessProject(map, inv, out, plan, suggested) {
  const s = summarise(map);
  const because = [];
  const facts = {
    files: s.files,
    lines: s.lines,
    fileCoverage: inv.total ? Number((inv.mapped / inv.total).toFixed(3)) : 1,
    unmappedFiles: inv.unmapped,
    danglingReferences: out.missing.length,
    goals: plan && Array.isArray(plan.goals) ? plan.goals.length : 0,
    judgedGoals: plan && Array.isArray(plan.goals) ? plan.goals.filter((g) => g.tests.length > 0).length : 0,
    brokenRecords: plan && Array.isArray(plan.missing) ? plan.missing.length : null,
    declaredSections: plan && Array.isArray(plan.declaredSections) ? plan.declaredSections.length : 0,
    testShare: s.files ? Number((s.tests / s.files).toFixed(3)) : 0,
    // A sample is not a census. These two travel inside the facts so a reader who disagrees with the verdict
    // can see for themselves that the walk stopped before the tree did - without having to know that a
    // separate field over in the summary is the thing to look at.
    sampled: !!s.truncated,
    fileLimit: s.limit,
    // Named apart from `sampled`: a truncated walk saw the first N files of a tree it could not finish,
    // while an unfollowed link is a whole subtree that was never entered. Both make the numbers partial and
    // they need different answers, so they are not folded into one counter.
    unfollowedLinks: s.links || 0,
    brokenLinks: s.brokenLinks || 0,
  };

  if (facts.unmappedFiles > facts.files) {
    because.push(`${facts.unmappedFiles} of ${inv.total} file(s) sit outside the graph - build output, third-party trees, or sources nothing reaches`);
  }
  if (facts.danglingReferences) {
    because.push(`${facts.danglingReferences} outside reference(s) no longer resolve: ${out.missing.slice(0, 4).join(", ")}`);
  }
  if (facts.sampled) {
    because.push(`the walk stopped at its limit of ${facts.fileLimit} file(s), so every number here describes a sample of this project rather than all of it`);
  }
  if (facts.unfollowedLinks) {
    const shown = (s.linkSamples || []).join(", ");
    because.push(`${facts.unfollowedLinks} directory link(s) were not entered - a link can point at another drive or back up the tree, so following one would make this a map of more than one project: ${shown}${facts.unfollowedLinks > (s.linkSamples || []).length ? ", and more" : ""}`);
  }
  if (facts.brokenLinks) {
    because.push(`${facts.brokenLinks} link(s) point at nothing, so whatever they stood for is not in this map either`);
  }

  let verdict;
  let why;
  if (!plan) {
    verdict = "blank";
    why = "no plan file, so the map can only say what exists - not what it is for";
    because.push(why);
  } else if (facts.goals < 5 || facts.judgedGoals * 2 < facts.goals) {
    verdict = "thin";
    why = `${facts.goals} goal(s), ${facts.judgedGoals} of them naming a judge`;
    because.push("half or more of the goals name no suite, so a change cannot be routed to a judgement");
  } else if (facts.brokenRecords > 0 || facts.declaredSections < 6) {
    verdict = "developing";
    why = `${facts.goals} goal(s) with ${facts.judgedGoals} judged, but ${facts.brokenRecords} broken record(s) and ${facts.declaredSections}/6 section(s) declared`;
    because.push("a plan that is mostly there is where a broken record is easiest to miss");
  } else {
    verdict = "tracked";
    // The sentence states what was measured, not what the word "tracked" suggests. An earlier version
    // said "every one judged" while the branch only required half - a why-line that sounds stronger than
    // its condition is the same kind of broken record this map exists to catch: it reads as a fact and is
    // an assumption. Yunooka is the case: 59 of 68 judged passes the branch, and the line now says 59.
    why = `${facts.goals} goal(s), ${facts.judgedGoals} of them naming a judge, no broken record, all five sections declared`;
  }

  // The plan's language decision against the disk, judged once. This pushes the same sentence the op=map
  // answer carries as `languagePlan.agreement`; it must not be a second opinion. It used to rank the
  // languages again here and compare against the largest, while languageAgreement compared against the
  // middle-layer advice - two standards for one question, so one answer could hold both "agree" and a
  // drift sentence. The percentage is kept because a bare "declared c, measured js" tells a reader what
  // happened but not how much of the project is on the other side of the gap.
  if (plan && plan.languagePlan) {
    const onLanguage = languageAgreement(plan.languagePlan, suggested || suggestLanguagePlan(map, null, plan.languagePlan));
    if (onLanguage.state === "drift") {
      const primary = (suggested || {}).primary || null;
      because.push(primary
        ? `${onLanguage.why} - ${primary.language} carries ${Math.round((primary.share || 0) * 100)}% of the source lines this project owns`
        : onLanguage.why);
    }
  }

  // The five-band rating is a second and independent sentence. Agreement asks whether the plan
  // and the tree say the same thing; the rating asks whether the group is any good. A project
  // can agree with its own declaration and still be weak - the judge written in the core's own
  // language, a reason that cites nothing - so a band below the top earns a line of its own,
  // with the dimensions that keep it there named rather than summarised.
  if (suggested && suggested.rating && suggested.rating.band !== "confirmed") {
    because.push(`the language group rates ${suggested.rating.band} at ${suggested.rating.score} - ${suggested.rating.why}`);
  }

  // The verdict itself is kept as measured rather than downgraded to "unknown": a sample can still say what
  // shape the part it saw is in, and throwing that away would lose the answer. What changes is that the
  // sentence leads with the word "sample". A qualifier at the end of a sentence is one a reader skips, and
  // the whole fault being fixed is a number that was read as more than it was.
  if (facts.sampled) why = `sample of ${facts.fileLimit} file(s): ${why}`;

  return {
    verdict,
    why,
    facts,
    because,
    // Only languages, and only recognised ones: "(unrecognised)" collects data files, fonts and
    // documents the rules cannot classify, and on Himeyuri that bucket is 98% of the bytes. Counting it
    // as a language would make "the core is written in unrecognised" the honest-looking answer to a
    // question about what to write the project in.
    languages: (() => {
      const rows = Object.entries(s.byLanguageLines).filter(([language]) => language !== "(unrecognised)");
      const sum = rows.reduce((n, [, lines]) => n + lines, 0) || 1;
      return rows
        .sort((a, b) => b[1] - a[1])
        .map(([language, lines]) => ({ language, lines, share: Number((lines / sum).toFixed(3)) }));
    })(),
    unrecognisedLines: s.byLanguageLines["(unrecognised)"] || 0,
  };
}
