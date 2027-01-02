#!/usr/bin/env node
// renderer-deps.yml's second job: one `renderer-deps-pin` issue while `main`'s
// pin (backend/renderer-deps/image.json) is not the published deps image for
// the current inputs (issue #987).
//
// Each change to the deps stage's inputs leaves the pin behind until a second
// pull request moves it, and until then every build runs the stage against
// snapshot.ubuntu.com, with only a build warning to say so. This compares the
// pin with the inputs hash and with what the package serves for
// `in-<inputs hash>`, read without a login as a build reads it:
//
//   fresh        the pin names these inputs and the tag serves its digest:
//                an open issue is closed with a comment. (Closed, not left
//                open with a "resolved" comment: an open issue is the one
//                thing that says a pin is owed, and the next stale pin opens
//                a new one with its own digest and history.)
//   unset        the pin holds no image (the first run): the issue carries
//                the three first-time steps, the first ticked when the image
//                is published and the second when it can be read.
//   stale        the pin names other inputs: the issue gives the published
//                digest and the pin command.
//   mismatch     the pin names these inputs and the tag serves another
//                digest: builds still read the pinned one, and someone moved
//                the tag. The issue says so and does not offer the new
//                digest as a command to run unread.
//   unreadable   the pin names these inputs and the image can't be read
//                without a login: builds on the pin fail until it can.
//
// For unset and stale, the image is one of: readable (the command is given),
// pushed by this run but not readable without a login (the package is still
// private: the owner's step, then the command), or not published (the
// publishing job failed or was cancelled: run it again).
//
// One rule says when the pin command is shown, `pinCommand` below: only for
// an image that was read without a login. A pinned digest that builds can't
// read fails every build that uses the pin, so a pushed but private image
// gets the owner's step and no command. The issue follows it, and so does the
// publish job's run summary (`summary` below), which used to print the
// command straight after the push, before anything had read the image back.
//
//   node scripts/ci/renderer_deps_pin_issue.mjs            the issue (pin-issue job)
//   node scripts/ci/renderer_deps_pin_issue.mjs summary    the publish job's last
//       step: reads the digest it pushed without a login, writes the run
//       summary and one annotation, and exits 1 when it can't be read.
//
// The issue is opened, or its title and text replaced and a comment added,
// never a second one (scripts/ci/tracking_issue.mjs). The exit code is 0 once
// the issue says what is true: the publishing job is the red one when
// publishing failed. A malformed pin, a failing `gh` or anything unexpected
// is written to the issue too, and this exits 1.
//
// Environment: REPO (owner/name), GH_TOKEN, PUBLISH_RESULT (the publish job's
// result), PUBLISH_DIGEST (the digest it pushed, empty when it pushed
// nothing), and optionally RUN_URL, TODAY. Runs `gh` and `docker` from PATH,
// in the checkout. `summary` reads PUBLISH_DIGEST, REVISION and
// GITHUB_STEP_SUMMARY, and runs only `docker` (it holds no token).
//
// Tests: node --test scripts/ci/renderer_deps_pin_issue.test.mjs (a fake `gh`
// and `docker`; `pnpm test:guards`).

import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DOCKERFILE, IMAGE, PACKAGE_JSON, PACKAGE_LOCK, PIN_FILE, inputsHash, pinFileProblems } from '../guards/renderer_deps_image.mjs';
import { Failure, cleanText, run, trackingIssue } from './tracking_issue.mjs';

export const LABEL = 'renderer-deps-pin';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const PACKAGE_STEP = "the repository's **Packages** → **renderer-deps** → **Package settings** → **Change visibility** → **Public**";

/**
 * What the pin is, against the inputs and the registry.
 * @param {{ pin: { inputs: string | null, digest: string | null }, inputs: string, served: string | null, pushed: string | null }} v
 *   `served`: the digest `in-<inputs>` serves without a login, null when it can't be read;
 *   `pushed`: the digest this run's publish job pushed, null when it pushed nothing.
 * @returns {{ state: 'fresh' | 'mismatch' | 'unreadable' } | { state: 'unset' | 'stale', image: 'readable' | 'private' | 'unpublished', digest: string | null }}
 */
export function decide({ pin, inputs, served, pushed }) {
	if (pin.inputs === inputs) {
		if (served === null) return { state: 'unreadable' };
		return { state: served === pin.digest ? 'fresh' : 'mismatch' };
	}
	const state = pin.inputs === null ? 'unset' : 'stale';
	if (served !== null) return { state, image: 'readable', digest: served };
	if (pushed !== null) return { state, image: 'private', digest: pushed };
	return { state, image: 'unpublished', digest: null };
}

/**
 * The pin pull request's commands, fenced, or null when they must not be
 * shown. The one rule, for the issue and the run summary alike: only for a
 * digest that was read without a login, as a build reads it. Pushed is not
 * enough (a new GHCR package starts private), and a pin on a digest builds
 * can't read fails them.
 * @param {{ image: 'readable' | 'private' | 'unpublished', digest: string | null }} v
 * @returns {string | null}
 */
export function pinCommand({ image, digest }) {
	if (image !== 'readable' || digest === null || !DIGEST.test(digest)) return null;
	return `\`\`\`bash\nnode scripts/guards/renderer_deps_image.mjs pin ${digest}\npnpm check:pins\n\`\`\``;
}

/**
 * A reference as a build reads it: no login. The digest it serves, or null
 * and the registry's reason. The fake in the tests answers for `docker`.
 * @param {string} ref @param {NodeJS.ProcessEnv} env
 * @returns {{ served: string | null, reason: string }}
 */
function readWithoutLogin(ref, env) {
	const looked = run('docker', ['buildx', 'imagetools', 'inspect', ref, '--format', '{{.Manifest.Digest}}'], { ok: true, env });
	const answer = looked.stdout.trim();
	const served = looked.status === 0 && DIGEST.test(answer) ? answer : null;
	return { served, reason: served ? '' : cleanText(`${looked.stderr}\n${looked.status === 0 ? answer : ''}`) };
}

/**
 * The issue's title and text for a state that needs a person.
 * @param {{ decision: ReturnType<typeof decide>, pin: { inputs: string | null, digest: string | null }, inputs: string, served: string | null, publishResult: string, reason: string, runUrl: string, today: string }} v
 * @returns {{ title: string, body: string }}
 */
export function issueText({ decision, pin, inputs, served, publishResult, reason, runUrl, today }) {
	const tag = `\`${IMAGE}:in-${inputs}\``;
	const foot = `\n- Inputs hash on \`main\`: \`${inputs}\` (\`node scripts/guards/renderer_deps_image.mjs inputs\`)\n- Pin (\`${PIN_FILE}\`): ${pin.inputs === null ? 'unset' : `inputs \`${pin.inputs}\`, \`${pin.digest}\``}\n- Published for these inputs: ${served ? `\`${served}\`` : decision.state !== 'fresh' && 'digest' in decision && decision.digest ? `\`${decision.digest}\` (pushed by this run; not readable without a login)` : 'nothing readable without a login'}\n- Checked: ${today}${runUrl ? ` ([run](${runUrl}))` : ''}\n\nThis issue is rewritten by each \`Renderer deps image\` run on \`main\` and closes by itself once the pin matches (\`docs/deployment.md\` § Reports, the prebuilt deps image).\n`;
	const cost = 'Until the pin matches, every renderer image build (each pull request, each `backend@` release) runs the deps stage against snapshot.ubuntu.com, the dependency issue #987 exists to remove.';
	const rerun = `Run the workflow again from \`main\` (**Actions** → **Renderer deps image** → **Run workflow**); this issue then gets the digest and the command.`;
	const why = `\`\`\`text\n${reason}\n\`\`\``;

	if (decision.state === 'mismatch') {
		return {
			title: 'The renderer deps image tag no longer serves the pinned digest',
			body: `${tag} serves \`${served}\`, and \`${PIN_FILE}\` pins \`${pin.digest}\` for the same inputs. Builds are unaffected: they read the pinned digest, and a digest names content. But only \`renderer-deps.yml\` on \`main\` should write that tag, and it builds nothing while the pin matches, so something else pushed it (a workflow run from a branch can).\n\n**Find the run that pushed it before anything else** (the image's \`org.opencontainers.image.revision\` label names its commit). Do not pin the new digest because it is newer. If the push was meant, review it and move the pin in a pull request; if not, delete that package version.\n${foot}`
		};
	}
	if (decision.state === 'unreadable') {
		return {
			title: 'The pinned renderer deps image cannot be read without a login',
			body: `\`${PIN_FILE}\` pins \`${pin.digest}\` for the current inputs, and ${tag} could not be read without a login. **A build that uses the pin fails until it can** (pull requests and the release's build job read it with no credentials).\n\n${why}\n\nCheck that the package is public (${PACKAGE_STEP}) and that the version still exists, then run the workflow again from \`main\` (**Actions** → **Renderer deps image** → **Run workflow**). If the registry was only unreachable, the rerun closes this issue.\n${foot}`
		};
	}
	if (decision.state !== 'unset' && decision.state !== 'stale') throw new Error(`no issue text for ${decision.state}`);

	const { image, digest } = decision;
	const command = pinCommand(decision);
	if (decision.state === 'unset') {
		const box = (/** @type {boolean} */ done) => (done ? '[x]' : '[ ]');
		const steps = [
			`- ${box(image !== 'unpublished')} **1. The workflow's first run on \`main\` publishes the image.** ${image === 'unpublished' ? `The publishing job ended as ${publishResult} and pushed nothing. ${rerun}` : `Pushed as \`${digest}\`.`}`,
			`- ${box(image === 'readable')} **2. Owner, once: make the package public.** ${image === 'readable' ? 'It can be read without a login.' : `A new GHCR package starts private, and builds read it with no login: ${PACKAGE_STEP}. Then run the workflow again from \`main\` (**Actions** → **Renderer deps image** → **Run workflow**), which ticks this.`}`,
			`- [ ] **3. A pull request pins the digest.**${command !== null ? ` On a branch:\n\n${command}\n\n  Its \`renderer-image\` job is the first build on the published image. Merging it closes this issue.` : ' The command appears here once step 2 is done; don\'t pin a digest builds can\'t read.'}`
		];
		return {
			title: 'Pin the renderer deps image (first time)',
			body: `\`${PIN_FILE}\` pins no image yet. ${cost}\n\nThree steps, in order:\n\n${steps.join('\n')}\n${image === 'unpublished' ? `\n${why}\n` : ''}${foot}`
		};
	}
	const lead = `\`${PIN_FILE}\` pins the image for inputs \`${pin.inputs}\`, and the deps stage's inputs on \`main\` are now \`${inputs}\` (the Dockerfile's deps stages or \`backend/renderer-deps/\`'s package files changed). ${cost}`;
	if (command !== null) {
		return {
			title: `Move the renderer deps image pin to in-${inputs}`,
			body: `${lead}\n\nThe image for the new inputs is published as \`${digest}\`. On a branch, then open a pull request:\n\n${command}\n\nThe reviewer compares the digest with this issue's. Merging it closes this issue.\n${foot}`
		};
	}
	if (image === 'private') {
		return {
			title: `Move the renderer deps image pin to in-${inputs}`,
			body: `${lead}\n\nThis run pushed the image as \`${digest}\`, but it can't be read without a login. Make the package public (${PACKAGE_STEP}), then run the workflow again from \`main\` (**Actions** → **Renderer deps image** → **Run workflow**); this issue then gives the pin command. Don't pin a digest builds can't read.\n\n${why}\n${foot}`
		};
	}
	return {
		title: `Publish and pin the renderer deps image for in-${inputs}`,
		body: `${lead}\n\nNo image is published for the new inputs: the publishing job ended as ${publishResult} (snapshot.ubuntu.com being down is the usual cause). ${rerun}\n\n${why}\n${foot}`
	};
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {number} the exit code
 */
export function report(env) {
	const repo = env.REPO ?? '';
	const runUrl = env.RUN_URL ?? '';
	const today = env.TODAY || new Date().toISOString().slice(0, 10);
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
		console.error('REPO must be owner/name');
		return 2;
	}
	const tracker = trackingIssue({ repo, label: LABEL, description: "The renderer deps image's pin is not the published image for main's inputs", env });
	try {
		const read = (/** @type {string} */ path) => readFileSync(path, 'utf8');
		const pinText = read(PIN_FILE);
		const problems = pinFileProblems(pinText);
		if (problems.length) throw new Failure(`\`${PIN_FILE}\` is malformed`, cleanText(problems.join('\n')));
		/** @type {{ image: string, inputs: string | null, digest: string | null }} */
		const pin = JSON.parse(pinText);
		const inputs = inputsHash({ dockerfile: read(DOCKERFILE), packageJson: read(PACKAGE_JSON), packageLock: read(PACKAGE_LOCK) });

		const publishResult = /^[a-z]+$/.test(env.PUBLISH_RESULT ?? '') ? String(env.PUBLISH_RESULT) : 'unknown';
		const pushed = DIGEST.test(env.PUBLISH_DIGEST ?? '') ? String(env.PUBLISH_DIGEST) : null;
		const { served, reason } = readWithoutLogin(`${IMAGE}:in-${inputs}`, env);

		const decision = decide({ pin, inputs, served, pushed });
		if (decision.state === 'fresh') {
			const closed = tracker.settle(`\`${PIN_FILE}\` pins \`${pin.digest}\` for inputs \`${inputs}\`, which is what the package serves, as of ${today}; closing automatically.`);
			console.log(`The pin matches inputs ${inputs}${closed ? `; closed issue #${closed}` : ''}.`);
			return 0;
		}
		const { title, body } = issueText({ decision, pin, inputs, served, publishResult, reason, runUrl, today });
		const kept = tracker.keep(title, body, `Still open as of ${today}: ${title} (inputs \`${inputs}\`${runUrl ? `, [run](${runUrl})` : ''}).`);
		console.log(`::warning::${title}: issue ${kept.opened ? 'opened' : `#${kept.issue} updated`} (label ${LABEL}).`);
		return 0;
	} catch (err) {
		const [what, reason] = err instanceof Failure ? [err.what, err.reason] : ['the pin check broke', cleanText(err instanceof Error ? err.message : String(err))];
		console.error(`::error::renderer deps pin: ${what}`);
		tracker.report('The renderer deps image pin check failed', `The check of \`${PIN_FILE}\` against the published deps image failed on ${today}: ${what}.\n\n\`\`\`text\n${reason}\n\`\`\`\n\n${runUrl ? `Run: ${runUrl}\n\n` : ''}Nothing was decided about the pin. Fix what the text names, then run the workflow again from \`main\` (\`docs/deployment.md\` § Reports, the prebuilt deps image).\n`);
		return 1;
	}
}

/**
 * The publish job's run summary and its one annotation, for an image it just
 * pushed. The pin command is in them under `pinCommand`'s rule only.
 * @param {{ inputs: string, digest: string, readable: boolean, revision: string, reason: string }} v
 * @returns {{ summary: string, annotation: string }}
 */
export function publishText({ inputs, digest, readable, revision, reason }) {
	const pushed = `Pushed \`${IMAGE}:in-${inputs}\` as \`${digest}\`${revision ? ` from ${revision}` : ''}.`;
	const command = pinCommand({ image: readable ? 'readable' : 'private', digest });
	if (command !== null) {
		return {
			summary: `${pushed} It can be read without a login.\n\nPin it in a pull request (\`docs/deployment.md\` § Reports; the \`${LABEL}\` issue carries the same command):\n\n${command}\n`,
			annotation: `::notice::Deps image for inputs ${inputs}: ${digest}, readable without a login. Pin it: node scripts/guards/renderer_deps_image.mjs pin ${digest}`
		};
	}
	return {
		summary: `${pushed} **It can't be read without a login, so there is no pin command yet**: a pin on a digest builds can't read fails them.\n\nOwner step, once: make the package public (${PACKAGE_STEP}), then run this workflow again from \`main\` (**Actions** → **Renderer deps image** → **Run workflow**). That run's summary and the \`${LABEL}\` issue then give the command.\n\n\`\`\`text\n${reason}\n\`\`\`\n`,
		annotation: `::error::The image was pushed (${digest}) but can't be read without a login. Owner step, once: make the package public (the repository's Packages → renderer-deps → Package settings → Change visibility → Public), then run this workflow again from main. Don't pin the digest before this passes; the pin command is shown once it does.`
	};
}

/**
 * The publish job's last step: read back what it pushed, with no login, and
 * say so in the run summary. Exit 0 when a build can read the image.
 * @param {NodeJS.ProcessEnv} env
 * @returns {number} the exit code
 */
export function summary(env) {
	const digest = env.PUBLISH_DIGEST ?? '';
	if (!DIGEST.test(digest)) {
		console.error('::error::PUBLISH_DIGEST is not a sha256 digest: the push step gave none, so nothing was read back.');
		return 2;
	}
	const revision = /^[0-9a-f]{7,64}$/.test(env.REVISION ?? '') ? String(env.REVISION) : '';
	try {
		const read = (/** @type {string} */ path) => readFileSync(path, 'utf8');
		const inputs = inputsHash({ dockerfile: read(DOCKERFILE), packageJson: read(PACKAGE_JSON), packageLock: read(PACKAGE_LOCK) });
		// By digest, not by tag: the question is whether a build pinned to this digest can read it.
		const { served, reason } = readWithoutLogin(`${IMAGE}@${digest}`, env);
		const readable = served === digest;
		const text = publishText({ inputs, digest, readable, revision, reason: readable ? '' : reason || `the registry answered ${served}` });
		if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text.summary);
		(readable ? console.log : console.error)(text.annotation);
		return readable ? 0 : 1;
	} catch (err) {
		console.error(`::error::renderer deps publish summary: ${cleanText(err instanceof Error ? err.message : String(err))}`);
		return 1;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [cmd] = process.argv.slice(2);
	if (cmd === undefined) process.exit(report(process.env));
	else if (cmd === 'summary') process.exit(summary(process.env));
	else {
		console.error('usage: renderer_deps_pin_issue.mjs [summary]');
		process.exit(2);
	}
}
