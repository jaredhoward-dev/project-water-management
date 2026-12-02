// The model proxy's entry point (lambda-model.ts, issue #965), loaded the way
// a cold start loads it (the runtime's streaming stand-in, no Lambda env), and
// driven with a direct invoke's payload against a stubbed Messages API on
// localhost: the real SDK, a made-up key, no network. What it checks here is
// what only the entry decides: the model is the proxy's own ASSISTANT_MODEL
// (the request has none to give), its output cap is the proxy's, and the key
// reaches the API and nowhere else. The production config check is
// production.security.test.ts's; the request checks and error lines are
// assistant/modelProxy.test.ts's.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeRuntime } from './__tests__/lambdaRuntime.js';

const KEY = `sk-ant-${'t'.repeat(32)}`;
let server: Server | null = null;
afterEach(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.resetModules();
	vi.restoreAllMocks();
	server?.closeAllConnections();
	await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
	server = null;
});

/** The Messages API: one short streamed answer, recording each request. */
async function messagesApi(seen: { headers: IncomingMessage['headers']; body: Record<string, unknown> }[]): Promise<string> {
	server = createServer((req, res) => {
		let raw = '';
		req.on('data', (c) => (raw += c));
		req.on('end', () => {
			seen.push({ headers: req.headers, body: JSON.parse(raw || '{}') });
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			const events = [
				{ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 } } },
				{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
				{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Rain.' } },
				{ type: 'content_block_stop', index: 0 },
				{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
				{ type: 'message_stop' }
			];
			for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
			res.end();
		});
	});
	await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
	return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function invoke(event: unknown): Promise<Record<string, unknown>[]> {
	vi.stubGlobal('awslambda', fakeRuntime);
	const { handler } = (await import('./lambda-model.js')) as unknown as { handler: (e: unknown, out: Writable) => Promise<void> };
	const chunks: Buffer[] = [];
	const out = new Writable({
		write(c, _e, cb) {
			chunks.push(Buffer.from(c));
			cb();
		}
	});
	await handler(event, out);
	return Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const payload = (over: Record<string, unknown> = {}) => ({ v: 1, system: 's', messages: [{ role: 'user', content: 'Why?' }], tools: [], maxOutputTokens: 512, ...over });

describe('lambda-model', () => {
	it('calls the API on its own model with the key, and streams the answer back as NDJSON', async () => {
		const seen: { headers: IncomingMessage['headers']; body: Record<string, unknown> }[] = [];
		vi.stubEnv('ANTHROPIC_BASE_URL', await messagesApi(seen));
		vi.stubEnv('ANTHROPIC_API_KEY', KEY);
		vi.stubEnv('ASSISTANT_PROVIDER', 'anthropic');
		vi.stubEnv('ASSISTANT_MODEL', 'claude-haiku-4-5');
		vi.stubEnv('ASSISTANT_MAX_OUTPUT_TOKENS', '1024');
		vi.stubEnv('ASSISTANT_MODEL_FUNCTION', '');
		const logged = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'info'), vi.spyOn(console, 'error'), vi.spyOn(console, 'log')];
		expect(await invoke(payload())).toEqual([
			{ type: 'text', delta: 'Rain.' },
			{ type: 'usage', inputTokens: 40, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 }
		]);
		expect(seen).toHaveLength(1);
		expect(seen[0]!.body.model).toBe('claude-haiku-4-5');
		expect(seen[0]!.body.max_tokens).toBe(512);
		expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
		expect(logged.flatMap((s) => s.mock.calls).map(String).join('\n')).not.toContain(KEY);
	});

	it('refuses a request naming a model, or more output than its own cap, without calling the API', async () => {
		const seen: { headers: IncomingMessage['headers']; body: Record<string, unknown> }[] = [];
		vi.stubEnv('ANTHROPIC_BASE_URL', await messagesApi(seen));
		vi.stubEnv('ANTHROPIC_API_KEY', KEY);
		vi.stubEnv('ASSISTANT_MODEL', 'claude-haiku-4-5');
		vi.stubEnv('ASSISTANT_MAX_OUTPUT_TOKENS', '1024');
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		for (const event of [payload({ model: 'claude-opus-5-5' }), payload({ maxOutputTokens: 4096 })]) {
			expect(await invoke(event)).toEqual([{ type: 'error', status: 400, name: 'InvalidProxyRequest' }]);
			vi.resetModules();
		}
		expect(seen).toEqual([]);
	});

	it('makes no SDK retry, so one call fits its Lambda timeout, and reports the failure as status and class', async () => {
		let calls = 0;
		server = createServer((req, res) => {
			req.resume();
			req.on('end', () => {
				calls++;
				res.writeHead(529, { 'content-type': 'application/json', 'retry-after-ms': '1' });
				res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
			});
		});
		await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
		vi.stubEnv('ANTHROPIC_BASE_URL', `http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
		vi.stubEnv('ANTHROPIC_API_KEY', KEY);
		vi.stubEnv('ASSISTANT_MODEL', 'claude-haiku-4-5');
		vi.stubEnv('ASSISTANT_MAX_OUTPUT_TOKENS', '1024');
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const lines = await invoke(payload());
		expect(calls).toBe(1);
		expect(lines.at(-1)).toMatchObject({ type: 'error', status: 529 });
	});
});
