// The wire format between the assistant and the model proxy Lambda (issue
// #965): what anthropicLambda.ts sends with InvokeWithResponseStream and what
// lambda-model.ts (through assistant/modelProxy.ts) streams back. Both sides
// import it, so they can't drift.
//
// Request: `{ v: 1, system, messages, tools, maxOutputTokens }`, the
// provider's ProviderRequest less its signal. No model: the proxy calls its
// own ASSISTANT_MODEL, so a caller can never pick another (or a dearer) one.
// Response: NDJSON, one ProviderEvent a line in the order the provider yields
// them (text deltas, tool calls, exactly one usage), or, when the upstream
// fails, an error line last: `{"type":"error","status":<HTTP status|null>,
// "name":"<SDK error class>"}`. Never the key, and the prompt and the reply
// only as the events themselves.
import { z } from 'zod';
import type { ProviderEvent, ProviderRequest } from '../types.js';
import { UPSTREAM_NAME } from './anthropicError.js';

export const MODEL_PROXY_WIRE_VERSION = 1;
/** The largest request the proxy reads: a synchronous invoke's payload limit. */
export const MAX_PROXY_PAYLOAD_BYTES = 6 * 1024 * 1024;
/** The longest NDJSON line either side accepts; a text delta or a tool call is far shorter. */
export const MAX_EVENT_LINE_BYTES = 1024 * 1024;

export type ProxyRequest = Omit<ProviderRequest, 'signal'> & { v: typeof MODEL_PROXY_WIRE_VERSION };

/** The proxy's error line: the upstream's HTTP status (null when none came back) and the error's class. */
export type ProxyErrorLine = { type: 'error'; status: number | null; name: string };
export type ProxyLine = ProviderEvent | ProxyErrorLine;

/** The body anthropicLambda.ts sends for one hop. */
export function proxyRequest(req: ProviderRequest): ProxyRequest {
	return { v: MODEL_PROXY_WIRE_VERSION, system: req.system, messages: req.messages, tools: req.tools, maxOutputTokens: req.maxOutputTokens };
}

const id = z.string().min(1).max(256);
const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const toolCall = z.object({ id, name: toolName, arguments: z.unknown() }).strict();
const turnMessage = z.discriminatedUnion('role', [
	z.object({ role: z.literal('user'), content: z.string() }).strict(),
	z.object({ role: z.literal('assistant'), content: z.string(), toolCalls: z.array(toolCall).max(64).optional() }).strict(),
	z.object({ role: z.literal('tool'), toolCallId: id, name: toolName, content: z.string() }).strict()
]);
const toolSpec = z.object({ name: toolName, description: z.string(), parameters: z.record(z.string(), z.unknown()) }).strict();

/** What the proxy accepts: exactly the request above, at most `maxOutputTokens` (its own ASSISTANT_MAX_OUTPUT_TOKENS) a hop. */
export function proxyRequestSchema(maxOutputTokens: number) {
	return z
		.object({
			v: z.literal(MODEL_PROXY_WIRE_VERSION),
			system: z.string(),
			messages: z.array(turnMessage).min(1).max(2000),
			tools: z.array(toolSpec).max(64),
			maxOutputTokens: z.number().int().min(1).max(maxOutputTokens)
		})
		.strict();
}

const tokens = z.number().int().min(0).max(1e9);
/** A line as the assistant reads it back; anything else is a broken proxy, never passed on. */
export const proxyLineSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('text'), delta: z.string() }),
	z.object({ type: z.literal('tool_call'), call: toolCall }),
	z.object({ type: z.literal('usage'), inputTokens: tokens, outputTokens: tokens, cacheReadTokens: tokens.optional(), cacheWriteTokens: tokens.optional() }),
	z.object({ type: z.literal('error'), status: z.number().int().min(100).max(599).nullable(), name: z.string().regex(UPSTREAM_NAME) })
]);

/** One NDJSON line for `line`. */
export const ndjson = (line: ProxyLine): string => `${JSON.stringify(line)}\n`;

/**
 * Splits a byte stream into lines, whatever the chunking: a line may arrive in
 * pieces, a chunk may end inside a multi-byte character. Throws on a line past
 * MAX_EVENT_LINE_BYTES rather than buffering without bound.
 */
export class LineSplitter {
	private readonly decoder = new TextDecoder('utf-8', { fatal: true });
	private buf = '';

	/** The whole lines `chunk` completes (blank lines dropped). */
	push(chunk: Uint8Array): string[] {
		this.buf += this.decoder.decode(chunk, { stream: true });
		const parts = this.buf.split('\n');
		this.buf = parts.pop()!;
		// Every line, whole or still open, in UTF-8 bytes: one chunk may carry a whole over-long line.
		for (const l of [...parts, this.buf]) if (Buffer.byteLength(l, 'utf8') > MAX_EVENT_LINE_BYTES) throw new RangeError('A model proxy line is too long.');
		return parts.filter((l) => l.trim() !== '');
	}

	/** What is left at the end of the stream: a last line without its newline, if any. */
	end(): string[] {
		const rest = this.buf + this.decoder.decode();
		this.buf = '';
		return rest.trim() === '' ? [] : [rest];
	}
}
