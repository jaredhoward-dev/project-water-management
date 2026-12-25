// The actionlint CI's workflow-lint job runs is one pinned, checksum-verified
// release tarball (scripts/ci/actionlint.pin, installed by
// scripts/ci/install-actionlint.sh), never a build from source: `go install`
// fetched the module and its dependencies through the Go module proxy on
// every run, so an outage there fails the job before any lint runs.
//
// This guard keeps the pin whole and the workflows on it:
//   - actionlint.pin has exactly one `version=X.Y.Z` line and one
//     `sha256=<64 lower-case hex>` line, and nothing else but comments (a
//     version bumped without its hash fails the install on the runner, at
//     the hash check; a malformed pin fails here first);
//   - no workflow installs actionlint another way (`go install`, upstream's
//     download script, its container image, a third-party action);
//   - ci.yml installs it through the script.
//
// Dependabot cannot see the pin; docs/deployment.md § CI checks says how to
// bump it.
//
// Run:   pnpm check:pins
// Tests: scripts/guards/check_actionlint_pin.test.mjs (pnpm test:guards)
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PIN_FILE = 'scripts/ci/actionlint.pin';
export const INSTALL_SCRIPT = 'scripts/ci/install-actionlint.sh';

const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** The pin file's `key=value` lines: { values: { key: [value, …] }, problems }. */
export function parsePin(text, where = PIN_FILE) {
	const values = {};
	const problems = [];
	text.split(/\r?\n/).forEach((raw, i) => {
		const line = raw.trim();
		if (!line || line.startsWith('#')) return;
		const m = /^([a-z0-9_]+)=(.*)$/.exec(raw);
		if (!m) problems.push(`${where}:${i + 1}: not a comment or a key=value line (no spaces, no quotes): ${line}`);
		else (values[m[1]] ??= []).push(m[2]);
	});
	return { values, problems };
}

/** What is wrong with the pin file's text (an empty list when it is whole). */
export function pinFileProblems(text, where = PIN_FILE) {
	const { values, problems } = parsePin(text, where);
	const one = (key, shape, what) => {
		const got = values[key] ?? [];
		if (got.length === 0) problems.push(`${where}: no ${key}= line; the pin is a version and its tarball's hash, both`);
		else if (got.length > 1) problems.push(`${where}: ${got.length} ${key}= lines; keep one`);
		else if (!shape.test(got[0])) problems.push(`${where}: ${key}=${got[0]} is not ${what}`);
	};
	one('version', VERSION, 'an exact X.Y.Z release (no leading v, no range)');
	one('sha256', SHA256, "64 lower-case hex digits (the linux_amd64 tarball's line in the release's checksums file)");
	for (const key of Object.keys(values)) {
		if (key !== 'version' && key !== 'sha256') problems.push(`${where}: unknown key ${key}=; the install script reads only version and sha256`);
	}
	return problems;
}

// Any other way of getting actionlint onto a runner, on a line that isn't a comment.
const OTHER_INSTALLS = [
	[/\bgo\s+(install|get|run)\b[^\n#]*rhysd\/actionlint/, 'builds actionlint from source through the Go module proxy'],
	[/download-actionlint\.bash/, "runs upstream's download script, which verifies no checksum"],
	[/\brhysd\/actionlint:|docker:\/\/[^\s#]*actionlint/, 'pulls an actionlint container image from a registry'],
	[/uses:\s*[^\s#]*actionlint[^\s#]*@/, 'installs actionlint through an action']
];

/** Workflows ([{ where, text }]) that install actionlint any way but the script, or ci.yml not using it. */
export function workflowInstallProblems(workflows) {
	const problems = [];
	for (const { where, text } of workflows) {
		text.split(/\r?\n/).forEach((raw, i) => {
			if (raw.trim().startsWith('#')) return;
			for (const [pattern, what] of OTHER_INSTALLS) {
				if (pattern.test(raw)) problems.push(`${where}:${i + 1}: ${what}; install the pinned release with ${INSTALL_SCRIPT} (${PIN_FILE})`);
			}
		});
	}
	const ci = workflows.find((w) => /(^|\/)ci\.yml$/.test(w.where));
	const runsScript = ci?.text.split(/\r?\n/).some((line) => !line.trim().startsWith('#') && line.includes(INSTALL_SCRIPT));
	if (ci && !runsScript) problems.push(`${ci.where}: the workflow-lint job no longer installs actionlint through ${INSTALL_SCRIPT}`);
	return problems;
}

function main() {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
	const workflowDir = join(root, '.github', 'workflows');
	const problems = [
		...pinFileProblems(readFileSync(join(root, PIN_FILE), 'utf8')),
		...workflowInstallProblems(
			readdirSync(workflowDir)
				.filter((f) => /\.ya?ml$/.test(f))
				.map((f) => ({ where: `.github/workflows/${f}`, text: readFileSync(join(workflowDir, f), 'utf8') }))
		)
	];
	if (problems.length) {
		console.error(`::error::actionlint pin:\n${problems.join('\n')}`);
		process.exit(1);
	}
	const { values } = parsePin(readFileSync(join(root, PIN_FILE), 'utf8'));
	console.log(`actionlint pin: ${values.version[0]}, release tarball by SHA-256 (${PIN_FILE}); no workflow installs it another way.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
