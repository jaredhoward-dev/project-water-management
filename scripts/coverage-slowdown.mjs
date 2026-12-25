// How much longer a coverage run may take: the factor the engine's and the
// backend's vitest configs multiply their unit projects' hang guards by under
// `--coverage`, and hand to the tests as COVERAGE_SLOWDOWN for the timeouts
// they set themselves (docs/testing.md § Coverage;
// scripts/guards/coverage_timeouts.mjs refuses one that isn't multiplied).
//
// v8 coverage counts every block it enters, so its cost follows how tight the
// code's loops are, not how long the test is. Measured:
//   - a whole suite: about 1.3× (the engine's unit tests, 2 min 37 s → 3 min 19 s);
//   - the stepwise GR4J fit at every gauge: about 7× (~70 s → ~500 s, CI);
//   - the DEM routing behind the precomputed channels
//     (backend delineation/channelArchive.test.ts): 11.4× (4.0 s → 45.7 s and
//     2.0 s → 22.7 s for its two heavy tests, one machine, the file alone,
//     2026-12-25);
//   - a fuzz shard sharing a 4-core runner: about 15× (~12 s → 180–195 s),
//     though that one is contention as much as counters.
// The factor was 4 until 2026-12-25: right for a suite, under what the hot
// loops pay, and it held only because most guards are many times their test's
// plain run time. 12 is the worst clean measurement rounded up, so a test
// inside its guard without coverage stays inside it with coverage for the
// slowest code measured so far. It costs nothing in a passing run: a guard
// only decides how long a hung test waits before it fails.
export const COVERAGE_SLOWDOWN_FACTOR = 12;

/**
 * The factor for this run: COVERAGE_SLOWDOWN_FACTOR when vitest was started
 * with coverage (`--coverage`, or any `--coverage.<option>`), else 1.
 * @param {readonly string[]} [argv]
 * @returns {number}
 */
export function coverageSlowdown(argv = process.argv) {
	return argv.some((a) => a === '--coverage' || a.startsWith('--coverage.') || a.startsWith('--coverage=')) ? COVERAGE_SLOWDOWN_FACTOR : 1;
}
