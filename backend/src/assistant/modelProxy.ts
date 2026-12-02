// The model proxy's work (issue #965; its entry point is lambda-model.ts):
// read one hop's request from the assistant, call the Anthropic API with the
// direct transport, and stream each event back as an NDJSON line
// (providers/modelProxyWire.ts).
//
// The request is checked before anything is sent upstream: exactly the wire
// format's fields (no model: the proxy's own ASSISTANT_MODEL is the only one
// it calls), at most MAX_PROXY_PAYLOAD_BYTES, and no more output tokens a hop
// than its own ASSISTANT_MAX_OUTPUT_TOKENS. Anything else gets one error line
// (400, InvalidProxyRequest) and no model call.
//
// It logs only the outcome's status and error class (`assistant_model_failed`,
// `assistant_model_refused`): never the key, the prompt, the reply or a
// validation issue's text. When the caller goes away (the assistant's turn
// aborted, so the invoke stream closed), the upstream call is aborted too.
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { logEvent } from '../logging/logEvent.js';
import { AnthropicUpstreamError } from './providers/anthropicError.js';
import { MAX_PROXY_PAYLOAD_BYTES, ndjson, type ProxyLine, proxyRequestSchema } from './providers/modelProxyWire.js';
import type { AssistantProvider, ProviderRequest } from './types.js';

export interface ModelProxyDeps {
	/** The direct anthropic provider, on the proxy's own ASSISTANT_MODEL. */
	provider: AssistantProvider;
	/** The proxy's ASSISTANT_MAX_OUTPUT_TOKENS: a request asking for more is refused. */
	maxOutputTokens: number;
}

/** The request's size as JSON, or Infinity when it isn't serializable. */
function payloadBytes(event: unknown): number {
	try {
		return Buffer.byteLength(JSON.stringify(event ?? null), 'utf8');
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

/** Serve one invocation: `event` is the invoke's JSON payload, `out` its response stream. */
export async function serveModelRequest(event: unknown, out: Writable, deps: ModelProxyDeps): Promise<void> {
	const ac = new AbortController();
	// The stream closing before we end it means the caller stopped reading.
	let ended = false;
	const gone = () => {
		if (!ended) ac.abort(new Error('The caller closed the model proxy stream.'));
	};
	out.once('close', gone);
	out.once('error', gone);

	const write = async (line: ProxyLine) => {
		if (ac.signal.aborted) return;
		if (!out.write(ndjson(line))) await Promise.race([once(out, 'drain'), once(ac.signal, 'abort')]);
	};
	const end = async () => {
		ended = true;
		out.end();
		await finished(out).catch(() => {});
	};

	const bytes = payloadBytes(event);
	const parsed = bytes <= MAX_PROXY_PAYLOAD_BYTES ? proxyRequestSchema(deps.maxOutputTokens).safeParse(event) : null;
	if (!parsed?.success) {
		logEvent('warn', { event: 'assistant_model_refused', reason: parsed ? 'invalid' : 'too_large', issues: parsed ? parsed.error.issues.length : 0 });
		await write({ type: 'error', status: 400, name: 'InvalidProxyRequest' });
		await end();
		return;
	}

	const { v: _v, ...body } = parsed.data;
	// The schema is the wire type's (a tool call's `arguments` is required there, unknown here).
	const req = body as Omit<ProviderRequest, 'signal'>;
	try {
		for await (const ev of deps.provider.complete({ ...req, signal: ac.signal })) {
			await write(ev);
			if (ac.signal.aborted) break;
		}
	} catch (err) {
		if (ac.signal.aborted) {
			await end();
			return;
		}
		const line: ProxyLine =
			err instanceof AnthropicUpstreamError ? { type: 'error', status: err.status, name: err.name } : { type: 'error', status: null, name: 'ProxyError' };
		logEvent('warn', { event: 'assistant_model_failed', status: line.status, error: line.name });
		await write(line);
	}
	await end();
}
