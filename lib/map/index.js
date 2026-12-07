// The map, as one module for whoever is outside it.
//
// Everything under lib/map/ is layered so that each file only imports from the files below it:
//
//   build -> rating -> langplan -> assess
//   build -> inventory
//   build, rating, langplan, assess, inventory, plan -> levels -> global
//
// `plan` and `opb` stand on the node built-ins alone, which is why they appear nowhere as a source.
//
// This file is the seam where that stack looks like a flat list again. The seven callers (lib/index.js,
// lib/audit.js, lib/tools/project.js and four scripts) kept their import of `project-map` and only the
// path moved, so the split did not travel into their code.
export { buildMap, summarise } from "./build.js";
export { rateLanguagePlan } from "./rating.js";
export { languageAgreement, suggestLanguagePlan } from "./langplan.js";
export { assessProject } from "./assess.js";
export { inventory, outbound } from "./inventory.js";
export { affectedBy, readPlan } from "./plan.js";
export { decodeWorkspaceName, opbStatus, piStatus, renderOpbSkeleton, writeIndex } from "./opb.js";
export { projectMap } from "./levels.js";
export { workspaceMap } from "./workspace.js";
export { globalMap } from "./global.js";
