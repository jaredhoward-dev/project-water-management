// The version of the terms of use and privacy notice (/terms, /privacy): the
// date both took effect, in one place. The legal pages show it as their
// "Effective" line; the sign-up form sends it as `acceptTerms`, and
// POST /auth/register refuses any other version and stores it on the account
// (app_user.terms_version, 087; docs/legal-status.md). Bump it when either
// page changes materially, the same day the new text goes live: every account
// that accepted an older one then reads `termsCurrent: false` on /auth/me.
// A module of its own, with no imports, so the legal pages and the e2e
// helpers load nothing else.

/** The terms and privacy notice in force: the date they took effect, `YYYY-MM-DD`. */
export const LEGAL_VERSION = '2026-12-02';

/**
 * The farm view's "Before you look at your farm" notice and its estimate line
 * (frontend `lib/components/farm/farmNotice.ts`, docs/legal/disclaimer-review.md
 * § 3), the date those words took effect, `YYYY-MM-DD`. A farmer's "I
 * understand" records it (app_user.farm_notice_version, 093); /auth/me answers
 * `farmNoticeCurrent`, so bumping it shows every farmer the notice again.
 * Bump it whenever those words change (farmNotice.test.ts fails until you do).
 */
export const FARMER_NOTICE_VERSION = '2026-09-28';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "Effective 27 September 2026." for a `YYYY-MM-DD` version: the legal pages' line under their title. */
export function legalEffective(version: string = LEGAL_VERSION): string {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(version);
	const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
	if (!m || !month) throw new Error(`not a YYYY-MM-DD legal version: ${version}`);
	return `Effective ${Number(m[3])} ${month} ${m[1]}.`;
}
