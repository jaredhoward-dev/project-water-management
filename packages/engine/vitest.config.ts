import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { coverageSlowdown as coverageFactor } from '../../scripts/coverage-slowdown.mjs';
import { testTimeZone } from '../../scripts/test-tz.mjs';

// Three projects:
//   unit — correctness only, no wall-clock assertions (`pnpm test`).
//   fuzz — the random-network soak's shard files (`src/fuzz/gr4j.*.test.ts`),
//          also in `pnpm test`, run after unit (see the project).
//   perf — timing budgets (`*.perf.test.ts`), run serially with a
//          median-of-several sampling so a loaded machine doesn't produce a
//          flake (`pnpm test:perf`, root `pnpm test:engine:perf`).
// v8 coverage slows CPU-bound code several times over (the stepwise fit at
// every gauge, calibrate/locations.test.ts: ~70 s in CI's unit job, past its
// 240 s hang guard under coverage, ~500 s). The unit timeouts only catch a
// hang, so a coverage run scales them, and tests with their own guard read
// COVERAGE_SLOWDOWN the same way (as backend/vitest.config.ts does;
// src/testing/coverageSlowdown.ts, and scripts/guards/coverage_timeouts.mjs
// refuses a test's or hook's timeout that isn't multiplied by it). The factor
// and what it was measured from: scripts/coverage-slowdown.mjs.
const coverageSlowdown = coverageFactor();

// At most four workers, leaving a core for vitest, for the unit project and
// the fuzz shards alike (backend/vitest.config.ts has the same rule). On CI's
// 4-core runners that is 3, vitest's own default, so CI is unchanged. On a
// many-core laptop the default (a worker a core) ran the unit project past
// `heavy`'s 6 GB memory cap: measured 2026-12-25 on 16 cores (Node 24.15,
// cgroup memory.peak), 15 workers were OOM-killed at 6 GB 17 s in; 4 workers
// peaked at 3.2 GB (a worker up to ~0.85 GB) and the whole `pnpm test:engine`
// took 4 min 40 s. The root `pnpm test` then peaked at 4.3 GB (while the
// frontend and backend ran side by side), and at 3.7 GB once the frontend
// took the same cap (frontend/vitest.config.ts). `--maxWorkers=<n>` on the
// command line still overrides it. docs/testing.md § Memory.
const workerCap = Math.max(1, Math.min(4, availableParallelism() - 1));

export default defineConfig({
	test: {
		// TZ: a skewed time zone for every project (CLAUDE.md rule 7; scripts/test-tz.mjs).
		env: { COVERAGE_SLOWDOWN: String(coverageSlowdown), TZ: testTimeZone() },
		// Coverage (`pnpm test:coverage`, CI's step summary): a report, not a
		// gate. No thresholds, on purpose: a number to hit invites tests written
		// for the number. Read it for what no test reaches (docs/testing.md
		// § Coverage).
		coverage: {
			provider: 'v8',
			include: ['src/**/*.ts'],
			exclude: ['src/**/*.test.ts', 'src/testing/**'],
			reporter: ['text-summary', 'json-summary', 'html']
		},
		projects: [
			{
				test: {
					name: 'unit',
					environment: 'node',
					include: ['src/**/*.test.ts'],
					exclude: ['node_modules/**', 'src/**/*.perf.test.ts', 'src/fuzz/gr4j.*.test.ts'],
					// No wall-clock assertion here (that is the perf project's job), so
					// the timeout only catches a hang. Vitest 2 never timed out a
					// synchronous test; vitest 4+ fails one that returns after the
					// timeout. The fuzz and invariant tests run the engine synchronously
					// over hundreds of random networks: ~2–10 s alone, and up to ~40 s
					// with every file in parallel on a loaded machine, past the default
					// 5 s. The heaviest set their own (up to 600 s), times COVERAGE_SLOWDOWN.
					testTimeout: 120_000 * coverageSlowdown,
					// Hooks keep vitest's 10 s, scaled the same way.
					hookTimeout: 10_000 * coverageSlowdown,
					// The memory cap (workerCap, above).
					maxWorkers: workerCap
				}
			},
			{
				test: {
					name: 'fuzz',
					environment: 'node',
					// The soak's shards (src/fuzz/shard.ts). Each is fixed CPU work, ~12 s
					// alone, held to a 120 s hang guard. Inside the unit project they ran
					// beside the engine's other heavy files, one worker per thread (the
					// root `pnpm test` runs the engine before the frontend and backend,
					// which import it, so that is the contention), and on a laptop already
					// busy with other work a shard took 115–148 s and timed out with every
					// invariant holding (issue #586 R4-D). groupOrder 1 starts them only
					// once the unit group has finished, one worker a shard: they never
					// compete with the engine's own files or with each other. The shard
					// helpers' own tests (shard.test.ts) stay in unit.
					include: ['src/fuzz/gr4j.*.test.ts'],
					sequence: { groupOrder: 1 },
					// One shard a core, leaving one for vitest itself: four workers on a
					// 4-core CI runner, under coverage's instrumentation, shared the CPU and
					// each ran past its hang guard (the Coverage workflow on #587;
					// reproduced with `taskset -c 0-1`, 180–195 s a shard against ~12 s alone).
					maxWorkers: workerCap,
					// Each shard sets its own timeout (shardTimeoutMs, times
					// COVERAGE_SLOWDOWN); this is the rest's.
					testTimeout: 120_000 * coverageSlowdown
				}
			},
			{
				test: {
					name: 'perf',
					environment: 'node',
					include: ['src/**/*.perf.test.ts'],
					// Timing runs share the machine's CPU; don't let them race each
					// other: one worker, files one after another (see the backend db
					// project, backend/vitest.config.ts).
					fileParallelism: false,
					maxWorkers: 1,
					// The budgets are the tests' own assertions on medians; a test also
					// times the slow path it compares against (the outlook's re-run
					// path: ~7 s in all), which vitest 4+ holds to the 5 s default.
					testTimeout: 120_000
				}
			}
		]
	}
});
