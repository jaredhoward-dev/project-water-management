// Tests for tier_totals.mjs, plus the check itself against the real tree
// (this is what runs in CI's guard step).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
	alarmProblems,
	assistantFixed,
	assistantStatedProblems,
	budgetProblems,
	check,
	countAlarms,
	defaultOf,
	derivedProblems,
	findProblems,
	HOME,
	homeTotals,
	hourlyMetrics,
	lineItemProblems,
	metricCountProblems,
	rateTable,
	README,
	readmeAssistantAmounts,
	readmeTableProblems,
	scannedFiles,
	staleTotals,
	summaryProblems,
	tierTable,
	WORKER
} from './tier_totals.mjs';

// 10.40 + 2.30 + 0.80 = 13.50 (≈ $14; 13.50 + 1.20 = 14.70, ≈ $15) and
// 8.00 + 2.00 + 0.40 = 10.40 (≈ $10; + 1.00 = 11.40, ≈ $11);
// full: 50.20 + 9.90 = 60.10 (≈ $60) and 40.00 + 9.60 = 49.60 (≈ $50).
const PAGE = [
	'# Deployment tiers',
	'',
	'## Summary',
	'',
	'| | Minimal | Full |',
	'| --- | --- | --- |',
	'| **af-south-1** (the decided region) | **≈ $14 / month** | **≈ $60 / month** |',
	'| **us-east-1** (only with a flag) | **≈ $10 / month** | **≈ $50 / month** |',
	'| Features | All of them | All of them |',
	'',
	'## Minimal deployment',
	'',
	'Cost:',
	'',
	'| Item | af-south-1 | us-east-1 |',
	'| --- | --- | --- |',
	'| RDS `db.t4g.micro` | 10.40 | 8.00 |',
	'| Storage, 20 GiB | 2.30 | 2.00 |',
	'| CloudWatch | ~0.80 | ~0.40 |',
	'| **Total** | **≈ $14** | **≈ $10** |',
	'| *With the assistant:* an endpoint | + ≈ 1.20 (1.00 + ~0.20) | + ≈ 1.00 |',
	'| *Total with the assistant*, before model spend | **≈ $15** | **≈ $11** |',
	'',
	'## Full deployment',
	'',
	'| Item | af-south-1 | us-east-1 |',
	'| --- | --- | --- |',
	'| RDS Multi-AZ | 50.20 | 40.00 |',
	'| The rest | ~9.90 | ~9.60 |',
	'| **Total** | **≈ $60** | **≈ $50** |',
	'',
	'## What grows with use',
	'| Item | af-south-1 | us-east-1 |',
	'| --- | --- | --- |',
	'| Not a tier | 999.00 | 999.00 |'
].join('\n');
const TOTALS = { minimal: [14, 10], full: [60, 50], minimalWithAssistant: [15, 11], fullWithAssistant: null };
const ALLOWED = [14, 10, 60, 50, 15, 11];
const reader = (files) => (p) => files[p] ?? null;

describe('tierTable', () => {
	it('adds the line items of one tier and accepts its Total rows (positive control)', () => {
		assert.deepEqual(tierTable(PAGE, 'minimal'), { problems: [], sum: [14, 10], withAssistant: [15, 11] });
		assert.deepEqual(tierTable(PAGE, 'full'), { problems: [], sum: [60, 50], withAssistant: null });
	});

	it('fails a Total that is not the sum, showing the arithmetic', () => {
		const r = tierTable(PAGE.replace('**≈ $14** | **≈ $10**', '**≈ $13** | **≈ $10**'), 'minimal');
		assert.deepEqual(r.problems, [`${HOME} § Minimal deployment: Total says ≈ $13 for af-south-1, but its 3 line items add up to $13.50 (≈ $14)`]);
	});

	it('fails a Total left behind when a line item changes', () => {
		const r = tierTable(PAGE.replace('| 10.40 | 8.00 |', '| 12.40 | 8.00 |'), 'minimal');
		assert.equal(r.problems.length, 2);
		assert.match(r.problems[0], /Total says ≈ \$14 for af-south-1, but its 3 line items add up to \$15\.50 \(≈ \$16\)/);
		assert.match(r.problems[1], /Total with the assistant says ≈ \$15 for af-south-1, but \$15\.50 \+ \$1\.20 = \$16\.70 \(≈ \$17\)/);
	});

	it('fails a total with the assistant that is not the sum plus its addition', () => {
		const r = tierTable(PAGE.replace('**≈ $15** | **≈ $11**', '**≈ $15** | **≈ $12**'), 'minimal');
		assert.deepEqual(r.problems, [`${HOME} § Minimal deployment: Total with the assistant says ≈ $12 for us-east-1, but $10.40 + $1.00 = $11.40 (≈ $11)`]);
	});

	it('fails a row it cannot add, so no line is left out of the sum', () => {
		const r = tierTable(PAGE.replace('| ~0.80 | ~0.40 |', '| about a dollar | ~0.40 |'), 'minimal');
		assert.equal(r.sum, null);
		assert.match(r.problems[0], /"CloudWatch" has no amount to add/);
	});

	it('fails a line item written under the Total', () => {
		const moved = PAGE.replace('| CloudWatch | ~0.80 | ~0.40 |\n', '').replace('| *With the assistant:*', '| CloudWatch | ~0.80 | ~0.40 |\n| *With the assistant:*');
		assert.match(tierTable(moved, 'minimal').problems[0], /"CloudWatch" comes after the Total row/);
	});

	it('fails an assistant addition with no total under it', () => {
		const r = tierTable(PAGE.replace(/\| \*Total with the assistant\*.*\n/, ''), 'minimal');
		assert.match(r.problems[0], /no "Total with the assistant" row/);
	});

	it('fails a missing section, table or Total row', () => {
		assert.match(tierTable('# nothing', 'full').problems[0], /has no "## Full deployment" section/);
		assert.match(tierTable(PAGE.replace('| Item | af-south-1 | us-east-1 |\n| --- | --- | --- |\n| RDS Multi-AZ', '| RDS Multi-AZ'), 'full').problems[0], /has no "\| Item \| af-south-1 \| us-east-1 \|" cost table/);
		assert.match(tierTable(PAGE.replace('| **Total** | **≈ $60** | **≈ $50** |\n', ''), 'full').problems[0], /has no Total row/);
		assert.match(tierTable(PAGE.replace('| Item | af-south-1 | us-east-1 |\n| --- | --- | --- |\n| RDS Multi-AZ', '| Item | us-east-1 | af-south-1 |\n| --- | --- | --- |\n| RDS Multi-AZ'), 'full').problems[0], /columns are not af-south-1, us-east-1/);
	});
});

describe('summaryProblems', () => {
	it('accepts the tables\' totals (positive control)', () => {
		assert.deepEqual(summaryProblems(PAGE, TOTALS), []);
	});

	it('fails a figure for the wrong tier or region, though it is another tier\'s total', () => {
		const r = summaryProblems(PAGE.replace('**≈ $14 / month** | **≈ $60 / month**', '**≈ $10 / month** | **≈ $60 / month**'), TOTALS);
		assert.deepEqual(r, [`${HOME} § Summary: af-south-1, minimal says ≈ $10 / month, but the tier's line items total ≈ $14`]);
	});

	it('fails a summary with no row for a region', () => {
		assert.match(summaryProblems(PAGE.replace('| **us-east-1** (only with a flag)', '| **eu-west-1**'), TOTALS)[0], /§ Summary has no "\| us-east-1 \|/);
	});
});

describe('homeTotals', () => {
	it('reads every total', () => {
		assert.deepEqual(homeTotals(PAGE), { totals: TOTALS, problems: [] });
	});
});

describe('staleTotals', () => {
	const amounts = (text) => staleTotals(text, ALLOWED).map((s) => s.amount);

	it('accepts the totals, in prose, tables and ranges (positive control)', () => {
		assert.deepEqual(amounts('Total ≈ $14/month in af-south-1, ≈ $10 in us-east-1; idle ≈ $15 with it; ~$10–14 a month; its ~$60 idle. | ≈ $50 / month |'), []);
	});

	it('fails an approximate amount a dollar or two off a total', () => {
		assert.deepEqual(amounts('which comes to **≈ $13/month**, or ~$62 on the full tier'), [13, 62]);
		assert.match(staleTotals('comes to ≈ $13/month', ALLOWED)[0].why, /^\$1 off the ≈ \$14 total$/);
	});

	it('fails either end of a range', () => {
		assert.deepEqual(amounts("the minimal tier's ~$12–16 a month"), [12, 16]);
	});

	it('fails an idle cost that is no total, however far off, across a wrapped comment', () => {
		assert.deepEqual(amounts('# above the af-south-1 idle of\n#   ~$30 on the default'), [30]);
		assert.deepEqual(amounts("above af-south-1's ~$77 idle"), [77]);
		assert.deepEqual(amounts('the idle with the assistant (~$87) off the line'), [87]);
	});

	it('leaves a daily range alone, and still reads a monthly one', () => {
		assert.deepEqual(amounts('a botnet costs ~$12–240 a day in requests'), []);
		assert.deepEqual(amounts('it costs ~$12–240 a month'), [12]);
	});

	it('leaves other amounts alone: exact prices, cents, days, thousands, far-off estimates', () => {
		assert.deepEqual(amounts('ACTUAL 80% ($13) fires; an endpoint is ~$9.56 a month; ~$12/day; ≈ $1,146 a month; a NAT costs ~$33; wakes after idle), costs ~$30/month; Stop when idle | Up to ~$33 |'), []);
	});
});

describe('findProblems', () => {
	it('passes a tree that repeats the totals', () => {
		const files = { [HOME]: PAGE, 'infra/variables.tf': 'description = "sits above af-south-1\'s ~$14 idle"' };
		assert.deepEqual(findProblems([HOME, 'infra/variables.tf'], reader(files)), []);
	});

	it('fails a stale total, naming the file and the text', () => {
		const files = { [HOME]: PAGE, 'infra/variables.tf': 'description = "sits above af-south-1\'s ~$13 idle"' };
		const problems = findProblems([HOME, 'infra/variables.tf'], reader(files));
		assert.equal(problems.length, 1);
		assert.match(problems[0], /^infra\/variables\.tf: "….*~\$13 idle.*…" states \$13 \(as an idle cost\); the line items in docs\/deployment-tiers\.md total \$14, \$10, \$60, \$50, \$15, \$11$/);
	});

	it('reports the home page\'s own problems and stops when its tables cannot be read', () => {
		assert.deepEqual(findProblems([], reader({})), [`${HOME} is gone`]);
		const problems = findProblems(['docs/a.md'], reader({ [HOME]: PAGE.replace('## Full deployment', '## Fuller'), 'docs/a.md': '≈ $13' }));
		assert.deepEqual(problems, [`${HOME} has no "## Full deployment" section`]);
	});
});

// A page whose line items follow from its rates, as the real one's do:
// micro 0.016 × 730 = 11.68 and 0.021 × 730 = 15.33; four endpoints
// 0.01309 × 730 × 4 = 38.2228 (38.22, not 4 × 9.56 = 38.24) and 29.20;
// the assistant 9.56 + 0.80 + 1.00 = 11.36 and 7.30 + 0.80 + 1.00 = 9.10.
const RATED = [
	'# Deployment tiers',
	'',
	'| Rate | us-east-1 | af-south-1 |',
	'| --- | --- | --- |',
	'| RDS `db.t4g.micro`, an hour, single-AZ / Multi-AZ | $0.016 / $0.032 | $0.021 / $0.041 |',
	'| RDS `db.t4g.small`, an hour, single-AZ / Multi-AZ | $0.032 / $0.065 | $0.041 / $0.082 |',
	'| RDS gp3, a GiB a month, single-AZ / Multi-AZ | $0.115 / $0.23 | $0.151 / $0.302 |',
	'| Interface endpoint, an hour per AZ | $0.01 | $0.01309 |',
	'| CloudWatch alarm (standard), a month | $0.10 | $0.10 |',
	'| CloudWatch custom metric, a month | $0.30 | $0.30 |',
	'| Secrets Manager secret, a month | $0.40 | $0.40 |',
	'',
	'## Summary',
	'',
	'| | Minimal | Full |',
	'| --- | --- | --- |',
	'| The AI assistant (off by default) | + ≈ $11.36 fixed in af-south-1 + model spend; suggested budget with it: 125 | + ≈ $20.91 fixed in af-south-1; suggested budget with it: 245 |',
	'',
	'## Minimal deployment',
	'',
	'| Item | af-south-1 | us-east-1 |',
	'| --- | --- | --- |',
	'| RDS `db.t4g.micro` single-AZ | 15.33 | 11.68 |',
	'| RDS gp3 storage, 20 GiB | 3.02 | 2.30 |',
	'| 4 interface endpoints × 1 AZ (Secrets Manager, SES, SQS, S3) | 38.22 | 29.20 |',
	'| CloudWatch: 5 alarms (4 until the renderer exists) | 0.50 | 0.50 |',
	'| CloudWatch: 3 custom metrics that report every hour | 0.90 | 0.90 |',
	'| CloudWatch Logs | ~0.07 | ~0.05 |',
	'| SQS polling, ECR images | ~1.90 | ~1.60 |',
	'| **Total** | **≈ $60** | **≈ $46** |',
	'| *With the assistant:* the Lambda interface endpoint × 1 AZ, 2 runtime secrets, 10 alarms | + ≈ 11.36 (9.56 + 0.80 + 1.00) | + ≈ 9.10 (7.30 + 0.80 + 1.00) |',
	'',
	'## Full deployment',
	'',
	'| Item | af-south-1 | us-east-1 |',
	'| --- | --- | --- |',
	'| RDS `db.t4g.small` Multi-AZ (730 h × $0.082 / $0.065) | 59.86 | 47.45 |',
	'| RDS gp3 storage, 20 GiB, Multi-AZ | 6.04 | 4.60 |',
	'| 4 interface endpoints × 2 AZs | 76.45 | 58.40 |',
	'| CloudWatch: 5 alarms | 0.50 | 0.50 |',
	'| CloudWatch: 3 custom metrics | 0.90 | 0.90 |',
	'| *With the assistant:* the Lambda interface endpoint × 2 AZs, 2 runtime secrets, 10 alarms | + ≈ 20.91 (19.11 + 0.80 + 1.00) | + ≈ 16.40 (14.60 + 0.80 + 1.00) |',
	'',
	'## The assistant',
	'',
	'| What the Terraform adds | Minimal, af-south-1 | Minimal, us-east-1 | Full, af-south-1 | Full, us-east-1 |',
	'| --- | --- | --- | --- | --- |',
	'| **Fixed cost** | **≈ $11.36** | **≈ $9.10** | **≈ $20.91** | **≈ $16.40** |',
	'',
	'| Suggested `budget_monthly_usd` with the assistant | Minimal | Full |',
	'| --- | --- | --- |',
	'| af-south-1 | 125 (110 + 11.36) | 245 (220 + 20.91) |'
].join('\n');
const RATED_README = [
	'# infra',
	'',
	'## Cost',
	'',
	'| Item | $/month |',
	'| --- | --- |',
	'| RDS db.t4g.micro single-AZ (730 h × $0.016) | 11.68 |',
	'| RDS gp3 20 GiB | 2.30 |',
	'| RDS backups (free up to the provisioned size) | 0 |',
	'| Secrets Manager interface endpoint, 1 AZ | 7.30 |',
	'| SES API interface endpoint, 1 AZ | 7.30 |',
	'| SQS interface endpoint, 1 AZ | 7.30 |',
	'| S3 interface endpoint, 1 AZ | 7.30 |',
	'| SQS polling by the event sources | ~1.16 |',
	'| ECR: the renderer image | ~0.44 |',
	'| CloudWatch: 5 alarms, 4 until the renderer is on (counted elsewhere), +10 with the assistant and its model proxy | 0.50 |',
	'| CloudWatch: 3 custom metrics | 0.90 |',
	'| CloudWatch Logs | ~0.05 |',
	'| CloudFront, Lambda | ~0 |',
	'| **Total** | **≈ $46** (list prices) |',
	'',
	'**The assistant (`assistant_enabled`, off by default) adds ≈ $11.36 a month',
	'fixed**, before any model spend:',
	'| **Assistant fixed** | **≈ $11.36** |',
	'raise it (suggested: 125 on the',
	'defaults, the owner\'s to set)'
].join('\n');
const alarm = (name, meta) => `resource "aws_cloudwatch_metric_alarm" "${name}" {\n${meta ? `  ${meta}\n` : ''}  alarm_name = "x-${name}"\n\n  dimensions = {\n    A = "b"\n  }\n}\n`;
const RATED_TF = [
	alarm('api_errors', 'count               = local.alarms_essential ? 1 : 0'),
	alarm('api_duration', 'count = local.alarms_full ? 1 : 0'),
	alarm('fetch_dlq', 'count = local.alarms_essential && local.per_feed_fetching ? 1 : 0'),
	alarm('always'),
	alarm('renderer_errors', 'count = local.renderer_enabled && local.alarms_full ? 1 : 0'),
	alarm('optional_lag', 'count = var.era5l_enabled && local.alarms_essential ? 1 : 0'),
	alarm('optional_each', 'for_each = local.dams_enabled && local.alarms_essential ? local.dam_sources : toset([])'),
	...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n) => alarm(`assistant_${n}`, 'count = local.assistant_enabled && local.alarms_essential ? 1 : 0')),
	alarm('assistant_duration', 'count = local.assistant_enabled && local.alarms_full ? 1 : 0'),
	'resource "aws_cloudwatch_log_metric_filter" "assistant_free_pool" {\n  for_each       = local.assistant_enabled && local.alarms_essential ? toset(["50", "80"]) : toset([])\n  name = "x"\n}\n',
	alarm('assistant_free_pool', 'for_each            = aws_cloudwatch_log_metric_filter.assistant_free_pool')
].join('\n');
// What infra's variables and locals give the fixture's terms on the defaults.
const variable = (name, value) => `variable "${name}" {\n  description = "x"\n  type        = string\n  default     = ${value}\n}\n`;
const TF_DEFAULTS = [
	variable('alarm_tier', '"full"'),
	variable('station_api_feeds', 'false'),
	variable('chirps_source', '"chc"'),
	variable('dws_source', '"live"'),
	variable('renderer_image_tag', '""'),
	variable('assistant_enabled', 'false'),
	variable('era5l_enabled', 'false'),
	variable('dam_observations_enabled', 'false'),
	'locals {',
	'  alarms_essential = var.alarm_tier != "none"',
	'  alarms_full      = var.alarm_tier == "full"',
	'}',
	'',
	'locals {',
	'  # Feeds one by one.',
	'  per_feed_fetching = var.station_api_feeds || !(var.chirps_source == "mirror" && var.dws_source == "store")',
	'  renderer_enabled  = var.renderer_image_tag != "" # by its image',
	'  assistant_enabled = var.assistant_enabled',
	'  dams_enabled      = var.dam_observations_enabled',
	'}',
	''
].join('\n');
const withDefaults = (tf, changes = (s) => s) => ({ 'infra/defaults.tf': changes(TF_DEFAULTS), 'infra/x.tf': tf });
// One metric from two filters (the API's and the worker's), one that only the API's log group feeds.
const filter = (name, count, group, metric, dflt = '    default_value = "0"\n') => `resource "aws_cloudwatch_log_metric_filter" "${name}" {\n  count          = ${count} ? 1 : 0\n  name           = "x-${name}"\n  log_group_name = aws_cloudwatch_log_group.${group}.name\n\n  metric_transformation {\n    name          = ${metric}\n    namespace     = "x"\n${dflt}  }\n}\n`;
const WORKER_FILTERS = [
	filter('self_check', 'local.alarms_full', 'lambda', '"SelfCheckFailed"'),
	filter('self_check_worker', 'local.alarms_full', 'worker', 'aws_cloudwatch_log_metric_filter.self_check[0].metric_transformation[0].name'),
	filter('login_failed', 'local.alarms_full', 'lambda', '"LoginFailed"')
].join('\n');
const RATED_FILES = {
	'infra/defaults.tf': TF_DEFAULTS,
	[HOME]: RATED,
	[README]: RATED_README,
	'infra/alarms.tf': RATED_TF,
	[WORKER]: "Metrics: [\n	{ Name: 'JobsDead', Unit: 'Count' },\n	{ Name: 'JobsFailed', Unit: 'Count' }\n]",
	'infra/filters.tf': WORKER_FILTERS,
	'infra/variables.tf': 'worked out in docs/deployment-tiers.md § The assistant): 125 is the suggestion there, since',
	'infra/terraform.tfvars.example': '# assistant_enabled                = false\n# budget_monthly_usd               = 125\n'
};
const derived = (changes = {}) => {
	const files = { ...RATED_FILES, ...changes };
	return derivedProblems(Object.keys(files), reader(files));
};
const { rates: RATES } = rateTable(RATED);

describe('rateTable', () => {
	it('reads each rate by region, whatever the column order', () => {
		assert.deepEqual(RATES.get('Interface endpoint, an hour per AZ'), { 'us-east-1': [0.01], 'af-south-1': [0.01309] });
		assert.deepEqual(RATES.get('RDS db.t4g.micro, an hour, single-AZ / Multi-AZ')['af-south-1'], [0.021, 0.041]);
	});

	it('fails a page without one, and a rate it cannot read', () => {
		assert.match(rateTable(PAGE).problems[0], /has no "\| Rate \|/);
		assert.match(rateTable(RATED.replace('| $0.01 | $0.01309 |', '| about a cent | $0.01309 |')).problems[0], /"Interface endpoint, an hour per AZ" is not "\$<rate>".* for us-east-1/);
	});
});

describe('lineItemProblems', () => {
	it('accepts line items that are the rate × the quantity, rounded once (positive control)', () => {
		assert.deepEqual(lineItemProblems(RATED, RATES), []);
	});

	it('fails the pre-fix RDS line: 11.70 where 730 h × $0.016 is 11.68', () => {
		const r = lineItemProblems(RATED.replace('| 15.33 | 11.68 |', '| 15.33 | 11.70 |'), RATES);
		assert.deepEqual(r, [`${HOME} § Minimal deployment: "RDS db.t4g.micro single-AZ" says 11.70 for us-east-1, but $0.016 × 730 h = $11.6800, so 11.68`]);
	});

	it('fails four times the rounded monthly endpoint price (38.24) for the unrounded rate\'s 38.22', () => {
		const r = lineItemProblems(RATED.replace('| 38.22 | 29.20 |', '| 38.24 | 29.20 |'), RATES);
		assert.equal(r.length, 1);
		assert.match(r[0], /says 38\.24 for af-south-1, but \$0\.01309 × 730 h × 4 × 1 = \$38\.2228, so 38\.22$/);
	});

	it('fails a line item left behind when a rate changes, on the full tier and for storage too', () => {
		const changed = RATED.replace('| $0.115 / $0.23 | $0.151 / $0.302 |', '| $0.115 / $0.25 | $0.16 / $0.302 |');
		const r = lineItemProblems(changed, rateTable(changed).rates);
		assert.equal(r.length, 2);
		assert.match(r[0], /§ Minimal deployment: "RDS gp3 storage, 20 GiB" says 3\.02 for af-south-1, but \$0\.16 × 20 GiB = \$3\.2000, so 3\.20/);
		assert.match(r[1], /§ Full deployment: "RDS gp3 storage, 20 GiB, Multi-AZ" says 4\.60 for us-east-1, .* so 5\.00/);
	});

	it('fails a table whose checked line item was renamed out of the check, or a rate row that is gone', () => {
		assert.match(lineItemProblems(RATED.replace('| 4 interface endpoints × 2 AZs |', '| The endpoints |'), RATES).join('\n'), /§ Full deployment: no line item matches .*interface endpoints/);
		const gone = RATED.replace(/\| Interface endpoint, an hour.*\n/, '');
		assert.match(lineItemProblems(gone, rateTable(gone).rates)[0], /has no "Interface endpoint" rate for af-south-1/);
	});
});

describe('readmeTableProblems', () => {
	it('accepts rows that add up to the Total and to the line items they split (positive control)', () => {
		assert.deepEqual(readmeTableProblems(RATED, RATED_README), []);
	});

	it('fails a Total that is not the sum of its rows', () => {
		assert.deepEqual(readmeTableProblems(RATED, RATED_README.replace('**≈ $46**', '**≈ $47**')), [`${README} § Cost: Total says ≈ $47, but its rows add up to $46.23 (≈ $46)`]);
	});

	it('fails a row that differs from its line item though the Total still rounds the same', () => {
		const r = readmeTableProblems(RATED, RATED_README.replace('| ~0.44 |', '| ~0.60 |'));
		assert.equal(r.length, 1);
		assert.match(r[0], /rows matching .*ECR.* add up to \$1\.76, but docs\/deployment-tiers\.md § Minimal deployment has \$1\.60 for us-east-1/);
	});

	it('fails the pre-fix range, a row of no line item, a line item of no group, and an unbilled row with an amount', () => {
		assert.match(readmeTableProblems(RATED, RATED_README.replace('| ~0.44 |', '| ~0.10–0.30 |'))[0], /"ECR: the renderer image" has no amount to add/);
		assert.match(readmeTableProblems(RATED, RATED_README.replace('| CloudFront, Lambda | ~0 |', '| A NAT gateway | 33.00 |'))[0], /"A NAT gateway" is part of no line item/);
		assert.match(readmeTableProblems(RATED.replace('| SQS polling, ECR images |', '| The rest |'), RATED_README)[0], /"The rest" matches no group/);
		assert.match(readmeTableProblems(RATED, RATED_README.replace('size) | 0 |', 'size) | 0.10 |'))[0], /RDS backups.* add up to \$0\.10, but .* has \$0\.00/);
	});

	it('fails a table or a Total row that is gone', () => {
		assert.match(readmeTableProblems(RATED, RATED_README.replace('## Cost', '## Costs'))[0], /has no "\| Item \| \$\/month \|" table/);
		assert.match(readmeTableProblems(RATED, RATED_README.replace(/\| \*\*Total\*\*.*\n/, ''))[0], /has no Total row/);
	});
});

describe('hourlyMetrics', () => {
	const worker = RATED_FILES[WORKER];
	const names = (tf) => [...hourlyMetrics({ 'infra/f.tf': tf }, worker).names].sort();

	it("counts the worker's embedded metrics and the filters on its log group, a shared name once", () => {
		assert.deepEqual(hourlyMetrics({ 'infra/f.tf': WORKER_FILTERS }, worker), { names: new Set(['JobsDead', 'JobsFailed', 'SelfCheckFailed']), problems: [] });
	});

	it('leaves out a filter with no default value (it reports only on a match) and one that is off by default', () => {
		assert.deepEqual(names(filter('rare', 'local.alarms_full', 'worker', '"Rare"', '')), ['JobsDead', 'JobsFailed']);
		assert.deepEqual(names(filter('chat', 'local.assistant_enabled && local.alarms_full', 'worker', '"Chat"')), ['JobsDead', 'JobsFailed']);
		assert.deepEqual(names(filter('dead', 'local.alarms_full', 'worker', '"Dead"')), ['Dead', 'JobsDead', 'JobsFailed']);
	});

	it('fails what it cannot read: a condition, a name, a worker with no metrics', () => {
		assert.match(hourlyMetrics({ 'infra/f.tf': filter('a', 'var.x', 'worker', '"A"') }, worker).problems[0], /filter\.a is created on "var\.x", a term this guard does not know/);
		assert.match(hourlyMetrics({ 'infra/f.tf': filter('a', 'local.alarms_full', 'worker', 'local.name') }, worker).problems[0], /filter\.a publishes a metric whose name this guard can't read \(local\.name\)/);
		assert.match(hourlyMetrics({}, '').problems[0], /has no embedded metric/);
	});

	it('fails each page that prices another number of them, or none', () => {
		const four = { names: new Set(['A', 'B', 'C', 'D']), problems: [] };
		const r = metricCountProblems(RATED, RATED_README, four);
		assert.equal(r.length, 3);
		assert.match(r[0], /§ Minimal deployment prices 3 custom metrics, but 4 report every hour \(A, B, C, D\)/);
		assert.match(metricCountProblems(RATED, RATED_README.replace('3 custom metrics', 'custom metrics'), { ...four, names: new Set(['A', 'B', 'C']) })[0], /^infra\/README\.md § Cost has no "CloudWatch: <n> custom metrics" row/);
	});
});

describe('assistantFixed', () => {
	it('works the fixed cost out of the endpoint, the secrets and the alarms (positive control)', () => {
		assert.deepEqual(assistantFixed(RATED, RATES), { fixed: { minimal: [1136, 910], full: [2091, 1640] }, alarms: 10, problems: [] });
	});

	it('fails the pre-fix row: 7 alarms and ~0.55 for a total of 10.90', () => {
		const before = RATED.replace('2 runtime secrets, 10 alarms | + ≈ 11.36 (9.56 + 0.80 + 1.00) | + ≈ 9.10 (7.30 + 0.80 + 1.00) |', '2 runtime secrets, 7 alarms | + ≈ 10.90 (9.56 + 0.80 + ~0.55) | + ≈ 8.65 (7.30 + 0.80 + ~0.55) |');
		const r = assistantFixed(before, RATES);
		assert.match(r.problems[0], /the assistant's addition for af-south-1 says "\+ ≈ 10\.90 \(9\.56 \+ 0\.80 \+ ~0\.55\)", but the endpoint, 730 h × 1 AZ = 9\.56, 2 secrets = 0\.80, 7 alarms = 0\.70: "\+ ≈ 11\.06 \(9\.56 \+ 0\.80 \+ 0\.70\)"/);
		assert.match(r.problems.join('\n'), /the assistant has 10 alarms here and 7 on the other tier/);
	});

	it('fails a row that does not name its quantities, as the pre-fix "two runtime secrets" did not', () => {
		assert.match(assistantFixed(RATED.replace('× 1 AZ, 2 runtime secrets', '× 1 AZ, two runtime secrets'), RATES).problems[0], /must name "× <n> AZ", "<n> runtime secrets" and "<n> alarms"/);
	});

	it('fails § The assistant and § Summary when they state another figure', () => {
		const { fixed } = assistantFixed(RATED, RATES);
		assert.deepEqual(assistantStatedProblems(RATED, fixed), []);
		assert.match(assistantStatedProblems(RATED.replace('**≈ $11.36** | **≈ $9.10**', '**≈ $10.90** | **≈ $9.10**'), fixed)[0], /§ The assistant: the Fixed cost row says "≈ \$10\.90 \| ≈ \$9\.10 \| ≈ \$20\.91 \| ≈ \$16\.40", but/);
		assert.match(assistantStatedProblems(RATED.replace('+ ≈ $20.91 fixed', '+ ≈ $20.50 fixed'), fixed)[0], /§ Summary: the assistant's fixed cost, full, says ≈ \$20\.50, but its line items come to ≈ \$20\.91/);
	});
});

describe('countAlarms', () => {
	it('counts the alarms the defaults create, the renderer\'s and the assistant\'s apart, and leaves optional ones out', () => {
		assert.deepEqual(countAlarms({ 'infra/defaults.tf': TF_DEFAULTS, 'infra/alarms.tf': RATED_TF }), { base: 4, renderer: 1, assistant: 10, problems: [] });
	});

	it('fails an alarm it cannot count, so a new shape is not silently left out', () => {
		const r = countAlarms({ 'infra/x.tf': alarm('odd', 'count = length(var.things)') });
		assert.match(r.problems[0], /^infra\/x\.tf: aws_cloudwatch_metric_alarm\.odd is created on "length\(var\.things\)", which this guard can't count/);
		assert.match(countAlarms(withDefaults(alarm('each', 'for_each = local.alarms_full ? local.some_map : {}'))).problems[0], /creates "local\.some_map" alarms/);
	});

	// Before, a term the guard did not know made the alarm "optional": it was left out without a word, so a new
	// alarm on `local.alarms_essential && var.x`, x true by default, left the stated counts passing.
	it('fails a term that is not on its list, naming the resource and the term, whatever the term is by default', () => {
		const on = countAlarms(withDefaults(`${variable('x', 'true')}${alarm('new_one', 'count = local.alarms_essential && var.x ? 1 : 0')}`));
		assert.equal(on.problems.length, 1);
		assert.match(on.problems[0], /^infra\/x\.tf: aws_cloudwatch_metric_alarm\.new_one is created on "var\.x", a term this guard does not know/);
		assert.equal(on.base, 0);
		const off = countAlarms(withDefaults(`${variable('y', 'false')}${alarm('other', 'count = var.y && local.alarms_full ? 1 : 0')}`));
		assert.match(off.problems[0], /aws_cloudwatch_metric_alarm\.other is created on "var\.y", a term this guard does not know/);
		// A known term written another way is another term.
		assert.match(countAlarms(withDefaults(alarm('tier', 'count = var.alarm_tier == "full" ? 1 : 0'))).problems[0], /is created on "var\.alarm_tier == "full"", a term this guard does not know/);
		// The page then fails with it.
		assert.match(derived({ 'infra/jobs.tf': `${variable('x', 'true')}${alarm('new_one', 'count = local.alarms_essential && var.x ? 1 : 0')}` }).join('\n'), /infra\/jobs\.tf: aws_cloudwatch_metric_alarm\.new_one is created on "var\.x", a term this guard does not know/);
	});

	it('leaves out an alarm on a known term that is off by default, and counts one on a known term that is on (positive control)', () => {
		assert.deepEqual(countAlarms(withDefaults(alarm('lag', 'count = var.era5l_enabled && local.alarms_essential ? 1 : 0'))), { base: 0, renderer: 0, assistant: 0, problems: [] });
		assert.deepEqual(countAlarms(withDefaults(alarm('each', 'for_each = local.dams_enabled && local.alarms_essential ? local.dam_sources : toset([])'))), { base: 0, renderer: 0, assistant: 0, problems: [] });
		assert.deepEqual(countAlarms(withDefaults(alarm('dlq', 'count = local.alarms_full && local.per_feed_fetching ? 1 : 0'))), { base: 1, renderer: 0, assistant: 0, problems: [] });
		assert.deepEqual(countAlarms(withDefaults(alarm('r', 'count = local.renderer_enabled && local.alarms_full ? 1 : 0'))), { base: 0, renderer: 1, assistant: 0, problems: [] });
	});

	it("reads each term from the Terraform's own defaults, and fails when they are not what its list says", () => {
		// era5l_enabled turned on by default: the list says off, so the count would be one short.
		const flipped = countAlarms(withDefaults(alarm('lag', 'count = var.era5l_enabled && local.alarms_essential ? 1 : 0'), (s) => s.replace(variable('era5l_enabled', 'false'), variable('era5l_enabled', 'true'))));
		assert.match(flipped.problems[0], /^infra\/x\.tf: aws_cloudwatch_metric_alarm\.lag is created on "var\.era5l_enabled", which is true on the Terraform defaults .* says it is off/);
		// Both sources on our own copies by default: per-feed fetching is off, and its alarms with it.
		const copies = countAlarms(withDefaults(alarm('dlq', 'count = local.alarms_full && local.per_feed_fetching ? 1 : 0'), (s) => s.replace('default     = "chc"', 'default     = "mirror"').replace('default     = "live"', 'default     = "store"')));
		assert.match(copies.problems[0], /aws_cloudwatch_metric_alarm\.dlq is created on "local\.per_feed_fetching", which is false on the Terraform defaults .* says it is on/);
		assert.equal(copies.base, 0);
		// alarm_tier "essential" by default: the full tier's alarms are not created.
		assert.match(countAlarms(withDefaults(alarm('d', 'count = local.alarms_full ? 1 : 0'), (s) => s.replace('"full"\n', '"essential"\n'))).problems[0], /"local\.alarms_full", which is false on the Terraform defaults/);
	});

	it('fails a known term it cannot work out: a variable that is gone, one with no default, a local it cannot read', () => {
		assert.match(countAlarms({ 'infra/x.tf': alarm('a', 'count = local.alarms_full ? 1 : 0') }).problems[0], /aws_cloudwatch_metric_alarm\.a is created on "local\.alarms_full", which this guard cannot work out on the Terraform defaults \(local\.alarms_full is not in infra\/\*\.tf\)/);
		const noDefault = countAlarms(withDefaults(alarm('a', 'count = local.alarms_full ? 1 : 0'), (s) => s.replace('  default     = "full"\n', '')));
		assert.match(noDefault.problems[0], /cannot work out on the Terraform defaults \(local\.alarms_full = var\.alarm_tier == "full": var\.alarm_tier has no default\)/);
		const odd = countAlarms(withDefaults(alarm('a', 'count = local.alarms_full ? 1 : 0'), (s) => s.replace('var.alarm_tier == "full"', 'contains(["full"], var.alarm_tier)')));
		assert.match(odd.problems[0], /cannot work out on the Terraform defaults \(local\.alarms_full = contains/);
	});
});

describe('defaultOf', () => {
	const env = { vars: new Map([['on', 'true'], ['tier', '"full"'], ['days', 'null'], ['n', '3'], ['required', null], ['list', '["a"]']]), locals: new Map([['mode', 'var.on ? var.tier : "off"'], ['loop', '!local.loop']]) };
	it('works out literals, variables, locals and the operators conditions are written in', () => {
		for (const [expr, value] of [
			['var.on', true],
			['!var.on', false],
			['var.tier == "full"', true],
			['var.tier != "none" && !(var.n == 4)', true],
			['var.days != null', false],
			['false || var.on', true],
			['local.mode', 'full'],
			['local.mode != "off" # a comment', true],
			['(var.on ? 1 : 0) == 1', true]
		]) {
			assert.deepEqual(defaultOf(expr, env), { value }, expr);
		}
	});

	it('says what it cannot read, and never guesses', () => {
		for (const expr of ['var.gone', 'var.required', 'var.list', 'length(var.list) > 0', 'var.tier && var.on', '!var.n', 'var.on &&', 'local.loop', '"${var.tier}" == "full"', 'var.on var.on']) {
			assert.equal(typeof defaultOf(expr, env).unread, 'string', expr);
		}
	});
});

describe('derivedProblems', () => {
	it('passes a tree whose pages, README and Terraform agree (positive control)', () => {
		assert.deepEqual(derived(), []);
	});

	it('fails the pre-fix README: ≈ $10.80 for the assistant, 46 and 43 alarms', () => {
		const readme = RATED_README.replaceAll('11.36', '10.80').replace('5 alarms, 4 until', '46 alarms, 43 until');
		assert.deepEqual(readmeAssistantAmounts(readme), ['10.80', '10.80']);
		assert.deepEqual(derived({ [README]: readme }), [
			`${README} says the assistant's fixed cost is ≈ $10.80, but ${HOME} works it out as ≈ $11.36 (minimal, af-south-1)`,
			`${README} says the assistant's fixed cost is ≈ $10.80, but ${HOME} works it out as ≈ $11.36 (minimal, af-south-1)`,
			`${README} says 46 alarms with the renderer, but infra/*.tf creates 5 on the Terraform defaults`,
			`${README} says 43 alarms until the renderer exists, but infra/*.tf creates 4 on the Terraform defaults`
		]);
	});

	it('fails both pages when the Terraform gains an alarm', () => {
		const r = derived({ 'infra/jobs.tf': alarm('new_one', 'count = local.alarms_full ? 1 : 0') });
		assert.equal(r.length, 4);
		assert.match(r[0], /^docs\/deployment-tiers\.md says 5 alarms with the renderer, but infra\/\*\.tf creates 6/);
		assert.match(r[3], /^infra\/README\.md says 4 alarms until the renderer exists, but infra\/\*\.tf creates 5/);
	});

	it('fails an assistant alarm count the Terraform does not have, on either page', () => {
		const r = derived({ 'infra/alarms.tf': RATED_TF.replace(alarm('assistant_duration', 'count = local.assistant_enabled && local.alarms_full ? 1 : 0'), '') });
		assert.deepEqual(r, [`${HOME} says 10 more alarms with the assistant, but infra/*.tf creates 9 on the Terraform defaults`, `${README} says 10 more alarms with the assistant, but infra/*.tf creates 9 on the Terraform defaults`]);
	});

	it('fails a page that drops the sentence a count or the fixed cost is read from', () => {
		assert.match(derived({ [README]: RATED_README.replace('**Assistant fixed**', '**Fixed**') })[0], /no longer states the assistant's fixed cost/);
		assert.match(alarmProblems(RATED.replace('until the renderer exists', 'before it'), null, { base: 4, renderer: 1, assistant: 10, problems: [] }, 10)[0], /no longer states the alarm count/);
	});

	it('fails the pre-fix budget suggestions: 125 on the page, 120 in the README, the description and the example', () => {
		const r = derived({
			[README]: RATED_README.replace('suggested: 125', 'suggested: 120'),
			'infra/terraform.tfvars.example': '# budget_monthly_usd               = 120\n'
		});
		assert.deepEqual(r, [
			`${README} (§ Cost) suggests a budget of 120 with the assistant on, but ${HOME} (§ The assistant's suggestion table) suggests 125`,
			`infra/terraform.tfvars.example (the assistant block's commented value) suggests a budget of 120 with the assistant on, but ${HOME} (§ The assistant's suggestion table) suggests 125`
		]);
		assert.match(budgetProblems(reader({ ...RATED_FILES, 'infra/variables.tf': 'raise it by ~$10: ~120, since' }))[0], /^infra\/variables\.tf \(budget_monthly_usd's description\) no longer states the budget/);
	});
});

describe('the real tree', () => {
	it('counts 47 alarms on the defaults, 3 more with the renderer and 10 with the assistant, and can count every one', async () => {
		const { readFileSync } = await import('node:fs');
		const tf = Object.fromEntries(scannedFiles().filter((f) => /^infra\/[^/]+\.tf$/.test(f)).map((f) => [f, readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8')]));
		assert.deepEqual(countAlarms(tf), { base: 47, renderer: 3, assistant: 10, problems: [] });
	});

	it('has 12 custom metrics that report every hour on the defaults', async () => {
		const { readFileSync } = await import('node:fs');
		const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
		const tf = Object.fromEntries(scannedFiles().filter((f) => /^infra\/[^/]+\.tf$/.test(f)).map((f) => [f, read(f)]));
		const { names, problems } = hourlyMetrics(tf, read(WORKER));
		assert.deepEqual(problems, []);
		assert.deepEqual([...names].sort(), ['AlertMailsFailed', 'AlertMailsSent', 'BillingStepsFailed', 'JobDead', 'JobsDead', 'JobsFailed', 'MailSendFailed', 'OldestDueJobAgeSeconds', 'PurgeStepsFailed', 'RunStampDrift', 'SelfCheckFailed', 'TickStepsFailed']);
	});

	it('scans the docs, the Terraform and its tests, but not the dated follow-up log', () => {
		const files = scannedFiles();
		for (const f of [HOME, 'docs/deployment.md', 'docs/plan.md', 'infra/README.md', 'infra/alarms.tf', 'infra/variables.tf', 'infra/terraform.tfvars.example', 'infra/tests/guardrails_edge.tftest.hcl']) {
			assert.ok(files.includes(f), f);
		}
		assert.ok(!files.includes('docs/followups.md'));
	});

	it('states each tier total as its line items add up', () => {
		assert.deepEqual(check(), []);
	});
});
