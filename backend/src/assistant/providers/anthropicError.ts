// The anthropic provider's one upstream error, whichever transport carried
// it (anthropic.ts calls the API itself; anthropicLambda.ts rebuilds it from
// the model proxy's error line, lambda-model.ts). Its own module so both
// import it without a cycle.

/** What a failure means to the person reading the log; never the upstream's own text. */
function upstreamMessage(status: number | null, name: string): string {
	if (name === 'APIConnectionTimeoutError') return 'The Anthropic API took too long to answer.';
	switch (status) {
		case 401:
		case 403:
			return 'The Anthropic API refused the key (check ANTHROPIC_API_KEY).';
		case 404:
			return 'The Anthropic API has no such model (check ASSISTANT_MODEL).';
		case 429:
			return 'The Anthropic API is rate limiting this account; try again shortly.';
		case 529:
			return 'The Anthropic API is overloaded; try again shortly.';
		default:
			if (status) return `The Anthropic API answered ${status}.`;
			return name === 'StreamError' ? 'The Anthropic API stream failed.' : 'The Anthropic API could not be reached.';
	}
}

/** A safe error class name: a token, never free text (an upstream can't put words in a log through it). */
export const UPSTREAM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The Anthropic API failed: its HTTP status (null when none came back) and the SDK error's class
 * (RateLimitError, AuthenticationError, APIConnectionTimeoutError, …; StreamError for a stream that broke
 * otherwise). `name` is that class and `$metadata.httpStatusCode` the status, the two fields
 * logging/safeError.ts logs, so the assistant's `assistant_provider_failed` line names both. The same error
 * whichever transport carried it: the proxy sends the pair as its error line and anthropicLambda.ts rebuilds it.
 */
export class AnthropicUpstreamError extends Error {
	readonly status: number | null;
	readonly $metadata: { httpStatusCode?: number };
	constructor(status: number | null, name: string) {
		const safe = UPSTREAM_NAME.test(name) ? name : 'APIError';
		super(upstreamMessage(status, safe));
		this.name = safe;
		this.status = status;
		this.$metadata = status === null ? {} : { httpStatusCode: status };
	}
}
