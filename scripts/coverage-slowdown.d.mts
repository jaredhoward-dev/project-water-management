/** The factor a coverage run multiplies the unit projects' hang guards by. */
export declare const COVERAGE_SLOWDOWN_FACTOR: number;
/** COVERAGE_SLOWDOWN_FACTOR when vitest was started with coverage, else 1. */
export declare function coverageSlowdown(argv?: readonly string[]): number;
