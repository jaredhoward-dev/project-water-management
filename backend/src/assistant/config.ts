// The assistant's settings (issue #610), read from the environment on each
// call so tests can change them. Every one falls back to a local-first
// default: ASSISTANT_PROVIDER=off hides the chat, so no dev server needs a
// key. config/production.ts classifies each and refuses `mock` in production.
import type { AssistantProviderName } from './types.js';

const PROVIDERS: readonly AssistantProviderName[] = ['off', 'mock', 'ollama', 'anthropic'];

/**
 * An output token counts as this many tokens against every cap (the month's
 * per project, per person and in all, and a turn's): Claude's output costs
 * five times its input on the Anthropic API, so a cap in weighted tokens is a cap in
 * money at the input price (262_assistant_usage.sql weighs the same).
 */
export const OUTPUT_TOKEN_WEIGHT = 5;

/** Tokens as the caps count them: input + OUTPUT_TOKEN_WEIGHT × output. */
export function weightedTokens(inputTokens: number, outputTokens: number): number {
	return inputTokens + OUTPUT_TOKEN_WEIGHT * outputTokens;
}

/**
 * Seconds past the turn's deadline (cfg.turnSeconds) a reservation lasts
 * before it is charged in full as unsettled: past the assistant Lambda's
 * timeout (the deadline + 15 s, infra/assistant.tf), so a turn that ends
 * normally always settles first, and only a Lambda that died leaves one.
 */
export const RESERVATION_MARGIN_SECONDS = 120;

/** The longest reservation app_assistant_begin takes (264, 364: 1 to 3600 s; anything else is invalid_parameter_value). */
export const MAX_RESERVATION_SECONDS = 3600;

/**
 * The longest turn: its reservation (turnSeconds + RESERVATION_MARGIN_SECONDS) must be one the begin takes, or every
 * message fails with a 500 before anything streams. A longer ASSISTANT_TURN_SECONDS (a slow local model) is cut to it.
 */
export const MAX_TURN_SECONDS = MAX_RESERVATION_SECONDS - RESERVATION_MARGIN_SECONDS;

export interface AssistantConfig {
	provider: AssistantProviderName;
	/** The model id the provider is asked for; empty takes the provider's default. */
	model: string;
	/** Ollama's base URL (its OpenAI-compatible API is under /v1). */
	ollamaUrl: string;
	/**
	 * The model proxy Lambda the anthropic provider invokes instead of calling the API itself
	 * (lambda-model.ts; production, whose assistant has no route to the internet). Empty, the
	 * default, calls the API directly with ANTHROPIC_API_KEY (local dev).
	 */
	modelFunction: string;
	/** Weighted tokens (weightedTokens) one project may use in a calendar month (UTC). */
	tokensPerMonth: number;
	/** Weighted tokens one person may use in a calendar month (UTC), across projects. */
	tokensPerUserMonth: number;
	/** Weighted tokens the whole deployment may use in a calendar month (UTC): the cap no number of projects or accounts gets past. */
	tokensTotalPerMonth: number;
	/** Messages one user may send in an hour, across projects. */
	messagesPerHour: number;
	/** Model calls in one turn; the turn ends with an error event past it. */
	maxHops: number;
	/**
	 * Weighted tokens one turn may use at most, every hop together: the ceiling of
	 * the budget app_assistant_begin reserves (less when a month's cap has less
	 * left; 264_assistant_reservation). The turn ends with an
	 * `assistant_turn_limit` error event before a hop that wouldn't fit it.
	 */
	maxTurnTokens: number;
	/** Tool calls run from one model call; the calls past it get an error result. */
	maxToolCallsPerHop: number;
	/** Output tokens one model call may use. */
	maxOutputTokens: number;
	/** Characters of one tool result the model sees; longer results are cut with a note. */
	maxToolResultChars: number;
	/** Characters of conversation the page may send; older turns are dropped first, a newest message past it is refused. */
	maxInputChars: number;
	/** Seconds between `: keepalive` comments on the stream (CloudFront's origin read timeout is 35 s). */
	keepaliveSeconds: number;
	/**
	 * Seconds one turn may take, every hop and tool call included; past it the
	 * turn ends with an `assistant_timeout` error event. Below the assistant
	 * Lambda's timeout, so the turn ends cleanly and its tokens are charged.
	 * At most MAX_TURN_SECONDS (3480), so its reservation fits app_assistant_begin's cap.
	 */
	turnSeconds: number;
	/** Micro-USD one person may spend a UTC day on a Free account (336_assistant_dollar_caps; enforced only with BILLING_ENFORCED). */
	freeUsdMicrosPerDay: number;
	/** Messages one person may send a UTC day on a Free account (as above). */
	freeMessagesPerDay: number;
	/** Micro-USD the Free and trial accounts together may spend a UTC month: the paced Free pool (as above). */
	poolUsdMicrosPerMonth: number;
}

/** A dollar amount (e.g. `0.30`) as whole micro-USD, or the fallback when unset or not a number ≥ 0. */
function usdMicros(v: string | undefined, fallbackUsd: number): number {
	const n = Number(v);
	return Math.round((v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : fallbackUsd) * 1e6);
}

function int(v: string | undefined, fallback: number): number {
	const n = Number(v);
	return v !== undefined && v !== '' && Number.isInteger(n) && n > 0 ? n : fallback;
}

export function assistantProvider(env: Record<string, string | undefined> = process.env): AssistantProviderName {
	const v = (env.ASSISTANT_PROVIDER ?? '').trim();
	return (PROVIDERS as readonly string[]).includes(v) ? (v as AssistantProviderName) : 'off';
}

export function assistantConfig(env: Record<string, string | undefined> = process.env): AssistantConfig {
	return {
		provider: assistantProvider(env),
		model: (env.ASSISTANT_MODEL ?? '').trim(),
		ollamaUrl: (env.OLLAMA_URL ?? '').trim() || 'http://localhost:11434',
		modelFunction: (env.ASSISTANT_MODEL_FUNCTION ?? '').trim(),
		tokensPerMonth: int(env.ASSISTANT_TOKENS_PER_MONTH, 2_000_000),
		tokensPerUserMonth: int(env.ASSISTANT_TOKENS_PER_USER_MONTH, 1_000_000),
		tokensTotalPerMonth: int(env.ASSISTANT_TOKENS_PER_MONTH_TOTAL, 20_000_000),
		messagesPerHour: int(env.ASSISTANT_MESSAGES_PER_HOUR, 30),
		maxHops: int(env.ASSISTANT_MAX_HOPS, 6),
		maxTurnTokens: int(env.ASSISTANT_MAX_TURN_TOKENS, 150_000),
		maxToolCallsPerHop: int(env.ASSISTANT_MAX_TOOL_CALLS_PER_HOP, 4),
		maxOutputTokens: int(env.ASSISTANT_MAX_OUTPUT_TOKENS, 1024),
		maxToolResultChars: int(env.ASSISTANT_MAX_TOOL_RESULT_CHARS, 12_000),
		maxInputChars: int(env.ASSISTANT_MAX_INPUT_CHARS, 40_000),
		keepaliveSeconds: int(env.ASSISTANT_KEEPALIVE_SECONDS, 15),
		turnSeconds: Math.min(int(env.ASSISTANT_TURN_SECONDS, 100), MAX_TURN_SECONDS),
		// Issue #641, accepted 2026-10-29: $0.30 or 20 messages a day on Free, a $30 Free pool a month.
		freeUsdMicrosPerDay: usdMicros(env.ASSISTANT_FREE_USD_PER_DAY, 0.3),
		freeMessagesPerDay: int(env.ASSISTANT_FREE_MESSAGES_PER_DAY, 20),
		poolUsdMicrosPerMonth: usdMicros(env.ASSISTANT_FREE_POOL_USD_PER_MONTH, 30)
	};
}
