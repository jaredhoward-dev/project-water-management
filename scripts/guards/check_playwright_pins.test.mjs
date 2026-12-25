import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { composeImageProblems, imageProblems, ingestImageProblems, lockfileTarballProblems, pinProblems, readPins, scriptImageProblems, tarballVerifierProblems } from './check_playwright_pins.mjs';
import { readPinsFile } from './tarball_pins.mjs';

const DIGEST = '@sha256:' + 'a'.repeat(64);

/** A repo whose five pins are `v` unless overridden. */
function repo({ backend = '1.63.0', e2e = '1.63.0', deps = '1.63.0', lock = '1.63.0', from = ['1.63.0', '1.63.0'] } = {}) {
	const files = {
		'backend/package.json': JSON.stringify({ dependencies: { 'playwright-core': backend } }),
		'e2e/package.json': JSON.stringify({ devDependencies: { '@playwright/test': e2e } }),
		'backend/renderer-deps/package.json': JSON.stringify({ dependencies: { 'playwright-core': deps } }),
		'backend/renderer-deps/package-lock.json': JSON.stringify({ packages: { 'node_modules/playwright-core': { version: lock } } }),
		'backend/renderer.Dockerfile': [
			'# FROM mcr.microsoft.com/playwright:v9.9.9-noble in a comment is not a pin',
			...from.map((v, i) => `FROM mcr.microsoft.com/playwright:v${v}-noble${DIGEST}${i === 0 ? ' AS deps' : ''}\nRUN true`)
		].join('\n')
	};
	return (path) => {
		if (!(path in files)) throw new Error(`no ${path}`);
		return files[path];
	};
}

test('five agreeing exact pins pass', () => {
	const pins = readPins(repo());
	assert.equal(pins.length, 6); // two FROM lines
	assert.ok(pins.every((p) => p.version === '1.63.0'));
	assert.deepEqual(pinProblems(pins), []);
});

test('a Dependabot bump of backend + e2e alone fails until the image side moves', () => {
	const problems = pinProblems(readPins(repo({ backend: '1.64.0', e2e: '1.64.0' })));
	assert.match(problems[0], /disagree/);
	assert.ok(problems.some((p) => p.includes('backend/renderer.Dockerfile FROM #1') && p.endsWith('1.63.0')));
	assert.ok(problems.some((p) => p.includes('backend/package.json') && p.endsWith('1.64.0')));
});

test('each place is checked on its own', () => {
	for (const key of ['backend', 'e2e', 'deps', 'lock']) {
		assert.match(pinProblems(readPins(repo({ [key]: '1.62.0' })))[0], /disagree/, key);
	}
	assert.match(pinProblems(readPins(repo({ from: ['1.63.0', '1.62.0'] })))[0], /disagree/, 'second FROM');
});

test('a range is refused even when the numbers agree', () => {
	const problems = pinProblems(readPins(repo({ backend: '^1.63.0' })));
	assert.ok(problems.some((p) => /backend\/package\.json playwright-core: "\^1\.63\.0" is not an exact version/.test(p)));
});

test('a missing pin is a problem, not a silent pass', () => {
	assert.ok(pinProblems(readPins(repo({ from: [] }))).some((p) => /Dockerfile.*no pin found/.test(p)));
	const noBackend = repo();
	const read = (path) => (path === 'backend/package.json' ? JSON.stringify({ dependencies: {} }) : noBackend(path));
	assert.ok(pinProblems(readPins(read)).some((p) => /backend\/package\.json playwright-core: no pin found/.test(p)));
});

test('the repo itself passes', () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const pins = readPins((path) => readFileSync(join(root, path), 'utf8'));
	assert.equal(pins.length, 6);
	assert.deepEqual(pinProblems(pins), []);
});

const PINNED_IMAGE = `FROM mcr.microsoft.com/playwright:v1.63.0-noble${DIGEST} AS deps
# apt-get install -y unpinned-in-a-comment
ARG APT_SNAPSHOT=20260928T000000Z
RUN apt-get update --snapshot "$APT_SNAPSHOT" \\
	&& apt-get install --snapshot "$APT_SNAPSHOT" -y --no-install-recommends \\
		g++=4:13.2.0-7ubuntu1 \\
		xz-utils=5.6.1+really5.4.5-1ubuntu0.3 \\
	&& rm -rf /var/lib/apt/lists/*
FROM mcr.microsoft.com/playwright:v1.63.0-noble${DIGEST}
USER pwuser
`;

test('a digest-pinned base and snapshot-pinned apt packages pass (positive control)', () => {
	assert.deepEqual(imageProblems(PINNED_IMAGE), []);
});

test('a literal snapshot id passes as well as the build arg', () => {
	assert.deepEqual(imageProblems(PINNED_IMAGE.replaceAll('"$APT_SNAPSHOT"', '20260928T000000Z')), []);
	assert.deepEqual(imageProblems(PINNED_IMAGE.replaceAll('"$APT_SNAPSHOT"', '${APT_SNAPSHOT}')), []);
});

test('FROM scratch needs no digest; an image named scratch-something does', () => {
	const withExport = PINNED_IMAGE.replace(`FROM mcr.microsoft.com/playwright:v1.63.0-noble${DIGEST}\nUSER`, `FROM scratch AS deps-export\nFROM mcr.microsoft.com/playwright:v1.63.0-noble${DIGEST}\nUSER`);
	assert.deepEqual(imageProblems(withExport), []);
	assert.equal(imageProblems(withExport.replace('FROM scratch AS', 'FROM scratchy AS')).length, 1);
});

test('a FROM without a digest is refused', () => {
	const problems = imageProblems(PINNED_IMAGE.replace(`noble${DIGEST}\nUSER`, 'noble\nUSER'));
	assert.deepEqual(problems, ['backend/renderer.Dockerfile:9: FROM without an @sha256 digest (keep the tag beside it: image:tag@sha256:…)']);
});

test('an unpinned apt package is refused, each one named', () => {
	const problems = imageProblems(
		PINNED_IMAGE.replace('g++=4:13.2.0-7ubuntu1', 'g++').replace('xz-utils=5.6.1+really5.4.5-1ubuntu0.3', 'xz-utils')
	);
	assert.deepEqual(problems, [
		'backend/renderer.Dockerfile:4: apt package g++ is not pinned to an exact version (pkg=version)',
		'backend/renderer.Dockerfile:4: apt package xz-utils is not pinned to an exact version (pkg=version)'
	]);
});

test('apt-get update or install from the live archive is refused', () => {
	const refused = (text, verb) => assert.match(imageProblems(text).join('\n'), new RegExp(`apt-get ${verb} without --snapshot`));
	refused(PINNED_IMAGE.replace('apt-get update --snapshot "$APT_SNAPSHOT"', 'apt-get update'), 'update');
	refused(PINNED_IMAGE.replace('apt-get install --snapshot "$APT_SNAPSHOT"', 'apt-get install'), 'install');
	refused(PINNED_IMAGE.replace('ARG APT_SNAPSHOT=20260928T000000Z', 'ARG APT_SNAPSHOT=latest'), 'update');
	refused(PINNED_IMAGE.replace('ARG APT_SNAPSHOT=20260928T000000Z\n', ''), 'install');
});

test('the renderer Dockerfile in the repo passes', () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	assert.deepEqual(imageProblems(readFileSync(join(root, 'backend/renderer.Dockerfile'), 'utf8')), []);
});

const GDAL = 'ghcr.io/osgeo/gdal:ubuntu-small-3.11.3';

test('an operator script image default pinned by digest passes (positive control)', () => {
	assert.deepEqual(scriptImageProblems(`GDAL_IMAGE="\${GDAL_IMAGE:-${GDAL}${DIGEST}}"\n`, 'bin/x.sh'), []);
	assert.deepEqual(scriptImageProblems('echo "no image here"\n', 'bin/x.sh'), []);
});

test('an operator script image default by tag alone, or with a short digest, is refused', () => {
	for (const image of [GDAL, `${GDAL}@sha256:abc`, `ghcr.io/osgeo/gdal@sha256:${'a'.repeat(63)}`]) {
		const problems = scriptImageProblems(`\tGDAL_IMAGE="\${GDAL_IMAGE:-${image}}"\n`, 'bin/x.sh');
		assert.equal(problems.length, 1, image);
		assert.match(problems[0], /^bin\/x\.sh: GDAL_IMAGE default ".*" is not pinned by digest/);
	}
});

test("the repo's operator scripts pass, and tiles-dev.sh's GDAL image is among them", () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const tiles = readFileSync(join(root, 'bin/tiles-dev.sh'), 'utf8');
	assert.match(tiles, /^GDAL_IMAGE="\$\{GDAL_IMAGE:-ghcr\.io\/osgeo\/gdal:[^@}]+@sha256:[0-9a-f]{64}\}"/m);
	assert.deepEqual(scriptImageProblems(tiles, 'bin/tiles-dev.sh'), []);
});

test('docker-compose images pinned by tag and digest pass (positive control)', () => {
	const compose = `services:\n  db:\n    image: postgres:17-alpine${DIGEST}\n  mail:\n    image: "axllent/mailpit:v1.31.2${DIGEST}" # quoted\n`;
	assert.deepEqual(composeImageProblems(compose, 'docker-compose.yml'), []);
});

test('a docker-compose image by tag alone, by digest alone or with a short digest is refused, one line each', () => {
	for (const image of ['postgres:17-alpine', `postgres${DIGEST}`, 'postgres:17-alpine@sha256:abc']) {
		const problems = composeImageProblems(`services:\n  db:\n    image: ${image}\n  ok:\n    image: minio:x${DIGEST}\n`, 'docker-compose.yml');
		assert.deepEqual(problems.length, 1, image);
		assert.match(problems[0], new RegExp(`^docker-compose\\.yml: image "${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" is not pinned by digest`));
	}
});

test('a docker-compose file with no image line is a problem, not a pass', () => {
	assert.deepEqual(composeImageProblems('services: {}\n', 'docker-compose.yml'), ['docker-compose.yml: no image: line found']);
});

test("the repo's docker-compose.yml pins Postgres, Mailpit and MinIO by digest", () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const compose = readFileSync(join(root, 'docker-compose.yml'), 'utf8');
	for (const name of ['public.ecr.aws/docker/library/postgres', 'ghcr.io/axllent/mailpit', 'pgsty/minio']) assert.match(compose, new RegExp(`^\\s*image: ${name}:[^@\\s]+@sha256:[0-9a-f]{64}$`, 'm'), name);
	assert.deepEqual(composeImageProblems(compose, 'docker-compose.yml'), []);
});

test("the repo's Mailpit answers SMTP without a reverse DNS lookup (issue #731)", () => {
	// Mailpit holds its greeting until the lookup returns, so a slow resolver stalls every send, and the API
	// request waiting on it, past an e2e wait (docker-compose.yml's comment).
	const compose = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docker-compose.yml'), 'utf8');
	const mailpit = compose.match(/^  mailpit:\n((?: {4,}.*\n|\s*\n)*)/m)?.[1];
	assert.ok(mailpit, 'docker-compose.yml has a mailpit service');
	assert.match(mailpit, /^\s+MP_SMTP_DISABLE_RDNS: "true"$/m);
});

const TARBALL = 'https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz';
const HASH = `sha512-${'A'.repeat(86)}==`;
const OTHER_HASH = `sha512-${'B'.repeat(86)}==`;
const PINS = { [TARBALL]: { name: 'xlsx', integrity: HASH, tree: OTHER_HASH } };
const lockWith = (resolution, url = TARBALL) => `packages:\n  xlsx@${url}:\n    resolution: {${resolution}}\n    version: 0.20.3\n`;
const PINNED = lockWith(`integrity: ${HASH}, tarball: ${TARBALL}`);
const STRIPPED = lockWith(`tarball: ${TARBALL}`);

test('a URL tarball in pnpm-lock.yaml needs a pin and the pinned integrity', () => {
	// Positive controls: the pinned form passes, and so does a registry package (no tarball).
	assert.deepEqual(lockfileTarballProblems(PINNED, 'pnpm-lock.yaml', PINS), []);
	assert.deepEqual(lockfileTarballProblems('  nodemailer@10.0.11:\n    resolution: {integrity: sha512-abc==}\n', 'pnpm-lock.yaml', {}), []);
	assert.equal(lockfileTarballProblems(STRIPPED, 'pnpm-lock.yaml', PINS).length, 1);
	for (const lock of [PINNED, STRIPPED]) {
		const [problem, ...rest] = lockfileTarballProblems(lock, 'pnpm-lock.yaml', {});
		assert.deepEqual(rest, []);
		assert.ok(problem.startsWith(`pnpm-lock.yaml:3: ${TARBALL} has no pin in scripts/guards/tarball-pins.json`), problem);
		assert.match(problem, /compare the hash with another source/);
		assert.doesNotMatch(problem, /sha512-/, 'no hash is offered for a URL nobody pinned');
	}
});

test("a dropped tarball hash: the message names the entry and gives the pin file's line, which fixes it", () => {
	const [problem, ...rest] = lockfileTarballProblems(STRIPPED, 'pnpm-lock.yaml', PINS);
	assert.deepEqual(rest, []);
	assert.ok(problem.startsWith(`pnpm-lock.yaml:3: ${TARBALL} has no integrity hash`), problem);
	assert.match(problem, /scripts\/guards\/tarball-pins\.json/);
	assert.match(problem, /pnpm install --frozen-lockfile/);
	const line = problem.split('\n').find((l) => l.startsWith('    resolution:'));
	const lines = STRIPPED.split('\n');
	lines[2] = line;
	assert.equal(lines.join('\n'), PINNED);
});

test('a hash missing from the lockfile never passes, whatever the pin holds', () => {
	for (const pin of [{}, { integrity: HASH }, { tree: OTHER_HASH }, { integrity: 'sha512-short', tree: OTHER_HASH }, { integrity: HASH, tree: '' }, PINS[TARBALL]]) {
		const problems = lockfileTarballProblems(STRIPPED, 'pnpm-lock.yaml', { [TARBALL]: pin });
		assert.ok(problems.length >= 1, JSON.stringify(pin));
		assert.match(problems[0], /has no sha512 `(integrity|tree)`|has no integrity hash/);
	}
});

test("a lockfile integrity that isn't the pinned one fails, and a stale pin does too", () => {
	const [problem, ...rest] = lockfileTarballProblems(lockWith(`integrity: ${OTHER_HASH}, tarball: ${TARBALL}`), 'pnpm-lock.yaml', PINS);
	assert.deepEqual(rest, []);
	assert.ok(problem.includes(OTHER_HASH) && problem.includes(HASH), problem);
	const other = 'https://cdn.sheetjs.com/xlsx-0.20.2/xlsx-0.20.2.tgz';
	const stale = lockfileTarballProblems(PINNED, 'pnpm-lock.yaml', { ...PINS, [other]: PINS[TARBALL] });
	assert.equal(stale.length, 1);
	assert.match(stale[0], /xlsx-0\.20\.2\.tgz is pinned but pnpm-lock\.yaml no longer names it/);
	// A bumped URL with the old pin: unpinned and stale at once.
	assert.equal(lockfileTarballProblems(lockWith(`tarball: ${other}`, other), 'pnpm-lock.yaml', PINS).length, 2);
});

test('what enforces the pin stays wired: the pnpm version, the root postinstall, no install under --ignore-scripts', () => {
	const pkg = (scripts, packageManager = 'pnpm@10.34.10') => JSON.stringify({ scripts, packageManager });
	const install = (run) => [{ where: '.github/workflows/ci.yml', text: `jobs:\n  a:\n    steps:\n      - run: ${run}\n` }];
	const wired = { postinstall: 'node scripts/guards/tarball_pins.mjs' };
	assert.deepEqual(tarballVerifierProblems(pkg(wired), install('pnpm install --frozen-lockfile')), []);
	assert.deepEqual(tarballVerifierProblems(pkg({ postinstall: 'node a.mjs && node scripts/guards/tarball_pins.mjs' }), []), []);
	for (const scripts of [{}, { postinstall: 'node a.mjs' }, { postinstall: 'node scripts/guards/tarball_pins.mjs --write' }, { prepare: 'node scripts/guards/tarball_pins.mjs' }]) {
		const problems = tarballVerifierProblems(pkg(scripts), []);
		assert.equal(problems.length, 1, JSON.stringify(scripts));
		assert.match(problems[0], /root postinstall must run/);
	}
	// pnpm: the versions that drop the hash on a lockfile rewrite fail, the fixed ones pass.
	for (const ok of ['10.34.10', '10.34.11', '10.35.0', '11.28.8', '11.29.1', '12.0.0', '12.30.1', '13.0.0']) assert.deepEqual(tarballVerifierProblems(pkg(wired, `pnpm@${ok}`), []), [], ok);
	for (const bad of ['9.15.9', '10.33.2', '10.34.9', '11.1.2', '11.28.7']) {
		const problems = tarballVerifierProblems(pkg(wired, `pnpm@${bad}`), []);
		assert.equal(problems.length, 1, bad);
		assert.match(problems[0], /pnpm\/pnpm#14351/);
	}
	assert.match(tarballVerifierProblems(pkg(wired, 'pnpm@10'), [])[0], /exact version/);
	assert.match(tarballVerifierProblems(JSON.stringify({ scripts: wired }), [])[0], /exact version/);
	for (const run of ['pnpm install --frozen-lockfile --ignore-scripts', 'pnpm i --ignore-scripts', 'pnpm config set ignore-scripts=true']) {
		const problems = tarballVerifierProblems(pkg(wired), install(run));
		assert.equal(problems.length, 1, run);
		assert.ok(problems[0].startsWith('.github/workflows/ci.yml:4: '), problems[0]);
	}
	assert.deepEqual(tarballVerifierProblems(pkg(wired), [{ where: 'w.yml', text: '      # never pnpm install --ignore-scripts here\n' }]), []);
});

test("the repo's URL tarballs carry their pinned integrity and the enforcement is wired (real positive control)", () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
	assert.match(lock, /tarball: https:/, 'the lockfile has a URL tarball for this guard to check');
	const pins = readPinsFile(root);
	assert.deepEqual(lockfileTarballProblems(lock, 'pnpm-lock.yaml', pins), []);
	// The rewrite that drops the hash from every URL tarball fails, and the line it prints restores the lockfile.
	const stripped = lock.replace(/\{integrity: sha512-[^,}]+, (tarball: https?:)/g, '{$1');
	assert.notEqual(stripped, lock);
	const problems = lockfileTarballProblems(stripped, 'pnpm-lock.yaml', pins);
	assert.equal(problems.length, 1);
	const at = Number(problems[0].match(/^pnpm-lock\.yaml:(\d+):/)[1]);
	const lines = stripped.split('\n');
	lines[at - 1] = problems[0].split('\n').find((l) => l.startsWith('    resolution:'));
	assert.equal(lines.join('\n'), lock);
	const workflowDir = join(root, '.github', 'workflows');
	const workflows = readdirSync(workflowDir).map((f) => ({ where: f, text: readFileSync(join(workflowDir, f), 'utf8') }));
	assert.deepEqual(tarballVerifierProblems(readFileSync(join(root, 'package.json'), 'utf8'), workflows), []);
});

const INGEST_IMAGE = [
	'# FROM public.ecr.aws/lambda/python:3.14 in a comment is not a pin',
	`FROM public.ecr.aws/lambda/python:3.14-arm64${DIGEST}`,
	'COPY requirements.txt ${LAMBDA_TASK_ROOT}/',
	'RUN pip install --no-cache-dir --require-hashes \\',
	'    -r ${LAMBDA_TASK_ROOT}/requirements.txt',
	'CMD ["lambda_handler.handler"]'
].join('\n');

test('the ingest image: an arm64 Lambda Python base by digest and a hash-checked pip install pass (positive control)', () => {
	assert.deepEqual(ingestImageProblems(INGEST_IMAGE), []);
});

test('the ingest image: a FROM by tag alone is refused', () => {
	const problems = ingestImageProblems(INGEST_IMAGE.replace(DIGEST, ''));
	assert.ok(problems.some((p) => p === 'ingest/Dockerfile:2: FROM without an @sha256 digest (keep the tag beside it: image:tag@sha256:…)'), problems.join('\n'));
});

test('the ingest image: another image or the amd64 tag is refused', () => {
	for (const from of [`public.ecr.aws/lambda/python:3.14${DIGEST}`, `python:3.14-slim${DIGEST}`, `public.ecr.aws/lambda/nodejs:24-arm64${DIGEST}`]) {
		const problems = ingestImageProblems(INGEST_IMAGE.replace(`public.ecr.aws/lambda/python:3.14-arm64${DIGEST}`, from));
		assert.match(problems.join('\n'), /ingest\/Dockerfile:2: FROM must be public\.ecr\.aws\/lambda\/python:<version>-arm64/, from);
	}
});

test('the ingest image: pip install without --require-hashes is refused, however pip is called', () => {
	for (const run of ['RUN pip install -r requirements.txt', 'RUN python -m pip install numpy', 'RUN true && pip3 install zarr']) {
		const problems = ingestImageProblems(INGEST_IMAGE.replace(/RUN pip install[^\n]*\n[^\n]*/, run));
		assert.match(problems.join('\n'), /pip install without --require-hashes/, run);
	}
});

test('the ingest image: a file with no FROM is a problem, not a pass', () => {
	assert.deepEqual(ingestImageProblems('CMD ["x"]'), ['ingest/Dockerfile: no FROM line found']);
});

test("the repo's ingest/Dockerfile passes", () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	assert.deepEqual(ingestImageProblems(readFileSync(join(root, 'ingest/Dockerfile'), 'utf8')), []);
});
