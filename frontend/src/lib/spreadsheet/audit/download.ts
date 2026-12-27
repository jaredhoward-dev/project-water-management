// A farm's audit workbook (issue #68) from its request to the file's bytes.
// The export worker imports this module dynamically and only for an audit
// download (../export/job.ts), so the engine's plan (verify/audit.ts) and the
// layout sit in a chunk of their own that a plain run export never loads.
import type { WorkbookRequest } from '#lib/export/urls.js';
import type { ExportProgress } from '../export/collect';
import { buildAuditWorkbook } from './auditWorkbook';
import { collectAudit } from './collect';

export async function auditDownload(
	request: WorkbookRequest & { auditNodeId: string },
	fetchFn: typeof fetch,
	onProgress: (p: ExportProgress) => void,
	site: string
): Promise<{ bytes: Uint8Array<ArrayBuffer>; filename: string }> {
	const { plan, run, filename } = await collectAudit(request, fetchFn, onProgress);
	return { bytes: await buildAuditWorkbook({ plan, run, site }), filename };
}
