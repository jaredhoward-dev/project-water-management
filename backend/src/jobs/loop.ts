// The local job worker's loop (worker.ts, JOB_TRANSPORT=inprocess), apart
// from the process around it so it can be tested with fake timers, a fake
// tick and a fake listener (loop.test.ts). No `pg`, no env: worker.ts hands
// it the tick (runner.ts runTick) and the LISTEN job_queued connection.
//
//   - One tick at a time. A wake-up (a NOTIFY, the poll) while a tick runs
//     marks one more tick to run right after it; any number of wake-ups
//     during one tick coalesce into that one, since a tick reads the whole
//     table.
//   - A tick that throws is logged; the loop goes on.
//   - The poll (every pollMs) runs whatever the listener is doing, so a lost
//     listener only delays a job to the next poll.
//   - A listener that can't connect, or drops, is reconnected after a delay
//     that doubles from retryMs up to maxRetryMs. The delay goes back to
//     retryMs only once a listener has stayed connected for stableMs (60 s),
//     so one that connects and drops at once backs off like one that can't
//     connect, instead of reconnecting every retryMs forever.
//   - stop() stops the poll and any reconnect, waits for the running tick,
//     and closes the listener (one still connecting too).

/** An open LISTEN connection. */
export interface JobListener {
	close(): Promise<void>;
}

export interface ListenHandlers {
	/** A job was queued (NOTIFY job_queued). */
	onNotify(): void;
	/** The connection was lost after the listener resolved. May be called more than once; the loop acts on the first. */
	onLost(err: Error): void;
}

/** Opens the connection and LISTENs; resolves once listening, rejects if it can't. */
export type ListenerFactory = (handlers: ListenHandlers) => Promise<JobListener>;

export interface LoopTimers {
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface WorkerLoopOptions {
	pollMs: number;
	/** One tick. Its errors are logged, never thrown out of the loop. */
	tick: () => Promise<void>;
	listen: ListenerFactory;
	/** The first reconnect delay (5 s), doubled on each failure up to maxRetryMs (60 s). */
	retryMs?: number;
	maxRetryMs?: number;
	/** How long a listener must stay connected before the reconnect delay goes back to retryMs (60 s). */
	stableMs?: number;
	timers?: LoopTimers;
	log?: (message: string) => void;
}

export interface WorkerLoop {
	/** Ask for a tick now (or one more after the running one). */
	wake(): void;
	/** Whether a listener is connected now. */
	listening(): boolean;
	stop(): Promise<void>;
}

const globalTimers: LoopTimers = {
	setInterval: (fn, ms) => setInterval(fn, ms),
	clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
};

/** Connects the listener (or schedules its retry), starts the poll and runs a first tick. */
export async function startWorkerLoop(opts: WorkerLoopOptions): Promise<WorkerLoop> {
	const timers = opts.timers ?? globalTimers;
	const log = opts.log ?? ((m: string) => console.error(m));
	const retryMs = opts.retryMs ?? 5000;
	const maxRetryMs = Math.max(opts.maxRetryMs ?? 60_000, retryMs);
	const stableMs = opts.stableMs ?? 60_000;

	let stopping = false;
	let ticking: Promise<void> | undefined;
	let again = false;

	const wake = (): void => {
		if (stopping) return;
		if (ticking) {
			again = true;
			return;
		}
		ticking = (async () => {
			try {
				await opts.tick();
			} catch (err) {
				log(`job tick failed: ${(err as Error)?.message ?? String(err)}`);
			}
		})().finally(() => {
			ticking = undefined;
			if (again) {
				again = false;
				wake();
			}
		});
	};

	let listener: JobListener | undefined;
	let connecting: Promise<void> | undefined;
	let retry: unknown;
	let stable: unknown;
	let delay = retryMs;

	const clearStable = () => {
		if (stable !== undefined) timers.clearTimeout(stable);
		stable = undefined;
	};

	const scheduleRetry = () => {
		if (stopping || retry !== undefined) return;
		const ms = delay;
		delay = Math.min(delay * 2, maxRetryMs);
		retry = timers.setTimeout(() => {
			retry = undefined;
			connecting = listen();
		}, ms);
		return ms;
	};

	const listen = async (): Promise<void> => {
		if (stopping) return;
		let lost = false;
		let opened: JobListener | undefined;
		const onLost = (err: Error) => {
			if (lost || stopping) return;
			lost = true;
			if (listener === opened) {
				listener = undefined;
				clearStable();
			}
			void opened?.close().catch(() => {});
			const ms = scheduleRetry();
			log(`job listener lost its connection; polling until it reconnects (in ${(ms ?? delay) / 1000} s): ${err.message}`);
		};
		try {
			opened = await opts.listen({ onNotify: wake, onLost });
		} catch (err) {
			const reason = (err as Error)?.message ?? String(err);
			if (stopping) {
				log(`job listener could not connect; not retrying, the worker is stopping: ${reason}`);
				return;
			}
			const ms = scheduleRetry();
			log(`job listener could not connect; retrying in ${(ms ?? delay) / 1000} s: ${reason}`);
			return;
		}
		if (stopping || lost) {
			await opened.close().catch(() => {});
			return;
		}
		listener = opened;
		clearStable();
		const current = opened;
		stable = timers.setTimeout(() => {
			stable = undefined;
			if (listener === current) delay = retryMs;
		}, stableMs);
	};

	connecting = listen();
	await connecting;
	const poll = timers.setInterval(wake, opts.pollMs);
	wake();

	return {
		wake,
		listening: () => listener !== undefined,
		async stop() {
			if (stopping) return;
			stopping = true;
			timers.clearInterval(poll);
			if (retry !== undefined) timers.clearTimeout(retry);
			retry = undefined;
			clearStable();
			await connecting;
			await ticking;
			await listener?.close().catch(() => {});
			listener = undefined;
		}
	};
}
