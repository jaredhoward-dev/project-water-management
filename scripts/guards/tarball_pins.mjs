#!/usr/bin/env node
// What a URL tarball dependency installed is what the repo pinned (issue #1026).
//
// SheetJS comes from its CDN as a URL tarball (docs/STACK.md), so no registry
// vouches for its bytes. pnpm-lock.yaml's `integrity:` used to be the only
// pin, and by itself it is a weak one:
//
//   - pnpm up to 10.34.9 wrote a re-resolved tarball entry back with no
//     `integrity:` when the store already held the tarball (pnpm/pnpm#14351;
//     `pnpm update xlsx --lockfile-only` does it on this workspace under
//     10.33.2). Dependabot's npm PRs lost the hash on every lockfile rewrite,
//     and pnpm before 10.34.1 then installs whatever the URL serves: a
//     frozen install doesn't ask for a hash the lockfile lacks;
//   - with a warm store (every ci.yml job restores one) pnpm links what the
//     store holds and never re-reads the tarball (docs/security.md, "CI's
//     dependency cache is not trusted by release builds").
//
// So the pin lives in scripts/guards/tarball-pins.json, which no tool
// rewrites, one entry per URL:
//
//   integrity  the tarball's sha512, as pnpm writes it in the lockfile
//   tree       a sha512 over the files the tarball unpacks to (treeDigest)
//
// and three things hold it:
//
//   - `packageManager` pins a pnpm that keeps the hash when it rewrites the
//     lockfile and refuses to install an entry without one (10.34.10);
//   - `pnpm check:pins` (check_playwright_pins.mjs): every URL tarball in the
//     lockfile has a pin and carries the pinned `integrity:` (a missing one
//     fails with the line to put back), pnpm stays at or above that version,
//     and this script is still wired as `postinstall` with no workflow
//     installing under --ignore-scripts;
//   - here, as the root package's `postinstall`: every `pnpm install` (each
//     CI job's and each local one) hashes every installed copy of every URL
//     tarball the lockfile names and fails the install when one differs from
//     its `tree`, or has no pin. This reads the bytes on disk, so it holds
//     cold or from a cached store.
//
// A copy is looked for in two places: the link of each workspace that names
// the tarball (`<workspace>/node_modules/<name>`) and pnpm's virtual store
// (`node_modules/.pnpm/<name>@<url>/node_modules/<name>`), which is the only
// place a transitive URL tarball has and the place a copy stays when a later
// filtered install drops the links. The check then tells three things apart:
//
//   - not installed, by design: `pnpm install --prod` or `--filter <one
//     workspace>` leaves a dev dependency of another workspace out, and a
//     new worktree has no node_modules yet. No bytes are on disk, so it
//     passes, with one line that says so. (Every CI and release install is a
//     full `pnpm install --frozen-lockfile`, so this is a local case.)
//   - installed and not the pinned files, or installed with no pin: fails.
//     Every copy found is hashed whatever pnpm recorded, so a package that
//     is present and wrong never passes;
//   - should be there and can't be read: a dangling workspace link, an empty
//     store directory, or a tarball pnpm recorded as installed, in the
//     `packages:` of its own copy of the lockfile (node_modules/.pnpm/
//     lock.yaml, which it writes before it runs this postinstall), with no
//     copy on disk. Fails, with what to run: a check that can't find what it
//     checks must not pass.
//
//   node scripts/guards/tarball_pins.mjs           verify (the postinstall)
//   node scripts/guards/tarball_pins.mjs --write   rewrite the pin file from
//                                                  this install (pnpm gen:tarball-pins)
//
// --write is for a hand bump only (a new URL in the package.json files, then a
// plain `pnpm install`, which fetches the tarball and writes its integrity
// into the lockfile). It refuses an entry whose lockfile integrity is
// missing, and it records what the URL served: compare the new integrity
// with one from another source (the release's own page, a second machine)
// before committing it.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PINS_FILE = 'scripts/guards/tarball-pins.json';
export const POSTINSTALL = 'node scripts/guards/tarball_pins.mjs';
export const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** Every file under `dir`, as sorted POSIX paths relative to it. */
function files(dir, prefix = '') {
	return readdirSync(dir, { withFileTypes: true })
		.flatMap((entry) => {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			return entry.isDirectory() ? files(join(dir, entry.name), rel) : [rel];
		})
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * One sha512 over a directory's files: each path, its size and its bytes, in
 * path order. A changed, added, removed or renamed file changes it; modes and
 * times don't count (pnpm sets its own).
 */
export function treeDigest(dir) {
	const hash = createHash('sha512');
	for (const rel of files(dir)) {
		const bytes = readFileSync(join(dir, rel));
		hash.update(`${rel}\0${bytes.length}\0`);
		hash.update(bytes);
	}
	return `sha512-${hash.digest('base64')}`;
}

const unquote = (s) => s.replace(/^(['"])(.*)\1$/, '$2');

/**
 * The lockfile's dependencies resolved from a URL tarball, one per workspace
 * that names it: [{ importer, name, url }] (`importer` is the workspace's
 * path, `.` for the root).
 */
export function urlTarballImporters(lock) {
	const out = [];
	let inImporters = false;
	let importer = null;
	let name = null;
	for (const line of lock.split('\n')) {
		if (/^\S/.test(line)) {
			inImporters = line.trimEnd() === 'importers:';
			continue;
		}
		if (!inImporters) continue;
		let m;
		if ((m = line.match(/^ {2}(\S.*):\s*$/))) importer = unquote(m[1]);
		else if ((m = line.match(/^ {6}(\S.*):\s*$/))) name = unquote(m[1]);
		else if ((m = line.match(/^ {8}version:\s*['"]?(https?:[^\s'"(]+)/)) && importer && name) out.push({ importer, name, url: m[1] });
	}
	return out;
}

/** The lockfile's URL tarball entries: Map(url → integrity | undefined). */
export function lockTarballIntegrity(lock) {
	const out = new Map();
	for (const m of lock.matchAll(/^\s*resolution:\s*\{([^}]*\btarball:\s*https?:[^}]*)\}/gm)) {
		out.set(m[1].match(/tarball:\s*(\S+)/)[1].replace(/,$/, ''), m[1].match(/\bintegrity:\s*(sha512-[^\s,]+)/)?.[1]);
	}
	return out;
}

/**
 * The lockfile's packages resolved from a URL tarball, whether a workspace
 * names them or another package does (a transitive one has no importer):
 * [{ key, name, url }], `key` being the `packages:` key (`name@<url>`, or
 * `name@<version>` when only the resolution names the tarball).
 */
export function lockTarballPackages(lock) {
	const out = packageEntries(lock);
	// A workspace's URL dependency whose package entry is gone or names no tarball is still one to check.
	for (const { name, url } of urlTarballImporters(lock)) if (!out.some((pkg) => pkg.url === url)) out.push({ key: `${name}@${url}`, name, url });
	return out;
}

/** The `packages:` entries resolved from a URL tarball: [{ key, name, url }]. */
function packageEntries(lock) {
	const out = [];
	let inPackages = false;
	let key = null;
	for (const line of lock.split('\n')) {
		if (/^\S/.test(line)) {
			inPackages = line.trimEnd() === 'packages:';
			continue;
		}
		if (!inPackages) continue;
		let m;
		if ((m = line.match(/^ {2}(\S.*):\s*$/))) key = unquote(m[1]);
		else if ((m = line.match(/^ {4}resolution:\s*\{[^}]*\btarball:\s*(https?:[^\s,}]+)/)) && key) {
			const at = key.indexOf('@', 1);
			if (at > 0) out.push({ key, name: key.slice(0, at), url: m[1] });
		}
	}
	return out;
}

// pnpm's virtual store (node_modules/.pnpm) names a package's directory after
// its lockfile key (its depPathToFilename): the characters a path can't hold
// become `+`, a peer suffix is appended after `_`, and a name over 120
// characters or with a capital letter is cut to 87 and given a `_<hash>` tail.
const STORE_NAME_MAX = 120;
const STORE_NAME_HASHED = STORE_NAME_MAX - 33;

/** Whether `.pnpm/<dir>` is the virtual store directory of the lockfile package `key`. */
export function isStoreDirOf(key, dir) {
	const plain = key.replace(/[\\/:*?"<>|#]/g, '+');
	if (dir === plain || dir.startsWith(`${plain}_`)) return true;
	// The hashed form: only the first 87 characters are the key's. Two long
	// URLs alike that far would both match, and the wrong one then fails its
	// pin, which is the safe way round.
	const hashed = plain.length > STORE_NAME_MAX || plain !== plain.toLowerCase();
	return hashed && dir.startsWith(`${plain.slice(0, STORE_NAME_HASHED)}_`);
}

/** `present` (a directory with a package.json), `absent` (nothing by that name) or `broken` (a dangling link, a file, an empty directory). */
function stateOf(dir) {
	try {
		lstatSync(dir);
	} catch {
		return 'absent';
	}
	return existsSync(join(dir, 'package.json')) ? 'present' : 'broken';
}

const posix = (path) => path.replaceAll('\\', '/');

/**
 * Where a URL tarball of the lockfile can be on disk under `root`: one
 * workspace link per importer that names it, and its copies in the virtual
 * store, which is the only place a transitive one has.
 * → [{ where, dir, state, importer? }] (`where` is relative to `root`).
 */
function locations(root, lock, { key, name, url }) {
	const out = urlTarballImporters(lock)
		.filter((dep) => dep.url === url)
		.map((dep) => ({ importer: dep.importer, where: posix(join(dep.importer, 'node_modules', dep.name)), dir: join(root, dep.importer, 'node_modules', dep.name) }));
	const store = join(root, 'node_modules', '.pnpm');
	const dirs = existsSync(store) ? readdirSync(store).filter((dir) => isStoreDirOf(key, dir)) : [];
	for (const dir of dirs) out.push({ where: posix(join('node_modules', '.pnpm', dir, 'node_modules', name)), dir: join(store, dir, 'node_modules', name), store: true });
	// A store directory pnpm made is meant to hold the package: without it the copy is broken, not absent.
	return out.map((at) => ({ ...at, state: at.store && stateOf(at.dir) === 'absent' ? 'broken' : stateOf(at.dir) }));
}

/** Problems with the pin file's own shape, one line each. */
export function pinShapeProblems(pins) {
	return Object.entries(pins).flatMap(([url, pin]) =>
		['integrity', 'tree'].filter((key) => !SHA512.test(pin?.[key] ?? '')).map((key) => `${PINS_FILE}: ${url} has no sha512 \`${key}\``)
	);
}

/**
 * What pnpm recorded as installed under `root`: its own copy of the lockfile
 * (node_modules/.pnpm/lock.yaml), whose `packages:` hold only what the
 * installs so far put in the virtual store. → Set(url) of its URL tarballs,
 * or null before any install. pnpm writes it before it runs the root
 * `postinstall`, so in the postinstall it describes this install. Its
 * `importers:` are no record: `pnpm install --filter <workspace>` keeps
 * every workspace's entries there, installed or not.
 */
export function recordedInstall(root) {
	const file = join(root, 'node_modules', '.pnpm', 'lock.yaml');
	if (!existsSync(file)) return null;
	return new Set(packageEntries(readFileSync(file, 'utf8')).map((pkg) => pkg.url));
}

const REINSTALL = 'Run pnpm install --frozen-lockfile again; if it says the same, remove every node_modules directory (the root one and each workspace one) and install again.';

/**
 * Check every URL tarball of the lockfile that is installed under `root`
 * against `pins`. → { problems, verified, skipped, notInstalled }:
 *
 *   verified      the copies whose files are the pinned ones (a workspace's
 *                 `<importer>/node_modules/<name>`, or the virtual store's
 *                 for one no workspace links, a transitive dependency);
 *   skipped       workspace links this install didn't make (a filtered or
 *                 --prod install): no bytes of it are there to check;
 *   notInstalled  one line per tarball with no copy at all, saying so;
 *   problems      a copy that differs from its pin or has none, and a copy
 *                 that should be there and can't be read: a dangling link or
 *                 an empty store directory, or a tarball pnpm recorded as
 *                 installed (`recorded`, recordedInstall) with no copy on disk.
 *
 * Every copy found is hashed, whatever pnpm recorded, so a package that is
 * present and wrong never passes.
 */
export function verifyInstalled(root, lock, pins, recorded = recordedInstall(root)) {
	const problems = [];
	const verified = [];
	const skipped = [];
	const notInstalled = [];
	const digests = new Map();
	for (const pkg of lockTarballPackages(lock)) {
		const { name, url } = pkg;
		const pin = pins[url];
		const seen = new Set();
		let found = 0;
		const all = locations(root, lock, pkg);
		for (const { where, dir, state, importer } of all) {
			if (state === 'broken') {
				problems.push(`${where}: ${url} is linked here but its files are missing (a dangling link or an empty directory), so they can't be checked against ${PINS_FILE}. ${REINSTALL}`);
				continue;
			}
			if (state === 'absent') {
				skipped.push(where);
				continue;
			}
			found += 1;
			const real = realpathSync(dir);
			// The store copy a workspace link already led to is one copy, reported once, by the link.
			if (!importer && seen.has(real)) continue;
			seen.add(real);
			if (!pin?.tree) {
				problems.push(`${where}: ${url} is installed but has no pin in ${PINS_FILE}. A URL tarball is only as trusted as its pin: add one with pnpm gen:tarball-pins after comparing the tarball's hash with another source.`);
				continue;
			}
			if (!digests.has(real)) digests.set(real, treeDigest(real));
			const tree = digests.get(real);
			if (tree === pin.tree) verified.push(where);
			else {
				problems.push(
					`${where}: the installed files of ${url} are not the pinned ones.\n    pinned tree    ${pin.tree}\n    installed tree ${tree}\n  Either the URL now serves another tarball or the pnpm store holds a changed copy. Don't run anything that imports it. Remove node_modules and the store entry (pnpm store prune) and install again; if it still differs, the upstream file changed: stop and compare it with the pinned release before touching ${PINS_FILE}.`
				);
			}
		}
		if (found || all.some((at) => at.state === 'broken')) continue;
		if (recorded?.has(url)) {
			problems.push(`${name}: pnpm recorded ${url} as installed (node_modules/.pnpm/lock.yaml) but no copy of it is under node_modules, so it can't be checked against ${PINS_FILE}. ${REINSTALL}`);
			continue;
		}
		const importers = [...new Set(all.filter((at) => at.importer).map((at) => at.importer))];
		const why = !existsSync(join(root, 'node_modules'))
			? 'nothing is installed yet: run pnpm install'
			: importers.length
				? `this install left out ${importers.join(' and ')}, the only workspace${importers.length > 1 ? 's' : ''} that use${importers.length > 1 ? '' : 's'} it`
				: 'this install left out the packages that depend on it';
		notInstalled.push(`${name} (${url}) is not installed, so there is nothing to check: ${why}.`);
	}
	return { problems, verified, skipped, notInstalled };
}

/** The pin file for this install: every URL tarball, from the lockfile's integrity and the installed tree. */
export function pinsFromInstall(root, lock) {
	const integrity = lockTarballIntegrity(lock);
	const pins = {};
	const problems = [];
	for (const pkg of lockTarballPackages(lock)) {
		const { name, url } = pkg;
		const all = locations(root, lock, pkg);
		const present = all.filter((at) => at.state === 'present');
		if (!integrity.get(url)) problems.push(`pnpm-lock.yaml: ${url} has no integrity. Run a plain pnpm install (not --lockfile-only) so pnpm fetches the tarball and writes it.`);
		else if (!present.length) problems.push(`${all[0]?.where ?? name} is not installed: run a plain pnpm install first (every workspace, not --filter or --prod), so ${url} is on disk to hash.`);
		for (const { where, dir } of integrity.get(url) ? present : []) {
			const tree = treeDigest(realpathSync(dir));
			if (pins[url] && pins[url].tree !== tree) problems.push(`${url} is installed with two different trees (${where} differs).`);
			pins[url] = { name, integrity: integrity.get(url), tree };
		}
	}
	return { pins, problems };
}

export function readPinsFile(root) {
	return JSON.parse(readFileSync(join(root, PINS_FILE), 'utf8'));
}

function main() {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
	if (process.argv.includes('--write')) {
		const { pins, problems } = pinsFromInstall(root, lock);
		if (problems.length) {
			console.error(problems.join('\n'));
			process.exit(1);
		}
		writeFileSync(join(root, PINS_FILE), `${JSON.stringify(pins, null, '\t')}\n`);
		console.log(`Wrote ${PINS_FILE}: ${Object.keys(pins).length} URL tarball(s). Compare each integrity with another source before committing.`);
		return;
	}
	const { problems, verified, notInstalled } = verifyInstalled(root, lock, readPinsFile(root));
	if (problems.length) {
		console.error(`URL tarball pins (${PINS_FILE}):\n${problems.join('\n')}`);
		process.exit(1);
	}
	if (verified.length) console.log(`URL tarball pins: ${verified.join(', ')} match ${PINS_FILE}.`);
	for (const line of notInstalled) console.log(`URL tarball pins: ${line}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
