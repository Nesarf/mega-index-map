#!/usr/bin/env node
// Type check for the JavaScript this package ships, without making the package depend on a build.
//
// The plugin has no runtime dependencies and no build step, and that is a property the repository is
// arranged around: a fresh clone runs every other checker with nothing installed, and `lib/*.js` is the
// file the host loads. TypeScript therefore sits in devDependencies where it cannot reach a consumer,
// `noEmit` in tsconfig.json keeps it from ever producing an artifact, and this script is what turns the
// absence of the toolchain into a skip that says so instead of a failure nobody can act on.
//
// The skip is loud on purpose. "Skipped" is not "passed": on a machine without the devDependencies no
// type was checked, and the CI job that installs them is what makes this a real gate on a pull request.
//
// Usage: node scripts/check-types.mjs        (exit 1 on any type error)

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = path.join(ROOT, "tsconfig.json");
const TSC = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");

if (!fs.existsSync(CONFIG)) {
  console.error("types check FAILED: tsconfig.json is missing, so the scope of the check is undefined");
  process.exit(1);
}

if (!fs.existsSync(TSC)) {
  console.log("types check SKIPPED - typescript is not installed here (devDependencies are not fetched on a bare clone).");
  console.log("Nothing was type-checked. Run `npm install` to make this check real; CI does exactly that.");
  process.exit(0);
}

// argv array, never a shell string: the checker next door holds the sources to that rule and this script
// is a source too.
const run = spawnSync(process.execPath, [TSC, "-p", CONFIG], { cwd: ROOT, encoding: "utf8" });
if (run.stdout) process.stdout.write(run.stdout);
if (run.stderr) process.stderr.write(run.stderr);

if (run.status === null) {
  console.error(`types check FAILED: tsc did not run (${run.error === undefined ? "unknown reason" : run.error.message})`);
  process.exit(1);
}
if (run.status !== 0) {
  console.error("types check FAILED");
  process.exit(run.status);
}
console.log("types check OK - lib/*.js and scripts/*.mjs satisfy tsconfig.json under checkJs.");
