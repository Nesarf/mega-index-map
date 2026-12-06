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

**The plan file is meant to retire.** `design/PLAN.json` was the intermediate layer while the index could
not state much on its own. Once the index is complete and this page covers what only a person can write,
the plan has no independent content left: every field it carries is either measurable (which files exist,
which suite judges them, what state the code is in) or intent (what it is for, in what order). The
measurable half belongs to the index, which is measured rather than maintained; the intent half belongs to
this page, which a person writes and reviews. A hand-kept plan is the one layer that drifts silently - a
goal marked done, a path that moved, an `after` edge pointing at an id nobody renamed - and it drifts
precisely because it duplicates what one of the other two already knows.

The mapping, so the retirement is a checklist and not a wish:

| PLAN.json | after retirement |
| --- | --- |
| `goals[].title` | Blueprints, in prose |
| `goals[].status` | Where it stands (a person) plus the index (what the code contains) |
| `goals[].files` | the index - existence and dependency edges, measured |
| `goals[].after` | Blueprints, as stated order; the index holds that order against the statuses and reports a cycle or a done goal behind an unfinished one |
| `goals[].verifiedBy` | How it is judged (the suites) plus the index (which test files exist) |
| `sections` | the five sections of this page |
| `conventions` | not yet placed - see below |

The one thing still unplaced is `conventions`: the facts this project knows and never wrote down. They
belong here, which is why a `## Conventions` section is the first thing to add before the plan can go.
Retirement order: write that section, confirm the index supplies every measurable field, then delete the
plan and stop reading it. Until all three hold, the plan stays and is still the thing a session reads
first.

## Where it stands

Version 0.6.0. The Library, the three index levels, the self-extending format library and session mining
are all working. `npm run check` passes six gates; `npm run selfcheck` reports 312 checks with none failed;
CI runs both on every push.

Known state worth carrying forward: the plugin module is loaded once by the host, so an edit to
`lib/index.js` is not visible to the session that made it - a restart is required, and that is the user's
action. Levels 2 and 3 are cheap because they read plans and count files; the full reading sits behind
`deep` and costs about twenty times more.

The plan is held against itself as well as against the disk. `after` declares which goal comes first and
`status` declares what is finished, and the two can contradict each other in a way no file settles: a
cycle, where neither of two goals can be first, and a goal marked done while the one it waited for is not.
Both are reported under `conflicts`, which sits beside `missing` (a path the plan names is gone) and
`unverified` (a path is there and does not do what the plan says). The first two ask for a change to the
code and the third for a change to the plan, so they are never merged into one list. Measured on the six
plans on this machine: no conflicts.

## How it is judged

- `npm run check` - six repo-level gates: English/ASCII invariant, documentation-versus-code consistency,
  portability, sibling isolation, the regression suite, and the type check. All six must pass before a
  commit is finished.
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
