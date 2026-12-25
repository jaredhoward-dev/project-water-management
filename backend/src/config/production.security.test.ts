// Production config fails closed (config/production.ts, docs/security.md §
// Production configuration). Built from live inventories, not hand lists:
//   * the settings each Lambda can read: every `process.env.X` in the modules
//     esbuild reaches from its entry point, each of which must be classified;
//   * what Terraform sets: each aws_lambda_function's environment block in
//     infra/*.tf, plus the keys of its runtime secret (local.runtime_secrets
//     in infra/secrets.tf, config/runtimeSecrets.ts), which together must set
//     every setting production requires, and no secret key may be in an
//     environment block;
//   * the local defaults: every value in the committed backend/.env.development,
//     each of which a Lambda that checks that setting must refuse.
// Positive control: the production-shaped env (the same keys Terraform sets)
// starts every Lambda, entry point included.
//
// One esbuild build serves both: the inventory reads its metafile, and the
// entry-point tests import its bundles natively, a fresh copy each time, the
// way a Lambda cold start loads one. Not through vitest's module runner: that
// would transform the whole backend and the engine's source (~3 s of CPU on
// the shared Vite server alone, far more beside every other file in a full
// `pnpm test`), which is what made this file time out on a loaded machine.
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeRuntime } from '../__tests__/lambdaRuntime.js';
import { assistantConfig } from '../assistant/config.js';
import { billingProviderName } from '../billing/provider.js';
import { generateFeedCredentialKeys } from '../feeds/credential.js';
import { assertLambdaEnv, assertProductionEnv, COMMITTED_FEED_CREDENTIAL_PUBLIC_KEYS, productionEnvProblems, ROLES, type Role, SETTINGS } from './production.js';
import { RUNTIME_SECRETS } from './runtimeSecrets.js';
import { COVERAGE_SLOWDOWN } from '../__tests__/coverageSlowdown.js';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const BACKEND = fileURLToPath(new URL('../..', import.meta.url));
const INFRA = fileURLToPath(new URL('../../../infra/', import.meta.url));

const ENTRY: Record<Role, string> = {
	api: 'lambda.ts',
	worker: 'lambda-worker.ts',
	fetcher: 'lambda-fetcher.ts',
	renderer: 'lambda-renderer.ts',
	migrate: 'lambda-migrate.ts',
	assistant: 'lambda-assistant.ts',
	model: 'lambda-model.ts'
};
/** Terraform's aws_lambda_function resource for each role. */
const TF_RESOURCE: Record<string, Role> = {
	backend: 'api',
	worker: 'worker',
	fetcher: 'fetcher',
	renderer: 'renderer',
	migrate: 'migrate',
	assistant: 'assistant',
	assistant_model: 'model'
};
/** Lambdas that run none of the backend's code, so none of SETTINGS applies (with why). */
const NOT_BACKEND: Record<string, string> = {
	ingest: 'the Python mirror ingest job (ingest/, issue #604): its own settings, checked by ingest/lambda_handler.py'
};
/** Read by the runtime, the test runner or a dependency (the Anthropic SDK's base URL), not by our code: classified, but no module mentions them. */
const RUNTIME = new Set(['NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'VITEST', 'ANTHROPIC_BASE_URL']);

// Production-shaped values, as Terraform renders them (keys must match infra/*.tf exactly; checked below):
// PROD is each environment block, PROD_SECRETS each runtime secret's JSON.
const SITE = 'https://water.example.org';
const SQS = (name: string) => `https://sqs.af-south-1.amazonaws.com/000000000000/water-management-${name}`;
const DB_URL = `postgresql://water_app:${'a1'.repeat(16)}@water-management.abc123.af-south-1.rds.amazonaws.com:5432/water?sslmode=verify-full`;
const CA = '/var/task/rds-global-bundle.pem';
const SECRET_ARN = (role: string) => `arn:aws:secretsmanager:af-south-1:000000000000:secret:water-management/runtime/${role}-AbCdEf`;
const runtimeSecret = (role: string) => ({ RUNTIME_SECRET_ARN: SECRET_ARN(role), RUNTIME_SECRET_VERSION: '00000000-0000-0000-0000-000000000000' });
// The report-download key pair, generated per run (the API checks at cold start that they pair).
const pemPair = () =>
	generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const SIGNING = pemPair();
// The station API feeds' sealing pair (issue #784), generated per run as the operator does (pnpm gen:feed-credential-key).
const FEED_KEYS = generateFeedCredentialKeys();
const PROD_SECRETS: Record<Role, Record<string, string>> = {
	// The Stripe pair because PROD.api runs BILLING_PROVIDER=stripe, the stricter side (Terraform writes them only then, infra/secrets.tf).
	api: {
		DATABASE_URL: DB_URL,
		AUTH_JWT_SECRET: 'f'.repeat(64),
		CLOUDFRONT_SHARED_SECRET: 'c'.repeat(48),
		CLOUDFRONT_PRIVATE_KEY: SIGNING.privateKey,
		APP_ENCRYPTION_KEY: 'e'.repeat(64),
		STRIPE_SECRET_KEY: `rk_live_${'a'.repeat(24)}`,
		BILLING_WEBHOOK_SECRET: `whsec_${'w'.repeat(32)}`
	},
	worker: { DATABASE_URL: `${DB_URL}&application_name=worker`, AUTH_JWT_SECRET: 'f'.repeat(64), ALERTS_TOKEN_SECRET: 'a'.repeat(48) },
	fetcher: { FEED_CREDENTIAL_PRIVATE_KEY: FEED_KEYS.privateKey },
	renderer: {},
	migrate: { WATER_APP_PASSWORD: 'a1'.repeat(16) },
	assistant: { DATABASE_URL: `${DB_URL}&application_name=assistant`, AUTH_JWT_SECRET: 'f'.repeat(64), CLOUDFRONT_SHARED_SECRET: 'c'.repeat(48) },
	// A key of the Anthropic API's shape, made up (never a real one in the repo).
	model: { ANTHROPIC_API_KEY: `sk-ant-${'k'.repeat(40)}` }
};
/** The assistant's model: the Anthropic API's bare id (var.assistant_model_id), which the proxy calls and the assistant prices. */
const MODEL = 'claude-sonnet-5-5';
/** The model proxy Lambda the assistant invokes (infra/assistant.tf). */
const MODEL_FUNCTION = 'water-management-assistant-model';
const PROD: Record<Role, Record<string, string>> = {
	api: {
		...runtimeSecret('api'),
		ALLOWED_ORIGINS: SITE,
		COOKIE_SECURE: 'true',
		NODE_EXTRA_CA_CERTS: CA,
		DB_POOL_MAX: '2',
		SIGNUP_OPEN: 'false',
		// Stripe (the stricter side; Terraform's default is manual, var.billing_provider): the API then needs both Stripe secrets.
		BILLING_PROVIDER: 'stripe',
		BILLING_ENVIRONMENT: 'icwbt.example.com',
		// Enforcement and the reverse trial on (Terraform's defaults are both off; infra/variables.tf refuses the trial alone).
		BILLING_ENFORCED: 'true',
		REVERSE_TRIAL: 'true',
		MAIL_TRANSPORT: 'ses',
		MAIL_FROM: 'IC-WBT <no-reply@water.example.org>',
		SITE_URL: SITE,
		SES_CONFIGURATION_SET: 'water-management',
		JOB_TRANSPORT: 'sqs',
		JOBS_QUEUE_URL: SQS('jobs'),
		FEED_SOURCE: 'live',
		CHIRPS_SOURCE: 'chc',
		COPY_FINAL_LAG_DAYS: '75',
		ET_OBSERVATIONS: 'off',
		FUTURE_YIELD: 'off',
		// Station API feeds on (the positive control covers the stricter side): the API seals with the public key.
		STATION_API_FEEDS: 'on',
		FEED_CREDENTIAL_PUBLIC_KEY: FEED_KEYS.publicKey,
		STORAGE: 's3',
		REPORTS_BUCKET: 'water-management-reports-000000000000',
		PACKS_BUCKET: 'water-management-packs-000000000000',
		REPORT_DOWNLOADS: 'cloudfront',
		CLOUDFRONT_KEY_PAIR_ID: 'K2JCJMDEHXQW5F',
		CLOUDFRONT_PUBLIC_KEY: SIGNING.publicKey,
		DEM_URL: 's3://water-management-tiles-000000000000/tiles/terrain.pmtiles',
		WATER_URL: 's3://water-management-tiles-000000000000/tiles/water.pmtiles',
		// The assistant's status (GET /projects/:id/assistant) is the API's: the same values as the assistant's own.
		ASSISTANT_PROVIDER: 'anthropic',
		ASSISTANT_MODEL: MODEL,
		ASSISTANT_TOKENS_PER_MONTH: '2000000',
		ASSISTANT_TOKENS_PER_USER_MONTH: '1000000',
		ASSISTANT_TOKENS_PER_MONTH_TOTAL: '25000000',
		ASSISTANT_MESSAGES_PER_HOUR: '30'
	},
	worker: {
		...runtimeSecret('worker'),
		DB_POOL_MAX: '2',
		NODE_EXTRA_CA_CERTS: CA,
		FEED_FETCHER: 'sqs',
		FETCH_REQUESTS_QUEUE_URL: SQS('fetch-requests.fifo'),
		INGEST_RESULTS_QUEUE_ARN: 'arn:aws:sqs:af-south-1:000000000000:water-management-ingest-results',
		// Station API feeds' own queue (infra/feeds.tf, "Station fetches apart"), set while they are on, as here.
		STATION_FETCH_REQUESTS_QUEUE_URL: SQS('station-fetch-requests.fifo'),
		FEED_SOURCE: 'live',
		CHIRPS_SOURCE: 'chc',
		DWS_SOURCE: 'live',
		DWS_WEEKLY: 'off',
		STATION_API_FEEDS: 'on',
		DAM_OBSERVATIONS: 'off',
		DAM_OBSERVATIONS_S1: 'off',
		ET_OBSERVATIONS: 'off',
		FUTURE_YIELD: 'off',
		MIRROR_URL: 's3://water-management-mirror-000000000000',
		BILLING_ENFORCED: 'true',
		REPORT_RENDERER: 'sqs',
		RENDER_REQUESTS_QUEUE_URL: SQS('render-requests'),
		RENDER_CONCURRENCY: '2',
		STORAGE: 's3',
		REPORTS_BUCKET: 'water-management-reports-000000000000',
		PACKS_BUCKET: 'water-management-packs-000000000000',
		MAIL_TRANSPORT: 'ses',
		MAIL_FROM: 'IC-WBT <no-reply@water.example.org>',
		SITE_URL: SITE,
		SES_CONFIGURATION_SET: 'water-management',
		ALERTS_ENABLED: 'true',
		ALERTS_DAILY_CAP: '5',
		MAIL_EVENTS_QUEUE_ARN: 'arn:aws:sqs:af-south-1:000000000000:water-management-mail-events',
		JOBS_QUEUE_ARN: 'arn:aws:sqs:af-south-1:000000000000:water-management-jobs',
		RENDER_RESULTS_QUEUE_ARN: 'arn:aws:sqs:af-south-1:000000000000:water-management-render-results',
		DEM_URL: 's3://water-management-tiles-000000000000/tiles/terrain.pmtiles',
		OPERATOR_EMAIL: 'operator@water.example.org'
	},
	// FEEDS_CONTACT: an address on a real domain (reserved ones are refused); the operator's own goes in their tfvars, never the repo.
	fetcher: {
		// Its runtime secret (the credential-opening key) only while station API feeds are on, as here (infra/secrets.tf).
		...runtimeSecret('fetcher'),
		STATION_API_FEEDS: 'on',
		FEED_CREDENTIAL_PUBLIC_KEY: FEED_KEYS.publicKey,
		FEED_SOURCE: 'live',
		INGEST_RESULTS_QUEUE_URL: SQS('ingest-results'),
		MIRROR_URL: 's3://water-management-mirror-000000000000',
		FEEDS_CONTACT: 'ops@icwbt.jaredhoward.com',
		DAM_OBSERVATIONS_S2: 'off',
		DAM_OBSERVATIONS_S1: 'off'
	},
	renderer: {
		RENDER_SITE_URL: SITE,
		RENDER_API_URL: `${SITE}/api`,
		REPORT_RENDER_TIMEOUT_MS: '100000',
		STORAGE: 's3',
		REPORTS_BUCKET: 'water-management-reports-000000000000',
		PACKS_BUCKET: 'water-management-packs-000000000000',
		RENDER_RESULTS_QUEUE_URL: SQS('render-results')
	},
	migrate: {
		DB_HOST: 'water-management.abc123.af-south-1.rds.amazonaws.com',
		DB_PORT: '5432',
		DB_NAME: 'water',
		MASTER_SECRET_ARN: 'arn:aws:secretsmanager:af-south-1:000000000000:secret:rds!db-0000-AbCdEf',
		...runtimeSecret('migrate'),
		NODE_EXTRA_CA_CERTS: CA,
		REFERENCE_BUCKET: 'water-management-reference-000000000000',
		NODE_OPTIONS: '--max-old-space-size=2556',
		BILLING_ENFORCED: 'false'
	},
	assistant: {
		...runtimeSecret('assistant'),
		ALLOWED_ORIGINS: SITE,
		COOKIE_SECURE: 'true',
		NODE_EXTRA_CA_CERTS: CA,
		DB_POOL_MAX: '1',
		FEED_SOURCE: 'live',
		FUTURE_YIELD: 'off',
		BILLING_ENFORCED: 'true',
		ASSISTANT_PROVIDER: 'anthropic',
		ASSISTANT_MODEL: MODEL,
		ASSISTANT_MODEL_FUNCTION: MODEL_FUNCTION,
		ASSISTANT_TOKENS_PER_MONTH: '2000000',
		ASSISTANT_TOKENS_PER_USER_MONTH: '1000000',
		ASSISTANT_TOKENS_PER_MONTH_TOTAL: '25000000',
		ASSISTANT_MESSAGES_PER_HOUR: '30',
		ASSISTANT_MAX_HOPS: '6',
		ASSISTANT_MAX_TURN_TOKENS: '150000',
		ASSISTANT_MAX_TOOL_CALLS_PER_HOP: '4',
		ASSISTANT_MAX_OUTPUT_TOKENS: '1024',
		ASSISTANT_MAX_TOOL_RESULT_CHARS: '12000',
		ASSISTANT_MAX_INPUT_CHARS: '40000',
		ASSISTANT_KEEPALIVE_SECONDS: '15',
		ASSISTANT_FREE_USD_PER_DAY: '0.3',
		ASSISTANT_FREE_MESSAGES_PER_DAY: '20',
		ASSISTANT_FREE_POOL_USD_PER_MONTH: '30',
		ASSISTANT_TURN_SECONDS: '105'
	},
	// The model proxy (lambda-model.ts): outside the VPC, its key in its runtime secret, the assistant's model and output cap.
	model: {
		...runtimeSecret('model'),
		ASSISTANT_PROVIDER: 'anthropic',
		ASSISTANT_MODEL: MODEL,
		ASSISTANT_MAX_OUTPUT_TOKENS: '1024'
	}
};

/** A Lambda's environment once its runtime secret is loaded (the shape the config check sees). */
const prod = (role: Role, patch: Record<string, string | undefined> = {}) => {
	const env: Record<string, string | undefined> = { ...PROD[role], ...PROD_SECRETS[role], AWS_LAMBDA_FUNCTION_NAME: `water-management-${role}`, ...patch };
	for (const [k, v] of Object.entries(patch)) if (v === undefined) delete env[k];
	return env;
};
const problemNames = (role: Role, env: Record<string, string | undefined>) => productionEnvProblems(role, env).map((p) => p.split(' ')[0]);
/** The fetcher as Terraform renders it with station API feeds off: no runtime secret, no key (infra/secrets.tf). */
const FETCHER_STATION_OFF = { STATION_API_FEEDS: 'off', FEED_CREDENTIAL_PRIVATE_KEY: undefined, RUNTIME_SECRET_ARN: undefined, RUNTIME_SECRET_VERSION: undefined };

/** Whether `name` must be set for `role` (its check refuses unset). */
const requiredFor = (role: Role, name: string) => !!SETTINGS[name]?.checks?.[role]?.(undefined);

// --- Live inventories -----------------------------------------------------------------------

/** Env names read by the source modules each entry point reaches. */
const reachable = {} as Record<Role, Map<string, Set<string>>>;
/** The source modules (backend-relative paths, src/…) each entry point's bundle holds. */
const modules = {} as Record<Role, Set<string>>;
/** Each entry point's bundle (a file: URL), and a loader that imports one natively (see the header). */
const bundle = {} as Record<Role, string>;
let nativeImport: (url: string) => Promise<Record<string, unknown>>;
let outDir: string;
/** Where the bundles' stand-in for config/secretsManager.ts finds the test's Secrets Manager (stubSecretsManager below). */
const SECRETS_HOOK = '__productionSecurityTestGetSecretString';
beforeAll(async () => {
	const { build } = await import('esbuild');
	// Under node_modules: vitest leaves a module there to Node, so load.mjs's import() is Node's own. Bare imports resolve from backend/node_modules.
	mkdirSync(`${BACKEND}node_modules/.cache`, { recursive: true });
	outDir = mkdtempSync(`${BACKEND}node_modules/.cache/production-security-`);
	writeFileSync(`${outDir}/load.mjs`, 'export const load = (url) => import(url);\n');
	({ load: nativeImport } = (await import(/* @vite-ignore */ pathToFileURL(`${outDir}/load.mjs`).href)) as { load: typeof nativeImport });
	// All five in one build, with the flags infra/scripts/package-lambdas.sh bundles them with (less the minifying).
	const out = await build({
		entryPoints: Object.fromEntries(ROLES.map((role) => [role, `${SRC}${ENTRY[role]}`])),
		outdir: outDir,
		absWorkingDir: BACKEND, // the metafile's paths are relative to it, wherever vitest runs from
		outExtension: { '.js': '.mjs' },
		bundle: true,
		platform: 'node',
		target: 'node24',
		format: 'esm',
		external: ['playwright-core'],
		banner: { js: "import{createRequire}from'module';const require=createRequire(import.meta.url);" },
		metafile: true,
		logLevel: 'silent',
		plugins: [
			{
				// The bundles' Secrets Manager is the test's (it never reaches AWS); the inventory still reads the real file from disk.
				name: 'test-secrets-manager',
				setup(b) {
					b.onLoad({ filter: /[\\/]config[\\/]secretsManager\.ts$/ }, () => ({
						contents: `export const getSecretString = (...args) => globalThis.${SECRETS_HOOK}(...args);`,
						loader: 'js'
					}));
				}
			}
		]
	});
	for (const role of ROLES) {
		const [outfile, output] = Object.entries(out.metafile.outputs).find(([f]) => f.endsWith(`/${role}.mjs`))!;
		bundle[role] = pathToFileURL(`${BACKEND}${outfile}`).href;
		const names = new Map<string, Set<string>>();
		const files = Object.keys(output.inputs).filter((f) => !f.includes('node_modules') && f.endsWith('.ts'));
		for (const file of files) {
			const src = readFileSync(`${BACKEND}${file}`, 'utf8');
			// process.env.X, env.X (a function taking `env = process.env`), requireEnv('X').
			for (const m of src.matchAll(/\b(?:process\.env|env)\.([A-Z][A-Z0-9_]*)\b|requireEnv\('([A-Z][A-Z0-9_]*)'\)/g)) {
				const name = (m[1] ?? m[2])!;
				if (!names.has(name)) names.set(name, new Set());
				names.get(name)!.add(file);
			}
			// A computed read (process.env[name]) can't be inventoried: only requireEnv may do it.
			const computed = [...src.matchAll(/process\.env\[(?!name\])/g)];
			expect(computed, `${file} reads process.env[…] with a computed name; read settings by name so they can be classified`).toEqual([]);
		}
		expect(files.some((f) => f.endsWith(`src/${ENTRY[role]}`))).toBe(true);
		reachable[role] = names;
		modules[role] = new Set(files);
	}
}, 60_000 * COVERAGE_SLOWDOWN);
afterAll(() => {
	if (outDir) rmSync(outDir, { recursive: true, force: true });
});

/** Each Lambda's environment block in infra/*.tf: key → literal value, or null for an expression. */
function terraformEnv(): Record<Role, Map<string, string | null>> {
	const out = {} as Record<Role, Map<string, string | null>>;
	for (const file of readdirSync(INFRA).filter((f) => f.endsWith('.tf'))) {
		const tf = readFileSync(`${INFRA}${file}`, 'utf8');
		for (const m of tf.matchAll(/^resource "aws_lambda_function" "([a-z_]+)" \{$/gm)) {
			if (m[1]! in NOT_BACKEND) continue;
			const role = TF_RESOURCE[m[1]!];
			expect(role, `infra/${file}: aws_lambda_function.${m[1]} is a Lambda this test doesn't know; add it to TF_RESOURCE and give it a role`).toBeDefined();
			const body = tf.slice(m.index!, tf.indexOf('\n}\n', m.index!));
			const lines = body.split('\n');
			// `variables = { … }`, or `variables = merge({ … }, <cond> ? { … } : {})` for settings Terraform sets only
			// under a switch (the worker's FEED_FETCHER while per-feed fetching is on, infra/feeds.tf): every key either way.
			const start = lines.findIndex((l) => /^\s*variables = (\{|merge\()$/.test(l));
			expect(start, `aws_lambda_function.${m[1]} has no environment variables block`).toBeGreaterThan(0);
			const merged = lines[start]!.trim().endsWith('merge(');
			const vars = new Map<string, string | null>();
			for (const line of lines.slice(start + 1)) {
				if (merged ? /^\s*\)$/.test(line) : /^\s*\}$/.test(line)) break;
				const kv = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line);
				if (!kv) continue; // a comment or a blank line
				const literal = /^"([^"$]*)"$/.exec(kv[2]!);
				vars.set(kv[1]!, literal ? literal[1]! : null);
			}
			out[role!] = vars;
		}
	}
	return out;
}

/** The keys of each role's runtime secret in infra/secrets.tf (local.runtime_secrets). */
function terraformSecrets(): Record<Role, Set<string>> {
	const tf = readFileSync(`${INFRA}secrets.tf`, 'utf8');
	const start = tf.search(/^ {2}runtime_secrets = \{$/m);
	expect(start, 'infra/secrets.tf has no local.runtime_secrets').toBeGreaterThan(0);
	const block = tf.slice(start, tf.indexOf('\n  }\n', start));
	const out = Object.fromEntries(ROLES.map((r) => [r, new Set<string>()])) as Record<Role, Set<string>>;
	for (const m of block.matchAll(/^ {4}([a-z]+) = \{$([\s\S]*?)^ {4}\}$/gm)) {
		const role = m[1] as Role;
		expect(ROLES, `local.runtime_secrets.${role} is not a role`).toContain(role);
		for (const kv of m[2]!.matchAll(/^ {6}([A-Z][A-Z0-9_]*)\s*=/gm)) out[role].add(kv[1]!);
	}
	return out;
}

function devEnv(): [string, string][] {
	return readFileSync(`${BACKEND}.env.development`, 'utf8')
		.split('\n')
		.map((l) => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(l.trim()))
		.filter((m): m is RegExpExecArray => !!m)
		.map((m) => [m[1]!, m[2]!]);
}

afterEach(() => {
	vi.unstubAllEnvs();
	delete (globalThis as Record<string, unknown>)[SECRETS_HOOK];
});

describe('every setting a Lambda can read is classified', () => {
	it.each(ROLES)('%s: each process.env read it reaches is in SETTINGS', (role) => {
		const unclassified = [...reachable[role]].filter(([name]) => !(name in SETTINGS)).map(([name, files]) => `${name} (${[...files].join(', ')})`);
		expect(unclassified, 'classify each in config/production.ts SETTINGS: a production check for the Lambdas that need it, or why none is needed').toEqual([]);
		// The positive control: the inventory does see the settings this Lambda is known to read.
		expect(reachable[role].size).toBeGreaterThan(0);
	});

	it('the inventory sees known reads (positive control for the scan)', () => {
		expect(reachable.api.has('AUTH_JWT_SECRET')).toBe(true);
		expect(reachable.fetcher.has('FEED_SOURCE')).toBe(true);
		expect(reachable.api.has('FEED_SOURCE') && reachable.worker.has('FEED_SOURCE')).toBe(true);
		expect(reachable.migrate.has('MASTER_SECRET_ARN')).toBe(true);
		expect(reachable.renderer.has('RENDER_SITE_URL')).toBe(true);
	});

	// FEED_SOURCE is also which CHIRPS cell cache a process reads (feeds/cellCacheStore.ts cacheOrigin), and what the Data
	// feeds panel says the feeds read (feeds/routes.ts). A Lambda that holds either with no live check could read the fixtures'
	// rows, empty in production, while the worker merges `chc` ones: the API did, until 2026-10-25. (The renderer reaches
	// feeds/http.ts through feeds/fetch.ts but neither of these: it has no database and runs no fetch.)
	it('every Lambda that reads the cell cache or reports the feed mode refuses a FEED_SOURCE but live', () => {
		const readers = ROLES.filter((role) => modules[role].has('src/feeds/cellCacheStore.ts') || modules[role].has('src/feeds/routes.ts'));
		expect(readers).toEqual(expect.arrayContaining(['api', 'worker'])); // positive control: runs execute on both (runs/referenceCell.ts)
		for (const role of readers) {
			expect(productionEnvProblems(role, prod(role, { FEED_SOURCE: undefined })), role).toContain('FEED_SOURCE is not set (production needs live)');
			expect(productionEnvProblems(role, prod(role, { FEED_SOURCE: 'fixtures' })), role).toContain('FEED_SOURCE must be live in production');
		}
	});

	it('no stale entries: each setting is read by some Lambda (or the runtime), and each check is on a Lambda that reads it', () => {
		const all = new Set(ROLES.flatMap((r) => [...reachable[r].keys()]));
		expect(Object.keys(SETTINGS).filter((n) => !all.has(n) && !RUNTIME.has(n))).toEqual([]);
		const misplaced = ROLES.flatMap((role) =>
			Object.entries(SETTINGS)
				.filter(([name, s]) => s.checks?.[role] && !reachable[role].has(name) && !RUNTIME.has(name))
				.map(([name]) => `${role}: ${name}`)
		);
		expect(misplaced).toEqual([]);
	});
});

describe('Terraform sets what production requires', () => {
	const tf = terraformEnv();

	it('finds every Lambda', () => {
		expect(Object.keys(tf).sort()).toEqual([...ROLES].sort());
	});

	const tfSecrets = terraformSecrets();

	it.each(ROLES)('%s: every required setting is in its environment block or its runtime secret', (role) => {
		const missing = Object.keys(SETTINGS).filter((n) => requiredFor(role, n) && !tf[role].has(n) && !tfSecrets[role].has(n));
		expect(missing).toEqual([]);
	});

	it.each(ROLES)('%s: its runtime secret holds exactly RUNTIME_SECRETS, and the fixture mirrors it', (role) => {
		expect([...tfSecrets[role]].sort()).toEqual([...RUNTIME_SECRETS[role]].sort());
		expect(Object.keys(PROD_SECRETS[role]).sort()).toEqual([...RUNTIME_SECRETS[role]].sort());
		if (RUNTIME_SECRETS[role].length) expect(tf[role].has('RUNTIME_SECRET_ARN') && tf[role].has('RUNTIME_SECRET_VERSION'), role).toBe(true);
		else expect(tf[role].has('RUNTIME_SECRET_ARN'), role).toBe(false);
	});

	it('no environment block holds any secret (GetFunctionConfiguration reads them all): a denylist across every Lambda', () => {
		const denied = new Set([...Object.values(RUNTIME_SECRETS).flat(), 'DB_PASSWORD', 'MASTER_PASSWORD']);
		expect(denied.has('CLOUDFRONT_SHARED_SECRET') && denied.has('WATER_APP_PASSWORD')).toBe(true); // positive control
		const leaks = ROLES.flatMap((role) => [...tf[role].keys()].filter((k) => denied.has(k) || /SECRET(?!_ARN$|_VERSION$)|PASSWORD|PRIVATE_KEY|TOKEN$/.test(k)).map((k) => `${role}: ${k}`));
		expect(leaks).toEqual([]);
	});

	it.each(ROLES)('%s: every key it sets is a classified setting, and the fixture here mirrors it exactly', (role) => {
		expect([...tf[role].keys()].filter((k) => !(k in SETTINGS))).toEqual([]);
		expect(Object.keys(PROD[role]).sort()).toEqual([...tf[role].keys()].sort());
		// Literal values in Terraform pass the checks as they are.
		for (const [k, v] of tf[role]) if (v !== null) expect(PROD[role][k], `${role} ${k}`).toBe(v);
	});
});

describe('a production-shaped env starts every Lambda (positive control)', () => {
	it.each(ROLES)('%s', (role) => {
		expect(productionEnvProblems(role, prod(role))).toEqual([]);
		expect(() => assertProductionEnv(role, prod(role))).not.toThrow();
	});

	it('the alert kill switch may be either decision', () => {
		expect(productionEnvProblems('worker', prod('worker', { ALERTS_ENABLED: 'false' }))).toEqual([]);
	});

	it('off Lambda (no AWS_LAMBDA_FUNCTION_NAME) the entry-point check does nothing: tests and local calls', () => {
		expect(() => assertLambdaEnv('api', {})).not.toThrow();
		expect(() => assertLambdaEnv('api', { AWS_LAMBDA_FUNCTION_NAME: 'x' })).toThrow(/refusing to start the api Lambda/);
	});
});

describe('each Lambda refuses a missing or local-default setting', () => {
	it.each(ROLES)('%s: removing any required setting is refused, naming it', (role) => {
		const required = Object.keys(SETTINGS).filter((n) => requiredFor(role, n));
		expect(required.length).toBeGreaterThan(0);
		for (const name of required) {
			expect(problemNames(role, prod(role, { [name]: undefined })), `${role} without ${name}`).toContain(name);
			expect(problemNames(role, prod(role, { [name]: '  ' })), `${role} with a blank ${name}`).toContain(name);
		}
	});

	// A dev default that is also a valid production value (with why that's safe).
	const DEV_VALUE_OK: Record<string, string> = {
		ALERTS_ENABLED: 'true is a real decision in both',
		REPORTS_BUCKET: 'a name only: each role’s IAM policy grants Terraform’s bucket alone, so a wrong one fails every put',
		PACKS_BUCKET: 'a name only, as REPORTS_BUCKET: the renderer’s and the API’s roles may put, and the worker’s read, only in Terraform’s packs bucket',
		DEM_URL: 'empty in the committed file: delineation off, a valid production choice too (a local value is refused: the named local defaults below)',
		WATER_URL: 'empty in the committed file: tracing a dam off, a valid production choice too (a local value is refused, as DEM_URL)',
		ASSISTANT_PROVIDER: 'off in the committed file: the chat hidden, a valid choice on the API (its status says so); the assistant refuses it (the named local defaults below)',
		STATION_API_FEEDS: 'on in the committed file: a real decision in both; on, production then demands the keys, and refuses the committed ones (FEED_CREDENTIAL_PUBLIC_KEY, FEED_CREDENTIAL_PRIVATE_KEY are swept here)'
	};

	it.each(ROLES)('%s: every committed backend/.env.development value it checks is refused', (role) => {
		const dev = devEnv();
		expect(dev.length).toBeGreaterThan(10);
		const swept: string[] = [];
		for (const [name, value] of dev) {
			if (!SETTINGS[name]?.checks?.[role] || name in DEV_VALUE_OK) continue;
			swept.push(name);
			expect(problemNames(role, prod(role, { [name]: value })), `${role} ${name}=<dev value>`).toContain(name);
		}
		if (role !== 'migrate' && role !== 'fetcher' && role !== 'model') expect(swept.length).toBeGreaterThan(2);
	});

	it('the named local defaults', () => {
		const devJwt = new Map(devEnv()).get('AUTH_JWT_SECRET')!;
		expect(devJwt.length).toBeGreaterThanOrEqual(32); // so it's the placeholder rule that refuses it, not the length
		const cases: [Role, string, string | undefined][] = [
			['api', 'AUTH_JWT_SECRET', devJwt],
			['api', 'AUTH_JWT_SECRET', 'test-only-jwt-secret-0000000000000000000'],
			['api', 'STORAGE', 'local'],
			['api', 'REPORT_DOWNLOADS', 'presigned'],
			['api', 'REPORT_DOWNLOADS', undefined],
			['api', 'CLOUDFRONT_KEY_PAIR_ID', 'not-a-key-id'],
			['api', 'CLOUDFRONT_PRIVATE_KEY', 'c'.repeat(64)],
			['api', 'CLOUDFRONT_PUBLIC_KEY', 'c'.repeat(64)],
			['api', 'CLOUDFRONT_PUBLIC_KEY', SIGNING.privateKey],
			['worker', 'STORAGE', 'local'],
			['renderer', 'STORAGE', undefined],
			['fetcher', 'FEED_SOURCE', 'fixtures'],
			['fetcher', 'FEEDS_CONTACT', undefined],
			['fetcher', 'FEEDS_CONTACT', ''],
			['fetcher', 'FEEDS_CONTACT', 'not-an-address'],
			['fetcher', 'FEEDS_CONTACT', 'ops@localhost'],
			['fetcher', 'FEEDS_CONTACT', 'ops@example.com'],
			['fetcher', 'FEEDS_CONTACT', 'ops@feeds.example.org'],
			['fetcher', 'FEEDS_CONTACT', 'ops@water.test'],
			['fetcher', 'FEEDS_CONTACT', 'you@icwbt.jaredhoward.com'],
			['fetcher', 'FEEDS_CONTACT', 'your-email@icwbt.jaredhoward.com'],
			['fetcher', 'FEEDS_CONTACT', 'changeme@icwbt.jaredhoward.com'],
			['fetcher', 'FEEDS_CONTACT', 'ops@icwbt.jaredhoward.com)\r\nX-Evil: 1'],
			['fetcher', 'FEED_SOURCE', undefined],
			['api', 'FEED_SOURCE', undefined],
			['api', 'FEED_SOURCE', 'fixtures'],
			['worker', 'FEED_SOURCE', undefined],
			['worker', 'FEED_FETCHER', 'inline'],
			['worker', 'REPORT_RENDERER', 'inline'],
			['api', 'MAIL_TRANSPORT', 'smtp'],
			['worker', 'MAIL_TRANSPORT', undefined],
			['worker', 'MAIL_FROM', 'IC-WBT <no-reply@localhost>'],
			['api', 'JOB_TRANSPORT', 'inprocess'],
			['api', 'JOB_TRANSPORT', 'memory'],
			['api', 'JOBS_QUEUE_URL', undefined],
			['renderer', 'RENDER_SITE_URL', 'http://localhost:7777'],
			['renderer', 'RENDER_API_URL', 'https://127.0.0.1:3001'],
			['renderer', 'RENDER_SITE_URL', 'http://water.example.org'],
			['worker', 'RENDER_SITE_URL', 'http://localhost:7777'],
			['api', 'API_PUBLIC_URL', 'http://localhost:3001'],
			['api', 'SITE_URL', 'http://localhost:7777'],
			['api', 'ALLOWED_ORIGINS', `${SITE},http://localhost:7777`],
			['api', 'COOKIE_SECURE', 'false'],
			['api', 'DATABASE_URL', 'postgresql://water_app:water_app@127.0.0.1:5434/water'],
			['api', 'DATABASE_URL', DB_URL.replace('?sslmode=verify-full', '')],
			['worker', 'DATABASE_URL', DB_URL.replace(`:${'a1'.repeat(16)}@`, ':water_app@')],
			['worker', 'ALERTS_ENABLED', undefined],
			['worker', 'ALERTS_ENABLED', 'yes'],
			['worker', 'ALERTS_TOKEN_SECRET', 'dev-only-alerts-token-secret-000000000'],
			['worker', 'MAIL_EVENTS_QUEUE_ARN', undefined],
			['api', 'VITEST', 'true'],
			['worker', 'PASSWORD_HASH_FAST', '1'],
			['api', 'SIGNUP_THROTTLE', 'off'],
			['api', 'SIGNUP_OPEN', 'yes'],
			// The billing webhook (issue #641 Phase 3): the mock, whose dev key is committed, is refused by name.
			// Unset is manual on Lambda (billing/provider.ts), so it is taken (the release-before-apply test below).
			['api', 'BILLING_PROVIDER', 'mock'],
			['api', 'BILLING_PROVIDER', ' mock '],
			['api', 'BILLING_PROVIDER', 'stripe_billing'],
			['api', 'DB_POOL_MAX', 'two'],
			['api', 'DB_POOL_MAX', '0'],
			['api', 'DB_POOL_MAX', '1.5'],
			['worker', 'DB_POOL_MAX', undefined],
			['migrate', 'MASTER_SECRET_ARN', undefined],
			['migrate', 'DB_HOST', 'localhost'],
			['migrate', 'WATER_APP_PASSWORD', 'water_app'],
			['migrate', 'NODE_EXTRA_CA_CERTS', undefined],
			['api', 'DEM_URL', 'fixtures/dem/synthetic-dem.pmtiles'],
			['api', 'DEM_URL', 'http://localhost:9002/tiles/terrain.pmtiles'],
			['api', 'DEM_URL', 'https://127.0.0.1/terrain.pmtiles'],
			['worker', 'DEM_URL', 'fixtures/dem/synthetic-dem.pmtiles'],
			['worker', 'DEM_URL', 'http://localhost:9002/tiles/terrain.pmtiles'],
			['api', 'WATER_URL', 'fixtures/water/synthetic-water.pmtiles'],
			['api', 'WATER_URL', 'http://localhost:9002/tiles/water.pmtiles'],
			['assistant', 'ASSISTANT_PROVIDER', undefined],
			['assistant', 'ASSISTANT_PROVIDER', 'off'],
			['assistant', 'ASSISTANT_PROVIDER', 'mock'],
			['assistant', 'ASSISTANT_PROVIDER', 'ollama'],
			['assistant', 'ASSISTANT_PROVIDER', 'bedrock'],
			['api', 'ASSISTANT_PROVIDER', 'mock'],
			['api', 'ASSISTANT_PROVIDER', 'mock'],
			['api', 'ASSISTANT_PROVIDER', 'ollama'],
			['assistant', 'ASSISTANT_MODEL', undefined],
			['assistant', 'ASSISTANT_MODEL', 'qwen2.5-coder:7b'],
			['assistant', 'ASSISTANT_MODEL', 'global.anthropic.claude-sonnet-5-5'],
			['assistant', 'ASSISTANT_MODEL', 'anthropic.claude-sonnet-5-5-v1:0'],
			// The assistant has no route to the internet: it must invoke the proxy, and only the proxy calls the API.
			['assistant', 'ASSISTANT_MODEL_FUNCTION', undefined],
			['assistant', 'ASSISTANT_MODEL_FUNCTION', 'not a function name'],
			['api', 'ASSISTANT_MODEL_FUNCTION', MODEL_FUNCTION],
			['model', 'ASSISTANT_MODEL_FUNCTION', MODEL_FUNCTION],
			// The proxy: the anthropic provider on a bare model id, with a key of the API's shape and nowhere else to send it.
			['model', 'ASSISTANT_PROVIDER', undefined],
			['model', 'ASSISTANT_PROVIDER', 'off'],
			['model', 'ASSISTANT_PROVIDER', 'mock'],
			['model', 'ASSISTANT_PROVIDER', 'bedrock'],
			['model', 'ASSISTANT_MODEL', undefined],
			['model', 'ASSISTANT_MODEL', 'global.anthropic.claude-sonnet-5-5'],
			['model', 'ASSISTANT_MODEL', 'qwen2.5-coder:7b'],
			['model', 'ASSISTANT_MAX_OUTPUT_TOKENS', undefined],
			['model', 'ASSISTANT_MAX_OUTPUT_TOKENS', '100000'],
			['model', 'ANTHROPIC_API_KEY', undefined],
			['model', 'ANTHROPIC_API_KEY', 'not-a-key'],
			['model', 'ANTHROPIC_API_KEY', `sk-ant-${'k'.repeat(20)} ${'k'.repeat(20)}`],
			['model', 'ANTHROPIC_API_KEY', 'sk-ant-short'],
			['model', 'ANTHROPIC_API_KEY', 'dev-only-anthropic-key-000000000000000000'],
			['model', 'ANTHROPIC_BASE_URL', 'https://proxy.example.com'],
			['model', 'OLLAMA_URL', 'https://ollama.example.com'],
			['api', 'ASSISTANT_MODEL', 'qwen2.5-coder:7b'],
			['assistant', 'ASSISTANT_TOKENS_PER_MONTH', 'lots'],
			['assistant', 'ASSISTANT_TOKENS_PER_MONTH', '0'],
			['assistant', 'ASSISTANT_TOKENS_PER_MONTH', undefined],
			['api', 'ASSISTANT_TOKENS_PER_MONTH', '2e6x'],
			['assistant', 'ASSISTANT_MESSAGES_PER_HOUR', '-1'],
			['assistant', 'ASSISTANT_MAX_HOPS', '1.5'],
			['assistant', 'ASSISTANT_KEEPALIVE_SECONDS', '60'],
			['assistant', 'ASSISTANT_KEEPALIVE_SECONDS', '0'],
			['assistant', 'ASSISTANT_TURN_SECONDS', 'long'],
			['assistant', 'ANTHROPIC_API_KEY', 'sk-ant-0000'],
			['api', 'ANTHROPIC_API_KEY', 'sk-ant-0000'],
			// A dev provider's host, which an environment change alone must never point a Lambda at.
			['assistant', 'ANTHROPIC_BASE_URL', 'https://proxy.example.com'],
			['api', 'ANTHROPIC_BASE_URL', 'https://proxy.example.com'],
			['assistant', 'OLLAMA_URL', 'https://ollama.example.com'],
			['api', 'OLLAMA_URL', 'http://localhost:11434'],
			// The caps: every one set on the assistant, and within the bounds infra/variables.tf validates.
			['assistant', 'ASSISTANT_TOKENS_PER_MONTH', '20000001'],
			['assistant', 'ASSISTANT_TOKENS_PER_USER_MONTH', undefined],
			['assistant', 'ASSISTANT_TOKENS_PER_USER_MONTH', '0'],
			['assistant', 'ASSISTANT_TOKENS_PER_MONTH_TOTAL', undefined],
			['assistant', 'ASSISTANT_TOKENS_PER_MONTH_TOTAL', '200000001'],
			['api', 'ASSISTANT_TOKENS_PER_MONTH_TOTAL', 'all'],
			['assistant', 'ASSISTANT_MESSAGES_PER_HOUR', '121'],
			['assistant', 'ASSISTANT_MAX_HOPS', '13'],
			['assistant', 'ASSISTANT_MAX_TURN_TOKENS', undefined],
			['assistant', 'ASSISTANT_MAX_TURN_TOKENS', '9999'],
			['assistant', 'ASSISTANT_MAX_TOOL_CALLS_PER_HOP', undefined],
			['assistant', 'ASSISTANT_MAX_TOOL_CALLS_PER_HOP', '11'],
			['assistant', 'ASSISTANT_MAX_OUTPUT_TOKENS', undefined],
			['assistant', 'ASSISTANT_MAX_OUTPUT_TOKENS', '100000'],
			['assistant', 'ASSISTANT_MAX_TOOL_RESULT_CHARS', '999'],
			['assistant', 'ASSISTANT_MAX_INPUT_CHARS', '1000000'],
			// The dollar caps (336): checked when set (unset is the code default, the figures Terraform writes).
			['assistant', 'ASSISTANT_FREE_USD_PER_DAY', '16'],
			['assistant', 'ASSISTANT_FREE_MESSAGES_PER_DAY', '1.5'],
			['assistant', 'ASSISTANT_FREE_POOL_USD_PER_MONTH', '-1'],
			['assistant', 'ASSISTANT_FREE_USD_PER_DAY', '-0.3'],
			['assistant', 'ASSISTANT_FREE_USD_PER_DAY', 'lots'],
			['assistant', 'ASSISTANT_FREE_MESSAGES_PER_DAY', '0'],
			['assistant', 'ASSISTANT_FREE_POOL_USD_PER_MONTH', '10001'],
			['assistant', 'DB_POOL_MAX', undefined],
			['assistant', 'ALLOWED_ORIGINS', 'http://localhost:7777'],
			['assistant', 'CLOUDFRONT_SHARED_SECRET', undefined],
			['assistant', 'FEED_SOURCE', 'fixtures']
		];
		for (const [role, name, value] of cases) expect(problemNames(role, prod(role, { [name]: value })), `${role} ${name}=${value}`).toContain(name);
	});

	it('the assistant invokes the proxy, the proxy calls the API, and the API may keep the chat off or name the model without calling it (positive controls for the assistant refusals)', () => {
		// The proxy by name or by ARN.
		for (const v of [MODEL_FUNCTION, 'arn:aws:lambda:af-south-1:000000000000:function:water-management-assistant-model'])
			expect(problemNames('assistant', prod('assistant', { ASSISTANT_MODEL_FUNCTION: v })), v).toEqual([]);
		// Bare Anthropic API ids, on all three.
		for (const v of [MODEL, 'claude-haiku-4-5', 'claude-opus-5-5'])
			for (const role of ['assistant', 'model', 'api'] as const) expect(problemNames(role, prod(role, { ASSISTANT_MODEL: v })), `${role} ${v}`).toEqual([]);
		// The API: released before the apply that sets them, it starts with the chat off.
		expect(problemNames('api', prod('api', { ASSISTANT_PROVIDER: undefined, ASSISTANT_MODEL: undefined, ASSISTANT_TOKENS_PER_MONTH: undefined, ASSISTANT_MESSAGES_PER_HOUR: undefined }))).toEqual([]);
		expect(problemNames('api', prod('api', { ASSISTANT_PROVIDER: 'off' }))).toEqual([]);
		// The limits the code defaults are safe for may be left unset on the assistant.
		expect(problemNames('assistant', prod('assistant', { ASSISTANT_MAX_HOPS: undefined, ASSISTANT_KEEPALIVE_SECONDS: undefined, ASSISTANT_TURN_SECONDS: undefined }))).toEqual([]);
	});

	it('a refused Anthropic key is named, never quoted', () => {
		const key = `sk-ant-${'k'.repeat(20)} must-never-be-printed`;
		const problems = productionEnvProblems('model', prod('model', { ANTHROPIC_API_KEY: key }));
		expect(problems).toEqual(['ANTHROPIC_API_KEY has whitespace in it']);
		expect(problems.join('\n')).not.toContain('must-never-be-printed');
	});

	it('the assistant holds only the secrets its routes need: no download-signing or TOTP key, no model key; the proxy holds the key alone', () => {
		expect([...RUNTIME_SECRETS.assistant].sort()).toEqual(['AUTH_JWT_SECRET', 'CLOUDFRONT_SHARED_SECRET', 'DATABASE_URL']);
		expect(RUNTIME_SECRETS.model).toEqual(['ANTHROPIC_API_KEY']);
		expect(RUNTIME_SECRETS.api).toContain('CLOUDFRONT_PRIVATE_KEY'); // positive control
	});

	it('the worker and the API say which CHIRPS is read, and the worker reads our copy only from its S3 bucket', () => {
		for (const role of ['worker', 'api'] as const) {
			for (const v of ['dyn', 'live', 'CHC']) expect(problemNames(role, prod(role, { CHIRPS_SOURCE: v })), `${role} CHIRPS_SOURCE=${String(v)}`).toContain('CHIRPS_SOURCE');
		}
		// Positive control: the API needs no MIRROR_URL either way (it reads the copy's days from mirror_copy).
		expect(problemNames('api', prod('api', { CHIRPS_SOURCE: 'mirror' }))).toEqual([]);
		const mirror = (url: string | undefined) => problemNames('worker', prod('worker', { CHIRPS_SOURCE: 'mirror', MIRROR_URL: url }));
		for (const v of [undefined, '', 'file:///var/task/fixtures/mirror/', 'fixtures/mirror', 'http://localhost:9002/mirror', 's3://'])
			expect(mirror(v), `mirror with MIRROR_URL=${String(v)}`).toContain('MIRROR_URL');
		// Positive controls: the copy in its bucket; and on chc the URL may be unset, but a set one is still checked.
		expect(mirror('s3://water-management-mirror-000000000000')).toEqual([]);
		expect(problemNames('worker', prod('worker', { CHIRPS_SOURCE: 'mirror' }))).toEqual([]);
		expect(problemNames('worker', prod('worker', { CHIRPS_SOURCE: 'chc', MIRROR_URL: undefined }))).toEqual([]);
		expect(problemNames('worker', prod('worker', { CHIRPS_SOURCE: 'chc', MIRROR_URL: 'file:///tmp/mirror/' }))).toContain('MIRROR_URL');	// The fetcher writes the copy (its daily ingest): Terraform always sets the bucket, and nothing else will do.
		for (const v of [undefined, 'file:///var/task/fixtures/mirror/', 's3://']) expect(problemNames('fetcher', prod('fetcher', { MIRROR_URL: v })), `fetcher MIRROR_URL=${String(v)}`).toContain('MIRROR_URL');
		expect(problemNames('fetcher', prod('fetcher', {}))).toEqual([]);
	});

	it('FUTURE_YIELD is on or off on the API, the worker and the assistant, and on, the worker reads the copy from its bucket', () => {
		for (const role of ['api', 'worker', 'assistant'] as const) {
			for (const v of ['yes', 'true', 'ON']) expect(problemNames(role, prod(role, { FUTURE_YIELD: v })), `${role} FUTURE_YIELD=${v}`).toContain('FUTURE_YIELD');
			// Positive controls: on, off and unset (off), as Terraform sets it (infra/lambda.tf, jobs.tf, assistant.tf).
			for (const v of ['on', 'off', undefined]) expect(problemNames(role, prod(role, { FUTURE_YIELD: v })), `${role} FUTURE_YIELD=${String(v)}`).not.toContain('FUTURE_YIELD');
		}
		// On, the future_yield and climate_factors jobs read cmip6/ from the copy: the worker must name its bucket, even with CHIRPS from CHC.
		for (const v of [undefined, 'file:///var/task/fixtures/mirror/', 's3://'])
			expect(problemNames('worker', prod('worker', { FUTURE_YIELD: 'on', CHIRPS_SOURCE: 'chc', MIRROR_URL: v })), `MIRROR_URL=${String(v)}`).toContain('MIRROR_URL');
		expect(problemNames('worker', prod('worker', { FUTURE_YIELD: 'on', CHIRPS_SOURCE: 'chc', MIRROR_URL: 's3://water-management-mirror-000000000000' }))).toEqual([]);
		expect(problemNames('worker', prod('worker', { FUTURE_YIELD: 'off', CHIRPS_SOURCE: 'chc', MIRROR_URL: undefined }))).toEqual([]);
		// The API never reads the copy: on needs no MIRROR_URL there.
		expect(problemNames('api', prod('api', { FUTURE_YIELD: 'on' }))).toEqual([]);
	});

	it('the worker says where DWS feeds read (store or live) and whether it runs the weekly pass, which needs the mirror bucket', () => {
		for (const v of ['dws', 'fixtures']) expect(problemNames('worker', prod('worker', { DWS_SOURCE: v })), `DWS_SOURCE=${String(v)}`).toContain('DWS_SOURCE');
		for (const v of ['yes', 'true']) expect(problemNames('worker', prod('worker', { DWS_WEEKLY: v })), `DWS_WEEKLY=${String(v)}`).toContain('DWS_WEEKLY');
		// Positive controls: either source, the pass on or off.
		for (const v of ['store', 'live']) expect(problemNames('worker', prod('worker', { DWS_SOURCE: v }))).toEqual([]);
		expect(problemNames('worker', prod('worker', { DWS_WEEKLY: 'on' }))).toEqual([]);
		// The pass on needs the bucket, even with CHIRPS from CHC; off, the URL may be unset.
		for (const v of [undefined, 'file:///tmp/mirror/', 's3://'])
			expect(problemNames('worker', prod('worker', { DWS_WEEKLY: 'on', CHIRPS_SOURCE: 'chc', MIRROR_URL: v })), `MIRROR_URL=${String(v)}`).toContain('MIRROR_URL');
		expect(problemNames('worker', prod('worker', { DWS_WEEKLY: 'off', CHIRPS_SOURCE: 'chc', MIRROR_URL: undefined }))).toEqual([]);
	});

	it('radar’s stage is off, measure or on, on the fetcher and the worker alike, and unset starts both (issue #624 open question 3)', () => {
		for (const role of ['fetcher', 'worker'] as const) {
			for (const v of ['yes', 'true', 'measuring']) expect(problemNames(role, prod(role, { DAM_OBSERVATIONS_S1: v })), `${role} DAM_OBSERVATIONS_S1=${v}`).toContain('DAM_OBSERVATIONS_S1');
			// Positive controls: each stage, and unset (released before the apply that sets it).
			for (const v of ['off', 'measure', 'on', undefined]) expect(problemNames(role, prod(role, { DAM_OBSERVATIONS_S1: v })), `${role} DAM_OBSERVATIONS_S1=${String(v)}`).toEqual([]);
		}
	});

	// Release before apply: a worker or API released with code that reads the flags starts on the env Terraform last
	// applied, which has none of them. Unset is today's production behaviour (CHIRPS from CHC, DWS live, no weekly
	// pass), so it must start; a wrong value is still refused.
	it('starts on today’s production env without CHIRPS_SOURCE, DWS_SOURCE or DWS_WEEKLY (released before the apply that sets them)', () => {
		const before = { CHIRPS_SOURCE: undefined, DWS_SOURCE: undefined, DWS_WEEKLY: undefined };
		expect(problemNames('worker', prod('worker', before))).toEqual([]);
		expect(problemNames('api', prod('api', { CHIRPS_SOURCE: undefined }))).toEqual([]);
		for (const v of ['', '  ']) expect(problemNames('worker', prod('worker', { CHIRPS_SOURCE: v, DWS_SOURCE: v, DWS_WEEKLY: v })), JSON.stringify(v)).toEqual([]);
		// Unset means the old values, so the per-feed fetcher is still required: no FEED_FETCHER is refused, as with chc + live.
		expect(problemNames('worker', prod('worker', { ...before, FEED_FETCHER: undefined }))).toContain('FEED_FETCHER');
		expect(problemNames('worker', prod('worker', { ...before, FETCH_REQUESTS_QUEUE_URL: undefined }))).toContain('FETCH_REQUESTS_QUEUE_URL');
		// One flag new and the other unset (its old value) still fetches per feed.
		expect(problemNames('worker', prod('worker', { ...before, CHIRPS_SOURCE: 'mirror', FEED_FETCHER: undefined }))).toContain('FEED_FETCHER');
		expect(problemNames('worker', prod('worker', { ...before, DWS_SOURCE: 'store', FEED_FETCHER: undefined }))).toContain('FEED_FETCHER');
		// The weekly pass off when unset: the mirror bucket may be unset too (CHIRPS from CHC).
		expect(problemNames('worker', prod('worker', { ...before, MIRROR_URL: undefined }))).toEqual([]);
		// A wrong value is refused (the reverse of the controls above).
		expect(problemNames('worker', prod('worker', { ...before, DWS_SOURCE: 'dws' }))).toContain('DWS_SOURCE');
		expect(problemNames('worker', prod('worker', { ...before, DWS_WEEKLY: 'true' }))).toContain('DWS_WEEKLY');
		for (const role of ['worker', 'api'] as const) expect(problemNames(role, prod(role, { ...before, CHIRPS_SOURCE: 'live' })), role).toContain('CHIRPS_SOURCE');
	});

	// Release before apply (docs/deployment.md § Releasing): deploy-backend.yml updates function code only, so a
	// backend release starts on the env the last apply wrote. ADDED_SINCE_RELEASE is what this branch's Terraform
	// sets that backend@0.26.2's didn't (each Lambda's environment block and runtime secret, from
	// `git diff backend@0.26.2 -- infra/`): without them every Lambda must still start. Move the tag and empty the
	// lists once a release ships with the apply that sets them.
	const ADDED_SINCE_RELEASE: Record<Role, readonly string[]> = {
		api: ['BILLING_PROVIDER', 'BILLING_ENVIRONMENT', 'BILLING_ENFORCED', 'REVERSE_TRIAL', 'STATION_API_FEEDS', 'FEED_CREDENTIAL_PUBLIC_KEY', 'STRIPE_SECRET_KEY', 'BILLING_WEBHOOK_SECRET'],
		worker: ['BILLING_ENFORCED', 'RENDER_CONCURRENCY', 'STATION_API_FEEDS', 'STATION_FETCH_REQUESTS_QUEUE_URL'],
		fetcher: ['STATION_API_FEEDS', 'FEED_CREDENTIAL_PUBLIC_KEY', 'RUNTIME_SECRET_ARN', 'RUNTIME_SECRET_VERSION', 'FEED_CREDENTIAL_PRIVATE_KEY'],
		renderer: [],
		migrate: [],
		assistant: ['BILLING_ENFORCED', 'ASSISTANT_FREE_USD_PER_DAY', 'ASSISTANT_FREE_MESSAGES_PER_DAY', 'ASSISTANT_FREE_POOL_USD_PER_MONTH'],
		// New with issue #965: no release has run it, so there is no older env for it to start on.
		model: []
	};
	it.each(ROLES)('%s: starts on the env the last release’s Terraform wrote (none of the keys added since)', (role) => {
		for (const k of ADDED_SINCE_RELEASE[role]) expect(k in PROD[role] || k in PROD_SECRETS[role], `${role} ${k} is not in the fixture`).toBe(true);
		const tagShaped = prod(role, Object.fromEntries(ADDED_SINCE_RELEASE[role].map((k) => [k, undefined])));
		expect(productionEnvProblems(role, tagShaped)).toEqual([]);
	});
	// Issue #965 changes two values rather than adding keys: the last apply wrote the API ASSISTANT_PROVIDER=bedrock and
	// a Bedrock model id. The API must still start on them (the code reads the gone provider as off); the assistant
	// refuses them until the apply that moves it to the proxy (it has no route to the model otherwise).
	it('the API starts on the Bedrock-era assistant settings, with the chat off; the assistant does not', async () => {
		const bedrockEra = { ASSISTANT_PROVIDER: 'bedrock', ASSISTANT_MODEL: 'global.anthropic.claude-sonnet-5-5' };
		expect(productionEnvProblems('api', prod('api', bedrockEra))).toEqual([]);
		expect(assistantConfig(prod('api', bedrockEra)).provider).toBe('off');
		expect(problemNames('assistant', prod('assistant', { ...bedrockEra, ASSISTANT_MODEL_FUNCTION: undefined }))).toEqual(
			expect.arrayContaining(['ASSISTANT_PROVIDER', 'ASSISTANT_MODEL', 'ASSISTANT_MODEL_FUNCTION'])
		);
		// Positive control for the API's leniency: anything else is still refused.
		for (const v of ['qwen2.5-coder:7b', 'arn:aws:bedrock:af-south-1:000000000000:application-inference-profile/abc123'])
			expect(problemNames('api', prod('api', { ASSISTANT_MODEL: v })), v).toContain('ASSISTANT_MODEL');
	});
	it('unset BILLING_PROVIDER on the API is manual, never the mock (what the release-before-apply env serves)', () => {
		const tagShaped = prod('api', Object.fromEntries(ADDED_SINCE_RELEASE.api.map((k) => [k, undefined])));
		expect(billingProviderName(tagShaped)).toBe('manual');
	});
	// Unset must mean what Terraform writes by default, or the apply would change behaviour the release already shipped.
	it('the code defaults for those settings are Terraform’s defaults (infra/variables.tf)', () => {
		const vars = readFileSync(`${INFRA}variables.tf`, 'utf8');
		const tfDefault = (name: string) => {
			const m = new RegExp(`^variable "${name}" \\{$[\\s\\S]*?^  default\\s*=\\s*(.+)$`, 'm').exec(vars);
			expect(m, `infra/variables.tf has no default for var.${name}`).not.toBeNull();
			return m![1]!.trim().replace(/^"(.*)"$/, '$1');
		};
		expect(billingProviderName({ AWS_LAMBDA_FUNCTION_NAME: 'water-management-api' })).toBe(tfDefault('billing_provider'));
		const code = assistantConfig({});
		expect(code.freeUsdMicrosPerDay).toBe(Math.round(Number(tfDefault('assistant_free_usd_per_day')) * 1e6));
		expect(code.freeMessagesPerDay).toBe(Number(tfDefault('assistant_free_messages_per_day')));
		expect(code.poolUsdMicrosPerMonth).toBe(Math.round(Number(tfDefault('assistant_free_pool_usd_per_month')) * 1e6));
	});

	// Issue #604 R3-C: per-feed fetching retires once CHIRPS reads the copy and DWS the store.
	it('the worker hands fetches to the fetcher (FEED_FETCHER=sqs, with its queue) while any feed fetches per feed, and needs neither once none does', () => {
		const cutover = { CHIRPS_SOURCE: 'mirror', DWS_SOURCE: 'store', STATION_API_FEEDS: 'off' };
		// Per-feed fetching on (either flag on the old value): FEED_FETCHER=sqs is required, and so is its queue.
		for (const flags of [{ CHIRPS_SOURCE: 'chc', DWS_SOURCE: 'live' }, { CHIRPS_SOURCE: 'mirror', DWS_SOURCE: 'live' }, { CHIRPS_SOURCE: 'chc', DWS_SOURCE: 'store' }]) {
			const label = JSON.stringify(flags);
			for (const v of [undefined, '', 'inline']) expect(problemNames('worker', prod('worker', { ...flags, FEED_FETCHER: v })), `${label} FEED_FETCHER=${String(v)}`).toContain('FEED_FETCHER');
			expect(problemNames('worker', prod('worker', { ...flags, FETCH_REQUESTS_QUEUE_URL: undefined })), `${label} without a queue`).toContain('FETCH_REQUESTS_QUEUE_URL');
			expect(problemNames('worker', prod('worker', flags)), label).toEqual([]); // positive control
		}
		// sqs with no fetch-requests queue is refused even after the cutover: every send would fail.
		expect(problemNames('worker', prod('worker', { ...cutover, FEED_FETCHER: 'sqs', FETCH_REQUESTS_QUEUE_URL: undefined }))).toContain('FETCH_REQUESTS_QUEUE_URL');
		// Both on the new values: no FEED_FETCHER and no queue, as Terraform then renders the worker (positive control).
		expect(problemNames('worker', prod('worker', { ...cutover, FEED_FETCHER: undefined, FETCH_REQUESTS_QUEUE_URL: undefined }))).toEqual([]);
		// ...but never inline, and a queue URL set is still checked.
		expect(problemNames('worker', prod('worker', { ...cutover, FEED_FETCHER: 'inline', FETCH_REQUESTS_QUEUE_URL: undefined }))).toContain('FEED_FETCHER');
		expect(problemNames('worker', prod('worker', { ...cutover, FEED_FETCHER: undefined, FETCH_REQUESTS_QUEUE_URL: 'http://localhost:9324/q' }))).toContain('FETCH_REQUESTS_QUEUE_URL');
		// The fetcher answers on ingest-results only while the queues exist: unset is fine (without station API feeds), a local URL is not.
		expect(problemNames('fetcher', prod('fetcher', { ...FETCHER_STATION_OFF, INGEST_RESULTS_QUEUE_URL: undefined }))).toEqual([]);
		expect(problemNames('fetcher', prod('fetcher', { INGEST_RESULTS_QUEUE_URL: 'http://localhost:9324/q' }))).toContain('INGEST_RESULTS_QUEUE_URL');
	});

	// Issue #784: a station's own API can't be read from our copy, so station API feeds keep per-feed fetching on.
	it('station API feeds keep the per-feed fetcher after the cutover: the worker hands fetches on, and the fetcher answers', () => {
		const cutover = { CHIRPS_SOURCE: 'mirror', DWS_SOURCE: 'store' };
		for (const v of [undefined, '', 'inline']) expect(problemNames('worker', prod('worker', { ...cutover, STATION_API_FEEDS: 'on', FEED_FETCHER: v })), String(v)).toContain('FEED_FETCHER');
		expect(problemNames('worker', prod('worker', { ...cutover, STATION_API_FEEDS: 'on', FETCH_REQUESTS_QUEUE_URL: undefined }))).toContain('FETCH_REQUESTS_QUEUE_URL');
		expect(problemNames('worker', prod('worker', { ...cutover, STATION_API_FEEDS: 'on' }))).toEqual([]); // positive control
		for (const v of [undefined, '', 'off']) expect(problemNames('worker', prod('worker', { ...cutover, STATION_API_FEEDS: v, FEED_FETCHER: undefined, FETCH_REQUESTS_QUEUE_URL: undefined })), String(v)).toEqual([]);
		expect(problemNames('fetcher', prod('fetcher', { INGEST_RESULTS_QUEUE_URL: undefined }))).toContain('INGEST_RESULTS_QUEUE_URL');
		for (const role of ['api', 'worker', 'fetcher'] as const) expect(problemNames(role, prod(role, { STATION_API_FEEDS: 'yes' })), role).toContain('STATION_API_FEEDS');
	});

	// Issue #784 re-audit: station fetches have their own queue and fetcher trigger, so slow station hosts can't take CHIRPS's and DWS's.
	it('the worker sends station API fetches to their own queue: required while on, never the shared fetch-requests queue', () => {
		for (const v of [undefined, '', 'http://localhost:9324/q', 'not a url'])
			expect(problemNames('worker', prod('worker', { STATION_FETCH_REQUESTS_QUEUE_URL: v })), String(v)).toContain('STATION_FETCH_REQUESTS_QUEUE_URL');
		expect(problemNames('worker', prod('worker', { STATION_FETCH_REQUESTS_QUEUE_URL: SQS('fetch-requests.fifo') }))).toContain('STATION_FETCH_REQUESTS_QUEUE_URL');
		expect(problemNames('worker', prod('worker'))).toEqual([]); // positive control: its own queue
		// Off: Terraform sets none, and none is needed; one set is still checked.
		for (const v of [undefined, '']) expect(problemNames('worker', prod('worker', { STATION_API_FEEDS: 'off', STATION_FETCH_REQUESTS_QUEUE_URL: v })), String(v)).toEqual([]);
		expect(problemNames('worker', prod('worker', { STATION_API_FEEDS: 'off', STATION_FETCH_REQUESTS_QUEUE_URL: 'http://localhost:9324/q' }))).toContain('STATION_FETCH_REQUESTS_QUEUE_URL');
	});

	it('only the fetcher holds the key that opens station API credentials, and only while they are on', () => {
		// On: the fetcher needs its runtime secret and the key, of the right shape, never the committed dev key.
		for (const name of ['FEED_CREDENTIAL_PRIVATE_KEY', 'RUNTIME_SECRET_ARN', 'RUNTIME_SECRET_VERSION', 'FEED_CREDENTIAL_PUBLIC_KEY'])
			expect(problemNames('fetcher', prod('fetcher', { [name]: undefined })), name).toContain(name);
		const dev = new Map(devEnv());
		for (const v of [dev.get('FEED_CREDENTIAL_PRIVATE_KEY'), 'short', `${FEED_KEYS.privateKey}=`, FEED_KEYS.privateKey.slice(0, 42) + 'B', 'k'.repeat(64)])
			expect(problemNames('fetcher', prod('fetcher', { FEED_CREDENTIAL_PRIVATE_KEY: v })), String(v)).toContain('FEED_CREDENTIAL_PRIVATE_KEY');
		// Off: no secret at all, and a key set anyway is refused (no Lambda holds a secret it doesn't use).
		expect(problemNames('fetcher', prod('fetcher', FETCHER_STATION_OFF))).toEqual([]);
		expect(problemNames('fetcher', prod('fetcher', { ...FETCHER_STATION_OFF, FEED_CREDENTIAL_PRIVATE_KEY: FEED_KEYS.privateKey }))).toContain('FEED_CREDENTIAL_PRIVATE_KEY');
		// The worker forwards credentials sealed and the API only seals: neither may hold the private key, on or off.
		for (const role of ['api', 'worker'] as const)
			for (const station of ['on', 'off']) expect(problemNames(role, prod(role, { STATION_API_FEEDS: station, FEED_CREDENTIAL_PRIVATE_KEY: FEED_KEYS.privateKey })), `${role} ${station}`).toContain('FEED_CREDENTIAL_PRIVATE_KEY');
		// The API: the public key required while on, checked when set while off.
		for (const v of [undefined, '', dev.get('FEED_CREDENTIAL_PUBLIC_KEY'), 'not-a-key'])
			expect(problemNames('api', prod('api', { FEED_CREDENTIAL_PUBLIC_KEY: v })), String(v)).toContain('FEED_CREDENTIAL_PUBLIC_KEY');
		expect(problemNames('api', prod('api', { STATION_API_FEEDS: 'off', FEED_CREDENTIAL_PUBLIC_KEY: '' }))).toEqual([]);
		expect(problemNames('api', prod('api', { STATION_API_FEEDS: undefined, FEED_CREDENTIAL_PUBLIC_KEY: undefined }))).toEqual([]);
		expect(problemNames('api', prod('api', { STATION_API_FEEDS: 'off', FEED_CREDENTIAL_PUBLIC_KEY: dev.get('FEED_CREDENTIAL_PUBLIC_KEY') }))).toContain('FEED_CREDENTIAL_PUBLIC_KEY');
	});

	it('the committed public keys production refuses are the public halves of the committed private keys', async () => {
		const { createPrivateKey, createPublicKey } = await import('node:crypto');
		const pkcs8 = Buffer.from('302e020100300506032b656e04220420', 'hex'); // RFC 8410, as feeds/credential.ts
		const publicOf = (priv: string) =>
			Buffer.from(createPublicKey(createPrivateKey({ key: Buffer.concat([pkcs8, Buffer.from(priv, 'base64url')]), format: 'der', type: 'pkcs8' })).export({ format: 'der', type: 'spki' }).subarray(12)).toString('base64url');
		const committed = devEnv().filter(([name]) => name === 'FEED_CREDENTIAL_PRIVATE_KEY').map(([, v]) => publicOf(v));
		expect(committed.length).toBeGreaterThan(0);
		expect([...COMMITTED_FEED_CREDENTIAL_PUBLIC_KEYS].sort()).toEqual([...new Set(committed)].sort());
		expect(publicOf(FEED_KEYS.privateKey)).toBe(FEED_KEYS.publicKey); // positive control for publicOf
	});

	it('lets the delineation DEM be off or an S3 object (positive control for the DEM_URL refusals)', () => {
		for (const role of ['api', 'worker'] as const)
			for (const v of [undefined, '', 's3://water-tiles/tiles/terrain.pmtiles']) expect(problemNames(role, prod(role, { DEM_URL: v })), `${role} ${String(v)}`).not.toContain('DEM_URL');
		for (const v of [undefined, '', 's3://water-tiles/tiles/water.pmtiles']) expect(problemNames('api', prod('api', { WATER_URL: v })), String(v)).not.toContain('WATER_URL');
	});

	it('takes manual or stripe for the billing provider, and needs the webhook secret only with stripe (positive control for the BILLING_PROVIDER refusals)', () => {
		expect(problemNames('api', prod('api', { BILLING_PROVIDER: 'manual', BILLING_WEBHOOK_SECRET: undefined }))).not.toContain('BILLING_WEBHOOK_SECRET');
		// Unset (or blank) is manual on Lambda (billing/provider.ts): taken, and it needs no Stripe secrets either.
		for (const v of [undefined, '', '  '])
			expect(problemNames('api', prod('api', { BILLING_PROVIDER: v, BILLING_WEBHOOK_SECRET: undefined, STRIPE_SECRET_KEY: undefined })), String(v)).toEqual([]);
		// Checkout's API key (issue #641 Phase 3): needed, and live, only with stripe.
		expect(problemNames('api', prod('api', { BILLING_PROVIDER: 'manual', STRIPE_SECRET_KEY: undefined }))).not.toContain('STRIPE_SECRET_KEY');
		for (const v of [undefined, '', 'sk_test_' + 'a'.repeat(24), 'pk_live_' + 'a'.repeat(24), 'sk_live_short'])
			expect(problemNames('api', prod('api', { BILLING_PROVIDER: 'stripe', BILLING_WEBHOOK_SECRET: 'w'.repeat(38), STRIPE_SECRET_KEY: v })), String(v)).toContain('STRIPE_SECRET_KEY');
		expect(
			problemNames('api', prod('api', { BILLING_PROVIDER: 'stripe', BILLING_WEBHOOK_SECRET: 'w'.repeat(38), STRIPE_SECRET_KEY: 'rk_live_' + 'a'.repeat(24) }))
		).not.toContain('STRIPE_SECRET_KEY');
		expect(problemNames('api', prod('api', { BILLING_PROVIDER: 'stripe', BILLING_WEBHOOK_SECRET: 'w'.repeat(38) }))).not.toContain('BILLING_PROVIDER');
		expect(problemNames('api', prod('api', { BILLING_PROVIDER: 'stripe', BILLING_WEBHOOK_SECRET: 'w'.repeat(38) }))).not.toContain('BILLING_WEBHOOK_SECRET');
		// stripe without a real secret: unset, short, or the committed dev key.
		for (const v of [undefined, 'short', 'dev-only-billing-webhook-secret-00000000000'])
			expect(problemNames('api', prod('api', { BILLING_PROVIDER: 'stripe', BILLING_WEBHOOK_SECRET: v })), String(v)).toContain('BILLING_WEBHOOK_SECRET');
		// The deployment's billing tag (the orphan check's): set, tag-shaped and not the local default once stripe; anything under manual.
		expect(problemNames('api', prod('api', {}))).not.toContain('BILLING_ENVIRONMENT');
		for (const v of [undefined, '', 'local', 'has space', 'x'.repeat(101), '-leading'])
			expect(problemNames('api', prod('api', { BILLING_ENVIRONMENT: v })), String(v)).toContain('BILLING_ENVIRONMENT');
		expect(problemNames('api', prod('api', { BILLING_PROVIDER: 'manual', BILLING_ENVIRONMENT: undefined }))).not.toContain('BILLING_ENVIRONMENT');
	});

	it('takes a contact address on a real domain for the fetcher, and needs none elsewhere (positive control for the FEEDS_CONTACT refusals)', () => {
		for (const v of ['ops@icwbt.jaredhoward.com', ' feeds+chc@icwbt.jaredhoward.com ', 'a.b-c@feeds.icwbt.jaredhoward.com']) expect(problemNames('fetcher', prod('fetcher', { FEEDS_CONTACT: v })), v).not.toContain('FEEDS_CONTACT');
		for (const role of ['api', 'worker'] as const) expect(problemNames(role, prod(role, { FEEDS_CONTACT: undefined }))).not.toContain('FEEDS_CONTACT');
	});

	it('refuses a committed placeholder in any setting, classified or not', () => {
		expect(problemNames('fetcher', prod('fetcher', { SOMETHING_NEW: 'dev-only-x' }))).toContain('SOMETHING_NEW');
		expect(problemNames('worker', prod('worker', { AUTH_JWT_SECRET: 'test-only-jwt-secret-0000000000000000000' }))).toContain('AUTH_JWT_SECRET');
	});

	it('never puts a value in the error (it may be a secret)', () => {
		const leaky = { AUTH_JWT_SECRET: 'dev-only-jwt-secret-change-me-0000000000', DATABASE_URL: 'postgresql://water_app:hunter2hunter2@127.0.0.1:5434/water' };
		const message = (() => {
			try {
				assertProductionEnv('api', prod('api', leaky));
			} catch (err) {
				return (err as Error).message;
			}
			return '';
		})();
		expect(message).toMatch(/AUTH_JWT_SECRET/);
		expect(message).toMatch(/DATABASE_URL/);
		for (const v of Object.values(leaky)) expect(message).not.toContain(v);
		expect(message).not.toContain('hunter2');
	});
});

describe('each entry point runs the check at init', () => {
	// The API's handler is a streaming one (http/lambdaStream.ts), made from the runtime's awslambda global at load.
	beforeEach(() => vi.stubGlobal('awslambda', fakeRuntime));
	afterEach(() => vi.unstubAllGlobals());
	/** Stub the process env to `env` for a fresh import: blank every classified setting and placeholder first. */
	function stubProcessEnv(env: Record<string, string | undefined>) {
		for (const name of Object.keys(SETTINGS)) vi.stubEnv(name, '');
		for (const [name, value] of Object.entries(process.env)) if (value && /^(dev|test)-only-/.test(value)) vi.stubEnv(name, '');
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value ?? '');
	}

	/** A cold start: a fresh instance of the role's bundle (a new URL is a new module, its whole graph inlined). */
	let loads = 0;
	const load = Object.fromEntries(ROLES.map((role) => [role, () => nativeImport(`${bundle[role]}?load=${++loads}`)])) as Record<Role, () => Promise<unknown>>;

	/** Secrets Manager, as the entry point's loader sees it: `secret` for this role's ARN. */
	function stubSecretsManager(role: Role, secret: Record<string, string>) {
		const read = vi.fn(async (id: string) => {
			if (id !== SECRET_ARN(role)) throw Object.assign(new Error('not this role’s secret'), { name: 'AccessDeniedException' });
			return JSON.stringify(secret);
		});
		(globalThis as Record<string, unknown>)[SECRETS_HOOK] = read;
		return read;
	}

	it.each(ROLES)('%s: loads with the production env and its secret, and refuses to load without a required setting', async (role) => {
		// The environment block alone (no secret values in it), the secret from Secrets Manager.
		stubProcessEnv({ ...PROD[role], AWS_LAMBDA_FUNCTION_NAME: `water-management-${role}` });
		const read = stubSecretsManager(role, PROD_SECRETS[role]);
		await expect(load[role]()).resolves.toHaveProperty('handler');
		expect(read).toHaveBeenCalledTimes(RUNTIME_SECRETS[role].length ? 1 : 0);
		for (const k of RUNTIME_SECRETS[role]) expect(process.env[k], k).toBe(PROD_SECRETS[role][k]);
		const name = Object.keys(SETTINGS).find((n) => requiredFor(role, n) && n in PROD[role] && !n.startsWith('RUNTIME_SECRET_'))!;
		stubProcessEnv(prod(role, { [name]: undefined, ...Object.fromEntries(RUNTIME_SECRETS[role].map((k) => [k, undefined])) }));
		stubSecretsManager(role, PROD_SECRETS[role]);
		await expect(load[role]()).rejects.toThrow(new RegExp(`refusing to start the ${role} Lambda: .*${name}`));
	}, 30_000 * COVERAGE_SLOWDOWN);

	it('api: refuses to load when its download signing key is not the private half of CLOUDFRONT_PUBLIC_KEY', async () => {
		stubProcessEnv({ ...PROD.api, CLOUDFRONT_PUBLIC_KEY: pemPair().publicKey, AWS_LAMBDA_FUNCTION_NAME: 'water-management-api' });
		stubSecretsManager('api', PROD_SECRETS.api);
		const err = await load.api().then(
			() => null,
			(e: unknown) => e as Error
		);
		expect(err?.message).toMatch(/CLOUDFRONT_PRIVATE_KEY is not the private half of CLOUDFRONT_PUBLIC_KEY/);
		expect(err?.message).not.toContain('PRIVATE KEY-----');
	}, 30_000 * COVERAGE_SLOWDOWN);

	it('api: with BILLING_PROVIDER=manual (Terraform’s default) it loads from a secret without the Stripe pair, and refuses one that holds it', async () => {
		const { STRIPE_SECRET_KEY: _k, BILLING_WEBHOOK_SECRET: _w, ...manual } = PROD_SECRETS.api;
		stubProcessEnv({ ...PROD.api, BILLING_PROVIDER: 'manual', AWS_LAMBDA_FUNCTION_NAME: 'water-management-api' });
		stubSecretsManager('api', manual);
		await expect(load.api()).resolves.toHaveProperty('handler');
		stubProcessEnv({ ...PROD.api, BILLING_PROVIDER: 'manual', AWS_LAMBDA_FUNCTION_NAME: 'water-management-api' });
		stubSecretsManager('api', PROD_SECRETS.api);
		await expect(load.api()).rejects.toThrow(/must not have: STRIPE_SECRET_KEY, BILLING_WEBHOOK_SECRET/);
	}, 30_000 * COVERAGE_SLOWDOWN);

	it.each(ROLES.filter((r) => RUNTIME_SECRETS[r].length))('%s: refuses to load when its secret lacks a key, naming the key', async (role) => {
		const [key, ...rest] = RUNTIME_SECRETS[role];
		stubProcessEnv({ ...PROD[role], AWS_LAMBDA_FUNCTION_NAME: `water-management-${role}` });
		stubSecretsManager(role, Object.fromEntries(rest.map((k) => [k, PROD_SECRETS[role][k]!])));
		await expect(load[role]()).rejects.toThrow(new RegExp(`refusing to start the ${role} Lambda: its runtime secret is missing keys: ${key}`));
	}, 30_000 * COVERAGE_SLOWDOWN);
});
