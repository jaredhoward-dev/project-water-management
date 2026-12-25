// check_actionlint_pin.mjs: the actionlint pin is a whole version + hash
// pair, and no workflow installs actionlint any way but the install script.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { INSTALL_SCRIPT, PIN_FILE, parsePin, pinFileProblems, workflowInstallProblems } from './check_actionlint_pin.mjs';

const HASH = 'ab12'.repeat(16);
const pin = (...lines) => ['# a comment', '', ...lines, ''].join('\n');
const ci = (...steps) => ({ where: '.github/workflows/ci.yml', text: ['jobs:', '  workflow-lint:', '    steps:', ...steps].join('\n') });
const INSTALL = `      - run: ${INSTALL_SCRIPT} "$RUNNER_TEMP/actionlint"`;

test('a version and its hash pass (positive control)', () => {
	assert.deepEqual(pinFileProblems(pin('version=1.7.12', `sha256=${HASH}`)), []);
});

test('a missing version or hash fails: the pin is both', () => {
	assert.match(pinFileProblems(pin('version=1.7.12')).join('\n'), /no sha256= line/);
	assert.match(pinFileProblems(pin(`sha256=${HASH}`)).join('\n'), /no version= line/);
	assert.equal(pinFileProblems('').length, 2);
});

test('a version that is not an exact X.Y.Z fails', () => {
	for (const bad of ['v1.7.12', '1.7', '^1.7.12', 'latest', '1.7.12 ', '']) {
		const problems = pinFileProblems(pin(`version=${bad}`, `sha256=${HASH}`));
		assert.equal(problems.length, 1, bad);
		assert.match(problems[0], /version=.* is not an exact X\.Y\.Z release/);
	}
});

test('a hash that is not 64 lower-case hex digits fails', () => {
	for (const bad of [HASH.slice(1), HASH + 'a', HASH.toUpperCase(), `sha256:${HASH}`, 'g'.repeat(64), '']) {
		const problems = pinFileProblems(pin('version=1.7.12', `sha256=${bad}`));
		assert.equal(problems.length, 1, bad);
		assert.match(problems[0], /sha256=.* is not 64 lower-case hex digits/);
	}
});

test('a second version or hash line, an unknown key or a stray line fails', () => {
	assert.match(pinFileProblems(pin('version=1.7.12', 'version=1.7.13', `sha256=${HASH}`)).join('\n'), /2 version= lines/);
	assert.match(pinFileProblems(pin('version=1.7.12', `sha256=${HASH}`, `sha256=${HASH}`)).join('\n'), /2 sha256= lines/);
	assert.match(pinFileProblems(pin('version=1.7.12', `sha256=${HASH}`, `arm64_sha256=${HASH}`)).join('\n'), /unknown key arm64_sha256=/);
	assert.match(pinFileProblems(pin('version = 1.7.12', `sha256=${HASH}`)).join('\n'), /actionlint\.pin:3: not a comment or a key=value line/);
});

test('ci.yml installing through the script passes (positive control)', () => {
	assert.deepEqual(workflowInstallProblems([ci(INSTALL)]), []);
});

test('ci.yml without the script fails; a comment naming it is not a use', () => {
	assert.match(workflowInstallProblems([ci('      - run: actionlint')]).join('\n'), /no longer installs actionlint through/);
	assert.equal(workflowInstallProblems([ci(`      # ${INSTALL_SCRIPT}`)]).length, 1);
});

test('any other install fails on its line, in any workflow', () => {
	const others = [
		'go install github.com/rhysd/actionlint/cmd/actionlint@v1.7.12',
		'go run github.com/rhysd/actionlint/cmd/actionlint@latest',
		'bash <(curl https://raw.githubusercontent.com/rhysd/actionlint/main/scripts/download-actionlint.bash)',
		'docker run --rm rhysd/actionlint:1.7.12 -color'
	];
	for (const run of others) {
		const problems = workflowInstallProblems([ci(INSTALL), { where: '.github/workflows/other.yml', text: `jobs:\n  a:\n    steps:\n      - run: ${run}` }]);
		assert.equal(problems.length, 1, run);
		assert.match(problems[0], /^\.github\/workflows\/other\.yml:4: /);
	}
	const action = workflowInstallProblems([ci(INSTALL, '      - uses: raven-actions/actionlint@0123456789012345678901234567890123456789')]);
	assert.equal(action.length, 1);
	assert.match(action[0], /ci\.yml:5: installs actionlint through an action/);
});

test('a comment that mentions go install or the image is not an install', () => {
	assert.deepEqual(workflowInstallProblems([ci('      # not: go install github.com/rhysd/actionlint/cmd/actionlint@v1.7.12', '      # nor rhysd/actionlint:latest', INSTALL)]), []);
});

test("the repo's pin is whole and its workflows install actionlint only through the script", () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const text = readFileSync(join(root, PIN_FILE), 'utf8');
	assert.deepEqual(pinFileProblems(text), []);
	assert.equal(parsePin(text).values.version.length, 1);
	const dir = join(root, '.github', 'workflows');
	const workflows = readdirSync(dir)
		.filter((f) => /\.ya?ml$/.test(f))
		.map((f) => ({ where: `.github/workflows/${f}`, text: readFileSync(join(dir, f), 'utf8') }));
	assert.deepEqual(workflowInstallProblems(workflows), []);
});
