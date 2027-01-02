# V8 Maglev deopt frames sharing a HeapNumber: the fault behind the unit EWR summary

The V8 side of issue #973 ([engine-audit.md V2](../engine-audit.md#findings),
ER-47): what the fault is upstream, a standalone reproduction,
and whether moving to Node 26 is the durable fix. The engine is already safe
from the one place it was seen: `unitEwrOver` keeps the day loop away from
the row, and `checkUnitEwr` redoes every saved run's `summary.unitEwr`.

**Status: nothing to file; the match is confirmed on linux/x64
(2026-12-26).** The fault is a V8 bug that is already reported, fixed and
backported (below). On Node 24.23.0, the first release with the backport
and one patch release after 24.22.3, V8's regression test prints `ok` and
the engine reproduction gave 0 wrong runs of 480, where 24.22.3 gave 52 of
240 in the same sitting ([Confirmed](#confirmed-2026-12-26)). Not run:
anything on arm64, which is what the production Lambdas are.

Everything here was measured on linux/x64 (the workstation): on 2026-12-25
with Node 24.15.0 (V8 13.6.233.17-node.48), 24.22.3 (13.6.233.17-node.63)
and 26.15.1 (14.6.202.34-node.59), and on 2026-12-26 with those and 24.23.0
and 24.24.0 (both 13.6.233.17-node.66). "Read" means read at its source
that day, not tested here.

## The upstream bug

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

Why it was taken for V2's fault before the confirming run:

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
  fail here; Node 24.23.0, 24.24.0 and 26.15.1 (after it) do not. So the earlier reading,
  "Node 26's newer V8 lacks it", was wrong in its cause: by
  nodejs/node#66457, Node 26.9.0 failed with the same V8 14.6.202.34, and
  26.15.1 is clean because of the backport, not the V8 version. The V8
  version string does not show the backport on the 26 line; on the 24
  line Node's own patch counter moved with it (`-node.63` on 24.22.3,
  `-node.66` on 24.23.0), which says a release has later patches, not
  which.
- **The deterministic check agrees.** [`check.js`](./v8-maglev-deopt-heapnumber/check.js),
  the shape of V8's regression test without its harness, reports the bug
  on the two Node 24 builds before the backport and not on 24.23.0,
  24.24.0 or 26.15.1 (table below).

What is not shown:

- That the backport is the *only* change between 24.22.3 and 24.23.0 that
  matters. The two releases differ by more than one commit (three steps of
  Node's V8 patch counter), so the run shows the fault ends at the release
  that carries the fix, together with the regression test for that fix
  turning from `BUG` to `ok` at the same release. No build of 24.22.3 with
  the one commit added was made.
- Anything on arm64. Every run here is linux/x64.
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
| 24.23.0 (13.6.233.17-node.66) | `ok`: read 0.5, 1.5, 2.5, 3.5 (2026-12-26) |
| 24.24.0 (13.6.233.17-node.66) | `ok` (2026-12-26) |
| 26.15.1 (14.6.202.34-node.59) | `ok` |
| Chromium 161.0.8219.4, the headless shell of the report renderer's image (Playwright 1.66.1, `backend/renderer.Dockerfile`'s digest), the check in a page with `--js-flags="--allow-natives-syntax --maglev"` | `ok` (2026-12-26) |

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

The confirming run, 2026-12-26, the same bundle (rebuilt from
`d6b71ea83^`), `plain`, 40 runs a process, `--stress-compaction
--single-threaded-gc`, one process at a time, all in one sitting:

| Node | Processes | Wrong |
|---|---|---|
| 24.22.3 | 6 | 52 of 240 |
| 24.15.0 | 3 | 32 of 120 |
| 24.23.0 | 12 | 0 of 480 |
| 24.24.0 | 12 | 0 of 480 |

On 24.23.0 and 24.24.0 every run printed the one right `summary.unitEwr`.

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

## Confirmed (2026-12-26)

The run this page asked for, on Node 24.23.0 (the first release with the
backport) and 24.24.0 (the newest 24 that day), installed beside the
others with nvm:

```
heavy bash docs/upstream/v8-maglev-deopt-heapnumber/build-engine-repro.sh /tmp/wm-973
<node> --allow-natives-syntax --maglev docs/upstream/v8-maglev-deopt-heapnumber/check.js
<node> --stress-compaction --single-threaded-gc /tmp/wm-973/engine-repro.cjs 40   # 12 times
```

`ok` on both, and 0 wrong runs of 480 on each, against 52 of 240 on 24.22.3
and 32 of 120 on 24.15.0 in the same sitting (tables above). At the old
rate (about 1 run in 5) 480 clean runs are not chance. So V2 is V8 issue
547819997 as far as linux/x64 can show, and there is nothing to file.

Had it gone the other way (`ok` with wrong runs left), V2 would have been
another bug and the engine bundle the thing to file at crbug.com/v8 (the
format is [v8-maglev-osr.md](./v8-maglev-osr.md)'s). To repeat the check on
another machine or architecture, run the three lines above.

## Is Node 26 the durable fix?

**No: the fix is a patch release, on either line.** Node 24.23.0 and later
carry it, so the project does not need a major version to get it.

Where the Node version is set, what each place ran on 2026-12-26, and what
now holds it at or past 24.23.0 (the floor;
`scripts/guards/check_node_floor.mjs`, run by `pnpm check:pins` and, through
its tests, by `pnpm test:guards` and CI's guard-tests step):

| Where | Set to | Ran on 2026-12-26 | Held by |
|---|---|---|---|
| root `package.json` `engines.node` | `>=24.23.0` (was `>=24`) | – | the guard. pnpm itself only warns at install on an older Node (it refuses only with `engineStrict`, not set: Dependabot's own Node is not ours to choose) |
| `.tool-versions` | `nodejs 24.24.0` (was `nodejs 24`, which let asdf or mise keep any installed 24) | the workstation had only 24.15.0 and 24.22.3, neither with the fix, until 24.23.0 and 24.24.0 were installed for this check | the guard: one exact release at or past the floor |
| every workflow's `actions/setup-node` (`ci.yml` and 11 others) | `node-version: 24`, the runner's newest 24 | 24.24.0 (`Found in cache @ /opt/hostedtoolcache/node/24.24.0/x64` in the main run of `d847c9b87`, job "Unit tests west of UTC"; one job read) | the guard refuses an older exact release or another major in a workflow, and its test of the running Node fails the guard-tests job on a runner whose 24 is older |
| the six zip Lambdas (`infra/lambda.tf`, `jobs.tf`, `feeds.tf`, `assistant.tf`) | `runtime = "nodejs24.x"`, arm64 | **not known**: no AWS call could be made (the SSO session had expired) and nothing logged the version before this change | **nothing can pin it**: AWS applies patch releases to a managed runtime itself. The API, worker and assistant Lambdas now log `node_version` at every cold start, a warning below the floor ([deployment.md § The Lambdas' Node version](../deployment.md#the-lambdas-node-version)) |
| the renderer image (`backend/renderer.Dockerfile`) | the Playwright image's own Node, pinned by digest | Node 26.15.1 (past 26.12.0) and Chromium 161.0.8219.4, read from the pinned image; `check.js` prints `ok` in that Chromium | the digest. Its Node runs no model; its Chromium runs the report page, and with it the engine |
| esbuild `--target=node24` (`backend/package.json`, `infra/scripts/package-lambdas.sh`), `@types/node` 24 (Dependabot holds ≥ 25 back), the Terraform tests that assert `nodejs24.x` | follow the major | – | not affected by a patch release |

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

1. ~~Confirm the match.~~ Done 2026-12-26 ([Confirmed](#confirmed-2026-12-26)).
2. ~~Hold the repo's own Node at the fixed patch.~~ Done with the floor
   above. Every workstation needs a Node 24 at or past 24.23.0, or
   `pnpm check:pins` and `pnpm test:guards` fail on it (`nvm install 24`,
   then `corepack enable`).
3. **Open: read which patch production runs.** After the next backend
   release, the `node_version` line in each Lambda's log group says
   ([deployment.md § The Lambdas' Node version](../deployment.md#the-lambdas-node-version)).
   Below 24.23.0 there is no setting to change: the workarounds below are
   what holds until AWS moves the runtime.
4. Keep the workarounds and `checkUnitEwr` regardless, for the browser and
   for a managed runtime that lags.

**Trigger to move to Node 26:** not this bug. Plan it as ordinary upkeep
before `nodejs24.x` is deprecated on 2028-04-30.
