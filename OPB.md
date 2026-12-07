# mega-index-map - OPB

Overview of the Project and Blueprints. One page, read before the index.

## What this is

A DeepSeek Harness plugin that answers two questions before an agent starts looking: what is already known
about this machine, and what is this project made of. It keeps a cross-workspace Library of files, tools,
environments, formats, knowledge and work records, and a project index at three levels - one project, one
workspace, and every workspace the host has run in. It exists to replace two habits: walking the disk for
something that was recorded twenty sessions ago, and reading a codebase from the top because the map that
would have said where to start is not there.

## Blueprints

Three layers, each answering a different question, each named `PROJECT INDEX-L<level>-<subject>`.

- **Level 1** - one project. What it is made of (files, lines, the dependency graph, what the graph did not
  reach), what it is for (the goal network in `design/PLAN.json`), and what shape it is in (blank, thin,
  developing, tracked). Acceptance: an incoming session reads it and can start working without a survey
  phase.
- **Level 2** - one workspace. Which projects it answers for, how each one is doing, and where the record
  and the disk disagree. Acceptance: the index is accurate enough to be trusted without re-listing the
  directories, and it carries enough about size to make resource decisions.

  A workspace does not have to contain its projects, and on this machine it does not: each project sits in
  its own directory at the drive root, while the workspace directories hold session debris and nothing
  else. So a level-2 list is built from two sources - the projects declared for it and the ones found under
  it - and a project that belongs to no workspace is carried separately at level 3 rather than left off the
  map. An empty project list under a workspace path is therefore a fact about that path, not a failure of
  the reading; the six projects here are all of that kind.
- **Level 3** - the whole host. Every workspace, taken from the session store rather than from a
  hand-kept document, with the projects that belong to no workspace reported separately. Acceptance: it
  stays current without anyone maintaining it, and it interoperates with the rest of the Library rather
  than being a second copy of it.

An index says what a project is made of; the OPB says what the project is for. The order is fixed and
enforced: a complete level-1 index first (`op=map write=true`), this overview second. An OPB composed
without one describes the project someone remembers rather than the one on disk, and it drifts from the
first commit - so `op=opb` refuses while the index is absent or plan-only, which is the one part of this
blueprint that is a gate rather than a description.

**Why this file is in the repository and the index is not.** An index is a reading of one machine at one
moment: it carries absolute paths, the tool locations found on that machine, and the outbound references
the tree reaches for. Committing it would write one person's disk layout into the repository and make
every clone look like it had that layout. The OPB carries none of that - it says what the project is and
what it is meant to become - so it is the part that can be reviewed, diffed and pushed. The two are
needed together and live in different places on purpose: the index on disk where it is true, the overview
in git where it is shared.

The rendered map now leads with what can be started. Its panel lists the goals that are unblocked - not
done, and every goal they were waiting for finished - and each row dims the blocks the goal does not touch
while outlining the ones it does, so "what is next" and "where is that in the tree" are one click apart.
The 3D view itself still draws regions rather than goals: a goal is a span of files rather than a place,
and the panel is where that reads clearly.

Each of the three levels has a page. Level 1 is the drawing above. Levels 2 and 3 render as cards instead,
because their question is which projects exist and what shape each one is in: files and bytes, a bar of
goal states, whether the level-1 index and the overview are complete, and a table naming what the record
and the disk disagree about. Level 3 also says when a workspace path is a link to another one, because
that is how the same projects end up listed twice.

**The plan file is not going to retire, and the reason is worth writing down.** It nearly did: every field
it carries looked either measurable or intent, the measurable half belonged to the index and the intent
half to this page. Two of the three steps were done - the `## Conventions` section is written below, and the
index was extended until it held a goal's files, its judges, its ordering and its statuses against the
disk - and then the third step was measured instead of assumed, and it does not hold.

The index cannot be called complete without a goal network, and a goal network is not a measurement. Which
files belong to one piece of work, and in what order two pieces come, is a decision a person made and wrote
down. Delete the plan and the index loses the half of itself that answers "what is this for": it would
still report every file, every line and every edge, and no longer know why any of it exists. So the split
follows what each side can honestly carry, not which file is newer:

| PLAN.json | where it lives |
| --- | --- |
| `title` | here, as prose |
| `status` | here, as the honest paragraph; the index measures what the code contains |
| `files` | the index - existence and dependency edges, measured |
| `after` | here, as stated order; the index holds that order against the statuses and reports a cycle or a done goal behind an unfinished one |
| `verifiedBy` | here, as the suites; the index checks that each named file exists and can reach the goal |
| `sections` | this page's own sections |
| `conventions` | the section below |

What moved is the knowledge, not the file. The conventions below are the ones an incoming session cannot
derive, and they now live where a reader starts rather than in a file that reader has to find first.

## Where it stands

Version 0.7.0. The Library, the three index levels, the self-extending format library and session mining
are all working. `npm run check` passes seven gates; `npm run selfcheck` reports 312 checks with none failed;
CI runs both on every push.

New in this version: a project's declared language combination is rated on five dimensions - three that add,
two that subtract at 1.5x against them - and the band is carried into this file and onto the level-2 and
level-3 cards. A dimension the reading could not verify says so instead of scoring zero. `lib/index.js` is
no longer the whole plugin: the paths layer, the signature table, the language catalogue, the identity
reader, the silent runner and the encoding probe are modules of their own, and the proofreading scripts now
read the whole `lib/` rather than the file the code used to live in - a check aimed at a file that has been
split reports success over an empty match.

Known state worth carrying forward: the plugin module is loaded once by the host, so an edit to
`lib/index.js` is not visible to the session that made it - a restart is required, and that is the user's
action. Levels 2 and 3 are cheap because they read plans and count files; the full reading sits behind
`deep` and costs about twenty times more.

A read of the library now costs its parse once per process rather than once per call. The real one is
1,654,974 records across 813 MB in thirteen shards: 5.1 s to parse, and afterwards thirteen stat calls,
which took `op=status` from 7.5 s cold to 1.7 s warm. Nothing is stored when the stamp taken before the
read and the one taken after it disagree, so a write that lands mid-read is never cached as current, and
the regression suite checks both directions - a write through the tool, and one pushed straight into the
library file the way another process makes it. `op=verify` quotes the job before doing it: every reply
carries `candidates` and a `cost` block naming the bound that stopped the pass and how many more calls the
rest would take at that rate. The three rendered levels now reach each other, and the drawing puts the plan
on the code rather than beside it - a flag per goal on the heaviest block it owns, an arc per `after` edge,
and the heaviest blocks opened into their children up to `--detail`.

A save on that same library writes only what moved. The manifest keeps a digest per segment, taken over the
records and not over the timestamp, so writing one record rewrote one segment instead of thirteen: 4.2 s
against 20.4 s for the first save after the change, which still had no baseline to compare against. Reading
is unchanged - a writer still parses every segment, because a copy cached before the mutation ran could
predate a change another process made. And "how much more fits" is answered as a division rather than an
estimate: `op=status` reports the heap ceiling this process actually has, the measured cost of one record,
how many that holds and how many are here now, plus the launch flag that would raise the ceiling, since the
plugin cannot raise its own.

The overview you are reading is checked against the plan rather than trusted. It carries one
machine-written line naming a fingerprint of the goals the plan held when the page was written, and
`op=opb` reports `match`, `drift` or `unrecorded` against the plan on disk. That line is deliberately not
a timestamp: the overview lives inside the project it describes, so editing it moves the index's numbers
and a timestamp comparison never converges - the first version of this check did exactly that and was
removed. Editing the line by hand without writing the sentences a new goal deserves is the drift it
exists to catch, which is why the tool reports a mismatch and never repairs it: a repair would erase the
only evidence that something was added and nothing was said about it.

A second engine was measured and not built. What is left after the cache is a linear walk over records
already in memory, and a C or Go pass would move that walk out of the process rather than shorten it, at the
cost of the one property this plugin is shaped around: no build step, no dependency, the host imports one
file. The number that would reopen it is written down rather than remembered - a record count past five
million, or any read-only tool still over three seconds with the cache warm. SQLite is the same decision at
a different scale: `node:sqlite` is present on this machine, and adopting it would replace the write path,
the shard layout, the fingerprint table and the encrypted blobs at once.

The plan is held against itself as well as against the disk. `after` declares which goal comes first and
`status` declares what is finished, and the two can contradict each other in a way no file settles: a
cycle, where neither of two goals can be first, and a goal marked done while the one it waited for is not.
Both are reported under `conflicts`, which sits beside `missing` (a path the plan names is gone) and
`unverified` (a path is there and does not do what the plan says). The first two ask for a change to the
code and the third for a change to the plan, so they are never merged into one list. Measured on the six
plans on this machine: no conflicts.

**Language composition.** The measured shape is one language: 13,129 source lines of JavaScript, which is
everything this project counts as source. The plan declares no `languagePlan` block, so the assessment
reports `agreement.state` of `undeclared` - a fact kept separate from `drift` on purpose, because a decision
nobody wrote down and a decision the code has outgrown are different things to act on.

The reason it is one language is the one constraint that cannot move: a DSH plugin is whatever `main` points
at, and the host imports that file itself. Everything above the storage layer is a contract with the host and
stays JavaScript. Below that line - walking, hashing, magic matching - nothing is a contract, and that is
where a second language would go if a measurement ever justified carrying the build for it.

## Conventions

The facts this project knows and never wrote down anywhere else. Each one has been paid for at least once.

- **Zero runtime dependencies, no build step.** `dependencies` stays empty, `main` points at
  `lib/index.js` itself, and `npm run build` only prints that there is nothing to build. TypeScript and
  `@types/node` are devDependencies and `tsconfig.json` sets `noEmit`, so type checking never produces an
  artifact.
- **Two suites, two questions.** `npm run check` is seven repo-level gates over the sources;
  `npm run selfcheck` is the five-stage pass over the live tool surface. A change to `lib/index.js` is
  unfinished until both have run - check will not notice a tool that answers wrongly, selfcheck will not
  notice documentation that drifted.
- **The gates scan text, not syntax.** They are regex passes, not a parser. Rewriting a declaration as an
  arrow function makes a check pass by making it find nothing, so the count each gate prints is the thing
  to read rather than the word OK.
- **`design/PLAN.json` is hand-kept.** Plain LF, ASCII, no trailing commas. Edit it as one literal slice;
  parsing and writing it back with `JSON.stringify` reformats the whole document and the diff stops being
  the change.
- **A `lib/index.js` change needs a host restart.** The running host keeps the module it already imported,
  so the session that made the edit cannot see it. Touching `cordis.patch.yml` only redraws the patch
  layer, and restarting is the user's action, never the agent's.
- **The type check is deliberately non-strict, and strict is separate work.** `strict:false` reports zero
  errors across lib and scripts today; flipping it on for lib alone measured 583 errors, most of them
  null-versus-undefined plumbing rather than wrong behaviour. Strictness rises file by file.
- **The three levels cost differently.** Levels 2 and 3 read a plan and count files and bytes without
  opening one - 1.8 s for six projects here. The full graph reading is 41 s, and it sits behind `deep`
  for the caller who asked on purpose.
- **Three kinds of broken record, three lists, never merged.** `missing` is a path that is gone,
  `unverified` is a path that exists and does not do what the plan says, `conflicts` is the plan
  contradicting itself. The first two ask for a change to the code, the third for a change to the plan.
- **The index is not one of the files it counts.** All three walks skip the name `writeIndex` produces,
  because the file lives inside the directory it describes and would otherwise carry its own size into
  every reading.
- **The language assessment has two halves, and the index carries both.** What the lines say is measured
  (`languagePlan.suggested`), what someone wrote in `design/PLAN.json` is declared
  (`languagePlan.declared`), and `languagePlan.agreement` states whether they still describe the same
  project. A plan declaring Rust over a tree that is all Python is `drift`; a plan with no block at all is
  `undeclared`; neither is ever collapsed into "fine".

## How it is judged

- `npm run check` - seven repo-level gates: English/ASCII invariant, documentation-versus-code consistency,
  portability, sibling isolation, the regression suite, the renderer check, and the type check. All seven
  must pass before a commit is finished.
- `npm run selfcheck` - the five-stage pass over the live tool surface (smoke, traversal, proofread,
  traversal, smoke), reporting 312 checks on three axes.
- `npm run types` - `checkJs` with `noEmit`; the sources are checked as JavaScript and never compiled.
- CI: `invariant` runs the two dependency-free gates on a bare clone, `types` installs the devDependencies
  and runs the type check. Both must be green before a release.

## Where to start reading

1. `README.md` - what the tools are and what each one is for. Read the tool list before the code.
2. `lib/project-map.js` - the index itself: the walk, the language rules as data, the plan reader, the
   three levels. Start at `projectMap` and follow the op it is given.
3. `lib/index.js` - the tools. Large, but each tool is one `ctx.tools.register` block; read the one whose
   name you need rather than from the top.
4. `design/PLAN.json` - the goal network this project is judged against, including its `conventions`
   section: what this project knows and never wrote down elsewhere.
5. `scripts/check-consistency.mjs` - the gate that catches documentation that has drifted from code. It is
   also the best description of the invariants, because every check in it failed at least once.

<!-- plan-fingerprint: 5b850a8348136f18 - which goals this page was written against. `op=opb` compares it
     with `design/PLAN.json` and reports a plan that moved since. Leave it when you edit the prose; rewrite
     it only after writing the sentences a new goal deserves. -->
