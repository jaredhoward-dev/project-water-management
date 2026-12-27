// Web Worker: fetches a run and builds its .xlsx workbook (or one farm's
// audit workbook, ../audit) off the main
// thread (WP-1.28), with ./writer.ts (no spreadsheet library: issue #9), so
// none of it is in a page chunk. Loaded
// as a module worker from 'self' (new Worker(new URL(…), { type: 'module' })),
// which the CSP's `worker-src 'self'` allows; no blob: workers. Cancel = the
// page terminates the worker, in-flight fetches included. The audit workbook's
// code is a chunk the worker loads only when asked for one (./job.ts), which
// needs worker.format 'es' (frontend/vite.config.ts).
import { runExport } from './job';
import { parseStartMessage, type FromWorker } from './messages';

const post = (m: FromWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

self.onmessage = async (e: MessageEvent<unknown>) => {
	// A dedicated worker only hears the page that made it (its messages carry
	// an empty origin); refuse anything that names another origin.
	if (e.origin && e.origin !== self.location.origin) return;
	// Checked before anything is fetched. A malformed request ends the export
	// with an error rather than leaving the page waiting.
	const msg = parseStartMessage(e.data);
	if (!msg) return post({ type: 'error', message: 'the workbook export request is malformed' });
	const last = await runExport(msg.request, (...a) => fetch(...a), (progress) => post({ type: 'progress', progress }), globalThis.location?.origin ?? '');
	post(last, last.type === 'done' ? [last.bytes.buffer] : []);
};
