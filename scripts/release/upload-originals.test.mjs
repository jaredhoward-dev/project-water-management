// bin/upload-originals.sh against a fake `aws` first on PATH: what it does for
// a key that is absent, up with the same hash, up with another, up with none
// recorded, and when the check itself fails (an expired sign-in, 403, a
// throttle), which must never be taken for "absent"; that every upload is a
// conditional put (If-None-Match: *) and what it does when S3 answers 412
// because the key appeared after the check; and a manifest that is already
// up, with the same bytes or others. The stub records every call and keeps
// what was uploaded in a folder. Needs bash, sha256sum and stat (all on the
// CI runners). No AWS account, no network.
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
// err }); a key not listed gets S3's 404 as the real CLI reports it.
// `s3api put-object` answers from STUB_PUTS (key → { rc, err }) when the key
// is listed; else it must carry --if-none-match '*' and copies --body into
// STUB_BUCKET under its key, or answers S3's 412 when the key is there
// already, as S3 does. Anything else (`s3 cp` included) fails.
const PUT_412 = '\nAn error occurred (PreconditionFailed) when calling the PutObject operation: At least one of the pre-conditions you specified did not hold\n';
const STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(argv) + '\\n');
const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
if (argv[0] === 's3api' && argv[1] === 'head-object') {
	const heads = JSON.parse(fs.readFileSync(process.env.STUB_HEADS, 'utf8'));
	const a = heads[arg('--key')] ?? { rc: 254, err: '\\nAn error occurred (404) when calling the HeadObject operation: Not Found\\n' };
	if (a.out !== undefined) process.stdout.write(a.out + '\\n');
	if (a.err) process.stderr.write(a.err);
	process.exit(a.rc);
}
if (argv[0] === 's3api' && argv[1] === 'put-object') {
	const puts = JSON.parse(fs.readFileSync(process.env.STUB_PUTS, 'utf8'));
	const to = path.join(process.env.STUB_BUCKET, arg('--key'));
	const a = puts[arg('--key')] ?? (arg('--if-none-match') === '*' && fs.existsSync(to) ? { rc: 254, err: ${JSON.stringify(PUT_412)} } : null);
	if (a) {
		if (a.err) process.stderr.write(a.err);
		process.exit(a.rc);
	}
	if (arg('--if-none-match') !== '*') {
		process.stderr.write('stub aws: an unconditional put\\n');
		process.exit(255);
	}
	fs.mkdirSync(path.dirname(to), { recursive: true });
	fs.copyFileSync(arg('--body'), to);
	process.stdout.write('{"ETag": "stub"}\\n');
	process.exit(0);
}
process.stderr.write('stub aws: unexpected call\\n');
process.exit(255);
`;

/** Runs the script on `files` (name → content) with the stub answering `heads` and `puts`; `present` (key → content) is in the bucket before it starts. */
function run(files, heads = {}, flags = [], { puts = {}, present = {} } = {}) {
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
		writeFileSync(join(dir, 'puts.json'), JSON.stringify(puts));
		for (const [key, content] of Object.entries(present)) {
			mkdirSync(join(bucket, key, '..'), { recursive: true });
			writeFileSync(join(bucket, key), content);
		}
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
				STUB_PUTS: join(dir, 'puts.json'),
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
			uploads: calls.filter((c) => !(c[0] === 's3api' && c[1] === 'head-object')),
			file: (name) => kept[name],
			manifest: stored(MANIFEST_KEY),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const MANIFEST_KEY = 'reference/rivers/v1.0.originals.json';
const KEY_A = 'originals/rivers/v1.0/a.zip';
const KEY_B = 'originals/rivers/v1.0/b.zip';
const argOf = (call, name) => call[call.indexOf(name) + 1];
const manifestOf = (...rows) => `${JSON.stringify({ format: 'wm-table-originals/1', kind: 'rivers', originals: rows })}\n`;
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
	// Every upload is a conditional put that carries the file's hash.
	for (const [i, [key, body]] of [[KEY_A, 'abc'], [MANIFEST_KEY, r.manifest]].entries()) {
		const upload = r.uploads[i];
		assert.deepEqual(upload.slice(0, 2), ['s3api', 'put-object']);
		assert.equal(argOf(upload, '--bucket'), BUCKET);
		assert.equal(argOf(upload, '--key'), key);
		assert.equal(argOf(upload, '--metadata'), `sha256=${sha256(body)}`);
		assert.equal(argOf(upload, '--if-none-match'), '*');
	}
	assert.equal(argOf(r.uploads[1], '--content-type'), 'application/json');
	assert.equal(r.manifest, manifestOf(row(KEY_A, 'abc')));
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

test('a key that appears between the check and the upload (S3 answers 412) is not written over: the script stops, with nothing further uploaded and no manifest', () => {
	// The check saw neither key; by the time b.zip is put, someone else's is there.
	const r = run({ 'a.zip': 'abc', 'b.zip': 'defg', 'c.zip': 'hi' }, {}, [], { present: { [KEY_B]: 'someone else’s' } });
	assert.equal(r.status, 1, r.stdout);
	assert.equal(r.file('a.zip'), 'abc');
	assert.equal(r.file('b.zip'), 'someone else’s');
	assert.equal(r.file('c.zip'), null);
	assert.equal(r.manifest, null);
	assert.deepEqual(r.uploads.map((c) => argOf(c, '--key')), [KEY_A, KEY_B]);
	assert.match(r.stderr, /Stopped at originals\/rivers\/v1\.0\/b\.zip: it was not up when checked and is now, so someone else uploaded it just now\. It was not written over\. Nothing further was uploaded/);
	assert.match(r.stderr, /No manifest was written/);
	assert.doesNotMatch(r.stdout, /originals_manifest/);
	// The first upload refused: nothing went up at all.
	const first = run({ 'a.zip': 'abc', 'b.zip': 'defg' }, {}, [], { present: { [KEY_A]: 'someone else’s' } });
	assert.equal(first.status, 1);
	assert.equal(first.uploads.length, 1);
	assert.equal(first.file('b.zip'), null);
	assert.match(first.stderr, /It was not written over\. Nothing was uploaded\. No manifest was written/);
	// The CLI may name the status in place of the code.
	const numeric = run({ 'a.zip': 'abc' }, {}, [], { puts: { [KEY_A]: { rc: 254, err: '\nAn error occurred (412) when calling the PutObject operation: Precondition Failed\n' } } });
	assert.equal(numeric.status, 1);
	assert.match(numeric.stderr, /someone else uploaded it just now/);
});

test('an upload that fails for any other reason stops the script, and the CLI’s own text is not printed', () => {
	const MARK = 'AKIAEXAMPLEEXAMPLE00/not-a-real-token';
	const failures = [
		{ rc: 253, err: `\nError when retrieving token from sso: Token has expired and refresh failed ${MARK}\n`, says: /exit 253\)/ },
		{ rc: 254, err: `\nAn error occurred (AccessDenied) when calling the PutObject operation: Access Denied ${MARK}\n`, says: /exit 254, error AccessDenied\)/ },
		// A concurrent write to the same key: S3's 409, not "someone else's file is there".
		{ rc: 254, err: `\nAn error occurred (ConditionalRequestConflict) when calling the PutObject operation: ${MARK}\n`, says: /error ConditionalRequestConflict\)/ },
		// A precondition failure from another operation, or with another exit code, is not this key's.
		{ rc: 254, err: `\nAn error occurred (PreconditionFailed) when calling the GetObject operation: ${MARK}\n`, says: /exit 254\)/ },
		{ rc: 255, err: `\nAn error occurred (PreconditionFailed) when calling the PutObject operation: ${MARK}\n`, says: /exit 255, error PreconditionFailed\)/ },
		// An older CLI that doesn't know the option exits 252 with a usage error.
		{ rc: 252, err: `\naws: error: unrecognized arguments: --if-none-match ${MARK}\n`, says: /exit 252\)/ },
		{ rc: 1, err: '', says: /exit 1\)/ },
	];
	for (const { rc, err, says } of failures) {
		const r = run({ 'a.zip': 'abc', 'b.zip': 'defg', 'c.zip': 'hi' }, {}, [], { puts: { [KEY_B]: { rc, err } } });
		assert.equal(r.status, 1, r.stdout);
		assert.match(r.stderr, /Could not upload originals\/rivers\/v1\.0\/b\.zip: aws s3api put-object failed/);
		assert.match(r.stderr, says);
		assert.doesNotMatch(r.stderr, /someone else/);
		assert.equal(r.file('a.zip'), 'abc');
		assert.equal(r.file('c.zip'), null);
		assert.equal(r.manifest, null);
		assert.equal(r.uploads.length, 2);
		assert.doesNotMatch(r.stdout, /originals_manifest/);
		assert.ok(!(r.stdout + r.stderr).includes(MARK), 'the CLI’s stderr was echoed');
	}
});

test('a manifest already up with the same bytes is left alone and said so; the load’s inputs are still printed', () => {
	const same = manifestOf(row(KEY_A, 'abc'));
	const heads = { [KEY_A]: { rc: 0, out: sha256('abc') }, [MANIFEST_KEY]: { rc: 0, out: sha256(same) } };
	const r = run({ 'a.zip': 'abc' }, heads, [], { present: { [MANIFEST_KEY]: same } });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.uploads, []);
	assert.match(r.stdout, new RegExp(`already up, unchanged +${sha256(same)} +${MANIFEST_KEY.replaceAll('.', '\\.')}`));
	assert.ok(r.stdout.includes(`-f originals_manifest_sha256=${sha256(same)}\n`));
});

test('a manifest already up with other bytes, or with no hash recorded, is refused before any file goes up: a new version label', () => {
	const old = manifestOf(row(KEY_A, 'abc'));
	for (const [out, says] of [[sha256(old), `with SHA-256 ${sha256(old)}, not `], ['None', 'with no SHA-256 recorded']]) {
		// The old delivery's a.zip is up; this run adds b.zip, which would change the manifest.
		const heads = { [KEY_A]: { rc: 0, out: sha256('abc') }, [MANIFEST_KEY]: { rc: 0, out } };
		const r = run({ 'a.zip': 'abc', 'b.zip': 'defg' }, heads, [], { present: { [MANIFEST_KEY]: old } });
		assert.equal(r.status, 1, r.stdout);
		assert.deepEqual(r.uploads, []);
		assert.equal(r.file('b.zip'), null);
		assert.equal(r.manifest, old);
		assert.ok(r.stderr.includes(`Refusing ${MANIFEST_KEY}: a manifest is already up for rivers v1.0 ${says}`), r.stderr);
		assert.match(r.stderr, /Nothing was uploaded/);
		assert.match(r.stderr, /A load may already have been approved against that manifest's hash, so it is never replaced: upload these files under a new version label/);
		assert.doesNotMatch(r.stdout, /originals_manifest/);
	}
});

test('a manifest that appears between the check and its upload (412) is not written over', () => {
	const r = run({ 'a.zip': 'abc' }, {}, [], { present: { [MANIFEST_KEY]: 'someone else’s manifest' } });
	assert.equal(r.status, 1, r.stdout);
	assert.equal(r.file('a.zip'), 'abc');
	assert.equal(r.manifest, 'someone else’s manifest');
	assert.match(r.stderr, /Stopped at reference\/rivers\/v1\.0\.originals\.json: no manifest was up when checked and one is now/);
	assert.doesNotMatch(r.stdout, /originals_manifest/);
});

test('a check of the manifest’s key that fails stops the script with nothing uploaded', () => {
	const r = run({ 'a.zip': 'abc' }, { [MANIFEST_KEY]: { rc: 254, err: '\nAn error occurred (403) when calling the HeadObject operation: Forbidden\n' } });
	refusedWithNothingUploaded(r);
	assert.match(r.stderr, /Could not check whether reference\/rivers\/v1\.0\.originals\.json is already up/);
});

test('--dry-run calls aws not at all and prints the manifest', () => {
	const r = run({ 'a.zip': 'abc' }, {}, ['--dry-run']);
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.calls, []);
	assert.equal(r.manifest, null);
	const line = r.stdout.split('\n').find((l) => l.startsWith('{'));
	assert.deepEqual(JSON.parse(line).originals, [row(KEY_A, 'abc')]);
});
