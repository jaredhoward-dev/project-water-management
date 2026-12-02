// The model proxy's work (assistant/modelProxy.ts, issue #965), with stand-in
// providers: it refuses a request outside the wire format before any model
// call, streams the provider's events as NDJSON, ends with an error line
// naming only status and class, aborts the call when the caller goes away,
// and never logs the prompt, the reply or a key. The last block runs the
// assistant's lambda transport against this code end to end.
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serveModelRequest } from './modelProxy.js';
import { AnthropicUpstreamError } from './providers/anthropicError.js';
import { anthropicLambdaProvider, type LambdaInvoker } from './providers/anthropicLambda.js';
import { MAX_PROXY_PAYLOAD_BYTES } from './providers/modelProxyWire.js';
import type { AssistantProvider, ProviderEvent, ProviderRequest } from './types.js';

const PROMPT = 'prompt-text-that-must-never-be-logged';
const REPLY = 'reply-text-that-must-never-be-logged';
const USAGE: ProviderEvent = { type: 'usage', inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
const body = (over: Record<string, unknown> = {}) => ({
	v: 1,
	system: 'You help with a catchment model.',
	messages: [
		{ role: 'user', content: PROMPT },
		{ role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'get_series', arguments: { node: 'A' } }] },
		{ role: 'tool', toolCallId: 't1', name: 'get_series', content: '{"ok":true}' }
	],
	tools: [{ name: 'get_series', description: 'A series', parameters: { type: 'object' } }],
	maxOutputTokens: 1024,
	...over
});

/** A response stream that keeps what was written. */
function sink() {
	const chunks: Buffer[] = [];
	const out = new Writable({
		write(c, _e, cb) {
			chunks.push(Buffer.from(c));
			cb();
		}
	});
	return { out, lines: () => Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) };
}

/** A provider that yields `events` then optionally throws, recording each request. */
function provider(events: ProviderEvent[], fail?: unknown) {
	const seen: ProviderRequest[] = [];
	const p: AssistantProvider = {
		name: 'anthropic',
		async *complete(req) {
			seen.push(req);
			for (const e of events) yield e;
			if (fail) throw fail;
		}
	};
	return { p, seen };
}

const logs = () => {
	const spy = [vi.spyOn(console, 'warn').mockImplementation(() => {}), vi.spyOn(console, 'info').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {})];
	return () => spy.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))).join('\n');
};
afterEach(() => vi.restoreAllMocks());

describe('serveModelRequest', () => {
	it('streams the provider’s events as NDJSON, one a line, and passes the request on without its version', async () => {
		const { p, seen } = provider([{ type: 'text', delta: REPLY }, { type: 'tool_call', call: { id: 't2', name: 'get_settings', arguments: {} } }, USAGE]);
		const { out, lines } = sink();
		const logged = logs();
		await serveModelRequest(body(), out, { provider: p, maxOutputTokens: 1024 });
		expect(lines()).toEqual([{ type: 'text', delta: REPLY }, { type: 'tool_call', call: { id: 't2', name: 'get_settings', arguments: {} } }, USAGE]);
		const { signal, ...rest } = seen[0]!;
		const { v: _v, ...expected } = body();
		expect(rest).toEqual(expected);
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(out.writableEnded).toBe(true);
		expect(logged()).toBe('');
	});

	it('ends with the error line on an upstream failure, logging only status and class', async () => {
		const { p } = provider([{ type: 'text', delta: REPLY }], new AnthropicUpstreamError(529, 'InternalServerError'));
		const { out, lines } = sink();
		const logged = logs();
		await serveModelRequest(body(), out, { provider: p, maxOutputTokens: 1024 });
		expect(lines()).toEqual([{ type: 'text', delta: REPLY }, { type: 'error', status: 529, name: 'InternalServerError' }]);
		expect(logged()).toContain('assistant_model_failed');
		expect(logged()).toContain('InternalServerError');
		for (const s of [PROMPT, REPLY]) expect(logged()).not.toContain(s);
	});

	it('names any other failure ProxyError, never its message (a missing key, a bug)', async () => {
		const { p } = provider([], new Error(`ANTHROPIC_API_KEY sk-ant-must-never-be-printed ${PROMPT}`));
		const { out, lines } = sink();
		const logged = logs();
		await serveModelRequest(body(), out, { provider: p, maxOutputTokens: 1024 });
		expect(lines()).toEqual([{ type: 'error', status: null, name: 'ProxyError' }]);
		expect(logged()).not.toContain('must-never-be-printed');
		expect(logged()).not.toContain(PROMPT);
	});

	it('refuses anything but the wire format, before any model call, with one error line', async () => {
		const bad: [string, unknown][] = [
			['a model of its own', body({ model: 'claude-opus-5-5' })],
			['another version', body({ v: 2 })],
			['no version', (({ v: _v, ...b }) => b)(body())],
			['more output than the proxy’s cap', body({ maxOutputTokens: 1025 })],
			['no output', body({ maxOutputTokens: 0 })],
			['no messages', body({ messages: [] })],
			['an unknown role', body({ messages: [{ role: 'system', content: 'x' }] })],
			['an extra field on a message', body({ messages: [{ role: 'user', content: 'x', cache: true }] })],
			['a tool with a bad name', body({ tools: [{ name: 'a b', description: '', parameters: {} }] })],
			['not an object', 'hello'],
			['nothing', null],
			['too large', body({ system: 'x'.repeat(MAX_PROXY_PAYLOAD_BYTES) })]
		];
		for (const [why, event] of bad) {
			const { p, seen } = provider([USAGE]);
			const { out, lines } = sink();
			const logged = logs();
			await serveModelRequest(event, out, { provider: p, maxOutputTokens: 1024 });
			expect(lines(), why).toEqual([{ type: 'error', status: 400, name: 'InvalidProxyRequest' }]);
			expect(seen, why).toEqual([]);
			expect(logged(), why).toContain('assistant_model_refused');
			expect(logged(), why).not.toContain(PROMPT);
			vi.restoreAllMocks();
		}
		// Positive control: exactly at the cap is taken.
		const { p, seen } = provider([USAGE]);
		await serveModelRequest(body({ maxOutputTokens: 1024 }), sink().out, { provider: p, maxOutputTokens: 1024 });
		expect(seen).toHaveLength(1);
	});

	it('aborts the model call when the caller closes the stream, and writes nothing after', async () => {
		let callSignal: AbortSignal | undefined;
		const p: AssistantProvider = {
			name: 'anthropic',
			async *complete(req) {
				callSignal = req.signal;
				yield { type: 'text', delta: 'first' };
				await new Promise((_, reject) => req.signal!.addEventListener('abort', () => reject(req.signal!.reason)));
			}
		};
		const out = new PassThrough();
		const got: string[] = [];
		out.on('data', (c: Buffer) => {
			got.push(c.toString('utf8'));
			out.destroy(); // the assistant went away after the first line
		});
		const logged = logs();
		await serveModelRequest(body(), out, { provider: p, maxOutputTokens: 1024 });
		expect(callSignal!.aborted).toBe(true);
		expect(got.join('')).toBe(`${JSON.stringify({ type: 'text', delta: 'first' })}\n`);
		expect(logged()).not.toContain('assistant_model_failed');
	});
});

describe('the lambda transport against the proxy, end to end', () => {
	/** A Lambda client that runs serveModelRequest on the payload, as the invoke would, and streams its writes back. */
	const invoker = (p: AssistantProvider, maxOutputTokens = 1024): LambdaInvoker => ({
		send: async (command) => {
			const out = new PassThrough();
			const event = JSON.parse(new TextDecoder().decode(command.input.Payload as Uint8Array));
			void serveModelRequest(event, out, { provider: p, maxOutputTokens });
			return {
				EventStream: (async function* () {
					// Small chunks, so lines span them as the runtime's may.
					for await (const c of out) for (let i = 0; i < c.length; i += 5) yield { PayloadChunk: { Payload: new Uint8Array(c.subarray(i, i + 5)) } };
					yield { InvokeComplete: {} };
				})() as never
			};
		}
	});
	const request: ProviderRequest = { system: 's', messages: [{ role: 'user', content: 'q' }], tools: [], maxOutputTokens: 512 };

	it('carries the events through unchanged', async () => {
		const events: ProviderEvent[] = [{ type: 'text', delta: 'Rain — 12 mm.' }, { type: 'tool_call', call: { id: 't', name: 'get_series', arguments: 'not json' } }, USAGE];
		const out: ProviderEvent[] = [];
		for await (const e of anthropicLambdaProvider('fn', { client: invoker(provider(events).p) }).complete(request)) out.push(e);
		expect(out).toEqual(events);
	});

	it('carries an upstream failure through as the same error', async () => {
		const p = provider([], new AnthropicUpstreamError(401, 'AuthenticationError')).p;
		const err = await (async () => {
			for await (const _ of anthropicLambdaProvider('fn', { client: invoker(p) }).complete(request));
		})().catch((e: unknown) => e as AnthropicUpstreamError);
		expect(err).toBeInstanceOf(AnthropicUpstreamError);
		expect([err!.name, err!.status]).toEqual(['AuthenticationError', 401]);
		expect(err!.message).toBe('The Anthropic API refused the key (check ANTHROPIC_API_KEY).');
	});

	it('a proxy whose cap is below the assistant’s refuses the hop (the two must be set alike)', async () => {
		const err = await (async () => {
			for await (const _ of anthropicLambdaProvider('fn', { client: invoker(provider([USAGE]).p, 256) }).complete(request));
		})().catch((e: unknown) => e as AnthropicUpstreamError);
		expect([err!.name, err!.status]).toEqual(['InvalidProxyRequest', 400]);
	});
});
