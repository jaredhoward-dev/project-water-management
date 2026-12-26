import { availableParallelism } from 'node:os';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';
import { testTimeZone } from '../scripts/test-tz.mjs';

// Separate from vite.config.ts so the SvelteKit plugin (which needs a full
// dev-server lifecycle) isn't pulled into the Vitest runtime. The plain Svelte
// plugin is enough to compile runes in `.svelte.ts` modules. Tests that touch
// SvelteKit virtual modules like `$app/env/public` mock them with
// `vi.mock()` instead. `#lib/…` resolves through package.json `imports`.

// At most four workers, leaving a core for vitest: the engine's and the
// backend's rule (packages/engine/vitest.config.ts, backend/vitest.config.ts).
// On CI's 4-core runners that is 3, vitest's own default (cores − 1), so CI is
// unchanged. Both projects share it: vitest refuses two projects in one
// `sequence.groupOrder` with different `maxWorkers`. Measured 2026-12-25 on 16
// cores (Node 24.15, cgroup memory.peak, this suite alone, 631 files):
//   15 workers (vitest's default)  2.4 GB  40 s (the first run, cold transforms)
//    8 workers                     2.5 GB  34 s
//    4 workers                     1.7 GB  49 s
// These tests are light (the node environment, no DOM; a worker stays under
// 0.6 GB) and most of the time is imports, so the cap is not what keeps this
// suite alive, as it is for the engine: it takes 0.7 GB off the stretch of the
// root `pnpm test` where this suite runs beside the backend's four workers,
// for about 10 s here that the root run never sees (the backend takes longer):
// the root run peaked at 4.3 GB before and 3.7 GB after, in 7 min 20 s both
// times, 2.3 GB under `heavy`'s 6 GB cap.
// `--maxWorkers=<n>` on the command line still overrides it.
// docs/testing.md § Memory.
const workerCap = Math.max(1, Math.min(4, availableParallelism() - 1));

export default defineConfig({
	plugins: [svelte({ compilerOptions: { runes: true } })],
	resolve: {
		conditions: ['browser']
	},
	test: {
		environment: 'node',
		// A skewed time zone for every project (CLAUDE.md rule 7; scripts/test-tz.mjs).
		env: { TZ: testTimeZone() },
		// The memory cap (workerCap, above), for both projects.
		maxWorkers: workerCap,
		// Coverage (`pnpm test:coverage`, CI's step summary): a report, not a
		// gate. No thresholds, on purpose: a number to hit invites tests written
		// for the number. Read it for what no test reaches (docs/testing.md
		// § Coverage).
		// art.generated.ts: the landing page's generated art data.
		coverage: {
			provider: 'v8',
			include: ['src/**/*.{ts,svelte}'],
			exclude: ['src/**/*.test.ts', 'src/**/__fixtures__/**', 'src/lib/components/landing/art.generated.ts'],
			reporter: ['text-summary', 'json-summary', 'html']
		},
		// Two projects. Under `environment: 'node'` vite-plugin-svelte compiles a
		// `.svelte.ts` module for the server, where `$effect` and `$effect.root`
		// are no-ops: a state class whose constructor starts an `$effect` (the
		// map's layers, lib/components/map/*Layer.svelte.ts) never runs it, and a
		// test awaiting its request waits forever. So a `*.svelte.test.ts` file
		// runs in a Node environment that asks Vite for client transforms
		// (vitest.client-env.ts): the client runtime, effects that run, still no
		// DOM. Every other test keeps the node environment (the components'
		// tests render with svelte/server, which needs the server compile).
		projects: [
			{ extends: true, test: { name: 'unit', include: ['src/**/*.test.ts'], exclude: ['src/**/*.svelte.test.ts'] } },
			{ extends: true, test: { name: 'runes', include: ['src/**/*.svelte.test.ts'], environment: './vitest.client-env.ts' } }
		],
		// The unit tests make no wall-clock claim, so the timeout only catches a
		// hang. Vitest 2 never timed out a synchronous test; vitest 4+ fails one
		// that returns after the timeout, and the source-scanning guards
		// (chartLabels, the engine-backed component tests) take 2–3 s alone and
		// past the default 5 s with every file in parallel on a loaded machine.
		testTimeout: 60_000
	}
});
