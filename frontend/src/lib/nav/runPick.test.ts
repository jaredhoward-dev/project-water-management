import { describe, expect, it, vi } from 'vitest';
import { runLanding, settleSelect } from './runPick';

describe('settleSelect', () => {
	it('puts the menu back on the run shown when the navigation is stopped (Stay)', async () => {
		const select = { value: 'r2' };
		await settleSelect(select, Promise.resolve(), () => 'r1');
		expect(select.value).toBe('r1');
	});
	it('leaves the menu on the run picked once the page shows it', async () => {
		const select = { value: 'r2' };
		await settleSelect(select, Promise.resolve(), () => 'r2');
		expect(select.value).toBe('r2');
	});
	it('settles on a navigation that fails too, and on none (the pick changed nothing)', async () => {
		const failed = { value: 'r2' };
		await settleSelect(failed, Promise.reject(new Error('no')), () => 'r1');
		expect(failed.value).toBe('r1');
		const none = { value: 'r2' };
		await settleSelect(none, undefined, () => 'r1');
		expect(none.value).toBe('r1');
	});
	it('touches nothing while no run is shown', async () => {
		const select = { value: 'r2' };
		await settleSelect(select, Promise.resolve(), () => null);
		expect(select.value).toBe('r2');
	});
});

describe('runLanding', () => {
	it('lands once per run shown: on the first, and again on another run a link picked with a section', () => {
		const releases: ReturnType<typeof vi.fn>[] = [];
		const land = vi.fn(() => {
			const r = vi.fn();
			releases.push(r);
			return r;
		});
		const l = runLanding(land);
		l.shown('r1', 'out-matrix');
		l.shown('r1', 'out-matrix');
		expect(land).toHaveBeenCalledTimes(1);
		l.shown('r2', 'out-licence');
		expect(land).toHaveBeenLastCalledWith('out-licence');
		expect(land).toHaveBeenCalledTimes(2);
		// The first run's landing ends when the next starts.
		expect(releases[0]).toHaveBeenCalledTimes(1);
		l.stop();
		expect(releases[1]).toHaveBeenCalledTimes(1);
	});
	it('a run shown with no #anchor lands nothing but ends the landing before', () => {
		const release = vi.fn();
		const land = vi.fn(() => release);
		const l = runLanding(land);
		l.shown('r1', 'res-ewr');
		l.shown('r2', '');
		expect(land).toHaveBeenCalledTimes(1);
		expect(release).toHaveBeenCalledTimes(1);
		// Back on r1 later (Back, or a pick) with its anchor: a new run shown, so it lands again.
		l.shown('r1', 'res-ewr');
		expect(land).toHaveBeenCalledTimes(2);
	});
});
