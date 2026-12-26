#!/usr/bin/env node
// A migration takes its number when it merges, not when its work starts.
//
// The runner (backend/scripts/migrate.ts) refuses a pending file that sorts
// before one a database already applied: forward-only, which production needs.
// Two branches that each reserved a number ahead of time can merge in the
// other order (178 after 180 and 181), and then every database that applied
// the later numbers first (each developer's dev database, a worktree's, and
// production once deployed) refuses to migrate until the late file is
// renumbered. The runner can only say so after the fact; this guard says so on
// the PR, while renumbering is still free.
//
// The rule: every migration a change adds sorts after, and does not share a
// number with, the highest migration on the base it merges into. And no
// applied migration changes: the runner checksums every applied file and
// refuses the whole deploy over one edited byte, even in a comment (039 was
// edited in #570 and would have stopped the next backend release's migrate
// step). "Applied" is what production ran, the newest backend@* release: a
// file must match it there, and a file no release has shipped must match the
// base. So putting back an edited file passes even while the base still has
// the edit. A file the change lacks is not checked, since a branch behind its
// base lacks the newer ones; the runner refuses a deleted applied file.
//
//   * CI, pull_request: the checkout is GitHub's merge ref, whose first parent
//     is the base branch's tip, so the base is HEAD's first parent and the
//     change is HEAD.
//   * CI, push to main (and a manual run): the base is HEAD's first parent
//     (the previous main) too, so a merge that slipped past a stale PR check
//     turns main red at once.
//   * Locally: the base is origin/main (run `git fetch` first) and the change
//     is the working tree.
//
// In CI the first parent is read from HEAD's commit object, not as `HEAD^1`.
// CI's clone is shallow, and a shallow boundary hides a commit's parents from
// every revision expression while the parent's objects are still there. The
// job's depth-limited fetch of the release tags moves that boundary onto HEAD
// whenever a release tag sits on HEAD's child: main moved and was released in
// the seconds after the push under test (run 48382921436, 2026-12-09, failed
// with "Not a valid object name HEAD^1:backend/migrations").
//
// Branch protection doesn't make a PR re-run its checks when main moves, so a
// green check can go stale; rerun it (or merge origin/main) before merging a
// PR with a migration.
//
// Run:   pnpm check:migrations [--base <rev>] [--head <rev>] [--released <tag>]
// CI:    ci.yml, job `workflow-lint`.
// Tests: node --test scripts/guards/check_migration_order.test.mjs

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DIR = 'backend/migrations';
// The runner's own filter (migrate.ts readMigrations).
const MIGRATION = /^\d+_.+\.sql$/;

const numberOf = (name) => Number(name.slice(0, name.indexOf('_')));
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The problems with `head`'s migrations against `base`'s: every file in head
 * and not in base must sort after base's highest and take a number base
 * doesn't use. Both are lists of file names.
 */
export function checkOrder(base, head) {
	const baseNames = base.filter((n) => MIGRATION.test(n)).sort(cmp);
	const known = new Set(baseNames);
	const added = head.filter((n) => MIGRATION.test(n) && !known.has(n)).sort(cmp);
	const highest = baseNames.at(-1);
	if (highest === undefined || added.length === 0) return { added, highest, problems: [] };
	const taken = new Set(baseNames.map(numberOf));
	const late = (name) => cmp(name, highest) <= 0 || taken.has(numberOf(name));
	// Renames start past every number already in use, the change's good files' too.
	let next = Math.max(...[highest, ...added.filter((n) => !late(n))].map(numberOf)) + 1;
	const problems = [];
	for (const name of added) {
		if (!late(name)) continue;
		const width = name.indexOf('_');
		const renamed = `${String(next++).padStart(width, '0')}${name.slice(width)}`;
		const why = taken.has(numberOf(name)) ? `shares its number with a migration on the base` : `sorts before ${highest}, the base's highest`;
		problems.push({ name, renamed, message: `${name} ${why}; renumber it: git mv ${DIR}/${name} ${DIR}/${renamed}` });
	}
	return { added, highest, problems };
}

/**
 * The migrations whose contents in head differ from the released ones (or,
 * for a file no release has, the base's). Each maps a file name to its git
 * blob id; `released` is empty when no release can be read. A file missing
 * from head is left alone (see above).
 */
export function checkUnchanged(base, head, released = new Map(), releasedRev = 'the base') {
	const problems = [];
	for (const name of [...new Set([...released.keys(), ...base.keys()])].sort(cmp)) {
		if (!MIGRATION.test(name) || !head.has(name)) continue;
		const [want, rev] = released.has(name) ? [released.get(name), releasedRev] : [base.get(name), 'the base'];
		if (head.get(name) === want) continue;
		problems.push({
			name,
			message: `${name} differs from ${rev}, which already has it; the runner refuses to deploy an applied migration that changed. Put it back (git checkout ${rev === 'the base' ? '<base>' : rev} -- ${DIR}/${name}) and make the change in a new migration`
		});
	}
	return problems;
}

/** The newest backend@X.Y.Z tag, or undefined (CI fetches them: ci.yml). */
function newestRelease() {
	const out = execFileSync('git', ['tag', '-l', 'backend@*', '--sort=-v:refname'], { encoding: 'utf8' });
	return out.split('\n').find((t) => /^backend@\d+\.\d+\.\d+$/.test(t));
}

function blobsAt(rev) {
	const out = execFileSync('git', ['ls-tree', `${rev}:${DIR}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
	// "<mode> blob <id>\t<name>"
	return new Map(
		out
			.split('\n')
			.filter(Boolean)
			.map((line) => {
				const [meta, name] = line.split('\t');
				return [name, meta.split(' ')[2]];
			})
	);
}

function blobsOnDisk(names) {
	const files = names.filter((n) => MIGRATION.test(n));
	const ids = files.length ? execFileSync('git', ['hash-object', ...files.map((n) => `${DIR}/${n}`)], { encoding: 'utf8' }).split('\n') : [];
	return new Map(files.map((n, i) => [n, ids[i]]));
}

/**
 * The first parent of `rev`, read from the commit object itself, or undefined
 * for a root commit. `rev^1` asks the same through git's history walk, which
 * a shallow boundary on `rev` answers "no parent" (see the header).
 */
export function firstParent(rev, cwd = process.cwd()) {
	const commit = execFileSync('git', ['cat-file', 'commit', rev], { encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'pipe'] });
	// Headers end at the first blank line; the message may say "parent" too.
	const headers = commit.slice(0, commit.indexOf('\n\n') + 1);
	return /^parent ([0-9a-f]{40,64})$/m.exec(headers)?.[1];
}

const quiet = (args, cwd) => {
	try {
		return execFileSync('git', args, { encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch {
		return undefined;
	}
};

/**
 * Why `rev`'s migrations can't be read, as one message that names the git
 * state (what is checked out, whether the clone is shallow, whether the
 * commit is there at all) and what to change. `what` says whose migrations
 * they are ("the base", "the change", "the release").
 */
export function explainUnreadable(what, rev, cwd = process.cwd(), env = process.env) {
	const ci = env.GITHUB_ACTIONS === 'true';
	const head = quiet(['rev-parse', 'HEAD'], cwd) ?? 'unknown';
	const shallow = quiet(['rev-parse', '--is-shallow-repository'], cwd) === 'true';
	const state = [`HEAD is ${head}`, shallow ? 'the clone is shallow' : 'the clone is complete'];
	if (ci) state.push(`event ${env.GITHUB_EVENT_NAME ?? 'unknown'}`, `GITHUB_SHA ${env.GITHUB_SHA ?? 'unknown'}`);
	const type = quiet(['cat-file', '-t', rev], cwd);
	let why;
	let fix;
	if (type === undefined) {
		why = `${rev} is not in this clone`;
		fix = ci
			? `the checkout must fetch the commit under test and its first parent (ci.yml, job workflow-lint: fetch-depth: 2), and ${what === 'the release' ? 'the "Fetch the backend release tags" step must run first' : 'no later step may drop them'}`
			: 'run git fetch origin (the base is origin/main; --base <rev> names another)';
	} else if (quiet(['rev-parse', '--verify', '--quiet', `${rev}:${DIR}`], cwd) === undefined) {
		why = `${rev} is there (a ${type}) but has no ${DIR}`;
		fix = `check that ${rev} is a commit of this repo's main line`;
	} else {
		why = `git could not list ${rev}:${DIR}`;
		fix = `run git ls-tree ${rev}:${DIR} to see git's own error`;
	}
	return `check:migrations: can't read ${what}'s migrations: ${why} (${state.join('; ')}). To fix: ${fix}.`;
}

function main(argv) {
	const arg = (flag) => {
		const i = argv.indexOf(flag);
		return i === -1 ? undefined : argv[i + 1];
	};
	const ci = process.env.GITHUB_ACTIONS === 'true';
	const headRev = arg('--head') ?? (ci ? 'HEAD' : undefined);
	// Exit 2: the guard could not look, which is not a verdict on the migrations.
	const cannot = (message) => {
		console.error(ci ? `::error::${message}` : message);
		return 2;
	};
	let baseRev = arg('--base') ?? (ci ? undefined : 'origin/main');
	if (baseRev === undefined) {
		try {
			baseRev = firstParent('HEAD');
		} catch {
			return cannot(explainUnreadable('the change', 'HEAD'));
		}
		if (baseRev === undefined) {
			return cannot(
				`check:migrations: HEAD (${quiet(['rev-parse', 'HEAD']) ?? 'unknown'}) is a root commit, so it has no base to compare its migrations with ` +
					`(event ${process.env.GITHUB_EVENT_NAME ?? 'unknown'}). Name one with --base <rev>.`
			);
		}
	}
	const read = (what, rev) => {
		try {
			return blobsAt(rev);
		} catch {
			cannot(explainUnreadable(what, rev));
			return undefined;
		}
	};
	const baseBlobs = read('the base', baseRev);
	if (!baseBlobs) return 2;
	const headBlobs = headRev ? read('the change', headRev) : blobsOnDisk(readdirSync(DIR));
	if (!headBlobs) return 2;
	const release = arg('--released') ?? newestRelease();
	if (!release) console.warn('check:migrations: no backend@* tag to read; checking applied migrations against the base only.');
	const releasedBlobs = release ? read('the release', release) : new Map();
	if (!releasedBlobs) return 2;
	const { added, highest, problems: late } = checkOrder([...baseBlobs.keys()], [...headBlobs.keys()]);
	const problems = [...checkUnchanged(baseBlobs, headBlobs, releasedBlobs, release), ...late];
	if (problems.length === 0) {
		console.log(`check:migrations: ${added.length ? `${added.join(', ')} after ${highest}` : `no new migration against ${baseRev}`}, ok.`);
		return 0;
	}
	for (const p of problems) {
		console.error(ci ? `::error file=${DIR}/${p.name}::${p.message}` : `check:migrations: ${p.message}`);
	}
	if (late.length) {
		console.error(
			'A migration takes the next free number when it merges (docs/data-model.md § Migrations). ' +
				'Renumber it, update the places that cite its file name (git grep <old name>), and push.'
		);
	}
	return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
