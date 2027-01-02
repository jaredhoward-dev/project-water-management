// How many vitest workers the capped projects run with: at most four, leaving
// a core for vitest itself, never fewer than one. The backend's `unit`
// project, the engine's `unit` project and fuzz shards and the frontend's two
// projects all take it (each workspace's vitest.config.ts), and CI prints it
// for the runner's cores (scripts/ci/runner_report.mjs), so the number in a
// job's log is the one the configs computed. Why four, and what was measured:
// docs/testing.md § Memory. `--maxWorkers=<n>` on the command line overrides it.
import { availableParallelism } from 'node:os';

/** The most workers a capped project runs with, whatever the machine. */
export const MAX_WORKERS = 4;

/**
 * min(MAX_WORKERS, cores − 1), at least 1.
 * @param {number} [cores] the cores this process may use (default: os.availableParallelism())
 * @returns {number}
 */
export function workerCap(cores = availableParallelism()) {
	return Math.max(1, Math.min(MAX_WORKERS, cores - 1));
}
