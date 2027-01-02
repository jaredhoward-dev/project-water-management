# ----------------------------------------------------------------------------
# Budget + SNS + per-resource CloudWatch alarms
#
# The bootstrap deliberately does NOT create budgets per project (newly-
# org-created member accounts can't create budgets until "IAM access to
# billing information" is enabled in the account itself — a manual step
# the bootstrap can't perform). Each project owns its own budget here.
#
# Pre-condition: IAM billing access must be enabled in this account before
# the first apply that includes `aws_budgets_budget` (a one-time root toggle,
# infra/README.md § Operator steps). Until then set var.budget_monthly_usd = 0
# (and leave var.cost_anomaly_threshold_usd at its default 0) or the apply
# fails with AccessDeniedException on the budgets.
# ----------------------------------------------------------------------------

# The regional topic carries the regional CloudWatch alarms. The budgets and
# Cost Anomaly Detection publish to the us-east-1 topic further down instead:
# af-south-1 is an opt-in region, and AWS documents Budgets → SNS only as
# "same account", not whether its publisher reaches an opt-in region's topic.
# us-east-1 is where Budgets and Cost Explorer themselves run, so the spend
# alerts can't be dropped by a region the service doesn't reach.
# Not KMS-encrypted, deliberately: AWS Budgets and CloudWatch alarms can publish
# to an encrypted topic only through a customer-managed key whose policy grants
# them (the AWS-managed alias/aws/sns refuses both), and the messages are
# threshold notices with no client data. See docs/security.md § Accepted IaC findings.
#trivy:ignore:AWS-0095
resource "aws_sns_topic" "alerts" {
  name = "${local.project}-prod-alerts"
}

# Subscribe the operator's email. budget_alert_email is required and
# validated (variables.tf), so an alarm or budget breach always pages someone.
resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.budget_alert_email
}

# Only this account's CloudWatch alarms in this region may publish
# (confused-deputy guard: without the conditions, cloudwatch.amazonaws.com
# acting for any account could post to the topic). The shape is AWS's own
# example: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Notify_Users_Alarm_Changes.html#SNS_Confused_Deputy
data "aws_iam_policy_document" "alerts_publish" {
  statement {
    sid       = "AllowCloudWatchAlarms"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:cloudwatch:${var.aws_region}:${data.aws_caller_identity.current.account_id}:alarm:*"]
    }
  }

  # RDS event notifications (rds.tf aws_db_event_subscription.main). A custom
  # topic policy replaces SNS's default, which let any RDS resource in the
  # account publish, so RDS needs its own statement: this account's database
  # only (AWS's own example shape:
  # https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_Events.GrantingPermissions.html).
  statement {
    sid       = "AllowRdsEvents"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]
    principals {
      type        = "Service"
      identifiers = ["events.rds.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:rds:${var.aws_region}:${data.aws_caller_identity.current.account_id}:db:${local.project}"]
    }
  }

  # The database KMS key alarm (kms.tf aws_cloudwatch_event_rule.rds_kms_key_change,
  # only with rds_customer_managed_key): that one EventBridge rule, in this
  # account (AWS's shape: https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-use-resource-based.html#eb-sns-permissions).
  dynamic "statement" {
    for_each = var.rds_customer_managed_key ? [1] : []
    content {
      sid       = "AllowEventBridgeKmsKeyAlarm"
      actions   = ["sns:Publish"]
      resources = [aws_sns_topic.alerts.arn]
      principals {
        type        = "Service"
        identifiers = ["events.amazonaws.com"]
      }
      condition {
        test     = "StringEquals"
        variable = "aws:SourceAccount"
        values   = [data.aws_caller_identity.current.account_id]
      }
      condition {
        test     = "ArnEquals"
        variable = "aws:SourceArn"
        values   = [aws_cloudwatch_event_rule.rds_kms_key_change[0].arn]
      }
    }
  }
}

resource "aws_sns_topic_policy" "alerts" {
  arn    = aws_sns_topic.alerts.arn
  policy = data.aws_iam_policy_document.alerts_publish.json
}

# --- Budgets ---------------------------------------------------------------
# Two budgets (AWS gives two free per account), both to the us-east-1 topic:
#
# - Monthly: FORECASTED 100% once AWS has ~5 weeks of cost history (it is
#   inert before that, i.e. through the first deploy), ACTUAL 80% as the
#   early warning (above the af-south-1 idle of ~$82 on the $110 default,
#   so it doesn't fire every month) and ACTUAL 100%.
# - Daily: ACTUAL only (daily budgets don't support FORECASTED). This is the
#   first-month guard: from day one, a day costing more than
#   budget_daily_usd (default monthly × 2.25 / 30, rounded up: $9 on $110,
#   ~3.3× the ~$2.70/day af-south-1 idle) pages when billing data next refreshes
#   (at least daily), so a runaway is caught in about a day, not after it has
#   burned half the month.
#
# Billing data lags all of these by up to a day. The Lambda concurrency caps
# and the per-resource alarms are what bound and report a runaway as it
# happens; the budgets are the backstop that says what it cost.

# --- Alarm tier ----------------------------------------------------------------
# Every CloudWatch alarm in this root (here, feeds.tf, jobs.tf, reports.tf,
# ses.tf) is created per var.alarm_tier. The CloudWatch free tier is 10 alarm
# metrics shared across the whole AWS Organization, and "full" is ~50 here.
# "essential" keeps the 18 that catch a client-visible outage or a risk to the
# account (9 more with the assistant on: its errors, throttles, failed
# charges, failed model calls, hourly token spend and Free pool at 50% and
# 80%, and its model proxy's errors and throttles): SES reputation (AWS pauses sending past its bounce/complaint
# limits), dead-lettered work on the jobs, mail-events and feed queues, the
# worker going quiet, RDS running out of disk, the site 5xxing, API errors,
# the API at its reserved concurrency (throttles: saturation, and spend at
# the cap), mail that failed after the user was told it was sent, a page
# that crashed in someone's browser (client_error) and a billing sweep that
# keeps failing (billing_tick_failed: plans that don't expire or pause), and a
# retention purge that keeps failing (purge_tick_failed: personal information
# kept past its retention), and any other tick step that keeps failing
# (tick_step_failed: schedules or sends that stopped). A dropped alarm takes
# its log metric filter with it: a filter with default_value publishes a
# custom metric, which has its own 10-metric free tier.
locals {
  alarms_essential = var.alarm_tier != "none"
  alarms_full      = var.alarm_tier == "full"
}

locals {
  budget_daily_usd = (
    var.budget_daily_usd != null
    ? var.budget_daily_usd
    : ceil(var.budget_monthly_usd * 2.25 / 30)
  )
}

resource "aws_budgets_budget" "monthly" {
  count        = var.budget_monthly_usd > 0 ? 1 : 0
  name         = "${local.project}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_monthly_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # The month's forecast crosses the budget. Needs ~5 weeks of history, so
  # it is silent in the first month; the daily budget covers that window.
  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "FORECASTED"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts_us_east_1.arn]
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 80
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts_us_east_1.arn]
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts_us_east_1.arn]
  }

  # The topic policy must grant Budgets before the budget validates its
  # subscriber, or the create fails with "Invalid SNS topic".
  depends_on = [aws_sns_topic_policy.alerts_us_east_1]
}

# Same billing-access pre-condition as the monthly budget, so it is skipped
# with it (budget_monthly_usd = 0); budget_daily_usd = 0 skips only this one.
resource "aws_budgets_budget" "daily" {
  count        = var.budget_monthly_usd > 0 && local.budget_daily_usd > 0 ? 1 : 0
  name         = "${local.project}-daily"
  budget_type  = "COST"
  limit_amount = tostring(local.budget_daily_usd)
  limit_unit   = "USD"
  time_unit    = "DAILY"

  # ACTUAL alerts go out once per budget period: at most one mail a day.
  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts_us_east_1.arn]
  }

  depends_on = [aws_sns_topic_policy.alerts_us_east_1]
}

# --- Cost Anomaly Detection -------------------------------------------------
# Free. An AWS-managed "AWS services" monitor learns each service's normal
# spend and flags a jump in any one of them, which the budgets only see once
# the account total crosses a line. It needs ~10 days of history, so in the
# first month the daily budget is the guard, not this.
# An account may hold only ONE services monitor, and AWS auto-creates a
# default for some new Cost Explorer users, so creating ours could fail the
# first apply. Hence off by default (cost_anomaly_threshold_usd = 0), which
# loses nothing (no history yet): the operator turns it on after the first
# apply, importing an existing monitor if there is one (infra/README.md §
# Operator steps, step 11).
# Cost Explorer is a global API served from us-east-1, hence the provider.

resource "aws_ce_anomaly_monitor" "services" {
  count             = var.cost_anomaly_threshold_usd > 0 ? 1 : 0
  provider          = aws.us_east_1
  name              = "${local.project}-services"
  monitor_type      = "DIMENSIONAL"
  monitor_dimension = "SERVICE"
}

# IMMEDIATE ("individual alerts") is the frequency an SNS subscriber needs.
# An anomaly whose total cost impact reaches the threshold pages; smaller
# ones stay listed in the console's Detected anomalies tab.
resource "aws_ce_anomaly_subscription" "services" {
  count            = var.cost_anomaly_threshold_usd > 0 ? 1 : 0
  provider         = aws.us_east_1
  name             = "${local.project}-anomalies"
  frequency        = "IMMEDIATE"
  monitor_arn_list = [aws_ce_anomaly_monitor.services[0].arn]

  subscriber {
    type    = "SNS"
    address = aws_sns_topic.alerts_us_east_1.arn
  }

  threshold_expression {
    dimension {
      key           = "ANOMALY_TOTAL_IMPACT_ABSOLUTE"
      match_options = ["GREATER_THAN_OR_EQUAL"]
      values        = [tostring(var.cost_anomaly_threshold_usd)]
    }
  }

  depends_on = [aws_sns_topic_policy.alerts_us_east_1]
}

# --- Lambda alarms ---------------------------------------------------------

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-lambda-errors"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 5
  alarm_description   = "Backend Lambda emitted >5 errors in 5 minutes."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.backend.function_name
  }
}

# Any throttle at all: Lambda refused a request at lambda_reserved_concurrency
# before the API ran it. Essential tier (production's), since it is the one
# page that the API is saturated: an attack at the cap costs ~$44 a day
# (docs/deployment-tiers.md) and the daily budget reports it a day late. The client resends a throttled request
# (frontend/src/lib/api/client.ts isLambdaThrottle), so users rarely see one,
# which is why this alarm and not a complaint is what tells you. At 25 one
# person's cold load of the busiest screen (the Project tab, ~10 panels) is
# far inside the cap (issue #541), so a throttle now means several people
# loading at once or a burst past the WAF: look at ConcurrentExecutions
# before raising the cap, and redo infra/README.md § Connections if you do.
resource "aws_cloudwatch_metric_alarm" "lambda_throttles" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-lambda-throttles"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Throttles"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "Backend Lambda hit reserved_concurrent_executions (lambda_reserved_concurrency, ${var.lambda_reserved_concurrency}): Lambda refused requests with a 429 before the API ran them. Check ConcurrentExecutions and the WAF before raising the cap (infra/README.md § Connections)."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.backend.function_name
  }
}

# --- API Lambda: runs approaching the timeout ------------------------------

resource "aws_cloudwatch_metric_alarm" "lambda_duration" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-lambda-duration-p95"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "Duration"
  namespace           = "AWS/Lambda"
  period              = 300
  extended_statistic  = "p95"
  threshold           = var.lambda_timeout_seconds * 1000 * 0.8
  alarm_description   = "Backend Lambda p95 duration above 80% of its timeout for 10 minutes — model runs are about to start timing out."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.backend.function_name
  }
}

# --- Assistant Lambda (assistant.tf) ---------------------------------------
# Only while it exists. Errors and throttles are essential: an error is a
# turn that failed past the app's own error events (an init failure, a
# timeout, a crash), and a throttle is every turn slot busy, which is also
# the model spend at its per-minute ceiling. Duration is full tier. Its log
# lines (failed charges, failed model calls, the hourly token sum) are
# filtered after them, and its unhandled 500s count in unhandled_error.

resource "aws_cloudwatch_metric_alarm" "assistant_errors" {
  count               = local.assistant_enabled && local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-assistant-errors"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "Assistant Lambda failed an invocation (init failure such as a production-check refusal, a timeout or a crash; a model or tool error inside a turn is an error event to the page, not this). Any one: at this traffic a broken deploy is hit once or twice, then the user gives up. Its log group has the error codes; prompts and answers are never logged."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.assistant[0].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "assistant_throttles" {
  count               = local.assistant_enabled && local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-assistant-throttles"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Throttles"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "Assistant Lambda hit its reserved concurrency (assistant_reserved_concurrency, ${var.assistant_reserved_concurrency}): every turn slot was busy and a message got a 429. Sustained, it is also the model spend at its per-minute ceiling: check the Anthropic workspace's usage and spend limit before raising the cap (and redo infra/README.md § Connections if you do)."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.assistant[0].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "assistant_duration" {
  count               = local.assistant_enabled && local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-assistant-duration-p95"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "Duration"
  namespace           = "AWS/Lambda"
  period              = 300
  extended_statistic  = "p95"
  threshold           = var.assistant_timeout_seconds * 1000 * 0.8
  alarm_description   = "Assistant Lambda p95 duration above 80% of its timeout for 10 minutes: turns are running into ASSISTANT_TURN_SECONDS (slow model responses, or too many hops). The model proxy's Duration says which."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.assistant[0].function_name
  }
}

# --- The assistant's model proxy (assistant.tf, issue #965) ----------------
# Errors and throttles, essential like the assistant's: an error is a call
# that failed past the proxy's own error line (an init failure such as a
# missing or malformed key in its runtime secret, a timeout, a crash), and a
# throttle is every proxy slot busy, which with its cap equal to the
# assistant's means something other than a turn is invoking it, or turns
# are overlapping their calls. Either way the turn sees a failed model call
# (assistant_provider_failed below counts those too).

resource "aws_cloudwatch_metric_alarm" "assistant_model_errors" {
  count               = local.assistant_enabled && local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-assistant-model-errors"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "The assistant's model proxy failed an invocation (an init failure such as a missing or malformed ANTHROPIC_API_KEY in its runtime secret or a production-check refusal, a timeout or a crash; an error answer from Anthropic is a streamed error line to the assistant, not this). Any one. Its log group has the status and error class only; the key, prompts and answers are never logged."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.assistant_model[0].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "assistant_model_throttles" {
  count               = local.assistant_enabled && local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-assistant-model-throttles"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Throttles"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "The assistant's model proxy hit its reserved concurrency (assistant_reserved_concurrency, ${var.assistant_reserved_concurrency}, the assistant's own): a model call was refused. Each turn makes one call at a time, so this means calls that outlived their turn, or an invoker other than the assistant: check the proxy's Invocations against the assistant's, and the Lambda endpoint's policy."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.assistant_model[0].function_name
  }
}

# --- The assistant's log lines (backend/src/assistant/) ---------------------
# Each turn ends in one line, at info (the application log level keeps it):
#   {"event":"assistant_turn","inputTokens":41200,"outputTokens":1450,"weightedTokens":48450,"end":"answered"}
# token counts and how the turn ended, never a prompt, answer or name. A
# failure the turn survives is a warn or error line with safeError's name and
# code only:
#   {"event":"assistant_charge_failed","error":"error","code":"42501"}
#   {"event":"assistant_provider_failed","provider":"anthropic","error":"RateLimitError","status":429}
# Lambda's JSON log format nests each under message (logging/logEvent.ts).
# All essential: a failed charge leaves the turn's whole reservation to be
# charged when it expires (264_assistant_reservation), so every failing turn
# costs its whole budget against the caps and the bill is misread; a broken
# model route makes the chat dead with every invocation a 200, and the
# hourly token sum is the only spend signal that doesn't wait for billing.

# A turn's tokens weren't added to the month's counters (usage.ts): its
# reservation is charged in full once it expires, so the caps hold, but every
# such turn counts its whole budget. Any one.
resource "aws_cloudwatch_log_metric_filter" "assistant_charge_failed" {
  count          = local.assistant_enabled && local.alarms_essential ? 1 : 0
  name           = "${local.project}-assistant-charge-failed"
  log_group_name = aws_cloudwatch_log_group.assistant[0].name
  pattern        = "{ $.message.event = \"assistant_charge_failed\" }"

  metric_transformation {
    name          = "AssistantChargeFailed"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "assistant_charge_failed" {
  count               = local.assistant_enabled && local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-assistant-charge-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.assistant_charge_failed[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.assistant_charge_failed[0].metric_transformation[0].namespace
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "The assistant failed to charge a turn's tokens to the month's counters (app_assistant_charge): each such turn's whole reserved budget is charged once its reservation expires, so the per-project, per-person and deployment-wide caps still hold but fill up faster than the real spend. Search the assistant's log group for event = assistant_charge_failed (code is a Postgres SQLSTATE: 42501 a grant, 08xxx the connection). Turn the assistant off (assistant_enabled = false) if it doesn't clear."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# The paced Free pool (336_assistant_dollar_caps, issue #641; docs/billing.md
# § Assistant dollar caps): every begun turn of a Free or trial account logs
#   {"event":"assistant_free_pool","share":50,"usedUsdMicros":15200000,"poolUsdMicros":30000000}
# once the pool's month has passed 50% (share 50) or 80% (share 80); amounts
# only, nobody named. Any one line in an hour pages, then the alarm stays in
# ALARM while turns keep logging it. Runs in shadow mode too (BILLING_ENFORCED
# off), so the operator sees the burn before enforcement.
resource "aws_cloudwatch_log_metric_filter" "assistant_free_pool" {
  for_each       = local.assistant_enabled && local.alarms_essential ? toset(["50", "80"]) : toset([])
  name           = "${local.project}-assistant-free-pool-${each.key}"
  log_group_name = aws_cloudwatch_log_group.assistant[0].name
  pattern        = "{ $.message.event = \"assistant_free_pool\" && $.message.share >= ${each.key} }"

  metric_transformation {
    name          = "AssistantFreePool${each.key}"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "assistant_free_pool" {
  for_each            = aws_cloudwatch_log_metric_filter.assistant_free_pool
  alarm_name          = "${local.project}-assistant-free-pool-${each.key}"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = each.value.metric_transformation[0].name
  namespace           = each.value.metric_transformation[0].namespace
  period              = 3600
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "The assistant's Free pool (Free and trial accounts together, ASSISTANT_FREE_POOL_USD_PER_MONTH) has passed ${each.key}% of its month. Before day 20, issue #641's order: check the staff report (pnpm dev:billing:report, heaviest Free accounts and clusters), then raise the pool or move Free to a cheaper model. Search the assistant's log group for event = assistant_free_pool."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# A model call failed (orchestrator.ts): the page gets an error event and
# the invocation is still a 200. One upstream blip is normal; several in
# 15 minutes is a broken route (a wrong assistant_model_id, a revoked key, the
# workspace's spend limit reached, the proxy's invoke grant or endpoint policy
# drifted, or the proxy itself failing).
resource "aws_cloudwatch_log_metric_filter" "assistant_provider_failed" {
  count          = local.assistant_enabled && local.alarms_essential ? 1 : 0
  name           = "${local.project}-assistant-provider-failed"
  log_group_name = aws_cloudwatch_log_group.assistant[0].name
  pattern        = "{ $.message.event = \"assistant_provider_failed\" }"

  metric_transformation {
    name          = "AssistantProviderFailed"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "assistant_provider_failed" {
  count               = local.assistant_enabled && local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-assistant-provider-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.assistant_provider_failed[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.assistant_provider_failed[0].metric_transformation[0].namespace
  period              = 900
  statistic           = "Sum"
  threshold           = 3
  alarm_description   = "More than 3 assistant model calls failed in 15 minutes: the chat answers every message with an error while its Lambda reports success. Search the assistant's log group for event = assistant_provider_failed; error names the failure, never its text. From Anthropic (the SDK's error class and HTTP status, the API's error type): authentication_error (401, AuthenticationError) is the key in anthropic_api_key, revoked or wrong; rate_limit_error (429, RateLimitError) is the workspace's rate limits; invalid_request_error (400, BadRequestError) is a bad request, or the workspace's monthly spend limit reached; not_found_error (404) the model id; overloaded_error (529) Anthropic's own load. From the invoke itself: AccessDeniedException is the assistant's invoke grant or the Lambda endpoint's policy, ResourceNotFoundException a proxy that isn't deployed, TooManyRequestsException the proxy's reserved concurrency. The proxy's own log group says more (status and class only). docs/deployment.md § The assistant."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# The model spend as it happens: the weighted tokens (input + 5 x output, the
# caps' unit, so dollars at the input price) of every turn in the hour. No
# default_value: an hour with no turn publishes nothing (missing, not
# breaching) rather than a zero for every line that isn't a turn.
resource "aws_cloudwatch_log_metric_filter" "assistant_tokens" {
  count          = local.assistant_enabled && local.alarms_essential ? 1 : 0
  name           = "${local.project}-assistant-tokens"
  log_group_name = aws_cloudwatch_log_group.assistant[0].name
  pattern        = "{ $.message.event = \"assistant_turn\" }"

  metric_transformation {
    name      = "AssistantWeightedTokens"
    namespace = "${local.project}/Application"
    value     = "$.message.weightedTokens"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "assistant_tokens_hourly" {
  count               = local.assistant_enabled && local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-assistant-tokens-hourly"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.assistant_tokens[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.assistant_tokens[0].metric_transformation[0].namespace
  period              = 3600
  statistic           = "Sum"
  threshold           = var.assistant_tokens_alarm_per_hour
  alarm_description   = "The assistant used more than ${var.assistant_tokens_alarm_per_hour} weighted tokens (input + 5 x output) in an hour, about USD ${floor(var.assistant_tokens_alarm_per_hour * var.assistant_input_usd_per_million / 1000000)} at USD ${var.assistant_input_usd_per_million} per million input (assistant_tokens_alarm_per_hour, ~10x the expected use). The budgets see it a day or two later. Logs Insights on the assistant's log group: filter message.event = \"assistant_turn\" | stats sum(message.weightedTokens), count() by bin(5m). The deployment-wide cap (ASSISTANT_TOKENS_PER_MONTH_TOTAL) stops it at the month's limit; to stop it now, set assistant_enabled = false and apply."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- Backend self-checks ----------------------------------------------------
# executeRun (backend/src/runs/execute.ts) logs a structured JSON line when a
# saved run fails one of the engine's own invariant checks (docs/model.md §
# Verification) — a model bug, not a user error, that today is otherwise only
# a warning on that one run. The filter matches the event name only; the line
# never carries user data or a value that could identify the client (just the
# failed checks' ids, e.g. "balance", "ewrAttribution").
#
# Runs are saved by the API (a user's run) AND by the worker (the automatic
# re-run after new feed data, forecast runs: jobs/handlers/rerun.ts), so one
# filter per log group feeds the same metric, and the one alarm sees both.

resource "aws_cloudwatch_log_metric_filter" "self_check_failed" {
  count          = local.alarms_full ? 1 : 0
  name           = "${local.project}-self-check-failed"
  log_group_name = aws_cloudwatch_log_group.lambda.name
  pattern        = "{ $.message.event = \"self_check_failed\" }"

  metric_transformation {
    name          = "SelfCheckFailed"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "self_check_failed" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-self-check-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.self_check_failed[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.self_check_failed[0].metric_transformation[0].namespace
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "A saved run failed one of the engine's self-checks (invariant violation) — a model bug, not a user error. Open the run's Self-checks panel to see which check and trace the day; docs/model.md § Verification."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# The worker's half: same pattern, same metric (name + namespace), so the
# alarm above counts self-check failures from either Lambda.
resource "aws_cloudwatch_log_metric_filter" "self_check_failed_worker" {
  count          = local.alarms_full ? 1 : 0
  name           = "${local.project}-self-check-failed-worker"
  log_group_name = aws_cloudwatch_log_group.worker.name
  pattern        = aws_cloudwatch_log_metric_filter.self_check_failed[0].pattern

  metric_transformation {
    name          = aws_cloudwatch_log_metric_filter.self_check_failed[0].metric_transformation[0].name
    namespace     = aws_cloudwatch_log_metric_filter.self_check_failed[0].metric_transformation[0].namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

# --- Run stamp drift --------------------------------------------------------
# storeRun signs each run from the hashes of the bytes it sent (304,
# backend/src/runs/stamp.ts stampRun). Before signing it re-hashes one or two
# of the stored series; should Postgres's array_send and the backend's binary
# parameter (or array_fill) ever disagree, it logs
#   {"event":"run_stamp_drift","runId":"…","series":[{"nodeId":…,"key":"spill"}]}
# (ids and series keys only, never values) and signs from the stored rows
# instead, so the run still verifies. Without this the only symptom would be
# a slower run. Runs are stored by the API and the worker (re-runs, scenario
# jobs), so both log groups feed the one metric. Essential tier: one line
# means every new run is taking the slow path and the encoder needs fixing.

resource "aws_cloudwatch_log_metric_filter" "run_stamp_drift" {
  for_each = local.alarms_essential ? {
    api    = aws_cloudwatch_log_group.lambda.name
    worker = aws_cloudwatch_log_group.worker.name
  } : {}
  name           = "${local.project}-run-stamp-drift-${each.key}"
  log_group_name = each.value
  pattern        = "{ $.message.event = \"run_stamp_drift\" }"

  metric_transformation {
    name          = "RunStampDrift"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "run_stamp_drift" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-run-stamp-drift"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "RunStampDrift"
  namespace           = "${local.project}/Application"
  period              = 900
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "A stored run's series bytes didn't match the hash the backend was about to sign (run_stamp_drift in the API or worker log group: run id and series key). The run was signed from its stored rows and still verifies, but every new run now takes the slow path: check backend/src/db/float8Array.ts against Postgres's array_send after a Postgres or node-postgres upgrade. docs/security.md § Run stamps."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  depends_on = [aws_cloudwatch_log_metric_filter.run_stamp_drift]
}

# --- Billing: an orphan that couldn't be cancelled or refunded ---------------
# The billing webhook (backend/src/billing/webhook.ts, 352_billing_orphan;
# docs/billing.md § Webhooks and providers) cancels and refunds a
# subscription whose account is gone. When the provider call fails it answers
# 503, so Stripe redelivers, and logs one line in the API's log group:
#   {"event":"billing_webhook","provider":"stripe","type":"…","eventId":"evt_…","result":"orphan_failed"}
# (no account, no person). Stripe stops redelivering about 3 days after the
# first send; if every attempt fails the row stays orphan_pending and the
# customer keeps paying a plan for an account that no longer exists. Any one
# line pages, so the operator can act while the retries still run. Only with
# billing_provider = "stripe": manual takes no webhooks, so no orphan reaches
# it. The second signal, not on logs: the billing report's first line lists
# the rows still pending past the retries (docs/deployment.md § Billing
# alarms).
resource "aws_cloudwatch_log_metric_filter" "billing_orphan_failed" {
  count          = local.alarms_essential && var.billing_provider == "stripe" ? 1 : 0
  name           = "${local.project}-billing-orphan-failed"
  log_group_name = aws_cloudwatch_log_group.lambda.name
  pattern        = "{ $.message.event = \"billing_webhook\" && $.message.result = \"orphan_failed\" }"

  metric_transformation {
    name          = "BillingOrphanFailed"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "billing_orphan_failed" {
  count               = local.alarms_essential && var.billing_provider == "stripe" ? 1 : 0
  alarm_name          = "${local.project}-billing-orphan-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.billing_orphan_failed[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.billing_orphan_failed[0].metric_transformation[0].namespace
  period              = 3600
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "The billing webhook couldn't cancel or refund a subscription whose account was deleted (an orphan, 352): Stripe redelivers the event for about 3 days, and if every attempt fails the customer keeps paying. Search the API's log group for event = billing_webhook and result = orphan_failed (eventId is Stripe's event id). Find the event in Stripe's dashboard (Developers, Events), cancel its subscription now and refund its payments there; the billing report (billing-admin workflow, billing-report) lists any still pending after the retries. docs/deployment.md § Billing alarms."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- Billing: a tick's billing sweep that keeps failing ----------------------
# The worker's tick runs five billing sweeps (backend/src/jobs/runner.ts
# billingStep: staff grant and reverse trial expiry, the dunning lapse, the
# silent report refund, the pause after a downgrade) before its feeds, alerts
# and jobs. One that throws no longer stops the tick: it logs
#   {"event":"billing_tick_step_failed","step":"plan_pause","error":"DatabaseError","code":"40P01"}
# (no account, no person) and is tried again next tick, so a lone deadlock
# heals itself. A sweep failing three ticks running means grants that never
# end, lapses that never drop to Free, or grace periods and pauses that never
# happen. The tick reports how many failed as the embedded metric
# BillingStepsFailed (lambda-worker.ts metricLine), on every tier and in
# shadow mode too: the sweeps run either way. docs/deployment.md § Billing
# alarms.
resource "aws_cloudwatch_metric_alarm" "billing_tick_failed" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-billing-tick-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "BillingStepsFailed"
  namespace           = "${local.project}/Jobs"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "A billing sweep in the worker's tick has failed for 15 minutes (staff grant or reverse trial expiry, dunning lapse, report refund or the pause after a downgrade). The rest of the tick still runs. Search the worker's log group for event = billing_tick_step_failed: step names the sweep, code its SQLSTATE. docs/deployment.md § Billing alarms."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- Retention purges: a tick's purge that keeps failing --------------------
# The worker's tick runs the retention purges first (backend/src/jobs/runner.ts
# purgeStep: finished jobs, lapsed invites, deleted notes, the erasure log,
# the assistant's usage, billing events, pack and erratum notices, report rows
# and deleted reports' PDFs, alerts and alert answers). One that throws no
# longer stops the tick (before, a purge failing every time held up every job,
# feed and alert): it logs
#   {"event":"tick_purge_step_failed","step":"erasure_log","error":"DatabaseError","code":"55P03"}
# (no row, no person) and is tried again next tick. The tick reports how many
# failed as the embedded metric PurgeStepsFailed (lambda-worker.ts metricLine).
# Essential tier, like billing_tick_failed: production runs essential, and a
# purge that never runs keeps personal information past the retention the
# privacy notice promises (deleted notes, assistant usage, alert rows), which
# is a risk to the operator, not a cosmetic one. A slower window than
# billing's: the retention periods are days long, so a purge failing in each
# of three hours running (36 ticks, so never one passing deadlock) is worth a
# page and a night of lock contention isn't. docs/deployment.md § Background
# jobs.
resource "aws_cloudwatch_metric_alarm" "purge_tick_failed" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-purge-tick-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "PurgeStepsFailed"
  namespace           = "${local.project}/Jobs"
  period              = 3600
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "A retention purge in the worker's tick has failed in each of three hours running (finished jobs, invites, deleted notes, the erasure log, assistant usage, billing events, pack or erratum notices, reports or their PDFs, alerts or alert answers), so personal information may be kept past its retention. The rest of the tick still runs. Search the worker's log group for event = tick_purge_step_failed: step names the purge, code its SQLSTATE. docs/deployment.md § Background jobs."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- The tick's other global steps: one that keeps failing ------------------
# Besides the purges and the billing sweeps, the tick runs global steps of its
# own (backend/src/jobs/runner.ts tickStep): the feed, report and alert
# schedules, the sweeps after the jobs that fail stopped assessments and pack
# re-runs, and the alert, pack notice, erratum, licence record, second-factor
# reset, renewal and plan email sends. One that throws no longer stops the
# rest of the tick: it logs
#   {"event":"tick_step_failed","step":"alert_send","error":"DatabaseError","code":"40001"}
# (no row, no person) and is tried again next tick. Before, a throw failed the
# invocation and worker-errors paged within minutes, so this keeps that pace:
# essential tier, Sum > 0 for three 5-minute periods (three ticks running,
# like billing_tick_failed), since alert emails or schedules that stop are
# client-visible. The tick reports the count as the embedded metric
# TickStepsFailed (lambda-worker.ts metricLine). docs/deployment.md
# § Background jobs.
resource "aws_cloudwatch_metric_alarm" "tick_step_failed" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-tick-step-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "TickStepsFailed"
  namespace           = "${local.project}/Jobs"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "A global step of the worker's tick has failed for 15 minutes (the feed, report or alert schedule, the stopped assessment or pack re-run sweep, or the alert, pack notice, erratum, licence record, second-factor reset, renewal or plan email sends). The rest of the tick still runs. Search the worker's log group for event = tick_step_failed: step names it, code its SQLSTATE. docs/deployment.md § Background jobs."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- Email that failed to send ----------------------------------------------
# trySendMail (backend/src/mail/transport.ts) never fails the request over a
# mail error (a sign-up or forgot-password answer must not depend on it), so
# without this a broken send is silent: the user is told "we sent you a
# link". It logs one structured line instead:
#   {"event":"mail_send_failed","kind":"reset","error":"MessageRejected"}
# the template's kind and the error's name/code only, never an address, a
# subject or the error's text. A sandbox rejection (MessageRejected: the
# recipient isn't verified), an IAM denial, throttling or the SES endpoint
# being unreachable are API errors, not SES events, so the configuration-set
# bounce/complaint alarms below never see them. The API sends the account
# emails and invitations; the worker sends report links and evidence pack
# notices (evidence/notices.ts logs the same line, kind pack_notice), so both
# log groups feed one metric. (Alert emails have their own alarm, jobs.tf
# alert_mail_failures.)

resource "aws_cloudwatch_log_metric_filter" "mail_send_failed" {
  for_each = local.alarms_essential ? {
    api    = aws_cloudwatch_log_group.lambda.name
    worker = aws_cloudwatch_log_group.worker.name
  } : {}
  name           = "${local.project}-mail-send-failed-${each.key}"
  log_group_name = each.value
  pattern        = "{ $.message.event = \"mail_send_failed\" }"

  metric_transformation {
    name          = "MailSendFailed"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "mail_send_failed" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-mail-send-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "MailSendFailed"
  namespace           = "${local.project}/Application"
  period              = 900
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "An account, invitation, report or evidence pack email failed to send (the user was still told it was sent). Search the API and worker log groups for event = mail_send_failed: kind says which email, error the SES/SMTP error code (MessageRejected in the SES sandbox = recipient not verified; AccessDenied = IAM). Runbook: docs/deployment.md § Email."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  depends_on = [aws_cloudwatch_log_metric_filter.mail_send_failed]
}

# --- Unhandled API errors ---------------------------------------------------
# The API answers an unexpected exception with a generic 500 (handleError,
# backend/src/http/errors.ts), so the Lambda invocation itself succeeds and
# the function's Errors metric (lambda_errors above) never counts it. It logs
# one structured line instead:
#   {"event":"unhandled_error","method":"GET","route":"/projects/:id","error":"error","code":"42P01","at":["at …"]}
# the route's pattern (never the concrete path, which can carry a token), the
# error's name/code (safeError) and its stack frames, never its message. The
# API and the assistant (lambda-assistant.ts serves the same app) run the Hono
# app, so both log groups are filtered into the one metric and the one alarm
# sees both; the worker's unexpected failures are job_failed / job_dead
# (jobs.tf).

resource "aws_cloudwatch_log_metric_filter" "unhandled_error" {
  count          = local.alarms_essential ? 1 : 0
  name           = "${local.project}-unhandled-error"
  log_group_name = aws_cloudwatch_log_group.lambda.name
  pattern        = "{ $.message.event = \"unhandled_error\" }"

  metric_transformation {
    name          = "UnhandledError"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

# The assistant's: a 500 before its stream starts (a database error in the
# budget check, a role lookup), which its invocation survives, so
# assistant_errors never counts it.
resource "aws_cloudwatch_log_metric_filter" "unhandled_error_assistant" {
  count          = local.assistant_enabled && local.alarms_essential ? 1 : 0
  name           = "${local.project}-unhandled-error-assistant"
  log_group_name = aws_cloudwatch_log_group.assistant[0].name
  pattern        = aws_cloudwatch_log_metric_filter.unhandled_error[0].pattern

  metric_transformation {
    name          = aws_cloudwatch_log_metric_filter.unhandled_error[0].metric_transformation[0].name
    namespace     = aws_cloudwatch_log_metric_filter.unhandled_error[0].metric_transformation[0].namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "unhandled_error" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-unhandled-error"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.unhandled_error[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.unhandled_error[0].metric_transformation[0].namespace
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "The API (or the assistant) answered a request with an unhandled 500 (invisible to the Lambda Errors metric). Search the API's log group, and the assistant's if it is on, for event = unhandled_error: route says which endpoint, error/code the exception's name and code (a Postgres SQLSTATE for a database error), at the stack frames. Runbook: docs/deployment.md § Runbooks."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- Page crashes in the browser -------------------------------------------
# The SPA's handleError hook (frontend/src/hooks.client.ts) reports a page
# that crashed (an exception thrown while it rendered or loaded) to POST
# /client-errors, which logs one line (backend/src/logging/clientErrors.ts):
#   {"event":"client_error","id":"0a1b2c3d","userId":"…","status":500,"name":"TypeError","message":"…","stack":"…","path":"/projects/…","version":"…"}
# The id is the one the error page shows the user, so a user quoting it finds
# the line. Signed-in users only; nothing else records a crash in the browser
# (it never reaches the API's own error handling), so without this a crash is
# seen only if someone reports it. Only the API serves the route.

resource "aws_cloudwatch_log_metric_filter" "client_error" {
  count          = local.alarms_essential ? 1 : 0
  name           = "${local.project}-client-error"
  log_group_name = aws_cloudwatch_log_group.lambda.name
  pattern        = "{ $.message.event = \"client_error\" }"

  metric_transformation {
    name          = "ClientError"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "client_error" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-client-error"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.client_error[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.client_error[0].metric_transformation[0].namespace
  period              = 900
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "A page crashed in someone's browser (the error page showed them an error id). Search the API's log group for event = client_error: id is the one the user sees, path the page, name/message/stack what threw, version the web build. Runbook: docs/deployment.md § Runbooks."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- Failed sign-ins across all accounts --------------------------------------
# Every sign-in throttle is keyed on one address (the lockout, the reset and
# verification cooldowns; docs/security.md § Throttles that don't depend on the
# WAF), so one password tried against many accounts from many IPs gets past
# each of them and the WAF's per-IP auth limit alone slows it. Only a count
# over all accounts sees that. Each failed credential check logs one line
# (backend/src/auth/loginFailed.ts):
#   {"event":"login_failed","route":"/auth/login","reason":"bad_password"}
# the route's pattern and a reason code (unknown_account, bad_password,
# locked, invalid_link, bad_code: a wrong two-step sign-in code), never the
# address, an id, the client IP or a token.
# Only the API checks credentials, so only its log group is filtered.
#
# Threshold (login_failed_alarm_per_15min, default 30 in 15 minutes): the
# pilot is a handful of users; one of them fumbling a password into a lock
# logs 5-10 lines, so 30 is several people locking themselves out at once, or
# someone guessing. One IP at the WAF auth limit (100 per 5 minutes) reaches it
# in under 5 minutes. Alarm, not a circuit breaker: why is in docs/security.md.

resource "aws_cloudwatch_log_metric_filter" "login_failed" {
  count          = local.alarms_full ? 1 : 0
  name           = "${local.project}-login-failed"
  log_group_name = aws_cloudwatch_log_group.lambda.name
  pattern        = "{ $.message.event = \"login_failed\" }"

  metric_transformation {
    name          = "LoginFailed"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "login_failed" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-login-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.login_failed[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.login_failed[0].metric_transformation[0].namespace
  period              = 900
  statistic           = "Sum"
  threshold           = var.login_failed_alarm_per_15min
  alarm_description   = "More than ${var.login_failed_alarm_per_15min} failed sign-ins (or bad reset/verification links) in 15 minutes across all accounts: possible password spraying or credential stuffing. Logs Insights on the API log group: filter message.event = \"login_failed\" | stats count() by message.reason, message.route, bin(5m). Runbook: docs/deployment.md § Runbooks, Credential stuffing / password spraying."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- Dead-letter queues: alarm on each new arrival --------------------------
# Every SQS DLQ (jobs, fetch-requests, ingest-results, render-requests,
# render-results, mail-events) alarms through this expression rather than on
# its depth. A depth > 0 alarm stays in ALARM for as long as the message sits
# in the DLQ (up to its 14-day retention), and SNS only notifies on a state
# change, so a second, unrelated failure in that time is silent.
#
# The metric: SQS's NumberOfMessagesSent does NOT count a message the redrive
# policy moves into a DLQ (only a SendMessage to it; SQS developer guide,
# "Available CloudWatch metrics for Amazon SQS"), so it can't see a
# dead-lettering. ApproximateNumberOfMessagesVisible does, and an increase in
# it between two 5-minute periods is a new arrival:
#
#   DIFF(FILL(visible, 0)) > 0
#
# FILL(…, 0): SQS stops publishing a queue's metrics after ~6 hours with no
# activity and no messages, which is an idle DLQ's normal state. Without the
# fill the first arrival after a quiet spell has no preceding datapoint and
# DIFF drops it, missing exactly the failure this is for. A DLQ holding
# messages counts as active, so a real backlog is never zero-filled.
# 1 of 3 datapoints (15 minutes): FILL also fills a latest period whose
# datapoint hasn't been published yet (CloudWatch metric math docs, FILL), which
# reads as a drop, never a rise, so the increase is caught one evaluation later
# once the datapoint lands, and the alarm returns to OK 15 minutes after it.
# A purge or redrive reads as a drop (no alarm). The one blind spot: a message
# arriving in the same 5 minutes as one is removed; the redrive/purge runbook
# (docs/deployment.md § Runbooks) says to check depth after clearing.
locals {
  dlq_arrivals_expression         = "DIFF(FILL(visible, 0))"
  dlq_arrivals_evaluation_periods = 3
  dlq_arrivals_note               = "(This alarm fires once per new arrival and clears after 15 minutes; the DLQ may still hold earlier messages: check its ApproximateNumberOfMessagesVisible.)"
}

# --- Direct Function URL traffic ---------------------------------------------
# The Function URL is public by AWS design (auth type NONE); only the shared
# secret CloudFront stamps (s3_cloudfront.tf) keeps a direct caller out, and
# the app refuses one with 403 before any route runs. Those requests never
# passed the WAF, and each still occupies API concurrency for a moment. The
# decision (issue #126) is to keep the shared secret and revisit CloudFront
# OAC for Lambda only if this alarm shows direct traffic; the trigger and
# what OAC would need are in docs/security.md § Infrastructure. Each refusal
# logs one line (backend/src/app.ts):
#   {"event":"origin_secret_rejected","reason":"missing"}   (or "mismatch")
# no path, address or header value. A secret rotation causes a few seconds
# of "mismatch" while CloudFront and Lambda converge, hence the threshold.

resource "aws_cloudwatch_log_metric_filter" "origin_secret_rejected" {
  count          = local.alarms_full ? 1 : 0
  name           = "${local.project}-origin-secret-rejected"
  log_group_name = aws_cloudwatch_log_group.lambda.name
  pattern        = "{ $.message.event = \"origin_secret_rejected\" }"

  metric_transformation {
    name          = "OriginSecretRejected"
    namespace     = "${local.project}/Application"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

# The assistant's Function URL is public by AWS design too, and its app
# refuses a request without the header the same way: the same metric.
resource "aws_cloudwatch_log_metric_filter" "origin_secret_rejected_assistant" {
  count          = local.assistant_enabled && local.alarms_full ? 1 : 0
  name           = "${local.project}-origin-secret-rejected-assistant"
  log_group_name = aws_cloudwatch_log_group.assistant[0].name
  pattern        = aws_cloudwatch_log_metric_filter.origin_secret_rejected[0].pattern

  metric_transformation {
    name          = aws_cloudwatch_log_metric_filter.origin_secret_rejected[0].metric_transformation[0].name
    namespace     = aws_cloudwatch_log_metric_filter.origin_secret_rejected[0].metric_transformation[0].namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "origin_secret_rejected" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-origin-secret-rejected"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.origin_secret_rejected[0].metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.origin_secret_rejected[0].metric_transformation[0].namespace
  period              = 3600
  statistic           = "Sum"
  threshold           = 20
  alarm_description   = "More than 20 API requests in an hour arrived without CloudFront's shared secret: someone is calling the Lambda Function URL directly, past the WAF (or a secret rotation didn't converge). Logs Insights on the API log group: filter message.event = \"origin_secret_rejected\" | stats count() by message.reason, bin(5m). Sustained direct traffic is the trigger to move to CloudFront OAC for Lambda: docs/security.md § Infrastructure, docs/followups.md."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- Migrate Lambda --------------------------------------------------------
# A failed migration also fails the deploy workflow loudly; this catches a
# manual invocation (e.g. after a password rotation) that nobody watched.

resource "aws_cloudwatch_metric_alarm" "migrate_errors" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-migrate-errors"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "Migrate Lambda failed — the schema or the water_app role may be out of sync with the deployed code."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.migrate.function_name
  }
}

# --- RDS alarms ------------------------------------------------------------

resource "aws_cloudwatch_metric_alarm" "rds_cpu" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-rds-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "CPUUtilization"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Average"
  threshold           = 80
  alarm_description   = "RDS CPU above 80% for 15 minutes."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}

# t4g is burstable, and RDS runs every T4g instance in Unlimited mode: when
# its CPU credits run out it is NOT throttled to baseline, it keeps bursting on
# surplus credits, and those are billed if it doesn't earn them back. So an
# empty balance means a sustained load above the micro's baseline (~10% of 2
# vCPUs) and an extra charge from here on. This alarm is the early warning;
# rds_cpu_surplus_charged below is the one that says money is being spent.
resource "aws_cloudwatch_metric_alarm" "rds_cpu_credits" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-rds-cpu-credits"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 3
  metric_name         = "CPUCreditBalance"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Minimum"
  threshold           = 20
  alarm_description   = "RDS CPU credit balance below 20. T4g runs Unlimited: past zero the instance keeps bursting on surplus credits, which are billed, not throttled. Find the load, or consider db.t4g.small."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}

# Surplus credits actually charged (Unlimited mode, above): the instance
# spent more CPU than it earned over 24 hours, or the balance could not pay
# its surplus back. Any charge in an hour pages; one is a few cents, but it
# means the instance class is too small for the load or something is spinning.
resource "aws_cloudwatch_metric_alarm" "rds_cpu_surplus_charged" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-rds-cpu-surplus-charged"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "CPUSurplusCreditsCharged"
  namespace           = "AWS/RDS"
  period              = 3600
  statistic           = "Sum"
  threshold           = 0
  alarm_description   = "RDS is being charged for surplus CPU credits (T4g Unlimited): sustained CPU above the burstable baseline. Find the load, or consider db.t4g.small."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}

resource "aws_cloudwatch_metric_alarm" "rds_free_storage" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-rds-free-storage"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 2
  metric_name         = "FreeStorageSpace"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Minimum"
  # 4 GiB of the initial 20 GiB. Storage autoscaling (max_allocated_storage)
  # kicks in at 10% free, so this gets a human in the loop first.
  threshold          = 4 * 1024 * 1024 * 1024
  alarm_description  = "RDS free storage below 4 GiB."
  alarm_actions      = [aws_sns_topic.alerts.arn]
  treat_missing_data = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}

resource "aws_cloudwatch_metric_alarm" "rds_connections" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-rds-connections"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "DatabaseConnections"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Maximum"
  # db.t4g.micro allows ~80 connections, db.t4g.small ~180. The API can open
  # at most reserved concurrency (25) x pool max (DB_POOL_MAX 2) = 50, the
  # worker 8 x 2 = 16 and the migrator 2 (infra/README.md § Connections).
  # Each API request uses one connection unless it nests a transaction, so
  # past 60 for 15 minutes the pools are saturated or leaking, or a cap was
  # raised without redoing that sum.
  threshold          = 60
  alarm_description  = "RDS connections above 60 (the stack's worst case is 68; t4g.micro max is ~80, t4g.small ~180)."
  alarm_actions      = [aws_sns_topic.alerts.arn]
  treat_missing_data = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}

resource "aws_cloudwatch_metric_alarm" "rds_freeable_memory" {
  count               = local.alarms_full ? 1 : 0
  alarm_name          = "${local.project}-rds-freeable-memory"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 3
  metric_name         = "FreeableMemory"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Minimum"
  threshold           = 64 * 1024 * 1024
  alarm_description   = "RDS freeable memory below 64 MiB — the 1 GiB instance is swapping."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.main.identifier
  }
}

# --- SES reputation --------------------------------------------------------
# Account-level rates SES publishes on its own (namespace AWS/SES, no
# dimensions). AWS puts an account under review at a 5% bounce rate or 0.1%
# complaint rate, and may pause sending above ~10% / 0.5%. Alarm at half of
# the review thresholds so there is time to act. Nothing to page on while
# nothing is sent, hence notBreaching.

resource "aws_cloudwatch_metric_alarm" "ses_bounce_rate" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-ses-bounce-rate"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Reputation.BounceRate"
  namespace           = "AWS/SES"
  period              = 3600
  statistic           = "Maximum"
  threshold           = 0.025
  alarm_description   = "SES bounce rate above 2.5% (AWS reviews the account at 5%). Check who is being invited / registering with bad addresses."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "ses_complaint_rate" {
  count               = local.alarms_essential ? 1 : 0
  alarm_name          = "${local.project}-ses-complaint-rate"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Reputation.ComplaintRate"
  namespace           = "AWS/SES"
  period              = 3600
  statistic           = "Maximum"
  threshold           = 0.0005
  alarm_description   = "SES complaint rate above 0.05% (AWS reviews the account at 0.1%). Someone is marking account emails as spam — check invitations for abuse."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "notBreaching"
}

# --- us-east-1 topic: CloudFront + WAF alarms, budgets, cost anomalies -----
# CloudFront metrics and a CLOUDFRONT-scope WAF's metrics are published in
# us-east-1 only, and a CloudWatch alarm can only notify an SNS topic in its
# own region, so these alarms get their own topic (same subscriber). The
# budgets and Cost Anomaly Detection publish here too (see the regional
# topic's comment).

# Not KMS-encrypted, as aws_sns_topic.alerts (docs/security.md § Accepted IaC findings).
#trivy:ignore:AWS-0095
resource "aws_sns_topic" "alerts_us_east_1" {
  provider = aws.us_east_1
  name     = "${local.project}-prod-alerts"
}

resource "aws_sns_topic_subscription" "alerts_us_east_1_email" {
  provider  = aws.us_east_1
  topic_arn = aws_sns_topic.alerts_us_east_1.arn
  protocol  = "email"
  endpoint  = var.budget_alert_email
}

# One statement per publishing service, each pinned to this account
# (confused-deputy guard), with the conditions AWS documents for it:
# - CloudWatch: SourceAccount + ArnLike SourceArn on this region's alarms
#   (the link on alerts_publish above).
# - Budgets: SourceAccount + ArnLike SourceArn arn:aws:budgets::<acct>:*,
#   https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-sns-policy.html
# - Cost Anomaly Detection: SourceAccount only, AWS's documented example
#   (https://docs.aws.amazon.com/cost-management/latest/userguide/ad-SNS.html).
#   The page doesn't give the SourceArn it sends, and a wrong guess would
#   drop every anomaly alert without an error.
data "aws_iam_policy_document" "alerts_us_east_1_publish" {
  statement {
    sid       = "AllowCloudWatchAlarms"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts_us_east_1.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:cloudwatch:us-east-1:${data.aws_caller_identity.current.account_id}:alarm:*"]
    }
  }

  statement {
    sid       = "AllowBudgets"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts_us_east_1.arn]
    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:budgets::${data.aws_caller_identity.current.account_id}:*"]
    }
  }

  statement {
    sid       = "AllowCostAnomalyDetection"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts_us_east_1.arn]
    principals {
      type        = "Service"
      identifiers = ["costalerts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "alerts_us_east_1" {
  provider = aws.us_east_1
  arn      = aws_sns_topic.alerts_us_east_1.arn
  policy   = data.aws_iam_policy_document.alerts_us_east_1_publish.json
}

resource "aws_cloudwatch_metric_alarm" "cloudfront_5xx" {
  count               = local.alarms_essential ? 1 : 0
  provider            = aws.us_east_1
  alarm_name          = "${local.project}-cloudfront-5xx"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "5xxErrorRate"
  namespace           = "AWS/CloudFront"
  period              = 300
  statistic           = "Average"
  threshold           = 1
  alarm_description   = "CloudFront 5xx rate above 1% over 5 minutes."
  alarm_actions       = [aws_sns_topic.alerts_us_east_1.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    DistributionId = aws_cloudfront_distribution.frontend.id
    Region         = "Global"
  }
}

# --- Request volume: nothing caps the edge's bill ---------------------------
# CloudFront and WAF request charges have no ceiling. The per-IP WAF limits
# stop one client, not a botnet that keeps each IP under them. Every allowed
# request costs WAF $0.60/M + CloudFront $0.010 per 10k HTTPS ($1.00/M at
# US/EU edges, ~$2.20/M at Africa's) = $1.60-2.80 per million. A request the
# WAF blocks costs WAF's $0.60/M only: CloudFront stopped billing
# WAF-blocked requests on 2024-10-25.
#
# Normal traffic is a handful of concurrent users (docs/deployment-tiers.md).
# A cold visit loads the SPA shell and its chunks (~150 requests, immutable
# and cached after), plus API calls, so a busy 5 minutes is ~250 requests.
# The default threshold, 5,000 per 5 minutes
# (var.cloudfront_requests_alarm_per_5min), is 20x that, and five people each
# at the WAF's per-IP limit (1,000).
#   Unseen: a flood just under it is 16.7 req/s = 1.44M/day
#     = $2.30-4.03/day, 3-4% of the $90 monthly budget per day.
#   Seen: the infra audit's 1,000 req/s flood is 300,000 per 5 minutes, 60x
#     the threshold, so the first period fires, ~$0.48-0.84 in.
# The budget's ACTUAL notifications lag 8-24 h; this is the prompt signal.
resource "aws_cloudwatch_metric_alarm" "cloudfront_requests" {
  count               = local.alarms_full ? 1 : 0
  provider            = aws.us_east_1
  alarm_name          = "${local.project}-cloudfront-requests"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Requests"
  namespace           = "AWS/CloudFront"
  period              = 300
  statistic           = "Sum"
  threshold           = var.cloudfront_requests_alarm_per_5min
  alarm_description   = "CloudFront served more than ${var.cloudfront_requests_alarm_per_5min} requests in 5 minutes, ~20x normal. Nothing caps this bill: each million costs $1.60-2.80 (WAF + CloudFront). In the WAF console (us-east-1), the ACL's traffic overview and sampled requests show the top IPs, paths and countries. A flood: block it (runbook: docs/deployment.md, Runbooks, Request flood). Real growth: raise cloudfront_requests_alarm_per_5min."
  alarm_actions       = [aws_sns_topic.alerts_us_east_1.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    DistributionId = aws_cloudfront_distribution.frontend.id
    Region         = "Global"
  }
}

# Egress. The request alarm above prices requests, but a /tiles/* request
# may move 2 MiB (tiles_range, s3_cloudfront.tf): ~$0.00023 of egress
# against ~$0.0000028 of request charges, so a pull that stays under the
# request threshold can still cost ~$330 a day per address. The WAF's tiles
# rule (waf.tf) caps one address at ~2 GB per 5 minutes; this alarm sees that,
# and a pull spread over many addresses, in the first 5 minutes over
# var.cloudfront_bytes_alarm_gb_per_5min (default 0.5 GB, against tens of MB
# for a busy 5 minutes of real use). BytesDownloaded is a default CloudFront
# metric (no additional-metrics subscription), in us-east-1.
resource "aws_cloudwatch_metric_alarm" "cloudfront_bytes" {
  count               = local.alarms_full ? 1 : 0
  provider            = aws.us_east_1
  alarm_name          = "${local.project}-cloudfront-bytes"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "BytesDownloaded"
  namespace           = "AWS/CloudFront"
  period              = 300
  statistic           = "Sum"
  threshold           = var.cloudfront_bytes_alarm_gb_per_5min * 1073741824
  alarm_description   = "CloudFront sent viewers more than ${var.cloudfront_bytes_alarm_gb_per_5min} GB in 5 minutes. Egress is ~$0.085-0.110 per GB and nothing caps it across addresses; the map's tiles (/tiles/*) are the large objects. In the WAF console (us-east-1), the ACL's sampled requests show the top IPs and paths; block a puller (runbook: docs/deployment.md, Runbooks, Request flood). Real growth: raise cloudfront_bytes_alarm_gb_per_5min."
  alarm_actions       = [aws_sns_topic.alerts_us_east_1.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    DistributionId = aws_cloudfront_distribution.frontend.id
    Region         = "Global"
  }
}

# Sustained blocks. Only the five rate rules block (waf.tf has no managed
# rule groups), so a block means one IP went over 100 auth requests,
# waf_dem_rate_limit_per_ip elevation-model requests (the Map's delineation,
# DEM grid, channels, dam tracing),
# waf_rate_limit_per_ip API requests, waf_tiles_rate_limit_per_ip tile
# requests, or waf_site_rate_limit_per_ip requests in all, in 5 minutes. 100 blocked in a period is a whole auth-rule
# window's worth; in each of 3 periods running (15 minutes) it is someone
# persisting (credential stuffing, a scraper) or a real client stuck behind
# a limit: the report renderer (<= 2 Lambda egress IPs, one
# /api/auth/render-session call and the SPA per render; a blocked render
# retries with backoff, reports/render.ts) or an office behind one NAT.
# Blocked requests cost WAF's $0.60/M only, so this is the attack and
# false-positive signal; cloudfront_requests is the cost one.
# Dimensions: the ACL's metric name and Rule = ALL (every rule). A
# CLOUDFRONT-scope ACL's metrics have no Region dimension (AWS WAF metrics
# and dimensions, developer guide).
resource "aws_cloudwatch_metric_alarm" "waf_blocked_requests" {
  count               = local.alarms_full ? 1 : 0
  provider            = aws.us_east_1
  alarm_name          = "${local.project}-waf-blocked-requests"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  metric_name         = "BlockedRequests"
  namespace           = "AWS/WAFV2"
  period              = 300
  statistic           = "Sum"
  threshold           = 100
  alarm_description   = "The WAF blocked more than 100 requests in each of the last three 5-minute periods: an attacker persisting, or a real client stuck behind a rate limit. Read the ACL's sampled requests (us-east-1): /api/auth/ from many IPs is credential stuffing; the renderer's IPs mean reports are being retried and may fail; one office IP means raise waf_dem_rate_limit_per_ip (blocks on the RateLimitDemPerIP rule: the Map's /map/ delineation, dem-grid, channels, dam-trace paths), waf_rate_limit_per_ip (other API paths) or waf_site_rate_limit_per_ip (the rest). Runbook: docs/deployment.md, Runbooks, Request flood."
  alarm_actions       = [aws_sns_topic.alerts_us_east_1.arn]
  treat_missing_data  = "notBreaching"

  dimensions = {
    WebACL = aws_wafv2_web_acl.frontend.visibility_config[0].metric_name
    Rule   = "ALL"
  }
}
