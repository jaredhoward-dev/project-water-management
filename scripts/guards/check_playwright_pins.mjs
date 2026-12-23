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
// And every URL tarball in pnpm-lock.yaml (lockfileTarballProblems) keeps its
// `integrity:` hash, its only pin. Dependabot's npm PRs drop it; the failure
// prints the line to put back, read from the base's lockfile through git
// (HEAD^1 in CI, origin/main locally), never from the network.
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
// tag and digest; the apt pins move by hand with the snapshot.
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

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
		if (/^FROM\s/i.test(ins.text) && !/@sha256:[0-9a-f]{64}(\s|$)/.test(ins.text)) {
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
 * The pnpm-lock.yaml entries resolved from a URL tarball (SheetJS's CDN
 * tarball, docs/STACK.md) that carry no `integrity:` hash, each with its fix. A
 * registry package's integrity comes from the registry, but a URL tarball's
 * only pin is the hash in the lockfile, and a regenerated lockfile can drop it
 * silently (Dependabot's did, PR #433), after which pnpm installs whatever the
 * URL serves.
 *
 * `base` is the lockfile this change merges into, `{ rev, lock }` (`lock` null
 * when it can't be read). Its hash for the same URL is the one to restore.
 */
export function lockfileTarballProblems(lock, where, base) {
	const known = new Map(lockTarballs(base?.lock ?? '').map((t) => [t.url, t.integrity]));
	return lockTarballs(lock)
		.filter((t) => !t.integrity)
		.map((t) => {
			const problem = `${where}:${t.line}: ${t.url} has no integrity hash`;
			const integrity = known.get(t.url);
			if (integrity) {
				return `${problem}. Replace its resolution: line with this one (the hash is ${base.rev}'s for the same URL), then run pnpm install --frozen-lockfile:\n    resolution: {integrity: ${integrity}, ${t.fields}}`;
			}
			const why = !base ? '' : base.lock === null ? ` (can't read ${base.rev}'s ${where}; run git fetch origin and try again)` : ` (${base.rev}'s ${where} has none for this URL either)`;
			return `${problem}${why}. Restore it from a commit whose lockfile has this exact URL (git log -S'${t.url}' -- ${where}); for a new URL, don't copy the hash of whatever the URL serves without comparing it with one from another source`;
		});
}

/** pnpm-lock.yaml at a git revision of the repo at `root`, or null when git can't read it. */
export function lockfileAt(root, rev) {
	try {
		return execFileSync('git', ['show', `${rev}:pnpm-lock.yaml`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
	} catch {
		return null;
	}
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
	const services = serviceImageProblems(
		readdirSync(workflowDir)
			.filter((f) => /\.ya?ml$/.test(f))
			.map((f) => ({ where: `.github/workflows/${f}`, text: readFileSync(join(workflowDir, f), 'utf8') }))
	);
	if (services.length) {
		console.error(`::error::CI service images:\n${services.join('\n')}`);
		process.exitCode = 1;
	} else console.log('CI service images: none pulled through `services:` (scripts/ci/service-image.sh).');
	const pins = readPins((path) => readFileSync(join(root, path), 'utf8'));
	const problems = pinProblems(pins);
	const image = imageProblems(readFileSync(join(root, 'backend/renderer.Dockerfile'), 'utf8'));
	if (problems.length) console.error(`::error::Playwright pins:\n${problems.join('\n')}`);
	if (image.length) console.error(`::error::Renderer image pins:\n${image.join('\n')}`);
	const ingest = ingestImageProblems(readFileSync(join(root, 'ingest/Dockerfile'), 'utf8'));
	if (ingest.length) console.error(`::error::Ingest image pins:\n${ingest.join('\n')}`);
	const scripts = readdirSync(join(root, 'bin'))
		.filter((f) => f.endsWith('.sh'))
		.flatMap((f) => scriptImageProblems(readFileSync(join(root, 'bin', f), 'utf8'), `bin/${f}`));
	if (scripts.length) console.error(`::error::Operator script images:\n${scripts.join('\n')}`);
	const compose = composeImageProblems(readFileSync(join(root, 'docker-compose.yml'), 'utf8'), 'docker-compose.yml');
	if (compose.length) console.error(`::error::Local-dev service images:\n${compose.join('\n')}`);
	// The same base as check_migration_order.mjs: in CI, the merge ref's first parent.
	const baseRev = process.env.GITHUB_ACTIONS === 'true' ? 'HEAD^1' : 'origin/main';
	const tarballs = lockfileTarballProblems(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'), 'pnpm-lock.yaml', { rev: baseRev === 'HEAD^1' ? 'the base branch (HEAD^1)' : baseRev, lock: lockfileAt(root, baseRev) });
	if (tarballs.length) console.error(`::error::Lockfile tarball pins:\n${tarballs.join('\n')}`);
	if (problems.length || image.length || ingest.length || scripts.length || compose.length || tarballs.length) process.exit(1);
	console.log(
		`Playwright pins agree: ${pins[0].version} in ${pins.length} places. Renderer image: base by digest, apt packages by version and snapshot. Ingest image: arm64 Lambda base by digest, pip by hash. Operator script images and docker-compose.yml's: by digest. URL tarballs in pnpm-lock.yaml: by integrity.`
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
