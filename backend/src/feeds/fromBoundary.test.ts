import { describe, expect, it } from 'vitest';
import { CHIRPS_FIRST_DAY } from './config.js';
import { boundaryDefaults, CHIRPS_BOUNDARY, ET0_BOUNDARY, unitFeedReads } from './fromBoundary.js';
import type { FeedMeta } from './store.js';

type Feed = Pick<FeedMeta, 'source' | 'config'>;
const MARK = { featureId: '00000000-0000-4000-8000-000000000001', updatedAt: '2026-11-28T00:00:00.000Z', areaKm2: 50 };

const unitFeed = (nodeId: string, startDate: string | undefined, product?: 'rnl' | 'sat'): Feed =>
	({ source: 'chirps', config: { cells: [], unit: { nodeId, ...MARK }, ...(product ? { product } : {}), ...(startDate ? { startDate } : {}) } }) as Feed;

describe('the boundary feed’s default history (fromBoundary.ts boundaryDefaults)', () => {
	it('with no record and no unit feed: sat over the last 60 days, as before', () => {
		expect(boundaryDefaults(null)).toEqual({ product: 'sat', startDate: null });
		expect(boundaryDefaults(null, CHIRPS_BOUNDARY, unitFeedReads([]))).toEqual({ product: 'sat', startDate: null });
	});

	it('with no record but the units’ own feeds (rnl from 1981): the same product and first day, not 60 days', () => {
		const units = unitFeedReads([unitFeed('a', CHIRPS_FIRST_DAY, 'rnl'), unitFeed('b', '1990-01-01', 'rnl')]);
		expect(units).toEqual({ product: 'rnl', startDate: CHIRPS_FIRST_DAY });
		expect(boundaryDefaults(null, CHIRPS_BOUNDARY, units)).toEqual({ product: 'rnl', startDate: CHIRPS_FIRST_DAY });
		// A record runs read still wins: the boundary follows it (issue #561).
		expect(boundaryDefaults({ firstDay: '2005-03-01' }, CHIRPS_BOUNDARY, units)).toEqual({ product: 'sat', startDate: '2005-03-01' });
		// Reference ET has no units' feeds to follow.
		expect(boundaryDefaults(null, ET0_BOUNDARY, units)).toEqual({ startDate: null });
	});

	it('reads only units’ CHIRPS feeds with a first day; a catchment feed or a unit feed with none is not one', () => {
		const catchment = { source: 'chirps', config: { cells: [], startDate: '1981-01-01' } } as Feed;
		const dws = { source: 'dws', config: { unit: { nodeId: 'a', ...MARK }, startDate: '1981-01-01' } } as unknown as Feed;
		expect(unitFeedReads([catchment, unitFeed('a', undefined), dws])).toBeNull();
		// A sat unit feed from 2000: sat from 2000.
		expect(boundaryDefaults(null, CHIRPS_BOUNDARY, unitFeedReads([unitFeed('a', '2000-01-01', 'sat')]))).toEqual({ product: 'sat', startDate: '2000-01-01' });
	});
});
