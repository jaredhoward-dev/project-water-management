// What the export worker does with one checked request: the whole run's
// workbook, or one farm's audit workbook (issue #68). The audit half is a
// dynamic import, so its code (../audit/download.ts: the engine's whole audit
// plan) downloads only for an audit request. Apart from the worker's message
// plumbing (./export.worker.ts) so job.test.ts runs it without a worker.
import type { WorkbookRequest } from '#lib/export/urls.js';
import { collectWorkbookInput, type ExportProgress } from './collect';
import type { FromWorker } from './messages';
import { buildWorkbook } from './workbook';

type AuditModule = Pick<typeof import('../audit/download'), 'auditDownload'>;

/** The job's last message: the file, an error to show, or that the audit code didn't download (only a page reload helps, common/lazy.ts). */
export async function runExport(
	request: WorkbookRequest,
	fetchFn: typeof fetch,
	onProgress: (p: ExportProgress) => void,
	site: string,
	loadAudit: () => Promise<AuditModule> = () => import('../audit/download')
): Promise<Exclude<FromWorker, { type: 'progress' }>> {
	try {
		if (request.auditNodeId) {
			let audit: AuditModule;
			try {
				audit = await loadAudit();
			} catch {
				return { type: 'chunk-failed' };
			}
			return { type: 'done', ...(await audit.auditDownload({ ...request, auditNodeId: request.auditNodeId }, fetchFn, onProgress, site)) };
		}
		const { input, filename } = await collectWorkbookInput(request, fetchFn, onProgress);
		return { type: 'done', bytes: await buildWorkbook(input), filename };
	} catch (err) {
		return { type: 'error', message: err instanceof Error ? err.message : String(err) };
	}
}
