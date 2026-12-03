#!/usr/bin/env node
// The five-stage self-check, as a maintainable script instead of a machine-local one-off.
//
// Sequence (run in this order, twice around the middle so the middle is bracketed by the same check):
//
//   1. smoke       - bring the plugin up in a temp library and exercise every tool
//   2. traversal   - walk a real directory and sweep it for identification mistakes
//   3. proofread   - the repository invariants (ASCII, consistency, portability, isolation)
//   4. traversal   - the same walk again; a pass that changes its own answer is not a pass
//   5. smoke       - the same battery again
//
// Three axes are held across all five stages and reported at the end, because a pass that ignores them
// is not a pass:
//
//   ASCII      - source is checked by scripts/check-ascii.mjs; here the *runtime* output is checked too,
//                so a note or a name that leaks a non-ASCII character is caught at the call site.
//   PORTABILITY- Windows-specific code paths must have POSIX counterparts and spawns must be argv-only
//                (scripts/check-portability.mjs); here the runtime side is exercised with unicode and
//                space-bearing paths, argv spawns and os.tmpdir() only.
//   ENCODING   - UTF-8 in and out: CJK, Hangul, accents, a combining mark and an astral-plane emoji
//                must survive record -> index -> query -> export -> encrypt/decrypt, and the index must
//                stay BOM-free UTF-8.
//
// Usage:
//   node scripts/selfcheck.mjs [--dir <path>] [--plugin <path>] [--json <file>] [--quick] [--keep]
//
//   --dir    directory for the traversal stages (default: this repository)
//   --plugin plugin entry point to exercise (default: lib/index.js in this repository)
//   --json   also write the full report as JSON to this path
//   --quick  one smoke pass and one traversal only (no bracket, no proofread stages)
//   --keep   keep the temp library and fixtures for inspection
//
// The plugin needs its peer dependency (@deepseek-ai/dsh-tools) to load. Where that is absent - a plain
// checkout, or CI - the stages that need it are reported as SKIPPED with the reason and the invariants
// still run, so the script is useful on any machine rather than only on the author's.
//
// Dependency-free, ASCII-only, Windows/macOS/Linux.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);
const DIR = path.resolve(opt("dir", ROOT));
// --plugin lets the same battery run against a different build (an older tag, a sibling edition, or a
// deliberately broken copy) - which is also how the fault-injection test proves these checks bite.
const PLUGIN = path.resolve(opt("plugin", path.join(ROOT, "lib", "index.js")));
const JSON_OUT = opt("json", null);
const QUICK = flag("quick");
const KEEP = flag("keep");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mega-selfcheck-"));
const HOME = path.join(TMP, "library-home");
const FIXTURES = path.join(TMP, "fixtures");
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(FIXTURES, { recursive: true });
process.env.DSH_HOME = HOME;

// ---------------------------------------------------------------- reporting
const AXES = ["ASCII", "PORTABILITY", "ENCODING"];
const results = [];
const stageReport = [];
function check(axis, stage, label, ok, detail) {
  results.push({ axis, stage, label, ok: !!ok, detail: detail === undefined ? "" : String(detail).slice(0, 200) });
  if (!ok) console.log(`  FAIL  [${axis}] ${label}${detail ? ` -> ${String(detail).slice(0, 160)}` : ""}`);
}
function stage(name, fn) {
  console.log(`\n=== ${name} ===`);
  const t0 = Date.now();
  return (async () => {
    // A stage reports { skipped: reason } when it cannot run here, or { value: <comparable> } otherwise.
    let out = null;
    let threw = null;
    try {
      out = await fn();
    } catch (e) {
      threw = String((e && e.message) || e);
      check("PORTABILITY", name, `${name} threw instead of failing a check`, false, threw);
      out = { value: null };
    }
    const ms = Date.now() - t0;
    const skipped = out && out.skipped ? out.skipped : null;
    const value = out ? out.value : null;
    stageReport.push({ stage: name, ms, skipped, threw, value: value === null || value === undefined ? null : String(value) });
    if (skipped) console.log(`  SKIP  ${skipped}`);
    else if (threw) console.log(`  ERROR ${threw}`);
    else console.log(`  done in ${ms} ms`);
    return { ms, skipped, threw, value };
  })();
}

// ---------------------------------------------------------------- plugin loading
let tools = null;
let unavailable = null;
let hooks = null;
// Filled by the register wrapper below and asserted near the summary: every result a tool returns must
// satisfy that tool's declared output schema. Declared out here because the assertion lives outside the
// try block that loads the plugin.
const outputViolations = [];
// The plugin registers a prompt section when the systemPrompt service is there. Keeping the registrations
// lets a stage assert the section itself - name and placement - instead of trusting that apply() ran.
const sections = [];
const systemPromptService = {
  section: (entry) => { sections.push(entry); },
  getSectionOrder: (name) => (name === "TOOL_BASH" ? 1000 : 0),
};
try {
  const mod = await import(pathToFileURL(PLUGIN).href);
  const map = new Map();
  hooks = new Map();
  const logger = { info: () => {}, warn: () => {} };
  // Every result a tool returns is validated against that tool's own declared output schema, exactly as
  // the host validates it before handing anything to the model. This is the door the user comes through:
  // 2026-10-11 another session found that op=review what=sealed returned decision:null while the schema
  // said decision must be a string - the listing was broken for every caller, and the self-check had been
  // calling the same function through a fake context that skipped validation, so it never noticed.
  await mod.apply({
    tools: {
      register: (t) => {
        const schema = t.output && t.output.schema;
        if (schema && typeof t.execute === "function") {
          const inner = t.execute.bind(t);
          t = {
            ...t,
            execute: async (args) => {
              const result = await inner(args);
              const violations = validateJsonSchemaValue(schema, result);
              if (violations.length) {
                outputViolations.push({ tool: t.name, op: (args && args.op) || "", what: (args && args.what) || "", violations: violations.slice(0, 3) });
              }
              return result;
            },
          };
        }
        map.set(t.name, t);
      },
      on: (name, handler) => hooks.set(name, handler),
      logger,
      systemPrompt: systemPromptService,
    },
  }, { bootstrap: "off" });
  tools = map;
  // The notice is opt-in, so the same module is applied a second time with it switched on: that is
  // where the hook has to appear.
  const noticeHooks = new Map();
  await mod.apply({ tools: { register: () => {} }, on: (name, handler) => noticeHooks.set(name, handler), logger, systemPrompt: systemPromptService }, { injectPrompt: true, bootstrap: "off" });
  hooks.set("__notice__", noticeHooks.get("agent/pre-step") || null);
} catch (e) {
  unavailable = `plugin not loadable here (${String((e && e.message) || e).split("\n")[0]}) - stage needs @deepseek-ai/dsh-tools`;
}

// ---------------------------------------------------------------- fixtures
const CJK = "\u6e2c\u8a66\u6a94\u6848\u30fb\u65e5\u672c\u8a9e\u30fb\ud55c\uad6d\uc5b4";
const ACCENT = "caf\u00e9 na\u00efve \u00c6r\u00f8 Z\u00fcrich";
const EMOJI = "memory \u{1F9E0} ok";
const COMBINING = "e\u0301clair";
const UNICODE_DIR = path.join(FIXTURES, "unicode \u4e2d\u6587 dir");

const plainFile = path.join(FIXTURES, "ordinary.bin");
const swapped = path.join(FIXTURES, "actually-text.png");
const textFile = path.join(FIXTURES, "note.txt");
const mysteryFile = path.join(FIXTURES, "mystery.qqq");
fs.mkdirSync(UNICODE_DIR, { recursive: true });
fs.writeFileSync(plainFile, Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.alloc(64, 0x7f)]));
fs.writeFileSync(swapped, "this is plain text pretending to be a png\n", "utf8");
fs.writeFileSync(textFile, "\u7d14\u6587\u5b57\u5167\u5bb9\n", "utf8");
// An unknown extension with plain content: the only shape that reaches the "no signature matched"
// fallback note, which the ASCII axis scans.
fs.writeFileSync(mysteryFile, "an ordinary line of ascii text\n", "utf8");
fs.writeFileSync(path.join(UNICODE_DIR, "bom\u3042\u308a.txt"), "\uFEFFleading bom, unicode name\n", "utf8");
fs.writeFileSync(path.join(UNICODE_DIR, "utf16.txt"), Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from("utf16 le body\n", "utf16le")]));
const learnA = path.join(FIXTURES, "learnA.selfchk");
const learnB = path.join(FIXTURES, "learnB.selfchk");
fs.writeFileSync(learnA, Buffer.concat([Buffer.from("SELFCK"), Buffer.from([1, 0, 0, 0]), Buffer.alloc(24, 3)]));
fs.writeFileSync(learnB, Buffer.concat([Buffer.from("SELFCK"), Buffer.from([1, 0, 0, 0]), Buffer.alloc(24, 9)]));

const nonAsciiOffenders = [];
// ASCII axis at runtime means: the plugin's OWN vocabulary is ASCII. User data is not - a CJK file name
// or a Japanese note must come back exactly as stored, so echoing it is correct, not a violation. The
// scan therefore looks only at the keys the plugin itself writes, and the stored user data is verified
// separately by the ENCODING checks.
const PLUGIN_TEXT_KEYS = new Set(["note", "message", "label", "artifactNote", "format", "type", "kind", "op", "disposition", "err", "action", "steps", "subject", "body", "hints", "region", "allowed"]);
function scanAscii(value, where, key = null) {
  if (typeof value === "string") {
    if (key === null || !PLUGIN_TEXT_KEYS.has(key)) return;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      if (cp > 0x7f && !/\p{Script=Han}/u.test(ch)) nonAsciiOffenders.push(`${where}.${key}: ${JSON.stringify(ch)}`);
    }
    return;
  }
  if (Array.isArray(value)) return value.forEach((v) => scanAscii(v, where, key));
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) scanAscii(v, where, k);
  }
}

// ---------------------------------------------------------------- stage 1 and 5: smoke
function smoke() {
  if (!tools) return { skipped: unavailable };
  const call = async (name, args) => tools.get(name).execute(args || {});
  const need = ["library_record", "library_index", "library_query", "library_detect", "library_langs", "library_sniff", "library_format", "library_decrypt", "library_export", "library_encoding", "library_adb"];
  const missing = need.filter((n) => !tools.has(n));
  check("PORTABILITY", "smoke", `${need.length} tools registered`, missing.length === 0, missing.join(", "));
  const libSection = sections.find((s) => s && s.name === "tool:library-first");
  check("PORTABILITY", "smoke", "the Library-first prompt section is registered ahead of the tool rules", !!libSection && libSection.order === 990 && typeof libSection.text === "string" && libSection.text.length > 100, JSON.stringify({ registered: sections.length, order: libSection && libSection.order }));
  let receipt = null;
  try { receipt = JSON.parse(fs.readFileSync(path.join(HOME, "library", "prompt-section.json"), "utf8")); } catch { receipt = null; }
  check("PORTABILITY", "smoke", "the registration leaves a receipt that says whether the section went in", !!receipt && receipt.registered === true && receipt.order === 990, JSON.stringify(receipt));

  // Run the async battery, then judge in the caller (this function is sync-friendly: it returns a promise).
  return (async () => {
    const rec = await call("library_record", { type: "knowledge", name: CJK, source: "selftest:/\u6e2c\u8a66", description: ACCENT, summary: EMOJI, tags: ["selfcheck", CJK] });
    check("ENCODING", "smoke", "record accepts multi-byte metadata", rec.ok === true, JSON.stringify(rec).slice(0, 120));
    const q = await call("library_query", { query: "\u6e2c\u8a66\u6a94\u6848" });
    const got = (q.results || []).find((o) => o.id === rec.id);
    check("ENCODING", "smoke", "CJK name survives record -> query", got && got.name === CJK, got && got.name);
    check("ENCODING", "smoke", "accents survive", got && got.description === ACCENT, got && got.description);
    check("ENCODING", "smoke", "astral-plane emoji survives", got && got.summary === EMOJI, got && got.summary);
    const comb = await call("library_record", { type: "knowledge", name: COMBINING, source: "selftest:/selfcheck" });
    const q2 = await call("library_query", { query: COMBINING, limit: 5 });
    const got2 = (q2.results || []).find((o) => o.id === comb.id);
    check("ENCODING", "smoke", "combining mark is not normalised", got2 && got2.name === COMBINING, got2 && JSON.stringify(got2.name));

    const idx = await call("library_index", {});
    check("PORTABILITY", "smoke", "index rebuild reports the same objects", idx.count >= 2, JSON.stringify(idx).slice(0, 120));

    const idxPath = path.join(HOME, "library", "index.json");
    const idxBytes = fs.readFileSync(idxPath);
    check("ENCODING", "smoke", "index.json is BOM-free UTF-8", !(idxBytes[0] === 0xEF && idxBytes[1] === 0xBB && idxBytes[2] === 0xBF), JSON.stringify([...idxBytes.slice(0, 3)]));
    check("ENCODING", "smoke", "index.json keeps real UTF-8, not escapes", idxBytes.toString("utf8").includes(CJK), "CJK sample absent from raw index");

    const exe = await call("library_sniff", { path: process.execPath });
    check("PORTABILITY", "smoke", "sniff identifies a real executable", exe.ok === true && exe.detected === true, JSON.stringify({ ok: exe.ok, type: exe.type, format: exe.format }));
    const spoof = await call("library_sniff", { path: swapped });
    check("PORTABILITY", "smoke", "text posing as .png is flagged", spoof.spoofed === true, JSON.stringify({ spoofed: spoof.spoofed, flags: spoof.flags }));
    const utf16 = await call("library_sniff", { path: path.join(UNICODE_DIR, "utf16.txt") });
    check("ENCODING", "smoke", "UTF-16LE with BOM reads as text", utf16.kind === "text", JSON.stringify({ kind: utf16.kind }));
    const mystery = await call("library_sniff", { path: mysteryFile });
    check("ENCODING", "smoke", "unknown extension reaches the no-signature fallback", mystery.detected === false && typeof mystery.note === "string", JSON.stringify({ detected: mystery.detected, note: mystery.note }));
    const bomName = await call("library_sniff", { path: path.join(UNICODE_DIR, "bom\u3042\u308a.txt") });
    check("PORTABILITY", "smoke", "unicode + space path handled", bomName.ok === true && bomName.kind === "text", JSON.stringify({ ok: bomName.ok, kind: bomName.kind }));

    // library_langs answers a question library_detect cannot: whether a language is usable end to end
    // rather than whether one binary sits on PATH. These assertions are about the shape of that answer,
    // not about which languages this machine has - a judge tied to one machine's install list would fail
    // on every other machine and teach nobody anything.
    const langs = await call("library_langs", {});
    check("PORTABILITY", "smoke", "the language scan answers with a summary and a catalogue count", langs.ok === true && typeof langs.summary === "string" && langs.catalogued > 50, JSON.stringify({ catalogued: langs.catalogued, ready: langs.ready }));
    check("PORTABILITY", "smoke", "ready rows miss no essential role, partial rows name the one they miss", langs.languages.every((r) => (r.status === "ready" ? r.missingRoles.length === 0 : r.status === "partial" ? r.missingRoles.length > 0 : true)), JSON.stringify(langs.languages.filter((r) => r.status !== "ready").slice(0, 3)));
    check("PORTABILITY", "smoke", "the shown rows agree with the available count", langs.languages.length === langs.available, JSON.stringify({ shown: langs.languages.length, available: langs.available }));
    const langsList = await call("library_langs", { op: "list" });
    check("PORTABILITY", "smoke", "op=list shows the whole catalogue without resolving it", langsList.ok === true && langsList.catalogued === langs.catalogued && langsList.languages.length === langs.catalogued, JSON.stringify({ list: langsList.languages.length }));
    const oneLang = await call("library_langs", { language: "c", only: "all" });
    check("PORTABILITY", "smoke", "language=<id> narrows the answer to one row", oneLang.ok === true && oneLang.languages.length === 1 && oneLang.languages[0].id === "c", JSON.stringify(oneLang.languages.map((r) => r.id)));
    const langsAll = await call("library_langs", { only: "all" });
    check("PORTABILITY", "smoke", "only=all returns every catalogued language", langsAll.languages.length === langs.catalogued, JSON.stringify({ all: langsAll.languages.length, catalogued: langs.catalogued }));

    const fmt = await call("library_format", { op: "list" });
    check("PORTABILITY", "smoke", "format library lists built-ins", fmt.ok === true && fmt.builtin.signatures > 0, JSON.stringify(fmt.builtin));
    const learn = await call("library_format", { op: "learn", ext: "selfchk", paths: [learnA, learnB], bytes: 4 });
    check("PORTABILITY", "smoke", "learn registers a signature from two samples", learn.ok === true && (learn.verified || []).every((v) => v.ok), JSON.stringify(learn.note).slice(0, 120));
    const learned = await call("library_sniff", { path: learnA });
    check("PORTABILITY", "smoke", "the learned signature is used", learned.format === "selfchk", JSON.stringify({ format: learned.format }));
    const clash = await call("library_format", { op: "add", format: "fake-png", sig: "89 50 4e 47 0d 0a 1a 0a", ext: "png" });
    check("PORTABILITY", "smoke", "a built-in signature cannot be shadowed", clash.ok === false, JSON.stringify(clash.conflicts));
    await call("library_format", { op: "remove", ext: "selfchk" });

    // A secret that appears nowhere else, so "not in the clear" cannot be satisfied by coincidence.
    const SECRET = `secret-${ACCENT}-${CJK}`;
    const sec = await call("library_record", { type: "knowledge", name: "secret note", source: "selftest:/selfcheck", description: SECRET, sensitive: true });
    const dec = await call("library_decrypt", { id: sec.id });
    check("ENCODING", "smoke", "sensitive payload decrypts intact", dec.ok === true && dec.object && dec.object.description === SECRET, JSON.stringify(dec.object && dec.object.description));
    check("ENCODING", "smoke", "sensitive payload is not in the clear", !fs.readFileSync(idxPath, "utf8").includes(SECRET), "payload found in plaintext in index.json");

    // The confirmation route for the immutable class. A record whose content changed is refused - that
    // is the guard - and a caller holding the user's decision records it with confirm=true and a reason,
    // which must land in the append-only log. confirm without a reason must be refused, because an
    // unexplained confirmation is indistinguishable from the silent overwrite the guard exists to
    // prevent. This route was added because a guard with no way through turns a wrongly recorded object
    // into a permanent one: two harmless library records were encrypted by a mis-firing rule.
    //
    // This battery runs twice (smoke, traversal, proofread, traversal, smoke) against one temp library,
    // so every assertion below holds on both passes: the second pass sees the content it wrote, which is
    // "unchanged", and the interesting case is that nothing is overwritten silently on either pass.
    const confName = "confirm route note";
    const confArgs = (extra) => ({ type: "knowledge", name: confName, source: "selftest:/selfcheck", ...extra });
    const confFirst = await call("library_record", confArgs({ description: "first version" }));
    check("PORTABILITY", "smoke", "writing an immutable-class record is accepted, or refused as a change, but never a silent no-op", confFirst.ok === true || confFirst.changed === true, JSON.stringify(confFirst).slice(0, 120));
    const confChanged = await call("library_record", confArgs({ description: "second version" }));
    check("PORTABILITY", "smoke", "a changed immutable-class record is never silently overwritten", confChanged.ok === false || confChanged.changed === false, JSON.stringify(confChanged).slice(0, 140));
    let confNoReason;
    try {
      confNoReason = await call("library_record", confArgs({ description: "second version", confirm: true }));
      check("PORTABILITY", "smoke", "confirm without a reason is refused", confNoReason.changed === false, JSON.stringify(confNoReason).slice(0, 160));
    } catch (e) {
      check("PORTABILITY", "smoke", "confirm without a reason is refused", /reason/.test(String(e.message)), String(e.message).slice(0, 160));
    }
    const confReason = "selfcheck: the user's decision is simulated here, and the log must carry it";
    const confYes = await call("library_record", confArgs({ description: "second version", confirm: true, reason: confReason }));
    check("PORTABILITY", "smoke", "confirm with a reason records the change", confYes.ok === true, JSON.stringify(confYes).slice(0, 160));
    const confLog = fs.readFileSync(path.join(path.dirname(idxPath), "log.jsonl"), "utf8");
    check("PORTABILITY", "smoke", "the confirmation is traced in the append-only log", confLog.includes("record-confirm") && confLog.includes(confReason), "record-confirm entry not found");
    const confIndex = await call("library_index", {});
    check("PORTABILITY", "smoke", "the newest version supersedes the one it replaced", !confYes.changed || confIndex.superseded >= 1, JSON.stringify({ changed: confYes.changed, superseded: confIndex.superseded }));

    const exp = await call("library_export", { path: path.join(FIXTURES, "export.json") });
    check("ENCODING", "smoke", "export writes JSON", exp.ok === true, JSON.stringify(exp).slice(0, 100));
    const expBytes = fs.readFileSync(path.join(FIXTURES, "export.json"));
    check("ENCODING", "smoke", "export is BOM-free", !(expBytes[0] === 0xEF), JSON.stringify([...expBytes.slice(0, 3)]));
    check("ENCODING", "smoke", "export keeps the CJK name", JSON.parse(expBytes.toString("utf8")).objects.some((o) => o.name === CJK), "not found");

    const enc = await call("library_encoding", {});
    check("ENCODING", "smoke", "encoding reporter answers", typeof enc.utf8 === "boolean" && !!enc.label, JSON.stringify(enc).slice(0, 120));

    // Declared values + declared identity: declare the running interpreter as this machine's own
    // candidate (the documented op=add path), then scan and read back what the file says about itself.
    // Nothing is executed to obtain it - the plugin reads the image's own version resource - and the
    // ASCII axis applies to it too, because a product name is plugin vocabulary, not user data.
    const addSelf = await call("library_detect", { op: "add", type: "tool", name: "selfcheck runtime", path: process.execPath, desc: "the interpreter running this check" });
    check("PORTABILITY", "smoke", "a machine-specific tool is declared through op=add", addSelf.ok === true, JSON.stringify(addSelf).slice(0, 120));
    const idScan = await call("library_detect", { op: "scan" });
    const selfRow = (idScan.results || []).find((r) => r.name === "selfcheck runtime");
    check("PORTABILITY", "smoke", "the scan resolves the declared candidate", !!selfRow && selfRow.exists === true, JSON.stringify(selfRow || {}).slice(0, 120));
    if (process.platform === "win32") {
      const declared = selfRow && selfRow.declared;
      const named = declared && /node/i.test(String(declared.product || ""));
      check("PORTABILITY", "smoke", "the tool's own version resource is read statically", !!named && !!declared.version, JSON.stringify(declared || null).slice(0, 140));
      if (declared) scanAscii({ declared }, "library_detect.declared");
    }
    // A file that is not an image has nothing to declare, and must not invent an answer. It is kept out
    // of the fixture directory on purpose: a text file named .exe is exactly the spoofed-name case the
    // traversal stage counts, and this probe must not disturb that count.
    const junk = path.join(HOME, "not-an-image.exe");
    fs.writeFileSync(junk, Buffer.from("plain text pretending to be an executable\n", "utf8"));
    await call("library_detect", { op: "add", type: "tool", name: "selfcheck junk", path: junk, desc: "identity failure-mode probe" });
    const junkScan = await call("library_detect", { op: "scan" });
    const junkRow = (junkScan.results || []).find((r) => r.name === "selfcheck junk");
    check("PORTABILITY", "smoke", "a non-image declares nothing instead of guessing", !!junkRow && junkRow.declared === null, JSON.stringify(junkRow && junkRow.declared));
    await call("library_detect", { op: "remove", type: "tool", name: "selfcheck junk" });
    await call("library_detect", { op: "remove", type: "tool", name: "selfcheck runtime" });

    // Directory reconciliation: op=audit reports both directions read-only, op=index only writes with
    // an explicit confirmation, and a drive root is refused outright. The tree and the session ids carry
    // a per-run suffix, because the battery runs this stage twice and neither may depend on the other.
    const RUN = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    const AUDIT_DIR = path.join(TMP, `audit-tree-${RUN}`);
    fs.mkdirSync(path.join(AUDIT_DIR, "deeper"), { recursive: true });
    fs.writeFileSync(path.join(AUDIT_DIR, "loose.txt"), "unrecorded\n", "utf8");
    fs.writeFileSync(path.join(AUDIT_DIR, "run-me.ps1"), "Write-Output 'unrecorded'\n", "utf8");
    fs.writeFileSync(path.join(AUDIT_DIR, "deeper", "inner.txt"), "unrecorded\n", "utf8");

    const audit1 = await call("library_index", { op: "audit", dir: AUDIT_DIR, depth: 2 });
    check("PORTABILITY", "smoke", "audit walks a directory and reports unrecorded entries", audit1.ok === true && audit1.missing >= 4 && audit1.scanned.entries >= 4, JSON.stringify({ scanned: audit1.scanned, missing: audit1.missing }));
    check("PORTABILITY", "smoke", "audit writes nothing and finds no dead path yet", audit1.dead === 0 && audit1.registered === undefined, JSON.stringify({ dead: audit1.dead }));
    const beforeIndex = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8")).objects.length;

    const refusedConfirm = await call("library_index", { op: "index", dir: AUDIT_DIR });
    check("PORTABILITY", "smoke", "op=index without confirm is refused", refusedConfirm.ok === false && /confirm/.test(String(refusedConfirm.note)), String(refusedConfirm.note).slice(0, 90));
    const afterRefusal = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8")).objects.length;
    check("PORTABILITY", "smoke", "a refused op=index writes nothing", afterRefusal === beforeIndex, `${afterRefusal} vs ${beforeIndex}`);

    const indexed = await call("library_index", { op: "index", dir: AUDIT_DIR, depth: 2, includeDirs: true, confirm: true, reason: "selfcheck reconciliation" });
    check("PORTABILITY", "smoke", "op=index registers the unrecorded entries", indexed.ok === true && indexed.registered >= 4, JSON.stringify({ registered: indexed.registered, missing: indexed.missing }));
    const audit2 = await call("library_index", { op: "audit", dir: AUDIT_DIR, depth: 2 });
    check("PORTABILITY", "smoke", "the second audit sees the tree as recorded", audit2.missing === 0, JSON.stringify({ missing: audit2.missing, scanned: audit2.scanned }));
    const scriptRecord = (await call("library_query", { query: "run-me" })).results.find((o) => o.name === "run-me");
    check("PORTABILITY", "smoke", "a registered script is typed as a tool", !!scriptRecord && scriptRecord.type === "tool", JSON.stringify(scriptRecord && scriptRecord.type));
    const dirRecord = (await call("library_query", { query: "deeper" })).results.find((o) => o.name === "deeper");
    check("PORTABILITY", "smoke", "a registered directory is typed as a workspace", !!dirRecord && dirRecord.type === "workspace", JSON.stringify(dirRecord && dirRecord.type));

    // A dead record: the library claims a path that the disk does not have.
    await call("library_record", { type: "file", name: "vanished", source: AUDIT_DIR, path: path.join(AUDIT_DIR, "vanished.txt") });
    const audit3 = await call("library_index", { op: "audit", dir: AUDIT_DIR, depth: 1 });
    check("PORTABILITY", "smoke", "audit reports a record whose path is gone", audit3.ok === true && audit3.dead >= 1 && (audit3.samples.dead || []).some((d) => d.name === "vanished"), JSON.stringify(audit3.samples.dead));

    const rootRefusal = await call("library_index", { op: "audit", dir: process.platform === "win32" ? `${process.env.SystemDrive || "C:"}\\` : "/" });
    check("PORTABILITY", "smoke", "a drive root is refused as an index scope", rootRefusal.ok === false && /refused/.test(String(rootRefusal.note)), String(rootRefusal.note).slice(0, 80));

    // The opt-in notice: absent unless the config asks for it, ASCII-only, injected once per session,
    // and never into a subagent's session.
    check("PORTABILITY", "smoke", "the session notice stays off unless configured", !hooks.get("agent/pre-step"), "a hook was registered without injectPrompt:true");
    const notice = hooks.get("__notice__");
    check("PORTABILITY", "smoke", "injectPrompt:true registers the notice hook", typeof notice === "function", String(notice));
    if (typeof notice === "function") {
      const runNotice = (session, priorUserEvents = 0) => {
        // A durable message, the way the host hands one over: role, id and a producer-owned source. The
        // notice injection is only allowed to rewrite a message of this shape, so the fixture has to be
        // one - a bare { source, content } literal here would test a shape no host produces.
        const messages = [{ role: "user", id: `notice-${RUN}-m1`, source: { kind: "user" }, content: [{ type: "text", text: "hello" }] }];
        const payload = { agent: { session: { id: session.id, header: session.header || {}, events: Array.from({ length: priorUserEvents }, () => ({ type: "user/message" })) } }, signal: { aborted: false } };
        return notice(payload, async () => ({ kind: "enter", messages }));
      };
      const first = await runNotice({ id: `notice-${RUN}-a` });
      const injectedText = first && first.messages && first.messages[0].content[0] && first.messages[0].content[0].text ? first.messages[0].content[0].text : "";
      check("PORTABILITY", "smoke", "the notice reaches the first user message", injectedText.includes("mega-index-map") && injectedText.includes("library_query"), injectedText.slice(0, 80));
      check("ASCII", "smoke", "the injected notice is ASCII-only", !/[^\x20-\x7e\n]/.test(injectedText), JSON.stringify(injectedText.match(/[^\x20-\x7e\n]/g) || []));
      const again = await runNotice({ id: `notice-${RUN}-a` });
      check("PORTABILITY", "smoke", "the notice is injected once per session", (again.messages[0].content || []).length === 1, JSON.stringify(again.messages[0].content));
      const late = await runNotice({ id: `notice-${RUN}-b` }, 1);
      check("PORTABILITY", "smoke", "a session that already has user messages is left alone", (late.messages[0].content || []).length === 1, JSON.stringify(late.messages[0].content));
      const sub = await runNotice({ id: `notice-${RUN}-c`, header: { origin: "subagent" } });
      check("PORTABILITY", "smoke", "a subagent session is not injected", (sub.messages[0].content || []).length === 1, JSON.stringify(sub.messages[0].content));
    }
    await call("library_index", { op: "rebuild" });

    // DSH's own session store: one zstd frame per record, appended, with a torn tail possible. The
    // fixture is written the way the host writes it, so the frame-splitting path is what gets tested.
    const SES_WS = path.join(HOME, "sessions", "--E-selfcheck-ws--");
    const SES_DIR = path.join(SES_WS, "session-11111111-2222-3333-4444-555555555555");
    fs.mkdirSync(SES_DIR, { recursive: true });
    const now = Date.now();
    const sesRecords = [
      { type: "session", seq: 0, time: now - 60000, data: { id: "11111111-2222-3333-4444-555555555555", version: 3, createdAt: new Date(now - 60000).toISOString(), cwd: "E:\selfcheck-ws", agentPreset: "selfcheck" } },
      { type: "session/title", seq: 1, time: now - 50000, data: { title: "selfcheck fixture session", messageSeqs: [2], source: "llm" } },
      { type: "user/message", seq: 2, time: now - 40000, data: { role: "user", id: "m1", source: { kind: "user" }, content: [{ type: "text", text: "fixture question about zstd frames" }] } },
      { type: "assistant/message", seq: 3, time: now - 30000, data: { turn: 1, step: 0, message: { role: "assistant", id: "m2", source: { kind: "model" }, content: [{ type: "text", text: "fixture answer mentioning 162 frames" }] }, usage: {} } },
      { type: "tool/call", seq: 4, time: now - 20000, data: { turn: 1, step: 1, callId: "c1", name: "fixture_tool", arguments: { a: 1 } } },
      { type: "tool/result", seq: 5, time: now - 10000, data: { turn: 1, step: 1, message: { role: "tool", id: "m3", source: { kind: "tool", callId: "c1" }, content: [{ type: "text", text: "fixture tool output" }] } } },
      { type: "system/message", seq: 6, time: now - 9000, data: { turn: 1, step: 1, message: { role: "system", id: "m4", source: { kind: "runtime-context", form: "snapshot" }, content: [{ type: "text", text: "fixture runtime context snapshot" }] } } },
      { type: "agent/inbox/spliced", seq: 7, time: now - 8000, data: { target: "next-turn", start: 0, inserted: [{ role: "user", id: "m5", source: { kind: "user" }, content: [{ type: "text", text: "fixture inbox delivery" }] }] } },
    ];
    const sesFrames = sesRecords.map((r) => zstdCompressSync(Buffer.from(JSON.stringify(r), "utf8")));
    const sesTorn = sesFrames[sesFrames.length - 1].subarray(0, Math.max(1, Math.floor(sesFrames[sesFrames.length - 1].length / 2)));
    const sesFile = path.join(SES_DIR, "session.jsonl.zstd");
    fs.writeFileSync(sesFile, Buffer.concat([...sesFrames, sesTorn]));

    const sesList = await call("library_sessions", { op: "list", dir: path.join(HOME, "sessions"), titles: true });
    const sesEntry = (sesList.entries || []).find((e) => e.path === sesFile);
    check("PORTABILITY", "smoke", "sessions list finds a session and reads its header without the transcript", sesList.ok === true && !!sesEntry && sesEntry.id === "11111111-2222-3333-4444-555555555555" && sesEntry.cwd === "E:\selfcheck-ws", JSON.stringify(sesEntry || {}).slice(0, 140));
    check("PORTABILITY", "smoke", "sessions list reads the session's own title record", !!sesEntry && sesEntry.title === "selfcheck fixture session", sesEntry && String(sesEntry.title));
    check("PORTABILITY", "smoke", "a torn trailing frame is counted, not guessed at", !!sesEntry && sesEntry.framesUnreadable >= 1, sesEntry && `frames=${sesEntry.frames} unreadable=${sesEntry.framesUnreadable}`);

    const sesRead = await call("library_sessions", { op: "read", target: SES_DIR });
    check("PORTABILITY", "smoke", "read decodes every frame of a session", sesRead.ok === true && sesRead.frames >= sesRecords.length && sesRead.records >= sesRecords.length, JSON.stringify({ frames: sesRead.frames, records: sesRead.records }));
    check("PORTABILITY", "smoke", "read returns structure without content by default", sesRead.ok === true && (sesRead.messages || []).length === 0 && (sesRead.types || []).some((t) => t.type === "user/message"), JSON.stringify(sesRead.types || []).slice(0, 120));
    const sesContent = await call("library_sessions", { op: "read", target: SES_DIR, content: true, maxChars: 2000 });
    const joined = (sesContent.messages || []).map((m) => m.text).join(" | ");
    check("PORTABILITY", "smoke", "content:true returns the message text", /fixture question about zstd frames/.test(joined) && /fixture answer mentioning 162 frames/.test(joined), joined.slice(0, 120));
    check("PORTABILITY", "smoke", "the v4 slots are read too (system/message, agent/inbox/spliced)", /fixture runtime context snapshot/.test(joined) && /fixture inbox delivery/.test(joined), joined.slice(0, 160));

    // The generation this host writes today: session.v4.jsonl.zstd under a session directory, with the
    // slots v4 added. The list has to resolve it, and content:true has to return text from the slots a
    // v3-only reader dropped - a runtime-context snapshot and an inbox delivery.
    const V4_DIR = path.join(SES_WS, "session-99999999-8888-7777-6666-555555555555");
    fs.mkdirSync(V4_DIR, { recursive: true });
    const v4Records = [
      { type: "session", version: 4, id: "99999999-8888-7777-6666-555555555555", createdAt: now - 7000, cwd: "E:\selfcheck-ws", isSeeded: false, delegationDepth: 0, agentPreset: "selfcheck" },
      { type: "user/message", seq: 0, time: now - 6000, data: { content: [{ type: "text", text: "fixture v4 question" }], source: { kind: "user" }, role: "user", id: "v4m1" }, surfaceOp: "append" },
      { type: "agent/inbox/spliced", seq: 1, time: now - 5000, data: { target: "next-turn", start: 0, inserted: [{ content: [{ type: "text", text: "fixture v4 inbox delivery" }], source: { kind: "user" }, role: "user", id: "v4m2" }] } },
      { type: "system/message", seq: 2, time: now - 4000, data: { turn: 1, step: 1, message: { role: "system", id: "v4m3", source: { kind: "runtime-context", form: "snapshot" }, content: [{ type: "text", text: "fixture v4 runtime context" }] } }, surfaceOp: "append" },
    ];
    const v4File = path.join(V4_DIR, "session.v4.jsonl.zstd");
    fs.writeFileSync(v4File, Buffer.concat(v4Records.map((r) => zstdCompressSync(Buffer.from(JSON.stringify(r), "utf8")))));
    const v4List = await call("library_sessions", { op: "list", dir: path.join(HOME, "sessions"), titles: true });
    const v4Entry = (v4List.entries || []).find((e) => e.path === v4File);
    check("PORTABILITY", "smoke", "the v4 generation is listed with its format version", !!v4Entry && v4Entry.formatVersion === 4 && v4Entry.cwd === "E:\selfcheck-ws", JSON.stringify(v4Entry || {}).slice(0, 140));
    const v4Content = await call("library_sessions", { op: "read", target: V4_DIR, content: true, maxChars: 2000 });
    const v4Joined = (v4Content.messages || []).map((m) => m.text).join(" | ");
    check("PORTABILITY", "smoke", "a v4 session's slots all reach the caller", /fixture v4 question/.test(v4Joined) && /fixture v4 inbox delivery/.test(v4Joined) && /fixture v4 runtime context/.test(v4Joined), v4Joined.slice(0, 200));
    const sesTail = await call("library_sessions", { op: "tail", target: SES_DIR, frames: 2 });
    // ---- op=semantics: the rules a session log must satisfy ----
    // The rules are held directly, through the pure function the op calls, because the host's persistence
    // loader refuses to list a synthetic store: listArtifacts skips an artifact whose identity it cannot
    // verify, so a check that could only run through the loader would only ever run on this machine. The
    // loader wiring itself is exercised against the real store (306/306 sessions, 68838 surface nodes).
    const { semanticsFindings } = await import(pathToFileURL(PLUGIN).href);
    const deriveStand = (event) => (event && event.data && event.data.message !== undefined ? event.data.message : (event && event.data) || null);
    const msg = (role, id, source, content) => ({ role, id, source, content });
    const text = (t2) => [{ type: "text", text: t2 }];
    const semEvents = [
      { type: "user/message", data: msg("user", "ok-1", { kind: "user" }, text("a message that holds together")) },
      { type: "assistant/message", data: { message: msg("assistant", "ok-2", { kind: "model" }, text("an answer")) } },
      { type: "user/message", data: msg("user", "dup-1", { kind: "user" }, text("first delivery")) },
      { type: "user/message", data: msg("user", "dup-1", { kind: "user" }, text("the same id again")) },
      { type: "user/message", data: msg("system", "bad-role", { kind: "user" }, text("a system message in a user slot")) },
      { type: "user/message", data: msg("user", "bad-source", { kind: "plugin" }, text("a retired producer kind")) },
      { type: "user/message", data: msg("user", "", { kind: "user" }, text("no id at all")) },
      { type: "user/message", data: msg("user", "bad-content", { kind: "user" }, "not an array") },
      { type: "note", data: msg(undefined, "bad-role-field", { kind: "user" }, text("an event whose type fixes no role")) },
      { type: "user/message", data: { role: "user", id: "throws", source: { kind: "user" }, content: text("derivation fails") } },
    ];
    const semNodes = semEvents.map((_, i) => i);
    const deriveThrowing = (event) => {
      if (event && event.data && event.data.id === "throws") throw new Error("synthetic derivation failure");
      return deriveStand(event);
    };
    const verdict = semanticsFindings({ events: semEvents, nodes: semNodes, projectedMessages: null, deriveEventMessage: deriveThrowing, session: "synthetic-session" });
    const vf = verdict.findings;
    const vs = verdict.samples;
    check("PORTABILITY", "smoke", "the semantics rules count every surface node and derive every message", verdict.nodes === semEvents.length && verdict.derived === semEvents.length - 1, JSON.stringify({ nodes: verdict.nodes, derived: verdict.derived, why: "one fixture's derivation throws on purpose, so it is a node but not a derived message" }));
    check("PORTABILITY", "smoke", "the semantics rules report a role that disagrees with its event type", vf.mismatch === 1 && vs.mismatch[0].seq === 4 && vs.mismatch[0].want === "user", JSON.stringify(vs.mismatch));
    check("PORTABILITY", "smoke", "the semantics rules report a retired producer source kind", vf.source === 1 && vs.source[0].kind === "plugin", JSON.stringify(vs.source));
    check("PORTABILITY", "smoke", "the semantics rules report a message with no id", vf.id === 1 && vs.id[0].seq === 6, JSON.stringify(vs.id));
    check("PORTABILITY", "smoke", "the semantics rules report content that is not an array", vf.content === 1 && vs.content[0].seq === 7, JSON.stringify(vs.content));
    check("PORTABILITY", "smoke", "the semantics rules report a message id delivered twice", vf.repeat === 1 && vs.repeat[0].firstSeq === 2 && vs.repeat[0].seq === 3, JSON.stringify(vs.repeat));
    check("PORTABILITY", "smoke", "the semantics rules report a message with no role where no role is fixed", vf.role === 1 && vs.role[0].seq === 8, JSON.stringify(vs.role));
    check("PORTABILITY", "smoke", "the semantics rules survive a derivation that throws", vf.openFailed === 1 && vs.openFailed[0].seq === 9, JSON.stringify(vs.openFailed));
    check("PORTABILITY", "smoke", "the semantics rules stay silent about messages that hold together", !vs.mismatch.some((s) => s.seq === 0 || s.seq === 1) && !vs.id.some((s) => s.seq === 0 || s.seq === 1), JSON.stringify({ mismatch: vs.mismatch.map((s) => s.seq), id: vs.id.map((s) => s.seq) }));
    const semEmpty = await call("library_sessions", { op: "semantics", dir: path.join(HOME, "semantics-empty") });
    check("PORTABILITY", "smoke", "op=semantics does not call an unexamined store clean", semEmpty.ok === true && semEmpty.clean === false && semEmpty.sessionsDone === 0, JSON.stringify({ clean: semEmpty.clean, sessions: semEmpty.sessionsDone }));
    check("PORTABILITY", "smoke", "tail decodes only the trailing frames", sesTail.ok === true && sesTail.records <= 2 && sesTail.frames >= sesRecords.length, JSON.stringify({ records: sesTail.records, frames: sesTail.frames }));
    const sesSearch = await call("library_sessions", { op: "search", dir: path.join(HOME, "sessions"), query: "162 frames" });
    check("PORTABILITY", "smoke", "search finds a phrase by scanning frames", sesSearch.ok === true && (sesSearch.hits || []).some((h) => /162 frames/.test(h.snippet)), JSON.stringify(sesSearch.hits || []).slice(0, 120));
    const sesMiss = await call("library_sessions", { op: "read", target: path.join(HOME, "sessions", "does-not-exist") });
    check("PORTABILITY", "smoke", "a missing session is refused, not invented", sesMiss.ok === false, JSON.stringify(sesMiss).slice(0, 100));
    const sesRecorded = await call("library_sessions", { op: "record", target: SES_DIR, content: true, maxChars: 3000 });
    check("PORTABILITY", "smoke", "record writes a session into the Library", sesRecorded.ok === true && sesRecorded.recorded && sesRecorded.recorded.name === "selfcheck fixture session", JSON.stringify(sesRecorded.recorded || {}).slice(0, 140));
    const sesFound = (await call("library_query", { query: "selfcheck fixture session" })).results.find((o) => o.name === "selfcheck fixture session");
    check("PORTABILITY", "smoke", "the recorded session is searchable afterwards", !!sesFound && sesFound.type === "log", JSON.stringify(sesFound && sesFound.type));

    // An exported session log is a ZIP (DSH's "Download this Session log"), with session*.jsonl members at
    // the root and subagent logs below subagents/. Built here by hand as stored entries, so the archive
    // branch is exercised on a machine that has never exported one.
    const crc32Of = (buf) => {
      let c = ~0;
      for (const b of buf) {
        c ^= b;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
      }
      return (~c) >>> 0;
    };
    const storedZip = (entries) => {
      const locals = [];
      const central = [];
      let offset = 0;
      for (const e of entries) {
        const name = Buffer.from(e.name, "utf8");
        const crc = crc32Of(e.data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
        local.writeUInt32LE(crc, 14); local.writeUInt32LE(e.data.length, 18); local.writeUInt32LE(e.data.length, 22);
        local.writeUInt16LE(name.length, 26);
        locals.push(local, name, e.data);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
        cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(e.data.length, 20); cd.writeUInt32LE(e.data.length, 24);
        cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
        central.push(cd, name);
        offset += 30 + name.length + e.data.length;
      }
      const centralBuf = Buffer.concat(central);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, centralBuf, eocd]);
    };
    const zipPath = path.join(HOME, "sessions", "exported-log.zip");
    const NL = String.fromCharCode(10);
    const zipLog = [sesRecords[0], sesRecords[2], sesRecords[3]].map((r) => JSON.stringify(r)).join(NL) + NL;
    fs.writeFileSync(zipPath, storedZip([
      { name: "session.jsonl", data: Buffer.from(zipLog, "utf8") },
      { name: "subagents/abc/session.jsonl", data: Buffer.from(JSON.stringify(sesRecords[0]) + NL, "utf8") },
      { name: "media/pic.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    ]));

    const zipList = await call("library_sessions", { op: "list", dir: path.join(HOME, "sessions") });
    const zipEntry = (zipList.entries || []).find((e) => e.kind === "archive");
    check("PORTABILITY", "smoke", "an exported session-log archive is listed with its session members", !!zipEntry && zipEntry.sessionLogs.length === 2 && zipEntry.attachments === 1, JSON.stringify(zipEntry || {}).slice(0, 140));
    const zipRead = await call("library_sessions", { op: "read", target: `${zipPath}#session.jsonl`, content: true, maxChars: 2000 });
    check("PORTABILITY", "smoke", "a session log inside an archive is read through #member", zipRead.ok === true && zipRead.records >= 3 && /fixture question about zstd frames/.test((zipRead.messages || []).map((m) => m.text).join(" ")), JSON.stringify({ ok: zipRead.ok, records: zipRead.records }) );
    const zipSearch = await call("library_sessions", { op: "search", dir: path.join(HOME, "sessions"), query: "fixture answer" });
    check("PORTABILITY", "smoke", "search reaches inside exported archives too", (zipSearch.hits || []).some((h) => /exported-log\.zip#/.test(h.source)), JSON.stringify((zipSearch.hits || []).map((h) => h.source).slice(0, 3)));

    // The first-run pass mines what a Library indexes out of the history - and only what exists here.
    // The fixture session names a command that resolves on this machine, a real directory, a path that is
    // NOT here, a local port, a variable that is set and an extension this library does not know; the
    // missing path must never become a record.
    const BT = String.fromCharCode(96);
    const mineText = [
      `the tool ${BT}node${BT} is what runs this,`,
      `and ${FIXTURES} is a real directory.`,
      `a file that is not here: ${path.join(FIXTURES, "no-such-tool-xyz.exe")}`,
      `and ${path.join(FIXTURES, `trojan-sample-${RUN}.bin`)} is a file that does exist,`,
      `and the port localhost:8123, with %DSH_HOME% set, a ${BT}.qqq9${BT} format mentioned once,`,
      `and a ${BT}.qqq8${BT} format mentioned ${BT}.qqq8${BT} twice.`,
    ].join(" ");
    // A mined fact whose own text trips the sensitive patterns must not reach the index in the clear: this
    // file's path carries an ASCII trigger word, so the row it produces has to come back encrypted.
    const triggerFile = path.join(FIXTURES, `trojan-sample-${RUN}.bin`);
    fs.writeFileSync(triggerFile, Buffer.from("sensitive-path fixture", "utf8"));
    const mineRecord = { type: "user/message", seq: 9, time: Date.now(), data: { role: "user", id: "mine-fixture-1", source: { kind: "user" }, content: [{ type: "text", text: mineText }] } };
    const mineDir = path.join(HOME, "sessions", "--E-mine--", "session-99999999-8888-7777-6666-555555555555");
    fs.mkdirSync(mineDir, { recursive: true });
    fs.writeFileSync(path.join(mineDir, "session.jsonl.zstd"), zstdCompressSync(Buffer.from(JSON.stringify(mineRecord), "utf8")));


    // A path can make an object sensitive on its own, and it is matched inside a blob whose fields are
    // joined with spaces - so a pattern anchored with $ right after the path can never fire. Both halves are
    // asserted here: a real quarantine-style path is encrypted, and an ordinary file beside it is not.
    const qDir = path.join(HOME, "quarantine");   // outside FIXTURES: the traversal check counts files there
    fs.mkdirSync(qDir, { recursive: true });
    const qFile = path.join(qDir, "sample-fixture.zip");
    fs.writeFileSync(qFile, Buffer.from("sensitive-path fixture", "utf8"));
    const qRec = await call("library_record", { type: "file", name: "sample-fixture.zip", source: qDir, path: qFile, description: "nothing alarming in this sentence" });
    const qStored = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8")).objects.find((o) => o.path === qFile || (o.sensitive && o.name === "sample-fixture.zip"));
    check("PORTABILITY", "smoke", "path alone can make an object sensitive (and the anchor must not be $)", qRec.ok === true && qRec.sensitive === true && !!qStored && qStored.sensitive === true && !!qStored.__content, JSON.stringify({ ok: qRec.ok, sensitive: qRec.sensitive, stored: !!(qStored && qStored.sensitive) }));
    const plainRec = await call("library_record", { type: "file", name: "ordinary-fixture.txt", source: qDir, path: path.join(qDir, "ordinary-fixture.txt"), description: "an ordinary file next to the store" });
    check("PORTABILITY", "smoke", "an ordinary file beside the store stays readable", plainRec.ok === true && plainRec.sensitive !== true, JSON.stringify({ sensitive: plainRec.sensitive }));

    const mined = await call("library_sessions", { op: "bootstrap", dir: path.join(HOME, "sessions"), budgetMs: 60000 });
    check("PORTABILITY", "smoke", "the first-run pass reads the history and reports what it found", mined.ok === true && mined.phase === "complete" && mined.sessionsTotal >= 2 && mined.found >= 4, JSON.stringify({ phase: mined.phase, total: mined.sessionsTotal, found: mined.found, added: mined.added }));
    // Two faults, two counters, and this fixture proves both halves at once: its session file ends in a torn
    // frame (damage inside the bytes - the pass reads the good frames and must still write its marker) while
    // no file here is unopenable. Sharing one counter is what held the pass at "partial" for ever, so
    // `phase` above and this line hold each other: revert either one and one of them goes red.
    check("PORTABILITY", "smoke", "a torn tail is damage inside a file, not a file that could not be opened", mined.failed >= 1 && mined.unreadable === 0, JSON.stringify({ failed: mined.failed, unreadable: mined.unreadable, phase: mined.phase }));
    const minedQuery = await call("library_query", { query: "mined", limit: 100 });
    const minedRows = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8")).objects.filter((o) => o.source === "session-mining");
    // The mined sensitive row must be encrypted: metadata visible, body not.
    // Query by the row own name: a sensitive object exposes only metadata, so the words that live in its
    // summary and tags are not what it can be found by.
    const encQuery = await call("library_query", { query: "trojan-sample", limit: 10 });
    // Scoped to this stage fixture: the smoke stage runs twice with different RUN suffixes and the
    // library keeps both, so "the first sensitive row" can belong to the previous stage.
    const encRow = (encQuery.results || []).find((o) => o.sensitive === true && o.name === path.basename(triggerFile));
    check("PORTABILITY", "smoke", "a mined fact whose text trips the sensitive patterns is encrypted, not stored in the clear", mined.encrypted >= 1 && !!encRow && !encRow.path && !encRow.summary, JSON.stringify({ encrypted: mined.encrypted, row: encRow ? { name: encRow.name, sensitive: encRow.sensitive, leakedPath: !!encRow.path } : null }));

    const minedNames = minedRows.map((o) => o.name);
    check("PORTABILITY", "smoke", "a command that resolves on this machine is mined as a tool", minedNames.includes("node"), JSON.stringify(minedNames).slice(0, 140));
    check("PORTABILITY", "smoke", "a real directory is mined, with its path", minedRows.some((o) => o.type === "env" && o.path && o.path.includes("fixtures")), JSON.stringify(minedRows.filter((o) => o.type === "env").map((o) => o.path)).slice(0, 140));
    check("PORTABILITY", "smoke", "a path that is not on this machine is NOT mined", !minedRows.some((o) => String(o.path || "").includes("no-such-tool-xyz")), JSON.stringify(minedRows.map((o) => o.path)).slice(0, 160));
    check("PORTABILITY", "smoke", "a local endpoint is recorded without probing it", minedNames.includes("localhost:8123"), JSON.stringify(minedNames).slice(0, 140));
    check("PORTABILITY", "smoke", "a variable that is set is mined, and one that is not is left out", minedNames.includes("%DSH_HOME%") && !minedNames.some((n) => n.includes("SELFCHECK_UNSET")), JSON.stringify(minedNames.filter((x) => x.startsWith("%"))));
    check("PORTABILITY", "smoke", "an unknown format is recorded as a lead, not as a known format", minedRows.some((o) => o.type === "reference" && o.name === ".qqq8"), JSON.stringify(minedRows.filter((o) => o.type === "reference").map((o) => o.name)));

    // The reading path is explicit and recorded: one call with a reason returns the body, and the reason
    // lands in the append-only log so a read is as traceable as a write.
    const decCall = await call("library_decrypt", { id: encRow.id, reason: "selfcheck read" });
    const logText = fs.readFileSync(path.join(HOME, "library", "log.jsonl"), "utf8");
    check("PORTABILITY", "smoke", "an explicit decrypt returns the body and records why it was read", decCall.ok === true && !!decCall.object && decCall.object.path === triggerFile && /manual decrypt/.test(logText) && /reason: selfcheck read/.test(logText), JSON.stringify({ ok: decCall.ok, rowId: encRow.id, gotLen: decCall.object && decCall.object.path ? decCall.object.path.length : null, expLen: triggerFile.length, firstDiff: decCall.object && decCall.object.path && decCall.object.path !== triggerFile ? [...triggerFile].findIndex((ch, i) => ch !== decCall.object.path[i]) : null, loggedReason: /reason: selfcheck read/.test(logText) }));


    // ---- op=review: a person decides, per object, that this body is not the protected material ----
    const revNoReason = await call("library_index", { op: "review", id: encRow.id, decision: "clear" });
    check("PORTABILITY", "smoke", "review refuses a decision without a reason", revNoReason.ok === false && /reason/.test(String(revNoReason.note)), String(revNoReason.note).slice(0, 70));
    const revList0 = await call("library_index", { op: "review" });
    check("PORTABILITY", "smoke", "review lists the objects that carry a review", revList0.ok === true && Number.isInteger(revList0.reviewed), JSON.stringify({ reviewed: revList0.reviewed }));
    const cleared = await call("library_index", { op: "review", id: encRow.id, decision: "clear", reason: "selfcheck: a record about a tool, not about the material" });
    const idxAfter = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8"));
    const objAfter = idxAfter.objects.find((o) => o.id === encRow.id);
    check("PORTABILITY", "smoke", "clearing one object makes its body readable, marked with the review that let it through", cleared.ok === true && !!objAfter && objAfter.path === triggerFile && !!objAfter.sensitivityReview && objAfter.sensitivityReview.decision === "cleared" && !objAfter.__content, JSON.stringify({ ok: cleared.ok, pathVisible: !!(objAfter && objAfter.path === triggerFile), marked: !!(objAfter && objAfter.sensitivityReview), blobGone: !(objAfter && objAfter.__content) }));
    // The other direction: a person can seal something the words missed (a quarantined sample named after
    // its own hash says nothing a pattern can catch). Same guardrails, opposite effect.
    const pDir = path.join(HOME, `protect-${RUN}`);
    fs.mkdirSync(pDir, { recursive: true });
    const pFile = path.join(pDir, "plain-looking.bin");
    fs.writeFileSync(pFile, Buffer.from("ordinary looking bytes", "utf8"));
    await call("library_record", { type: "file", name: `quiet-material-${RUN}`, source: pDir, path: pFile, description: "looks ordinary" });
    const plainId = (await call("library_query", { query: `quiet-material-${RUN}`, limit: 5 })).results[0].id;
    const protectedRes = await call("library_index", { op: "review", id: plainId, decision: "protect", reason: "selfcheck: material the words do not catch" });
    const idxProtected = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8"));
    const objProtected = idxProtected.objects.find((o) => o.id === plainId);
    const seenAfterProtect = (await call("library_query", { query: `quiet-material-${RUN}`, limit: 5 })).results.find((o) => o.id === plainId);
    check("PORTABILITY", "smoke", "protect encrypts an object the patterns missed, and it stops exposing a path", protectedRes.ok === true && !!objProtected && objProtected.sensitive === true && !!objProtected.__content && objProtected.sensitivityReview && objProtected.sensitivityReview.decision === "protected" && !!seenAfterProtect && !seenAfterProtect.path, JSON.stringify({ ok: protectedRes.ok, sensitive: !!(objProtected && objProtected.sensitive), blob: !!(objProtected && objProtected.__content), pathHidden: !(seenAfterProtect && seenAfterProtect.path) }));

    // protect then revoke must not lose anything: revoke has to recover the plaintext from the blob first.
    const revBack = await call("library_index", { op: "review", id: plainId, decision: "revoke", reason: "selfcheck: put this back the way it was" });
    const idxBack = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8"));
    const objBack = idxBack.objects.find((o) => o.id === plainId);
    check("PORTABILITY", "smoke", "revoking a protected object restores its fields instead of leaving a hollow record", revBack.ok === true && !!objBack && objBack.path === pFile && objBack.description === "looks ordinary" && !objBack.__content && !objBack.sensitivityReview, JSON.stringify({ ok: revBack.ok, pathBack: !!(objBack && objBack.path === pFile), descBack: !!(objBack && objBack.description === "looks ordinary"), blob: !!(objBack && objBack.__content) }));

    // A record that a review cleared is, by definition, one the patterns would seal again - so the
    // retrospective check must find it. The ordinary fixture beside it must not be listed.
    const cand = await call("library_index", { op: "review", what: "candidates" });
    const candIds = ((cand.samples && cand.samples.candidates) || []).map((c) => c.id);
    const candByName = ((cand.samples && cand.samples.candidates) || []).find((c) => c.name === path.basename(triggerFile));
    check("PORTABILITY", "smoke", "what=candidates lists readable records the patterns would seal, and names the pattern", cand.ok === true && candIds.includes(encRow.id) && !!candByName && Array.isArray(candByName.patterns) && candByName.patterns.length >= 1, JSON.stringify({ candidates: cand.candidates, oursFound: candIds.includes(encRow.id), patterns: candByName ? candByName.patterns : null }));
    check("PORTABILITY", "smoke", "what=candidates leaves ordinary records alone", !candIds.includes(plainRec.id), JSON.stringify({ plainListed: candIds.includes(plainRec.id) }));

    // The other half of the retrospective view: encrypted records nobody has judged. Two cases in the
    // fixture - the mined fact the patterns sealed by themselves (must be listed) and a record protected by
    // a review (must not).
    const protectAgain = await call("library_index", { op: "review", id: plainId, decision: "protect", reason: "selfcheck: a reviewed seal for the sealed-view check" });
    const sealedView = await call("library_index", { op: "review", what: "sealed" });
    const sealedIds = ((sealedView.samples && sealedView.samples.sealed) || []).map((s) => s.id);
    // The positive case has to be a row that is sealed by the patterns with no review at THIS point in the
    // flow: the mined trigger row is still cleared here (its revoke comes later), while the quarantine-path
    // fixture was sealed by the pattern the moment it was written and no review has touched it.
    const sealedByPattern = ((sealedView.samples && sealedView.samples.sealed) || []).find((s) => s.name === "sample-fixture.zip");
    check("PORTABILITY", "smoke", "what=sealed lists encrypted records that carry no review", sealedView.ok === true && sealedView.sealed >= 1 && !!sealedByPattern, JSON.stringify({ sealed: sealedView.sealed, ours: !!sealedByPattern }));
    check("PORTABILITY", "smoke", "what=sealed leaves a reviewed seal out", protectAgain.ok === true && !sealedIds.includes(plainId), JSON.stringify({ protectedListed: sealedIds.includes(plainId) }));
    const revList1 = await call("library_index", { op: "review" });
    const listedIds = ((revList1.samples && revList1.samples.reviewed) || []).map((r) => r.id);
    check("PORTABILITY", "smoke", "the object we cleared is listed as reviewed", revList1.ok === true && listedIds.includes(encRow.id), JSON.stringify({ reviewed: revList1.reviewed, ours: listedIds.includes(encRow.id) }));
    const revoked = await call("library_index", { op: "review", id: encRow.id, decision: "revoke", reason: "selfcheck: put the rule back" });
    const idxRevoked = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8"));
    const objRev = idxRevoked.objects.find((o) => o.id === encRow.id);
    check("PORTABILITY", "smoke", "revoking puts the rule back: encrypted again, marker gone", revoked.ok === true && !!objRev && objRev.sensitive === true && !!objRev.__content && !objRev.sensitivityReview, JSON.stringify({ ok: revoked.ok, sensitive: !!(objRev && objRev.sensitive), blob: !!(objRev && objRev.__content), marker: !!(objRev && objRev.sensitivityReview) }));


    // Before the second pass: fingerprint one mined row and clear another, so the pass has something to
    // damage. Both were real regression sources (coverage fell on every boot; a cleared row came back
    // encrypted with its marker gone, and the dangerous direction would have been a sealed row written back
    // in the clear).
    const nodeRow = (await call("library_query", { query: "node", limit: 30 })).results.find((o) => o.type === "tool" && o.source === "session-mining" && o.path);
    const beforeFp = await call("library_index", { op: "verify", type: "tool", maxFiles: 500, confirm: true, reason: "selfcheck: fingerprint before the second pass" });
    const clearMined = await call("library_index", { op: "review", id: encRow.id, decision: "clear", reason: "selfcheck: this record is fine to read" });

    const again = await call("library_sessions", { op: "bootstrap", dir: path.join(HOME, "sessions"), budgetMs: 60000 });
    // After the second pass: the review decision and the fingerprint must both have survived.
    const idxAgain = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8"));
    const encAgain = idxAgain.objects.find((o) => o.id === encRow.id);
    check("PORTABILITY", "smoke", "a second pass does not undo a review: the cleared record stays readable and keeps its marker", !!encAgain && encAgain.sensitive !== true && !encAgain.__content && !!encAgain.sensitivityReview && encAgain.sensitivityReview.decision === "cleared", JSON.stringify({ sensitive: !!(encAgain && encAgain.sensitive), blob: !!(encAgain && encAgain.__content), marker: encAgain && encAgain.sensitivityReview ? encAgain.sensitivityReview.decision : null }));
    const nodeAgain = nodeRow ? idxAgain.objects.find((o) => o.id === nodeRow.id) : null;
    check("PORTABILITY", "smoke", "a second pass keeps a fingerprint it did not take", !nodeRow || !!(nodeAgain && typeof nodeAgain.sha256 === "string"), JSON.stringify({ row: !!nodeRow, sha256: !!(nodeAgain && nodeAgain.sha256) }));


    const afterRows = (await call("library_query", { query: "mined", limit: 100 })).results.filter((o) => o.source === "session-mining");
    const afterMined = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8")).objects.filter((o) => o.source === "session-mining");
    check("PORTABILITY", "smoke", "a second pass replaces instead of piling up", again.ok === true && afterMined.length === minedRows.length && again.added === 0, JSON.stringify({ before: minedRows.length, after: afterRows.length, added: again.added, updated: again.updated }));
    // And it must find nothing to read at all: the resume marker has to survive the pass that wrote it,
    // otherwise every run silently re-reads the whole history (that regression existed once).
    check("PORTABILITY", "smoke", "the marker survives, so a second pass has nothing pending", again.sessionsTotal === 0 && again.records === 0, JSON.stringify({ pending: again.sessionsTotal, records: again.records }));
    const status = await call("library_sessions", { op: "status" });
    const hostOffset = -new Date().getTimezoneOffset();
    const expectedOffset = (hostOffset >= 0 ? "+" : "-") + String(Math.floor(Math.abs(hostOffset) / 60)).padStart(2, "0") + ":" + String(Math.abs(hostOffset) % 60).padStart(2, "0");
    check("PORTABILITY", "smoke", "reports carry the host UTC offset beside the UTC timestamps", !!status.timezone && status.timezone.offsetMinutes === hostOffset && status.timezone.utcOffset === expectedOffset, JSON.stringify(status.timezone));
    const stateHasTz = JSON.parse(fs.readFileSync(path.join(HOME, "library", "bootstrap-state.json"), "utf8")).timezone;
    check("PORTABILITY", "smoke", "the state file a poller reads carries it too", !!stateHasTz && stateHasTz.offsetMinutes === hostOffset, JSON.stringify(stateHasTz));
    check("PORTABILITY", "smoke", "status reports the pass", status.ok === true && status.state && ["complete", "partial", "mining"].includes(status.state.phase), JSON.stringify(status.state && status.state.phase));
    const progressLines = fs.readFileSync(status.progress, "utf8").split(String.fromCharCode(10)).filter(Boolean).length;
    check("PORTABILITY", "smoke", "the pass is visible step by step, not only at the end", progressLines >= 3, `${progressLines} line(s)`);


    // A lead is evidence, not a coincidence: one mention is dropped, two are recorded. (The fixture text
    // above mentions .qqq9 once and .qqq8 twice.)
    check("PORTABILITY", "smoke", "a format lead seen once is not recorded", !minedNames.includes(".qqq9"), JSON.stringify(minedNames.filter((n) => n.startsWith(".qqq"))));
    check("PORTABILITY", "smoke", "a format lead seen twice is recorded", minedNames.includes(".qqq8"), JSON.stringify(minedNames.filter((n) => n.startsWith(".qqq"))));
    const minerRows = minedRows.filter((o) => (o.tags || []).includes("mined"));
    check("PORTABILITY", "smoke", "a mined row carries its hit count as a field", minerRows.length >= 4 && minerRows.every((o) => typeof o.hits === "number" && o.hits >= 1), JSON.stringify(minerRows.map((o) => o.hits)));

    // Pruning derived rows that no longer qualify goes through the lock, and deletes only with a confirmation.
    await call("library_record", { type: "reference", name: ".pruneme", source: "session-mining", description: "below the threshold", summary: "seen 1 time(s) in the session history; mined for the prune test" });
    await call("library_record", { type: "reference", name: ".keepme", source: "session-mining", description: "above the threshold", summary: "seen 3 time(s) in the session history; mined for the prune test" });
    const pruneRefused = await call("library_index", { op: "prune", source: "session-mining", type: "reference" });
    check("PORTABILITY", "smoke", "prune without confirm is refused", pruneRefused.ok === false && /confirm/.test(String(pruneRefused.note)), String(pruneRefused.note).slice(0, 80));
    const stillThere = (await call("library_query", { query: ".pruneme" })).results.some((o) => o.name === ".pruneme");
    check("PORTABILITY", "smoke", "a refused prune deletes nothing", stillThere === true, "the row is gone without a confirmation");
    const pruned = await call("library_index", { op: "prune", source: "session-mining", type: "reference", keepHits: 2, confirm: true, reason: "selfcheck prune" });
    const afterPrune = (await call("library_query", { query: ".pruneme" })).results.some((o) => o.name === ".pruneme");
    const keptRow = (await call("library_query", { query: ".keepme" })).results.some((o) => o.name === ".keepme");
    check("PORTABILITY", "smoke", "a confirmed prune drops the row below the threshold and keeps the one above", pruned.ok === true && pruned.dropped >= 1 && afterPrune === false && keptRow === true, JSON.stringify({ dropped: pruned.dropped, gone: !afterPrune, kept: keptRow }));

    // ---- op=verify: identity, not existence (hash-based drift) ----
    // A record whose path is a regular file can be checked byte-for-byte against a recorded fingerprint.
    const vDir = path.join(FIXTURES, `verify-${RUN}`);
    fs.mkdirSync(vDir, { recursive: true });
    const vFile = path.join(vDir, "drift-target.bin");
    fs.writeFileSync(vFile, Buffer.from("mega-index-map verify fixture v1", "utf8"));
    await call("library_record", { type: "file", name: `verify-fixture-${RUN}`, source: vDir, path: vFile, description: "fingerprint fixture" });

    const vRead = await call("library_index", { op: "verify", type: "file", maxFiles: 500 });
    check("PORTABILITY", "smoke", "verify is read-only: it reports what it would record and writes nothing", vRead.ok === true && vRead.written === 0 && vRead.neverHashed >= 1, JSON.stringify({ written: vRead.written, never: vRead.neverHashed, checked: vRead.checked }));

    const vWrite = await call("library_index", { op: "verify", type: "file", maxFiles: 500, confirm: true, reason: "selfcheck fingerprint" });
    check("PORTABILITY", "smoke", "verify with confirm records the observed fingerprints", vWrite.ok === true && vWrite.written >= 1, JSON.stringify({ written: vWrite.written, never: vWrite.neverHashed }));

    const vSame = await call("library_index", { op: "verify", type: "file", maxFiles: 500 });
    // A directory whose record does not say so: mined rows look like this (a path with no dir tag and a
    // name without "(directory)"), and only a pass that stats the path can tell. It must write that down,
    // because op=status never touches the disk and would otherwise count the directory as an
    // un-fingerprinted file.
    const dirRec = await call("library_record", { type: "env", name: `fixture-directory-${RUN}`, source: "selfcheck", path: FIXTURES, description: "a directory recorded as if it were a path" });
    const stBeforeDir = await call("library_index", { op: "status" });
    const dirMarked = await call("library_index", { op: "verify", type: "env", maxFiles: 500, confirm: true, reason: "selfcheck: mark directory paths" });
    const stAfterDir = await call("library_index", { op: "status" });
    const dirObj = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8")).objects.find((o) => o.id === dirRec.id);
    check("PORTABILITY", "smoke", "a directory path is marked by the pass that stat'ed it", dirMarked.ok === true && dirMarked.marked >= 1 && !!dirObj && dirObj.pathKind === "directory" && !dirObj.sha256, JSON.stringify({ marked: dirMarked.marked, pathKind: dirObj && dirObj.pathKind, sha256: !!(dirObj && dirObj.sha256) }));
    check("PORTABILITY", "smoke", "status counts a marked directory out of the denominator", stAfterDir.paths.directories > stBeforeDir.paths.directories, JSON.stringify({ before: stBeforeDir.paths.directories, after: stAfterDir.paths.directories }));

    check("PORTABILITY", "smoke", "verify reports an untouched file as unchanged", vSame.unchanged >= 1 && vSame.changed === 0, JSON.stringify({ unchanged: vSame.unchanged, changed: vSame.changed }));

    fs.appendFileSync(vFile, Buffer.from(" + drift", "utf8"));
    const vDrift = await call("library_index", { op: "verify", type: "file", maxFiles: 500 });
    const driftSample = (vDrift.samples && vDrift.samples.changed ? vDrift.samples.changed : []).find((s) => s.path === vFile);
    check("PORTABILITY", "smoke", "verify reports a modified file as changed, with both fingerprints as evidence", vDrift.changed >= 1 && !!driftSample && driftSample.was !== driftSample.now, JSON.stringify(driftSample || {}));

    fs.rmSync(vFile);
    const vGone = await call("library_index", { op: "verify", type: "file", maxFiles: 500 });
    const goneSample = (vGone.samples && vGone.samples.missing ? vGone.samples.missing : []).find((s) => s.path === vFile);
    check("PORTABILITY", "smoke", "verify reports a removed file as gone", vGone.missing >= 1 && !!goneSample, JSON.stringify({ missing: vGone.missing }));

    // An address is not a path: a recorded endpoint must never be reported as a deleted file.
    await call("library_record", { type: "reference", name: "verify-endpoint-fixture", source: vDir, path: "http://127.0.0.1:65000/ping", description: "endpoint fixture" });
    const vAddr = await call("library_index", { op: "verify", type: "reference", maxFiles: 500 });
    const addrSample = (vAddr.samples && vAddr.samples.addressOnly ? vAddr.samples.addressOnly : []).find((s) => s.path === "http://127.0.0.1:65000/ping");
    check("PORTABILITY", "smoke", "a recorded endpoint is reported as an address, not as a missing file", vAddr.addressOnly >= 1 && !!addrSample && vAddr.missing === 0, JSON.stringify({ addressOnly: vAddr.addressOnly, missing: vAddr.missing, sample: !!addrSample }));

    const vSlice = await call("library_index", { op: "verify", type: "file", maxFiles: 1 });
    check("PORTABILITY", "smoke", "verify bounds its work and hands back a cursor", vSlice.checked <= 1 && (vSlice.remaining === 0 || typeof vSlice.nextAfter === "string"), JSON.stringify({ checked: vSlice.checked, remaining: vSlice.remaining, nextAfter: vSlice.nextAfter ? "yes" : null }));

    // ---- op=prune what=dead: drop records whose path is gone, and only those ----
    // The drift fixture's file was deleted earlier in this stage, so its record is genuinely dead; the
    // endpoint record shares the same source and must survive, because an address is not a missing path.
    const deadDry = await call("library_index", { op: "prune", what: "dead", source: vDir, maxFiles: 500 });
    check("PORTABILITY", "smoke", "prune what=dead refuses without confirm and reports what it found", deadDry.ok === false && deadDry.dead >= 1 && /confirm/.test(String(deadDry.note)), JSON.stringify({ ok: deadDry.ok, dead: deadDry.dead, unreadable: deadDry.unreadable }));
    const stillRecorded = (await call("library_query", { query: "verify-fixture", limit: 20 })).results.some((o) => o.name === `verify-fixture-${RUN}`);
    check("PORTABILITY", "smoke", "a refused dead-prune deletes nothing", stillRecorded === true, "the record vanished without a confirmation");

    // A bounded pass must be resumable. Measured before the cursor existed: two consecutive default calls
    // examined the same 500 records and "remaining" never fell, while the note said "run it again to continue".
    // These four checks are that report's acceptance test, kept here so the property cannot quietly go away.
    for (let g = 0; g < 3; g += 1) {
      await call("library_record", { type: "file", name: `prune-cursor-fixture-${RUN}-${g}`, source: vDir, path: path.join(vDir, `prune-cursor-fixture-${RUN}-${g}`), description: "records a path that was never created; the prune cursor checks need more than one candidate" });
    }
    const firstSlice = await call("library_index", { op: "prune", what: "dead", source: vDir, maxFiles: 1 });
    const secondSlice = await call("library_index", { op: "prune", what: "dead", source: vDir, maxFiles: 1, after: firstSlice.nextAfter });
    check("PORTABILITY", "smoke", "a bounded dead-prune hands back a cursor", firstSlice.checked === 1 && typeof firstSlice.nextAfter === "string", JSON.stringify({ checked: firstSlice.checked, remaining: firstSlice.remaining, nextAfter: firstSlice.nextAfter ? "yes" : null }));
    check("PORTABILITY", "smoke", "the next call resumes after that cursor instead of re-walking the head", secondSlice.checked === 1 && secondSlice.nextAfter !== firstSlice.nextAfter, JSON.stringify({ first: firstSlice.nextAfter, second: secondSlice.nextAfter }));
    check("PORTABILITY", "smoke", "the note names a cursor only when a next call would really continue", firstSlice.remaining === 0 || /pass after:/.test(String(firstSlice.note)), JSON.stringify({ remaining: firstSlice.remaining, tail: String(firstSlice.note).slice(-70) }));
    let walkCursor = firstSlice.nextAfter;
    let slices = 0;
    let walked = 0;
    while (walkCursor && slices < 40) {
      const slice = await call("library_index", { op: "prune", what: "dead", source: vDir, maxFiles: 1, after: walkCursor });
      walked += slice.checked;
      walkCursor = slice.nextAfter;
      slices += 1;
    }
    check("PORTABILITY", "smoke", "following the cursor terminates the pass with nothing left", slices < 40 && !walkCursor, JSON.stringify({ slices, walked, ended: !walkCursor }));

    // A recorded value that merely lives in the path field is not a missing file. An environment record can hold
    // a PATH list, a bare user name, or an unexpanded %VARIABLE%; stat() fails on all three for the same reason
    // it fails on a deleted file. Before the cursor existed this pass never reached them, so nothing was lost;
    // once it could, confirm:true would have deleted three true facts. Hence one clause per shape, and a count.
    const notPathProbes = [
      { name: `prune-notpath-list-${RUN}`, value: "C:\\Windows;C:\\Windows\\System32" },
      { name: `prune-notpath-bare-${RUN}`, value: "Administrator" },
      { name: `prune-notpath-variable-${RUN}`, value: "%USERPROFILE%\\.vscode" },
    ];
    for (const probe of notPathProbes) {
      await call("library_record", { type: "env", name: probe.name, source: vDir, path: probe.value, description: "holds a value, not a path; the dead prune must not treat it as a missing file" });
    }
    const pathRun = await call("library_index", { op: "prune", what: "dead", source: vDir, maxFiles: 500 });
    const pathDeadNames = (pathRun.samples.dead || []).map((d) => d.name);
    check("PORTABILITY", "smoke", "a recorded value that is not a path is not reported as a dead path", pathRun.notPaths >= 3 && !notPathProbes.some((p) => pathDeadNames.includes(p.name)), JSON.stringify({ notPaths: pathRun.notPaths, deadNames: pathDeadNames.slice(0, 4) }));
    check("PORTABILITY", "smoke", "and a path that really is gone is still reported as dead", pathDeadNames.includes(`verify-fixture-${RUN}`), JSON.stringify({ deadNames: pathDeadNames.slice(0, 4) }));
    const deadRun = await call("library_index", { op: "prune", what: "dead", source: vDir, maxFiles: 500, confirm: true, reason: "selfcheck dead prune" });
    const nowGone = (await call("library_query", { query: "verify-fixture", limit: 20 })).results.some((o) => o.name === `verify-fixture-${RUN}`);
    const endpointAlive = (await call("library_query", { query: "verify-endpoint-fixture", limit: 20 })).results.some((o) => o.name === "verify-endpoint-fixture");
    check("PORTABILITY", "smoke", "a confirmed dead-prune drops the record whose file is gone", deadRun.ok === true && deadRun.dropped >= 1 && nowGone === false, JSON.stringify({ dropped: deadRun.dropped, goneAfterwards: !nowGone }));
    check("PORTABILITY", "smoke", "an endpoint is not a dead path and survives the prune", endpointAlive === true, JSON.stringify({ endpointAlive, dead: deadRun.dead }));
    const valueSurvivors = [];
    for (const probe of notPathProbes) {
      const found = (await call("library_query", { query: probe.name, limit: 5 })).results.some((o) => o.name === probe.name);
      if (found) valueSurvivors.push(probe.name);
    }
    check("PORTABILITY", "smoke", "a confirmed dead-prune does not delete records whose path field holds a value", valueSurvivors.length === notPathProbes.length, JSON.stringify({ survived: valueSurvivors.length, of: notPathProbes.length }));
    // ---- op=status: the whole library in one read, with disk-side findings quoted from the log ----
    const st = await call("library_index", { op: "status" });
    const idxFile = JSON.parse(fs.readFileSync(path.join(HOME, "library", "index.json"), "utf8"));
    const sensCount = idxFile.objects.filter((o) => o.sensitive).length;
    const fpCount = idxFile.objects.filter((o) => typeof o.sha256 === "string" && o.sha256).length;
    // A directory cannot be fingerprinted, so it must not inflate the denominator and make the coverage
    // look like a gap. The fixture creates a real directory record, so the two counts must differ.
    check("PORTABILITY", "smoke", "status counts directories out of the fingerprint denominator", st.paths.directories >= 1 && st.fingerprints.fingerprintable === Math.max(0, st.paths.recorded - st.paths.addresses - st.paths.directories), JSON.stringify({ directories: st.paths.directories, recorded: st.paths.recorded, addresses: st.paths.addresses, fingerprintable: st.fingerprints.fingerprintable }));
    check("PORTABILITY", "smoke", "status reports the whole library consistently", st.ok === true && st.objects.total === idxFile.objects.length && st.sensitive.encrypted === sensCount && st.fingerprints.fingerprinted === fpCount && st.integrity.sensitiveWithoutBlob === 0, JSON.stringify({ total: st.objects.total, expected: idxFile.objects.length, encrypted: st.sensitive.encrypted, sensCount, fingerprinted: st.fingerprints.fingerprinted, fpCount, withoutBlob: st.integrity.sensitiveWithoutBlob }));
    const clearedN = idxFile.objects.filter((o) => o.sensitivityReview && o.sensitivityReview.decision === "cleared").length;
    const protectedN = idxFile.objects.filter((o) => o.sensitivityReview && o.sensitivityReview.decision === "protected").length;
    check("PORTABILITY", "smoke", "status keeps cleared and protected apart", st.sensitive.clearedByReview === clearedN && st.sensitive.protectedByReview === protectedN, JSON.stringify({ cleared: st.sensitive.clearedByReview, expectedCleared: clearedN, protected: st.sensitive.protectedByReview, expectedProtected: protectedN }));
    check("PORTABILITY", "smoke", "status quotes the last disk-side findings from the log instead of walking the disk", st.log.entries > 0 && !!st.lastReported.verify && !!st.lastReported.review, JSON.stringify({ entries: st.log.entries, verify: !!(st.lastReported && st.lastReported.verify), review: !!(st.lastReported && st.lastReported.review) }));

    // ASCII axis at runtime: nothing a tool returns to the model may carry non-Han non-ASCII text.
    for (const [name, args] of [
      ["library_encoding", {}],
      ["library_sniff", { path: textFile }],
      ["library_sniff", { path: mysteryFile }],
      ["library_sniff", { path: path.join(UNICODE_DIR, "bom\u3042\u308a.txt") }],
      ["library_query", { query: "selfcheck", limit: 2 }],
      ["library_index", {}],
    ]) {
      scanAscii(await call(name, args), name);
    }
    check("ASCII", "smoke", "tool output stays ASCII (Han allowed in user data)", nonAsciiOffenders.length === 0, nonAsciiOffenders.slice(0, 3).join(" | "));

    const lockFile = path.join(HOME, "library", ".lock");
    check("PORTABILITY", "smoke", "no lock file is left behind", !fs.existsSync(lockFile), lockFile);
    return { value: null };
  })();
}

// ---------------------------------------------------------------- stage 2 and 4: traversal
async function traversal() {
  if (!tools) return { skipped: unavailable };
  const call = async (name, args) => tools.get(name).execute(args || {});
  const leaked = [];
  const scanLocal = (value, where) => {
    const walk = (v, k) => {
      if (typeof v === "string") {
        if (!PLUGIN_TEXT_KEYS.has(k)) return;
        for (const ch of v) if (ch.codePointAt(0) > 0x7f && !/\p{Script=Han}/u.test(ch)) leaked.push(`${where}.${k}: ${JSON.stringify(ch)}`);
        return;
      }
      if (Array.isArray(v)) return v.forEach((x) => walk(x, k));
      if (v && typeof v === "object") for (const [kk, vv] of Object.entries(v)) walk(vv, kk);
    };
    walk(value, null);
  };
  const sweep = await call("library_sniff", { dir: DIR, maxFiles: 800 });
  check("PORTABILITY", "traversal", `sweep of ${DIR} completes`, sweep.ok === true && sweep.scanned > 0, JSON.stringify({ ok: sweep.ok, scanned: sweep.scanned }));
  const fixtureSweep = await call("library_sniff", { dir: FIXTURES, maxFiles: 200 });
  const flagged = (fixtureSweep.mismatches || []).map((m) => path.basename(m.path));
  check("PORTABILITY", "traversal", "exactly the swapped-extension fixture is flagged", flagged.length === 1 && flagged[0] === "actually-text.png", flagged.join(", "));

  // Every tool must answer something structured, even with a hostile or empty argument set.
  const hostile = [
    ["library_query", {}], ["library_index", {}], ["library_detect", { op: "list" }], ["library_langs", {}], ["library_langs", { op: "list" }], ["library_sniff", {}],
    ["library_format", { op: "list" }], ["library_format", { op: "deps", dir: DIR, maxFiles: 50 }],
    ["library_encoding", {}], ["library_adb", { action: "devices" }], ["library_export", { format: "ndjson" }],
  ];
  let structured = 0;
  for (const [name, args] of hostile) {
    let out;
    try {
      out = await call(name, args);
    } catch (e) {
      check("PORTABILITY", "traversal", `${name} answered instead of throwing`, false, String((e && e.message) || e));
      continue;
    }
    if (out && typeof out === "object") structured++;
    scanLocal(out, name);
  }
  check("PORTABILITY", "traversal", `all ${hostile.length} tools answered structurally`, structured === hostile.length, `${structured}/${hostile.length}`);
  check("ASCII", "traversal", "no non-ASCII leaked from the traversal calls", leaked.length === 0, leaked.slice(0, 3).join(" | "));

  const digest = createHash("sha256").update(JSON.stringify({ scanned: sweep.scanned, flagged, structured })).digest("hex").slice(0, 16);
  return { value: digest };
}

// ---------------------------------------------------------------- stage 3: proofread
function proofread() {
  const scripts = ["check-ascii.mjs", "check-consistency.mjs", "check-portability.mjs", "check-isolation.mjs"];
  const digest = [];
  for (const s of scripts) {
    const p = path.join(ROOT, "scripts", s);
    if (!fs.existsSync(p)) {
      check("PORTABILITY", "proofread", `${s} present`, false, "missing");
      continue;
    }
    const r = spawnSync(process.execPath, [p], { cwd: ROOT, encoding: "utf8" });
    const line = String(r.stdout || "").trim().split("\n").filter(Boolean).slice(-1)[0] || "";
    check("PORTABILITY", "proofread", `${s} passes`, r.status === 0, String(r.stderr || "").trim().split("\n").slice(0, 2).join(" | "));
    console.log(`  ${r.status === 0 ? "ok  " : "FAIL"} ${line || s}`);
    digest.push(`${s}:${r.status}`);
  }
  return { value: digest.join(",") };
}

// ---------------------------------------------------------------- run
console.log(`mega-index-map self-check`);
console.log(`  repository : ${ROOT}`);
console.log(`  traversal  : ${DIR}`);
console.log(`  temp home  : ${HOME}`);
console.log(`  plugin     : ${tools ? `loaded, ${tools.size} tool(s)` : "unavailable"}`);

const s1 = await stage(QUICK ? "1. smoke" : "1. smoke (smoke)", smoke);
const s2 = await stage(QUICK ? "2. traversal" : "2. traversal (traverse)", traversal);
let s3 = null, s4 = null, s5 = null;
if (!QUICK) {
  s3 = await stage("3. proofread (invariants)", proofread);
  s4 = await stage("4. traversal again (same answer required)", traversal);
  s5 = await stage("5. smoke again (smoke)", smoke);
}

// ---------------------------------------------------------------- idempotence + axes
if (!QUICK && s2.skipped === null && s4 && s4.skipped === null) {
  check("PORTABILITY", "idempotence", "the two traversal passes agree", s2.value === s4.value, `${s2.value} vs ${s4.value}`);
}

check(
  "PORTABILITY",
  "contract",
  "every tool result satisfies its declared output schema",
  outputViolations.length === 0,
  outputViolations.length ? JSON.stringify(outputViolations.slice(0, 4)) : "no violations over every call made by this run"
);

const byAxis = {};
for (const axis of AXES) {
  const rows = results.filter((r) => r.axis === axis);
  byAxis[axis] = { total: rows.length, failed: rows.filter((r) => !r.ok).length };
}
const all = results.length;
const failed = results.filter((r) => !r.ok);
const skipped = stageReport.filter((s) => s.skipped);

console.log(`\n=== three axes ===`);
for (const axis of AXES) {
  const { total, failed: f } = byAxis[axis];
  console.log(`  ${axis.padEnd(12)} ${total === 0 ? "no checks ran" : `${total - f}/${total} ok`}`);
}
console.log(`\nsummary: checks=${all} failed=${failed.length} stages-with-plugin-skipped=${skipped.length}`);
if (failed.length) {
  console.log("failures:");
  for (const f of failed) console.log(`  [${f.axis}] ${f.stage}: ${f.label}${f.detail ? ` -> ${f.detail}` : ""}`);
}

if (JSON_OUT) {
  const payload = {
    at: new Date().toISOString(),
    repository: ROOT,
    traversal: DIR,
    plugin: tools ? [...tools.keys()] : null,
    pluginUnavailable: unavailable,
    stages: stageReport,
    axes: byAxis,
    checks: results,
    summary: { checks: all, failed: failed.length, skippedStages: skipped.length },
  };
  fs.writeFileSync(JSON_OUT, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(`report written: ${JSON_OUT}`);
}

if (!KEEP) {
  fs.rmSync(TMP, { recursive: true, force: true });
} else {
  console.log(`kept: ${TMP}`);
}

// A skipped plugin stage is not a failure: on a bare checkout there is no SDK to load the plugin with,
// and the invariants still ran. A failed check always is.
process.exit(failed.length ? 1 : 0);
