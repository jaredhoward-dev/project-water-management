// The factor a coverage run multiplies hang guards by (1 otherwise), from the
// vitest config's `test.env` (scripts/coverage-slowdown.mjs). A test or hook
// that sets its own timeout multiplies it by this, or the timeout is tighter
// under coverage than the project's own (docs/testing.md § Coverage).
export const COVERAGE_SLOWDOWN = Number(process.env.COVERAGE_SLOWDOWN ?? 1);
