#!/usr/bin/env node
// renderer-apt-snapshot.yml's one step: one `renderer-apt-snapshot` issue
// while the renderer image's apt snapshot (APT_SNAPSHOT in
// backend/renderer.Dockerfile) is past its age limit (issue #126).
//
//   stale   older than the limit (90 days): the issue is opened with the bump
//           procedure, or, when it is open already, its title and text are
//           replaced (the age in them moves) and a comment added. Never a
//           second one.
//   fresh   an open issue is closed with a comment.
//
// The age and the issue's text are scripts/guards/renderer_apt_snapshot.mjs's
// (`snapshotVerdict`, `issueBody`); the issue is written through
// scripts/ci/tracking_issue.mjs, as the renderer deps pin's and the
// disposable-domain refresh's are. The exit code is 0 once the issue says
// what is true. A Dockerfile with no readable snapshot, a failing `gh` or
// anything unexpected is written to the issue too, and this exits 1.
//
// Environment: REPO (owner/name), GH_TOKEN, and optionally MAX_DAYS, RUN_URL,
// TODAY (YYYY-MM-DD, the day the age is counted to). Runs `gh` from PATH, in
// the checkout.
//
// Tests: node --test scripts/ci/renderer_apt_snapshot_issue.test.mjs (a fake
// `gh`; `pnpm test:guards`).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAX_DAYS, DOCKERFILE, issueBody, snapshotVerdict } from '../guards/renderer_apt_snapshot.mjs';
import { Failure, cleanText, trackingIssue } from './tracking_issue.mjs';

export const LABEL = 'renderer-apt-snapshot';

/** @param {{ age: number }} v */
export const issueTitle = ({ age }) => `Move the renderer image's apt snapshot (${age} days old)`;

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {number} the exit code
 */
export function report(env) {
	const repo = env.REPO ?? '';
	const runUrl = env.RUN_URL ?? '';
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
		console.error('REPO must be owner/name');
		return 2;
	}
	if (env.TODAY && !/^\d{4}-\d{2}-\d{2}$/.test(env.TODAY)) {
		console.error('TODAY must be YYYY-MM-DD');
		return 2;
	}
	const now = env.TODAY ? new Date(`${env.TODAY}T00:00:00Z`) : new Date();
	const today = now.toISOString().slice(0, 10);
	const tracker = trackingIssue({ repo, label: LABEL, description: `The renderer image's apt snapshot is over ${DEFAULT_MAX_DAYS} days old`, env });
	try {
		let v;
		try {
			v = snapshotVerdict(readFileSync(DOCKERFILE, 'utf8'), now, env.MAX_DAYS ? Number(env.MAX_DAYS) : DEFAULT_MAX_DAYS);
		} catch (err) {
			throw new Failure(`\`${DOCKERFILE}\`'s snapshot could not be read`, cleanText(err instanceof Error ? err.message : String(err)));
		}
		const days = `${v.age} day${v.age === 1 ? '' : 's'}`;
		if (!v.stale) {
			const closed = tracker.settle(`APT_SNAPSHOT=${v.snapshot} is ${days} old as of ${today}; closing automatically.`);
			console.log(`APT_SNAPSHOT ${v.snapshot}: ${days} old (limit ${v.maxDays})${closed ? `; closed issue #${closed}` : ''}.`);
			return 0;
		}
		const title = issueTitle(v);
		const kept = tracker.keep(title, `${issueBody(v)}\n`, `Still stale as of ${today}: APT_SNAPSHOT=${v.snapshot} is ${days} old${runUrl ? ` ([run](${runUrl}))` : ''}.`);
		console.log(`::warning::${title}: issue ${kept.opened ? 'opened' : `#${kept.issue} updated`} (label ${LABEL}).`);
		return 0;
	} catch (err) {
		const [what, reason] = err instanceof Failure ? [err.what, err.reason] : ['the apt snapshot age check broke', cleanText(err instanceof Error ? err.message : String(err))];
		console.error(`::error::renderer apt snapshot: ${what}`);
		tracker.report('The renderer apt snapshot age check failed', `The weekly check of \`APT_SNAPSHOT\` in \`${DOCKERFILE}\` failed on ${today}: ${what}.\n\n\`\`\`text\n${reason}\n\`\`\`\n\n${runUrl ? `Run: ${runUrl}\n\n` : ''}Nothing was decided about the snapshot's age. Fix what the text names, then run the workflow again (\`docs/deployment.md\` § Reports, moving the apt snapshot).\n`);
		return 1;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(report(process.env));
