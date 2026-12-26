// Tests for endpoint_price.mjs, plus the check itself against the real tree
// (this is what runs in CI's guard step).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { check, findProblems, HOME, homePrices, scannedFiles, statedPrices } from './endpoint_price.mjs';

const SECTION = [
	'### Interface endpoint price',
	'',
	'| | Hourly, per endpoint per AZ | × 730 h = a month |',
	'| --- | --- | --- |',
	'| af-south-1 (production; `AFS1-VpcEndpoint-Hours`) | $0.01309 | **$9.56** |',
	'| us-east-1 (`USE1-VpcEndpoint-Hours`) | $0.01 | **$7.30** |',
	'',
	'## Summary',
	'| us-west-9 | $1.00 | $1.00 |'
].join('\n');
const reader = (files) => (p) => files[p] ?? null;

describe('homePrices', () => {
	it('reads both regions and accepts rate × 730 h (positive control)', () => {
		assert.deepEqual(homePrices(SECTION), { prices: ['9.56', '7.30'], problems: [] });
	});

	it('fails a monthly figure that is not rate × 730 h', () => {
		const r = homePrices(SECTION.replace('**$9.56**', '**$9.40**'));
		assert.equal(r.problems.length, 1);
		assert.match(r.problems[0], /af-south-1 says \$9\.40 a month, but 730 h × \$0\.01309 = \$9\.56/);
	});

	it('fails when the section or its rows are gone', () => {
		assert.match(homePrices('# Tiers').problems[0], /no "### Interface endpoint price" section/);
		assert.match(homePrices('### Interface endpoint price\n\nNo table.').problems[0], /has no "\| <region>/);
	});
});

describe('statedPrices', () => {
	const prices = (text) => statedPrices(text).map((s) => s.price);

	it('reads a price after "endpoint", across a wrapped line and a # comment', () => {
		assert.deepEqual(prices('the S3 interface endpoint ~$7.30/month idle'), ['7.30']);
		assert.deepEqual(prices('cost less (one endpoint, about $9.40 a month an\n  AZ), but'), ['9.40']);
		assert.deepEqual(prices('# an interface\n# endpoint is ~$7.30/month per AZ. If'), ['7.30']);
		assert.deepEqual(prices('an **S3\n  interface endpoint** (`s3_endpoint_az_count`, one AZ by default,\n  ~$9.56/month; for'), ['9.56']);
	});

	it('reads a price said to be per AZ, and the second figure of a pair', () => {
		assert.deepEqual(prices('($0.01309 an hour, ~$9.56 a month, per AZ in af-south-1)'), ['9.56']);
		assert.deepEqual(prices('saves the hourly charge (about $9.40 a month an AZ) and the $0.01/GB'), ['9.40']);
	});

	it('leaves other amounts alone', () => {
		assert.deepEqual(prices('A NAT gateway would be ~$33/month + data; the endpoint carries $0.01/GB'), []);
		assert.deepEqual(prices('| SQS interface endpoint, 1 AZ | 7.30 |\n| Secrets | $1.60/month |'), []);
		assert.deepEqual(prices('RDS is $15.33/month.'), []);
	});
});

describe('findProblems', () => {
	it('passes prose that quotes either figure (positive control)', () => {
		const files = { [HOME]: SECTION, 'docs/a.md': 'The SQS endpoint costs ~$9.56/month per AZ in af-south-1 (~$7.30/month per AZ in us-east-1).' };
		assert.deepEqual(findProblems(['docs/a.md'], reader(files)), []);
	});

	it('fails a third figure, naming the file and the text', () => {
		const files = { [HOME]: SECTION, 'docs/a.md': 'fine: endpoint ~$7.30/month', 'infra/b.tf': '# saves about $9.40 a month an AZ' };
		const problems = findProblems(['docs/a.md', 'infra/b.tf'], reader(files));
		assert.equal(problems.length, 1);
		assert.match(problems[0], /^infra\/b\.tf: .*states \$9\.40 a month.*has \$9\.56 and \$7\.30$/);
	});

	it('fails when the home file is gone', () => {
		assert.deepEqual(findProblems([], reader({})), [`${HOME} is gone`]);
	});
});

describe('the real tree', () => {
	it('scans the docs and the Terraform, the home file included', () => {
		const files = scannedFiles();
		for (const f of [HOME, 'docs/deployment.md', 'docs/followups.md', 'infra/README.md', 'infra/network.tf', 'infra/variables.tf']) assert.ok(files.includes(f), f);
	});

	it('states one monthly interface endpoint price per region', () => {
		assert.deepEqual(check(), []);
	});
});
