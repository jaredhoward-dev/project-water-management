// Tests for the renderer deps image's pin and inputs hash (issue #987).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildArg, depsStages, DOCKERFILE, exportStageProblems, IMAGE, inputsHash, PIN_FILE, pinFileProblems, pinText } from './renderer_deps_image.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const BASE = 'mcr.microsoft.com/playwright:v1.66.1-noble@sha256:' + 'b'.repeat(64);

const DOCKER = `# header
FROM ${BASE} AS deps
# why
ARG APT_SNAPSHOT=20261222T000000Z
RUN apt-get update --snapshot "$APT_SNAPSHOT"
RUN npm ci

FROM scratch AS deps-export
COPY --from=deps /deps/node_modules/a /deps/node_modules/a
COPY --from=deps /deps/node_modules/b /deps/node_modules/b

FROM ${BASE}
COPY --from=deps /deps/node_modules/a ./node_modules/a
COPY --from=deps /deps/node_modules/b ./node_modules/b
COPY dist/x.mjs ./x.mjs
USER pwuser
`;
const files = (over = {}) => ({ dockerfile: DOCKER, packageJson: '{"a":1}', packageLock: '{"lock":1}', ...over });
const unset = JSON.stringify({ image: IMAGE, inputs: null, digest: null });

test('the deps stages run from the first FROM to the final stage, comments dropped', () => {
	const stages = depsStages(DOCKER);
	assert.equal(stages[0], `FROM ${BASE} AS deps`);
	assert.equal(stages.at(-1), 'COPY --from=deps /deps/node_modules/b /deps/node_modules/b');
	assert.ok(!stages.some((l) => l.startsWith('#')));
	assert.throws(() => depsStages('FROM scratch\n'), /found 1 FROM/);
});

test('the inputs hash moves with every input and with nothing else', () => {
	const hash = inputsHash(files());
	assert.match(hash, /^[0-9a-f]{24}$/);
	assert.equal(inputsHash(files({ dockerfile: DOCKER.replace('# why', '# reworded\n\n# twice') })), hash);
	// The final stage is not an input: the published image doesn't hold it.
	assert.equal(inputsHash(files({ dockerfile: DOCKER.replace('USER pwuser', 'USER root') })), hash);
	assert.notEqual(inputsHash(files({ dockerfile: DOCKER.replace('20261222', '20270101') })), hash);
	assert.notEqual(inputsHash(files({ dockerfile: DOCKER.replace('b'.repeat(64) + ' AS deps', 'c'.repeat(64) + ' AS deps') })), hash);
	assert.notEqual(inputsHash(files({ packageJson: '{"a":2}' })), hash);
	assert.notEqual(inputsHash(files({ packageLock: '{"lock":2}' })), hash);
	// Bytes moved from one input to the next are a different set of inputs.
	assert.notEqual(inputsHash(files({ packageJson: '{"a":1}{', packageLock: '"lock":1}' })), hash);
});

test('a pin is unset, or this image with a hash and a digest', () => {
	assert.deepEqual(pinFileProblems(unset), []);
	assert.deepEqual(pinFileProblems(pinText('0'.repeat(24), DIGEST)), []);
	assert.match(pinFileProblems('{').join('\n'), /not JSON/);
	assert.match(pinFileProblems('[]').join('\n'), /expected an object/);
	assert.match(pinFileProblems(JSON.stringify({ image: 'ghcr.io/someone/else', inputs: null, digest: null })).join('\n'), /image must be ghcr\.io\/jaredhoward-dev/);
	assert.match(pinFileProblems(JSON.stringify({ image: IMAGE, inputs: '0'.repeat(24), digest: null })).join('\n'), /digest must be sha256/);
	assert.match(pinFileProblems(JSON.stringify({ image: IMAGE, inputs: null, digest: DIGEST })).join('\n'), /inputs must be the 24-hex/);
	assert.match(pinFileProblems(JSON.stringify({ image: IMAGE, inputs: '0'.repeat(24), digest: 'in-' + '0'.repeat(24) })).join('\n'), /a tag alone can be moved/);
	assert.match(pinFileProblems(JSON.stringify({ image: IMAGE, inputs: null, digest: null, tag: 'latest' })).join('\n'), /unknown key\(s\) tag/);
	assert.throws(() => pinText('0'.repeat(24), 'latest'), /expected sha256/);
});

test('a build uses the pinned image only for the inputs it was built from', () => {
	const inputs = inputsHash(files());
	assert.equal(buildArg(unset, inputs).arg, null);
	assert.match(buildArg(unset, inputs).note, /pins no image yet/);
	assert.equal(buildArg(pinText(inputs, DIGEST), inputs).arg, `--build-context=deps=docker-image://${IMAGE}@${DIGEST}`);
	const behind = buildArg(pinText('f'.repeat(24), DIGEST), inputs);
	assert.equal(behind.arg, null);
	assert.match(behind.note, new RegExp(`inputs are now ${inputs}`));
	assert.throws(() => buildArg('{"image":"x","inputs":null,"digest":null}', inputs), /image must be/);
});

test('the export stage is scratch, copies paths unchanged, and covers the final stage', () => {
	assert.deepEqual(exportStageProblems(DOCKER), []);
	assert.match(exportStageProblems(DOCKER.replace(/FROM scratch AS deps-export[\s\S]*?\n\n/, '')).join('\n'), /no `FROM scratch AS deps-export` stage/);
	assert.match(exportStageProblems(DOCKER.replace('FROM scratch AS deps-export', `FROM ${BASE} AS deps-export`)).join('\n'), /must be FROM scratch/);
	assert.match(exportStageProblems(DOCKER.replace('/deps/node_modules/a /deps/node_modules/a', '/deps/node_modules/a /a')).join('\n'), /takes only `COPY --from=deps <path> <the same path>`/);
	assert.match(exportStageProblems(DOCKER.replace('COPY --from=deps /deps/node_modules/b /deps/node_modules/b\n', 'RUN true\n')).join('\n'), /not `RUN true`/);
	assert.match(
		exportStageProblems(DOCKER.replace('COPY dist/x.mjs', 'COPY --from=deps /deps/node_modules/c ./node_modules/c\nCOPY dist/x.mjs')).join('\n'),
		/copies \/deps\/node_modules\/c from deps, which the deps-export stage doesn't carry/
	);
	assert.match(exportStageProblems(DOCKER.replace('COPY dist/x.mjs', 'COPY --from=other /x ./x\nCOPY dist/x.mjs')).join('\n'), /copies from other/);
	assert.match(exportStageProblems(DOCKER.slice(0, DOCKER.lastIndexOf('FROM '))).join('\n'), /is the last one/);
});

test("the repo's Dockerfile and pin file pass", () => {
	const read = (path) => readFileSync(join(root, path), 'utf8');
	assert.deepEqual(exportStageProblems(read(DOCKERFILE)), []);
	assert.deepEqual(pinFileProblems(read(PIN_FILE)), []);
	assert.doesNotThrow(() => depsStages(read(DOCKERFILE)));
});
