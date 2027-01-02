// "Check reproduction" (roadmap WP-3.1, GET …/runs/:runId/reproduce): what the
// answer says, in words. Pure, so it is unit-tested without the component.
import type { Reproduction, ReproductionDifference } from '#lib/api/index.js';
import { ApiError } from '#lib/api/client.js';
import { fmtDay, fmtReading } from '#lib/format/number.js';

/** How much a series differs: "by up to 12.50", and float noise below fmtReading's four decimals "by less than 0.0001", not an exponent ("2.00e-9" reads as a figure to check; #586 D10). */
const bySize = (v: number) => (v !== 0 && Math.abs(v) < 1e-4 ? 'by less than 0.0001' : `by up to ${fmtReading(v)}`);

/** One difference as a line: which value, and how it differs. `nodeName` names a node by id. */
export function differenceText(d: ReproductionDifference, nodeName: (id: string) => string | undefined): string {
	if (d.kind === 'summary') return `Summary value ${d.path}`;
	const where = d.nodeId ? `${nodeName(d.nodeId) ?? 'a node'}: ` : 'Catchment: ';
	if (d.kind !== 'series')
		return d.kind === 'series_missing' ? `${where}${d.label} is stored with the run but not produced now` : `${where}${d.label} is produced now but wasn't stored with the run`;
	const days = `${d.days} day${d.days === 1 ? '' : 's'}`;
	return `${where}${d.label} differs on ${days} from ${fmtDay(d.firstDate)}${d.maxAbsDiff === null ? '' : `, ${bySize(d.maxAbsDiff)}`}`;
}

export interface Headline {
	text: string;
	tone: 'ok' | 'warn' | 'error';
}

/**
 * The headline when the server said it can't check a run right now (its Node
 * is below the floor, issue #973: nothing was re-run, so no verdict either
 * way), in the server's own words; null for any other failure.
 */
export function notCheckedHeadline(err: unknown): Headline | null {
	return err instanceof ApiError && err.code === 'reproduce_node_below_floor' ? { text: `Not checked: ${err.message}.`, tone: 'warn' } : null;
}

/** The headline of an answer, and whether it is good news, bad news or neither. */
export function reproductionHeadline(r: Reproduction): Headline {
	const engines = r.engineVersionThen === r.engineVersionNow ? `engine ${r.engineVersionNow}` : `engine ${r.engineVersionThen} then, ${r.engineVersionNow} now`;
	switch (r.status) {
		case 'identical':
			return { text: `Identical: re-run from its stored inputs, every result and daily output matches (${engines}).`, tone: 'ok' };
		case 'differs': {
			const n = r.differences.length + r.truncated;
			const why =
				r.engineVersionThen === r.engineVersionNow
					? 'The engine is the same version, so this is unexpected: report it.'
					: 'The engine has changed since this run; the list shows what the change moves.';
			return { text: `Differs in ${n} place${n === 1 ? '' : 's'} (${engines}). ${why}`, tone: r.engineVersionThen === r.engineVersionNow ? 'error' : 'warn' };
		}
		case 'not_reproducible':
			return { text: `Not reproducible: ${r.message ?? 'this run was made before runs stored their inputs.'}`, tone: 'warn' };
		case 'inconsistent':
			return { text: `A stored input doesn't match what the run recorded, so it can't be re-run: ${r.message ?? ''}`.trim(), tone: 'error' };
		case 'failed':
			return { text: r.message ?? 'The current engine refuses this run’s stored input.', tone: 'warn' };
	}
}
