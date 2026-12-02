// plan-env-check.mjs (and preapply-check.sh --plan / --plan-json) on
// synthetic plan JSON, against a throwaway git repo whose backend@ tags hold a
// small synthetic production.ts (and, in one test, this checkout's real one).
// No AWS, no Terraform state; a fake `terraform` and `gh` on PATH where the
// script calls them. Needs git and node 24 (type stripping).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkPlan, lambdaEnvChanges, loadReleaseCheck, newestBackendRelease } from './plan-env-check.mjs';

const here = new URL('.', import.meta.url).pathname;
const cli = join(here, 'plan-env-check.mjs');
const preapply = join(here, 'preapply-check.sh');
const configDir = join(here, '../../backend/src/config');
const ACCOUNT = '123456789012';

// A release's production.ts in miniature: what the API needs, and the one
// setting whose accepted values change between the two releases below.
const production = (providers) => `
export const ROLES = ['api', 'worker'] as const;
export type Role = (typeof ROLES)[number];
type Env = Record<string, string | undefined>;
const PROVIDERS: readonly string[] = ${JSON.stringify(providers)};
export function productionEnvProblems(role: Role, env: Env): string[] {
	const problems: string[] = [];
	if (!PROVIDERS.includes(env.ASSISTANT_PROVIDER ?? '')) problems.push(\`ASSISTANT_PROVIDER must be \${PROVIDERS.join(' or ')} in production\`);
	if (role === 'api' && !env.APP_URL?.startsWith('https://')) problems.push('APP_URL must be an https URL');
	if (role === 'api' && (env.SESSION_PEPPER ?? '').length < 32) problems.push('SESSION_PEPPER must be at least 32 characters');
	if (!env.AUTH_JWT_SECRET) problems.push('AUTH_JWT_SECRET is not set');
	if (!env.RUNTIME_SECRET_ARN?.startsWith('arn:aws:secretsmanager:')) problems.push('RUNTIME_SECRET_ARN is not a Secrets Manager ARN');
	return problems;
}
`;
const runtimeSecrets = `import type { Role } from './production.js';
import { getSecretString } from './secretsManager.js';
export const RUNTIME_SECRETS: Record<Role, readonly string[]> = { api: ['AUTH_JWT_SECRET'], worker: ['AUTH_JWT_SECRET'] };
export const unused = getSecretString;
`;
const secretsManager = `export async function getSecretString(id: string): Promise<string> { throw new Error('not in a test'); }\n`;

function git(repo, ...args) {
	return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { encoding: 'utf8' });
}

function commitTag(repo, tag, files) {
	const dir = join(repo, 'backend/src/config');
	mkdirSync(dir, { recursive: true });
	for (const [name, src] of Object.entries(files)) writeFileSync(join(dir, name), src);
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', tag);
	git(repo, 'tag', tag);
}

// backend@0.26.2 accepts only bedrock; backend@0.27.0 accepts anthropic too;
// backend@0.28.0 is this checkout's real config.
const repo = mkdtempSync(join(tmpdir(), 'plan-env-repo-'));
git(repo, 'init', '-q');
commitTag(repo, 'backend@0.26.2', { 'production.ts': production(['bedrock']), 'runtimeSecrets.ts': runtimeSecrets, 'secretsManager.ts': secretsManager });
commitTag(repo, 'backend@0.27.0', { 'production.ts': production(['bedrock', 'anthropic']) });
commitTag(repo, 'backend@0.28.0', Object.fromEntries(['production', 'runtimeSecrets', 'secretsManager'].map((f) => [`${f}.ts`, readFileSync(join(configDir, `${f}.ts`), 'utf8')])));

const ARN = `arn:aws:secretsmanager:af-south-1:${ACCOUNT}:secret:water-management-api-abc123`;
// Values the output must never show.
const PROVIDER = 'anthropic';
const PEPPER = 'pepper-value-that-is-long-enough-000000';
const SHORT = 'short-masked-value';

/** One aws_lambda_function change in `terraform show -json`'s shape. */
function lambda(name, after, { before = after, actions = ['update'], sensitive = {}, unknown = {} } = {}) {
	const env = (vars) => (vars ? [{ variables: vars }] : []);
	return {
		address: `aws_lambda_function.${name}`,
		mode: 'managed',
		type: 'aws_lambda_function',
		name,
		change: {
			actions,
			before: actions.includes('create') ? null : { function_name: `water-management-${name}`, environment: env(before) },
			after: { function_name: `water-management-${name}`, environment: env(after) },
			after_unknown: { environment: [{ variables: unknown }] },
			after_sensitive: { environment: [{ variables: sensitive }] }
		}
	};
}
const plan = (...changes) => ({ format_version: '1.2', resource_changes: changes });
const apiEnv = (over = {}) => ({ ASSISTANT_PROVIDER: 'bedrock', APP_URL: 'https://app.example.com', SESSION_PEPPER: PEPPER, RUNTIME_SECRET_ARN: ARN, ...over });

function writePlan(p) {
	const dir = mkdtempSync(join(tmpdir(), 'plan-env-json-'));
	const f = join(dir, 'plan.json');
	writeFileSync(f, JSON.stringify(p));
	return f;
}

function runCli(args, { env = {} } = {}) {
	const r = spawnSync('node', ['--no-warnings', cli, '--repo', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
	return { code: r.status, out: r.stdout + r.stderr };
}

function noValues(out) {
	for (const v of [PROVIDER + '-', PEPPER, SHORT, ARN]) assert.ok(!out.includes(v), `output shows a value: ${v}`);
}

test('a plan whose Lambda environments the live release accepts passes', () => {
	const p = plan(lambda('backend', apiEnv({ ASSISTANT_PROVIDER: 'anthropic' }), { before: apiEnv() }), lambda('worker', { ASSISTANT_PROVIDER: 'anthropic', RUNTIME_SECRET_ARN: ARN }, { before: { ASSISTANT_PROVIDER: 'bedrock', RUNTIME_SECRET_ARN: ARN } }));
	const { code, out } = runCli(['--plan-json', writePlan(p), '--release', 'backend@0.27.0']);
	assert.equal(code, 0, out);
	assert.match(out, /Live backend: backend@0\.27\.0 \(--release\)/);
	assert.match(out, /PASS {2}plan-env {7}api \(aws_lambda_function\.backend\): 4 planned settings pass backend@0\.27\.0's api check/);
	assert.match(out, /PASS {2}plan-env {7}worker \(aws_lambda_function\.worker\)/);
	assert.doesNotMatch(out, /FAIL/);
	noValues(out);
});

test('a value the live release refuses fails with the role, the variable, the reason and the fix, never the value', () => {
	const value = `${PROVIDER}-zz9`;
	const p = plan(lambda('backend', apiEnv({ ASSISTANT_PROVIDER: value }), { before: apiEnv() }));
	const { code, out } = runCli(['--plan-json', writePlan(p), '--release', 'backend@0.26.2']);
	assert.equal(code, 1, out);
	assert.match(out, /FAIL {2}plan-env {7}api \(aws_lambda_function\.backend\): ASSISTANT_PROVIDER must be bedrock in production\. backend@0\.26\.2 refuses this, so the api Lambda would not start\. Release and deploy the backend that accepts it first \(docs\/deployment\.md § Releasing\)/);
	assert.match(out, /Don't apply this plan/);
	assert.ok(!out.includes(value));
	noValues(out);
});

test('the 2026-12-02 case: anthropic against backend@0.26.2 fails, against backend@0.27.0 passes', () => {
	const p = writePlan(plan(lambda('backend', apiEnv({ ASSISTANT_PROVIDER: 'anthropic' }), { before: apiEnv() })));
	assert.equal(runCli(['--plan-json', p, '--release', 'backend@0.26.2']).code, 1);
	assert.equal(runCli(['--plan-json', p, '--release', 'backend@0.27.0']).code, 0);
});

test('a masked sensitive value and a value known only after the apply are unknown: not checked, not printed', () => {
	const p = plan(
		lambda('backend', apiEnv({ SESSION_PEPPER: SHORT, RUNTIME_SECRET_ARN: null }), {
			actions: ['create'],
			sensitive: { SESSION_PEPPER: true },
			unknown: { RUNTIME_SECRET_ARN: true }
		})
	);
	const { code, out } = runCli(['--plan-json', writePlan(p), '--release', 'backend@0.27.0']);
	assert.equal(code, 0, out);
	assert.match(out, /not checked, sensitive or known only after the apply: RUNTIME_SECRET_ARN, SESSION_PEPPER/);
	noValues(out);
});

test('a whole environment marked sensitive is not checked', () => {
	const change = lambda('backend', apiEnv({ ASSISTANT_PROVIDER: 'nope' }), { before: apiEnv() });
	change.change.after_sensitive = { environment: [{ variables: true }] };
	const { code, out } = runCli(['--plan-json', writePlan(plan(change)), '--release', 'backend@0.26.2']);
	assert.equal(code, 0, out);
	assert.match(out, /NOTE {2}plan-env {7}api .*known only after the apply; not checked/);
});

test("a runtime secret key is the secret's to supply; one set in the environment fails", () => {
	const ok = runCli(['--plan-json', writePlan(plan(lambda('backend', apiEnv({ ASSISTANT_PROVIDER: 'anthropic' }), { before: apiEnv() }))), '--release', 'backend@0.27.0']);
	assert.doesNotMatch(ok.out, /AUTH_JWT_SECRET/);
	const bad = runCli(['--plan-json', writePlan(plan(lambda('backend', apiEnv({ AUTH_JWT_SECRET: 'x'.repeat(40) }), { before: apiEnv() }))), '--release', 'backend@0.27.0']);
	assert.equal(bad.code, 1, bad.out);
	assert.match(bad.out, /FAIL .*AUTH_JWT_SECRET is a runtime secret key, which the backend refuses to find in the function's environment/);
	assert.ok(!bad.out.includes('x'.repeat(40)));
});

test('an unchanged environment, a deletion and the ingest job are not checked; an unknown Lambda fails', () => {
	const del = lambda('worker', null, { actions: ['delete'] });
	del.change.after = null;
	const quiet = runCli(['--plan-json', writePlan(plan(lambda('backend', apiEnv({ ASSISTANT_PROVIDER: 'other' })), del, lambda('ingest', { MIRROR_URL: 's3://x' }, { before: {} }))), '--release', 'backend@0.26.2']);
	assert.equal(quiet.code, 0, quiet.out);
	assert.match(quiet.out, /NOTE {2}plan-env {7}aws_lambda_function\.ingest: skipped/);
	assert.match(quiet.out, /PASS {2}plan-env {7}no backend Lambda environment changes in this plan/);
	const unknown = runCli(['--plan-json', writePlan(plan(lambda('mystery', { A: 'b' }, { actions: ['create'] }))), '--release', 'backend@0.27.0']);
	assert.equal(unknown.code, 1, unknown.out);
	assert.match(unknown.out, /FAIL .*aws_lambda_function\.mystery: no backend role known for this Lambda/);
});

test('a role the live release lacks is noted, not failed', () => {
	const { code, out } = runCli(['--plan-json', writePlan(plan(lambda('assistant_model', { ASSISTANT_PROVIDER: 'x' }, { actions: ['create'] }))), '--release', 'backend@0.27.0']);
	assert.equal(code, 0, out);
	assert.match(out, /NOTE {2}plan-env {7}model .*backend@0\.27\.0 has no model role/);
});

test('without --release the newest published backend release is the live one (gh)', () => {
	assert.equal(
		newestBackendRelease([
			{ tagName: 'web@9.0.0' },
			{ tagName: 'backend@0.27.0' },
			{ tagName: 'backend@0.9.10' },
			{ tagName: 'backend@0.30.0', isDraft: true },
			{ tagName: 'backend@0.29.0-rc.1', isPrerelease: false },
			{ tagName: 'backend@0.28.0', isPrerelease: true },
			{ tagName: 'backend@0.26.2' }
		]),
		'backend@0.27.0'
	);
	assert.equal(newestBackendRelease([{ tagName: 'web@1.0.0' }]), null);
	const bin = mkdtempSync(join(tmpdir(), 'plan-env-gh-'));
	writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho '[{"tagName":"backend@0.26.2","isDraft":false,"isPrerelease":false},{"tagName":"web@0.22.0","isDraft":false,"isPrerelease":false}]'\n`);
	chmodSync(join(bin, 'gh'), 0o755);
	const { code, out } = runCli(['--plan-json', writePlan(plan(lambda('backend', apiEnv({ ASSISTANT_PROVIDER: 'anthropic' }), { before: apiEnv() })))], { env: { PATH: `${bin}:${process.env.PATH}` } });
	assert.equal(code, 1, out);
	assert.match(out, /Live backend: backend@0\.26\.2 \(the newest published release/);
});

test("this checkout's production.ts loads and checks, roles and runtime secrets included", async () => {
	const release = await loadReleaseCheck(repo, 'backend@0.28.0');
	assert.ok(release.roles.includes('api') && release.roles.includes('model'));
	assert.ok(release.secretNames('api').includes('AUTH_JWT_SECRET'));
	// A local default the API refuses in production, among the rest the plan leaves unset.
	const { lines, failures } = checkPlan(lambdaEnvChanges(plan(lambda('backend', { MAIL_TRANSPORT: 'log' }, { before: {} }))), release);
	assert.ok(failures > 0);
	assert.ok(lines.some((l) => /api \(aws_lambda_function\.backend\): MAIL_TRANSPORT /.test(l)), lines.join('\n'));
	assert.ok(!lines.some((l) => /AUTH_JWT_SECRET/.test(l)), 'a runtime secret key is never reported unset');
});

test('a missing tag or an unparseable plan is a usage error that quotes nothing', () => {
	const p = writePlan(plan());
	assert.equal(runCli(['--plan-json', p, '--release', 'backend@9.9.9']).code, 2);
	const dir = mkdtempSync(join(tmpdir(), 'plan-env-bad-'));
	writeFileSync(join(dir, 'p.json'), `{"x": "${PEPPER}"`);
	const bad = runCli(['--plan-json', join(dir, 'p.json'), '--release', 'backend@0.27.0']);
	assert.equal(bad.code, 2);
	assert.match(bad.out, /not JSON/);
	assert.ok(!bad.out.includes(PEPPER));
});

test('preapply-check.sh --plan pipes terraform show -json into the check; --plan-json reads a file', () => {
	const bin = mkdtempSync(join(tmpdir(), 'plan-env-tf-'));
	const json = writePlan(plan(lambda('backend', apiEnv({ ASSISTANT_PROVIDER: 'anthropic' }), { before: apiEnv() })));
	// A fake terraform: `-chdir=… show -json <plan>` prints the plan's JSON.
	writeFileSync(join(bin, 'terraform'), `#!/bin/sh\n[ "$2" = show ] && [ "$3" = -json ] && [ -f "$4" ] || exit 9\nexec cat ${json}\n`);
	chmodSync(join(bin, 'terraform'), 0o755);
	const planFile = join(bin, 'prod.tfplan');
	writeFileSync(planFile, 'binary plan');
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
	// The releases come from the test repo, not this checkout (PLAN_ENV_CHECK_REPO).
	const sh = (args) => spawnSync('bash', [preapply, ...args], { encoding: 'utf8', env: { ...env, PLAN_ENV_CHECK_REPO: repo } });
	const viaPlan = sh(['--profile', 'water-management', '--plan', planFile, '--release', 'backend@0.26.2']);
	assert.equal(viaPlan.status, 1, viaPlan.stdout + viaPlan.stderr);
	assert.match(viaPlan.stdout, /Plan checks: .*prod\.tfplan, profile water-management/);
	assert.match(viaPlan.stdout, /FAIL {2}plan-env {7}api .*ASSISTANT_PROVIDER/);
	const viaJson = sh(['--plan-json', json, '--release', 'backend@0.27.0']);
	assert.equal(viaJson.status, 0, viaJson.stdout + viaJson.stderr);
	assert.match(viaJson.stdout, /PASS {2}plan-env {7}api/);
	assert.equal(sh(['--plan', planFile, '--plan-json', json]).status, 2);
	assert.equal(sh(['--release', 'backend@0.27.0']).status, 2);
	// terraform failing is a usage error, not a pass.
	writeFileSync(join(bin, 'terraform'), '#!/bin/sh\nexit 1\n');
	const tfFails = sh(['--plan', planFile, '--release', 'backend@0.26.2']);
	assert.equal(tfFails.status, 2, tfFails.stdout + tfFails.stderr);
	assert.match(tfFails.stderr, /terraform show -json failed/);
});
