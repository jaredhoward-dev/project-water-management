# V8 Maglev deopt frames sharing a HeapNumber: the fault behind the unit EWR summary

The V8 side of issue #973 ([engine-audit.md V2](../engine-audit.md#findings),
ER-47): what the fault is likely to be upstream, a standalone reproduction,
and whether moving to Node 26 is the durable fix. The engine is already safe
from the one place it was seen: `unitEwrOver` keeps the day loop away from
the row, and `checkUnitEwr` redoes every saved run's `summary.unitEwr`.

**Status: nothing to file.** The fault matches a V8 bug that is already
reported, fixed and backported (below). The match is *likely*, not
confirmed: confirming it takes one run of the engine reproduction on a
Node 24 release that has the backport (24.23.0 or later), which was not
installed on the machine this was written on.

Everything here was measured on 2026-12-25 on linux/x64 (the workstation),
with Node 24.15.0 (V8 13.6.233.17-node.48), 24.22.3 (13.6.233.17-node.63)
and 26.15.1 (14.6.202.34-node.59). "Read" means read at its source that
day, not tested here.

## The upstream bug (likely match)

| What | Where | How we know |
|---|---|---|
| V8 issue 547819997 | <https://issues.chromium.org/issues/547819997> (needs a sign-in; not read) | named by the fix's `Fixed:` line |
| The fix: "[maglev] Materialize a fresh HeapNumber per deoptimization", Victor Gomes, 2026-08-19, `main@{#109347}` | V8 commit [`7d5eb1df2a72`](https://github.com/v8/v8/commit/7d5eb1df2a721c8fe3aa03b999464c4b86242080) | read: the patch and its test, `test/mjsunit/maglev/regress-547819997.js` |
| The same symptom reported against Node: "Maglev OSR: object literals returned by a function share their double fields, so earlier results change after later calls (v24.11.0, v26.9.0)" | [nodejs/node#66457](https://github.com/nodejs/node/issues/66457), opened 2026-10-02, closed, `confirmed-bug` | read |
| Backport to Node 26: in **26.12.0** (2026-10-14) | [nodejs/node#66566](https://github.com/nodejs/node/pull/66566), changelog line "deps: V8: cherry-pick 7d5eb1df2a72" | read: `CHANGELOG_V26.md` |
| Backport to Node 24: in **24.23.0** (2026-11-30) | [nodejs/node#66567](https://github.com/nodejs/node/pull/66567), changelog line "deps: V8: backport 7d5eb1df2a72" | read: `CHANGELOG_V24.md` |

What the fix changes, from the patch: when Maglev code deoptimises, an
object it had optimised away is rebuilt for the interpreter from the deopt
frame. A HeapNumber in such a frame was written once, as a literal in the
old generation, and every deoptimisation through that frame handed out the
same one. A HeapNumber can be the storage of an object's double field,
which V8 writes in place, so two rebuilt objects could share a field's
storage. The patch gives each deoptimisation its own.

Why it is a likely match for V2:

- **The symptom is the same.** An object kept from an earlier call takes
  the double fields of the object a later call builds, to the bit; integer
  fields stay right. engine-audit.md V2 has row `a`'s three floats turning
  into row `b`'s at the moment `b`'s object literal is built, and its day
  count staying its own.
- **The conditions are the same.** Maglev code entered by on-stack
  replacement, deoptimising just before the literal (`--no-maglev-osr`
  stops it in V2 and in nodejs/node#66457; there `--no-concurrent-osr`
  did too, as `--no-concurrent-recompilation` does in V2).
- **The versions fit.** Node 24.15.0 and 24.22.3 (before the backport)
  fail here; Node 26.15.1 (after it) does not. So the earlier reading,
  "Node 26's newer V8 lacks it", was wrong in its cause: by
  nodejs/node#66457, Node 26.9.0 failed with the same V8 14.6.202.34, and
  26.15.1 is clean because of the backport, not the V8 version. The V8
  version string does not show the backport on either line.
- **The deterministic check agrees.** [`check.js`](./v8-maglev-deopt-heapnumber/check.js),
  the shape of V8's regression test without its harness, reports the bug
  on both Node 24 builds here and not on 26.15.1 (table below).

What is not shown:

- That the engine's fault *is* this bug. No run here was made on a Node
  that differs only by the backport (24.22.3 against 24.23.0). That run is
  the confirmation: see [To confirm](#to-confirm).
- Why `--stress-compaction` is needed on this machine. None of the pages
  read mention it or lazy feedback allocation. nodejs/node#66457 reports
  failures with **no flags** on macOS arm64 (58 of 3 000 processes on
  24.11.0, 17 of 3 000 on 26.9.0, 0 of 3 000 with `--no-maglev-osr`), which
  matters here because the production Lambdas are arm64
  (`infra/lambda.tf`). Nothing in this repo has been run on arm64 for V2.
- Which V8 change introduced it. nodejs/node#66457 did not reproduce it on
  Node 22 or 20.

## Reproductions

### 1. The V8 bug, deterministic, 30 lines

```
node --allow-natives-syntax --maglev docs/upstream/v8-maglev-deopt-heapnumber/check.js
```

Prints `ok` and exits 0, or `BUG` and exits 1, every time. It is not cut
down from the engine: it is V8's own regression test for the fix, with the
test harness's assertions replaced by a printed line.

| Node (V8) | Result |
|---|---|
| 24.15.0 (13.6.233.17-node.48) | `BUG`: wrote 0.5, 1.5, 2.5, 3.5 and read 0.5, 3.5, 3.5, 3.5 |
| 24.22.3 (13.6.233.17-node.63) | `BUG`: the same |
| 26.15.1 (14.6.202.34-node.59) | `ok` |
| 24.23.0 or later | not run (none installed) |

### 2. The engine's fault, standalone

[`build-engine-repro.sh`](./v8-maglev-deopt-heapnumber/build-engine-repro.sh)
bundles the engine as it was before the workaround (git `d6b71ea83^`) and
its invented test catchment (synthetic: two farms, 13 years of generated
rain) with [`engine-repro.entry.ts`](./v8-maglev-deopt-heapnumber/engine-repro.entry.ts)
into one CommonJS file of about 850 KB. Building needs the repo; the file
needs only `node`:

```
heavy bash docs/upstream/v8-maglev-deopt-heapnumber/build-engine-repro.sh /tmp/wm-973
node --stress-compaction --single-threaded-gc /tmp/wm-973/engine-repro.cjs 40
```

It runs the model 40 times in one process and prints how many runs gave
farm `a` farm `b`'s required, met and outflow volumes (exit 1 when any
did). The bundle is not committed: it is generated code, and the two files
above rebuild it.

Wrong runs of runs made, 3 processes of 40 runs, `--stress-compaction
--single-threaded-gc` unless said:

| Input (`V=`) | Node | Wrong |
|---|---|---|
| `mix` (the perf test's plain and capture runs) | 24.22.3 | 22 of 120 |
| `plain` (the default) | 24.22.3 | 27 of 120 |
| `plain` | 24.15.0 | 25 of 120 |
| `plain` | 26.15.1 | 0 of 120 |
| `plain`, no flags | 24.22.3 | 0 of 120 |
| `short` (record ends 2004-09-30) | 24.22.3 | 3 of 120 |
| record ends 2002-09-30 (not kept in the entry) | 24.22.3 | 0 of 120 |

In every wrong run row `a` held row `b`'s three volumes with its own day
count, and only two distinct `summary.unitEwr` values were ever printed
(the right one and that one).

### 3. How far the cut got

- **Kept failing:** the perf test's mix of plain and capture runs → plain
  runs only (`runModelWithoutChecks`), no `node:crypto`, no child process,
  no repo. A 4-year record instead of 13 still fails, much more rarely.
- **Stopped failing:** a 2-year record (0 of 120).
- **Not done:** cutting engine code out of the bundle. The time went to
  the upstream match instead, which makes a smaller engine file worth
  little: the 30-line check above is the reproduction V8 already has.
- **A hand-written loop** (the old `unitEwrMet` verbatim over eight
  invented units, a fresh process per trial, with and without a pause in
  each call, typed and plain arrays, a larger heap, the stress flags) on
  Node 24.22.3:

  0 wrong in 980 processes over nine settings (0 of 150 each for plain
  arrays with a 10 ms pause, typed arrays, no pause, and 20 000 days; 0 of
  100 each with a 50 MB heap and with the stress flags, paused and not; 0
  of 40 processes of 30 rounds each, stressed and not). With the 60-line
  script of the earlier narrowing, that is two hand-written loops that
  never fail: the engine run around the loop is still needed, and what it
  adds is not known.

## To confirm

One run, when a Node 24 at or past 24.23.0 is on a machine (do not change
the project's pin for it):

```
heavy bash docs/upstream/v8-maglev-deopt-heapnumber/build-engine-repro.sh /tmp/wm-973
<node 24.23.0 or later> --allow-natives-syntax --maglev docs/upstream/v8-maglev-deopt-heapnumber/check.js
<node 24.23.0 or later> --stress-compaction --single-threaded-gc /tmp/wm-973/engine-repro.cjs 40   # three or more times
```

`ok`, and 0 wrong in 120 or more runs where 24.22.3 gives about 27 in 120,
confirms the match. `ok` with wrong runs left means V2 is another bug:
then this page's status is wrong, and the engine bundle is what to file at
crbug.com/v8 (the format is [v8-maglev-osr.md](./v8-maglev-osr.md)'s).

## Is Node 26 the durable fix?

**No: the fix is a patch release, on either line.** Node 24.23.0 and later
carry it, so the project does not need a major version to get it.

Where the Node version is pinned, and what each pin lets through:

| Where | Pin | Gets the fix when |
|---|---|---|
| `.tool-versions` | `nodejs 24` | the developer's installed 24 is ≥ 24.23.0 (this workstation's are 24.15.0 and 24.22.3: neither) |
| every workflow's `actions/setup-node` (`ci.yml` and 11 others) | `node-version: 24` | the runner resolves 24 to ≥ 24.23.0; not checked which patch a run gets today |
| the six zip Lambdas (`infra/lambda.tf`, `jobs.tf`, `feeds.tf`, `assistant.tf`) | `runtime = "nodejs24.x"`, arm64 | AWS moves the managed runtime to ≥ 24.23.0; AWS applies patch releases itself, and which patch production runs today was not checked (no AWS call was made) |
| the renderer image (`backend/renderer.Dockerfile`) | the Playwright image's own Node, pinned by digest | it does not run the engine's model in Node: it prints the report page in Chromium |
| esbuild `--target=node24` (`backend/package.json`, `infra/scripts/package-lambdas.sh`), `@types/node` 24 (Dependabot holds ≥ 25 back), root `engines.node >=24`, the Terraform tests that assert `nodejs24.x` | follow the major | not affected by a patch release |

What a Node 26 move would take, if it is wanted for its own reasons:

- It exists where it is needed. AWS Lambda lists `nodejs26.x` as a managed
  runtime (deprecation 2029-04-30, against 2028-04-30 for `nodejs24.x`;
  function updates blocked from 2028-07-01 for 24), read from
  <https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html>.
  Node 26 has been the Active LTS line since 2026-10-28 and Node 24 in
  maintenance since 2026-10-20 (Node's release `schedule.json`, read by a
  research pass, not re-read here).
- The edits: `.tool-versions`; `node-version` in 12 workflows; `runtime` in
  the four `.tf` files and the assertions in three `.tftest.hcl` files; both esbuild
  `--target`s; `@types/node` and the Dependabot ignore beside it; the
  comments that say `nodejs24.x`. Then a deploy of every Lambda.
- The risks: a new V8 (14.6) under the engine, so `ENGINE_VERSION`-pinned
  outputs need the cross-check and the regression suites run on it first
  (`Math.tanh` and `**` may differ in the last bit between Node versions,
  as `unit-ewr-jit.perf.test.ts` notes); Node 26's own breaking changes
  across the backend's dependencies (not surveyed here); and nothing in
  this repo has run its suites on 26 (the workstation's 26.15.1 has no
  pnpm).

What a Node change does and does not cover:

- **Covers:** runs made in Node: the API and worker Lambdas, the scripts,
  CI.
- **Does not cover the browser.** The frontend runs the same engine in the
  user's browser, whose V8 is Chrome's (or Edge's), not ours. Whether a
  given Chrome has the fix depends on its V8 version; the fix landed on
  V8's main branch on 2026-08-19 and which Chrome release first carried it
  was not looked up. Firefox and Safari do not use V8.
- **Either way the engine's own guards stay:** `unitEwrOver`,
  `restrictedCutOver` and the `checkUnitEwr` self-check do not depend on
  the Node version, and are what protects a run made in a browser or on a
  Node without the fix.

**Recommendation.** Stay on Node 24. Get the patch, not the major:

1. Confirm the match ([To confirm](#to-confirm)).
2. Learn which Node 24 patch production and CI run (a line of
   `process.version` in a Lambda's log; the `setup-node` step's output in a
   CI run). At or past 24.23.0 nothing more is needed there.
3. Update the workstations' Node 24 to the current patch.
4. Keep the workarounds and `checkUnitEwr` regardless, for the browser.

**Trigger to move to Node 26:** not this bug. Plan it as ordinary upkeep
before `nodejs24.x` is deprecated on 2028-04-30, or earlier if step 1
shows V2 is a different bug that only Node 26 lacks.
