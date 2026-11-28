// Where rendered PDFs live (STORAGE; docs/run-locally.md § Reports,
// docs/deployment.md § Reports). One S3 API for both:
//
//   local — default. MinIO from docker-compose (`pnpm dev:s3:up`) at
//           S3_ENDPOINT, with its throwaway root credentials. The bucket is
//           created on first use, and by `pnpm dev:s3:up`, which also gives
//           the reports bucket production's 7-day expiry
//           (applyLocalReportsLifecycle). No AWS account.
//   s3    — production: the private reports bucket (REPORTS_BUCKET, SSE,
//           7-day lifecycle; infra/reports.tf), credentials from the Lambda's
//           role, the region from its environment.
//
// A PDF's key is derived from its ids (reportKey), never stored or taken from
// a message, so nothing can point a download at another project's file. (One
// exception, a removal only: a renderer's answer names the project, so the
// worker can queue a PDF stored after its report was deleted, once no report
// of that id exists anywhere; 398_report_pdf_orphan.)
// Downloads are short-lived signed URLs, minted per click by the auth-checked
// GET /projects/:id/reports/:jobId/pdf (a 302), so the only lasting handle on
// a PDF is that route, behind the session, the WAF and the project's
// membership (docs/security.md § Reports). REPORT_DOWNLOADS picks the signer:
//
//   presigned  — default. A pre-signed S3 GET on the storage above (MinIO
//                locally): no AWS account, no CloudFront.
//   cloudfront — production: a CloudFront signed URL on the site's own
//                origin (SITE_URL/reports/…), which CloudFront serves from the
//                private bucket through its origin access control, behind the
//                WAF (infra/reports.tf). Signed with the private key of the
//                distribution's trusted key group (CLOUDFRONT_KEY_PAIR_ID,
//                CLOUDFRONT_PRIVATE_KEY from the API's runtime secret;
//                CLOUDFRONT_PUBLIC_KEY, its public half, checked against it at
//                cold start). The API itself can't read the bucket.
//
// The AWS SDK is imported lazily, like the mail and queue transports.
import type { S3Client } from '@aws-sdk/client-s3';
import { REPORT_RETENTION_DAYS } from '@water-management/engine/retention';
import { assertKeyPair, signCloudFrontUrl } from './cloudfrontSign.js';

export const STORAGES = ['local', 's3'] as const;
export type Storage = (typeof STORAGES)[number];

export function storageKind(value: string | undefined = process.env.STORAGE): Storage {
	const v = value?.trim() || 'local';
	if (!(STORAGES as readonly string[]).includes(v)) throw new Error(`unknown STORAGE "${v}" (expected ${STORAGES.join(', ')})`);
	return v as Storage;
}

export const REPORT_DOWNLOADS = ['presigned', 'cloudfront'] as const;
export type ReportDownloads = (typeof REPORT_DOWNLOADS)[number];

export function reportDownloads(value: string | undefined = process.env.REPORT_DOWNLOADS): ReportDownloads {
	const v = value?.trim() || 'presigned';
	if (!(REPORT_DOWNLOADS as readonly string[]).includes(v)) throw new Error(`unknown REPORT_DOWNLOADS "${v}" (expected ${REPORT_DOWNLOADS.join(', ')})`);
	return v as ReportDownloads;
}

/**
 * Signed download links last this long (seconds): long enough for the
 * browser to follow the API's redirect and start the download (S3 and CloudFront check the
 * expiry when the GET starts, not while it streams), short enough that a
 * leaked or logged link is useless almost at once.
 */
export const DOWNLOAD_URL_TTL_SECONDS = 60;
/** The bucket's lifecycle deletes PDFs after this many days (infra/reports.tf); rows go a day later. The engine's, which the texts read too. */
export { REPORT_RETENTION_DAYS };

export const reportsBucket = () => process.env.REPORTS_BUCKET?.trim() || 'water-reports';

/**
 * Issued evidence packs' PDFs (119_pack_render; docs/evidence-pack.md § The
 * PDF): their own bucket, because a pack's PDF is kept for good. Production's
 * is versioned with an Object Lock default retention and no lifecycle
 * (infra/packs.tf), so an object can't be deleted or overwritten while the
 * pack's verify link answers with its hash; locally it is a plain MinIO bucket,
 * created on first use like the reports one.
 */
export const packsBucket = () => process.env.PACKS_BUCKET?.trim() || 'water-packs';

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The object key of a pack's PDF: its ids and the PDF's own SHA-256
 * (app_record_pack_pdf builds the same key in SQL). Content-addressed, so a
 * second render (a retry, a redelivered request) is a second object, never an
 * overwrite of the one recorded; only the first recorded counts.
 */
export function packPdfKey(projectId: string, packId: string, sha256: string): string {
	if (!UUID.test(projectId) || !UUID.test(packId)) throw new Error('packPdfKey: ids must be UUIDs');
	if (!SHA256.test(sha256)) throw new Error('packPdfKey: the hash must be a lowercase hex SHA-256');
	return `packs/${projectId.toLowerCase()}/${packId.toLowerCase()}/${sha256}.pdf`;
}

/**
 * The object key of an applicant's copy of a pack (165_applicant_copy;
 * app_record_applicant_pack_pdf builds the same key in SQL): beside the
 * pack's own PDF, under `applicant/`, by the copy's own SHA-256.
 */
export function applicantPackPdfKey(projectId: string, packId: string, sha256: string): string {
	if (!UUID.test(projectId) || !UUID.test(packId)) throw new Error('applicantPackPdfKey: ids must be UUIDs');
	if (!SHA256.test(sha256)) throw new Error('applicantPackPdfKey: the hash must be a lowercase hex SHA-256');
	return `packs/${projectId.toLowerCase()}/${packId.toLowerCase()}/applicant/${sha256}.pdf`;
}

/** An applicant's copy's download file name: "evidence-pack", its version and short code, "applicant-copy". No catchment name: the applicant may not read the project's. */
export function applicantPackFileName(version: number, shortCode: string): string {
	return `evidence-pack-v${version}-${shortCode.replace(/[^0-9a-f-]/gi, '')}-applicant-copy.pdf`;
}

/** A pack PDF's download file name: the catchment, "evidence-pack", its version and short code. */
export function packFileName(projectName: string, version: number, shortCode: string): string {
	const slug = reportFileName(projectName, 'x').replace(/-report-x\.pdf$/, '');
	return `${slug}-evidence-pack-v${version}-${shortCode.replace(/[^0-9a-f-]/gi, '')}.pdf`;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The object key of a report's PDF. */
export function reportKey(projectId: string, reportId: string): string {
	if (!UUID.test(projectId) || !UUID.test(reportId)) throw new Error('reportKey: ids must be UUIDs');
	return `reports/${projectId.toLowerCase()}/${reportId.toLowerCase()}.pdf`;
}

/** A download file name from a project's name: letters, digits and dashes only. */
export function reportFileName(projectName: string, date: string): string {
	const slug = projectName
		.normalize('NFKD')
		.replace(/[^\w\s-]/g, '')
		.trim()
		.replace(/[\s_]+/g, '-')
		.replace(/-+/g, '-')
		.slice(0, 60)
		.toLowerCase();
	return `${slug || 'catchment'}-report-${date}.pdf`;
}

let client: Promise<{ s3: S3Client; sdk: typeof import('@aws-sdk/client-s3') }> | undefined;
const bucketsReady = new Map<string, Promise<void>>();

function s3() {
	client ??= import('@aws-sdk/client-s3').then((sdk) => {
		if (storageKind() === 's3') return { s3: new sdk.S3Client({}), sdk };
		// MinIO: path-style addressing, its root credentials (DEV-ONLY, docker-compose.yml).
		return {
			s3: new sdk.S3Client({
				endpoint: process.env.S3_ENDPOINT?.trim() || 'http://127.0.0.1:9002',
				region: process.env.S3_REGION?.trim() || 'us-east-1',
				forcePathStyle: true,
				credentials: {
					accessKeyId: process.env.S3_ACCESS_KEY_ID?.trim() || 'minioadmin',
					secretAccessKey: process.env.S3_SECRET_ACCESS_KEY?.trim() || 'minioadmin'
				}
			}),
			sdk
		};
	});
	return client;
}

/** Locally, create a bucket once if MinIO doesn't have it (production's come from Terraform). */
async function ensureBucket(bucket: string): Promise<void> {
	if (storageKind() === 's3') return;
	let ready = bucketsReady.get(bucket);
	if (!ready) {
		ready = (async () => {
			const { s3: c, sdk } = await s3();
			try {
				await c.send(new sdk.HeadBucketCommand({ Bucket: bucket }));
			} catch {
				await c.send(new sdk.CreateBucketCommand({ Bucket: bucket })).catch((err: { name?: string }) => {
					if (err.name !== 'BucketAlreadyOwnedByYou' && err.name !== 'BucketAlreadyExists') throw err;
				});
			}
		})().catch((err) => {
			bucketsReady.delete(bucket);
			throw err;
		});
		bucketsReady.set(bucket, ready);
	}
	return ready;
}

/** Store a PDF (server-side encrypted in production by the bucket's default). */
export async function putPdf(key: string, body: Uint8Array): Promise<void> {
	await ensureBucket(reportsBucket());
	const { s3: c, sdk } = await s3();
	await c.send(new sdk.PutObjectCommand({ Bucket: reportsBucket(), Key: key, Body: body, ContentType: 'application/pdf' }));
}

/**
 * Store an evidence pack's PDF under packPdfKey. The upload carries its own
 * SHA-256 (x-amz-checksum-sha256), so the store refuses bytes that aren't the
 * ones hashed, and an Object Lock bucket (production's) gets the integrity
 * checksum it requires of every put.
 */
export async function putPackPdf(key: string, body: Uint8Array, sha256: string): Promise<void> {
	if (!SHA256.test(sha256)) throw new Error('putPackPdf: the hash must be a lowercase hex SHA-256');
	await ensureBucket(packsBucket());
	const { s3: c, sdk } = await s3();
	await c.send(
		new sdk.PutObjectCommand({
			Bucket: packsBucket(),
			Key: key,
			Body: body,
			ContentType: 'application/pdf',
			ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64')
		})
	);
}

/**
 * Whether the packs bucket holds a pack PDF under `key` whose stored SHA-256
 * checksum is `sha256` (hex): the worker's check of the renderer's answer
 * before the hash is recorded for good (jobs/handlers/pack-render.ts). A HEAD
 * with checksum mode on, so S3 returns the checksum it verified at upload;
 * the object's bytes aren't read. `missing` when there is no such object,
 * `mismatch` (with what is stored) when its checksum is another hash or none.
 */
export async function headPackPdf(
	key: string,
	sha256: string
): Promise<{ ok: true } | { ok: false; reason: 'missing' } | { ok: false; reason: 'mismatch'; stored: string | null }> {
	if (!SHA256.test(sha256)) throw new Error('headPackPdf: the hash must be a lowercase hex SHA-256');
	await ensureBucket(packsBucket());
	const { s3: c, sdk } = await s3();
	let head: { ChecksumSHA256?: string };
	try {
		head = await c.send(new sdk.HeadObjectCommand({ Bucket: packsBucket(), Key: key, ChecksumMode: 'ENABLED' }));
	} catch (err) {
		const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
		if (e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return { ok: false, reason: 'missing' };
		throw err;
	}
	const stored = head.ChecksumSHA256 ?? null;
	const expected = Buffer.from(sha256, 'hex').toString('base64');
	return stored === expected ? { ok: true } : { ok: false, reason: 'mismatch', stored };
}

/**
 * The API's cold-start check (lambda.ts): with REPORT_DOWNLOADS=cloudfront,
 * refuse to start unless the signing key is the private half of the public
 * key Terraform trusts (cloudfrontSign.ts assertKeyPair). Off (presigned) it
 * does nothing.
 */
export function assertDownloadSigner(): void {
	if (reportDownloads() !== 'cloudfront') return;
	assertKeyPair(process.env.CLOUDFRONT_PRIVATE_KEY ?? '', process.env.CLOUDFRONT_PUBLIC_KEY ?? '');
}

/**
 * The object key of a pack's reproduction bundle (122_pack_bundle;
 * docs/evidence-pack.md § Reproduction), beside its PDF in the packs bucket:
 * its ids and the zip's own SHA-256 (app_record_pack_bundle builds the same
 * key in SQL, and the issue route checks the two agree).
 */
export function packBundleKey(projectId: string, packId: string, sha256: string): string {
	if (!UUID.test(projectId) || !UUID.test(packId)) throw new Error('packBundleKey: ids must be UUIDs');
	if (!SHA256.test(sha256)) throw new Error('packBundleKey: the hash must be a lowercase hex SHA-256');
	return `packs/${projectId.toLowerCase()}/${packId.toLowerCase()}/${sha256}.zip`;
}

/** A bundle's download file name: the name its README tells the reader to pass to `pnpm reproduce:pack`. */
export const packBundleFileName = (shortCode: string) => `pack-${shortCode.replace(/[^0-9a-f-]/gi, '')}.zip`;

/**
 * Store a pack's reproduction bundle under packBundleKey, as putPackPdf
 * stores its PDF: the upload carries its SHA-256, so the store refuses bytes
 * that aren't the ones hashed (and an Object Lock bucket gets the integrity
 * checksum it requires). The API does this when it issues the pack.
 */
export async function putPackBundle(key: string, body: Uint8Array, sha256: string): Promise<void> {
	if (!SHA256.test(sha256)) throw new Error('putPackBundle: the hash must be a lowercase hex SHA-256');
	await ensureBucket(packsBucket());
	const { s3: c, sdk } = await s3();
	const checksum = Buffer.from(sha256, 'hex').toString('base64');
	let stored;
	try {
		// If-None-Match: never a second version of a key (Object Lock keeps every version for the retention period).
		stored = await c.send(
			new sdk.PutObjectCommand({ Bucket: packsBucket(), Key: key, Body: body, ContentType: 'application/zip', ChecksumSHA256: checksum, IfNoneMatch: '*' })
		);
	} catch (err) {
		// 412: the key is taken, by these very bytes: it names their SHA-256, and every put under it
		// carried that checksum, which the store checks (an issue that rolled back after its put, then
		// issued again). S3 and MinIO both honour conditional writes (packs.db.test.ts).
		if (isPreconditionFailed(err)) return;
		throw err;
	}
	assertStoredChecksum(key, checksum, stored.ChecksumSHA256);
}

/**
 * Read a pack's reproduction bundle back from the packs bucket (the
 * pack_reproduce job, jobs/handlers/pack-reproduce.ts; 154_pack_reproduce).
 * Checksum mode is on, so the SDK checks the bytes against the SHA-256 they
 * were stored with; the job also hashes them against the pack's recorded
 * bundle_sha256. `null` when there is no object under the key; refused (an
 * Error) when the object is larger than `maxBytes`, before its body is read.
 */
export async function getPackBundle(key: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
	await ensureBucket(packsBucket());
	const { s3: c, sdk } = await s3();
	let res;
	try {
		res = await c.send(new sdk.GetObjectCommand({ Bucket: packsBucket(), Key: key, ChecksumMode: 'ENABLED' }));
	} catch (err) {
		const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
		if (e.name === 'NoSuchKey' || e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return null;
		throw err;
	}
	if (res.ContentLength !== undefined && res.ContentLength > maxBytes) {
		res.Body?.transformToWebStream().cancel().catch(() => {});
		throw new Error(`the stored bundle ${key} is ${res.ContentLength} bytes, more than a bundle holds (${maxBytes})`);
	}
	if (!res.Body) throw new Error(`the stored bundle ${key} has no body`);
	const bytes = await res.Body.transformToByteArray();
	if (bytes.length > maxBytes) throw new Error(`the stored bundle ${key} is more than a bundle holds (${maxBytes} bytes)`);
	return new Uint8Array(bytes);
}

/** A conditional write refused because the object exists (HTTP 412). */
export function isPreconditionFailed(err: unknown): boolean {
	const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
	return e?.name === 'PreconditionFailed' || e?.$metadata?.httpStatusCode === 412;
}

/**
 * The store answers a put with the SHA-256 it computed over the bytes it
 * kept; before the hash is recorded (and published by verify) it must be the
 * one the bytes were built with. S3 and MinIO refuse a put whose bytes don't
 * match the checksum sent, so this catches a store that skipped the check.
 */
export function assertStoredChecksum(key: string, sent: string, stored: string | undefined): void {
	if (stored !== sent) throw new Error(`the store answered ${key} with SHA-256 ${stored ?? '(none)'}, not the ${sent} sent: not recorded`);
}

/**
 * A signed GET for a PDF, downloaded under `fileName` (REPORT_DOWNLOADS picks
 * S3 or CloudFront). Signing is local: no request is made.
 */
export async function downloadUrl(key: string, fileName: string, expiresIn = DOWNLOAD_URL_TTL_SECONDS, now = Date.now()): Promise<string> {
	return signedGet(reportsBucket(), key, fileName, expiresIn, now);
}

/**
 * A signed GET for an evidence pack's PDF (packPdfKey), as downloadUrl: a
 * pre-signed GET on the packs bucket locally, a CloudFront signed URL on the
 * site's /packs/* path in production (infra/packs.tf).
 */
export async function packDownloadUrl(key: string, fileName: string, expiresIn = DOWNLOAD_URL_TTL_SECONDS, now = Date.now()): Promise<string> {
	return signedGet(packsBucket(), key, fileName, expiresIn, now);
}

async function signedGet(bucket: string, key: string, fileName: string, expiresIn: number, now: number): Promise<string> {
	const disposition = `attachment; filename="${fileName}"`;
	if (reportDownloads() === 'cloudfront') {
		const keyPairId = process.env.CLOUDFRONT_KEY_PAIR_ID?.trim() ?? '';
		const privateKey = process.env.CLOUDFRONT_PRIVATE_KEY ?? '';
		if (!keyPairId || !privateKey.trim()) throw new Error('REPORT_DOWNLOADS=cloudfront needs CLOUDFRONT_KEY_PAIR_ID and CLOUDFRONT_PRIVATE_KEY');
		const site = (process.env.SITE_URL || 'http://localhost:7777').trim().replace(/\/+$/, '');
		// The bucket's key is the path (the /reports/* or /packs/* behaviour), and S3 sets the
		// file name from the forwarded query; the signature covers both.
		const url = `${site}/${key}?response-content-disposition=${encodeURIComponent(disposition)}`;
		return signCloudFrontUrl(url, Math.floor(now / 1000) + expiresIn, { keyPairId, privateKey });
	}
	const { s3: c, sdk } = await s3();
	const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
	return getSignedUrl(
		c,
		new sdk.GetObjectCommand({ Bucket: bucket, Key: key, ResponseContentDisposition: disposition }),
		{ expiresIn }
	);
}

/**
 * Production's reports bucket rule (infra/reports.tf
 * aws_s3_bucket_lifecycle_configuration.reports): every object under
 * `reports/` expires REPORT_RETENTION_DAYS after it was written. The same id,
 * prefix and age locally. Production's rule also aborts incomplete multipart
 * uploads after a day; it is left out here, since MinIO's lifecycle has no
 * such action (it cleans stale uploads up itself), and putPdf never uploads in
 * parts.
 */
export const REPORTS_LIFECYCLE_RULE = {
	ID: 'expire-reports',
	Status: 'Enabled',
	Filter: { Prefix: 'reports/' },
	Expiration: { Days: REPORT_RETENTION_DAYS }
} as const;

/**
 * Locally (`pnpm dev:s3:up`, issue #911): create the reports bucket if MinIO
 * lacks it and give it production's expiry rule, so a local PDF goes after 7
 * days as it does in production, not only when the 8-day purge or an erasure
 * reaches it. Idempotent: putting a bucket's lifecycle replaces the whole
 * configuration with this one rule. Refused under STORAGE=s3, whose bucket
 * and rule are Terraform's.
 */
export async function applyLocalReportsLifecycle(): Promise<{ bucket: string }> {
	if (storageKind() === 's3') throw new Error("STORAGE=s3: the reports bucket's lifecycle is Terraform's (infra/reports.tf), not this script's");
	const bucket = reportsBucket();
	await ensureBucket(bucket);
	const { s3: c, sdk } = await s3();
	await c.send(new sdk.PutBucketLifecycleConfigurationCommand({ Bucket: bucket, LifecycleConfiguration: { Rules: [{ ...REPORTS_LIFECYCLE_RULE, Filter: { ...REPORTS_LIFECYCLE_RULE.Filter }, Expiration: { ...REPORTS_LIFECYCLE_RULE.Expiration } }] } }));
	return { bucket };
}

/** Delete a PDF (local purge; production's lifecycle rule does this). Missing is fine. */
export async function deletePdf(key: string): Promise<void> {
	const { s3: c, sdk } = await s3();
	await c.send(new sdk.DeleteObjectCommand({ Bucket: reportsBucket(), Key: key }));
}

/** Tests: forget the client, so a changed environment takes effect. */
export function resetStorageClient(): void {
	client = undefined;
	bucketsReady.clear();
}
