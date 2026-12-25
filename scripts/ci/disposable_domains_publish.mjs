#!/usr/bin/env node
// disposable-domains.yml's last step: what a person sees after the monthly
// refresh (scripts/guards/disposable_domains.mjs) has run.
//
// GITHUB_TOKEN may not open a pull request in this repository (the setting
// "Allow GitHub Actions to create and approve pull requests" is off, on
// purpose), and a pull request it did open would start no CI. So the job
// pushes the refreshed list to a branch and says so in one issue, labelled
// `disposable-domains`, which carries the link that opens the pull request
// with one click. A person's pull request gets CI like any other.
//
//   refresh failed    the reason goes into the issue (a comment on the open
//                     one, else a new one), and this exits 1: the run is red
//                     and there is a notice.
//   list unchanged    no branch, no new issue; an open issue is closed, since
//                     main now holds upstream's newest list.
//   list changed      chore/disposable-domains-<sha7>:
//                       not on origin    commit the file, push (never forced)
//                       on origin, same list
//                                        left alone (a rerun, or last month's
//                                        branch still waiting)
//                       on origin, another list
//                                        nothing pushed; reported in the
//                                        issue, exit 1
//                     then the issue is opened, or its text replaced and a
//                     comment added (never a second issue). Refresh branches
//                     of other upstream commits are listed for deletion. With
//                     a pull request already open on the branch and no issue,
//                     nothing is opened.
//                     An issue closed as not planned that names the branch
//                     means a person turned that upstream commit down:
//                     nothing is pushed or opened until upstream moves.
//
// Anything that fails on the way (a refused push, `gh`) is reported the same
// way as a failed refresh. Upstream's text reaches the issue only inside a
// fenced block, cut short, without backticks.
//
// Environment: REFRESH_OUTCOME (the refresh step's outcome), CHANGED, COMMIT,
// OLD_COUNT, NEW_COUNT (its outputs), BODY_FILE (the pull request's text it
// wrote), REFRESH_LOG (its output), REPO (owner/name), GH_TOKEN, and
// optionally BASE (default main), RUN_URL, TODAY. Runs `git` and `gh` from
// PATH, in the checkout.
//
// Tests: node --test scripts/ci/disposable_domains_publish.test.mjs (a fake
// `gh` and `git`; `pnpm test:guards`).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FILE = 'backend/src/auth/disposableDomains.ts';
export const LABEL = 'disposable-domains';
export const BRANCH_PREFIX = 'chore/disposable-domains-';
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

/** @param {string} commit */
export const branchFor = (commit) => `${BRANCH_PREFIX}${commit.slice(0, 7)}`;

/**
 * The domains in a vendored file, as one string; '' when it has no list.
 * Two files of one upstream commit differ in their fetch date (and, across
 * versions of the generator, their header), never in this.
 * @param {string} ts
 */
export const listOf = (ts) => ts.match(/export const DISPOSABLE_DOMAINS_TEXT = `\n([\s\S]*?)`;/)?.[1] ?? '';

/**
 * The refresh's own reason for failing, from its output: its `::error::`
 * lines, else the last lines. As data: no backticks, cut short.
 * @param {string} log
 */
export function failureReason(log) {
	const lines = log.split('\n').map((l) => l.trimEnd()).filter((l) => l !== '');
	const errors = lines.filter((l) => l.includes('::error::')).map((l) => l.slice(l.indexOf('::error::') + 9));
	const picked = (errors.length > 0 ? errors : lines.slice(-10)).join('\n');
	const clean = picked.replace(/`/g, "'").replace(/[^\x20-\x7e\n±→]/g, '?').slice(0, 1500);
	return clean === '' ? '(the step wrote no output)' : clean;
}

/**
 * The link that opens the pull request, title and text filled in.
 * @param {{ repo: string, base: string, branch: string, title: string, body: string }} v
 */
export function pullRequestLink({ repo, base, branch, title, body }) {
	const q = new URLSearchParams({ quick_pull: '1', title, body });
	return `https://github.com/${repo}/compare/${base}...${branch}?${q.toString()}`;
}

/** @param {{ oldCount: string, newCount: string }} v */
export const prTitle = ({ oldCount, newCount }) => `chore(auth): refresh the disposable-domain list (${oldCount} → ${newCount} domains)`;

/**
 * The issue's text when a refreshed list waits on a branch.
 * @param {{ repo: string, base: string, branch: string, commit: string, oldCount: string, newCount: string, prText: string, issue: number | null, pr: number | null, pushed: 'pushed' | 'already', stale: string[], runUrl: string, today: string }} v
 */
export function waitingBody({ repo, base, branch, commit, oldCount, newCount, prText, issue, pr, pushed, stale, runUrl, today }) {
	const body = `${prText.trimEnd()}\n${issue ? `\n## Issues\n\nFixes #${issue}\n` : ''}`;
	const link = pullRequestLink({ repo, base, branch, title: prTitle({ oldCount, newCount }), body });
	const next = pr
		? `Pull request #${pr} is open on the branch: review and merge it. This issue closes with it, or at the next monthly run.`
		: `**[Open the pull request](${link})** (title and text are filled in; press Create). Opened by a person it gets CI, which one opened by the workflow would not. Merging it closes this issue.`;
	const staleText =
		stale.length === 0
			? ''
			: `\n## Older refresh branches\n\nThese hold an earlier upstream commit and nothing uses them. Delete each once no pull request is open on it:\n\n${stale.map((b) => `- \`${b}\``).join('\n')}\n`;
	return `The vendored disposable-email domain list (\`${FILE}\`) is behind upstream. The monthly refresh ${pushed === 'pushed' ? 'pushed' : 'found'} the new list on \`${branch}\`${pushed === 'pushed' ? '' : ' (pushed by an earlier run, same list)'}; the workflow may not open the pull request itself.

${next}

- Branch: [\`${branch}\`](https://github.com/${repo}/tree/${branch}) (upstream \`${commit}\`), ${oldCount} → ${newCount} domains
- Checked: ${today}${runUrl ? ` ([run](${runUrl}))` : ''}

## What changed

${prText.trimEnd()}
${staleText}
Not wanted (upstream's change looks wrong)? Close this issue as not planned, and delete the branch if you like: later runs skip this upstream commit and report the next one.
`;
}

/**
 * The issue's text (or comment) when the run failed.
 * @param {{ what: string, reason: string, runUrl: string, today: string }} v
 */
export function failureBody({ what, reason, runUrl, today }) {
	return `The monthly refresh of the vendored disposable-email domain list (\`${FILE}\`) failed on ${today}: ${what}.

\`\`\`text
${reason}
\`\`\`

${runUrl ? `Run: ${runUrl}\n\n` : ''}The list on \`main\` is unchanged. A size change past the guard: read upstream's history, then run the workflow by hand with a larger \`max_change\`. Upstream unreachable: rerun it. A branch that holds another list: delete the branch, then rerun. \`docs/data-sources.md\` § disposable-email-domains.
`;
}

class Failure extends Error {
	/** @param {string} what @param {string} reason */
	constructor(what, reason) {
		super(`${what}: ${reason}`);
		this.what = what;
		this.reason = reason;
	}
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {number} the exit code
 */
export function publish(env) {
	const repo = env.REPO ?? '';
	const base = env.BASE || 'main';
	const runUrl = env.RUN_URL ?? '';
	const today = env.TODAY || new Date().toISOString().slice(0, 10);
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
		console.error('REPO must be owner/name');
		return 2;
	}
	const tmp = mkdtempSync(join(tmpdir(), 'disposable-domains-'));

	// The token reaches git through its environment, never an argument.
	const auth = env.GH_TOKEN ? Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString('base64') : '';
	if (auth) console.log(`::add-mask::${auth}`);
	const gitEnv = auth
		? { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}` }
		: env;

	/** @param {string} cmd @param {string[]} args @param {{ ok?: boolean, remote?: boolean }} [o] */
	const run = (cmd, args, o = {}) => {
		const r = spawnSync(cmd, args, { encoding: 'utf8', env: cmd === 'git' && o.remote ? gitEnv : env, maxBuffer: 64 * 1024 * 1024 });
		if (r.error) throw new Failure(`\`${cmd}\` could not run`, r.error.message);
		if (r.status !== 0 && !o.ok) throw new Failure(`\`${cmd} ${args.slice(0, 2).join(' ')}\` failed`, failureReason(`${r.stderr}`));
		return { status: r.status, stdout: r.stdout };
	};
	const gh = (/** @type {string[]} */ ...args) => run('gh', [...args, '--repo', repo]).stdout.trim();
	const bodyFile = (/** @type {string} */ text) => {
		const f = join(tmp, 'issue.md');
		writeFileSync(f, text);
		return f;
	};
	const openIssue = () => {
		const n = gh('issue', 'list', '--state', 'open', '--label', LABEL, '--json', 'number', '--jq', '.[0].number // empty');
		return /^\d+$/.test(n) ? Number(n) : null;
	};
	const createIssue = (/** @type {string} */ title, /** @type {string} */ text) => {
		run('gh', ['label', 'create', LABEL, '--repo', repo, '--color', 'FBCA04', '--description', 'The vendored disposable-email domain list waits on a person'], { ok: true });
		const url = gh('issue', 'create', '--title', title, '--body-file', bodyFile(text), '--label', LABEL);
		const n = url.match(/\/issues\/(\d+)\s*$/)?.[1];
		if (!n) throw new Failure('`gh issue create` answered no issue link', failureReason(url));
		return Number(n);
	};

	/** @param {string} what @param {string} reason */
	const reportFailure = (what, reason) => {
		console.error(`::error::disposable domains: ${what}`);
		try {
			const text = failureBody({ what, reason, runUrl, today });
			const existing = openIssue();
			if (existing) gh('issue', 'comment', String(existing), '--body-file', bodyFile(text));
			else createIssue('The disposable-domain list refresh failed', text);
		} catch (err) {
			console.error(`::error::and the issue could not be written: ${err instanceof Error ? err.message : String(err)}`);
		}
		return 1;
	};

	try {
		if (env.REFRESH_OUTCOME !== 'success') {
			const log = env.REFRESH_LOG && existsSync(env.REFRESH_LOG) ? readFileSync(env.REFRESH_LOG, 'utf8') : '';
			return reportFailure(`the refresh step ended as ${/^[a-z]+$/.test(env.REFRESH_OUTCOME ?? '') ? env.REFRESH_OUTCOME : 'unknown'}`, failureReason(log));
		}

		if (env.CHANGED !== 'true') {
			const existing = openIssue();
			if (existing) gh('issue', 'close', String(existing), '--comment', `\`${base}\` holds upstream's newest list as of ${today}; closing automatically.`);
			console.log(`Nothing to refresh${existing ? `; closed issue #${existing}` : ''}.`);
			return 0;
		}

		const commit = env.COMMIT ?? '';
		const [oldCount, newCount] = [env.OLD_COUNT ?? '', env.NEW_COUNT ?? ''];
		if (!/^[0-9a-f]{40}$/.test(commit) || !/^\d+$/.test(oldCount) || !/^\d+$/.test(newCount)) throw new Failure('the refresh step gave no commit or counts', `${commit} ${oldCount} ${newCount}`.slice(0, 200));
		if (!env.BODY_FILE || !existsSync(env.BODY_FILE)) throw new Failure('the refresh step wrote no pull request text', String(env.BODY_FILE));
		const prText = readFileSync(env.BODY_FILE, 'utf8');
		const branch = branchFor(commit);

		// An issue closed as not planned that names this branch: a person turned this upstream commit down.
		const declined = gh('issue', 'list', '--state', 'closed', '--label', LABEL, '--search', `"${branch}" in:body`, '--json', 'number,stateReason', '--jq', '[.[] | select(.stateReason == "NOT_PLANNED")][0].number // empty');
		if (/^\d+$/.test(declined)) {
			console.log(`Upstream ${commit.slice(0, 7)} was turned down in issue #${declined} (closed as not planned); nothing pushed, nothing opened.`);
			return 0;
		}

		const heads = run('git', ['ls-remote', '--heads', 'origin', `${BRANCH_PREFIX}*`], { remote: true })
			.stdout.split('\n')
			.map((l) => l.split('\t')[1]?.replace(/^refs\/heads\//, ''))
			.filter((b) => b !== undefined && /^chore\/disposable-domains-[0-9a-f]{7}$/.test(b));
		const stale = heads.filter((b) => b !== branch).sort();

		/** @type {'pushed' | 'already'} */
		let pushed;
		if (heads.includes(branch)) {
			run('git', ['fetch', '--quiet', '--depth=1', 'origin', `refs/heads/${branch}`], { remote: true });
			const theirs = run('git', ['show', `FETCH_HEAD:${FILE}`]).stdout;
			const ours = listOf(readFileSync(FILE, 'utf8'));
			if (ours === '' || listOf(theirs) !== ours)
				throw new Failure(`\`${branch}\` is already on origin and holds another list than this run built`, 'Nothing was pushed (the job never force-pushes).');
			pushed = 'already';
			console.log(`${branch} is already on origin with this list; nothing pushed.`);
		} else {
			run('git', ['config', 'user.name', BOT_NAME]);
			run('git', ['config', 'user.email', BOT_EMAIL]);
			run('git', ['switch', '-c', branch]);
			run('git', ['commit', '-m', `chore(auth): refresh the disposable-domain list to ${commit.slice(0, 7)}`, '--', FILE]);
			// No force: a branch that appeared meanwhile fails the push, and the failure is reported.
			run('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], { remote: true });
			pushed = 'pushed';
			console.log(`Pushed ${branch}.`);
		}

		const prNumber = gh('pr', 'list', '--state', 'open', '--head', branch, '--json', 'number', '--jq', '.[0].number // empty');
		const pr = /^\d+$/.test(prNumber) ? Number(prNumber) : null;
		const existing = openIssue();
		if (pr && !existing) {
			console.log(`Pull request #${pr} is already open on ${branch}; no issue needed.`);
			return 0;
		}
		const v = { repo, base, branch, commit, oldCount, newCount, prText, pr, pushed, stale, runUrl, today };
		const title = `Open the pull request for the refreshed disposable-domain list (${oldCount} → ${newCount} domains)`;
		// A new issue is written twice: its number goes into the pull request's text.
		const issue = existing ?? createIssue(title, waitingBody({ ...v, issue: null }));
		gh('issue', 'edit', String(issue), '--title', title, '--body-file', bodyFile(waitingBody({ ...v, issue })));
		if (existing) gh('issue', 'comment', String(issue), '--body', `Still waiting as of ${today}: \`${branch}\` ${pr ? `has pull request #${pr} open` : 'has no pull request yet'}.`);
		console.log(`Issue #${issue} ${existing ? 'updated' : 'opened'} for ${branch}.`);
		return 0;
	} catch (err) {
		if (err instanceof Failure) return reportFailure(err.what, err.reason);
		return reportFailure('the publish step broke', failureReason(err instanceof Error ? err.message : String(err)));
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(publish(process.env));
