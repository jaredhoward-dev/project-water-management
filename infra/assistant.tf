# ----------------------------------------------------------------------------
# The AI assistant (issue #610; docs/deployment.md § The assistant)
#
# `water-management-assistant` runs the chat: the API's bundle and app
# (backend/src/lambda-assistant.ts), serving only the assistant's paths (every
# other path is a 404), in the private subnets beside the API. It exists
# because a turn (several model calls with tool reads between them) can run
# past the API's 30 s timeout, which must stay under CloudFront's 35 s origin
# read timeout. So it gets:
#
#   - var.assistant_timeout_seconds (120 s), with ASSISTANT_TURN_SECONDS 15 s
#     below it, so a long turn ends with an error event and is charged rather
#     than being cut off by the runtime;
#   - reserved concurrency var.assistant_reserved_concurrency (2): how many
#     turns run at once, which bounds the model spend per minute and the
#     database connections (x a pool of 1; lambda.tf sums every Lambda's);
#   - its own Function URL in RESPONSE_STREAM mode, reached only through
#     CloudFront's /api/projects/*/assistant/* behaviour (s3_cloudfront.tf),
#     which stamps the same shared-secret header as the API's origin; the app
#     refuses a request without it, so a direct call to the URL gets 403;
#   - the only IAM permission in this account to reach the model:
#     lambda:InvokeFunction on the model proxy below, and nothing else.
#
# The model proxy (issue #965). The model is Anthropic's API
# (api.anthropic.com), called with the official SDK and this project's own
# key, but the assistant's private subnets have no route to the internet and
# a NAT gateway is ruled out (a fixed monthly charge, and the whole VPC
# opened). So `water-management-assistant-model` (backend/src/lambda-model.ts)
# sits OUTSIDE the VPC, on AWS's shared addresses like the fetcher
# (feeds.tf), with no database, no project data of its own and one secret:
# the Anthropic key, in its runtime secret (secrets.tf), read at cold start.
# Its role has its own log group and that secret, nothing else. The
# assistant calls it with InvokeWithResponseStream (a request of system
# prompt, messages and tools; no model field: the proxy's ASSISTANT_MODEL is
# the only model it calls) and reads the model's events back as NDJSON. It
# reaches the Lambda API through the interface endpoint below, whose policy
# admits only the assistant's role invoking only the proxy.
#
# InvokeWithResponseStream is authorized as lambda:InvokeFunction: the API
# reference ("This operation requires permission for the
# lambda:InvokeFunction action") and the Service Authorization Reference
# (InvokeWithResponseStream maps to lambda:InvokeFunction; there is no
# separate action). The grant names the proxy's unqualified ARN, so the
# assistant invokes it by name, without a version or alias qualifier.
#
# Where the model runs. The Anthropic API's default inference_geo is global
# routing; the request leaves AWS for Anthropic's infrastructure. Anthropic
# is then a sub-processor (docs/security.md § Personal information (POPIA)).
# The spend is billed by Anthropic, not AWS: the workspace's own monthly
# spend limit (set by the operator to var.assistant_budget_monthly_usd,
# infra/README.md § Operator steps) is the bill's backstop, and the app's
# token caps and the hourly token alarm (alarms.tf) are what bound and
# report it as it happens.
#
# The API Lambda answers the status (GET /projects/:id/assistant: whether the
# chat is on, the tokens left) and never calls a model, but it reads the same
# settings, so lambda.tf sets the same values on it (not the proxy's name).
#
# Off by default (var.assistant_enabled): then none of this exists, the API
# says ASSISTANT_PROVIDER=off and the page shows no chat.
# ----------------------------------------------------------------------------

locals {
  assistant_enabled       = var.assistant_enabled
  assistant_count         = var.assistant_enabled ? 1 : 0
  assistant_function_name = "${local.project}-assistant"
  # By name, as the renderer's and the ingest job's: the deploy role may update
  # it whether it exists yet or not (oidc.tf).
  assistant_function_arn = "${local.lambda_arn_prefix}${local.assistant_function_name}"

  # The model proxy, by name for the same reason, and because the assistant's
  # invoke grant and the endpoint policy must not wait on the function.
  assistant_model_function_name = "${local.project}-assistant-model"
  assistant_model_function_arn  = "${local.lambda_arn_prefix}${local.assistant_model_function_name}"
  # The SDK's own timeout on the upstream call (ANTHROPIC_TIMEOUT_MS, 120 s;
  # the proxy makes no SDK retry, lambda-model.ts maxRetries: 0, so this is
  # the worst case) plus 30 s to write the last event and the usage line. The
  # assistant's turn deadline (105 s) normally aborts the call first.
  assistant_model_timeout_seconds = 150

  # Its own connection string, so pg_stat_activity tells its connections from
  # the API's. One message per container, and each request path holds at most
  # one connection at a time (docs/architecture.md § Connections per request),
  # so a pool of 1: the database sum in lambda.tf counts 1 per container.
  assistant_database_url = "${local.database_url}&application_name=assistant"
  assistant_db_pool_max  = "1"

  # The deployment-wide monthly cap in weighted tokens (input + 5 x output):
  # the assistant's budget at the input price, unless set
  # (var.assistant_tokens_per_month_total, whose validation bounds both).
  assistant_tokens_per_month_total = (
    var.assistant_tokens_per_month_total != null
    ? var.assistant_tokens_per_month_total
    : floor(var.assistant_budget_monthly_usd / var.assistant_input_usd_per_million * 1000000)
  )
}

resource "aws_iam_role" "assistant_lambda" {
  count              = local.assistant_count
  name               = "${local.project}-assistant-lambda"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

# Logs (its own group) and VPC ENIs: iam.tf. Its runtime secret: secrets.tf.

# The one way to the model: invoke the proxy (and its streaming form, which
# IAM authorizes as the same action), by its unqualified ARN.
data "aws_iam_policy_document" "assistant_invoke_model" {
  count = local.assistant_count

  statement {
    sid       = "InvokeTheModelProxy"
    actions   = ["lambda:InvokeFunction"]
    resources = [local.assistant_model_function_arn]
  }
}

resource "aws_iam_role_policy" "assistant_invoke_model" {
  count  = local.assistant_count
  name   = "invoke-model-proxy"
  role   = aws_iam_role.assistant_lambda[0].id
  policy = data.aws_iam_policy_document.assistant_invoke_model[0].json
}

resource "aws_cloudwatch_log_group" "assistant" {
  count             = local.assistant_count
  name              = "/aws/lambda/${local.assistant_function_name}"
  retention_in_days = var.lambda_log_retention_days
}

# The proxy's role: its own log group (iam.tf lambda_log_targets) and its own
# runtime secret (secrets.tf), nothing else. No VPC actions: it is outside.
resource "aws_iam_role" "assistant_model" {
  count              = local.assistant_count
  name               = "${local.project}-assistant-model-lambda"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

resource "aws_cloudwatch_log_group" "assistant_model" {
  count             = local.assistant_count
  name              = "/aws/lambda/${local.assistant_model_function_name}"
  retention_in_days = var.lambda_log_retention_days
}

# ----------------------------------------------------------------------------
# Network: its own security group (Postgres, the Secrets Manager endpoint and
# the Lambda endpoint, nothing else), and the Lambda endpoint.
# ----------------------------------------------------------------------------

resource "aws_security_group" "assistant_lambda" {
  count = local.assistant_count
  name  = "${local.project}-assistant-lambda"
  # Production's text, verbatim: AWS can't change a group's description in place, so new text
  # replaces the group, and the delete then waits on the assistant's live ENIs (issue #965).
  # "Bedrock runtime" is stale: the endpoint is the Lambda one now (the model proxy).
  description = "Assistant Lambda ENIs: egress to Postgres and the Secrets Manager and Bedrock runtime endpoints only."
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${local.project}-assistant-lambda" }
}

resource "aws_security_group" "lambda_vpce" {
  count       = local.assistant_count
  name        = "${local.project}-lambda-vpce"
  description = "Lambda interface endpoint: 443 from the assistant Lambda only."
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${local.project}-lambda-vpce" }
}

resource "aws_vpc_security_group_egress_rule" "assistant_to_rds" {
  count                        = local.assistant_count
  security_group_id            = aws_security_group.assistant_lambda[0].id
  referenced_security_group_id = aws_security_group.rds.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "Postgres"
}

resource "aws_vpc_security_group_egress_rule" "assistant_to_vpce" {
  count                        = local.assistant_count
  security_group_id            = aws_security_group.assistant_lambda[0].id
  referenced_security_group_id = aws_security_group.vpce.id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
  description                  = "Secrets Manager endpoint (runtime secret)"
}

resource "aws_vpc_security_group_egress_rule" "assistant_to_lambda_vpce" {
  count                        = local.assistant_count
  security_group_id            = aws_security_group.assistant_lambda[0].id
  referenced_security_group_id = aws_security_group.lambda_vpce[0].id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
  description                  = "Lambda endpoint (the model proxy)"
}

# The RDS and Secrets Manager groups' descriptions (network.tf) predate the
# assistant and name the Lambdas they were written for; a description can't
# be edited in place (the group would be replaced under live ENIs), so the
# rules' own descriptions say who they admit.
resource "aws_vpc_security_group_ingress_rule" "rds_from_assistant" {
  count                        = local.assistant_count
  security_group_id            = aws_security_group.rds.id
  referenced_security_group_id = aws_security_group.assistant_lambda[0].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "Postgres from the assistant Lambda"
}

resource "aws_vpc_security_group_ingress_rule" "vpce_from_assistant" {
  count                        = local.assistant_count
  security_group_id            = aws_security_group.vpce.id
  referenced_security_group_id = aws_security_group.assistant_lambda[0].id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
  description                  = "HTTPS from the assistant Lambda (runtime secret)"
}

resource "aws_vpc_security_group_ingress_rule" "lambda_vpce_from_assistant" {
  count                        = local.assistant_count
  security_group_id            = aws_security_group.lambda_vpce[0].id
  referenced_security_group_id = aws_security_group.assistant_lambda[0].id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
  description                  = "HTTPS from the assistant Lambda"
}

# Private DNS: the SDK's default lambda.<region>.amazonaws.com resolves to
# this endpoint inside the VPC, so the client needs no endpoint URL. It does
# so for every Lambda in the VPC, but no other one calls the Lambda API, and
# none other may: only the assistant's group reaches this endpoint's, and
# its policy admits only the assistant's role. It replaces the
# bedrock-runtime endpoint one for one, at the same price: $0.01309 an hour
# per AZ in af-south-1 (~$9.56 a month; AWS Price List API, AmazonVPC
# af-south-1, usage type AFS1-VpcEndpoint-Hours, publication 2026-11-30)
# plus $0.01 per GB processed, var.lambda_endpoint_az_count.
resource "aws_vpc_endpoint" "lambda" {
  count               = local.assistant_count
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.${var.aws_region}.lambda"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = slice(aws_subnet.private[*].id, 0, var.lambda_endpoint_az_count)
  security_group_ids  = [aws_security_group.lambda_vpce[0].id]
  private_dns_enabled = true

  policy = data.aws_iam_policy_document.lambda_endpoint[0].json

  tags = { Name = "${local.project}-lambda" }
}

# Through this endpoint: the assistant's role, InvokeFunction (which covers
# InvokeWithResponseStream), the proxy alone. Its IAM policy already narrows
# the role; this keeps any other principal in the VPC (a role given Lambda
# access by mistake, or someone else's credentials) from invoking anything,
# or calling any other Lambda API, through it.
data "aws_iam_policy_document" "lambda_endpoint" {
  count = local.assistant_count

  statement {
    sid       = "AssistantInvokesTheModelProxy"
    actions   = ["lambda:InvokeFunction"]
    resources = [local.assistant_model_function_arn]
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.assistant_lambda[0].arn]
    }
  }
}

# ----------------------------------------------------------------------------
# The function and its URL
# ----------------------------------------------------------------------------

data "archive_file" "assistant_stub" {
  type        = "zip"
  output_path = "${path.module}/.terraform/assistant_stub.zip"

  source {
    filename = "lambda-assistant.mjs"
    content  = <<-EOT
      export const handler = async () => ({
        statusCode: 503,
        body: JSON.stringify({ error: "Assistant not yet deployed. Run the GitHub Actions deploy-backend workflow." })
      });
    EOT
  }
}

resource "aws_lambda_function" "assistant" {
  count         = local.assistant_count
  function_name = local.assistant_function_name
  description   = "The AI assistant's chat (issue #610): the API's app, assistant routes only, reaching the model only through the model proxy. backend/src/lambda-assistant.ts."
  role          = aws_iam_role.assistant_lambda[0].arn

  filename         = data.archive_file.assistant_stub.output_path
  source_code_hash = data.archive_file.assistant_stub.output_base64sha256

  handler       = "lambda-assistant.handler"
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  timeout       = var.assistant_timeout_seconds
  memory_size   = var.assistant_memory_mb

  # How many turns run at once: spend per minute and DB connections.
  reserved_concurrent_executions = var.assistant_reserved_concurrency

  # JSON logs, with the per-invocation platform lines dropped (lambda.tf,
  # local.lambda_logging). Prompts and answers are never logged: one
  # assistant_turn line per turn carries its token counts and how it ended
  # (alarms.tf sums them for the hourly spend alarm), the rest are error codes.
  logging_config {
    log_format            = local.lambda_logging.log_format
    system_log_level      = local.lambda_logging.system_log_level
    application_log_level = local.lambda_logging.application_log_level
    log_group             = aws_cloudwatch_log_group.assistant[0].name
  }

  vpc_config {
    subnet_ids         = aws_subnet.private[*].id
    security_group_ids = [aws_security_group.assistant_lambda[0].id]
  }

  environment {
    variables = {
      # DATABASE_URL, AUTH_JWT_SECRET and CLOUDFRONT_SHARED_SECRET are in its
      # runtime secret, never here (secrets.tf). No model key: only the
      # model proxy holds it.
      RUNTIME_SECRET_ARN     = aws_secretsmanager_secret.runtime["assistant"].arn
      RUNTIME_SECRET_VERSION = aws_secretsmanager_secret_version.runtime["assistant"].version_id
      ALLOWED_ORIGINS        = local.site_origin
      COOKIE_SECURE          = "true"
      NODE_EXTRA_CA_CERTS    = local.rds_ca_path
      DB_POOL_MAX            = local.assistant_db_pool_max
      # Its tools read the same runs and feeds the API does (lambda.tf).
      FEED_SOURCE = "live"
      # It builds the same evidence reports, so § 8 shows exactly when the API's does (lambda.tf).
      FUTURE_YIELD = var.future_yield_enabled ? "on" : "off"

      ASSISTANT_PROVIDER = "anthropic"
      ASSISTANT_MODEL    = var.assistant_model_id
      # The anthropic provider's lambda transport: every model call is an
      # InvokeWithResponseStream on the proxy, by name (no qualifier).
      ASSISTANT_MODEL_FUNCTION = local.assistant_model_function_name
      # The same limits as the API's (lambda.tf), so its status shows what
      # is enforced here. Token caps are weighted: input + 5 x output.
      ASSISTANT_TOKENS_PER_MONTH       = tostring(var.assistant_tokens_per_month)
      ASSISTANT_TOKENS_PER_USER_MONTH  = tostring(var.assistant_tokens_per_user_month)
      ASSISTANT_TOKENS_PER_MONTH_TOTAL = tostring(local.assistant_tokens_per_month_total)
      ASSISTANT_MESSAGES_PER_HOUR      = tostring(var.assistant_messages_per_hour)
      # The Free dollar caps (issue #641; docs/billing.md § Assistant dollar
      # caps): only this Lambda begins a turn, so only it reads them (the
      # API's status shows the token caps). They refuse only while
      # BILLING_ENFORCED is on: the same value as the API's (lambda.tf), and
      # its withUser transactions set app.billing_enforced from it (db/tx.ts).
      BILLING_ENFORCED                  = var.billing_enforced ? "true" : "false"
      ASSISTANT_FREE_USD_PER_DAY        = tostring(var.assistant_free_usd_per_day)
      ASSISTANT_FREE_MESSAGES_PER_DAY   = tostring(var.assistant_free_messages_per_day)
      ASSISTANT_FREE_POOL_USD_PER_MONTH = tostring(var.assistant_free_pool_usd_per_month)
      # A turn's own bounds, pinned here rather than left to the code's
      # defaults, so the plan shows them.
      ASSISTANT_MAX_HOPS               = tostring(var.assistant_max_hops)
      ASSISTANT_MAX_TURN_TOKENS        = tostring(var.assistant_max_turn_tokens)
      ASSISTANT_MAX_TOOL_CALLS_PER_HOP = tostring(var.assistant_max_tool_calls_per_hop)
      ASSISTANT_MAX_OUTPUT_TOKENS      = tostring(var.assistant_max_output_tokens)
      ASSISTANT_MAX_TOOL_RESULT_CHARS  = tostring(var.assistant_max_tool_result_chars)
      ASSISTANT_MAX_INPUT_CHARS        = tostring(var.assistant_max_input_chars)
      # Under the 60 s origin read timeout of its CloudFront origin (s3_cloudfront.tf).
      ASSISTANT_KEEPALIVE_SECONDS = "15"
      ASSISTANT_TURN_SECONDS      = tostring(var.assistant_timeout_seconds - 15)
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.assistant,
    aws_iam_role_policy.lambda_logs,
    aws_iam_role_policy.lambda_vpc_eni,
    aws_iam_role_policy.runtime_secret,
    aws_iam_role_policy.assistant_invoke_model,
    aws_vpc_endpoint.secretsmanager,
    aws_vpc_endpoint.lambda,
  ]

  lifecycle {
    ignore_changes = [
      filename,
      source_code_hash,
    ]
  }
}

# As the API's URL (lambda.tf): NONE, because CloudFront's custom origin can't
# sign for a Function URL here; the app's shared-secret check is what refuses
# a caller who skips CloudFront (and the WAF). The provider adds the public
# invoke statements itself on create. Streaming must match the handler:
# lambda-assistant.ts exports a streaming one (lambda-assistant.test.ts).
resource "aws_lambda_function_url" "assistant" {
  count              = local.assistant_count
  function_name      = aws_lambda_function.assistant[0].function_name
  authorization_type = "NONE"
  invoke_mode        = "RESPONSE_STREAM"
}

# ----------------------------------------------------------------------------
# The model proxy (issue #965): outside the VPC, the Anthropic key in its
# runtime secret, one model.
# ----------------------------------------------------------------------------

data "archive_file" "assistant_model_stub" {
  type        = "zip"
  output_path = "${path.module}/.terraform/assistant_model_stub.zip"

  source {
    filename = "lambda-model.mjs"
    content  = <<-EOT
      export const handler = async () => {
        throw new Error("Model proxy not yet deployed. Run the GitHub Actions deploy-backend workflow.");
      };
    EOT
  }
}

resource "aws_lambda_function" "assistant_model" {
  count         = local.assistant_count
  function_name = local.assistant_model_function_name
  description   = "The assistant's model proxy (issue #965): calls the Anthropic API with the project's key for the assistant Lambda, streaming the model's events back. No database; outside the private VPC. backend/src/lambda-model.ts."
  role          = aws_iam_role.assistant_model[0].arn

  filename         = data.archive_file.assistant_model_stub.output_path
  source_code_hash = data.archive_file.assistant_model_stub.output_base64sha256

  handler       = "lambda-model.handler"
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  timeout       = local.assistant_model_timeout_seconds
  # It holds one request and streams the answer: no series, no reports.
  memory_size = 256

  # The assistant's own cap: each running turn makes at most one model call
  # at a time, so as many proxies as turns. It also bounds the calls to
  # Anthropic per minute if anything else ever reached it.
  reserved_concurrent_executions = var.assistant_reserved_concurrency

  # JSON logs, as every Lambda's (lambda.tf, local.lambda_logging). The key,
  # the prompt and the answer are never logged: an upstream failure is its
  # HTTP status and the SDK's error class name only.
  logging_config {
    log_format            = local.lambda_logging.log_format
    system_log_level      = local.lambda_logging.system_log_level
    application_log_level = local.lambda_logging.application_log_level
    log_group             = aws_cloudwatch_log_group.assistant_model[0].name
  }

  # No vpc_config: it reaches api.anthropic.com over AWS's shared addresses,
  # like the fetcher, and has no path to the database (the assistant tftest
  # pins that it has none).

  environment {
    variables = {
      # ANTHROPIC_API_KEY is in its runtime secret, never here (secrets.tf).
      RUNTIME_SECRET_ARN     = aws_secretsmanager_secret.runtime["model"].arn
      RUNTIME_SECRET_VERSION = aws_secretsmanager_secret_version.runtime["model"].version_id
      ASSISTANT_PROVIDER     = "anthropic"
      # The only model it calls: a request carries none.
      ASSISTANT_MODEL = var.assistant_model_id
      # The most a request may ask for, the assistant's own value.
      ASSISTANT_MAX_OUTPUT_TOKENS = tostring(var.assistant_max_output_tokens)
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.assistant_model,
    aws_iam_role_policy.lambda_logs,
    aws_iam_role_policy.runtime_secret,
  ]

  lifecycle {
    ignore_changes = [
      filename,
      source_code_hash,
    ]
  }
}
