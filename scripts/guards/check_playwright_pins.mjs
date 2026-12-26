#!/usr/bin/env node
// The Playwright pins move as one (docs/followups.md § Server-side reports).
//
// The Chromium build is tied to the Playwright version, and the version is
// pinned in five places:
//
//   1. backend/package.json                     playwright-core (the worker's inline renderer, the DB tests)
//   2. e2e/package.json                         @playwright/test (e2e, and the Chromium CI installs for both)
//   3. backend/renderer-deps/package.json       playwright-core (the renderer image's driver)
//   4. backend/renderer-deps/package-lock.json  what `npm ci` installs in the image
//   5. backend/renderer.Dockerfile              the mcr.microsoft.com/playwright:v<version>-… tag, both FROM lines
//
// Dependabot groups 1 and 2 into one PR (.github/dependabot.yml, the
// `playwright` group) and leaves 3–5 alone (another ecosystem, and the image
// digest has to be looked up), so its PR fails here until 3–5 are moved by
// hand as renderer.Dockerfile's header says. Every pin must be exact: a range
// would let the lockfile drift from the image.
//
// And every URL tarball in pnpm-lock.yaml (lockfileTarballProblems) is pinned
// in scripts/guards/tarball-pins.json, and its lockfile `integrity:` is the
// pinned one (issue #1026). pnpm up to 10.34.9 wrote a re-resolved tarball
// entry back without its hash (pnpm/pnpm#14351; Dependabot's npm PRs hit it on
// every lockfile rewrite) and, before 10.34.1, then installed whatever the
// URL served. So `packageManager` stays on a pnpm that keeps the hash and
// refuses a lockfile without it, a missing hash fails here with the line to
// put back, read from the pin file, and the root `postinstall` checks the
// installed files against the pin on every install (tarball_pins.mjs;
// tarballVerifierProblems keeps both wired).
//
// And CI's service containers (serviceImageProblems): no workflow starts one
// through a job's `services:`. GitHub always pulls a `services:` image from
// its own registry, before any step can intervene, and those pulls were
// refused: Docker Hub's anonymous limit (issue #492), then ECR Public's
// "toomanyrequests: Data limit exceeded" (issue #521, and coverage.yml's DB
// job on #545 after ci.yml had moved). A job starts docker-compose.yml's
// service instead, through scripts/ci/service-image.sh (pulled by the pinned
// digest, Google's mirror first, or loaded from a cached tarball), so CI runs
// what local dev runs and a Dependabot compose bump moves CI with it.
//
// The same guard holds the rest of the renderer image's pins, which have no
// version to agree on but must stay pinned (imageProblems): every FROM
// carries an @sha256 digest, and every apt-get update / install reads one
// Ubuntu archive snapshot (`--snapshot <YYYYMMDDTHHMMSSZ>` or an
// APT_SNAPSHOT build arg holding one) and names each package at an exact
// `pkg=version`. Dependabot's docker entry (.github/dependabot.yml) moves the
// tag and digest; the apt pins move by hand with the snapshot. `FROM scratch`
// needs no digest. The prebuilt deps image a build may use in the deps
// stage's place (issue #987) is pinned in backend/renderer-deps/image.json:
// this repo's GHCR package by sha256 digest with the hash of its inputs, or
// unset, and the Dockerfile's deps-export stage carries every path the final
// stage copies (renderer_deps_image.mjs: pinFileProblems, exportStageProblems).
//
// And the bulk ingest job's image (ingestImageProblems, issue #604 D11):
// ingest/Dockerfile's FROM is AWS's Lambda Python base, arm64 tag, pinned by
// @sha256 digest, and every pip install in it checks hashes
// (--require-hashes against ingest/requirements.txt). Dependabot's docker
// entry for /ingest moves the tag and digest; the pip pins move with its pip
// entry.
//
// And the operator scripts' docker images (scriptImageProblems): every
// `<NAME>_IMAGE="${<NAME>_IMAGE:-<image>}"` default in bin/*.sh names its image
// by @sha256 digest (bin/tiles-dev.sh's GDAL image, which `water` runs when
// gdalwarp isn't installed). An override in the environment is the operator's
// choice and isn't checked.
//
// And the local-dev services (composeImageProblems): every `image:` in
// docker-compose.yml (Postgres, Mailpit, MinIO; CI starts MinIO and Mailpit
// from it too) names its image as tag@sha256 digest, so a re-pushed tag can't
// change what runs. Dependabot's docker-compose entry moves both.
//
// The image's digest can't be checked offline; a digest left on the old
// version keeps the old browser under a new tag, and the renderer image smoke
// (infra/scripts/smoke-renderer-image.sh, step 1) fails because the image's
// playwright-core can't find its Chromium build.
//
// Run:   pnpm check:pins
// CI:    ci.yml, job `workflow-lint` (Playwright pins step).
// Tests: node --test scripts/guards/check_playwright_pins.test.mjs

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PIN_FILE as DEPS_PIN_FILE, exportStageProblems, pinFileProblems } from './renderer_deps_image.mjs';
import { PINS_FILE, POSTINSTALL, SHA512, pinShapeProblems, readPinsFile } from './tarball_pins.mjs';

const EXACT = /^\d+\.\d+\.\d+$/;
const IMAGE = /^FROM\s+mcr\.microsoft\.com\/playwright:v([^\s@-]+)(?:-[^\s@]*)?(?:@\S+)?/gm;

/**
 * The pins in the repo at `root`: [{ where, version }] (version null when the
 * pin is missing), read through `read(relativePath) → text`.
 */
export function readPins(read) {
	const json = (path) => JSON.parse(read(path));
	const pins = [];
	const add = (where, version) => pins.push({ where, version: version ?? null });

	add('backend/package.json playwright-core', json('backend/package.json').dependencies?.['playwright-core']);
	add('e2e/package.json @playwright/test', json('e2e/package.json').devDependencies?.['@playwright/test']);
	add('backend/renderer-deps/package.json playwright-core', json('backend/renderer-deps/package.json').dependencies?.['playwright-core']);
	add(
		'backend/renderer-deps/package-lock.json node_modules/playwright-core',
		json('backend/renderer-deps/package-lock.json').packages?.['node_modules/playwright-core']?.version
	);
	const dockerfile = read('backend/renderer.Dockerfile');
	const tags = [...dockerfile.matchAll(IMAGE)].map((m) => m[1]);
	if (!tags.length) add('backend/renderer.Dockerfile FROM mcr.microsoft.com/playwright', null);
	tags.forEach((tag, i) => add(`backend/renderer.Dockerfile FROM #${i + 1} (mcr.microsoft.com/playwright:v…)`, tag));
	return pins;
}

const SNAPSHOT_ID = /^\d{8}T\d{6}Z$/;

/**
 * The renderer Dockerfile's instructions, comments dropped and `\`
 * continuations joined: [{ line, text }] (line is the instruction's first).
 */
function instructions(dockerfile) {
	const out = [];
	let current = null;
	dockerfile.split('\n').forEach((raw, i) => {
		const l = raw.trim();
		if (!current && (l === '' || l.startsWith('#'))) return;
		if (current && l.startsWith('#')) return;
		const body = l.replace(/\\$/, '').trim();
		if (current) current.text += ' ' + body;
		else current = { line: i + 1, text: body };
		if (!l.endsWith('\\')) {
			out.push(current);
			current = null;
		}
	});
	if (current) out.push(current);
	return out;
}

/**
 * What in the renderer Dockerfile is not pinned by content: one line each,
 * empty when every base image has a digest and every apt package an exact
 * version from one snapshot.
 */
export function imageProblems(dockerfile, file = 'backend/renderer.Dockerfile') {
	const problems = [];
	const where = (ins) => `${file}:${ins.line}`;
	const args = new Map();
	for (const ins of instructions(dockerfile)) {
		const arg = ins.text.match(/^ARG\s+(\w+)=(\S+)$/i);
		if (arg) args.set(arg[1], arg[2]);
		// `FROM scratch` is the empty image: nothing to pin (the renderer's
		// deps-export stage, scripts/guards/renderer_deps_image.mjs).
		if (/^FROM\s/i.test(ins.text) && !/^FROM\s+scratch(\s|$)/i.test(ins.text) && !/@sha256:[0-9a-f]{64}(\s|$)/.test(ins.text)) {
			problems.push(`${where(ins)}: FROM without an @sha256 digest (keep the tag beside it: image:tag@sha256:…)`);
		}
		if (!/^RUN\s/i.test(ins.text)) continue;
		for (const cmd of ins.text.replace(/^RUN\s+/i, '').split(/&&|;|\|\|/)) {
			const m = cmd.trim().match(/^apt-get\s+(.*)$/);
			if (!m) continue;
			const words = m[1].split(/\s+/);
			const verb = words.find((w) => w === 'update' || w === 'install');
			if (!verb) continue;
			const at = words.findIndex((w) => w === '--snapshot' || w === '-S');
			const id = at >= 0 ? words[at + 1]?.replace(/^"(.*)"$/, '$1') : undefined;
			const resolved = id?.match(/^\$\{?(\w+)\}?$/) ? args.get(id.match(/^\$\{?(\w+)\}?$/)[1]) : id;
			if (!resolved || !SNAPSHOT_ID.test(resolved)) {
				problems.push(`${where(ins)}: apt-get ${verb} without --snapshot <YYYYMMDDTHHMMSSZ>; the live archive drops a pinned version once it is superseded`);
			}
			if (verb === 'install') {
				const pkgs = words.slice(words.indexOf('install') + 1).filter((w, i, all) => !w.startsWith('-') && all[i - 1] !== '--snapshot' && all[i - 1] !== '-S');
				for (const pkg of pkgs) {
					if (!/^[a-z0-9][a-z0-9+.-]*=[^=\s]+$/.test(pkg)) problems.push(`${where(ins)}: apt package ${pkg} is not pinned to an exact version (pkg=version)`);
				}
				if (!pkgs.length) problems.push(`${where(ins)}: apt-get install names no packages this guard can read`);
			}
		}
	}
	return problems;
}

const INGEST_BASE = /^FROM\s+public\.ecr\.aws\/lambda\/python:[\d.]+-arm64@sha256:[0-9a-f]{64}(\s|$)/i;

/**
 * What in the ingest Dockerfile is not pinned by content: one line each.
 * Every FROM must be the Lambda Python base's arm64 tag with a digest (the
 * shared FROM rule in imageProblems names a missing digest; this names the
 * wrong image or architecture), and every `pip install` must pass
 * --require-hashes. An empty file, or one with no FROM, is a problem too.
 */
export function ingestImageProblems(dockerfile, file = 'ingest/Dockerfile') {
	const problems = imageProblems(dockerfile, file);
	const all = instructions(dockerfile);
	const froms = all.filter((ins) => /^FROM\s/i.test(ins.text));
	if (!froms.length) problems.push(`${file}: no FROM line found`);
	for (const ins of froms) {
		if (!INGEST_BASE.test(ins.text)) {
			problems.push(`${file}:${ins.line}: FROM must be public.ecr.aws/lambda/python:<version>-arm64@sha256:<digest> (the Lambda runs on arm64)`);
		}
	}
	for (const ins of all.filter((i) => /^RUN\s/i.test(i.text))) {
		for (const cmd of ins.text.replace(/^RUN\s+/i, '').split(/&&|;|\|\|/)) {
			if (/(^|\s)pip3?\s+install\s/.test(cmd.trim()) && !/\s--require-hashes(\s|$)/.test(cmd)) {
				problems.push(`${file}:${ins.line}: pip install without --require-hashes (install from the hash-pinned requirements.txt)`);
			}
		}
	}
	return problems;
}

const SCRIPT_IMAGE = /^\s*([A-Z][A-Z0-9_]*_IMAGE)="\$\{\1:-([^}]*)\}"/gm;

/**
 * The docker images an operator script runs by default and isn't pinned by
 * digest: one line each. `where` names the script. A script with no
 * `*_IMAGE` default has nothing to check.
 */
export function scriptImageProblems(script, where) {
	const problems = [];
	for (const m of script.matchAll(SCRIPT_IMAGE)) {
		if (!/^[^\s@]+:[^\s@]+@sha256:[0-9a-f]{64}$/.test(m[2])) {
			problems.push(`${where}: ${m[1]} default "${m[2]}" is not pinned by digest (image:tag@sha256:…; docker buildx imagetools inspect <image:tag> gives it)`);
		}
	}
	return problems;
}

const COMPOSE_IMAGE = /^\s*image:\s*["']?([^"'\s#]+)["']?/gm;

/**
 * The docker-compose file's images that aren't pinned by digest: one line
 * each. `where` names the file. A file with no `image:` at all is a problem
 * too: the guard would otherwise pass on a layout it can't read.
 */
export function composeImageProblems(compose, where) {
	const images = [...compose.matchAll(COMPOSE_IMAGE)].map((m) => m[1]);
	if (!images.length) return [`${where}: no image: line found`];
	return images
		.filter((image) => !/^[^\s@]+:[^\s@]+@sha256:[0-9a-f]{64}$/.test(image))
		.map((image) => `${where}: image "${image}" is not pinned by digest (image:tag@sha256:…; docker buildx imagetools inspect <image:tag> gives it)`);
}

const LOCK_TARBALL = /^\s*resolution:\s*\{([^}]*\btarball:\s*https?:[^}]*)\}/gm;

/** The URL tarball entries of a lockfile: [{ url, integrity, fields, line }]. */
function lockTarballs(lock) {
	return [...lock.matchAll(LOCK_TARBALL)].map((m) => ({
		url: m[1].match(/tarball:\s*(\S+)/)[1].replace(/,$/, ''),
		integrity: m[1].match(/\bintegrity:\s*(sha512-[^\s,]+)/)?.[1],
		fields: m[1],
		line: lock.slice(0, m.index + m[0].indexOf('resolution:')).split('\n').length
	}));
}

/**
 * Problems with the pnpm-lock.yaml entries resolved from a URL tarball
 * (SheetJS's CDN tarball, docs/STACK.md), one line each. A registry package's
 * integrity comes from the registry; a URL tarball's only pin is ours, in
 * scripts/guards/tarball-pins.json (`pins`: url → { integrity, tree }), which
 * no tool rewrites. Every such entry needs a pin and must carry the pinned
 * `integrity:`: one with another hash fails, and one with none fails with the
 * line to put back (a lockfile rewrite dropped it; nothing is read from the
 * network). A URL with no pin gets no hash offered. A pin for a URL the
 * lockfile no longer names is stale and fails too.
 */
export function lockfileTarballProblems(lock, where, pins) {
	const tarballs = lockTarballs(lock);
	const fix = `pnpm gen:tarball-pins after a plain pnpm install; compare the hash with another source first, never trust what the URL serves by itself`;
	const problems = [
		...pinShapeProblems(pins),
		...tarballs.flatMap((t) => {
			const pin = pins[t.url];
			if (!pin) return [`${where}:${t.line}: ${t.url} has no pin in ${PINS_FILE} (${fix})`];
			if (!SHA512.test(pin.integrity ?? '')) return [];
			if (!t.integrity) return [`${where}:${t.line}: ${t.url} has no integrity hash. Replace its resolution: line with this one (the hash is ${PINS_FILE}'s for this URL), then run pnpm install --frozen-lockfile:\n    resolution: {integrity: ${pin.integrity}, ${t.fields}}`];
			if (t.integrity !== pin.integrity) return [`${where}:${t.line}: ${t.url} has integrity ${t.integrity}, but ${PINS_FILE} pins ${pin.integrity}. Put the pinned hash back in the lockfile; if the pin itself is moving, ${fix}`];
			return [];
		})
	];
	const named = new Set(tarballs.map((t) => t.url));
	for (const url of Object.keys(pins)) if (!named.has(url)) problems.push(`${PINS_FILE}: ${url} is pinned but ${where} no longer names it; remove the stale pin (pnpm gen:tarball-pins)`);
	return problems;
}

// The first pnpm of each line that keeps a URL tarball's integrity when it
// rewrites the lockfile and refuses to install an entry without one
// (pnpm/pnpm#14351: 10.34.10 checked here, 11.28.8 as reported there).
const PNPM_KEEPS_TARBALL_INTEGRITY = { 10: [10, 34, 10], 11: [11, 28, 8] };

/**
 * What keeps the pin enforced: `packageManager` names a pnpm that keeps a URL
 * tarball's lockfile integrity and refuses an entry without one (Dependabot
 * and CI both run that version), the root package's `postinstall` is
 * tarball_pins.mjs, and no workflow runs a pnpm install under
 * --ignore-scripts (which would skip it). `workflows` is [{ where, text }].
 */
export function tarballVerifierProblems(rootPackageJson, workflows) {
	const problems = [];
	const pkg = JSON.parse(rootPackageJson);
	const version = /^pnpm@(\d+)\.(\d+)\.(\d+)/.exec(pkg.packageManager ?? '')?.slice(1).map(Number);
	// Below 10: too old. 12 and later: not held back (upstream checked 12.5.1).
	const floor = version && (version[0] < 10 ? [Infinity, 0, 0] : PNPM_KEEPS_TARBALL_INTEGRITY[version[0]]);
	const below = (v, min) => v[0] !== min[0] ? v[0] < min[0] : v[1] !== min[1] ? v[1] < min[1] : v[2] < min[2];
	if (!version) problems.push('package.json: packageManager must pin pnpm at an exact version (pnpm@x.y.z)');
	else if (floor && below(version, floor)) {
		problems.push(`package.json: packageManager pins pnpm ${version.join('.')}, which drops a URL tarball's integrity when it rewrites pnpm-lock.yaml (pnpm/pnpm#14351); use 10.34.10 or later on the 10 line, 11.28.8 or later on 11, or 12`);
	}
	const postinstall = pkg.scripts?.postinstall ?? '';
	if (!postinstall.split('&&').some((part) => part.trim() === POSTINSTALL)) problems.push(`package.json: the root postinstall must run \`${POSTINSTALL}\` (it checks every installed URL tarball against ${PINS_FILE})`);
	for (const { where, text } of workflows) {
		text.split('\n').forEach((line, i) => {
			if (/^\s*#/.test(line)) return;
			if (/\bpnpm\s+(install|i|add|ci)\b.*--ignore-scripts\b|\bignore-scripts\s*[=:]\s*true\b/.test(line)) problems.push(`${where}:${i + 1}: a pnpm install under --ignore-scripts skips the root postinstall, which is what verifies URL tarballs (${PINS_FILE})`);
		});
	}
	return problems;
}

/** What is wrong with the pins: one line each, empty when they agree. */
export function pinProblems(pins) {
	const problems = [];
	for (const p of pins) {
		if (p.version === null) problems.push(`${p.where}: no pin found`);
		else if (!EXACT.test(p.version)) problems.push(`${p.where}: "${p.version}" is not an exact version`);
	}
	const versions = new Set(pins.filter((p) => p.version !== null).map((p) => p.version));
	if (versions.size > 1) {
		problems.push(`the Playwright pins disagree (move them together; backend/renderer.Dockerfile's header says how):`);
		for (const p of pins) problems.push(`  ${p.where}: ${p.version ?? '(none)'}`);
	}
	return problems;
}

/**
 * The `image:` of every service container in a workflow: [{ line, image }].
 * A service is any key under a `services:` mapping (a job's); its image is the
 * `image:` line inside it.
 */
function workflowServiceImages(workflow) {
	const out = [];
	let indent = null;
	workflow.split('\n').forEach((raw, i) => {
		if (/^\s*(#.*)?$/.test(raw)) return;
		const depth = raw.length - raw.trimStart().length;
		if (indent !== null && depth <= indent) indent = null;
		const services = raw.match(/^(\s*)services:\s*(#.*)?$/);
		if (services) {
			indent = services[1].length;
			return;
		}
		const image = indent !== null && raw.match(/^\s*image:\s*["']?([^"'\s#]+)["']?/);
		if (image) out.push({ line: i + 1, image: image[1] });
	});
	return out;
}

/**
 * CI's service containers: one line each for every `services:` image in a
 * workflow, since each is pulled from its registry on every run (header).
 * `workflows` is [{ where, text }].
 */
export function serviceImageProblems(workflows) {
	const problems = [];
	for (const { where, text } of workflows) {
		for (const { line, image } of workflowServiceImages(text)) {
			problems.push(
				`${where}:${line}: service container ${image} is pulled from its registry on every run (refused before: issues #492, #521); start docker-compose.yml's service through scripts/ci/service-image.sh, as ci.yml's db-test job does`
			);
		}
	}
	return problems;
}

function main() {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const workflowDir = join(root, '.github', 'workflows');
	const workflows = readdirSync(workflowDir)
		.filter((f) => /\.ya?ml$/.test(f))
		.map((f) => ({ where: `.github/workflows/${f}`, text: readFileSync(join(workflowDir, f), 'utf8') }));
	const services = serviceImageProblems(workflows);
	if (services.length) {
		console.error(`::error::CI service images:\n${services.join('\n')}`);
		process.exitCode = 1;
	} else console.log('CI service images: none pulled through `services:` (scripts/ci/service-image.sh).');
	const pins = readPins((path) => readFileSync(join(root, path), 'utf8'));
	const problems = pinProblems(pins);
	const image = imageProblems(readFileSync(join(root, 'backend/renderer.Dockerfile'), 'utf8'));
	if (problems.length) console.error(`::error::Playwright pins:\n${problems.join('\n')}`);
	image.push(...exportStageProblems(readFileSync(join(root, 'backend/renderer.Dockerfile'), 'utf8')), ...pinFileProblems(readFileSync(join(root, DEPS_PIN_FILE), 'utf8')));
	if (image.length) console.error(`::error::Renderer image pins:\n${image.join('\n')}`);
	const ingest = ingestImageProblems(readFileSync(join(root, 'ingest/Dockerfile'), 'utf8'));
	if (ingest.length) console.error(`::error::Ingest image pins:\n${ingest.join('\n')}`);
	const scripts = readdirSync(join(root, 'bin'))
		.filter((f) => f.endsWith('.sh'))
		.flatMap((f) => scriptImageProblems(readFileSync(join(root, 'bin', f), 'utf8'), `bin/${f}`));
	if (scripts.length) console.error(`::error::Operator script images:\n${scripts.join('\n')}`);
	const compose = composeImageProblems(readFileSync(join(root, 'docker-compose.yml'), 'utf8'), 'docker-compose.yml');
	if (compose.length) console.error(`::error::Local-dev service images:\n${compose.join('\n')}`);
	const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
	const tarballs = [...lockfileTarballProblems(lock, 'pnpm-lock.yaml', readPinsFile(root)), ...tarballVerifierProblems(readFileSync(join(root, 'package.json'), 'utf8'), workflows)];
	if (tarballs.length) console.error(`::error::Lockfile tarball pins:\n${tarballs.join('\n')}`);
	if (problems.length || image.length || ingest.length || scripts.length || compose.length || tarballs.length) process.exit(1);
	console.log(
		`Playwright pins agree: ${pins[0].version} in ${pins.length} places. Renderer image: base by digest, apt packages by version and snapshot, the prebuilt deps image (${DEPS_PIN_FILE}) by digest or unset. Ingest image: arm64 Lambda base by digest, pip by hash. Operator script images and docker-compose.yml's: by digest. URL tarballs in pnpm-lock.yaml: by the integrity ${PINS_FILE} pins, their installed files checked on every install.`
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
