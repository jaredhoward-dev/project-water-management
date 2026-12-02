#!/usr/bin/env node
// Check a saved Terraform plan's Lambda environments against the production
// config check of the backend release that is live (issue #975).
//
//   terraform show -json <plan> | node --no-warnings infra/scripts/plan-env-check.mjs --plan-json - [--release backend@X.Y.Z]
//
// Normally run through `infra/scripts/preapply-check.sh --plan <plan>`
// (infra/README.md § Operator steps, step 8). On 2026-12-02 an apply set
// ASSISTANT_PROVIDER and ASSISTANT_MODEL to values the live backend@0.26.2
// refused, so the API refused to start until the code that accepts them was
// released. Code that accepts new config deploys before the config does: this
// check refuses the apply until it has.
//
// For every aws_lambda_function the plan creates or updates with a changed
// environment, it maps the function to its backend role (ROLE_BY_RESOURCE),
// and runs the release's own productionEnvProblems(role, env) (from
// backend/src/config/production.ts at the release's tag, which imports
// nothing; Node strips its types) on the planned variables. The release is
// --release, or else the newest published backend@X.Y.Z (gh release list).
//
// Values are never printed: only the role, the function, the variable's name
// and the check's reason (production.ts names a setting, never its value).
// A value Terraform marks sensitive, or knows only after the apply, is
// unknown: its own problems are dropped, since the check can't see it. So are
// the role's runtime secret keys (config/runtimeSecrets.ts), which reach the
// Lambda from Secrets Manager, not its environment; one of them set in the
// environment is a failure, as the backend refuses that too.
//
// Exit 0 when every changed environment passes, 1 when one fails, 2 on a
// usage error or when the release's check can't be loaded.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Terraform's aws_lambda_function name → the backend role its entry point checks (production.ts ROLES). */
export const ROLE_BY_RESOURCE = {
	backend: 'api',
	worker: 'worker',
	migrate: 'migrate',
	fetcher: 'fetcher',
	renderer: 'renderer',
	assistant: 'assistant',
	assistant_model: 'model'
};

/** Lambdas that run no backend code, so production.ts doesn't check them. */
export const NOT_BACKEND = {
	ingest: 'the mirror ingest job (Python, ingest/), which production.ts does not check'
};

/** The files copied from the release: production.ts, and runtimeSecrets.ts with the one module it imports. */
const CONFIG_FILES = ['production', 'runtimeSecrets', 'secretsManager'];

const RELEASE_TAG = /^backend@(\d+)\.(\d+)\.(\d+)$/;

/** Is `name` marked in a plan's after_unknown / after_sensitive `environment` value? */
function marked(mark, name) {
	if (mark === true) return true;
	const block = Array.isArray(mark) ? mark[0] : mark;
	if (block === true) return true;
	const vars = block && typeof block === 'object' ? block.variables : undefined;
	if (vars === true) return true;
	return Boolean(vars && typeof vars === 'object' && vars[name] === true);
}

function variables(state) {
	const env = state?.environment;
	const block = Array.isArray(env) ? env[0] : undefined;
	const vars = block?.variables;
	return vars && typeof vars === 'object' ? vars : {};
}

/**
 * The plan's Lambda environment changes: one entry per aws_lambda_function
 * created or updated. `known` holds the planned values Terraform shows in the
 * clear; `unknown` the names it marks sensitive or knows only after the apply.
 */
export function lambdaEnvChanges(plan) {
	const out = [];
	for (const rc of plan?.resource_changes ?? []) {
		if (rc.type !== 'aws_lambda_function' || rc.mode === 'data') continue;
		const actions = rc.change?.actions ?? [];
		if (!actions.includes('create') && !actions.includes('update')) continue;
		const after = variables(rc.change.after);
		const before = actions.includes('create') ? null : variables(rc.change.before);
		const unknownMark = rc.change.after_unknown?.environment;
		const sensitiveMark = rc.change.after_sensitive?.environment;
		const allUnknown = marked(unknownMark, '\0') || marked(sensitiveMark, '\0');
		const names = new Set(Object.keys(after));
		const vars = unknownMark && typeof unknownMark === 'object' ? (Array.isArray(unknownMark) ? unknownMark[0] : unknownMark)?.variables : undefined;
		if (vars && typeof vars === 'object') for (const n of Object.keys(vars)) names.add(n);
		const known = {};
		const unknown = new Set();
		for (const n of names) {
			if (marked(unknownMark, n) || marked(sensitiveMark, n)) unknown.add(n);
			else if (typeof after[n] === 'string') known[n] = after[n];
		}
		const changed =
			before === null ||
			unknown.size > 0 ||
			allUnknown ||
			JSON.stringify(Object.entries(before).sort()) !== JSON.stringify(Object.entries(after).sort());
		out.push({ address: rc.address, name: rc.name, actions, known, unknown, allUnknown, changed });
	}
	return out;
}

/** The newest published backend@X.Y.Z among `gh release list --json tagName,isDraft,isPrerelease`'s entries. */
export function newestBackendRelease(releases) {
	let best = null;
	for (const r of releases) {
		const m = RELEASE_TAG.exec(r.tagName ?? '');
		if (!m || r.isDraft || r.isPrerelease) continue;
		const v = m.slice(1).map(Number);
		if (!best || compare(v, best.v) > 0) best = { tag: r.tagName, v };
	}
	return best?.tag ?? null;
}

function compare(a, b) {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * Load `tag`'s production check from the git repo at `repo`: the config files
 * at that tag, copied to a private temporary directory (their relative
 * `.js` imports pointed at the `.ts` copies) and imported with Node's type
 * stripping. The tag is fetched from origin when it isn't local.
 */
export async function loadReleaseCheck(repo, tag) {
	if (!RELEASE_TAG.test(tag)) throw new Error(`${tag} is not a backend@X.Y.Z tag`);
	const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	try {
		git('rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`);
	} catch {
		try {
			git('fetch', '--quiet', '--no-tags', 'origin', `refs/tags/${tag}:refs/tags/${tag}`);
		} catch {
			throw new Error(`no tag ${tag} here or on origin`);
		}
	}
	const dir = mkdtempSync(join(tmpdir(), 'plan-env-check-'));
	try {
		for (const f of CONFIG_FILES) {
			let src;
			try {
				src = git('show', `refs/tags/${tag}:backend/src/config/${f}.ts`);
			} catch {
				if (f === 'production') throw new Error(`${tag} has no backend/src/config/production.ts`);
				continue;
			}
			writeFileSync(join(dir, `${f}.ts`), src.replace(/(from\s+'\.\/[A-Za-z0-9_-]+)\.js'/g, "$1.ts'"));
		}
		const prod = await import(pathToFileURL(join(dir, 'production.ts')).href);
		if (typeof prod.productionEnvProblems !== 'function' || !Array.isArray(prod.ROLES)) {
			throw new Error(`${tag}'s production.ts exports no productionEnvProblems and ROLES`);
		}
		let secrets = {};
		let secretKeys = null;
		try {
			const rs = await import(pathToFileURL(join(dir, 'runtimeSecrets.ts')).href);
			secrets = rs.RUNTIME_SECRETS ?? {};
			if (typeof rs.runtimeSecretKeys === 'function') secretKeys = rs.runtimeSecretKeys;
		} catch {
			// A release before runtime secrets: no key comes from Secrets Manager.
		}
		return {
			tag,
			roles: prod.ROLES,
			problems: (role, env) => prod.productionEnvProblems(role, env),
			/** Every key the role's runtime secret may hold: its values never show in a plan. */
			secretNames: (role) => secrets[role] ?? [],
			/** The keys the backend refuses to find in the environment, given the planned switches. */
			secretKeys: (role, env) => (secretKeys ? secretKeys(role, env) : (secrets[role] ?? []))
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Check each change against `release`. Returns the report's lines and the number of failures. Never includes a value. */
export function checkPlan(changes, release) {
	const lines = [];
	let failures = 0;
	const pass = (msg) => lines.push(`PASS  plan-env       ${msg}`);
	const fail = (msg) => {
		lines.push(`FAIL  plan-env       ${msg}`);
		failures++;
	};
	const note = (msg) => lines.push(`NOTE  plan-env       ${msg}`);
	const fix = `Release and deploy the backend that accepts it first (docs/deployment.md § Releasing), then plan and apply again`;
	let checked = 0;
	for (const c of changes) {
		const role = ROLE_BY_RESOURCE[c.name];
		const what = `${role ?? c.name} (${c.address})`;
		if (!c.changed) continue;
		if (!role) {
			if (NOT_BACKEND[c.name]) note(`${c.address}: skipped, ${NOT_BACKEND[c.name]}`);
			else fail(`${c.address}: no backend role known for this Lambda. Add it to ROLE_BY_RESOURCE (infra/scripts/plan-env-check.mjs) or NOT_BACKEND`);
			continue;
		}
		if (!release.roles.includes(role)) {
			note(`${what}: ${release.tag} has no ${role} role, so nothing live checks this environment yet; the release that adds the role brings its code`);
			continue;
		}
		if (c.allUnknown) {
			note(`${what}: the whole environment is known only after the apply; not checked`);
			continue;
		}
		checked++;
		const secretNames = new Set(release.secretNames(role));
		const skip = (name) => c.unknown.has(name) || secretNames.has(name);
		const problems = release.problems(role, { ...c.known }).filter((p) => !skip(p.split(' ', 1)[0]));
		const inEnv = release.secretKeys(role, c.known).filter((k) => c.unknown.has(k) || (c.known[k] ?? '').trim() !== '');
		for (const k of inEnv) problems.push(`${k} is a runtime secret key, which the backend refuses to find in the function's environment`);
		const unknownNote = c.unknown.size ? `; not checked, sensitive or known only after the apply: ${[...c.unknown].sort().join(', ')}` : '';
		if (problems.length) {
			for (const p of problems) fail(`${what}: ${p}. ${release.tag} refuses this, so the ${role} Lambda would not start. ${fix}`);
		} else {
			pass(`${what}: ${Object.keys(c.known).length} planned settings pass ${release.tag}'s ${role} check${unknownNote}`);
		}
	}
	if (checked === 0 && failures === 0) pass(`no backend Lambda environment changes in this plan`);
	return { lines, failures };
}

function usage(msg) {
	if (msg) console.error(`plan-env-check: ${msg}`);
	console.error('usage: plan-env-check.mjs --plan-json <file|-> [--release backend@X.Y.Z] [--repo <dir>]');
	process.exit(2);
}

async function main(argv) {
	let planJson = null;
	let release = null;
	// PLAN_ENV_CHECK_REPO: the tests' throwaway repo, through preapply-check.sh.
	let repo = process.env.PLAN_ENV_CHECK_REPO || resolve(here, '../..');
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const val = () => argv[++i] ?? usage(`${a} needs a value`);
		if (a === '--plan-json') planJson = val();
		else if (a === '--release') release = val();
		else if (a === '--repo') repo = val();
		else if (a === '-h' || a === '--help') usage();
		else usage(`unknown argument: ${a}`);
	}
	if (!planJson) usage('--plan-json is required');
	let plan;
	try {
		plan = JSON.parse(readFileSync(planJson === '-' ? 0 : planJson, 'utf8'));
	} catch (err) {
		// Not the parser's message: it may quote the plan's text, values included.
		usage(`can't read the plan JSON (${err instanceof SyntaxError ? 'not JSON' : err.code ?? 'error'})`);
	}
	if (!release) {
		let list;
		try {
			list = JSON.parse(
				execFileSync('gh', ['release', 'list', '--limit', '200', '--exclude-drafts', '--json', 'tagName,isDraft,isPrerelease'], {
					cwd: repo,
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe']
				})
			);
		} catch {
			usage("can't list the releases with gh; pass --release backend@X.Y.Z (the one production runs)");
		}
		release = newestBackendRelease(list);
		if (!release) usage('no published backend@X.Y.Z release; pass --release');
		console.log(`Live backend: ${release} (the newest published release; pass --release if production runs another)`);
	} else {
		console.log(`Live backend: ${release} (--release)`);
	}
	let check;
	try {
		check = await loadReleaseCheck(repo, release);
	} catch (err) {
		usage(`can't load ${release}'s production check: ${err.message}`);
	}
	const { lines, failures } = checkPlan(lambdaEnvChanges(plan), check);
	for (const l of lines) console.log(l);
	if (failures) {
		console.log(`\n${failures} planned Lambda setting(s) the live backend refuses. Don't apply this plan.`);
		process.exit(1);
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
