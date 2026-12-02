// What changed in the terms and privacy notice, version by version, and
// which of those lines the re-acceptance step shows (TermsUpdate.svelte).
import { msg, type Msg } from '#lib/i18n/locale.svelte.js';

/** One version's changes, as TermsUpdate.svelte lists them: its LEGAL_VERSION and its lines (messages, msg()). */
export interface TermsChange<T = string> {
	version: string;
	items: T[];
}

/**
 * Every change made after the version the account accepted, newest version
 * first; all of them when it accepted none (null: an account a script made).
 * Versions are ISO dates, so they compare as strings.
 */
export function changesSince<T>(changes: readonly TermsChange<T>[], accepted: string | null): T[] {
	return changes.filter((c) => accepted === null || c.version > accepted).flatMap((c) => c.items);
}

// i18n-section: terms-update
// What changed, by the version it came in (LEGAL_VERSION, packages/engine/src/legal.ts), newest first. When
// LEGAL_VERSION changes, add its entry on top and keep the older ones: an account that accepted an older version
// (session.user.termsVersion) is shown every change since, so two versions landing between deploys never
// hide the first one's changes (persona-wua-manager, round 4). An account that accepted none sees them all.
export const TERMS_CHANGES: readonly TermsChange<Msg>[] = [
	// The plan records the billing release keeps (issue #953's #944 decisions, Privacy §3, §4 and §7): billing accounts, monthly
	// counts, the first run of one's own, the assistant's daily cost, the billing figures, and the trial fingerprint kept for good.
	{
		version: '2026-12-02',
		items: [
			msg('We now keep plan records: a billing account for each person who creates a project and for each team, its monthly counts of reports and evidence packs, when you first saved a model run of your own, and what the assistant cost each day. We use them for the plans’ limits and for our billing figures, which show accounts by number, not by name. They are deleted with your account.'),
			msg('If you start a free trial of a paid plan, we keep a one-way fingerprint of your email address, not the address, so the same address gets one trial only. It is kept after your account is deleted.')
		]
	},
	// The assistant's model moves from Amazon Bedrock to the Anthropic API (issue #965, Privacy §5–§7): a new sub-processor and its transfer.
	{
		version: '2026-12-01',
		items: [
			msg('The assistant’s AI model is now run by Anthropic, a US company, instead of Amazon Web Services, and a question may be answered in any country where Anthropic runs its models. Anthropic deletes what you send it within 30 days unless its safety checks flag it, and may not use it to train models.')
		]
	},
	// The assistant (issue #610, Privacy §3–§7): what is sent to its model and where it runs, and the counts we keep.
	{
		version: '2026-10-27',
		items: [
			msg('Where a project has the assistant, you can ask an AI model about the project’s model and results. What you type and the project data it reads are sent to the model, which may answer from an AWS region outside South Africa. It is never sent members’ or farmers’ names or email addresses, but the names a project gives its farms, dams and gauges go as written. We keep only counts of how much it is used, never the conversation.')
		]
	},
	// Two-step sign-in (the operator's decisions of 2026-10-08, docs/legal-status.md): who must use it (204, Privacy §9),
	// recovering a lost factor (205, Privacy §3 and §7) and codes by email (206, Privacy §3, §7 and §9).
	{
		version: '2026-10-09',
		items: [
			msg('Two-step sign-in is now needed only to publish to farmers, for licence decisions and evidence packs, and in a project or team that turns it on.'),
			msg('If you can’t get a code, you can remove two-step sign-in yourself after a 3-day wait, or ask a team admin. We keep a record of the request for 90 days.'),
			msg('You can now get your sign-in codes by email instead of from an app. We keep each emailed code until it is used or 10 minutes old.')
		]
	},
	// The Terms §9 clause on map data licensed to us (HydroRIVERS' end-user terms, docs/legal-status.md, 2026-10-02).
	{
		version: '2026-10-03',
		items: [
			msg('Some map data, such as the river network, is licensed to us by others. You may use it in the service and in your projects, results, reports and maps, but not copy or share it on its own, or try to reverse engineer it.')
		]
	},
	// The positions taken pending counsel (docs/legal-status.md, 2026-10-02): lawful bases and the right to object,
	// deleted notes and invitation entries, restores, licence records' dates, registered water use outside the
	// organisation, the organisation's privacy contact, and public comments on a licence application.
	{
		version: '2026-10-02',
		items: [
			msg('We now say which lawful basis covers each use of your information. Alert emails are service messages that never advertise anything, and you can object to them, or to an organisation’s use of your information, at any time.'),
			msg('A deleted note’s text is erased 90 days after it is deleted, and when you delete your account, the partly hidden email in invitation entries is removed.'),
			msg('If we ever restore the database from a backup, we first delete again everything that was deleted after the backup was made.'),
			msg('Licence records, and the names they keep, are kept until a set date and then deleted.'),
			msg('Outside the organisation, registered water use is shown only as totals, never with a name.'),
			msg('Each organisation can now name whom to ask about your information; you’ll find it on your farm page and in your invitation.'),
			msg('When you comment publicly on a licence application, the applicant receives your comment, display name and date for their public participation report, and your email only if you tick the box to join their register. You can also comment through a share link without joining the project.')
		]
	}
];
