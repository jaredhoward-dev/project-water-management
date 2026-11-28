// The validation statement's errata (issue #103): the run's server-provided ids win over this
// build's engine list, so a site older than the backend still lists the errata the backend knows.
import { ENGINE_ERRATA, validationStatement, type Erratum, type RunSummary } from '@water-management/engine';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { errataSinceHeading, recordedStatementErrata, statementErrata } from './statementErrata';
import ValidationStatement from './ValidationStatement.svelte';

const erratum = (id: string, over: Partial<Erratum> = {}): Erratum => ({
	id,
	keyedOn: 'run',
	firstAffected: '0.30.0',
	fixedIn: '0.32.0',
	severity: 'High',
	appliesWhen: `when ${id} applies`,
	summary: `what ${id} gets wrong`,
	source: 'model.md §0',
	...over
});
const CATALOGUE = [erratum('ER-1'), erratum('ER-2', { fixedIn: null })];

const bare = {
	farms: [],
	catchment: { meanNaturalFlowM3Day: 1, meanSimulatedOutflowM3Day: 1, ewrDaysNotMet: 0, ewrFractionDaysNotMet: 0 },
	calibration: null,
	warnings: []
} as unknown as RunSummary;

describe('statementErrata', () => {
	it('falls back to the engine’s list when the run carries no ids (an older API, or a route without them)', () => {
		for (const ids of [undefined, null]) expect(statementErrata([CATALOGUE[0]!], ids, CATALOGUE).map((e) => e.id), String(ids)).toEqual(['ER-1']);
		expect(statementErrata([CATALOGUE[0]!], undefined, CATALOGUE)[0]).toEqual({ id: 'ER-1', summary: 'what ER-1 gets wrong', appliesWhen: 'when ER-1 applies', fixedIn: '0.32.0', known: true });
	});

	it('takes the server’s ids over the engine’s list, described from this build’s catalogue', () => {
		// The engine says ER-1 alone; the server says ER-2: the server wins, with ER-2's own words.
		expect(statementErrata([CATALOGUE[0]!], ['ER-2'], CATALOGUE)).toEqual([{ id: 'ER-2', summary: 'what ER-2 gets wrong', appliesWhen: 'when ER-2 applies', fixedIn: null, known: true }]);
		// An empty list from the server is its word too: none apply.
		expect(statementErrata([CATALOGUE[0]!], [], CATALOGUE)).toEqual([]);
	});

	it('keeps an id this build doesn’t know (recorded after it was built), named but not described', () => {
		const rows = statementErrata([], ['ER-1', 'ER-77', 'ER-77'], CATALOGUE);
		expect(rows.map((e) => [e.id, e.known])).toEqual([
			['ER-1', true],
			['ER-77', false]
		]);
		expect(rows[1]).toEqual({ id: 'ER-77', summary: null, appliesWhen: null, fixedIn: null, known: false });
	});

	it('describes from the generated errata by default', () => {
		const first = ENGINE_ERRATA[0]!;
		expect(statementErrata([], [first.id])[0]).toMatchObject({ id: first.id, summary: first.summary, known: true });
	});
});

describe('ValidationStatement’s errata table', () => {
	// Engine 0.0.1 has errata in the generated list (ER-1 was open from 0.0.0), so the fallback has rows to show.
	const engineVersion = '0.0.1';
	const engineIds = validationStatement({ summary: bare, engineVersion, legacy: false }).errata.map((e) => e.id);
	const table = (errata?: string[]) => {
		const { body } = render(ValidationStatement, { props: { summary: bare, engineVersion, legacy: false, errata } });
		const rows = [...body.matchAll(/<tr( data-erratum-unknown(?:="")?)?><th scope="row">(ER-\d+)<\/th>/g)].map((m) => [m[2], m[1] ? 'unknown' : 'known']);
		return { body, rows };
	};

	it('without server ids, lists the engine’s own errata for the version (positive control)', () => {
		expect(engineIds.length).toBeGreaterThan(0);
		expect(table().rows.map((r) => r[0])).toEqual(engineIds);
	});

	it('with server ids, lists exactly those, including one newer than this build', () => {
		const known = ENGINE_ERRATA[ENGINE_ERRATA.length - 1]!.id;
		const { body, rows } = table([known, 'ER-9999']);
		expect(rows).toEqual([
			[known, 'known'],
			['ER-9999', 'unknown']
		]);
		expect(body).toContain('Recorded after this page was built');
	});

	it('with an empty server list, says none are recorded', () => {
		const { body, rows } = table([]);
		expect(rows).toEqual([]);
		expect(body).toContain('None recorded for this engine version');
	});
});

describe('an evidence document’s statement: the errata frozen into it, and any found since apart', () => {
	it('lists the document’s recorded errata word for word, never this build’s catalogue', () => {
		// The site's catalogue words ER-1 differently: the document's own words win.
		const recorded = [{ ...erratum('ER-1'), summary: 'as the pack recorded it' }];
		expect(recordedStatementErrata(recorded)).toEqual([{ id: 'ER-1', summary: 'as the pack recorded it', appliesWhen: 'when ER-1 applies', fixedIn: '0.32.0', known: true }]);
	});

	it('names the separate list by whether the pack is issued', () => {
		expect(errataSinceHeading(true)).toBe('Errata found since this pack was issued');
		expect(errataSinceHeading(false)).toBe('Errata found since this draft was made');
	});

	it('renders one list, the recorded one, with the ones found since under their own heading', () => {
		const recorded = [{ ...erratum('ER-1'), summary: 'as the pack recorded it' }];
		const { body } = render(ValidationStatement, {
			props: { summary: bare, engineVersion: '0.31.0', legacy: false, recordedErrata: recorded, errataSince: { issued: true, errata: [{ id: 'ER-9', summary: 'found later' }] } }
		});
		expect(body).toContain('as the pack recorded it');
		expect(body).not.toContain('what ER-1 gets wrong');
		expect(body).toContain('Errata found since this pack was issued');
		expect(body).toMatch(/data-errata-since[\s\S]*ER-9[\s\S]*found later/);
		// Only in the separate list, never a row of the recorded table.
		expect(body.match(/<tr[^>]*><th scope="row">ER-9</g)).toBeNull();
		// Nothing found since: no separate list.
		const none = render(ValidationStatement, { props: { summary: bare, engineVersion: '0.31.0', legacy: false, recordedErrata: [], errataSince: { issued: true, errata: [] } } }).body;
		expect(none).not.toContain('data-errata-since');
		expect(none).toContain('None recorded');
	});
});
