# ----------------------------------------------------------------------------
# IMERG Final for the whole record (issue #1007; ingest/imerg_final.py,
# docs/deployment.md § IMERG Final)
#
#   EventBridge (daily; every 20 minutes in the backfill's slots) --async--> mirror-ingest Lambda
#       {"product": "imerg_final", "mode": "update"}
#   mirror-ingest --GetSecretValue--> <project>/ingest/earthdata-token (imerg.tf's, the same login)
#   mirror-ingest --GET--> cmr.earthdata.nasa.gov (granule search, oldest first, no sign-in)
#   mirror-ingest --GET, Bearer token--> opendap.earthdata.nasa.gov (region D1 subsets)
#   mirror-ingest --Put/Get/Delete--> the mirror bucket, imerg_final/ and ingest-state/imerg_final/
#   mirror-ingest --PutMetricData--> MirrorLagDays, EarthdataTokenDaysLeft {Product=imerg_final}
#
# Same Lambda, image, DLQ and Earthdata secret as IMERG Late (imerg.tf): this
# file adds only the schedule and the opt-in lag alarm. It needs IMERG Late
# on (imerg_enabled), so the secret holds a credential and the token alarm
# (EarthdataTokenDaysLeft{Product=imerg_late}) watches the login both use.
#
# - Each run continues the walk where the copy stops (the manifest's
#   finalThrough), copies as many days as its 15 minutes allow (about
#   300-450) and writes them a month at a time; a run with nothing new costs
#   one CMR search.
# - The backfill (~10,100 days from 1998-01-01): imerg_final_backfill = true
#   runs it every 20 minutes at :00 and :20, in hours no other ingest run
#   uses (not 02 for the finals and era5l, 05 for the reference ET, 14-17 for
#   ECMWF and C3S; and never :40, IMERG Late's minute), so with reserved
#   concurrency 2 it never shares the Lambda with more than one other run.
#   About 25-35 runs, one or two days. Then set it back to false: the daily
#   rule is enough for a product published a month at a time.
# - The lag alarm is opt-in (imerg_final_lag_alarm_days, null by default):
#   Final runs 3-5 months behind when healthy, and until GES DISC publishes
#   V08 Final the newest day is 2025-09-30, so any fixed threshold would fire
#   today. Set it (e.g. 200) once V08 Final days are flowing.
# ----------------------------------------------------------------------------

variable "imerg_final_enabled" {
  description = "Turn on the IMERG Final copy (imerg_final.tf, issue #1007): the EventBridge rule sending {\"product\":\"imerg_final\",\"mode\":\"update\"} to the mirror-ingest Lambda. Needs imerg_enabled (the Earthdata secret and its token alarm) and ingest_image_tag. docs/deployment.md § IMERG Final."
  type        = bool
  default     = false
}

variable "imerg_final_backfill" {
  description = "Run the IMERG Final job every 20 minutes (the backfill's schedule) instead of daily, until the copy holds the whole record; then set it back to false. docs/deployment.md § IMERG Final."
  type        = bool
  default     = false
}

variable "imerg_final_lag_alarm_days" {
  description = "Alarm when the IMERG Final copy's newest day (finalThrough) is more than this many days old (MirrorLagDays{Product=imerg_final}), or no run published it for two days. null (the default) creates no alarm: Final lags 3-5 months, and until V08 Final ships its newest day is 2025-09-30."
  type        = number
  default     = null
  validation {
    condition     = var.imerg_final_lag_alarm_days == null ? true : (var.imerg_final_lag_alarm_days >= 150 && floor(var.imerg_final_lag_alarm_days) == var.imerg_final_lag_alarm_days)
    error_message = "A whole number of days, at least 150 (IMERG Final is published about 3.5 months after the month it covers, a month at a time), or null for no alarm."
  }
}

locals {
  imerg_final_on = var.imerg_final_enabled && local.imerg_on
  # Daily at 07:10: no other ingest rule uses that minute.
  imerg_final_daily_schedule = "cron(10 7 * * ? *)"
  # The backfill's slots: :00 and :20 in the hours the other ingest rules leave free.
  imerg_final_backfill_schedule = "cron(0,20 0,1,3,4,6-13,18-23 * * ? *)"
  imerg_final_schedule          = var.imerg_final_backfill ? local.imerg_final_backfill_schedule : local.imerg_final_daily_schedule
}

resource "aws_cloudwatch_event_rule" "imerg_final" {
  count = local.imerg_final_on ? 1 : 0

  name                = "${local.project}-mirror-ingest-imerg-final"
  description         = "IMERG Final's record into the data mirror (ingest/imerg_final.py): each run continues where the copy stops. A run with nothing new is one CMR search."
  schedule_expression = local.imerg_final_schedule
}

# Never retried, like IMERG Late's: a refused run must stop, and the next run does the same work.
resource "aws_cloudwatch_event_target" "imerg_final" {
  count = local.imerg_final_on ? 1 : 0

  rule  = aws_cloudwatch_event_rule.imerg_final[0].name
  arn   = aws_lambda_function.ingest[0].arn
  input = jsonencode({ product = "imerg_final", mode = "update" })

  retry_policy {
    maximum_retry_attempts       = 0
    maximum_event_age_in_seconds = 3600
  }
}

resource "aws_lambda_permission" "imerg_final" {
  count = local.imerg_final_on ? 1 : 0

  statement_id  = "AllowEventBridge-imerg-final"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.ingest[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.imerg_final[0].arn
}

resource "aws_cloudwatch_metric_alarm" "mirror_lag_imerg_final" {
  count = local.imerg_final_on && local.alarms_essential && var.imerg_final_lag_alarm_days != null ? 1 : 0

  alarm_name          = "${local.project}-mirror-lag-imerg-final"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  metric_name         = local.mirror_lag_metric
  namespace           = local.mirror_metric_namespace
  period              = 86400
  statistic           = "Minimum"
  threshold           = coalesce(var.imerg_final_lag_alarm_days, 0)
  alarm_description   = "The data mirror's IMERG Final copy's newest day is more than ${coalesce(var.imerg_final_lag_alarm_days, 0)} days old, or the mirror-ingest job published no imerg_final lag for two days. Check the mirror-ingest log group and its DLQ. A run that met HTTP 403 or 401 stopped on purpose and wrote ingest-state/imerg_final/refused.json (no more requests that UTC day). Final is published a month at a time about 3.5 months late; GES DISC's news says when a month is held back. docs/deployment.md § IMERG Final. IMERG Late and CHIRPS cover the days meanwhile."
  alarm_actions       = [aws_sns_topic.alerts.arn]
  treat_missing_data  = "breaching"

  dimensions = {
    Product = "imerg_final"
  }
}
