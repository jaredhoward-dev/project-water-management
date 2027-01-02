// One tracking issue per label, written by a workflow step through `gh`:
// find the open one, open it when there is none, replace its text, comment,
// close. Shared by the scripts that tell a person something waits on them
// (disposable_domains_publish.mjs, renderer_deps_pin_issue.mjs,
// renderer_apt_snapshot_issue.mjs), so none of them can open a second issue
// for the same thing: every write goes to the
// open issue that carries the label, and a new one is created only when
// `open()` found none.
//
// The label is created on first use (`gh label create`, which needs only the
// job's `issues: write`; a label that exists is not an error). Text reaches
// `gh` through a file, never an argument, and anything read from a tool's
// output goes through `cleanText` first.
//
// Tests: node --test scripts/ci/tracking_issue.test.mjs (a fake `gh`).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A step that failed in a way a person should read about: what, and the tool's own reason. */
export class Failure extends Error {
	/** @param {string} what @param {string} reason */
	constructor(what, reason) {
		super(`${what}: ${reason}`);
		this.what = what;
		this.reason = reason;
	}
}

/**
 * A tool's output as data for an issue: its `::error::` lines, else its last
 * lines, with no backticks (it goes inside a fenced block), nothing outside
 * printable ASCII, cut short.
 * @param {string} log
 */
export function cleanText(log) {
	const lines = log.split('\n').map((l) => l.trimEnd()).filter((l) => l !== '');
	const errors = lines.filter((l) => l.includes('::error::')).map((l) => l.slice(l.indexOf('::error::') + 9));
	const picked = (errors.length > 0 ? errors : lines.slice(-10)).join('\n');
	const clean = picked.replace(/`/g, "'").replace(/[^\x20-\x7e\n±→]/g, '?').slice(0, 1500);
	return clean === '' ? '(the step wrote no output)' : clean;
}

/**
 * Run a command; throws a Failure when it can't start, or exits non-zero
 * without `ok`.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ ok?: boolean, env?: NodeJS.ProcessEnv }} [o]
 */
export function run(cmd, args, o = {}) {
	const r = spawnSync(cmd, args, { encoding: 'utf8', env: o.env ?? process.env, maxBuffer: 64 * 1024 * 1024 });
	if (r.error) throw new Failure(`\`${cmd}\` could not run`, r.error.message);
	if (r.status !== 0 && !o.ok) throw new Failure(`\`${cmd} ${args.slice(0, 2).join(' ')}\` failed`, cleanText(`${r.stderr}`));
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * The one tracking issue of a label in a repository.
 * @param {{ repo: string, label: string, description: string, env?: NodeJS.ProcessEnv, color?: string }} v
 *   `repo` is owner/name; `description` is the label's, used when it is created.
 */
export function trackingIssue({ repo, label, description, env = process.env, color = 'FBCA04' }) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('REPO must be owner/name');
	const tmp = mkdtempSync(join(tmpdir(), 'tracking-issue-'));
	/** `gh <args> --repo <repo>`, trimmed stdout. @param {string[]} args */
	const gh = (...args) => run('gh', [...args, '--repo', repo], { env }).stdout.trim();
	/** @param {string} text */
	const bodyFile = (text) => {
		const f = join(tmp, 'issue.md');
		writeFileSync(f, text);
		return f;
	};
	return {
		gh,
		/** The open issue's number, or null. @returns {number | null} */
		open() {
			const n = gh('issue', 'list', '--state', 'open', '--label', label, '--json', 'number', '--jq', '.[0].number // empty');
			return /^\d+$/.test(n) ? Number(n) : null;
		},
		/** Opens the issue. Call it only when `open()` answered null. @param {string} title @param {string} text @returns {number} */
		create(title, text) {
			run('gh', ['label', 'create', label, '--repo', repo, '--color', color, '--description', description], { ok: true, env });
			const url = gh('issue', 'create', '--title', title, '--body-file', bodyFile(text), '--label', label);
			const n = url.match(/\/issues\/(\d+)\s*$/)?.[1];
			if (!n) throw new Failure('`gh issue create` answered no issue link', cleanText(url));
			return Number(n);
		},
		/** Replaces the issue's title and text. @param {number} issue @param {string} title @param {string} text */
		edit(issue, title, text) {
			gh('issue', 'edit', String(issue), '--title', title, '--body-file', bodyFile(text));
		},
		/** @param {number} issue @param {string} text */
		comment(issue, text) {
			gh('issue', 'comment', String(issue), '--body-file', bodyFile(text));
		},
		/** @param {number} issue @param {string} comment one line */
		close(issue, comment) {
			gh('issue', 'close', String(issue), '--comment', comment);
		},
		/**
		 * The issue says this now: opened when none is open, else its title
		 * and text replaced and `still` added as a comment (the edit alone
		 * notifies nobody). Never a second issue.
		 * @param {string} title @param {string} text
		 * @param {string} still the comment on an issue that was already open
		 * @returns {{ issue: number, opened: boolean }}
		 */
		keep(title, text, still) {
			const existing = this.open();
			if (existing === null) return { issue: this.create(title, text), opened: true };
			this.edit(existing, title, text);
			this.comment(existing, still);
			return { issue: existing, opened: false };
		},
		/**
		 * Nothing waits any more: the open issue is closed with `comment`.
		 * @param {string} comment one line
		 * @returns {number | null} the issue closed, null when none was open
		 */
		settle(comment) {
			const existing = this.open();
			if (existing !== null) this.close(existing, comment);
			return existing;
		},
		/**
		 * A failure a person should see: a comment on the open issue, else a
		 * new issue. Never throws: an issue that can't be written is an
		 * `::error::` line, and the caller still exits 1.
		 * @param {string} title the new issue's, when none is open
		 * @param {string} text
		 */
		report(title, text) {
			try {
				const existing = this.open();
				if (existing) this.comment(existing, text);
				else this.create(title, text);
			} catch (err) {
				console.error(`::error::and the issue could not be written: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	};
}
