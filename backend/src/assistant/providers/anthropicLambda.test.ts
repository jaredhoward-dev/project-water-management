// The anthropic provider's lambda transport (issue #965) against a stand-in
// Lambda client: what it sends (no model, no signal), how it reads the proxy's
// NDJSON back whatever the chunking, and how it fails: the proxy's error line,
// a function error, a line it doesn't know, a stream cut short, an abort.
// The round trip through the proxy's own code is modelProxy.test.ts's.
import { describe, expect, it, vi } from 'vitest';
import type { ProviderEvent, ProviderRequest } from '../types.js';
import { anthropicProvider } from './anthropic.js';
import { AnthropicUpstreamError } from './anthropicError.js';
import { anthropicLambdaProvider, type LambdaInvoker, ModelProxyError } from './anthropicLambda.js';
import { LineSplitter, MAX_EVENT_LINE_BYTES } from './modelProxyWire.js';

const FN = 'water-management-assistant-model';
const enc = (s: string) => new TextEncoder().encode(s);
type StreamEvent = { PayloadChunk?: { Payload: Uint8Array }; InvokeComplete?: { ErrorCode?: string } };

/** A client whose invoke answers `events` (chunks of bytes, then any completion), recording each request. */
function client(events: StreamEvent[] | ((signal?: AbortSignal) => AsyncIterable<StreamEvent>)) {
	const sent: { input: { FunctionName?: string; Payload?: Uint8Array }; signal?: AbortSignal }[] = [];
	const c: LambdaInvoker = {
		send: vi.fn(async (command, options) => {
			sent.push({ input: command.input as never, signal: options?.abortSignal });
			const stream =
				typeof events === 'function'
					? events(options?.abortSignal)
					: (async function* () {
							yield* events;
						})();
			return { EventStream: stream as never };
		})
	};
	return { c, sent };
}
const chunk = (s: string): StreamEvent => ({ PayloadChunk: { Payload: enc(s) } });
const lines = (...ls: unknown[]) => ls.map((l) => `${JSON.stringify(l)}\n`).join('');
const USAGE = { type: 'usage', inputTokens: 120, outputTokens: 7, cacheReadTokens: 100, cacheWriteTokens: 0 };

const req = (over: Partial<ProviderRequest> = {}): ProviderRequest => ({
	system: 'You help with a catchment model.',
	messages: [{ role: 'user', content: 'Why no response at gauge X?' }],
	tools: [{ name: 'get_series', description: 'A series', parameters: { type: 'object' } }],
	maxOutputTokens: 512,
	...over
});
async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
	const out: ProviderEvent[] = [];
	for await (const e of it) out.push(e);
	return out;
}
const failure = (it: AsyncIterable<ProviderEvent>) => collect(it).then(
	() => null,
	(e: unknown) => e as Error
);

describe('anthropic provider, lambda transport', () => {
	it('is the transport whenever ASSISTANT_MODEL_FUNCTION names the proxy, else the direct one', async () => {
		const { c, sent } = client([chunk(lines(USAGE))]);
		expect(anthropicProvider({ model: 'claude-sonnet-5-5', modelFunction: FN }).name).toBe('anthropic');
		// Same events through the explicit constructor with the stand-in client.
		await collect(anthropicLambdaProvider(FN, { client: c }).complete(req()));
		expect(sent[0]!.input.FunctionName).toBe(FN);
	});

	it('sends the hop as the wire format: version, system, messages, tools and the output cap, never a model or the signal', async () => {
		const { c, sent } = client([chunk(lines(USAGE))]);
		const ac = new AbortController();
		await collect(anthropicLambdaProvider(FN, { client: c }).complete(req({ signal: ac.signal })));
		const body = JSON.parse(new TextDecoder().decode(sent[0]!.input.Payload));
		expect(body).toEqual({ v: 1, ...req(), signal: undefined });
		expect(Object.keys(body).sort()).toEqual(['maxOutputTokens', 'messages', 'system', 'tools', 'v']);
		// The invoke has its own signal (so an early stop closes the stream), linked to the caller's.
		expect(sent[0]!.signal).toBeInstanceOf(AbortSignal);
	});

	it('reads the events back in order, with lines split across chunks and characters across bytes', async () => {
		const text = lines({ type: 'text', delta: 'Rain fell ' }, { type: 'text', delta: 'on the dam — 12 mm.' });
		const call = lines({ type: 'tool_call', call: { id: 't1', name: 'get_series', arguments: { node: 'A' } } });
		const all = enc(text + call + lines(USAGE));
		// Every 7 bytes: a chunk boundary inside lines, and inside the em dash's three bytes.
		const parts: StreamEvent[] = [];
		for (let i = 0; i < all.length; i += 7) parts.push({ PayloadChunk: { Payload: all.slice(i, i + 7) } });
		const { c } = client([...parts, { InvokeComplete: {} }]);
		expect(await collect(anthropicLambdaProvider(FN, { client: c }).complete(req()))).toEqual([
			{ type: 'text', delta: 'Rain fell ' },
			{ type: 'text', delta: 'on the dam — 12 mm.' },
			{ type: 'tool_call', call: { id: 't1', name: 'get_series', arguments: { node: 'A' } } },
			USAGE
		]);
	});

	it('takes a last line without its newline', async () => {
		const { c } = client([chunk(`${lines({ type: 'text', delta: 'a' })}${JSON.stringify(USAGE)}`)]);
		expect(await collect(anthropicLambdaProvider(FN, { client: c }).complete(req()))).toEqual([{ type: 'text', delta: 'a' }, USAGE]);
	});

	it('turns the proxy’s error line into the upstream error, naming only its status and class', async () => {
		const { c } = client([chunk(lines({ type: 'text', delta: 'partial' }, { type: 'error', status: 429, name: 'RateLimitError' }))]);
		const seen: ProviderEvent[] = [];
		const err = await (async () => {
			try {
				for await (const e of anthropicLambdaProvider(FN, { client: c }).complete(req())) seen.push(e);
				return null;
			} catch (e) {
				return e as AnthropicUpstreamError;
			}
		})();
		expect(seen).toEqual([{ type: 'text', delta: 'partial' }]);
		expect(err).toBeInstanceOf(AnthropicUpstreamError);
		expect(err!.name).toBe('RateLimitError');
		expect(err!.status).toBe(429);
		expect(err!.message).toBe('The Anthropic API is rate limiting this account; try again shortly.');
		// No status (the proxy couldn't reach the API).
		const { c: c2 } = client([chunk(lines({ type: 'error', status: null, name: 'APIConnectionTimeoutError' }))]);
		const e2 = (await failure(anthropicLambdaProvider(FN, { client: c2 }).complete(req()))) as AnthropicUpstreamError;
		expect([e2.name, e2.status, e2.message]).toEqual(['APIConnectionTimeoutError', null, 'The Anthropic API took too long to answer.']);
	});

	it('fails a hop the proxy broke: a function error, a line it doesn’t know, an event after the usage, a stream with no usage', async () => {
		const cases: [string, StreamEvent[]][] = [
			['Unhandled', [chunk(lines({ type: 'text', delta: 'a' })), { InvokeComplete: { ErrorCode: 'Unhandled' } }]],
			['FunctionError', [{ InvokeComplete: { ErrorCode: 'Runtime.ExitError: with text' } }]],
			['BadLine', [chunk('not json\n')]],
			['BadLine', [chunk(lines({ type: 'thinking', delta: 'x' }))]],
			['BadLine', [chunk(lines({ type: 'error', status: 429, name: 'Rate limit; key sk-ant-xyz' }))]],
			['BadLine', [chunk(lines({ type: 'usage', inputTokens: -1, outputTokens: 0 }))]],
			['EventAfterUsage', [chunk(lines(USAGE, { type: 'text', delta: 'late' }))]],
			['Truncated', [chunk(lines({ type: 'text', delta: 'cut' }))]],
			['Truncated', []],
			['BadStream', [{ PayloadChunk: { Payload: new Uint8Array([0xff, 0xfe, 0x0a]) } }]],
			['BadStream', [chunk('x'.repeat(MAX_EVENT_LINE_BYTES + 1))]]
		];
		for (const [code, events] of cases) {
			const err = await failure(anthropicLambdaProvider(FN, { client: client(events).c }).complete(req()));
			expect(err, code).toBeInstanceOf(ModelProxyError);
			expect((err as ModelProxyError).code, JSON.stringify(events.map((e) => e.InvokeComplete ?? 'chunk'))).toBe(code);
			expect(err!.message).not.toContain('sk-ant');
		}
	});

	it('passes the Lambda client’s own error on (its name and status are what the log keeps)', async () => {
		const denied = Object.assign(new Error('User is not authorized to perform: lambda:InvokeFunction'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } });
		const c: LambdaInvoker = { send: vi.fn(async () => Promise.reject(denied)) };
		expect(await failure(anthropicLambdaProvider(FN, { client: c }).complete(req()))).toBe(denied);
	});

	it('stops when the caller aborts, with the caller’s reason, and aborts the invoke', async () => {
		let invokeSignal: AbortSignal | undefined;
		const { c } = client((signal) => {
			invokeSignal = signal;
			return (async function* () {
				yield chunk(lines({ type: 'text', delta: 'partial' }));
				// Then nothing, until the invoke is aborted.
				await new Promise((_, reject) => {
					const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
					if (signal!.aborted) fail();
					else signal!.addEventListener('abort', fail);
				});
			})();
		});
		const ac = new AbortController();
		const seen: ProviderEvent[] = [];
		const run = (async () => {
			for await (const e of anthropicLambdaProvider(FN, { client: c }).complete(req({ signal: ac.signal }))) {
				seen.push(e);
				ac.abort(new Error('the reader left'));
			}
		})();
		await expect(run).rejects.toThrow('the reader left');
		expect(seen).toEqual([{ type: 'text', delta: 'partial' }]);
		expect(invokeSignal!.aborted).toBe(true);
	});

	it('closes the invoke when the reader stops early', async () => {
		const { c, sent } = client([chunk(lines({ type: 'text', delta: 'a' }, { type: 'text', delta: 'b' }, USAGE))]);
		for await (const _ of anthropicLambdaProvider(FN, { client: c }).complete(req())) break;
		expect(sent[0]!.signal!.aborted).toBe(true);
	});

	it('refuses to start a hop that is already aborted', async () => {
		const { c } = client([]);
		const ac = new AbortController();
		ac.abort(new Error('gone already'));
		await expect(collect(anthropicLambdaProvider(FN, { client: c }).complete(req({ signal: ac.signal })))).rejects.toThrow('gone already');
		expect(c.send).not.toHaveBeenCalled();
	});
});

describe('LineSplitter', () => {
	it('drops blank lines and keeps a partial one for the next chunk', () => {
		const s = new LineSplitter();
		expect(s.push(enc('a\n\nb'))).toEqual(['a']);
		expect(s.push(enc('c\n'))).toEqual(['bc']);
		expect(s.end()).toEqual([]);
	});

	it('refuses an over-long line that arrives whole in one chunk, beside a short one', () => {
		const s = new LineSplitter();
		expect(() => s.push(enc(`{}\n${'x'.repeat(MAX_EVENT_LINE_BYTES + 1)}\n`))).toThrow(RangeError);
	});

	it('measures the cap in UTF-8 bytes, not characters', () => {
		const s = new LineSplitter();
		// Each "é" is 2 bytes: just over the cap in bytes while under it in characters.
		const line = 'é'.repeat(Math.floor(MAX_EVENT_LINE_BYTES / 2) + 1);
		expect(line.length).toBeLessThan(MAX_EVENT_LINE_BYTES);
		expect(() => s.push(enc(`${line}\n`))).toThrow(RangeError);
	});
});
