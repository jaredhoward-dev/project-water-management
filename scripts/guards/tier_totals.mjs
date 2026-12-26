#!/usr/bin/env node
// Guard: the deployment tiers' monthly totals come from their line items.
//
// docs/deployment-tiers.md costs each tier in a table (§ Minimal deployment,
// § Full deployment). Its summary, infra/README.md, docs/deployment.md and
// the Terraform descriptions repeated the totals by hand, and stayed a dollar
// behind when the interface endpoint price was corrected. This guard sums
// each table's line items and fails when
// (a) a table's own Total (or Total with the assistant) row is not that sum,
// (b) the page's § Summary states another figure for a tier and region, or
// (c) docs/ or infra/ state an idle cost that is no tier's total, or an
//     approximate amount ("≈ $77", "~$166") a dollar or two off one.
//
// docs/followups.md is not read: it is a dated log, and its old figures were
// right when they were written.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const HOME = 'docs/deployment-tiers.md';
export const TIERS = { minimal: '## Minimal deployment', full: '## Full deployment' };
export const REGIONS = ['af-south-1', 'us-east-1'];
/** An approximate amount this close to a total, and not one, is a stale total. */
export const NEAR = 2;

const cells = (row) => row.split('|').slice(1, -1).map((c) => c.trim());
const plain = (s) => s.replace(/[*`]/g, '').trim();

function section(text, heading) {
	const start = text.indexOf(`\n${heading}\n`);
	if (start < 0) return null;
	const rest = text.slice(start + 1 + heading.length);
	const end = rest.search(/\n## /);
	return end < 0 ? rest : rest.slice(0, end);
}

/**
 * One tier's cost table: the sum of its line items per region, in cents, and
 * what its Total rows say. Every row must be a line item ("15.33", "~4.80"),
 * the Total, the assistant's addition ("+ ≈ 10.90 (…)") or the total with it:
 * a row that is none of them is a problem, so no line is left out of the sum.
 */
export function tierTable(text, tier) {
	const problems = [];
	const where = `${HOME} § ${TIERS[tier].slice(3)}`;
	const body = section(text, TIERS[tier]);
	if (body === null) return { problems: [`${HOME} has no "${TIERS[tier]}" section`] };
	const lines = body.split('\n');
	const head = lines.findIndex((l) => /^\| *Item *\|/.test(l));
	if (head < 0) return { problems: [`${where} has no "| Item | ${REGIONS.join(' | ')} |" cost table`] };
	if (cells(lines[head]).slice(1).join(',') !== REGIONS.join(',')) {
		return { problems: [`${where}: the cost table's columns are not ${REGIONS.join(', ')}`] };
	}
	const sum = [0, 0];
	let items = 0;
	let total = null;
	let extra = null;
	let withAssistant = null;
	for (const line of lines.slice(head + 2)) {
		if (!line.startsWith('|')) break;
		const [name, ...amounts] = cells(line);
		const label = plain(name);
		const read = (re) => {
			const got = amounts.map((a) => plain(a).match(re));
			return got.length === 2 && got.every(Boolean) ? got.map((m) => Math.round(Number(m[1]) * 100)) : null;
		};
		if (label === 'Total') {
			total = read(/^≈ \$(\d+)$/);
			if (!total) problems.push(`${where}: the Total row is not "≈ $<whole dollars>" in both columns`);
		} else if (/^Total with the assistant/.test(label)) {
			withAssistant = read(/^≈ \$(\d+)$/);
			if (!withAssistant) problems.push(`${where}: the "Total with the assistant" row is not "≈ $<whole dollars>" in both columns`);
		} else if (/^With the assistant:/.test(label)) {
			extra = read(/^\+ ≈ (\d+\.\d\d)(?: \(.*\))?$/);
			if (!extra) problems.push(`${where}: the "With the assistant:" row is not "+ ≈ <dollars.cents> (…)" in both columns`);
		} else {
			const item = read(/^~?(\d+\.\d\d)$/);
			if (!item) {
				problems.push(`${where}: "${label.slice(0, 50)}" has no amount to add (want "<dollars.cents>" or "~<dollars.cents>" in both columns)`);
				continue;
			}
			if (total) problems.push(`${where}: "${label.slice(0, 50)}" comes after the Total row, so it isn't in it`);
			items += 1;
			item.forEach((c, i) => (sum[i] += c));
		}
	}
	if (items === 0) problems.push(`${where}: the cost table has no line items`);
	const dollars = (c) => Math.round(c / 100);
	const show = (c) => (c / 100).toFixed(2);
	const out = { problems, sum: null, withAssistant: null };
	if (problems.length) return out;
	if (!total) return { ...out, problems: [`${where}: the cost table has no Total row`] };
	out.sum = sum.map(dollars);
	REGIONS.forEach((region, i) => {
		if (total[i] / 100 !== out.sum[i]) problems.push(`${where}: Total says ≈ $${total[i] / 100} for ${region}, but its ${items} line items add up to $${show(sum[i])} (≈ $${out.sum[i]})`);
	});
	if (withAssistant && !extra) problems.push(`${where}: a "Total with the assistant" row needs the "With the assistant:" row above it`);
	if (extra) {
		out.withAssistant = sum.map((c, i) => dollars(c + extra[i]));
		if (!withAssistant) problems.push(`${where}: no "Total with the assistant" row under the assistant's addition`);
		else {
			REGIONS.forEach((region, i) => {
				if (withAssistant[i] / 100 !== out.withAssistant[i]) {
					problems.push(`${where}: Total with the assistant says ≈ $${withAssistant[i] / 100} for ${region}, but $${show(sum[i])} + $${show(extra[i])} = $${show(sum[i] + extra[i])} (≈ $${out.withAssistant[i]})`);
				}
			});
		}
	}
	return out;
}

/** § Summary's rows: `| **af-south-1** (…) | **≈ $78 / month** | **≈ $167 / month** |`. */
export function summaryProblems(text, totals) {
	const body = section(text, '## Summary');
	if (body === null) return [`${HOME} has no "## Summary" section`];
	const problems = [];
	REGIONS.forEach((region, i) => {
		const row = body.split('\n').find((l) => l.startsWith('|') && plain(cells(l)[0] ?? '').startsWith(region));
		const got = row ? cells(row).slice(1).map((c) => plain(c).match(/^≈ \$(\d+) \/ month$/)) : [];
		if (got.length !== 2 || !got.every(Boolean)) {
			problems.push(`${HOME} § Summary has no "| ${region} | ≈ $<minimal> / month | ≈ $<full> / month |" row`);
			return;
		}
		[totals.minimal[i], totals.full[i]].forEach((want, t) => {
			if (Number(got[t][1]) !== want) problems.push(`${HOME} § Summary: ${region}, ${t ? 'full' : 'minimal'} says ≈ $${got[t][1]} / month, but the tier's line items total ≈ $${want}`);
		});
	});
	return problems;
}

/** The totals the tables give, or the problems that stop them being read. */
export function homeTotals(text) {
	const minimal = tierTable(text, 'minimal');
	const full = tierTable(text, 'full');
	const problems = [...minimal.problems, ...full.problems];
	if (!minimal.sum || !full.sum) return { totals: null, problems };
	const totals = { minimal: minimal.sum, full: full.sum, minimalWithAssistant: minimal.withAssistant, fullWithAssistant: full.withAssistant };
	problems.push(...summaryProblems(text, totals));
	return { totals, problems };
}

const AMOUNT = String.raw`[≈~] ?\$(\d{2,3})(?:–(\d{2,3}))?(?![\d.,]\d)`;
// An idle cost: "idle ≈ $78", "idle with the assistant (~$89)", "~$167 idle".
const IDLE_THEN = new RegExp(String.raw`\bidle\b[^$|.;,)]{0,30}?${AMOUNT}`, 'gi');
const THEN_IDLE = new RegExp(String.raw`${AMOUNT} idle\b`, 'gi');
const ANY = new RegExp(`${AMOUNT}(?!/day| a day)`, 'g');

/**
 * Totals a file states that the tables don't have: [{ amount, excerpt, why }].
 * `allowed` is every total (whole dollars) the tables give.
 */
export function staleTotals(text, allowed) {
	// Join wrapped lines (Markdown paragraphs, `#` comment blocks) as the
	// endpoint price guard does, so "idle" and its amount may sit on two lines.
	const flat = text.replace(/\n\s*#? ?/g, ' ').replace(/[*`]/g, '').replace(/\s+/g, ' ');
	const found = new Map();
	const scan = (re, idle) => {
		for (const m of flat.matchAll(re)) {
			const at = m.index + m[0].indexOf('$');
			for (const amount of [m[1], m[2]].filter(Boolean).map(Number)) {
				if (allowed.includes(amount)) continue;
				const near = allowed.find((t) => Math.abs(t - amount) <= NEAR);
				if (!idle && near === undefined) continue;
				const key = `${at}:${amount}`;
				if (found.has(key)) continue;
				found.set(key, {
					amount,
					excerpt: flat.slice(Math.max(0, at - 45), at + 25).trim(),
					why: idle ? 'as an idle cost' : `$${Math.abs(near - amount)} off the ≈ $${near} total`
				});
			}
		}
	};
	scan(IDLE_THEN, true);
	scan(THEN_IDLE, true);
	scan(ANY, false);
	return [...found.values()];
}

export function findProblems(files, read) {
	const home = read(HOME);
	if (home === null) return [`${HOME} is gone`];
	const { totals, problems } = homeTotals(home);
	if (!totals) return problems;
	const allowed = [...new Set(Object.values(totals).flatMap((t) => t ?? []))];
	for (const file of files) {
		const text = read(file);
		if (text === null) continue;
		for (const { amount, excerpt, why } of staleTotals(text, allowed)) {
			problems.push(`${file}: "…${excerpt}…" states $${amount} (${why}); the line items in ${HOME} total ${allowed.map((t) => `$${t}`).join(', ')}`);
		}
	}
	return problems;
}

export function scannedFiles(root = ROOT) {
	const list = (dir, ok) => readdirSync(join(root, dir)).filter(ok).map((f) => `${dir}/${f}`);
	return [
		...list('docs', (f) => f.endsWith('.md') && f !== 'followups.md'),
		...list('infra', (f) => /\.(tf|md|example)$/.test(f)),
		...list('infra/tests', (f) => f.endsWith('.hcl'))
	].sort();
}

export function check(root = ROOT) {
	const read = (p) => {
		try {
			return readFileSync(join(root, p), 'utf8');
		} catch {
			return null;
		}
	};
	return findProblems(scannedFiles(root), read);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const problems = check();
	for (const p of problems) console.error(`tier-totals: ${p}`);
	if (problems.length) process.exit(1);
	console.log('tier-totals: every stated tier total agrees with the line items in docs/deployment-tiers.md');
}
