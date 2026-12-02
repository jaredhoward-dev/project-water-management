// Email bodies: short, plain, accessible HTML (semantic markup, real link
// text, no images, no layout tables) plus a text alternative with the same
// content. Every interpolated value is HTML-escaped — project and team names
// and display names are user-controlled and these emails go to addresses the
// user merely typed in.
import { dayText } from '@water-management/engine';
import { REPORT_RETENTION_DAYS } from '@water-management/engine/retention';
import { language } from '@water-management/engine/languages';
import { PLAN_ENDED_GRACE_DAYS } from '@water-management/engine/plans';
import { DEFAULT_TIME_ZONE } from '../projects/timeZone.js';
import { LOCALES, mailT, mailLanguage, type Locale, type MailTranslator } from './i18n/index.js';
import type { Mail, MailKind } from './transport.js';
import { PLAIN_RUN_REACHES, type ErratumReach, type Reach } from '../errata/reach.js';

// The farmer-facing emails (verify, reset, the farmer invite) take their
// words from the catalogue in ./i18n (WP-2.5). The workspace's own emails
// (project/team invites, report ready) stay English, as the workspace does.
export { LOCALES, type Locale };

// The app's name (issue #551; the frontend's pair is in frontend/src/lib/brand.ts):
// a proper noun, never translated. The abbreviation goes in subjects and
// sentences, the full name in the sign-off under every email.
export const PRODUCT = 'IC-WBT';
export const PRODUCT_FULL = 'Integrated Catchment - Water Balance Tool';
const SIGN_OFF = `— ${PRODUCT_FULL} (${PRODUCT})`;

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ESC[ch]!);

/** Absolute link into the site: SITE_URL + path + ?<param>=<token>. */
export function siteLink(path: string, token: string, param = 'token'): string {
	const base = (process.env.SITE_URL || 'http://localhost:7777').replace(/\/+$/, '');
	return `${base}${path}?${param}=${encodeURIComponent(token)}`;
}

/** A run of text in another language than the mail's (a WUA notice written in English in an Afrikaans mail): `<span lang>` in HTML (WCAG 3.1.2). */
export type Inline = string | { text: string; lang: string };
/** A paragraph: plain text, or runs of which some carry their own language. */
export type Para = string | Inline[];

/** A paragraph as plain text (the text part, and the digest's one-line items). */
export const paraText = (p: Para): string => (typeof p === 'string' ? p : p.map((x) => (typeof x === 'string' ? x : x.text)).join(''));

const paraHtml = (p: Para): string =>
	typeof p === 'string' ? escapeHtml(p) : p.map((x) => (typeof x === 'string' ? escapeHtml(x) : `<span lang="${escapeHtml(x.lang)}">${escapeHtml(x.text)}</span>`)).join('');

export type Body = {
	heading: string;
	paragraphs: Para[];
	/** A one-time code, shown large after the paragraphs (the emailed second-factor code, 206): digits only. */
	code?: string;
	/** The button. None for a mail that carries a code to type, not a link to open. */
	action?: { label: string; url: string };
	footer: string[];
	/** Small links under the footer (an alert's unsubscribe and manage links), as real links in HTML and "label: url" in text. */
	links?: { label: string; url: string }[];
	/**
	 * A question with answer links, after the action and before the footer
	 * (an alert's "Was this useful? Yes · No", 151_alert_feedback): plain
	 * links, never an image or a pixel, in HTML; "label: url" in text.
	 */
	ask?: { question: string; answers: { label: string; url: string }[] };
};

/** `tr` supplies the frame's words and, through `tr.lang`, the `<html lang>`: the one language every word of the email is in (mailLanguage). */
export function render(kind: MailKind, to: string, subject: string, b: Body, tr: MailTranslator = mailT('en')): Mail {
	const links = b.links ?? [];
	const fallbackLine = tr.t('mail.buttonFallback');
	const text = [
		b.heading,
		'',
		...b.paragraphs.flatMap((p) => [paraText(p), '']),
		...(b.code ? [b.code, ''] : []),
		...(b.action ? [`${b.action.label}: ${b.action.url}`, ''] : []),
		...(b.ask ? [b.ask.question, ...b.ask.answers.map((a) => `${a.label}: ${a.url}`), ''] : []),
		...b.footer.flatMap((p) => [p, '']),
		...links.flatMap((l) => [`${l.label}: ${l.url}`, '']),
		SIGN_OFF
	].join('\n');
	const p = (s: Para) => `<p style="margin:0 0 16px">${paraHtml(s)}</p>`;
	const url = b.action ? escapeHtml(b.action.url) : '';
	const html = `<!doctype html>
<html lang="${tr.lang}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background:#ffffff;color:#1a1a1a;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:16px;line-height:1.5">
<main style="max-width:560px">
<h1 style="font-size:20px;margin:0 0 16px">${escapeHtml(b.heading)}</h1>
${b.paragraphs.map(p).join('\n')}
${b.code ? `<p style="margin:24px 0;font-size:32px;font-weight:700;letter-spacing:0.2em;font-family:ui-monospace,Menlo,Consolas,monospace">${escapeHtml(b.code)}</p>\n` : ''}${b.action ? `<p style="margin:24px 0"><a href="${url}" style="display:inline-block;padding:10px 18px;background:#1d4e89;color:#ffffff;border-radius:6px;text-decoration:underline;font-weight:600">${escapeHtml(b.action.label)}</a></p>
<p style="margin:0 0 16px;font-size:14px">${escapeHtml(fallbackLine)}<br><a href="${url}" style="color:#1d4e89;word-break:break-all">${url}</a></p>\n` : ''}${b.ask ? `<p style="margin:0 0 16px">${escapeHtml(b.ask.question)} ${b.ask.answers.map((a) => `<a href="${escapeHtml(a.url)}" style="color:#1d4e89;font-weight:600">${escapeHtml(a.label)}</a>`).join(' · ')}</p>\n` : ''}${b.footer.map(p).join('\n')}${links.length ? `\n<p style="margin:0 0 16px;font-size:14px">${links.map((l) => `<a href="${escapeHtml(l.url)}" style="color:#1d4e89">${escapeHtml(l.label)}</a>`).join(' · ')}</p>` : ''}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a">${escapeHtml(SIGN_OFF)}</p>
</main>
</body>
</html>`;
	return { kind, to, subject, text, html };
}

export function verifyEmailMail(to: string, url: string, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { email: to, product: PRODUCT };
	return render(
		'verify',
		to,
		tr.t('mail.verify.subject', v),
		{
			heading: tr.t('mail.verify.heading'),
			paragraphs: [tr.t('mail.verify.body', v)],
			action: { label: tr.t('mail.verify.action'), url },
			footer: [tr.t('mail.verify.expires'), tr.t('mail.verify.ignore')]
		},
		tr
	);
}

/**
 * To the NEW address of a change of email address (auth/email-change-routes.ts,
 * 347): the account switches to it only when this link is used.
 */
export function emailChangeMail(to: string, url: string, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { email: to, product: PRODUCT };
	return render(
		'email_change',
		to,
		tr.t('mail.change.subject', v),
		{
			heading: tr.t('mail.change.heading'),
			paragraphs: [tr.t('mail.change.body', v)],
			action: { label: tr.t('mail.change.action'), url },
			footer: [tr.t('mail.change.expires'), tr.t('mail.change.ignore')]
		},
		tr
	);
}

/** To the OLD address once a change of email address is confirmed: its holder learns of it. */
export function emailChangedMail(to: string, newEmail: string, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { newEmail, product: PRODUCT };
	return render(
		'email_changed',
		to,
		tr.t('mail.changed.subject', v),
		{
			heading: tr.t('mail.changed.heading'),
			paragraphs: [tr.t('mail.changed.body', v)],
			footer: [tr.t('mail.changed.notYou')]
		},
		tr
	);
}

/**
 * To the owner of an address someone signed up with again (auth/routes.ts
 * /register): the sign-up page answers the same for a new and a taken
 * address, so the owner learns it here, with a password-reset link in case
 * they forgot theirs.
 */
export function accountExistsMail(to: string, url: string, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { email: to, product: PRODUCT };
	return render(
		'account_exists',
		to,
		tr.t('mail.exists.subject', v),
		{
			heading: tr.t('mail.exists.heading'),
			paragraphs: [tr.t('mail.exists.body', v), tr.t('mail.exists.signIn')],
			action: { label: tr.t('mail.exists.action'), url },
			footer: [tr.t('mail.reset.expires'), tr.t('mail.exists.ignore')]
		},
		tr
	);
}

/**
 * To the holder of an address another account asked to change to
 * (auth/email-change-routes.ts /change-email, 347): the requester is answered
 * the same as for a free address, so the holder learns it here. Nothing
 * names the requester or their account. The link is the holder's own way in:
 * a password reset for a confirmed account (`reset`), or a confirmation link
 * for one never confirmed (`confirm`), which can't sign in until it is.
 */
export function emailChangeTakenMail(to: string, link: { kind: 'reset' | 'confirm'; url: string }, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { email: to, product: PRODUCT };
	const confirm = link.kind === 'confirm';
	return render(
		'email_change_taken',
		to,
		tr.t('mail.changeTaken.subject', v),
		{
			heading: tr.t('mail.changeTaken.heading'),
			paragraphs: [tr.t('mail.changeTaken.body', v), tr.t(confirm ? 'mail.changeTaken.confirm' : 'mail.changeTaken.signIn')],
			action: { label: tr.t(confirm ? 'mail.changeTaken.confirmAction' : 'mail.changeTaken.resetAction'), url: link.url },
			footer: [tr.t(confirm ? 'mail.verify.expires' : 'mail.reset.expires'), tr.t('mail.changeTaken.ignore')]
		},
		tr
	);
}

export function resetPasswordMail(to: string, url: string, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { email: to, product: PRODUCT };
	return render(
		'reset',
		to,
		tr.t('mail.reset.subject', v),
		{
			heading: tr.t('mail.reset.heading'),
			paragraphs: [tr.t('mail.reset.body', v), tr.t('mail.reset.signsOut')],
			action: { label: tr.t('mail.reset.action'), url },
			footer: [tr.t('mail.reset.expires'), tr.t('mail.reset.ignore')]
		},
		tr
	);
}

export type InviteTarget = { kind: 'project' | 'team'; name: string; role: string };

/**
 * How the invitee accepts (invites/invites.ts inviteByEmail):
 * `sign-up`: the address has no account; the link is `/register?invite=…`.
 * `confirm`: an unverified account already has the address; the link is a
 * verify-email link, and confirming accepts the invitation.
 * `accept`: a verified account has the address; the link is the invitations
 * page, where its holder signs in and accepts or declines (issue #136).
 */
export type InviteMode = 'sign-up' | 'confirm' | 'accept';

/**
 * A role value as the email names it: the UI's names (frontend
 * lib/api/roleLabels.ts, issue #162), one set for projects and teams. A team
 * `member` is an editor on every team project and an `admin` an owner, so the
 * invitee reads the same word the app will show them. Unknown values as sent.
 */
const ROLE_NAME: Readonly<Record<string, string>> = {
	farmer: 'farmer',
	contributor: 'applicant',
	viewer: 'viewer',
	analyst: 'analyst',
	editor: 'editor',
	owner: 'owner',
	member: 'editor',
	admin: 'owner'
};
export function roleName(role: string): string {
	return Object.hasOwn(ROLE_NAME, role) ? ROLE_NAME[role]! : role;
}

/**
 * The organisation that decides about the information an invite concerns, and whom to ask (POPIA s18(1)(b);
 * 168_team_privacy_contact): the project's team, or the team invited to. Absent when it has set no contact.
 */
export type InviteContact = { organisation: string; name: string; email: string; postal: string | null };

/** An invite to a project or team, in one of the three modes (InviteMode). */
export function inviteMail(
	to: string,
	url: string,
	inviterName: string,
	target: InviteTarget,
	mode: InviteMode = 'sign-up',
	contact: InviteContact | null = null
): Mail {
	const what = target.kind === 'project' ? `the catchment project “${target.name}”` : `the team “${target.name}”`;
	const role = roleName(target.role);
	const invited = `${inviterName} invited you to ${what} as ${/^[aeiou]/i.test(role) ? 'an' : 'a'} ${role}.`;
	const confirm = mode === 'confirm';
	return render('invite', to, `${inviterName} invited you to ${PRODUCT}`, {
		heading: `You're invited to ${PRODUCT}`,
		paragraphs: confirm
			? [invited, `There is already an ${PRODUCT} account for ${to}. Confirm that this is your email address to accept.`]
			: mode === 'accept'
				? [invited, `Sign in to ${PRODUCT} as ${to} to accept or decline. You won't join until you accept.`]
				: [invited, `Create your ${PRODUCT} account with this email address (${to}) to accept.`],
		action: confirm
			? { label: 'Confirm email and accept', url }
			: mode === 'accept'
				? { label: 'See the invitation', url }
				: { label: 'Create account and accept', url },
		// The privacy notice's address: an invitee's details are processed before they reach sign-up (POPIA s18).
		footer: (confirm
			? [
					'This link expires in 48 hours.',
					`If you never created an ${PRODUCT} account, someone else registered your address: don't confirm it — use “Forgot password” on the sign-in page to take the account over instead.`
				]
			: ['This invitation expires in 7 days.', "If you weren't expecting this, you can ignore this email."]
		)
			.concat(
				contact
					? [
							`${contact.organisation} decides about your information in its projects. Questions about it: ${contact.name}, ${contact.email}.`,
							...(contact.postal ? [`Or write to ${contact.name} at: ${contact.postal}`] : [])
						]
					: []
			)
			.concat(`How we handle your information: ${sitePage('/privacy')}`)
	});
}

/** "A", "A and B", "A, B and C". */
export function listText(items: readonly string[], and = 'and'): string {
	if (items.length <= 1) return items[0] ?? '';
	return `${items.slice(0, -1).join(', ')} ${and} ${items.at(-1)}`;
}

export type FarmerInviteFacts = { catchment: string; farms: string[]; contact?: InviteContact | null };

/**
 * A farmer invite (WP-2.2): "{inviter} invited you to see {farm} in
 * {catchment}". The same modes as `inviteMail`; `locale` (invite.locale)
 * picks the wording, English where Afrikaans has none yet.
 */
export function farmerInviteMail(
	to: string,
	url: string,
	inviterName: string,
	facts: FarmerInviteFacts,
	mode: InviteMode = 'sign-up',
	locale: Locale = 'en'
): Mail {
	const tr = mailT(locale);
	const confirm = mode === 'confirm';
	const farms = facts.farms.length ? listText(facts.farms, tr.t('mail.farmer.and')) : tr.t('mail.farmer.yourFarm');
	const v = { inviter: inviterName, farms, catchment: facts.catchment, email: to, product: PRODUCT };
	return render(
		'farmer_invite',
		to,
		tr.t('mail.farmer.subject', v),
		{
			heading: tr.t('mail.farmer.heading', v),
			paragraphs: [
				tr.t('mail.farmer.body', v),
				tr.t('mail.farmer.privacy'),
				// Before the sign-up button: the farmer reads it before they can see a figure (CPA s49 research, R4).
				tr.t('mail.farmer.estimate'),
				tr.t(confirm ? 'mail.invite.confirm' : mode === 'accept' ? 'mail.invite.accept' : 'mail.invite.signUp', v)
			],
			action: { label: tr.t(confirm ? 'mail.invite.confirmAction' : mode === 'accept' ? 'mail.invite.acceptAction' : 'mail.invite.signUpAction'), url },
			// The privacy notice's address: a farmer's details are processed before they reach sign-up (POPIA s18).
			footer: [
				...(confirm
					? [tr.t('mail.invite.confirmExpires'), tr.t('mail.invite.confirmTakeOver', v)]
					: [tr.t('mail.invite.signUpExpires'), tr.t('mail.invite.signUpIgnore')]),
				// Who decides about the farmer's information, when the catchment's team has said (POPIA s18(1)(b), 168).
				...(facts.contact
					? [
							tr.t('mail.invite.contact', { organisation: facts.contact.organisation, name: facts.contact.name, email: facts.contact.email }),
							...(facts.contact.postal ? [tr.t('mail.invite.contactPost', { name: facts.contact.name, postal: facts.contact.postal })] : [])
						]
					: []),
				tr.t('mail.invite.privacy', { url: sitePage('/privacy') })
			]
		},
		tr
	);
}

/** Absolute link to a page of the site (no token). */
export function sitePage(path: string): string {
	return `${(process.env.SITE_URL || 'http://localhost:7777').replace(/\/+$/, '')}${path}`;
}

export type ReportMailFacts = {
	projectName: string;
	/** The run's label, or its date when it has none. */
	runName: string;
	pages: number;
	/** Who asked, or who set up the schedule. */
	requestedBy: string;
	scheduled: boolean;
	/** An impact report (the run against a baseline, 082); a schedule never makes one. */
	impact?: boolean;
};

/**
 * A report PDF is ready (WP-2.15 Phase B). The link opens the app's download
 * page, which needs the reader signed in and still a member of the project
 * before it hands out a short-lived download link: the email itself grants
 * nothing, and a forwarded one opens nothing for a non-member.
 */
export function reportReadyMail(to: string, url: string, f: ReportMailFacts, keptDays: number = REPORT_RETENTION_DAYS): Mail {
	const pages = `${f.pages} ${f.pages === 1 ? 'page' : 'pages'}`;
	return render('report_ready', to, `Catchment report: ${f.projectName} — ${PRODUCT}`, {
		heading: `The report for ${f.projectName} is ready`,
		paragraphs: [
			f.scheduled
				? `This is the scheduled report of the latest run, ${f.runName} (${pages}), set up by ${f.requestedBy}.`
				: `${f.requestedBy} made a PDF of the ${f.impact ? 'impact report' : 'report'} for the run ${f.runName} (${pages}).`,
			'Sign in to download it. You need to be a member of the project.'
		],
		action: { label: 'Download the report', url },
		footer: [`The PDF is kept for ${keptDays} ${keptDays === 1 ? 'day' : 'days'}.`, "If you weren't expecting this, a member of the project sent it to you; you can ignore it."]
	});
}

export type PackNoticeFacts = {
	event: 'issued' | 'withdrawn';
	projectId: string;
	packId: string;
	projectName: string;
	/** The application's scenario (its id, for the applicant's pack view); null for baseline evidence. */
	scenarioId: string | null;
	/** The application's scenario name; null for baseline evidence. */
	scenarioName: string | null;
	version: number;
	/** The version this one replaced (an issue that superseded another), or null. */
	supersedesVersion: number | null;
	/** `xxxx-xxxx-xxxx` (engine packShortCode). */
	shortCode: string;
	/** Why it was withdrawn (public on verify); null for an issue. */
	reason: string | null;
	/**
	 * Why this person gets it: `editor` (they issue and withdraw the project's
	 * packs; the mail links the pack's own page too) or `applicant` (the
	 * application is theirs; the mail links their own copy of the pack, the
	 * applicant's pack view of 131_applicant_packs, never the editors' page).
	 */
	as: 'editor' | 'applicant';
};

/**
 * The recipient's own page for the pack: an editor's is the pack's page; an
 * applicant's is their copy (frontend packs/applicantPack.ts
 * applicantPackHref), which they read only for their own application.
 */
function packPagePath(f: PackNoticeFacts): string | null {
	const project = encodeURIComponent(f.projectId);
	const pack = encodeURIComponent(f.packId);
	if (f.as === 'editor') return `/projects/${project}/packs/${pack}`;
	// An applicant is emailed only about their application's pack; without one there is no copy of theirs to link.
	return f.scenarioId ? `/projects/${project}/scenarios/${encodeURIComponent(f.scenarioId)}/packs/${pack}` : null;
}

/**
 * An evidence pack was issued, or one that was issued was withdrawn (issue
 * #71; docs/evidence-pack.md § Notices). Built by the worker as its recipient
 * (evidence/notices.ts). It names the pack (version, subject, short code) and
 * links the public verify page and the recipient's own view of the pack
 * (an editor's pack page, an applicant's copy); never a figure. In the recipient's language
 * (an applicant may read Afrikaans), English where a key has none.
 */
export function packNoticeMail(to: string, f: PackNoticeFacts, locale?: string | null): Mail {
	const tr = mailT(locale);
	const name = f.scenarioName ?? tr.t('mail.pack.name.baseline');
	const what = f.scenarioName === null ? tr.t('mail.pack.what.baseline') : tr.t('mail.pack.what.application', { name: f.scenarioName });
	const v = { name, what, project: f.projectName, version: f.version, code: f.shortCode, product: PRODUCT };
	const issued = f.event === 'issued';
	const page = packPagePath(f);
	const paragraphs: Para[] = issued
		? [tr.t('mail.pack.issued.body', v), ...(f.supersedesVersion !== null ? [tr.t('mail.pack.issued.supersedes', { previous: f.supersedesVersion })] : [])]
		: [tr.t('mail.pack.withdrawn.body', v), ...(f.reason ? [tr.t('mail.pack.withdrawn.reason', { reason: f.reason })] : [])];
	paragraphs.push(tr.t('mail.pack.code', v));
	return render(
		'pack_notice',
		to,
		tr.t(issued ? 'mail.pack.issued.subject' : 'mail.pack.withdrawn.subject', v),
		{
			heading: tr.t(issued ? 'mail.pack.issued.heading' : 'mail.pack.withdrawn.heading'),
			paragraphs,
			action: { label: tr.t('mail.pack.action'), url: sitePage(`/verify/${encodeURIComponent(f.shortCode)}`) },
			footer: [f.as === 'editor' ? tr.t('mail.pack.why.editor', v) : tr.t('mail.pack.why.applicant', { name })],
			links: page ? [{ label: tr.t('mail.pack.open'), url: sitePage(page) }] : []
		},
		tr
	);
}

export type PackSentFacts = {
	projectId: string;
	packId: string;
	projectName: string;
	/** The pack's title as its report gives it (the application's name, or the baseline's). */
	title: string;
	version: number;
	/** `xxxx-xxxx-xxxx` (engine packShortCode). */
	shortCode: string;
	/** Who sent it (their display name). */
	sentBy: string;
	/** settings.responsibleAuthority's name (163), or null when the project names none. */
	authority: string | null;
	/** The sender's note, or null. */
	note: string | null;
};

/**
 * The full evidence pack sent to a member acting for the responsible
 * authority (165, licensing build item 13; provisional position, pre-counsel
 * research, 2026-10-01; docs/evidence-pack.md § Sending it to the authority).
 * The pack's PDF and bundle name every water user, so the mail carries
 * neither and no download link: it links the pack's page, which needs the
 * reader signed in and still an editor of the project before it hands out a
 * one-minute signed download, and the public verify page. A forwarded mail
 * opens nothing. English, as the workspace is.
 */
export function packSentMail(to: string, f: PackSentFacts): Mail {
	const authority = f.authority ?? 'the responsible authority';
	return render('pack_sent', to, `Evidence pack v${f.version} ${f.shortCode} sent to you for ${authority} — ${PRODUCT}`, {
		heading: 'An evidence pack was sent to you',
		paragraphs: [
			`${f.sentBy} sent you version ${f.version} of the evidence pack “${f.title}” in ${f.projectName}, for ${authority}.`,
			...(f.note ? [`Their note: “${f.note}”`] : []),
			'Sign in to download its PDF and its reproduction bundle from the pack’s page. They name every water user in the catchment, so they are for the authority’s assessment: don’t pass them on.',
			`Anyone holding a copy checks it on the verify page, with the code ${f.shortCode}.`
		],
		action: { label: 'Open the pack', url: sitePage(`/projects/${encodeURIComponent(f.projectId)}/packs/${encodeURIComponent(f.packId)}`) },
		footer: [`You get this because the owner of ${f.projectName} marked you as acting for the responsible authority. This email grants nothing by itself: the pack opens only for you, signed in.`],
		links: [{ label: 'Verify page', url: sitePage(`/verify/${encodeURIComponent(f.shortCode)}`) }]
	});
}

export type ErratumNoticeFacts = {
	projectId: string;
	projectName: string;
	/**
	 * Every erratum the owner is told about in this email, oldest id first: each
	 * with what docs/engine-errata.md says (the engine's ENGINE_ERRATA) and what
	 * of the project it reaches (errata/reach.ts: the things of its kind made on
	 * an affected engine, counted as the recipient). At least one.
	 */
	errata: {
		erratum: { id: string; keyedOn: 'run' | 'fit'; firstAffected: string; fixedIn: string | null; severity: string; appliesWhen: string; summary: string };
		reach: ErratumReach;
	}[];
};

type NoticeErratum = ErratumNoticeFacts['errata'][number]['erratum'];

const severity = (e: NoticeErratum) => `severity ${e.severity.toLowerCase()}`;
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const wasWere = (n: number) => (n === 1 ? 'was' : 'were');

/**
 * The engines an erratum's range covers, after "made by", "run on" or "built
 * on": the docs' 0.0.0 (present since the first recorded engine) in words.
 */
export function engineRange(e: Pick<NoticeErratum, 'firstAffected' | 'fixedIn'>): string {
	const upTo = e.fixedIn ? ` up to (not including) ${e.fixedIn}` : '';
	if (e.firstAffected === '0.0.0') return e.fixedIn ? `any engine since the first,${upTo}` : 'any engine since the first';
	return `engine ${e.firstAffected}${e.fixedIn ? upTo : ' or later'}`;
}

/** What the reach is, in the summary's "they reach only …". */
const REACH_NOUN: Record<Exclude<Reach, 'run' | 'ensemble'>, string> = {
	scenario: 'scenarios',
	application: 'applications',
	cumulative: 'cumulative impacts',
	paired: 'paired uncertainty bands',
	outlook: 'seasonal outlooks',
	evidence: 'evidence reports'
};

/** How much of the project one erratum reaches, on an affected engine (errata/reach.ts says what can be told). */
function reachSentence(projectName: string, e: NoticeErratum, r: ErratumReach): string {
	const on = engineRange(e);
	const P = projectName;
	const plainSafe = ' A plain run is unaffected.';
	switch (r.reach) {
		case 'run':
			return e.keyedOn === 'fit'
				? `${count(r.count, 'run', 'runs')} in ${P} ${r.count === 1 ? 'uses' : 'use'} parameters from an automatic calibration made by ${on}.`
				: `${count(r.count, 'run', 'runs')} in ${P} ${wasWere(r.count)} made by ${on}.`;
		case 'ensemble':
			return `${count(r.count, 'uncertainty ensemble', 'uncertainty ensembles')} in ${P} ${wasWere(r.count)} run on ${on}. It changes the band, not the run's own figures.`;
		case 'paired':
			return `${count(r.count, 'paired uncertainty band', 'paired uncertainty bands')} in ${P} ${wasWere(r.count)} run on ${on} against a baseline ensemble stored on another engine.${plainSafe}`;
		case 'scenario': {
			const runs = r.count - r.also;
			const what = r.also ? `${count(runs, 'scenario run', 'scenario runs')} and ${count(r.also, 'cumulative impact', 'cumulative impacts')}` : count(runs, 'scenario run', 'scenario runs');
			const submitted = r.submittedApplications ? ` (${r.submittedApplications} from a submitted application)` : '';
			return `${what}${submitted} in ${P} ${wasWere(r.count)} made on ${on}.${plainSafe}`;
		}
		case 'application': {
			const submitted = r.submittedApplications ? `, ${r.submittedApplications} of them from a submitted application` : '';
			const packs = r.also ? ` ${count(r.also, 'evidence pack', 'evidence packs')} of an application ${wasWere(r.also)} built from one or on that engine (${r.issuedPacks} still issued).` : '';
			return `${count(r.count, 'application run', 'application runs')} (scenario runs classed against an applicant's units) in ${P} ${wasWere(r.count)} made on ${on}${submitted}.${packs}${plainSafe}`;
		}
		case 'cumulative':
			return `${count(r.count, 'cumulative impact assessment', 'cumulative impact assessments')} in ${P} ${wasWere(r.count)} run on ${on}.${plainSafe}`;
		case 'outlook': {
			const published = r.publishedOutlooks ? `, and ${count(r.publishedOutlooks, 'publication', 'publications')} to farmers came from that engine` : '';
			return `${count(r.count, 'seasonal outlook', 'seasonal outlooks')} in ${P} ${wasWere(r.count)} made on ${on}${published}.${plainSafe}`;
		}
		case 'evidence':
			return r.count
				? `${count(r.count, 'evidence pack', 'evidence packs')} of ${P} ${wasWere(r.count)} built on ${on} (${r.issuedPacks} still issued).`
				: `No evidence pack of ${P} was built on ${on}; it matters only for an evidence report printed from the app on that engine, which isn't recorded (${count(r.engineRuns, 'run', 'runs')} of ${P} ${wasWere(r.engineRuns)} made on it).`;
	}
}

/** One erratum's paragraphs: what goes wrong (after `lead`, which names it), when, what of the project it reaches, and the fix. */
function erratumParagraphs(projectName: string, e: NoticeErratum, r: ErratumReach, lead: string): string[] {
	return [
		`${lead}: ${e.summary}.`,
		`It changes results only when: ${e.appliesWhen}.`,
		reachSentence(projectName, e, r),
		e.fixedIn ? `It is fixed in engine ${e.fixedIn}.` : 'It is not fixed yet.'
	];
}

/** The issued work any listed erratum reaches, by kind, with the errata that reach it; empty for none. */
function issuedWork(errata: ErratumNoticeFacts['errata']): string[] {
	const kinds: [string, (r: ErratumReach) => boolean][] = [
		['issued evidence packs', (r) => r.issuedPacks > 0],
		['submitted applications', (r) => r.submittedApplications > 0],
		['outlooks published to farmers', (r) => r.publishedOutlooks > 0]
	];
	return kinds.flatMap(([what, keep]) => {
		const ids = errata.filter((x) => keep(x.reach)).map((x) => x.erratum.id);
		return ids.length ? [`${what} (${listText(ids)})`] : [];
	});
}

/**
 * Confirmed engine bugs may affect results in a project (issue #103, the
 * known-defect procedure; docs/legal/known-defect-procedure.md). Sent by the
 * worker (errata/notices.ts) once per owner and project for each sweep,
 * listing every erratum newly found to touch the project (411: a release
 * that adds five errata sends one email, not five), built as its recipient.
 * Several errata open with a summary (issue #974): how many can change a
 * plain run, whether issued work is involved, and the one thing to do; then
 * each erratum says what goes wrong, when, how much of the project it
 * reaches (only the things of its kind: errata/reach.ts) and its fix. It
 * never says the results *are* wrong, since a thing is affected only when
 * the erratum's conditions hold. English, as the workspace is.
 */
export function erratumNoticeMail(to: string, f: ErratumNoticeFacts): Mail {
	if (f.errata.length === 0) throw new Error('an erratum notice lists at least one erratum');
	const ids = f.errata.map((x) => x.erratum.id);
	const one = f.errata.length === 1;
	const issued = issuedWork(f.errata);
	const issuedLine = issued.length
		? `Issued work is involved: ${listText(issued)}.`
		: `No issued evidence pack, submitted application or published outlook of ${f.projectName} was made on an affected engine.`;
	const action = issued.length
		? 'What to do: start with that issued work. Check each bug’s conditions; where they hold, re-run on the current engine and compare, and supersede an issued pack whose figures change.'
		: `What to do: check whether each bug’s conditions hold in ${f.projectName}; only where they do, re-run on the current engine and compare.`;
	const closing = [
		'Every run made by an affected engine is marked May be affected in the app, whatever the bug reaches, and its validation statement, sign-off and evidence report list the bug.',
		'If something you published, signed or put in an evidence pack is affected, consider telling the people who rely on it. An issued pack keeps its own record, and its verify page lists the errata found since it was issued.'
	];
	let paragraphs: string[];
	if (one) {
		const x = f.errata[0]!;
		paragraphs = [...erratumParagraphs(f.projectName, x.erratum, x.reach, `We confirmed a bug in the model engine (${x.erratum.id}, ${severity(x.erratum)})`), issuedLine, action];
	} else {
		const plain = f.errata.filter((x) => PLAIN_RUN_REACHES.has(x.reach.reach)).map((x) => x.erratum.id);
		const kinds = [...new Set(f.errata.map((x) => x.reach.reach).filter((r): r is keyof typeof REACH_NOUN => r in REACH_NOUN))].map((r) => REACH_NOUN[r]);
		const plainLine =
			plain.length === f.errata.length
				? `Each of them can change a plain run or its uncertainty band.`
				: plain.length
					? `${plain.length} of them can change a plain run or its uncertainty band (${listText(plain)}); the other ${f.errata.length - plain.length} reach only ${listText(kinds)}.`
					: `None of them changes a plain run: they reach only ${listText(kinds)}.`;
		paragraphs = [
			`We confirmed ${f.errata.length} bugs in the model engine that may affect results in ${f.projectName}: ${listText(ids)}.`,
			plainLine,
			issuedLine,
			action,
			'Each bug in detail:',
			...f.errata.flatMap((x, i) => erratumParagraphs(f.projectName, x.erratum, x.reach, `${i + 1} of ${f.errata.length} (${x.erratum.id}, ${severity(x.erratum)})`))
		];
	}
	return render('erratum_notice', to, one ? `Known engine bug ${ids[0]} may affect ${f.projectName} — ${PRODUCT}` : `${f.errata.length} known engine bugs may affect ${f.projectName} — ${PRODUCT}`, {
		heading: one ? `A known engine bug may affect results in ${f.projectName}` : `Known engine bugs may affect results in ${f.projectName}`,
		paragraphs: [...paragraphs, ...closing],
		action: { label: 'Open the runs', url: sitePage(`/projects/${encodeURIComponent(f.projectId)}?tab=runs`) },
		footer: [`You get this email because you own ${f.projectName}. The list of known engine bugs is published with the methodology (docs/engine-errata.md).`]
	});
}

export type LicenceRecordFacts = {
	projectId: string;
	projectName: string;
	/** review: no outcome recorded and the 5-yearly review is due; closes: the record's closing date has passed. */
	event: 'review' | 'closes';
	/** The review date, or the closing date (YYYY-MM-DD). */
	dueOn: string;
	/** The operator's copy: no "you own" footer, and the project's id for the runbook. */
	operator?: boolean;
};

/**
 * The licence record needs a decision (161_licence_record, licence/record.ts):
 * the review is due with no outcome recorded, or the record's closing date
 * passed (it can now be deleted). Sent to the project's owners and the
 * operator. Nothing is deleted by the app: the operator deletes on the
 * client's written confirmation (docs/deployment.md § Runbooks). English, as
 * the workspace is.
 */
export function licenceRecordMail(to: string, f: LicenceRecordFacts): Mail {
	const review = f.event === 'review';
	const subject = review ? `Record the licence outcome for ${f.projectName} — ${PRODUCT}` : `The licence record of ${f.projectName} can now be deleted — ${PRODUCT}`;
	const paragraphs = review
		? [
				`${f.projectName} holds a licence record: an issued evidence pack or a nominated evidence run, with the names of the people who made and signed it. Its review was due on ${dayText(f.dueOn)}, and no licence outcome is recorded.`,
				'Record the licence outcome (licence issued, with its expiry date; licence refused; application rejected; not considered; or application withdrawn), or confirm that the record is still needed. The record is then kept until three years after the licence expires, or three years after any other outcome; a confirmation sets the next review five years on.',
				'Nothing is deleted until the organisation asks for it.'
			]
		: [
				`The licence record of ${f.projectName} reached its closing date on ${dayText(f.dueOn)}: three years after the licence expired, or after the application was refused, rejected, not considered or withdrawn.`,
				'It can now be deleted, with its evidence packs and the names they keep. Nothing is deleted automatically: ask the operator to delete the project, in writing, or record a later outcome if the licence was renewed.'
			];
	return render('licence_record', to, subject, {
		heading: review ? `Record the licence outcome for ${f.projectName}` : `The licence record of ${f.projectName} can now be deleted`,
		paragraphs,
		action: { label: 'Open the licence record', url: sitePage(`/projects/${encodeURIComponent(f.projectId)}?tab=project#licence-record`) },
		footer: [
			f.operator
				? `You get this email as the operator of ${PRODUCT} (project ${f.projectId}). The deletion runbook is docs/deployment.md § Runbooks.`
				: `You get this email because you own ${f.projectName}.`
		]
	});
}

/** What a deletion did, for its confirmation: the catchments and teams the person left (their names, as they stood). */
export type AccountDeletedFacts = { projects: string[]; teams: string[] };

/**
 * The account was deleted (issue #112, DELETE /auth/me): what was done, as
 * POPIA s24(4) asks. Sent to the address the account had, after the row is
 * gone, in the language it had chosen. It says what went, what stays
 * without the name and what keeps it, and names the catchments and teams
 * the person left (docs/security.md § Personal information (POPIA)). The
 * button opens the privacy notice, which says how to reach the operator if
 * the person didn't do it.
 */
export function accountDeletedMail(to: string, f: AccountDeletedFacts, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { email: to, product: PRODUCT };
	const left = [...f.projects, ...f.teams];
	return render(
		'account_deleted',
		to,
		tr.t('mail.deleted.subject', v),
		{
			heading: tr.t('mail.deleted.heading'),
			paragraphs: [
				tr.t('mail.deleted.body', v),
				tr.t('mail.deleted.gone'),
				...(left.length ? [tr.t('mail.deleted.left', { list: listText(left, tr.t('mail.farmer.and')) })] : []),
				tr.t('mail.deleted.kept'),
				tr.t('mail.deleted.signed'),
				tr.t('mail.deleted.backups')
			],
			action: { label: tr.t('mail.deleted.action'), url: sitePage('/privacy#retention') },
			footer: [tr.t('mail.deleted.notYou')]
		},
		tr
	);
}

/**
 * The steps of recovering a lost second factor (205_mfa_recovery,
 * auth/mfaReset.ts; docs/security.md § Two-step sign-in → Recovery):
 * `confirm`: the link that starts the 3-day wait, asked for at the sign-in's
 * code step. `started` / `reminder`: the wait started, or is still running
 * (once a day), each with its own cancel link. `done`: the wait is over and
 * the factor was removed. `admin`: an admin of `team` removed it at once.
 */
export type MfaResetFacts =
	| { stage: 'confirm'; url: string }
	| { stage: 'started' | 'reminder'; cancelUrl: string; effectiveAt: Date }
	| { stage: 'done' }
	| { stage: 'admin'; team: string };

/** When the reset takes effect, as the emails say it: "3 Oct 2026" and "14:05 SAST", in South African time (the app's zone). */
export function resetWhen(at: Date, locale?: string | null): { date: string; time: string } {
	const intl = language(mailLanguage(locale)).intl;
	const date = new Intl.DateTimeFormat(intl, { day: 'numeric', month: 'short', year: 'numeric', timeZone: DEFAULT_TIME_ZONE })
		.formatToParts(at)
		.map((p) => (p.type === 'day' ? String(Number(p.value)) : p.value))
		.join('');
	const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: DEFAULT_TIME_ZONE }).format(at);
	return { date, time: `${time} SAST` };
}

export function mfaResetMail(to: string, f: MfaResetFacts, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { email: to, product: PRODUCT };
	if (f.stage === 'confirm') {
		return render(
			'mfa_reset',
			to,
			tr.t('mail.mfaReset.confirm.subject', v),
			{
				heading: tr.t('mail.mfaReset.confirm.heading'),
				paragraphs: [tr.t('mail.mfaReset.confirm.body', v), tr.t('mail.mfaReset.confirm.wait')],
				action: { label: tr.t('mail.mfaReset.confirm.action'), url: f.url },
				footer: [tr.t('mail.mfaReset.confirm.expires'), tr.t('mail.mfaReset.confirm.notYou')]
			},
			tr
		);
	}
	if (f.stage === 'started' || f.stage === 'reminder') {
		const when = resetWhen(f.effectiveAt, locale);
		return render(
			'mfa_reset',
			to,
			tr.t('mail.mfaReset.pending.subject', { ...v, date: when.date }),
			{
				heading: tr.t('mail.mfaReset.pending.heading'),
				paragraphs: [
					tr.t(f.stage === 'started' ? 'mail.mfaReset.pending.started' : 'mail.mfaReset.pending.reminder', v),
					tr.t('mail.mfaReset.pending.when', when),
					tr.t('mail.mfaReset.pending.code')
				],
				action: { label: tr.t('mail.mfaReset.pending.action'), url: f.cancelUrl },
				footer: [tr.t('mail.mfaReset.pending.noSignIn'), tr.t('mail.mfaReset.pending.notYou')]
			},
			tr
		);
	}
	// What is left: the wait ended ('done'), or a team admin's reset (which names the team).
	const team = 'team' in f ? f.team : null;
	return render(
		'mfa_reset',
		to,
		tr.t(team !== null ? 'mail.mfaReset.admin.subject' : 'mail.mfaReset.done.subject', v),
		{
			heading: tr.t(team !== null ? 'mail.mfaReset.admin.heading' : 'mail.mfaReset.done.heading'),
			paragraphs: [team !== null ? tr.t('mail.mfaReset.admin.body', { ...v, team }) : tr.t('mail.mfaReset.done.body', v), tr.t('mail.mfaReset.done.next')],
			action: { label: tr.t('mail.mfaReset.done.action'), url: sitePage('/login') },
			footer: [tr.t('mail.mfaReset.done.notYou')]
		},
		tr
	);
}

/** What an emailed second-factor code is for (auth/mfa-routes.ts): the mail says so, so a code nobody asked for stands out. */
export type MfaCodeReason = 'sign-in' | 'confirm' | 'enrol';

/**
 * A second-factor code by email (206_mfa_email_code, auth/mfa-routes.ts): six
 * digits, ten minutes, once. No link: the code is typed where it was asked
 * for, so a forwarded or scanned mail opens nothing by itself. Not in the
 * subject, so a lock screen's preview doesn't show it.
 */
export function mfaCodeMail(to: string, code: string, reason: MfaCodeReason, locale?: string | null): Mail {
	const tr = mailT(locale);
	const v = { email: to, product: PRODUCT };
	const body = reason === 'sign-in' ? 'mail.mfaCode.signIn' : reason === 'enrol' ? 'mail.mfaCode.enrol' : 'mail.mfaCode.confirm';
	const notYou = reason === 'sign-in' ? 'mail.mfaCode.notYouSignIn' : 'mail.mfaCode.notYou';
	return render(
		'mfa_code',
		to,
		tr.t('mail.mfaCode.subject', v),
		{
			heading: tr.t('mail.mfaCode.heading'),
			paragraphs: [tr.t(body, v)],
			code,
			footer: [tr.t('mail.mfaCode.expires'), tr.t('mail.mfaCode.never', v), tr.t(notYou)]
		},
		tr
	);
}

export type RenewalNoticeFacts = {
	/** The plan's name (plan.name: "Pro"). */
	plan: string;
	/** When this year of the plan ends and the next starts (subscription.period_end): the date it renews on. */
	periodEnd: Date;
	/**
	 * An instant on the last paid day (period_end − 1 µs, worked out in Postgres to keep the microseconds; 408, issue
	 * #930): the date this year "ends on", so a period ending exactly at SAST midnight names the day before, not the
	 * day it renews. Defaults to periodEnd − 1 ms.
	 */
	lastPaidAt?: Date;
	/** The next year's price in minor units (plan.price_annual_minor) and its currency. */
	amountMinor: number;
	currency: string;
};

/** A price in the language the email is written in (mailLanguage: the recipient's when its catalogue is complete, else English): "R 8 990,00" (en-ZA's grouping and decimal comma). */
export function moneyText(minor: number, currency: string, locale?: string | null): string {
	return new Intl.NumberFormat(language(mailLanguage(locale)).intl, { style: 'currency', currency }).format(minor / 100);
}

/**
 * The annual renewal notice (329_renewal_notice, billing/renewal.ts;
 * docs/billing.md § Renewal notice): CPA s14(2)(c) asks a supplier to tell an
 * individual on a fixed-term agreement, 40 to 80 business days before it ends,
 * that it is ending and what they can do. It names the plan, the date it ends
 * and renews, what the next year costs, how to cancel (the plan page, which
 * opens the billing portal), and the Act's right to end it on 20 business
 * days' notice. The date is South Africa's (the app's zone).
 */
export function renewalNoticeMail(to: string, f: RenewalNoticeFacts, locale?: string | null): Mail {
	const tr = mailT(locale);
	const date = resetWhen(f.periodEnd, locale).date;
	// 408: "ends on" is the last paid day; "renews on" (the subject and the renewal line) stays period_end's date.
	const ends = resetWhen(f.lastPaidAt ?? new Date(f.periodEnd.getTime() - 1), locale).date;
	const v = { email: to, product: PRODUCT, plan: f.plan, date, amount: moneyText(f.amountMinor, f.currency, locale) };
	return render(
		'renewal_notice',
		to,
		tr.t('mail.renewal.subject', v),
		{
			heading: tr.t('mail.renewal.heading'),
			paragraphs: [tr.t('mail.renewal.body', { ...v, date: ends }), tr.t('mail.renewal.renews', v), tr.t('mail.renewal.cancel', v), tr.t('mail.renewal.right')],
			action: { label: tr.t('mail.renewal.action'), url: sitePage('/account/plan') },
			footer: [tr.t('mail.renewal.why')]
		},
		tr
	);
}

/** Whose plan a plan email is about: the recipient's own account, or a team they administer. */
export type PlanAccount = { kind: 'personal' } | { kind: 'team'; team: string };

export type PlanNoticeFacts =
	| {
			/** The grace started (346 'grace') or the pause landed ('paused'). */
			kind: 'grace' | 'paused';
			account: PlanAccount;
			/** When the grace ends and the pause lands (over_free_since + PLAN_ENDED_GRACE_DAYS). */
			pausesAt: Date;
			/** The paused (or to-be-paused) catchments the recipient can read, by name. */
			pausing: readonly string[];
			/** The others past the limit they can't read: counted, never named. */
			othersPausing: number;
			/** The catchments that stay on that the recipient can read. */
			keeps: readonly string[];
	  }
	| {
			/** A reverse trial ends in 3 days (346 'trial_ending'). */
			kind: 'trial_ending';
			/** The plan's name (plan.name: "Pro"). */
			plan: string;
			trialEnd: Date;
	  };

/**
 * The owners' plan emails (346_billing_notices, billing/planNotices.ts;
 * docs/billing.md § Plan emails): the 14-day grace after a paid plan ends
 * started, with what will pause and when; the pause landed; a reverse trial
 * ends in 3 days. Each says nothing is deleted and links the plan page, where
 * the owner keeps another catchment on or chooses a plan. Catchment names are
 * only those the recipient can read (built as them under RLS); the rest are a
 * count.
 */
export function planNoticeMail(to: string, f: PlanNoticeFacts, locale?: string | null): Mail {
	const tr = mailT(locale);
	const action = { label: tr.t('mail.plan.action'), url: sitePage('/account/plan') };
	if (f.kind === 'trial_ending') {
		const v = { email: to, product: PRODUCT, plan: f.plan, date: resetWhen(f.trialEnd, locale).date, days: PLAN_ENDED_GRACE_DAYS };
		return render(
			'plan_notice',
			to,
			tr.t('mail.plan.trial.subject', v),
			{
				heading: tr.t('mail.plan.trial.heading'),
				paragraphs: [tr.t('mail.plan.trial.body', v), tr.t('mail.plan.trial.after', v), tr.t('mail.plan.trial.keep', v)],
				action,
				footer: [tr.t('mail.plan.trial.why')]
			},
			tr
		);
	}
	const account = f.account.kind === 'team' ? tr.t('mail.plan.account.team', { team: f.account.team }) : tr.t('mail.plan.account.personal', { email: to, product: PRODUCT });
	// The grace's days from the plan figures (#941), never typed in a message.
	const v = { product: PRODUCT, account, date: resetWhen(f.pausesAt, locale).date, days: PLAN_ENDED_GRACE_DAYS };
	const k = f.kind;
	return render(
		'plan_notice',
		to,
		tr.t(`mail.plan.${k}.subject`, v),
		{
			heading: tr.t(`mail.plan.${k}.heading`),
			paragraphs: [
				tr.t(`mail.plan.${k}.body`, v),
				...f.pausing,
				...(f.othersPausing > 0 ? [tr.tn('mail.plan.others', f.othersPausing)] : []),
				...(f.keeps.length ? [tr.t('mail.plan.keeps', { list: listText(f.keeps, tr.t('mail.farmer.and')) })] : []),
				tr.t('mail.plan.nothingDeleted'),
				tr.t('mail.plan.choose')
			],
			action,
			footer: [tr.t(`mail.plan.${k}.why`, v)]
		},
		tr
	);
}
