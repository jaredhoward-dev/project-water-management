// The assistant's model proxy Lambda (issue #965; infra/assistant.tf,
// docs/deployment.md § The assistant).
//
// The assistant Lambda reads project data under RLS, so it runs in the VPC's
// private subnets, which have no route to the internet. This function runs
// outside the VPC and holds the one thing that needs it: the Anthropic API
// key. The assistant invokes it once per model call (a hop) with
// InvokeWithResponseStream, through the VPC's Lambda endpoint
// (providers/anthropicLambda.ts); it calls the API with the anthropic
// provider's direct transport on its own ASSISTANT_MODEL and streams the
// events back as NDJSON (assistant/modelProxy.ts, providers/modelProxyWire.ts).
// No database, no session, no other AWS permission: its role reads its own
// runtime secret and writes its logs.
//
// Like lambda.ts, this must never import a module that loads dotenv
// (docs/STACK.md § Two backend entry points; infra/scripts/package-lambdas.sh
// refuses the bundle).
import { assistantConfig } from './assistant/config.js';
import { serveModelRequest } from './assistant/modelProxy.js';
import { anthropicDirectProvider } from './assistant/providers/anthropic.js';
import { assertLambdaEnv } from './config/production.js';
import { loadRuntimeSecrets } from './config/runtimeSecrets.js';
import type { StreamingRuntime } from './http/lambdaStream.js';

declare const awslambda: StreamingRuntime | undefined;

// The key from its runtime secret first (once per cold start), then every other production setting.
await loadRuntimeSecrets('model');
assertLambdaEnv('model');

if (typeof awslambda === 'undefined') throw new Error('lambda-model: no awslambda global (response streaming runs only in the Lambda Node.js runtime)');
const cfg = assistantConfig();
const deps = { provider: anthropicDirectProvider({ model: cfg.model }, { maxRetries: 0 }), maxOutputTokens: cfg.maxOutputTokens };

// A direct invoke's event is its JSON payload, not a Function URL event: no prelude, the body is the stream.
export const handler = awslambda.streamifyResponse(async (event, responseStream) => serveModelRequest(event, responseStream, deps));
