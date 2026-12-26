// bin/upload-originals.sh against a fake `aws` first on PATH: what it does for
// a key that is absent, up with the same hash, up with another, up with none
// recorded, and when the check itself fails (an expired sign-in, 403, a
// throttle), which must never be taken for "absent". The stub records every
// call and keeps what was uploaded in a folder. Needs bash, sha256sum and
// stat (all on the CI runners). No AWS account, no network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bin/upload-originals.sh', import.meta.url));
const BUCKET = 'water-management-reference-test';
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

// The fake CLI. `s3api head-object` answers from STUB_HEADS (key → { rc, out,
// err }); a key not listed gets S3's 404 as the real CLI reports it. `s3 cp`
// copies the file into STUB_BUCKET under its key. Anything else fails.
const STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(argv) + '\\n');
const arg = (name) => argv[argv.indexOf(name) + 1];
if (argv[0] === 's3api' && argv[1] === 'head-object') {
	const heads = JSON.parse(fs.readFileSync(process.env.STUB_HEADS, 'utf8'));
	const a = heads[arg('--key')] ?? { rc: 254, err: '\\nAn error occurred (404) when calling the HeadObject operation: Not Found\\n' };
	if (a.out !== undefined) process.stdout.write(a.out + '\\n');
	if (a.err) process.stderr.write(a.err);
	process.exit(a.rc);
}
if (argv[0] === 's3' && argv[1] === 'cp') {
	const [src, dest] = argv.slice(2).filter((x, i, all) => !x.startsWith('--') && !['--metadata', '--content-type'].includes(all[i - 1]));
	const to = path.join(process.env.STUB_BUCKET, dest.replace(/^s3:\\/\\/[^/]+\\//, ''));
	fs.mkdirSync(path.dirname(to), { recursive: true });
	fs.copyFileSync(src, to);
	process.exit(0);
}
process.stderr.write('stub aws: unexpected call\\n');
process.exit(255);
`;

/** Runs the script on `files` (name → content) with the stub answering `heads`. */
function run(files, heads = {}, flags = []) {
	const dir = mkdtempSync(join(tmpdir(), 'upload-originals-'));
	try {
		const bin = join(dir, 'bin');
		const bucket = join(dir, 'bucket');
		const log = join(dir, 'calls.log');
		mkdirSync(bin);
		mkdirSync(bucket);
		writeFileSync(join(bin, 'aws'), STUB);
		chmodSync(join(bin, 'aws'), 0o755);
		writeFileSync(log, '');
		writeFileSync(join(dir, 'heads.json'), JSON.stringify(heads));
		const paths = Object.entries(files).map(([name, content]) => {
			writeFileSync(join(dir, name), content);
			return join(dir, name);
		});
		const r = spawnSync('bash', [script, ...flags, 'rivers', 'v1.0', ...paths], {
			env: {
				PATH: `${bin}${delimiter}${process.env.PATH}`,
				REFERENCE_BUCKET: BUCKET,
				STUB_LOG: log,
				STUB_HEADS: join(dir, 'heads.json'),
				STUB_BUCKET: bucket,
			},
			encoding: 'utf8',
		});
		const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
		// Read now: the folder is gone once this returns.
		const stored = (key) => (existsSync(join(bucket, key)) ? readFileSync(join(bucket, key), 'utf8') : null);
		const kept = Object.fromEntries(Object.keys(files).map((name) => [name, stored(`originals/rivers/v1.0/${name}`)]));
		return {
			status: r.status,
			stdout: r.stdout,
			stderr: r.stderr,
			calls,
			uploads: calls.filter((c) => c[0] === 's3' && c[1] === 'cp'),
			file: (name) => kept[name],
			manifest: stored('reference/rivers/v1.0.originals.json'),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const KEY_A = 'originals/rivers/v1.0/a.zip';
const KEY_B = 'originals/rivers/v1.0/b.zip';
const row = (key, content) => ({ key, sha256: sha256(content), bytes: Buffer.byteLength(content) });

function refusedWithNothingUploaded(r) {
	assert.notEqual(r.status, 0, r.stdout);
	assert.deepEqual(r.uploads, []);
	assert.equal(r.manifest, null);
	assert.match(r.stderr, /Nothing was uploaded/);
	assert.doesNotMatch(r.stdout, /originals_manifest/);
}

test('a key that is absent (S3 answers 404): the file goes up with its hash, then the manifest', () => {
	const r = run({ 'a.zip': 'abc' });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.file('a.zip'), 'abc');
	const upload = r.uploads[0];
	assert.equal(upload.at(-2), '--metadata');
	assert.equal(upload.at(-1), `sha256=${sha256('abc')}`);
	assert.ok(upload.includes(`s3://${BUCKET}/${KEY_A}`));
	assert.deepEqual(JSON.parse(r.manifest), { format: 'wm-table-originals/1', kind: 'rivers', originals: [row(KEY_A, 'abc')] });
	assert.equal(r.uploads.length, 2);
	assert.ok(r.stdout.includes(`-f originals_manifest_sha256=${sha256(r.manifest)}\n`));
});

test('a key already up with the same hash is not uploaded again and is still in the manifest', () => {
	const r = run({ 'a.zip': 'abc', 'b.zip': 'defg' }, { [KEY_A]: { rc: 0, out: sha256('abc') } });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.file('a.zip'), null);
	assert.equal(r.file('b.zip'), 'defg');
	assert.match(r.stdout, new RegExp(`already up +${sha256('abc')} +${KEY_A}`));
	assert.deepEqual(JSON.parse(r.manifest).originals, [row(KEY_A, 'abc'), row(KEY_B, 'defg')]);
});

test('a key already up with another hash is refused, with nothing uploaded and no manifest', () => {
	const other = sha256('something else');
	const r = run({ 'a.zip': 'abc' }, { [KEY_A]: { rc: 0, out: other } });
	refusedWithNothingUploaded(r);
	assert.ok(r.stderr.includes(`already up with SHA-256 ${other}, not ${sha256('abc')}`));
});

test('a key already up with no hash recorded (the CLI prints None) is refused', () => {
	const r = run({ 'a.zip': 'abc' }, { [KEY_A]: { rc: 0, out: 'None' } });
	refusedWithNothingUploaded(r);
	assert.match(r.stderr, /no SHA-256 recorded/);
});

test('a recorded hash that is not a SHA-256, or an empty answer, is refused, never taken for absent', () => {
	for (const out of ['', 'abc123', `${sha256('abc')} extra`]) {
		refusedWithNothingUploaded(run({ 'a.zip': 'abc' }, { [KEY_A]: { rc: 0, out } }));
	}
});

test('a later file that is refused leaves the earlier ones unuploaded too', () => {
	const r = run({ 'a.zip': 'abc', 'b.zip': 'defg' }, { [KEY_B]: { rc: 0, out: sha256('not defg') } });
	refusedWithNothingUploaded(r);
	assert.equal(r.file('a.zip'), null);
});

test('a check that fails for any reason but 404 stops the script, and the CLI’s own text is not printed', () => {
	const MARK = 'AKIAEXAMPLEEXAMPLE00/not-a-real-token';
	const failures = [
		// An expired SSO session: the CLI exits 253 before any request.
		{ rc: 253, err: `\nError when retrieving token from sso: Token has expired and refresh failed ${MARK}\n`, says: /exit 253\)/ },
		{ rc: 254, err: `\nAn error occurred (403) when calling the HeadObject operation: Forbidden ${MARK}\n`, says: /exit 254, error 403\)/ },
		{ rc: 254, err: `\nAn error occurred (ExpiredToken) when calling the HeadObject operation: The provided token has expired. ${MARK}\n`, says: /error ExpiredToken\)/ },
		{ rc: 254, err: `\nAn error occurred (SlowDown) when calling the HeadObject operation (reached max retries: 2): Please reduce your request rate. ${MARK}\n`, says: /error SlowDown\)/ },
		// A 404 from some other operation, or with another exit code, is not this key's absence.
		{ rc: 254, err: `\nAn error occurred (404) when calling the GetRoleCredentials operation: Not Found ${MARK}\n`, says: /exit 254\)/ },
		{ rc: 255, err: `\nAn error occurred (404) when calling the HeadObject operation: Not Found ${MARK}\n`, says: /exit 255, error 404\)/ },
		{ rc: 255, err: `\nCould not connect to the endpoint URL ${MARK}\n`, says: /exit 255\)/ },
		{ rc: 1, err: '', says: /exit 1\)/ },
	];
	for (const { rc, err, says } of failures) {
		const r = run({ 'a.zip': 'abc', 'b.zip': 'defg' }, { [KEY_B]: { rc, err } });
		refusedWithNothingUploaded(r);
		assert.match(r.stderr, /Could not check whether originals\/rivers\/v1\.0\/b\.zip is already up/);
		assert.match(r.stderr, says);
		assert.ok(!(r.stdout + r.stderr).includes(MARK), 'the CLI’s stderr was echoed');
		assert.ok(!(r.stdout + r.stderr).includes('Token has expired'), 'the CLI’s stderr was echoed');
	}
});

test('--dry-run calls aws not at all and prints the manifest', () => {
	const r = run({ 'a.zip': 'abc' }, {}, ['--dry-run']);
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.calls, []);
	assert.equal(r.manifest, null);
	const line = r.stdout.split('\n').find((l) => l.startsWith('{'));
	assert.deepEqual(JSON.parse(line).originals, [row(KEY_A, 'abc')]);
});
