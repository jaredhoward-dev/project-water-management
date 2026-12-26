// Tests for tier_totals.mjs, plus the check itself against the real tree
// (this is what runs in CI's guard step).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { check, findProblems, HOME, homeTotals, scannedFiles, staleTotals, summaryProblems, tierTable } from './tier_totals.mjs';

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

describe('the real tree', () => {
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
