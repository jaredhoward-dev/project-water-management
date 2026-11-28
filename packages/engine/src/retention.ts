// How long the app keeps what it makes for a reader; a module of its own (subpath
// `@water-management/engine/retention`) so a Lambda that needs only the number
// doesn't bundle the engine.
/**
 * Days a server-made report PDF is kept: the reports bucket's lifecycle
 * deletes it then (infra/reports.tf; backend reports/storage.ts), and every
 * text that says how long (the emailed link, the report pages) reads it here.
 */
export const REPORT_RETENTION_DAYS = 7;
