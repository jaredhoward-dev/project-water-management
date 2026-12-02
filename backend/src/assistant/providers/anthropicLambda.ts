// The anthropic provider's lambda transport (issue #965): production's
// assistant runs in private subnets with no route to the internet, so it
// doesn't call the Anthropic API itself. It invokes the model proxy Lambda
// (lambda-model.ts, outside the VPC, which holds the key) through the VPC's
// Lambda interface endpoint with InvokeWithResponseStream
// (@aws-sdk/client-lambda), and reads back the events the proxy's direct
// transport yields, one NDJSON line each (modelProxyWire.ts).
//
// The SDK is imported when a call is made, never at load. A line that isn't
// one the wire format allows, a stream that ends before its usage event, and
// a function error all fail the hop: a broken proxy is never passed on as an
// answer. The proxy's error line becomes the same AnthropicUpstreamError the
// direct transport throws, naming only the status and the error's class.
// The caller's AbortSignal aborts the invoke, and so the proxy's own call.
import type { InvokeWithResponseStreamCommandInput, InvokeWithResponseStreamCommandOutput } from '@aws-sdk/client-lambda';
import type { AssistantProvider, ProviderEvent, ProviderRequest } from '../types.js';
import { AnthropicUpstreamError, UPSTREAM_NAME } from './anthropicError.js';
import { LineSplitter, proxyLineSchema, proxyRequest } from './modelProxyWire.js';

/** The client's one call, so the tests can stand in for it. */
export interface LambdaInvoker {
	send(command: { input: InvokeWithResponseStreamCommandInput }, options?: { abortSignal?: AbortSignal }): Promise<Pick<InvokeWithResponseStreamCommandOutput, 'EventStream'>>;
}

/** The proxy itself failed (not the Anthropic API): `code` is why, a token. */
export class ModelProxyError extends Error {
	override name = 'ModelProxyError';
	readonly code: string;
	constructor(code: string) {
		const safe = UPSTREAM_NAME.test(code) ? code : 'FunctionError';
		super(`The model proxy failed (${safe}).`);
		this.code = safe;
	}
}

let shared: LambdaInvoker | undefined;

export function anthropicLambdaProvider(functionName: string, opts: { client?: LambdaInvoker } = {}): AssistantProvider {
	return {
		name: 'anthropic',
		async *complete(req: ProviderRequest): AsyncIterable<ProviderEvent> {
			const { signal } = req;
			if (signal?.aborted) throw signal.reason;
			const sdk = await import('@aws-sdk/client-lambda');
			const client = opts.client ?? (shared ??= new sdk.LambdaClient({ maxAttempts: 2 }) as unknown as LambdaInvoker);

			// Our own controller, so a hop the orchestrator stops reading early also closes the stream.
			const ac = new AbortController();
			const onAbort = () => ac.abort(signal?.reason);
			signal?.addEventListener('abort', onAbort, { once: true });
			let usage = false;
			const read = (line: string): ProviderEvent => {
				let raw: unknown;
				try {
					raw = JSON.parse(line);
				} catch {
					throw new ModelProxyError('BadLine');
				}
				const parsed = proxyLineSchema.safeParse(raw);
				if (!parsed.success) throw new ModelProxyError('BadLine');
				const ev = parsed.data;
				if (ev.type === 'error') throw new AnthropicUpstreamError(ev.status, ev.name);
				// Exactly one usage, and it is last.
				if (usage) throw new ModelProxyError('EventAfterUsage');
				if (ev.type === 'usage') usage = true;
				return ev as ProviderEvent;
			};
			// Bytes that aren't UTF-8, or a line past the cap: the splitter's own errors, as the proxy's fault.
			const lines = new LineSplitter();
			const split = (f: () => string[]) => {
				try {
					return f();
				} catch {
					throw new ModelProxyError('BadStream');
				}
			};
			try {
				const payload = new TextEncoder().encode(JSON.stringify(proxyRequest(req)));
				const res = await client.send(new sdk.InvokeWithResponseStreamCommand({ FunctionName: functionName, Payload: payload }), { abortSignal: ac.signal });
				for await (const ev of res.EventStream ?? []) {
					const chunk = ev.PayloadChunk?.Payload;
					if (chunk) {
						for (const line of split(() => lines.push(chunk))) {
							yield read(line);
							// The reader may abort while this hop waits at the yield: stop before reading on.
							if (signal?.aborted) throw signal.reason;
						}
					} else if (ev.InvokeComplete?.ErrorCode) {
						throw new ModelProxyError(ev.InvokeComplete.ErrorCode);
					}
				}
				for (const line of split(() => lines.end())) yield read(line);
				if (signal?.aborted) throw signal.reason;
				if (!usage) throw new ModelProxyError('Truncated');
			} catch (err) {
				if (signal?.aborted) throw signal.reason;
				// Ours (AnthropicUpstreamError, ModelProxyError) or the SDK's own (ResourceNotFoundException, TooManyRequestsException, …): its name and status are what
				// logging/safeError.ts logs, and its message names the function, never a secret.
				throw err;
			} finally {
				signal?.removeEventListener('abort', onAbort);
				ac.abort();
			}
		}
	};
}
