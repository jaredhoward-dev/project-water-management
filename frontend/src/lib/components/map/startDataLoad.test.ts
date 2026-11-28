import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/api/index.js', () => ({ api: {} }));

import { defaultProjectSettings } from '@water-management/engine';
import { needsApanGrid, startDataLoader, type StartDataRead } from './startDataLoad';

const readOf = (kinds: string[]): StartDataRead => ({ settings: null, feeds: [], series: kinds.map((kind) => ({ kind, length: 1 })) });

describe('startDataLoader (the Map’s data step, read again after each change)', () => {
	it('drops the read from before a change when it answers after the read from after it', async () => {
		const answers: ((r: StartDataRead) => void)[] = [];
		const read = startDataLoader(() => new Promise((res) => answers.push(res)));
		const before = read('p');
		const after = read('p');
		answers[1]!(readOf(['rain_catchment_mm']));
		expect(await after).toEqual({ current: true, value: readOf(['rain_catchment_mm']) });
		answers[0]!(readOf([]));
		expect(await before).toEqual({ current: false });
	});
});

describe('needsApanGrid (asks which evaporation grids are loaded only while the A-pan row is unset)', () => {
	it('asks with no monthly A-pan, never once it is set or while the settings load', () => {
		const settings = defaultProjectSettings();
		settings.apanMm = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
		expect(needsApanGrid(settings)).toBe(true);
		settings.apanMm = [150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150];
		expect(needsApanGrid(settings)).toBe(false);
		expect(needsApanGrid(null)).toBe(false);
	});
});
