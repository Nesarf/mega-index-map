# mega-index-map

<p align="center">
  <img src="docs/social-preview.webp" alt="A 2:1 poster fusing Constructivism, Pop Art and Dada: Mim at three scales among radial red wedges, a cracked white disc, halftone dot fields, flat colour blocks and torn paper" width="640">
</p>

*Mim, this project's mascot: one character at three scales, on a single poster.*

> Chinese documentation: [README.zh-CN.md](README.zh-CN.md)

A cross-workspace Library for DeepSeek Harness. Agents record the objects they meet - files, tools,
environments, knowledge, work records - into `$DSH_HOME/library`, so any conversation can index,
search and reuse them.

Every tool says when it is the cheaper answer, because that is what decides whether an agent asks the
Library or walks the filesystem: `library_query` before researching something again, `library_detect`
before looking for a tool or runtime, `library_sniff` before opening a file to guess its type, and
`library_index op=audit` before walking a directory to see what is in it. For a host that still reaches
for the disk, `injectPrompt: true` (plugin config) prepends a short notice to each session's first user
message - replace its wording wholesale with `$DSH_HOME/mega-index-prompt.md`.

## Install

```powershell
# first install
dsh plugin --profile web add github:Nesarf/mega-index-map
# upgrade an installed copy - `add` would report "resolution step is skipped" and leave the
# lockfile on the old commit, so an upgrade needs `update` by package name
dsh plugin --profile web update mega-index-map
```

## Tools

- `library_record` - record an object (change detection routes verify/confirm; a change to the immutable
  class is refused until the user decides, and is then recorded with `confirm: true` and a `reason`, which
  the log keeps as `record-confirm`)
- `library_index` - four jobs on the index: `op=rebuild` (default) dedupes/sorts and reports conflicts;
  `op=audit dir=<path>` reconciles a directory with the Library read-only, both directions - entries on
  disk with no record, and records whose path no longer exists (recorded is not the same as addressable);
  `op=index dir=<path> confirm=true` registers the missing entries, bounded by depth and an entry
  ceiling, with the sensitive-content rule applied (a file also gets a sha256 while we are standing on it).
  `op=verify` checks identity rather than existence: for every record that points at a regular file it
  recomputes the fingerprint and reports unchanged / changed / gone / never fingerprinted / unreadable -
  `gone` and `unreadable` stay separate findings, because a locked file is not a missing one. Read-only
  unless `confirm=true`, which also records the observed sha256 (how a baseline is established or
  refreshed); bounded by `maxFiles` and a time budget, with `after=<id>` as a cursor so a large library
  walks in slices. Every reply also carries `candidates` and a `cost` block: what this call moved, which
  bound stopped it (`maxFiles`, the clock, or the end of the walk), and how many more calls the rest would
  take at that rate - so the size of the job arrives before the work rather than after it. `rounds` is
  derived from what the call actually moved rather than from `maxFiles`, because a pass stopped by the clock
  moves fewer records per call than one that filled the cap. Above `maxHashBytes` (default 16 MiB) a file is hashed by size plus a head and a tail
  slice, and the result says `partial: true` rather than passing itself off as a full digest.
  `op=prune confirm=true` drops derived rows that no longer qualify - mined format leads seen fewer
  than `keepHits` times - so a rule tightened later can be applied to what is already recorded. A drive root is refused: an indexer that walks a whole
  disk is the scan this Library exists to replace
- `library_query` - search by keyword/type/tags, cursor pagination. A multi-word query is matched term by term and ranked by how many terms each object covers, so several words narrow results instead of requiring that exact phrase; a single word behaves as a plain substring search.
- `library_detect` - scan and register this machine's tools/environments. The built-in seed is
  machine-neutral: a bare command name is resolved from `PATH`, and a location is written in its owner's
  own words (`%ProgramFiles%`, `%GOROOT%`, `%ANDROID_HOME%`, `~`, `${HOME}`), with the newest installed
  build derived from disk where a location rotates with its version. A tool kept somewhere of your own
  goes into the per-install candidate pack with `add`, and `propose` suggests entries from a directory.
  A path that does not exist is skipped, and each existing result carries `declared`: what the file
  itself states about itself (product/version/vendor, read from its own version resource, statically -
  the tool is never executed)
- `library_langs` - which languages this machine can actually build in, and which piece of each is
  missing. The unit is a language and the rows are its toolchain roles (compiler, interpreter, runtime,
  build, package, formatter, linter, LSP, test), because a compiler with no build system is not a
  toolchain and a language server on its own is installed far enough to confuse a search and not far
  enough to build with. 105 languages are catalogued; `op=scan` resolves the essential roles
  against `PATH` and answers ready / partial / absent - a `partial` row is the useful one, because it
  says "gradle is here but the Groovy runtime is not". `op=list` shows the catalogue without touching the
  disk, `language=<id>` narrows to one, `only=all` includes the absent. Nothing is executed: a version
  appears only where the file name already carries one, and the whole answer costs one directory listing
  per `PATH` folder because the names are indexed once instead of stat'ed per candidate. Call it before
  choosing a language: it exists because an agent that knows JavaScript writes JavaScript everywhere, not
  because it decided to, but because it never asked what else is here
- `library_sniff` - identify a file by its header bytes (108 signatures), independent of extension
- `library_format` - extend this machine's format library: `list` `scan` `learn` `add` `remove` `deps` `draft` `report` `deliver` `unseal`
- `library_decrypt` - read back an isolated sensitive object on request
- `library_export` - export to JSON/NDJSON
- `library_encoding` - report the host encoding and how to switch to UTF-8
- `library_adb` - developer-side Android device operations over ADB
- `library_sessions` - read this machine's own DSH sessions, and any exported session-log ZIP archive
  (DSH's archive format: `session*.jsonl` at the root, `subagents/<id>/...`, attachments under `media/`
  and `files/`). `op=list` enumerates sessions and archive members without reading transcripts;
  `op=read` returns a structural summary, and the message text only with `content: true`; `op=tail`
  decodes just the last frames; `op=search` scans frames for a phrase and returns snippets; `op=record`
  writes a session into the Library as a `log`; `op=bootstrap` runs the first-run pass described below;
  `op=status` reports it. Sessions are stored as one zstd frame per record, so
  frames are located by the zstd magic and decoded one at a time - a torn tail is counted, never guessed.
  Timestamps are UTC ISO-8601, and every response also carries `timezone` - the host's UTC offset,
  its zone name and the current local time - so a report can be read on a local clock without guessing.
  Local reads only: nothing is uploaded, no file is modified
- `library_project` - the project index, at three levels, each named `PROJECT INDEX-L<level>-<subject>`.
  Level 1 (`L1-<project>`) is the dependency map of one source tree: `op=map` reports files, lines, edges,
  tests and the most depended-on files; `op=affects file=<path>` names every file and test that
  transitively imports the given one; `op=plan` reads `design/PLAN.json` (the goal network) and reports
  every broken record. Level 2 (`L2-<workspace>`) is `op=workspace`: every project one workspace answers
  for, with goal counts, file and byte sizes, and what does not line up - a declared project that is not
  on disk, a directory that looks like a project but carries no plan. Level 3 (`L3-DSH`) is `op=global`:
  every workspace this host has run in, read from the session store rather than from a hand-kept document,
  with projects that belong to no workspace reported separately. Levels 2 and 3 read plans and count files
  without opening them - 1.8 s for the six projects on this machine, against 41 s with `deep`, because one
  of them is 7711 files. Language rules are data (js/ts, c/cpp, hmoca/hmyr, py, rs, go); a dependency is
  not only an `import` statement - a string path handed to a loader counts too, so hmoca's own import
  statement and a call like `loadUnit("./x.hmoca")` both become edges, and a source pulled in by either
  spelling stops disappearing from the map. A project map is made of six sections - structure, units,
  status, plan, environment and conventions - and `templates/` ships starting skeletons for each (minimal,
  capability, migration, spec, plus the unified map and the per-section files), every one judged by the
  regression suite. The conventions section is the one that carries what a project knows and never wrote
  down: each entry names the files that make it true, and `op=plan` checks each path against the disk.
  Any level can be written to disk with `write=true`, as `<label>.json`, because an index nobody can find
  is not an index: level 1 goes in the project root, level 2 in the workspace root, level 3 in the host
  home. Every other reading stays read-only, and the reply names the file it wrote. An index is a reading
  of one machine at one moment - absolute paths, the tools found there, the outbound references the tree
  reaches for - so it is gitignored and never pushed; what goes in the repository is `OPB.md`, the
  overview of what the project is and what it is meant to become. The order is fixed: a complete
  level-1 index first (`op=map write=true`), the overview second, because an OPB composed without one
  describes the project someone remembers rather than the one on disk. `op=opb` writes the starting page
  and refuses while the index is absent or plan-only. The page it writes carries one machine-written line,
  a fingerprint of the plan's shape, and every later `op=opb` compares it with the plan on disk: `match`,
  `drift` (the plan moved and the page was not rewritten), `unrecorded` (an older or hand-written page with
  no line to compare), or `unknown` (the caller did not pass the plan). It was a timestamp comparison
  first, and that never converged - the page lives inside the project it describes, so every edit to it
  moved the index's numbers and the index stayed newer for ever. A fingerprint of the goals changes when a
  goal is added and at no other time, which is the question worth asking.

### First run: mine the history before claiming to be installed

On its first start the plugin reads every session it can find and mines what a Library actually indexes -
tools that resolve on this machine, paths that exist, local endpoints, environment variables that are set,
and file formats this library does not know yet. Everything else in a conversation is dropped: a
246-session store (measured: 523 MB compressed, 1,509 MB decompressed, 1,478,647 records, read in 70.8 s)
leaves verified facts rather than a transcript archive: measured here, 253 sessions and 1,484,547 records
yielded 11,253 rows in about 49 minutes.
A format lead has to be seen at least twice to be recorded at all: in 1.5 million records an extension
mentioned once is usually a hash or a token, while a format that matters recurs. Mined rows carry
`source: session-mining` with a name derived from the fact itself, so a later pass replaces them instead
of piling up.

`bootstrap` decides how it runs: `blocking` (default - this Library registers its tools only after the
pass finishes), `gate` (it starts in the background and `op=status` reports it), or `off` (only an
explicit `op=bootstrap` runs it). `bootstrapBudgetMs` (default 300000) stops a pass cleanly, so a very
long history finishes over several starts instead of holding the host open, and it resumes where it
stopped. Every step is appended to `$DSH_HOME/library/bootstrap-progress.jsonl` with the current state in
`bootstrap-state.json` - one line per session, naming the file being read - so progress is visible while
it happens rather than only at the end.

### What a sensitive record can and cannot do

The sensitive-content rule is deliberate, and it is worth knowing exactly what it buys, because a record
about a *security tool* (a virus scanner, a signature rule set, a password vault, an encrypted-volume tool)
trips it for the plainest of reasons: the words that describe the domain are the words the patterns look
for. Such an object is stored encrypt-isolated, and it exposes only

```text
{ id, type, name, source, sensitive: true, createdAt, __content }
```

Everything else - `path`, `description`, `summary`, `tags` - is inside the encrypted blob. Three
consequences follow, and none of them is a fault:

- **It is findable by what it is called, not by what it says.** `library_query` can match the name and the
  source; a keyword that only appeared in its summary or tags will not find it.
- **`op=verify` skips it**, because its `path` lives in the blob and there is nothing to fingerprint. A
  report of `unchanged: 0` therefore does not cover sensitive records.
- **The body is one explicit step away**: `library_decrypt id=<id>` returns it, `library_export` keeps it
  encrypted on the way out, and every manual decrypt is written to the append-only log.

Rewording a description to slip past the patterns is not a workaround this plugin offers: it would evade a
deliberate boundary to gain readability and leave the record vaguer than it started. The honest route is
`library_index op=review`: with an id, a decision (`clear` or `revoke`) and a reason it either makes one
encrypted body readable or puts the rule back - per object, never by name or pattern, always written to the
append-only log, and a cleared object carries the review that let it through. `op=review` with no id lists
every object that carries one. Use it for records **about software** (a scanner, a rule set, a password
vault: the words that describe the domain are the words the patterns look for), never for the material
itself - a sample, a key or a credential path stays encrypted.

One more thing about samples, because it is easy to get backwards: **the Library seals references, never
material**. Encrypting a record about a quarantined sample hides *where the sample is and what it is
called*; it does not touch the file, which stays exactly where it is (this plugin only ever writes inside
`$DSH_HOME`). Software that learns from a corpus reads the corpus from disk, not from this index. What
makes that workable is keeping the two surrounding layers readable: the **directory records** that say
where a corpus lives, and the **tooling** that fetches, stores and scans it. Seal the individual items,
keep the anchors and the code visible, and a detector under development can still find everything it
needs - through the filesystem, which is where it was always going to read them from. The rule also
considers a record's `path` when deciding what is sensitive, so a sample named after its own hash is caught
by where it lives rather than by a word in its name.

Changing that rule is worth checking rather than assuming, because a rule that can see a path (or any new
rule) can make records written long ago look sensitive in hindsight. `library_index op=review what=candidates`
is read-only: it lists the readable records the current patterns would seal, with the pattern that matched
each one. Run it after touching the patterns. It is how a rule meant to catch quarantined samples turned out
never to match anything, and how the records that predate the rule seeing a path were found - forty of them,
of which three were credential stores and thirty-seven were a toolchain that merely mentions credentials.

The list has two halves, and both are read-only. `op=review what=candidates` answers what the current
patterns would seal among the records that are readable right now; `op=review what=sealed` answers the
converse - which encrypted records carry no review marker, meaning a pattern sealed them and nobody has
judged them. The second list is where the noise hides (a Windows component, an npm package that merely
mentions credentials, a login icon), and it is equally where a record that really *is* material should be
confirmed rather than assumed. Clearing a record takes it off that list and onto the review record; leaving
it alone is also a decision, and the list is what makes the difference visible.




## What changed in 0.4.3

- `library_project`'s hmoca/hmyr rule learns the second way this language loads a source: the import
  statement is a dependency edge exactly like `loadUnit("./x.hmoca")` is. Both spellings show up in
  `op=map` now.
- The js/ts rule learns two more shapes it used to miss.
- `op=affects` no longer fails its own output schema.
- The ASCII invariant is green again after an edit slipped a non-ASCII character into the text.

0.4.2 was the release that documented the map itself: `library_project` plus the "point the map at the
test that matters" habit.

## Notes

- The library lives at `$DSH_HOME/library` (default `~/.dsh/library`). Additions learned on this
  machine live beside it and never override the built-in tables.
- Work stays local: the plugin performs no network I/O and transmits nothing on its own.
- `library_index op=status` is the whole-library view in one read: object counts by type and source, how
  many records are encrypted and how many were cleared by a review, fingerprint coverage over the paths
  that can be fingerprinted, addresses versus paths, internal consistency (duplicate keys, missing fields,
  a sensitive flag without a blob), and the last disk-side findings quoted from the append-only log with
  their timestamps - so seeing the whole library never means walking the disk again.
- The same op answers "how big can this get" with a division rather than an opinion. `capacity` reports the
  heap ceiling this process actually has, the measured cost per record (about 1106 bytes of V8 heap once
  parsed, 492 bytes on disk), how many records that fits, and how many are here now. The ceiling belongs to
  whoever launched the harness - 4.19 GiB by default, 16.19 GiB with `--max-old-space-size=16384` - so the
  block names the flag instead of pretending the limit is the plugin's to raise.
- Measured cost on two libraries, because one number would hide the shape. A small one - 11,649 objects,
  6.0 MB index: a query takes about 51 ms, recording one object 156 ms (it rewrites the index), a rebuild
  124 ms, and a status read 10 ms. At 5,000 objects the same three were 13 / 19 / 26 ms with a 2.3 MB index.
  And this machine's real one - 1,654,974 objects, 813 MB across 13 shards: a process pays the parse once,
  5.1 s, and every read after that costs thirteen stats instead - `op=status` measured 7.5 s cold against
  1.7 s warm, where the 1.7 s that remains is that op's own linear walk rather than the load. The cache is
  keyed by the mtime and size of each file and stores nothing when the two stamps disagree, so a write from
  another process is never hidden behind it; writers bypass it entirely.
  A save on that library writes only the segments whose records changed: the manifest keeps a sha256 per
  segment, taken over the records alone, so writing one record rewrote one segment instead of thirteen and
  a save measured 4.2 s against 20.4 s for the first one after the change, which had no baseline to compare
  against yet. The read half is untouched - a writer still parses every segment, because a cached copy taken
  before the mutator ran could be one another process has already moved past.
  Back up or migrate with `library_export`. Those figures have a guard rail now: `npm run bench` measures the
  same four operations against a throwaway library, and `npm run bench:check` compares them with a
  committed baseline, allowing a wide multiple on purpose (this machine is shared, and the point is to catch
  an order-of-magnitude change rather than timing noise). It is not part of `npm run check` - a timed
  measurement in the invariant chain would make the invariants slow and flaky.
- Concurrent writers are serialised through a lock file: a lock whose owner died is taken over, and
  a busy one is waited for for up to two seconds before the write proceeds and says so in the log.
- This package and the sibling cross-harness build are read-only with respect to each other; nothing
  here writes outside `$DSH_HOME`, the OS temp directory or a path the caller passed in, and
  `scripts/check-isolation.mjs` enforces both directions (see [ISOLATION.md](ISOLATION.md)).
- Three things are held invariant and checked on every push: English/ASCII-only output,
  Windows/macOS/Linux portability, and UTF-8-safe handling of multi-language text.
  `npm run check` runs all of it (ASCII, consistency, portability, isolation, regressions, and the type
  check described next), and
  `npm run selfcheck` runs the five-stage pass - smoke, traversal, proofread, traversal, smoke - keeping
  those three axes in view and reporting them per axis.
- The sources are type-checked as JavaScript, not converted to it: `tsconfig.json` turns on `checkJs`
  with `noEmit`, so `npm run types` reads `lib/*.js` and `scripts/*.mjs` and writes no artifact at all.
  TypeScript and `@types/node` are devDependencies; the package itself keeps zero runtime dependencies
  and no build step, so the file the host loads is still the file in this repository. On a clone with
  nothing installed this check reports that it skipped instead of passing - the `types` CI job runs
  `npm ci` first, which is what makes it a real gate on a pull request rather than an absent one.
- MIT License. See [LICENSE](LICENSE).

## Mim, and what is not MIT

**Mim** is this project's mascot. The character art was generated by the repository author and belongs to
them - it is not part of the MIT grant that covers the code. The poster above was generated on that machine
with Qwen-Image (Aliyun Bailian) from the project's own character sheet, and the same sheet prints at
`docs/mim.png` and `docs/mim-chibi.webp`. `docs/mim.webp` is the full-body art,
`docs/mim-icon.webp` the square icon crop, and the chibi above is the Q-version used for announcements.

## Signed releases

Signed releases carry a PKCS#7 signature, a hash file and the public certificate; [docs/verification.md](docs/verification.md)
says how to check one, and what the signature does and does not prove.
[docs/releasing.md](docs/releasing.md) is the maintainer's side of it: how a release is cut, and what CI does
with the push.
