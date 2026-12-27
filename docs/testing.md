# Testing: the fast loop and the gate

Run the smallest check that proves the change while working, and
`pnpm check && pnpm test` plus the targeted DB/e2e files before committing.
The full suite (all of `test:backend:db`, all of e2e in 14 shards) runs on
GitHub Actions on every push to `main` and every PR; don't run it locally,
and never run the suites one after another. Measured on the 20-core dev laptop
(2026-09-25):

| Command | What | Wall time |
| --- | --- | --- |
| `pnpm test:changed` | typecheck the touched workspaces + `vitest --changed` for only the tests the change reaches (db tests too when :5434 is up) | seconds for a leaf change; the full suites when a shared helper changed |
| `pnpm check` | typecheck everything; the frontend's svelte-check fails on any warning (Svelte's a11y lint included: a scrollable region that must take focus says so with `svelte-ignore` and a reason) | ~20 s |
| `pnpm test:engine` | engine unit, then the fuzz shards (the `fuzz` project) | ~35 s on CI's runner; ~3.5 min on the 16-thread laptop, the shards ~30 s of it |
| `pnpm test:frontend` | frontend unit (most of it is the local-only workbook parity test) | ~40 s |
| `pnpm test:backend` | backend unit | ~15 s |
| `pnpm test:backend:db` | API + RLS against Postgres (serial) | ~1.5 min |
| `pnpm test:e2e <spec…>` | Playwright, one or a few specs | 15–60 s + build |
| `pnpm test:engine:perf` / `pnpm test:backend:perf` | wall-clock budgets, no database; the backend's also the V8 deopt stress run of the assurance of supply (`model/assurance-jit.perf.test.ts`, issue #192: 8 child processes under `node --deopt-every-n-times`, timing-dependent, so alone) and the compaction stress run of the unit EWR sums (`model/unit-ewr-jit.perf.test.ts`, issue #973: two catchments, each in 4 child processes under `node --stress-compaction`, alone too) and the check that the server's time estimate still bounds a fit evaluation and a model run on this machine (`calibration/estimate.perf.test.ts`; its envelope was measured on a Ryzen 9 5900HX) | seconds; the stress run ~1–5 min |
| `pnpm test:verify` | the independent cross-check of the engine (verify/README.md): a Python model written from the docs against `runModel` on the example catchments, the probes, 12 random and 12 dense networks (every phase-2a feature in most), and its 366-mutant self-test, per-unit rain (§2.4h) included; Python 3.14, no DB. Runs on `VERIFY_WORKERS` processes (default the cores, at most 4; the results never depend on it) with a progress line per batch; the mutants are most of the time (verify/README.md § Running it). CI's `verify` job runs 200 of each (`VERIFY_TEST_RANDOM=200 VERIFY_TEST_DENSE=200`) in 5 shards (`VERIFY_SHARD=k/5`: shard 1 the agreement sweep, each a fifth of the mutants), 8 to 18 min each by the runner; serial on one core it took about an hour. Run it when you change `packages/engine` or `verify/`, or the model's docs | ~11 min (4 workers; ~35 min on one) |
| `pnpm test:backend:perf:db` | wall-clock budgets against Postgres (`*.db.perf.test.ts`, the `perf-db` project): the team portfolio for 10 catchments × 60 farms under 500 ms, median of 7 (measured 41 ms); the RLS role check in a session with no user costs under 20 bare function calls (094_role_check_no_user; measured ~4); the Step 2 load checks (`runs/load.db.perf.test.ts`, WP-2.16): a 60-farm ten-year manual run and auto re-run under 10 s, measured and scaled to the Lambda's 0.58 vCPU, and 30 simulated feed days keeping `run_series` flat; the Map's search over 150 000 invented gazetteer places (`geo/search.db.perf.test.ts`): each search's plan, explained in the search's own transaction (so with its sequential scans off, maps.md § Gazetteer), goes through both trigram indexes, never a scan of the table, and answers under 40 ms, median of 7 (measured 5–11 ms; about 150 ms before the index); reading 5,000 allocations and their holders as an editor, a viewer with the switch on and the authority's member under 250 ms each, median of 7 (`allocations/allocations.db.perf.test.ts`, 235: measured ~100 ms; 231's per-row policy ~560 ms); the V1 demo budget (`runs/load.db.perf.test.ts`, plan.md Phase 1 acceptance): a run of an invented catchment about the client's size (a dozen or so nodes, several crops on a couple of dozen planted areas, one transfer, four daily records of 16 000 days, about four and a half decades) answers, stored, in under 2 s, median of 5 (measured 1.5 s, 2026-11-01, ~0.85 s of it the engine; 11.1 s before 304 and the one-pass series spans; 400-odd series, ~22 MB a run; followups.md § V1 run budget); the alert claim's mode re-check with a digest backlog of 10 000 daily lines (`alerts/send.db.perf.test.ts`, 386, issue #890): `app_alert_claim` under 150 ms, median of 5, and under 370's audience read of the same backlog on the same connection, with a positive control that a person who switched back to right away is still moved | ~4 min, most of it the 30 simulated days |
| `pnpm check:infra` | Terraform fmt, validate and every `infra/tests/*.tftest.hcl` file against mocked providers, the files in parallel (infra/README.md § Validating locally). About 33 CPU-minutes, every run block a full plan, so CI splits the files across 4 runners (`terraform.yml`, `CHECK_INFRA_SHARD=k/4`, packed by `infra/tests/shard-weights.json`, about 8 CPU-minutes each) and fans them in as `fmt, validate, test (mocked providers)`. `CHECK_INFRA_SHARD=k/4 pnpm check:infra` runs one shard; `-filter=tests/<file>` one file | ~3.5 min on the 20-core laptop; ~8 min pinned to 4 CPUs |

## Draft PRs skip the heavy jobs

On a draft PR, `ci.yml`'s *Detect changes* turns `code` off, so typecheck
and unit tests, the backend DB suite, the 14 e2e shards, the Terraform
shards and the engine cross-check are all **skipped**, and `CI gate` still passes. A green check on
a draft therefore proves nothing; only a run on a head where those jobs show
**success** (not skipped) does.

Marking the PR ready (`ready_for_review`) normally starts the full run. But a
push to a draft followed at once by `gh pr ready` once left its head with only
the skipped draft run, and no full run followed (PR #828, 2026-11-25: head
a779ff22c). The likely cause is the PR's `ci-<ref>-pull_request` concurrency
group, which a push and the ready event share; it wasn't confirmed. #828 was
reported green on draft runs, and the first full run found six failures.

So, before reporting a round or draft PR green or merging it: mark it ready,
then push an empty commit if the newest run on the head was the draft one
(`git commit --allow-empty -m "chore: run the full CI"`). Read every check on
that head and confirm the E2E shards, `Backend DB tests` and `Engine
cross-check` jobs are `success`. A guard that fails `CI gate` on a ready PR
whose heavy jobs were skipped as a draft is proposed, not built.

## Git history in CI

`actions/checkout` makes a **depth-1 clone** unless the job says otherwise, so
a job has one commit and nothing behind it. Two things then go wrong for any
step that reads history, and neither is loud by default:

- **The base isn't there.** `git merge-base HEAD origin/main`, `git diff
  A...B`, `git log`, `git describe` and `vitest --changed` need commits the
  clone never fetched. Some fail with git's raw error; a script that catches
  the failure and falls back can report "nothing changed" and pass.
- **A later fetch hides what was there.** A depth-limited `git fetch` of a tag
  or ref that sits on a *descendant* of the checked-out commit (or on the
  commit itself, at depth 1) moves the clone's shallow boundary onto the
  commit under test. Its parent's objects are still in the clone, but
  `HEAD^`, `HEAD~n`, `git log`, `merge-base` and `A...B` now see a commit with
  no parents. Run 48382921436 (push to `main`, 2026-12-09) failed this way:
  a release was tagged on the next commit seconds after the push, and the
  job's depth-2 fetch of the release tags cut `HEAD^1` off.

The rules, held by `pnpm check:workflows` (rule `history`,
`scripts/guards/check_workflows.mjs`):

1. A job that walks history or diffs against another commit checks out with
   `fetch-depth: 0` and runs no depth-limited `git fetch`.
2. A script that needs only the commit before the one under test reads it
   from the commit object (`git cat-file commit HEAD`, `firstParent` in
   `check_migration_order.mjs`), which a shallow boundary doesn't change, and
   its job checks out with `fetch-depth: 2` so the parent's objects are there.
3. A script that can't find its base says so and exits 2, with what is checked
   out, whether the clone is shallow and the fix. It never falls back to an
   empty diff.

Every place CI reads history, and whether it has it under each event the
workflow runs on (checked 2026-12-25; a test in `check_workflows.test.mjs`
fails when a job gains or loses `fetch-depth: 0`, so this table is revisited):

| Workflow, job | Clone | Reads | Needs | Met? |
|---|---|---|---|---|
| `ci.yml` `changes` (pull_request, push, workflow_dispatch) | depth 0, no later fetch | `git diff --name-only <PR base sha> HEAD`, on a PR only (a push or manual run is always `code=true`) | the PR's base commit; it is an ancestor of the merge ref, so a full clone has it | yes. A base that is missing, or a diff git can't make, runs the full suite (fixed 2026-12-25: a failed diff was piped into `grep` and read as docs-only) |
| `ci.yml` `workflow-lint` (same events) | depth 2, then `git fetch --depth=2` of the `backend@*` tags | `check_migration_order.mjs`: HEAD's first parent's migrations, and the newest release tag's tree | HEAD, its first parent, the tags' trees | yes, since 2026-12-25: the parent is read from the commit object. On a manual run of a branch the base is that branch's previous commit, so only its last commit is judged; the PR's run is the gate |
| `compliance-drift.yml` (pull_request, push to `main`) | depth 0, no later fetch | `check_compliance_drift.mjs`: the diff from the merge-base of HEAD and `BASE_SHA` (PR base, or the push's `before`) | both commits and the history that joins them | yes. Fixed 2026-12-25: when `before` was missing it fell back to the merge-base with `origin/main`, which on a push to `main` is HEAD, and reported no drift across 0 files; it now diffs against HEAD's first parent, and exits 2 when no base can be found |
| `secret-scan.yml` `scan` (called by `ci.yml` on pull_request, push, workflow_dispatch, and by the weekly sweep) | depth 0, no later fetch | trufflehog `--since-commit <base> --branch <head>` on a PR or push, the whole history otherwise; `secret_scan_report.py` looks up reviewed commits | both ends of the range; every reviewed commit | yes. A push whose `before` is missing scans the whole history (the wide direction); the report fails on a reviewed commit that isn't in the clone and says when the clone is shallow |
| `deploy-backend.yml`, `deploy-frontend.yml` `preflight` (release, workflow_dispatch) | depth 0 (all branches and tags), no later fetch | `preflight.mjs backend\|web`: `git rev-list -n 1 refs/tags/<tag>`, `git merge-base --is-ancestor <sha> origin/main`, `git ls-tree` of two release tags for a rollback | the tag, `origin/main` and the history between; the other tag's tree | yes. Each failure is a preflight error that stops the deploy (a commit git can't place on `main` is refused, never assumed). What a release ships since the last one is read from GitHub's API (`gh release`), not from git |
| `claude.yml` (issue and PR comments) | depth 0 | the assistant may run `git log`, `git diff`, `git blame` | whatever it asks about | yes |
| `billing-admin.yml`, `load-reference.yml` `preflight` (workflow_dispatch) | depth 1 | `preflight.mjs environment`: GitHub's API only | none | yes |
| `disposable-domains.yml` (schedule, workflow_dispatch) | depth 1, then `git fetch --depth=1` of its own bot branch | `git show FETCH_HEAD:<file>` (one tree), then a commit and a push | no history | yes |
| build jobs (`deploy-*.yml` `build`), `engine-build.mjs` | depth 1 at the preflight's SHA | `git rev-parse HEAD` | no history | yes |
| e2e shards and the shard timings (`e2e/support/shard-list.ts`, `shard-timings.ts`) | depth 1 | the committed `e2e/shard-timings.json`; `pnpm gen:e2e:timings` reads a CI artifact through `gh`, locally | no history | yes |
| every other job (`test`, DB tests, `terraform.yml`, `coverage.yml`, `fresh-clone.yml`, `security.yml`, `supply-chain-scan.yml`, `scorecard.yml`, `audit.yml`, `renderer-*.yml`) | depth 1 | `git ls-files` at most (`check_root_scripts.mjs`, `check_env_isolation.mjs`, `bin/check-infra.sh`) | no history | yes |

CI runs neither `pnpm test:changed` nor `vitest --changed`; the rule would
refuse either on a depth-limited clone. Locally, `pnpm test:changed` (the
merge-base with `origin/main`) and `pnpm check:compliance` exit 2 with the fix
when git has no merge-base to give (no `origin/main`, or a shallow clone);
`test:changed` used to fall back to the uncommitted changes alone. The
pre-commit terms guard and `infra/scripts/plan-env-check.mjs` read a release
tag's files (`git show <tag>:<path>`), which needs the tag and no history;
the first treats any doubt as "not released", the second fetches the tag
whole when it is missing.

## Several checkouts at once

Every checkout of the repo gets its own databases, so sessions in different
git worktrees can run DB tests and e2e at the same time without touching each
other's schema:

| Checkout | DB tests | Dev | e2e ports | e2e database |
| --- | --- | --- | --- | --- |
| Main checkout (`.git` is a directory), and CI | `water_test` | `water` | :3101, :7801 | `water_e2e` |
| A git worktree (`.git` is a file) | `water_test_w<tag>` | `water_w<tag>` | :3101 + slot, :7801 + slot | `water_e2e_w<tag>_<slot>` |

`<tag>` is 16 hex digits of a SHA-256 of the checkout's real path
(`backend/src/config/checkout.ts`; the e2e workspace computes the same in
`e2e/support/env.ts`), so two paths sharing a database is negligible (64
bits). The e2e slot (1–98) comes from a registry in the repo's shared git
directory, `.git/water-e2e-slots/` of the main checkout
(`e2e/support/slots.ts`): a worktree keeps the slot it first took, no two live
worktrees hold the same one, and a removed worktree's slot is taken back.
`E2E_SLOT` still overrides it ([e2e/README.md](../e2e/README.md#several-checkouts-at-once)).

All of them live in one docker Postgres volume. `pnpm dev:db:reset` drops and
recreates only the checkout's Dev database and never a test or e2e one (those
rebuild their schema on every run anyway); `pnpm dev:docker:wipe` deletes the
volume, every checkout's databases with it
([run-locally.md § Common issues](./run-locally.md#common-issues)). The containers are shared too, so starting them
from one checkout must not recreate them under another: the `dev:*:up` scripts
pass `--no-recreate`, and `scripts/guards/docker_recreate.mjs` (run by
`pnpm test:scripts`) fails any root script whose `docker compose up` doesn't,
except `dev:db:recreate` (issue #945).

What guards those two: `backend/src/config/devDbReset.test.ts` covers the
reset's guard (`resetTarget`, `ownDevDbName`: a non-local URL, another port,
another checkout's database, a test or e2e database and a stray
`DEV_DB_NAME` are each refused before anything is dropped), and
`scripts/guards/docker_volumes.test.mjs` that no root script but
`dev:docker:wipe` deletes the volumes. The rest of
`backend/scripts/db-reset.ts` (count open connections and refuse,
`DROP DATABASE`, `CREATE DATABASE`, then `migrate()`) is left untested on
purpose. A DB test of it would have to drop and create a database the guard
never names, so it would need a test-only way round the guard, the one thing
that keeps a reset off the other checkouts' databases on the shared server;
and what it would add over the guard's test is three SQL statements and
`migrate()`, which every DB test run already applies to a fresh
`water_test…`. Change those statements by hand and run `pnpm dev:db:reset`
once in a worktree to see it.

Until 2026-10-03 every name came from a hash of the path into 98 slots
(`water_test_w<1–98>`, `water_w<1–98>`, `water_e2e_<1–98>`), and three
worktrees once shared `water_test_w3`: each run dropped the others' schema
mid-run (missing tables, 500s on sign-up). Those databases are no longer used
by a checkout on the new names. Once no worktree still on an older main is
running tests, drop them in one go (list them first by leaving out `\gexec`
and the `format`):

```bash
echo "SELECT format('DROP DATABASE %I WITH (FORCE)', datname) FROM pg_database WHERE datname ~ '^water_(w|test_w|e2e_)[0-9]{1,2}(_migrate)?\$' \gexec" | docker exec -i water-management-db psql -U water -d water
```

## Memory

Vitest starts a worker a core by default (one fewer than the cores:
`getDefaultMaxWorkers` in vitest 5.1). On a many-core laptop that is many
Node processes at once, and the backend's unit project ran past a per-job
memory cap and was OOM-killed (20 workers; it passed with 4). The backend
`unit` project, the engine's `unit` project and fuzz shards and the
frontend's two projects therefore cap themselves at `min(4, cores − 1)`
workers (`backend/vitest.config.ts`, `packages/engine/vitest.config.ts`,
`frontend/vitest.config.ts`, all three through one function, `workerCap()` in
`scripts/worker-cap.mjs`). A run killed with exit 137 or 143 and no
failing test printed is a memory limit, not the code; pass `--maxWorkers=2`
to go lower.

Measured on a 16-core, 14 GB laptop under `heavy`'s 6 GB cap (2026-12-25,
Node 24.15, the cgroup's `memory.peak`):

| Run | Workers | Peak memory | Result |
|---|---|---|---|
| engine `unit` alone, vitest's default | 15 | 6 GB (the cap) | OOM-killed after 17 s |
| `pnpm test:engine` (`unit`, then `fuzz`) | 4 | 3.2 GB | passed, 4 min 40 s |
| frontend alone, vitest's default | 15 | 2.4 GB | passed, 40 s (the first run, cold transforms) |
| frontend alone | 8 | 2.5 GB | passed, 34 s |
| frontend alone | 4 | 1.7 GB | passed, 49 s |
| `pnpm test`, frontend uncapped (engine, then frontend beside backend, e2e's helpers) | 4 + (15 + 4) | 4.3 GB | passed, 7 min 20 s |
| `pnpm test`, frontend capped | 4 + (4 + 4) | 3.7 GB | passed, 7 min 21 s |

An engine worker reaches about 0.85 GB; a frontend worker stays under
0.6 GB (its tests run in the node environment, with no DOM, and most of
their time is imports), which is why 15 of them fit where 15 of the engine's
did not, and why 8 use no less than 15. The root `pnpm test` runs the engine
first (the others depend on it), then the frontend and backend side by side.
With the frontend uncapped the 4.3 GB peak fell in that side-by-side stretch;
capped, the whole run peaks at 3.7 GB, which leaves 2.3 GB (38 %) under the
6 GB cap for the suites to grow into. The frontend's cap costs it about 10 s
alone on this machine, which the root run does not see (7 min 21 s against
7 min 20 s): the backend, beside it, takes longer (168 s against 76 s).

**In CI nothing changed.** Every job that runs these suites (`test`,
`test-west`, and the Coverage workflow's `unit`) is `runs-on: ubuntu-latest`,
and for a public repository GitHub documents that label as 4 cores and 16 GB
([GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners);
a private repository's get 2). On 4 cores the formula gives 3, and vitest's
own default is also 3 (cores − 1), so the engine, the backend and the
frontend run with the workers they had before the caps, and no job is
slower (main's run 51738553359, 2026-12-25: engine 542 s, backend 313 s,
frontend 195 s in the `test-west` job).

That paragraph rests on the runner label, GitHub's table and vitest's source.
Since 2026-12-26 each job that runs a suite also prints what it got: the
step **Runner cores and memory** (`node scripts/ci/runner_report.mjs`, right
after the install in `test`, `test-west`, `db-test`, every `e2e` shard and
every `verify` shard, and in both jobs of the weekly Coverage workflow,
`coverage.yml`) writes one log line,

```
runner-report: cores=<n> nproc=<n> cpus=<n> mem_total_mib=<n> mem_free_mib=<n> vitest_worker_cap=<n> node=<version> arch=<arch> cpu="<model>"
```

and the `test` job puts the same numbers in its step summary. `cores` is
`os.availableParallelism()`, which vitest's default and the cap both start
from; `vitest_worker_cap` is `workerCap(cores)`, the function the configs
call, so it is the worker count the engine, backend `unit` and frontend
suites ran with in that job (the backend's DB project stays at one worker,
Playwright at 2 a shard, and the cross-check takes `min(4, cores)` by its own
rule, `verify/diff.py`). `nproc` and `cpus` are printed beside it so a
container CPU limit would show as a difference. Find it with
`gh run view <run> --log | grep runner-report:`.

**What it showed** (run 51977822870, 2026-12-26; seven jobs read: `test`,
`test-west`, `db-test`, two e2e shards, two cross-check shards): every one
printed `cores=4 nproc=4 cpus=4 vitest_worker_cap=3 node=v24.24.0
arch=x64`, with `mem_total_mib` between 15701 and 15983 and about 14 000
free at the step. So the 4 cores and 16 GB of GitHub's table hold, the cap
gives vitest's own default of 3 workers there, and no container limit
shows (`nproc` equals `cpus`). The processor model differed from job to
job (AMD EPYC and Intel Xeon), so timings between jobs are not like for
like.

Were a job ever moved to a
runner with more cores, the cap would hold it to 4 workers where the default
would give more: pass `--maxWorkers` there, or have the configs read an
environment variable, before changing the formula.

`pnpm test:coverage` runs the same configs, so the weekly Coverage workflow
is unchanged too (3 workers before and after). Its `unit` job took 23, 38
and 28 minutes in its last three green runs (2026-12-21 and twice on
2026-12-25) against a 90-minute limit.

## Performance budgets

The perf targets assert wall-clock ceilings, so they are **not** in
`pnpm test` or CI (a busy machine or a parallel suite would trip a hard
ceiling with no regression) and run **alone**. A timing takes the median of 7
calls after a warm-up. A budget that needs the database goes in a
`*.db.perf.test.ts` file: the backend's `perf-db` vitest project gives it
the db project's setup and global setup (a freshly migrated `water_test…`),
so it can't run beside `test:backend:db` either. Run them when you touch
what they time: the engine's run loop, the portfolio query
(`backend/src/portfolio/portfolio.ts`; a new join or per-row subquery), or
the role functions every RLS policy calls (`app_project_role`,
`app_has_role`), or a model run's path (the engine, `runs/execute.ts`
`storeRun`, the `rerun` job; the load checks), or the GeoJSON checks'
self-intersection sweep (`backend/src/geo/geojson.ts`). A
budget should sit well above the measured time (the portfolio's is ~12×),
so it catches a change in the query's shape, not machine noise.

A unit test keeps a ceiling only as a hang guard far above the measured
time (the hostile map files' 2 s for a decode of a few milliseconds),
never as a budget: the sweep's 1 s for 80 ms failed under coverage on a
loaded CI runner and moved to `geo/geojson.perf.test.ts`. Where the work is
bounded by a count (GEO_MAX_PAIR_CHECKS, RASTER_MAX_CROSSINGS), the unit test
asserts the refusal the count produces, which needs no clock.

The backend `perf` project also holds one test that isn't a budget:
`model/assurance-jit.perf.test.ts` (issue #192, engine-audit.md V1) runs the
Sandspruit example in child processes under `node --deopt-every-n-times=N`
and requires every run's `supplyAssurance` to match an unstressed child's,
with the `assurance` self-check passing. A V8 miscompile once broke that
only under JIT timing, so the stress is timing-dependent and can make V8
thrash: like the budgets, it runs alone. Run it when you touch
`network/reliability.ts` and on every Node version bump. Its unstressed half,
`model/assurance-jit.test.ts`, is in `pnpm test`.

`model/unit-ewr-jit.perf.test.ts` (issue #973, engine-audit.md V2) is the
same kind of guard for `summary.unitEwr`: the engine's invented catchment,
run plainly and capturing its state, in 4 child processes of 60 runs under
`node --stress-compaction`, every output the unstressed child's to the bit.
With `unitEwrMet`'s day loop folded back into its callback, about 3 runs in
100 came out wrong under that flag, and about 30 in 100 with
`--single-threaded-gc` added, which half the children now run with (V8's
Maglev OSR code; engine-audit.md V2). A second catchment runs the same way
after it: the first with a drought restriction on both farms, two Priority
users with a fixed restriction %, land cover and a Reserve rule table, so
the other summaries built from day loops are stressed too
([engine-audit.md § Day loops and kept objects](./engine-audit.md#day-loops-and-kept-objects-v2-issue-973)).
A third runs last: the first with an observed flow record, a WR2012
reference and 400 days of forecast rain, as a forecast run, for the
calibration statistics, the WR2012 report and the forecast summary.
Since 2026-12-26 the repo's Node is held at 24.23.0 or later, which has the
V8 fix, so on it this stress passes with the old form too (0 wrong runs of
480): it can no longer show that a reshaped builder was needed, only that
nothing differs. To see the fault itself, run the old engine on Node
24.22.3 ([upstream/v8-maglev-deopt-heapnumber.md § Reproductions](./upstream/v8-maglev-deopt-heapnumber.md#reproductions)).
The whole output is compared, and a failure names the parts of the summary
that differ. Run it when you touch `network/unitEwr.ts` or any summary
builder with a day loop, and on every Node version bump. Its unstressed half
is `model/unit-ewr-jit.test.ts`, in `pnpm test`.

`pnpm test:backend:v8-osr` (`backend/scripts/v8-osr-stress.ts`, issue #232)
is the same stress against the engine at any git revision, built with
`git archive` and no checkout. By default it builds the last revision with
the day loop V8 miscompiled (`47e1ddb1^`), so it answers "does this Node
still have the bug?": exit 1 when a stressed run differs from the
unstressed one. `--node <binary>` tries another Node, and V8 flags go after
`--`. It takes several minutes, so it is not in CI; run it alone, before and
after a Node major bump ([upstream/v8-maglev-osr.md](./upstream/v8-maglev-osr.md)).

## The loop

1. While editing: `pnpm test:changed` (or one file: `pnpm -C <ws> exec vitest run <path>`).
2. For UI work, the e2e specs for that surface only: `pnpm test:e2e tests/runs.spec.ts`.
   Never the whole e2e suite locally; CI runs it in 14 shards.
3. Before the commit: `pnpm check && pnpm test`, plus the DB test files for
   backend or SQL you changed (`pnpm -C backend exec vitest run --project db
   src/<area>`), and `pnpm test:verify` when the engine's behaviour or
   `verify/` changed (a phase-1 or phase-2a feature that changes on purpose changes
   `verify/model.py` and docs/model.md with it). Not the whole `test:backend:db`: CI runs it. Don't re-run a
   suite after every small edit: re-run the failing file until it passes.
4. Don't pipe e2e output into `grep`/`head`/`tail`: the web servers hold the
   pipe open and the command hangs after the tests finish. Redirect to a file.
5. In a fresh checkout or git worktree, run `pnpm check` (or
   `pnpm -C frontend exec svelte-kit sync`) once before the frontend's
   vitest: `frontend/tsconfig.json` extends `.svelte-kit/tsconfig.json`,
   which `svelte-kit sync` writes, and without it every frontend test file
   fails at startup with "Could not resolve 'node:module' … Tsconfig not
   found" (Vite's dependency optimiser can't find the tsconfig).
6. A test of a runes state class (a `.svelte.ts` module whose constructor
   starts an `$effect`, like the map's layers) is a `*.svelte.test.ts`
   file: the frontend's vitest runs those in its `runes` project
   (`frontend/vitest.config.ts`, `frontend/vitest.client-env.ts`), Node with
   Vite's client transforms. Under the plain `node` environment (the `unit`
   project, every other test) Svelte compiles the module for the server,
   where `$effect` and `$effect.root` do nothing, so the constructor's effect
   never runs and a test awaiting its request waits forever. Wrap the class
   in `$effect.root(…)`, call `flushSync()` after changing its inputs, and
   pass its requests in rather than importing `#lib/api/index.js` (whose
   `$app/env/public` exists only under SvelteKit;
   `components/map/riverLayer.svelte.test.ts` is the pattern).

## Time zone

Every vitest project (engine, backend, frontend) runs in a skewed time zone,
not the shell's: each `vitest.config.ts` sets `test.env.TZ` from
`scripts/test-tz.mjs` (CLAUDE.md rule 7). The default is **Pacific/Chatham**
(UTC+12:45, +13:45 in the southern summer), where a local midnight is the
previous UTC day. CI runs `pnpm test` a second time with
`TEST_TZ=America/St_Johns` (UTC−3:30, −2:30 in the northern summer), where a
UTC midnight is the previous local day, as its own job (`test-west`, "Unit
tests west of UTC") beside the unit job, so the two passes run at once rather
than one after the other. Both are off the whole hour and have
DST, so a local-time `Date` used for a UTC calendar day (`getDate()` on a
`YYYY-MM-DD` parse, `new Date(y, m, d).toISOString()`) fails one pass or the
other. Run the west pass locally with
`TEST_TZ=America/St_Johns pnpm -C <workspace> exec vitest run …`; `TEST_TZ`
takes only those two zones. A test that needs a third zone (UTC, Kiritimati,
Pago Pago) sets `process.env.TZ` itself and restores it after. Guards: each
workspace's `tz.test.ts` (`packages/engine/src/testing/`,
`backend/src/__tests__/`, `frontend/src/lib/`) checks the zone a worker sees,
and `scripts/guards/test_tz.test.mjs` (`pnpm test:guards`) checks the configs
and that CI's second pass is its own job the CI gate needs. e2e keeps its own pinned `timezoneId: 'UTC'` (rule 9).

## Layout checks and fonts

e2e renders with the pinned DejaVu fonts in `e2e/fonts/` on every machine
([e2e/README.md § Fonts](../e2e/README.md#fonts-the-same-on-every-machine)),
so a layout check that passes on a laptop passes in CI. Before the pin a laptop
set the body text in Noto Sans and CI in the wider DejaVu Sans, and tight
checks went red only in CI (issue #162).

## Tests that need a service or a browser

A test that needs something a fresh laptop may not run (MinIO, Mailpit,
Playwright's Chromium) skips locally, with a warning naming the command
that provides it, and **fails under CI** (`process.env.CI`) instead of
skipping, so CI can never go green on a check it never ran. CI provides each
one to the job the test runs in:

| Test | Needs | CI job that provides it |
| --- | --- | --- |
| `backend/src/reports/render.db.test.ts` | MinIO + Chromium | `db-test` (starts MinIO, cached Chromium) |
| `backend/src/reports/render.origin.db.test.ts` | Chromium (no DB) | `db-test` |
| `backend/src/evidence/packs.db.test.ts` (the describes that issue a pack) | MinIO (issuing stores the reproduction bundle) | `db-test` (starts MinIO) |
| `backend/src/history/write-routes.db.test.ts` (`POST …/packs/:packId/issue` only) | MinIO | `db-test` |
| `e2e/tests/evidence-pack.spec.ts` | MinIO (it issues packs) | e2e shards |
| `e2e/tests/server-report.spec.ts` | MinIO + Mailpit | e2e shards |
| `e2e/tests/alerts-mailpit.spec.ts` | Mailpit | e2e shards |
| `e2e/tests/mfa-reset-mailpit.spec.ts` | Mailpit (the second e2e API, `MFA_API_URL`, sends through it) | e2e shards |
| `e2e/tests/mfa-email-mailpit.spec.ts` | Mailpit | e2e shards |

`render.origin.db.test.ts` needs no database but is in the db project
(`.db.test.ts`) on purpose: `db-test` already needs a browser for
`render.db.test.ts`, so it is the one vitest job with Chromium, and the unit
job doesn't pay a second Chromium install (the cache restore plus the apt
`install-deps` step) for one file. Locally it runs with
`pnpm -C backend exec vitest run --project db src/reports`.
A new test of this kind follows the same rule and goes in the table; the
MinIO check is `backend/src/__tests__/minio.ts` (`minioUp`).
The only skips CI allows are for the gitignored client data (`data/`, the
source workbooks), which CI never has (CLAUDE.md rule 10). Because CI can't see
that fixture, the local loader (`packages/engine/src/testing/client-catchment-fixture.ts`)
refuses an extract made by an older importer (`extractFormat` missing or not
the loader's `EXPECTED_EXTRACT_FORMAT`) with a "re-extract" message rather than
letting it fail as engine drift; the bump rule is in
`scripts/wbt-import/README.md` § Extract format.

## Coverage

`pnpm test:coverage` runs the unit tests of the engine, backend and frontend
with v8 coverage and prints a table: each workspace's lines, branches and
functions, then the files with the most lines no test reaches
(`scripts/coverage-report/summary.mjs`). `pnpm test:backend:db:coverage` does
the same for the DB tests (needs `dev:db:up`; a full DB run, so the CI rule
above applies: let the workflow run it). The HTML reports land in
`packages/engine/coverage/`, `backend/coverage/unit/`, `backend/coverage/db/`
and `frontend/coverage/` (gitignored).

It is a report, never a gate: no thresholds, because a number to hit invites
tests written for the number. Read it for code nothing reaches, then decide
whether that code needs a test.

The `Coverage` workflow (`.github/workflows/coverage.yml`) runs both every
Monday, on demand, and on a PR that changes the coverage setup, and writes the
table to the run's summary with the HTML as an artifact. It stays out of
`ci.yml` because coverage costs about 27 % more wall clock (engine: 2 min 37 s
→ 3 min 19 s) and the unit and DB jobs are already CI's slowest.

The cost isn't even: CPU-heavy code pays most. Delineation's tests take about
1 s in CI's DB job and 3–6 s under coverage, the role ladder's route sweeps
and the engine-backed runs 2.5–3.5 s and 5–6.5 s. So no project leans on
vitest's 5 s default timeout: neither the unit nor the DB tests make a
wall-clock claim (the perf projects do), and both set a 60 s
`testTimeout`/`hookTimeout` that only catches a hang
(`backend/vitest.config.ts`). Until 2026-10 the DB project had the default,
and the Coverage workflow failed on whichever runner was slow that day. A
backend coverage run (`--coverage`) multiplies the unit project's hang guards
(tests and hooks) by the factor in `scripts/coverage-slowdown.mjs`, and
exposes it as `COVERAGE_SLOWDOWN` for a test that sets its own: the example catchments' GR4J fit (`scripts/examples/catchments.test.ts`)
took about 100 s of its 120 s guard under coverage, and went over it on a
slower runner (PR #570). A timeout written on a test as a plain number
replaces the scaled guard with an unscaled one, so it is tighter under
coverage than no timeout at all: the precomputed channels' tests
(`delineation/channelArchive.test.ts`) each carried a literal 60 s, the
project's own figure, took 113–135 s as a file under coverage on a fast runner
and failed the weekly run on six slower ones (2026-11-09 to 2026-12-15,
"Test timed out in 60000ms"). They now carry none and build the archive once
between them.

So the rule, for the engine's and the backend's unit tests (the engine's fuzz
shards included): a test or hook either sets no timeout, or multiplies its own
by `COVERAGE_SLOWDOWN`, imported from the workspace's helper
(`packages/engine/src/testing/coverageSlowdown.ts`,
`backend/src/__tests__/coverageSlowdown.ts`):

```ts
it('holds every invariant over 300 random networks', () => { … }, 300_000 * COVERAGE_SLOWDOWN);
```

`scripts/guards/coverage_timeouts.mjs` (`pnpm test:guards`) reads every test
file of those projects and fails on a timeout with a number in it and no
factor, naming the file and line. The perf projects (`*.perf.test.ts`) are
exempt, since they never run under coverage, and so are the backend's DB tests,
whose project sets one flat 60 s. Its `PENDING` list (empty today) is for a
file that can't be converted in the change that finds it; a listed file that
no longer needs it fails the guard, so the list only shrinks.

The factor is 12 (it was 4 until 2026-12-25). v8 coverage counts every block
it enters, so what it costs follows how tight the code's loops are: about 1.3×
over a whole suite, about 7× for the stepwise GR4J fit, and 11.4× for the DEM
routing behind the precomputed channels (4.0 s → 45.7 s, the file alone on one
machine). 4 was a fair figure for a suite and under what the hot loops pay; it
held because most guards are many times their test's plain run time. 12 is the
worst clean measurement rounded up, so a test inside its guard without
coverage stays inside it with coverage. A larger factor costs a passing run
nothing: it only sets how long a hung test waits before it fails. That is also
why the long files are expected to be long: `model/examples.zones.test.ts`
(nine tests, most of them several GR4J fits and runs of one example catchment)
takes 253–436 s under coverage in CI, runner to runner,
`calibrate/locations.test.ts` 196–500 s and
`delineation/subcatchments.test.ts` 108–194 s;
all of it is the model's and the routing's inner loops with a counter on every
block, none of it waiting. The engine does the same
(`packages/engine/vitest.config.ts`): the stepwise fit at every gauge
(`calibrate/locations.test.ts`) took roughly a minute in CI's unit job and
about 500 s under coverage, past its 240 s guard until the guard scaled; it
then ran 96–127 s alone and timed out under a full local `pnpm test`, so issue
#772 split it into one test per option (six GR4J fits each) on a three-year
record instead of five: about 35 s each alone. A
test that records what its requests do keeps the record per request
(`role-ladder.db.test.ts` carries it in an `AsyncLocalStorage`), so a request
still running after its test ends can't fail the next one.

What it can't see:

- **e2e.** Playwright drives a production build with no coverage counters, so
  the frontend's figure (about 42 % of lines) is its unit tests alone; most
  components are tested by e2e specs instead.
- **The backend's routes from the unit run.** They are reached by the DB tests
  over HTTP, so read the `backend (db)` report for them, not `backend (unit)`
  (about 52 %).
- **Test helpers.** The engine's `src/testing/` and the backend's
  `src/__tests__/` are left out.

## Fresh clone

The frontend's tsconfig extends `$app/tsconfig`, which `svelte-kit sync`
writes into `frontend/node_modules/$app/` (SvelteKit 3). Without it Vitest's
dependency optimizer stops at "Tsconfig not found" and no frontend test runs.
So the frontend runs the sync on every `pnpm install` (its `prepare` script)
and again before `pnpm test` and `pnpm test:coverage`; before 2026-11-02 only
`pnpm check` ran it, and a job that tested without checking first (CI's
`test-west`) failed on a fresh checkout.

`.github/workflows/fresh-clone.yml` holds the V1 promise that a fresh clone
runs with `pnpm run setup && pnpm dev` and nothing else (plan.md Phase 1
acceptance). On a clean checkout with a cold pnpm store it runs `pnpm run setup`
unchanged (install, Postgres, migrations, every synthetic reference import,
Mailpit, MinIO), starts `pnpm dev`, and waits until the backend's `/health`
on :3001 answers `{"ok":true}` and the frontend on :7777 serves the SPA shell
and compiles the root layout; then it stops both and the containers. The one
difference from a laptop is where the service images come from: Docker Hub's
and ECR Public's anonymous limits refused CI's runners (issues #492, #521),
so the job loads ci.yml's cached image tarballs (`scripts/ci/service-image.sh`)
and points `COMPOSE_FILE` at the overrides, and every `docker compose` call in
the scripts runs as written.

It runs `pnpm run setup`, never `pnpm setup`: `setup` is one of pnpm's own
commands (it adds pnpm to your shell profile), and pnpm runs its own command
before a script of the same name, so a bare `pnpm setup` installs nothing
and starts nothing. The first run of this job caught exactly that. `pnpm
test:scripts` refuses a bare `pnpm setup` (or any other root script a pnpm
command shadows) in a tracked doc, workflow or script.

It isn't in `ci.yml` or behind `CI gate`: ci.yml's jobs already install,
migrate and build on every PR, and a full setup from a cold store takes
several minutes. It runs on a PR or a push to `main` that touches what setup
and dev depend on (the root and workspace `package.json`s, the lockfile,
`docker-compose.yml`, `dev/`, `backend/scripts/`, `backend/fixtures/`, the
backend's dev config and server entry, the committed `.env.development`
files, the frontend's Vite and Svelte config, the workflow itself), every
Monday for drift no diff shows (runner image, Docker, the npm registry), and
by hand (`gh workflow run fresh-clone.yml`). Locally, the same check is
`pnpm run setup && pnpm dev` in a fresh clone; never run `pnpm run setup` in a
checkout you share with other sessions.

## Engine end-to-end tests

`packages/engine/src/e2e/` holds whole-run tests of the engine, one file set per
area (`demand`, `rain`, `network`, `balance`, `ewr`, `outputs`, `calibration`; then `cross` for
features together, `edge` for long, tiny, huge and boundary-date runs, `deep` for the off-takes
and allocations, `open` for questions the first round left, `caps` for the allocation cap
around its licences' dates and the off-takes into a capped unit, engine 1.70.0, #393):
small invented catchments run through `runModel` (or `calibrate`, the outlook,
a resumed run), checked against values worked by hand, or by a small
re-derivation inside the test, from docs/model.md, never against what the
engine returned before. The `*.differential.e2e.test.ts` files replay the
documented formulas over a few hundred random networks. `*.regressions.e2e.test.ts`
pin the bugs the suite found (engine 1.69.0, errata ER-13 … ER-29),
`deep.transfers.e2e.test.ts` replays dam rules' rounds (§2.6) from the docs
over 600 random multi-source networks, and
`network.offtakeDecisions.e2e.test.ts` the decisions of engine 1.70.0
(issue #90 Q25–Q27: proportional rationing within a priority for off-takes
and dam rules, with split-invariance property tests (several sources into one
receiver too), dam rules' rounds handing on room a dry source can't fill, and
the warning about a licence entered twice; a fixed release counted in full in a room into a dam,
with a no-overfill property test over both paths; the pass-inflow target an
off-take keeps). They run in
`pnpm test` (a few seconds in all); run one area with
`pnpm -C packages/engine exec vitest run src/e2e/<area>`.

## Golden fingerprints

A test that pins a whole run's output ("this must not change") uses
`packages/engine/src/testing/golden.ts`, not a hash of every value's bits:
the same code gives last-bit different floats on macOS arm64 and on CI's
Linux (the rain forcing guard of issue #553 passed on one and failed on the
other). It keeps the shape exact (which series, their lengths, the summary's
text) and compares the numbers by sums, sums of squares and position-weighted
sums at 1e-9 relative: platform noise is around 1e-13, while a 0.001 mm
change of one day's rain fails it. `runoff/unitRain.golden.test.ts` and the
golden block of `runoff/stationForcing.test.ts` use it; `GOLDEN_PRINT=1`
prints a test's values. Pin values on a commit from before the change they
guard, so the pin proves "unchanged", not "the same as now".

A result that isn't a run, such as a calibration report, uses the same
file's `reportGolden` and `reportDiff`: its JSON with the numbers blanked,
exact, and each number compared on its own at 1e-9 relative. Moments don't
suit it: a report's few statistics sit beside volumes and day counts, so
the sum hides a change to one of them (one report's numbers summed to
about 4e7). `calibrate/prior-calibrate.test.ts` pins the prior-off
calibrations this way, in `packages/engine/fixtures/prior-off-calibration.golden.json`
(`GOLDEN_WRITE=1` rewrites it). An exact hash taken on a Mac failed on CI's
Linux (run 40775756367); the fitted parameters do agree to the bit there,
so that test pins them exactly beside the report.

`calibrate/locations.legacy.test.ts` (the legacy guard of calibration
locations, issue #659) pinned sha256 digests of every run series and fit
score, and failed 9 of 11 on macOS arm64 while CI's x64 passed. It is the
same libm effect (GR4J's `**` and `tanh` feed every store), not a behaviour
change: engine 1.109.0 and current main give byte-identical JSON on one Mac
(the one exception is the documented stale-site fit, CZ2). It now pins
`goldenFingerprint` moments per series and `reportGolden` per fit, plus the
fitted parameters to the bit, in `packages/engine/fixtures/locations-legacy.golden.json`
(made from 3aa2338af, engine 1.109.0; `GOLDEN_WRITE=1` rewrites it). It
passes on macOS arm64 and Linux x64 (Node 24); a 0.01 mm change to one pan
value fails 9 of its 11 tests. To check x64 from a Mac:
`docker run --platform linux/amd64 -v "$PWD":/w -w /w/packages/engine node:24 npx vitest run <file>`
after a `pnpm install` inside that container. Don't hash model output with
`sha256(JSON.stringify(...))` in a test.

## A run's output, pinned to the bit

`packages/engine/src/outputBits.test.ts` (in `pnpm test`, about 2 s) hashes
the float64 bits of every number `runModel` returns on twenty runs (the
invented catchment in each allocation mode and resumed from a snapshot, a
capped fixture network, ten seeded random networks, and three runs of one
catchment built to enter the allocation paths the others miss: a full
allocation with demand objects and no demand factor, a water year with no
licence in force, a take at a river intake, a forecast tail, and that run
resumed without a cap, plainly and as an outlook reads the snapshot; each of
the three first asserts on its output that the path ran) and compares the hashes
with `packages/engine/fixtures/output-bits.pins.json`, the series together
and each summary field apart, so a failure names the field
(`summary.allocations`). It is there for changes that must move no figure
(moving a day loop into a function of its own, engine-audit.md § Day loops
and kept objects, or any refactor of a summary builder): a changed order of
additions fails it where a tolerance would let it through. When it fails,
the change moved a figure. Regenerate the pins only together with an
`ENGINE_VERSION` bump, for a change that is meant to move figures:
`OUTPUT_BITS=write pnpm -C packages/engine exec vitest run --project unit src/outputBits.test.ts`,
and say in the commit which fields moved and why. It runs on linux/x64 only
(CI's platform): the last bits differ on macOS arm64 (issue #553).

The same file pins seventeen results of the builders a run does not call (the
rain record's zero runs and check periods, the CHIRPS fit's keep-dry guard,
the accumulation windows, the flow gap filling, the fit scores, the
recession analysis and its hold-out, an ensemble member's measures, an
outlook member's season, the farm projection, the forecast summary, the
limit-bound replay the cap tests read on two inputs, the water-year classes,
the run comparison's shared days and the heavy-day share), on invented
records of twelve years (28 for the classes) and the invented catchment,
each field of a result hashed apart and compared with
`packages/engine/fixtures/output-bits.builders.pins.json`. Each case
first asserts on its result that the loop it is there for ran. The same rule
holds: a failure means the change moved a figure, and
`OUTPUT_BITS=write-builders` in place of `write` in the command above
rewrites only this second file (`write` rewrites both). Run the whole file
when writing: a `-t` filter in write mode drops the cases it skips from the
pins.

A pin sees a changed order of additions only where the case's values make the
rounding depend on it: whole numbers, a sum with one value in it, or a result
rounded afterwards hide it. When you add a case, reverse its loop in a scratch
copy and see the pin fail; if it doesn't, give the case other values. The
file's "hold sums that show a changed order" tests do this for the builders
that only add up the days they are given (the same days, backwards, must
change the sum's last bits); the rest were probed once, with the result per
builder in [engine-audit.md § Day loops and kept
objects](./engine-audit.md#day-loops-and-kept-objects-v2-issue-973).

## When two runs of one input differ

Three tests compare a run with another run of the same input, and each has
failed on a loaded CI runner without a code change (issue #973). Each one's failure message says where the
runs differ, so read it before re-running the job, and paste it into the
issue:

| Test | What the message names |
|---|---|
| `packages/engine/src/allocations/baseline.test.ts` | the series and day, else the top-level summary field (`seed 36 summary.unitEwr`) |
| `backend/src/runs/reproducible.db.test.ts` | the first summary path with both values, and which of the stored run and the re-run a third run matches |
| every test that calls `checkResume` (`packages/engine/src/testing/warmstartInvariants.ts`; `warmstart/warmstart.test.ts` and the other tests of capture and resume) | see below |

`checkResume` fails in one of two ways. `capturing at <date> changed the
run` compares the capture run's JSON with the uninterrupted run's, the
summary included, so by itself it doesn't say a series differed. It is
followed by `outputDifference`'s line and by which run a third run of the
same input matches:

```
capturing at 2006-10-01 changed the run: series b/dam_storage on day 2192 (2006-10-02):
  41250.5 [0x40e4245000000000] vs 41250.50000000001 [0x40e4245000000001]
  (capture run vs uninterrupted run; a third run matches the uninterrupted run)
```

(one line in the real message; the figures here are invented). The series is `<node id>/<key>`,
`(catchment)` for a catchment series; the day is the run's day index and its
date; each value is followed by its float64 bits, so a last-bit difference
and `-0` against `0` both show. When no series differs it names the first
field by its path instead (`output.summary.farms[0].avgSuppliedM3Day: …`), a
key only one run has, or the same keys in another order. `resumed at <date>:
…` is the resumed run against the uninterrupted run's tail, with the days
after the snapshot, the run day, the date and both values the same way.

What the message tells you: a whole series shifted to another unit's values
points at a loop that read the wrong unit's arrays (the V1 fault of
[engine-audit.md](./engine-audit.md), a V8 miscompile); a summary row whose
float figures are another row's while its counts are its own is V2's
pattern; one value off in its last bit points at arithmetic; a `-0`, a
missing key or another key order points at the summary's own code. "A third
run matches the uninterrupted run" means the capture run was the odd one
out, though the first run of an input can be the wrong one too.

One case is reproduced and worked around, without its mechanism being known
([engine-audit.md V2](./engine-audit.md#findings)). Under `node
--stress-compaction` a run now and then gave the first unit's row of
`summary.unitEwr` the next unit's required, met and outflow volumes, with
its own count of days not met and every series unchanged. It is not V1's
fault: the loop read the right arrays and its sums were right (a copy taken
before the row was built proved it), and V1's deopt stress never showed it.
It is V8's Maglev code, entered by on-stack replacement in the day loop
and compiled in the background (each of `--no-maglev`, `--no-use-osr`,
`--no-concurrent-recompilation` and `--no-lazy-feedback-allocation` stops
it), and the first row's floats change at the moment the next row's object
literal is built, not around a garbage collection. Moving the loop
out of the function that builds the row stopped it (0 of 720 stressed runs
against about 20 of 720, and 0 of 360 against about 110 of 360 with
`--single-threaded-gc` added). The V8 change at fault is not identified, and
Node 26.15.1 did not fail. That fits all four CI failures, but their messages
didn't name the field, so the link is inferred. The other stresses tried
(the flags and counts are in issue #973 and PRs #978 and #983) showed
nothing on linux/x64, and the engine gives the same bytes on every V8 tier.

If one of these tests fails again, read the message first. Day loops that
sit inside a per-unit or per-site callback (or run once per unit) and read
an object's arrays, V1's shape, are listed below because V1 was real and
they are where a fault of V1's kind would land. **Don't reshape any of them
without a failure that points at it**, and keep the figures the same to the
bit if one does. Since V2 turned out not to be V1's mechanism, this may be
the wrong list for the next failure: V2's own shape is a function that
builds a result object with float fields after a long loop, while an
earlier result from the same code is still held (a named top-level
function fails like a callback: 84 of 360 stressed runs). The drought restriction
summary's two per-unit callbacks (`run.ts` `restrictionSummary`) had it and
now take their sums from `restrictedCutOver`.

| Loop | What it feeds |
|---|---|
| `runoff/simulate.ts:343` (`units.forEach`: `tr.qMm[t]`, `tr.aetMm[t]`, `u.rainMm[t]`) | each unit's runoff and the catchment's natural flow, so every figure downstream; the closest to V1's shape |
| `runoff/simulate.ts:167` (`simulateRunoff`: `forcing.rainMm[t]`, `forcing.petMm[t]`, once per land unit) | each unit's GR4J trace; a capture day takes a branch (`t === opts.captureAt`) no earlier run took |
| `run.ts` `restrictedCutOver` (its own function since 2026-12-25, engine-audit.md V2) | the drought restriction summary's cut and days by level, per unit |
| `run.ts` `coverVolumeOver` (its own function, engine-audit.md § Day loops and kept objects) | the land-cover reduction volumes per unit and class |
| `run.ts:3616`, `run.ts:3635` | each farm's gross demand on a daily A-pan, and its demand factors |
| `network/ewrSplit.ts:144` | each unit's runoff volume for the EWR split |
| `network/curtailment.ts:116`, `network/curtailment.ts:199` | a farm's consumptive share; the days an EWR site was not met |
| `reserve/riverMeasures.ts:79` | the days a site's EWR failed while units were served |
| `reserve/assurance.ts:507` | a Reserve site's monthly natural and impacted volumes |
| `network/ewr.ts:65` | the EWR compliance grid per site |
| `network/boreholes.ts:289` | a unit's running groundwater total and annual use |
| `allocations/intake.ts:109` | a unit's river intake series |
| `allocations/mode.ts` `abstractionDemandOver` (its own function since 2026-12-26, engine-audit.md § Day loops and kept objects) | a unit's demand under a full allocation |
| `calibrate/priorTarget.ts:91` | the area-weighted mean rain of a calibration location's units |
| `network/yield.ts:172`, `network/yield.ts:353`, `network/yield.ts:379` | a dam's demand by month, failure days and inflow in the yield search |

Line numbers are as of engine 1.126.2 (`run.ts`'s as of 2026-12-25). `simulateRunoff`'s loop stressed
alone (600 rounds a flag) never went wrong, and in 2 880 stressed full runs
nothing but `summary.unitEwr` differed.

## Why the slow ones are shaped the way they are

- **Engine random soak** (`packages/engine/src/fuzz/`): checkAll on 400 seeds
  with GR4J runoff (the only model since engine 1.0.0, which dropped the
  legacy shards), about four model runs per case. One vitest file runs in one
  worker, so it is split into 4 shard files (`fuzz/gr4j.1–4.test.ts`, through
  `fuzz/shard.ts`); the pinned regression seeds stay in
  `run.invariants.test.ts`. Its allocation volumes are drawn blind to the
  demand, so few caps run out mid-year: `fuzz/capRunsOut.test.ts` (unit
  project, 40 seeds, two runs each, about 4 s) sizes a cap from each random
  network's own use, so the volume runs out and the unit goes short, and
  holds the `allocations` self-check and the summary's bound days there
  (engine-errata.md ER-48). Soak with
  `FUZZ_CASES=20000 pnpm -C packages/engine exec vitest run src/fuzz`
  (2026-09-26, engine 1.0.0: 20 000 cases clean with `FUZZ_MAX_FAILURES=100`).
  The web release runs it at 1 600 cases (`scripts/release/engine-build.mjs`,
  `deploy-frontend.yml`). Each shard's timeout is a hang guard, not a
  budget: `FUZZ_MS_PER_CASE` a case (0.6 s by default, about 3x a case
  alone; never under 2 minutes; `fuzz/shard.ts` `shardTimeoutMs`), and the
  release raises it to 2 s a case (`RELEASE_MS_PER_CASE`), since a slow
  runner at ~0.4 s a case once timed out `web@0.1.6`'s shards with every
  invariant holding. The shards are their own vitest project, `fuzz`
  (`packages/engine/vitest.config.ts`), which `pnpm test`, `test:coverage`,
  `test:changed` and the release's soak run with `unit`: `sequence.groupOrder`
  starts them only once the `unit` group has finished, one worker a shard and
  at most one fewer than the machine's cores (4 shards on a 4-core CI runner,
  under coverage, each ran past the guard; `taskset -c 0-1` reproduces it).
  Inside `unit` they had run beside the engine's other heavy files, one worker
  per thread (`pnpm test` runs the engine before the frontend and backend,
  which import it, so its own files are the competition): 54–57 s a shard on the
  16-thread laptop, and 115–148 s against the 120 s guard when the laptop was
  busy with other work too, timing out with every invariant holding (issue
  #586 R4-D). After `unit` they take 27–30 s. The timeout stays a hang guard:
  the work didn't change, the contention did. The
  determinism check compares outputs value by value (`sameOutput`), not by
  serialising them twice, which cost as much as a run. A shard is fixed,
  CPU-bound work, not a wait: 2026-10-02, shard 2 took 17 s alone, 34 s with
  the four shards side by side and about 20 s at a load average near 40,
  against its 120 s limit, and no seed passed 0.8 s. Each shard is itself
  cut into tests of 25 seeds (`CHUNK`, `chunkRanges`), run one after another
  in the shard's worker: on main's CI run 41083075763 (2026-10-30) a slow
  runner took the whole job from ~15 min to 45 min, and three 100-seed shard
  tests passed the 120 s guard with every invariant holding. The 400 seeds
  are the same; a 25-seed test takes 2.5–6 s alone on the 16-thread laptop
  (a 100-seed shard 15 s), so a runner several times slower stays well inside
  it. `FUZZ_MAX_FAILURES` caps the failures each test reports.
- **Recovering GR4J parameters** (`packages/engine/src/calibrate/calibrate.test.ts`,
  "recovers known GR4J parameters"): one calibration at 2 500 model runs,
  ~6 s in its file. It ran 5 000 until that CI run took it to 176 s; across
  seeds 1–12, 2 500 recovers X1, X3 and X4 inside the same tolerances with the
  same margins as 5 000 (worst X3 3.0 % against 3.3 %, X4 0.099 against 0.101
  days, KGE′ 0.9936 against 0.9966), so the larger budget proved nothing more.
- **Loading the Lambda entry points** (`backend/src/config/production.security.test.ts`):
  the test starts each Lambda's entry point to show it runs the production
  config check at init. It imports esbuild bundles of them natively (the same
  build its env-read inventory reads), not the source through vitest's module
  runner, which transformed the whole backend and the engine's source on the
  shared Vite server: ~3 s alone, and a timeout beside a full `pnpm test` on
  a loaded machine (2026-10-02). A test that needs a whole entry point's
  graph, fresh for each case, should do the same rather than `vi.resetModules()`
  and re-import it.
- **Forecast-mode prefix stability** (`packages/engine/src/forecast.invariants.test.ts`,
  WP-2.12): 40 random networks with a forecast tail in `pnpm test`, as four
  tests of 10 seeds (2–3.5 s each alone, ~11 s in all; three model runs a
  case). One 40-seed test passed the 120 s guard on the slow CI run above. Soak with `FORECAST_FUZZ_CASES=20000 pnpm -C
  packages/engine exec vitest run src/forecast.invariants.test.ts` (about
  21 minutes, one worker; 2026-09-26: 20 000 cases clean once two seeds'
  invalid inputs were told apart).
- **Workbook parity** (`frontend/src/lib/spreadsheet/import/sourceWorkbooks.test.ts`):
  local only (it skips without the client workbooks and Python/openpyxl); each
  case spawns `extract_project.py`, which takes tens of seconds on a large
  workbook, so the cases run concurrently.
- **Backend db suite**: runs serially (one Postgres test database). It took
  ~5 min until the RLS role functions moved to PL/pgSQL (026, security.md:
  policies were re-planning them for every row) and passwords were hashed at
  the cheapest settings under vitest (`auth/password.ts`, now Argon2id's
  smallest parameters; the e2e API server too, with `PASSWORD_HASH_FAST=1`,
  e2e/README.md; production's elsewhere).
- **DB test files share the job queue, so each cleans up the jobs it
  queues.** Claim, tick and purge are global on purpose, and the files run
  one after another on one database, so a job one file leaves pending is
  claimed by the next file's `runTick` and shows up in its counts (a
  leftover yield, outlook, sweep and alert job made feeds.db.test.ts's
  "Run now" tick finish 5 jobs, not 1, whenever the file that left them
  happened to run first). A file that queues a job (a re-run, yield,
  outlook, sweep, calibration, report …) runs it (`runTick`) or retires it
  (`retirePendingJobs(projectId)` in `__tests__/helpers.ts`;
  `clearLadderJobs(ctx)` after `buildLadder`) before it ends. The guard is
  `backend/src/__tests__/db-setup.ts`, a per-file setup of the `db` and
  `perf-db` projects: after every file it fails that file if any job is
  still queued, retrying or running, naming each kind and project, then
  retires them so only the leaking file fails. It runs after the file's own
  `afterAll` (`sequence.hooks: 'stack'`, pinned in `backend/vitest.config.ts`);
  `__tests__/db-setup.db.test.ts` checks that order and the guard itself.
  The same guard covers the notice queues, which the tick also drains
  globally: a file that leaves a `pack_notice`, `erratum_notice` or
  `alert_delivery` pending, sending or waiting for the digest fails, so a
  file that issues or withdraws a pack, sweeps an erratum or fires an alert
  sends the mail (`runTick`) or settles it
  (`settlePendingNotices(projectId)` in `__tests__/helpers.ts`).
  It covers enabled data feeds too: the tick's scheduler queues every due
  feed in the database, so a CHIRPS feed one file left on was fetched by a
  later file's `runTick` and its cached cells landed in
  `feeds/productCache.db.test.ts`'s counts (PR #655). A file that makes
  feeds calls `disableFeedsAfterFile()` (`__tests__/helpers.ts`) at its top
  level, and a file that fills the CHIRPS cell cache empties it
  (`chirps_cell_year`, `chirps_file`, `chirps_cell_stale`) when it ends.
- **e2e ticks are scoped to the test's own projects.** Playwright's workers
  share one e2e database and run in parallel, so unlike the DB files an e2e
  test can't count on nobody else ticking: `runJobsTick` requires the
  test's `projects` and claims only their jobs (`worker.ts --once --project
  <id>`, `app_claim_jobs(limit, lease, projects)`, e2e/README.md § Rules for
  writing specs). Production and the DB tests' `runTick` stay global.
- A new test that loops over many random or real inputs should follow the
  same pattern: shard it across files, or run its child processes
  concurrently, rather than one long `it` in one file.
- **Big or repeated fixtures in db tests**: build state that isn't under
  test in one SQL statement (`asOwner` + `generate_series`), not through
  dozens of API calls, and make N of a thing from as few model runs as the
  assertion needs (a saved run is ~50 ms, mostly writing its ~200 `run_series`
  rows under RLS). The 413 export test and the 12-publication cap test were
  close to vitest's 5 s default under load until they did (8 × 60 000-value
  PUTs → one INSERT; 13 runs → 3 runs published 13 times). Size the fixture,
  not the timeout. A test about how a run's inputs are stored, not about the
  model, cuts its example catchment to two years (`runs/reproducible`,
  `series/apanDaily`). The DB tests share one database that grows as the
  suite runs, so a test that scans the whole schema scans only columns that
  could hold what it looks for: `auth/personal-data.security` skips number
  arrays, whose text casts of every stored run timed out its deletion check
  late in CI's suite.
- **Long e2e journeys**: Playwright gives each test 30 s. A UI step (a
  click, a fill, an expect) is ~30 ms of Playwright's own work on an idle
  laptop and three to four times that beside five other workers, so a test of
  ~165 steps, the old golden path, timed out on its length alone with no slow
  step in it (issue #138). Keep a test to a few dozen steps and arrange the
  rest through the API; the golden path is now four tests
  ([e2e/README.md § The golden path](../e2e/README.md#the-golden-path)).
  Split the journey, not the budget.
