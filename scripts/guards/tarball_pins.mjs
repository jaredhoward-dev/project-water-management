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
//     CI job's and each local one) hashes the installed copy of every URL
//     tarball the lockfile names and fails the install when one differs from
//     its `tree`, or has no pin. This reads the bytes on disk, so it holds
//     cold or from a cached store.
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
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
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

/** Problems with the pin file's own shape, one line each. */
export function pinShapeProblems(pins) {
	return Object.entries(pins).flatMap(([url, pin]) =>
		['integrity', 'tree'].filter((key) => !SHA512.test(pin?.[key] ?? '')).map((key) => `${PINS_FILE}: ${url} has no sha512 \`${key}\``)
	);
}

/**
 * Check every installed URL tarball under `root` against `pins`.
 * → { problems, verified, skipped }: `verified` and `skipped` list
 * `<importer>/node_modules/<name>`; a workspace that didn't install the
 * dependency (a filtered or --prod install) is skipped, since no bytes of it
 * are on disk.
 */
export function verifyInstalled(root, lock, pins) {
	const problems = [];
	const verified = [];
	const skipped = [];
	const digests = new Map();
	for (const { importer, name, url } of urlTarballImporters(lock)) {
		const where = join(importer, 'node_modules', name).replaceAll('\\', '/');
		const dir = join(root, importer, 'node_modules', name);
		if (!existsSync(dir)) {
			skipped.push(where);
			continue;
		}
		const pin = pins[url];
		if (!pin?.tree) {
			problems.push(`${where}: ${url} is installed but has no pin in ${PINS_FILE}. A URL tarball is only as trusted as its pin: add one with pnpm gen:tarball-pins after comparing the tarball's hash with another source.`);
			continue;
		}
		const real = realpathSync(dir);
		if (!digests.has(real)) digests.set(real, treeDigest(real));
		const tree = digests.get(real);
		if (tree === pin.tree) verified.push(where);
		else {
			problems.push(
				`${where}: the installed files of ${url} are not the pinned ones.\n    pinned tree    ${pin.tree}\n    installed tree ${tree}\n  Either the URL now serves another tarball or the pnpm store holds a changed copy. Don't run anything that imports it. Remove node_modules and the store entry (pnpm store prune) and install again; if it still differs, the upstream file changed: stop and compare it with the pinned release before touching ${PINS_FILE}.`
			);
		}
	}
	return { problems, verified, skipped };
}

/** The pin file for this install: every URL tarball, from the lockfile's integrity and the installed tree. */
export function pinsFromInstall(root, lock) {
	const integrity = lockTarballIntegrity(lock);
	const pins = {};
	const problems = [];
	for (const { importer, name, url } of urlTarballImporters(lock)) {
		const dir = join(root, importer, 'node_modules', name);
		if (!integrity.get(url)) problems.push(`pnpm-lock.yaml: ${url} has no integrity. Run a plain pnpm install (not --lockfile-only) so pnpm fetches the tarball and writes it.`);
		else if (!existsSync(dir)) problems.push(`${importer}/node_modules/${name} is not installed: run pnpm install first.`);
		else {
			const tree = treeDigest(realpathSync(dir));
			if (pins[url] && pins[url].tree !== tree) problems.push(`${url} is installed with two different trees (${importer}/node_modules/${name} differs).`);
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
	const { problems, verified, skipped } = verifyInstalled(root, lock, readPinsFile(root));
	if (problems.length) {
		console.error(`URL tarball pins (${PINS_FILE}):\n${problems.join('\n')}`);
		process.exit(1);
	}
	if (verified.length) console.log(`URL tarball pins: ${verified.join(', ')} match ${PINS_FILE}.`);
	else if (skipped.length) console.log(`URL tarball pins: nothing to verify (${skipped.join(', ')} not installed).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
