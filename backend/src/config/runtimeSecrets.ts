// Runtime secrets come from Secrets Manager, not the Lambda environment
// (issue #126; docs/security.md § Runtime secrets).
//
// A Lambda's environment variables are readable by anyone allowed
// lambda:GetFunctionConfiguration: the deploy role, and any read-only role
// (AWS's ReadOnlyAccess grants it). So a secret there is a secret any reader
// can use to forge a session. Instead each Lambda that needs secrets gets its
// own Secrets Manager secret (infra/secrets.tf), a JSON object holding exactly
// the keys in RUNTIME_SECRETS for its role, and two plain settings naming it:
// RUNTIME_SECRET_ARN and RUNTIME_SECRET_VERSION (the version Terraform last
// wrote; a new version changes the variable, so every instance cold-starts
// onto it).
//
// The entry points call loadRuntimeSecrets before anything else runs: it reads
// the secret once per cold start (never per request) and puts each value in
// process.env, where the code that uses it has always read it, lazily, inside
// a function. So the config checks (config/production.ts) and every reader
// work unchanged, and off Lambda (local dev, tests) it does nothing: the
// values come from the committed .env.development as before.
//
// Fails closed. In Lambda it throws (and the function refuses to start) when
// the secret can't be read, isn't a JSON object of strings, lacks a key or
// carries one this role shouldn't hold, or when a secret key is also set in
// the function's environment (a secret moved back there by mistake). Errors
// name keys, never values, and never quote the secret's text.
import type { Role } from './production.js';
import { getSecretString } from './secretsManager.js';

/** The keys each role's secret holds: no more (least privilege), no fewer. */
export const RUNTIME_SECRETS: Record<Role, readonly string[]> = {
	// The session key, the RLS-bound connection (its water_app password), the
	// header CloudFront stamps on every /api request, and the key that signs
	// report downloads (CloudFront signed URLs, reports/storage.ts), and the
	// key that seals two-step sign-in's TOTP secrets (auth/secretBox.ts). And,
	// only once billing moves to Stripe (runtimeSecretKeys below; issue #641),
	// Stripe's API key and the webhook signing secret (billing/provider/).
	api: [
		'AUTH_JWT_SECRET',
		'DATABASE_URL',
		'CLOUDFRONT_SHARED_SECRET',
		'CLOUDFRONT_PRIVATE_KEY',
		'APP_ENCRYPTION_KEY',
		'STRIPE_SECRET_KEY',
		'BILLING_WEBHOOK_SECRET'
	],
	// The run-stamp key (the session secret, runs/stamp.ts), the connection,
	// and the key that signs unsubscribe links (only the worker signs).
	worker: ['AUTH_JWT_SECRET', 'DATABASE_URL', 'ALERTS_TOKEN_SECRET'],
	// The password it sets on water_app. Its owner login is the RDS-managed
	// master secret, read per run (lambda-migrate.ts).
	migrate: ['WATER_APP_PASSWORD'],
	// The assistant (infra/assistant.tf): the session key (it checks each
	// message's session), its RLS-bound connection, and the CloudFront header
	// (its own Function URL is public by AWS design, like the API's). Not the
	// download-signing or TOTP keys: it serves no report or sign-in route. No
	// model key either: it invokes the model proxy with its role's IAM permission.
	assistant: ['AUTH_JWT_SECRET', 'DATABASE_URL', 'CLOUDFRONT_SHARED_SECRET'],
	// The model proxy (lambda-model.ts, issue #965): the Anthropic API key, and
	// nothing else. No database, no session, no edge header (it has no Function
	// URL; only the assistant's role may invoke it).
	model: ['ANTHROPIC_API_KEY'],
	// The key that opens station API feed credentials (feeds/credential.ts,
	// issue #784): the fetcher alone opens them, and only while station API
	// feeds are on (runtimeSecretKeys below; infra/secrets.tf creates its
	// secret only then). Still no database and no session (feeds.tf).
	fetcher: ['FEED_CREDENTIAL_PRIVATE_KEY'],
	// No secrets: no database, no session (reports.tf).
	renderer: []
};

/**
 * Keys a role's secret holds only under a switch: the fetcher's private key
 * only with STATION_API_FEEDS=on (Terraform var.station_api_feeds), so a
 * deployment without station API feeds has no fetcher secret to create, read
 * or rotate, and its fetcher reads nothing at cold start. The API's two Stripe
 * secrets only with BILLING_PROVIDER=stripe (Terraform var.billing_provider,
 * which leaves them out of the secret under manual; infra/secrets.tf).
 */
const stripe = (env: Env) => env.BILLING_PROVIDER?.trim() === 'stripe';
const ONLY_WHEN: Record<string, (env: Env) => boolean> = {
	FEED_CREDENTIAL_PRIVATE_KEY: (env) => env.STATION_API_FEEDS?.trim() === 'on',
	STRIPE_SECRET_KEY: stripe,
	BILLING_WEBHOOK_SECRET: stripe
};

/** The keys `role`'s secret holds in `env`: RUNTIME_SECRETS[role], less any whose switch is off. */
export function runtimeSecretKeys(role: Role, env: Env = process.env): readonly string[] {
	return RUNTIME_SECRETS[role].filter((k) => ONLY_WHEN[k]?.(env) ?? true);
}

type Env = Record<string, string | undefined>;
type Fetch = (secretId: string, versionId?: string) => Promise<string>;

const set = (v: string | undefined) => v !== undefined && v.trim() !== '';

export class RuntimeSecretError extends Error {
	override name = 'RuntimeSecretError';
}

/**
 * Put `role`'s runtime secrets in `env` (process.env by default). Off Lambda
 * (no AWS_LAMBDA_FUNCTION_NAME) and for a role with no secrets (in this env:
 * runtimeSecretKeys) it does nothing; the config check (config/production.ts)
 * then refuses a switched-off key that is set anyway.
 */
export async function loadRuntimeSecrets(role: Role, env: Env = process.env, fetch: Fetch = getSecretString): Promise<void> {
	const keys = runtimeSecretKeys(role, env);
	if (!env.AWS_LAMBDA_FUNCTION_NAME || keys.length === 0) return;
	const fail = (problem: string, cause?: unknown) => new RuntimeSecretError(`refusing to start the ${role} Lambda: its runtime secret ${problem}`, cause ? { cause } : undefined);

	const inEnv = keys.filter((k) => set(env[k]));
	if (inEnv.length) throw fail(`keys are in the function's environment, where any GetFunctionConfiguration caller can read them: ${inEnv.join(', ')}`);
	const arn = env.RUNTIME_SECRET_ARN?.trim() ?? '';
	if (!/^arn:aws[a-z-]*:secretsmanager:/.test(arn)) throw fail('is not named (RUNTIME_SECRET_ARN is not a Secrets Manager ARN)');
	const version = env.RUNTIME_SECRET_VERSION?.trim() || undefined;

	let raw: string;
	try {
		raw = await fetch(arn, version);
	} catch (err) {
		// The SDK's error names the ARN and the denied action, never a value.
		throw fail(`could not be read (${err instanceof Error ? err.name : 'error'})`, err);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// Not the parser's message: it quotes the text it choked on.
		throw fail('is not JSON');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('is not a JSON object');
	const values = parsed as Record<string, unknown>;
	const missing = keys.filter((k) => typeof values[k] !== 'string' || !set(values[k] as string));
	if (missing.length) throw fail(`is missing keys: ${missing.join(', ')}`);
	const extra = Object.keys(values).filter((k) => !keys.includes(k));
	if (extra.length) throw fail(`holds keys this Lambda must not have: ${extra.join(', ')}`);
	for (const k of keys) env[k] = values[k] as string;
}
