// The export worker's job (./job.ts): the audit workbook's code is loaded for
// an audit request only, and a failed load of it is told apart from an error,
// all the way to the runner's rejection (./runner.ts), which the Download menu
// answers with a reload (ChunkFailed), as it does for its own chunk.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runExport } from './job';
import type { FromWorker } from './messages';
import { ExportChunkFailed, startWorkbookExport } from './runner';

const request = { apiBase: 'http://api.test', projectId: 'p1', runId: 'r1' };
const down = (async () => new Response('no', { status: 503 })) as unknown as typeof fetch;

afterEach(() => vi.unstubAllGlobals());

describe('runExport', () => {
	it('never loads the audit code for a run export', async () => {
		const loadAudit = vi.fn();
		// The fetch fails, so the job ends in the server's error; the audit code was not asked for on the way.
		expect(await runExport(request, down, () => {}, '', loadAudit)).toEqual({ type: 'error', message: 'Download failed (503)' });
		expect(loadAudit).not.toHaveBeenCalled();
	});

	it('hands an audit request to the audit code, with the site and progress', async () => {
		const bytes = new Uint8Array(3);
		const auditDownload = vi.fn(async () => ({ bytes, filename: 'a_audit.xlsx' }));
		const onProgress = () => {};
		const audit = { ...request, auditNodeId: 'n1' };
		expect(await runExport(audit, down, onProgress, 'https://site.test', async () => ({ auditDownload }))).toEqual({ type: 'done', bytes, filename: 'a_audit.xlsx' });
		expect(auditDownload).toHaveBeenCalledWith(audit, down, onProgress, 'https://site.test');
	});

	it('says a chunk that didn’t download apart from an error inside the audit', async () => {
		const audit = { ...request, auditNodeId: 'n1' };
		const failed = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));
		expect(await runExport(audit, down, () => {}, '', failed)).toEqual({ type: 'chunk-failed' });
		// The real module, whose own fetch is refused: the server's error, not a failed chunk.
		expect(await runExport(audit, down, () => {}, '')).toEqual({ type: 'error', message: 'Download failed (503)' });
	});
});

describe('startWorkbookExport', () => {
	/** A worker that answers its request with `last`. */
	const answer = (last: FromWorker) => {
		const terminate = vi.fn();
		vi.stubGlobal(
			'Worker',
			class {
				onmessage: ((e: MessageEvent) => void) | null = null;
				terminate = terminate;
				postMessage() {
					queueMicrotask(() => this.onmessage?.({ data: last } as MessageEvent));
				}
			}
		);
		return terminate;
	};

	it('rejects with ExportChunkFailed when the worker’s chunk didn’t download, and stops the worker', async () => {
		const terminate = answer({ type: 'chunk-failed' });
		await expect(startWorkbookExport(request, () => {}).result).rejects.toBeInstanceOf(ExportChunkFailed);
		expect(terminate).toHaveBeenCalledOnce();
	});

	it('rejects with the message for any other error', async () => {
		answer({ type: 'error', message: 'Download failed (503)' });
		const err = await startWorkbookExport(request, () => {}).result.catch((e: unknown) => e);
		expect(err).not.toBeInstanceOf(ExportChunkFailed);
		expect((err as Error).message).toBe('Download failed (503)');
	});
});
