// The local job worker's loop (loop.ts): wake-ups coalescing into one more
// tick, the poll, a failing tick, the listener's reconnect with backoff, and
// stopping. Fake timers, a fake tick and a fake listener: no database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type JobListener, type ListenHandlers, startWorkerLoop, type WorkerLoop } from './loop.js';

const POLL = 15_000;

/** A tick the test finishes by hand, counting how many started. */
function manualTick() {
	const pending: (() => void)[] = [];
	let started = 0;
	const tick = vi.fn(
		() =>
			new Promise<void>((resolve) => {
				started++;
				pending.push(resolve);
			})
	);
	return {
		tick,
		started: () => started,
		running: () => pending.length,
		/** Finish the oldest running tick and let the loop react. */
		async finish() {
			pending.shift()?.();
			await vi.advanceTimersByTimeAsync(0);
		}
	};
}

/** A listener factory that fails on demand and hands the test each connection's handlers. */
function fakeListen() {
	const connections: { handlers: ListenHandlers; closed: boolean }[] = [];
	let failing = 0;
	const listen = vi.fn(async (handlers: ListenHandlers): Promise<JobListener> => {
		if (failing > 0) {
			failing--;
			throw new Error('connect ECONNREFUSED');
		}
		const c = { handlers, closed: false };
		connections.push(c);
		return {
			close: async () => {
				c.closed = true;
			}
		};
	});
	return {
		listen,
		connections,
		failNext(n: number) {
			failing = n;
		},
		latest: () => connections[connections.length - 1]!
	};
}

const logs: string[] = [];
let loop: WorkerLoop | undefined;

beforeEach(() => {
	vi.useFakeTimers();
	logs.length = 0;
});
afterEach(() => {
	// stop() clears the poll and any reconnect before it awaits, so a tick a test left running can't hang this.
	void loop?.stop();
	loop = undefined;
	vi.useRealTimers();
});

async function start(tick: () => Promise<void>, listen = fakeListen().listen, stableMs?: number) {
	loop = await startWorkerLoop({ pollMs: POLL, tick, listen, stableMs, log: (m) => logs.push(m) });
	return loop;
}

describe('the worker loop: ticks', () => {
	it('ticks at once on start, then every poll', async () => {
		const t = manualTick();
		await start(t.tick);
		expect(t.started()).toBe(1);
		await t.finish();
		await vi.advanceTimersByTimeAsync(POLL);
		expect(t.started()).toBe(2);
		await t.finish();
		await vi.advanceTimersByTimeAsync(POLL);
		expect(t.started()).toBe(3);
	});

	it('a wake-up during a tick runs exactly one more tick after it, not one at the same time', async () => {
		const t = manualTick();
		const l = await start(t.tick);
		l.wake();
		expect(t.running()).toBe(1); // never two at once
		await t.finish();
		expect(t.started()).toBe(2);
		await t.finish();
		expect(t.started()).toBe(2); // and no third
		expect(t.running()).toBe(0);
	});

	it('several wake-ups during one tick (NOTIFYs and a poll) coalesce into one more tick', async () => {
		const f = fakeListen();
		const t = manualTick();
		const l = await start(t.tick, f.listen);
		for (let i = 0; i < 5; i++) f.latest().handlers.onNotify();
		l.wake();
		await vi.advanceTimersByTimeAsync(POLL); // the poll fires mid-tick too
		expect(t.running()).toBe(1);
		await t.finish();
		expect(t.started()).toBe(2);
		await t.finish();
		expect(t.started()).toBe(2);
	});

	it('a wake-up when idle ticks at once', async () => {
		const t = manualTick();
		const l = await start(t.tick);
		await t.finish();
		l.wake();
		expect(t.started()).toBe(2);
	});

	it('a tick that throws (or rejects) is logged and the loop goes on', async () => {
		let n = 0;
		const tick = vi.fn(async () => {
			n++;
			if (n === 1) throw new Error('database is starting up');
			if (n === 2) return Promise.reject(new Error('lease lost'));
		});
		const l = await start(tick);
		await vi.advanceTimersByTimeAsync(0);
		expect(logs).toContain('job tick failed: database is starting up');
		l.wake();
		await vi.advanceTimersByTimeAsync(0);
		expect(logs).toContain('job tick failed: lease lost');
		await vi.advanceTimersByTimeAsync(POLL);
		expect(tick).toHaveBeenCalledTimes(3);
	});

	it('a wake-up pending when a tick throws still runs its one more tick', async () => {
		let fail: (e: Error) => void = () => {};
		let calls = 0;
		const tick = vi.fn(() => {
			calls++;
			return calls === 1 ? new Promise<void>((_, reject) => (fail = reject)) : Promise.resolve();
		});
		const l = await start(tick);
		l.wake();
		fail(new Error('boom'));
		await vi.advanceTimersByTimeAsync(0);
		expect(tick).toHaveBeenCalledTimes(2);
	});
});

describe('the worker loop: the listener', () => {
	it('a NOTIFY wakes it', async () => {
		const f = fakeListen();
		const t = manualTick();
		await start(t.tick, f.listen);
		await t.finish();
		f.latest().handlers.onNotify();
		expect(t.started()).toBe(2);
	});

	it('a dropped listener reconnects with a doubling delay, and the poll keeps ticking meanwhile', async () => {
		const f = fakeListen();
		const tick = vi.fn(async () => {});
		const l = await start(tick, f.listen);
		expect(l.listening()).toBe(true);
		const first = f.latest();
		f.failNext(2);
		first.handlers.onLost(new Error('Connection terminated unexpectedly'));
		first.handlers.onLost(new Error('the connection ended')); // pg's 'end' after its 'error': one reconnect, not two
		expect(first.closed).toBe(true);
		expect(l.listening()).toBe(false);
		expect(f.listen).toHaveBeenCalledTimes(1);

		const before = tick.mock.calls.length;
		// 5 s, then 10 s, then 20 s between attempts (the first two fail).
		await vi.advanceTimersByTimeAsync(5000);
		expect(f.listen).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(9999);
		expect(f.listen).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(f.listen).toHaveBeenCalledTimes(3);
		// The poll ran through the outage (15 s in: one tick).
		expect(tick.mock.calls.length).toBe(before + 1);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(f.listen).toHaveBeenCalledTimes(4);
		// The third attempt connects: listening again, and NOTIFYs wake it again.
		expect(f.listen.mock.results.length).toBe(4);
		await vi.advanceTimersByTimeAsync(0);
		expect(l.listening()).toBe(true);
		expect(tick.mock.calls.length).toBe(before + 2); // 35 s: two polls
		f.latest().handlers.onNotify();
		await vi.advanceTimersByTimeAsync(0);
		expect(tick.mock.calls.length).toBe(before + 3);
		expect(logs.filter((m) => m.startsWith('job listener could not connect'))).toHaveLength(2);
		expect(logs.filter((m) => m.startsWith('job listener lost its connection'))).toHaveLength(1);
	});

	/** The seconds between listen attempts over the next `seconds`, sampled each second. */
	async function attemptGaps(f: ReturnType<typeof fakeListen>, seconds: number, onConnect?: () => void) {
		const gaps: number[] = [];
		let at = 0;
		for (let s = 1; s <= seconds; s++) {
			const calls = f.listen.mock.calls.length;
			const conns = f.connections.length;
			await vi.advanceTimersByTimeAsync(1000);
			if (f.listen.mock.calls.length > calls) {
				gaps.push(s - at);
				at = s;
			}
			if (onConnect && f.connections.length > conns) onConnect();
		}
		return gaps;
	}

	it('a listener that connects and drops at once backs off 5, 10, 20 … s, not 5 s forever', async () => {
		const f = fakeListen();
		await start(async () => {}, f.listen);
		const dropAtOnce = () => f.latest().handlers.onLost(new Error('dropped right after LISTEN'));
		dropAtOnce();
		const gaps = await attemptGaps(f, 400, dropAtOnce);
		expect(gaps.slice(0, 7)).toEqual([5, 10, 20, 40, 60, 60, 60]);
	});

	it('the delay goes back to 5 s once a listener has stayed up for stableMs, not before', async () => {
		const f = fakeListen();
		await start(async () => {}, f.listen, 30_000);
		f.latest().handlers.onLost(new Error('drop'));
		await vi.advanceTimersByTimeAsync(5000);
		expect(f.listen).toHaveBeenCalledTimes(2); // reconnected after 5 s; the next delay is 10 s
		await vi.advanceTimersByTimeAsync(29_999);
		f.latest().handlers.onLost(new Error('drop just short of stable'));
		await vi.advanceTimersByTimeAsync(9999);
		expect(f.listen).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(f.listen).toHaveBeenCalledTimes(3); // 10 s: not reset
		await vi.advanceTimersByTimeAsync(30_000); // up for the whole stable period
		f.latest().handlers.onLost(new Error('drop after a stable spell'));
		await vi.advanceTimersByTimeAsync(5000);
		expect(f.listen).toHaveBeenCalledTimes(4); // 5 s again
	});

	it('an outage of failed connects backs off and stops doubling at 60 s', async () => {
		const f = fakeListen();
		await start(async () => {}, f.listen);
		f.failNext(10);
		f.latest().handlers.onLost(new Error('long outage'));
		const gaps = await attemptGaps(f, 400);
		expect(gaps.slice(0, 7)).toEqual([5, 10, 20, 40, 60, 60, 60]);
	});

	it('a first connect that fails starts the loop anyway (polling) and retries', async () => {
		const f = fakeListen();
		f.failNext(1);
		const tick = vi.fn(async () => {});
		const l = await start(tick, f.listen);
		expect(tick).toHaveBeenCalledTimes(1);
		expect(l.listening()).toBe(false);
		await vi.advanceTimersByTimeAsync(5000);
		expect(l.listening()).toBe(true);
	});
});

describe('the worker loop: stopping', () => {
	it('stops the poll, waits for the running tick and closes the listener', async () => {
		const f = fakeListen();
		const t = manualTick();
		const l = await start(t.tick, f.listen);
		l.wake(); // one more pending
		let stopped = false;
		const stopping = l.stop().then(() => (stopped = true));
		await vi.advanceTimersByTimeAsync(0);
		expect(stopped).toBe(false); // the tick is still running
		await t.finish();
		await stopping;
		expect(f.latest().closed).toBe(true);
		expect(t.started()).toBe(1); // the pending wake-up didn't start a tick after stop
		await vi.advanceTimersByTimeAsync(POLL * 3);
		expect(t.started()).toBe(1);
		l.wake();
		f.latest().handlers.onNotify();
		expect(t.started()).toBe(1);
		loop = undefined;
	});

	it('cancels a pending reconnect', async () => {
		const f = fakeListen();
		const l = await start(async () => {}, f.listen);
		f.latest().handlers.onLost(new Error('drop'));
		await l.stop();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(f.listen).toHaveBeenCalledTimes(1);
		loop = undefined;
	});

	it('a connect that fails while stop() runs schedules no retry and logs none', async () => {
		let reject: (e: Error) => void = () => {};
		let calls = 0;
		const listen = vi.fn(async (): Promise<JobListener> => {
			calls++;
			if (calls === 1) throw new Error('refused');
			return new Promise<JobListener>((_, r) => (reject = r));
		});
		const l = await start(async () => {}, listen);
		await vi.advanceTimersByTimeAsync(5000); // the retry is now connecting
		expect(listen).toHaveBeenCalledTimes(2);
		const stopping = l.stop();
		reject(new Error('refused again'));
		await stopping;
		await vi.advanceTimersByTimeAsync(120_000);
		expect(listen).toHaveBeenCalledTimes(2);
		const last = logs[logs.length - 1]!;
		expect(last).toBe('job listener could not connect; not retrying, the worker is stopping: refused again');
		expect(logs.filter((m) => m.includes('retrying in'))).toHaveLength(1); // only the first, real retry
		loop = undefined;
	});

	it('closes a listener that finishes connecting after stop()', async () => {
		let release: () => void = () => {};
		const closed = vi.fn(async () => {});
		let calls = 0;
		const listen = vi.fn(async (): Promise<JobListener> => {
			calls++;
			if (calls === 1) throw new Error('refused');
			await new Promise<void>((r) => (release = r));
			return { close: closed };
		});
		const l = await start(async () => {}, listen);
		await vi.advanceTimersByTimeAsync(5000); // the retry is now connecting
		expect(listen).toHaveBeenCalledTimes(2);
		const stopping = l.stop();
		release();
		await stopping;
		expect(closed).toHaveBeenCalledTimes(1);
		expect(l.listening()).toBe(false);
		loop = undefined;
	});
});
