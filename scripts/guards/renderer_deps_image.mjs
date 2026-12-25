#!/usr/bin/env node
// The report renderer image's prebuilt deps image (issue #987).
//
// backend/renderer.Dockerfile's `deps` stage installs build tools from
// snapshot.ubuntu.com and runs `npm ci`, only to hand three packages to the
// final stage. That server answers 5xx for long stretches, and it blocked a
// release and several PRs over an image CI had already built. So the stage's
// output is published once, as its own small image (the Dockerfile's
// `deps-export` target), by .github/workflows/renderer-deps.yml on `main`,
// and backend/renderer-deps/image.json pins it by digest together with the
// hash of the inputs it was built from. A build whose inputs still hash to
// the pin passes `--build-context deps=docker-image://<image>@<digest>`,
// which replaces the `deps` stage; any other build runs the stage itself.
//
//   inputs      print the current inputs hash (the image's tag is in-<hash>).
//   build-arg   print the one `docker buildx build` argument that uses the
//               pinned image, or nothing when the pin is absent or behind
//               (stderr says which; a `::warning::` under GitHub Actions).
//   pin <sha256:…>  write the pin for the current inputs. Run it on a branch
//               after renderer-deps.yml published that digest for this hash
//               (the `renderer-deps-pin` issue it opens gives the exact
//               command; scripts/ci/renderer_deps_pin_issue.mjs).
//
// check:pins (check_playwright_pins.mjs) calls pinFileProblems and
// exportStageProblems; the tests are renderer_deps_image.test.mjs.
// Dependency-free: the root package has no dependencies.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOCKERFILE = 'backend/renderer.Dockerfile';
export const PACKAGE_JSON = 'backend/renderer-deps/package.json';
export const PACKAGE_LOCK = 'backend/renderer-deps/package-lock.json';
export const PIN_FILE = 'backend/renderer-deps/image.json';
/** The one registry path the pin may name: this repo's own GHCR package. */
export const IMAGE = 'ghcr.io/jaredhoward-dev/project-water-management/renderer-deps';
export const EXPORT_STAGE = 'deps-export';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const INPUTS = /^[0-9a-f]{24}$/;

/** The Dockerfile's lines that are instructions: trimmed, no comments or blanks. */
function instructionLines(dockerfile) {
	return dockerfile
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l !== '' && !l.startsWith('#'));
}

/**
 * The part of the Dockerfile that decides the deps image: every instruction
 * from the first FROM up to the final stage's FROM (the `deps` stage and the
 * export stage), comments and blank lines dropped so that rewording a comment
 * doesn't ask for a new image. Throws when the file has fewer than two stages.
 */
export function depsStages(dockerfile) {
	const lines = instructionLines(dockerfile);
	const froms = lines.flatMap((l, i) => (/^FROM\s/i.test(l) ? [i] : []));
	if (froms.length < 2) throw new Error(`${DOCKERFILE}: expected the deps stages and a final stage, found ${froms.length} FROM line(s)`);
	return lines.slice(froms[0], froms[froms.length - 1]);
}

/**
 * The inputs hash: 24 hex digits over the deps stages and renderer-deps'
 * package.json and lockfile, each length-prefixed so no two inputs can be
 * confused by moving bytes between them.
 */
export function inputsHash({ dockerfile, packageJson, packageLock }) {
	const hash = createHash('sha256');
	for (const part of [depsStages(dockerfile).join('\n'), packageJson, packageLock]) {
		hash.update(`${Buffer.byteLength(part)}\n`);
		hash.update(part);
	}
	return hash.digest('hex').slice(0, 24);
}

/**
 * What is wrong with the pin file's text: one line each, empty when it is
 * either unset (inputs and digest both null: every build runs the deps
 * stage) or names this repo's image, a 24-hex inputs hash and a sha256 digest.
 */
export function pinFileProblems(text, file = PIN_FILE) {
	let pin;
	try {
		pin = JSON.parse(text);
	} catch (err) {
		return [`${file}: not JSON (${err.message})`];
	}
	if (pin === null || typeof pin !== 'object' || Array.isArray(pin)) return [`${file}: expected an object with image, inputs and digest`];
	const problems = [];
	const extra = Object.keys(pin).filter((k) => !['image', 'inputs', 'digest'].includes(k));
	if (extra.length) problems.push(`${file}: unknown key(s) ${extra.join(', ')}`);
	if (pin.image !== IMAGE) problems.push(`${file}: image must be ${IMAGE} (the package only .github/workflows/renderer-deps.yml pushes), not ${JSON.stringify(pin.image)}`);
	if (pin.inputs === null && pin.digest === null) return problems;
	if (typeof pin.inputs !== 'string' || !INPUTS.test(pin.inputs)) problems.push(`${file}: inputs must be the 24-hex inputs hash, or null with digest`);
	if (typeof pin.digest !== 'string' || !DIGEST.test(pin.digest)) problems.push(`${file}: digest must be sha256:<64 hex>, or null with inputs; a tag alone can be moved`);
	return problems;
}

/**
 * What is wrong with the Dockerfile's export stage: it must exist, start from
 * scratch, and hold nothing but `COPY --from=deps <path> <same path>`, and
 * the final stage must copy from `deps` only paths the export stage carries
 * (so a build on the published image finds everything it copies).
 */
export function exportStageProblems(dockerfile, file = DOCKERFILE) {
	const lines = instructionLines(dockerfile);
	const froms = lines.flatMap((l, i) => (/^FROM\s/i.test(l) ? [i] : []));
	const at = froms.find((i) => new RegExp(`\\sAS\\s+${EXPORT_STAGE}$`, 'i').test(lines[i]));
	if (at === undefined) return [`${file}: no \`FROM scratch AS ${EXPORT_STAGE}\` stage; renderer-deps.yml builds that target`];
	const problems = [];
	if (!/^FROM\s+scratch\s+AS\s/i.test(lines[at])) problems.push(`${file}: the ${EXPORT_STAGE} stage must be FROM scratch, so the published image holds only what it copies`);
	const end = froms.find((i) => i > at) ?? lines.length;
	const exported = new Set();
	for (const l of lines.slice(at + 1, end)) {
		const m = l.match(/^COPY\s+--from=deps\s+(\S+)\s+(\S+)$/i);
		if (!m || m[1] !== m[2]) problems.push(`${file}: the ${EXPORT_STAGE} stage takes only \`COPY --from=deps <path> <the same path>\`, not \`${l}\``);
		else exported.add(m[1]);
	}
	if (!exported.size) problems.push(`${file}: the ${EXPORT_STAGE} stage copies nothing`);
	const last = froms[froms.length - 1];
	if (last === at) problems.push(`${file}: the ${EXPORT_STAGE} stage is the last one; the final image's stage must follow it`);
	else {
		for (const l of lines.slice(last + 1)) {
			const m = l.match(/^COPY\s+--from=(\S+)\s+(\S+)\s/i);
			if (!m) continue;
			if (m[1] !== 'deps') problems.push(`${file}: the final stage copies from ${m[1]}; it may copy only from deps, which the published image stands in for`);
			else if (!exported.has(m[2])) problems.push(`${file}: the final stage copies ${m[2]} from deps, which the ${EXPORT_STAGE} stage doesn't carry; a build on the published image would fail`);
		}
	}
	return problems;
}

/**
 * How a build gets its deps: { arg, note }. `arg` is the buildx argument when
 * the pin is set and was built from these inputs, else null (build the deps
 * stage). Throws on a malformed pin: a build never guesses.
 */
export function buildArg(pinText, inputs) {
	const problems = pinFileProblems(pinText);
	if (problems.length) throw new Error(problems.join('\n'));
	const pin = JSON.parse(pinText);
	if (pin.inputs === null) return { arg: null, note: `${PIN_FILE} pins no image yet: building the deps stage from snapshot.ubuntu.com and the npm registry` };
	if (pin.inputs !== inputs) {
		return { arg: null, note: `${PIN_FILE} pins the image for inputs ${pin.inputs}, and the deps stage's inputs are now ${inputs}: building the deps stage from snapshot.ubuntu.com and the npm registry. Once this is on main and renderer-deps.yml has published in-${inputs}, pin it (docs/deployment.md § Reports)` };
	}
	return { arg: `--build-context=deps=docker-image://${pin.image}@${pin.digest}`, note: `deps from ${pin.image}@${pin.digest} (inputs ${inputs})` };
}

/** The pin file's text for these inputs and digest. Throws on a malformed digest. */
export function pinText(inputs, digest) {
	if (!DIGEST.test(digest)) throw new Error(`expected sha256:<64 hex>, got ${JSON.stringify(digest)}`);
	return JSON.stringify({ image: IMAGE, inputs, digest }, null, '\t') + '\n';
}

function main() {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const read = (path) => readFileSync(join(root, path), 'utf8');
	const inputs = inputsHash({ dockerfile: read(DOCKERFILE), packageJson: read(PACKAGE_JSON), packageLock: read(PACKAGE_LOCK) });
	const [command, value] = process.argv.slice(2);
	if (command === 'inputs') {
		console.log(inputs);
	} else if (command === 'build-arg') {
		const { arg, note } = buildArg(read(PIN_FILE), inputs);
		console.error(!arg && process.env.GITHUB_ACTIONS ? `::warning::${note}` : note);
		if (arg) console.log(arg);
	} else if (command === 'pin') {
		writeFileSync(join(root, PIN_FILE), pinText(inputs, value ?? ''));
		console.log(`${PIN_FILE}: ${IMAGE}@${value} for inputs ${inputs}. Now: pnpm check:pins && pnpm check:renderer-image`);
	} else {
		console.error('usage: renderer_deps_image.mjs inputs | build-arg | pin <sha256:…>');
		process.exit(2);
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (err) {
		console.error(err.message);
		process.exit(1);
	}
}
