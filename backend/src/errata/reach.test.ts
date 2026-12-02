import { readFileSync } from 'node:fs';
import { ENGINE_ERRATA, type Erratum } from '@water-management/engine';
import { describe, expect, it } from 'vitest';
import { countReach, ERRATUM_REACH, inRange, reachesSomething, reachOf, REACHES, type ReachInventory } from './reach.js';

const er = (id: string, over: Partial<Erratum> = {}): Erratum => ({
	id,
	keyedOn: 'run',
	firstAffected: '1.0.0',
	fixedIn: '2.0.0',
	severity: 'Low',
	appliesWhen: 'always',
	summary: 'wrong',
	source: 'x',
	...over
});

const empty = (): ReachInventory => ({ runs: [], ensembles: [], assessments: [], outlooks: [], publications: [], packs: [] });
const run = (v: string, over: Partial<ReachInventory['runs'][number]> = {}) => ({ v, scenario: false, application: false, submitted: false, fits: [], n: 1, ...over });

/** Synthetic: three plain runs, two scenario runs (one an application, submitted), each kind once, on and off the range. */
const INV: ReachInventory = {
	runs: [
		run('1.5.0', { n: 3 }),
		run('1.6.0', { scenario: true }),
		run('1.6.0', { scenario: true, application: true, submitted: true }),
		run('2.0.0', { n: 4 }),
		run('0.9.0', { scenario: true, application: true, fits: ['1.1.0'] })
	],
	ensembles: [
		{ v: '1.5.0', paired: false, mixed: false, n: 2 },
		{ v: '1.6.0', paired: true, mixed: false, n: 1 },
		{ v: '1.6.0', paired: true, mixed: true, n: 1 },
		{ v: '2.1.0', paired: false, mixed: false, n: 5 }
	],
	assessments: [
		{ v: '1.7.0', n: 1 },
		{ v: '2.0.0', n: 1 }
	],
	outlooks: [
		{ v: '1.8.0', n: 2 },
		{ v: '3.0.0', n: 1 }
	],
	publications: [{ v: '1.8.0', n: 1 }],
	packs: [
		{ v: '1.9.0', runV: '1.6.0', application: true, issued: true, n: 1 },
		{ v: '2.2.0', runV: '1.6.0', application: true, issued: false, n: 1 },
		{ v: '2.2.0', runV: null, application: false, issued: true, n: 1 },
		{ v: '1.9.0', runV: null, application: false, issued: false, n: 1 }
	]
};

describe('ERRATUM_REACH (issue #974)', () => {
	it('names a reach for every erratum the engine lists, and nothing else', () => {
		expect(Object.keys(ERRATUM_REACH).sort()).toEqual(ENGINE_ERRATA.map((e) => e.id).sort());
		for (const r of Object.values(ERRATUM_REACH)) expect(REACHES).toContain(r);
	});

	it('agrees with docs/engine-errata.md § What each erratum reaches', () => {
		const md = readFileSync(new URL('../../../docs/engine-errata.md', import.meta.url), 'utf8');
		const section = md.slice(md.indexOf('## What each erratum reaches'));
		expect(section.length).toBeLessThan(md.length);
		const fromDocs: Record<string, string> = {};
		for (const line of section.split('\n')) {
			const m = /^\| `([a-z]+)` \| ([^|]+) \|/.exec(line);
			if (!m) continue;
			for (const id of m[2]!.split(',').map((s) => s.trim()).filter(Boolean)) fromDocs[id] = m[1]!;
		}
		expect(fromDocs).toEqual(ERRATUM_REACH);
	});

	it('a fit erratum, or one the map doesn’t name, reaches any run', () => {
		expect(reachOf({ id: 'ER-32', keyedOn: 'run' })).toBe('application');
		expect(reachOf({ id: 'ER-32', keyedOn: 'fit' })).toBe('run');
		expect(reachOf({ id: 'ER-9999', keyedOn: 'run' })).toBe('run');
	});
});

describe('inRange', () => {
	it('is first affected ≤ v < fixed in, numerically; open reaches every later engine; junk never', () => {
		const e = er('ER-1', { firstAffected: '1.2.0', fixedIn: '1.10.0' });
		expect([inRange(e, '1.2.0'), inRange(e, '1.9.9'), inRange(e, '1.10.0'), inRange(e, '1.1.9'), inRange(e, 'x'), inRange(e, null)]).toEqual([
			true,
			true,
			false,
			false,
			false,
			false
		]);
		expect(inRange({ ...e, fixedIn: null }, '99.0.0')).toBe(true);
	});
});

describe('countReach: only the things of the erratum’s kind on an affected engine', () => {
	const at = (reach: Parameters<typeof countReach>[2], over: Partial<Erratum> = {}) => countReach(er('ER-1', over), INV, reach);

	it('run: every run in range, scenario runs included; engineRuns is the same', () => {
		expect(at('run')).toMatchObject({ count: 5, engineRuns: 5 });
	});

	it('a fit erratum counts the runs whose fit is in range, not the runs’ own engine', () => {
		expect(countReach(er('ER-6', { keyedOn: 'fit' }), INV)).toMatchObject({ reach: 'run', count: 1, engineRuns: 1 });
	});

	it('ensemble: the unpaired ensembles in range; paired: only pairs across two engines', () => {
		expect(at('ensemble').count).toBe(2);
		expect(at('paired').count).toBe(1);
	});

	it('scenario: scenario runs and cumulative impacts in range, a plain run never; a submitted application is noted', () => {
		expect(at('scenario')).toMatchObject({ count: 3, also: 1, submittedApplications: 1, engineRuns: 5 });
	});

	it('application: application runs in range, and the application packs built on or from that engine', () => {
		expect(at('application')).toMatchObject({ count: 1, submittedApplications: 1, also: 2, issuedPacks: 1 });
	});

	it('cumulative, outlook and evidence: their own engine’s, with what was issued', () => {
		expect(at('cumulative').count).toBe(1);
		expect(at('outlook')).toMatchObject({ count: 2, publishedOutlooks: 1 });
		expect(at('evidence')).toMatchObject({ count: 2, issuedPacks: 1 });
	});

	it('reaches nothing when nothing of its kind is in range; an evidence erratum still matters while a run is (reports aren’t recorded)', () => {
		const none = countReach(er('ER-1'), { ...empty(), runs: [run('1.5.0')] }, 'outlook');
		expect(none.count).toBe(0);
		expect(reachesSomething(none)).toBe(false);
		expect(reachesSomething(countReach(er('ER-1'), { ...empty(), runs: [run('1.5.0')] }, 'evidence'))).toBe(true);
		expect(reachesSomething(countReach(er('ER-1'), empty(), 'evidence'))).toBe(false);
		// Positive control: a plain run in range is something a `run` erratum reaches.
		expect(reachesSomething(countReach(er('ER-1'), { ...empty(), runs: [run('1.5.0')] }, 'run'))).toBe(true);
	});
});
