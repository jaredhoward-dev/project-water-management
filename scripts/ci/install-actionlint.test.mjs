// install-actionlint.sh against a fake `curl` (and a no-op `sleep`) on PATH:
// the release tarball is a small one built here, hashed by the real
// sha256sum and unpacked by the real tar, so the hash check under test is
// the one CI runs. Needs bash, tar and sha256sum. No network.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const script = join(new URL('.', import.meta.url).pathname, 'install-actionlint.sh');
const VERSION = '9.8.7';
const URL_WANTED = `https://github.com/rhysd/actionlint/releases/download/v${VERSION}/actionlint_${VERSION}_linux_amd64.tar.gz`;

/**
 * A sandbox: a release tarball (an `actionlint` that prints `reports`, beside
 * the docs upstream ships), a pin naming `hash` (default: the tarball's own),
 * and a fake curl that fails its first `failures` calls, then serves it.
 */
function sandbox({ failures = 0, hash, reports = VERSION, pinLines, withBinary = true } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'install-actionlint-'));
	const release = join(dir, 'release');
	mkdirSync(join(release, 'docs'), { recursive: true });
	writeFileSync(join(release, 'README.md'), 'not the binary\n');
	writeFileSync(join(release, 'docs', 'usage.md'), 'not the binary\n');
	if (withBinary) {
		writeFileSync(join(release, 'actionlint'), `#!/usr/bin/env bash\necho "${reports}"\necho "installed by downloading from release page"\n`);
		chmodSync(join(release, 'actionlint'), 0o755);
	}
	const tarball = join(dir, 'served.tar.gz');
	execFileSync('tar', ['-czf', tarball, '-C', release, ...readdirSync(release)]);
	const real = execFileSync('sha256sum', [tarball], { encoding: 'utf8' }).split(' ')[0];

	const bin = join(dir, 'bin');
	mkdirSync(bin);
	// Logs each call's arguments, fails while the counter is below FAKE_FAILURES, then copies the tarball to --output.
	writeFileSync(
		join(bin, 'curl'),
		`#!/usr/bin/env bash
echo "$*" >> "${dir}/curl.log"
n=$(wc -l < "${dir}/curl.log")
if [ "$n" -le ${failures} ]; then echo "curl: (22) The requested URL returned error: 503" >&2; exit 22; fi
out=""
while [ $# -gt 0 ]; do if [ "$1" = "--output" ]; then out=$2; fi; shift; done
cp "${tarball}" "$out"
`
	);
	writeFileSync(join(bin, 'sleep'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/sleep.log"\n`);
	chmodSync(join(bin, 'curl'), 0o755);
	chmodSync(join(bin, 'sleep'), 0o755);

	const pinFile = join(dir, 'actionlint.pin');
	writeFileSync(pinFile, (pinLines ?? ['# a comment', `version=${VERSION}`, `sha256=${hash ?? real}`]).join('\n') + '\n');
	const dest = join(dir, 'dest');
	const run = () => spawnSync('bash', [script, dest], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ACTIONLINT_PIN_FILE: pinFile } });
	const log = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n') : []);
	return { run, dest, real, curls: () => log('curl.log'), sleeps: () => log('sleep.log') };
}

test('a good hash installs only the binary, from the pinned release URL, in one download', () => {
	const s = sandbox();
	const r = s.run();
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /actionlint 9\.8\.7 installed in .* \(SHA-256 verified\)/);
	assert.deepEqual(readdirSync(s.dest), ['actionlint']);
	assert.equal(s.curls().length, 1);
	assert.ok(s.curls()[0].endsWith(URL_WANTED), s.curls()[0]);
	assert.match(s.curls()[0], /--fail .*--proto =https /);
	assert.deepEqual(s.sleeps(), []);
});

test('a bad hash fails at once, names both hashes, installs nothing and is never retried', () => {
	const pinned = 'f'.repeat(64);
	const s = sandbox({ hash: pinned });
	const r = s.run();
	assert.equal(r.status, 3);
	assert.match(r.stderr, new RegExp(`::error::install-actionlint: actionlint_9\\.8\\.7_linux_amd64\\.tar\\.gz has SHA-256 ${s.real}, not the ${pinned} pinned`));
	assert.match(r.stderr, /Not retried/);
	assert.equal(s.curls().length, 1);
	assert.deepEqual(s.sleeps(), []);
	assert.equal(existsSync(join(s.dest, 'actionlint')), false);
});

test('a download that fails twice then succeeds installs, after two waits', () => {
	const s = sandbox({ failures: 2 });
	const r = s.run();
	assert.equal(r.status, 0, r.stderr);
	assert.equal(s.curls().length, 3);
	assert.deepEqual(s.sleeps(), ['5', '10']);
	assert.match(r.stderr, /::warning::install-actionlint: download attempt 1 of 3 failed/);
	assert.match(r.stderr, /::warning::install-actionlint: download attempt 2 of 3 failed/);
	assert.deepEqual(readdirSync(s.dest), ['actionlint']);
});

test('a download that keeps failing stops after three attempts and says it is not about the workflows', () => {
	const s = sandbox({ failures: 99 });
	const r = s.run();
	assert.equal(r.status, 1);
	assert.equal(s.curls().length, 3);
	assert.deepEqual(s.sleeps(), ['5', '10']);
	assert.match(r.stderr, /::error::install-actionlint: https:\/\/github\.com\/rhysd\/actionlint\/releases\/download\/v9\.8\.7\/\S+ could not be downloaded in 3 attempts/);
	assert.equal(existsSync(s.dest), false);
});

test('a malformed pin fails before any download', () => {
	for (const pinLines of [['version=9.8.7'], ['version=v9.8.7', `sha256=${'a'.repeat(64)}`], ['version=9.8.7', 'sha256=abc'], ['version=9.8.7', `sha256=${'A'.repeat(64)}`]]) {
		const s = sandbox({ pinLines });
		const r = s.run();
		assert.equal(r.status, 2, pinLines.join(' | '));
		assert.match(r.stderr, /needs one version=X\.Y\.Z line and one sha256=/);
		assert.deepEqual(s.curls(), []);
	}
});

test('a verified tarball with no binary, or a binary of another version, fails', () => {
	const none = sandbox({ withBinary: false }).run();
	assert.equal(none.status, 3);
	assert.match(none.stderr, /holds no actionlint binary/);
	const other = sandbox({ reports: '9.8.6' }).run();
	assert.equal(other.status, 3);
	assert.match(other.stderr, /reports version 9\.8\.6, not the pinned 9\.8\.7/);
});
