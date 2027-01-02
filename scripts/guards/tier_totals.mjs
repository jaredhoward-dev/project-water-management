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
// The totals were right and the page still disagreed with itself and with
// infra/README.md about what they were made of, so it also fails when
// (d) a line item that is a quantity times a rate (the RDS instance and its
//     storage, the interface endpoints) is not that rate, from the page's own
//     rate table, times the quantity, computed unrounded and rounded once,
// (e) the assistant's fixed cost is not its endpoint, secrets and alarms at
//     those rates, or § The assistant, § Summary or infra/README.md state
//     another figure for it,
// (f) the alarm counts on the page or in infra/README.md are not the alarm
//     resources in infra/*.tf, counted by the condition each is created on
//     (every term of a condition must be on the guard's list, ALARM_TERMS, and
//     be what the list says on the defaults infra's variables and locals give),
// (g) the budget suggested with the assistant on differs between the page,
//     infra/README.md, the budget variable's description and the tfvars example,
// (h) infra/README.md § Cost's own us-east-1 table does not add up to its
//     Total, or a group of its rows (README_GROUPS) to the line item it splits, or
// (i) the custom metrics the pages price are not the ones that report every
//     hour: the worker's embedded metrics (backend/src/lambda-worker.ts) and
//     the log metric filters on its log group (infra/*.tf).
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

const AMOUNT = String.raw`[≈~] ?\$(\d{2,3})(?!\d)(?:–(\d{2,3})(?!\d))?(?![.,]\d)`;
// An idle cost: "idle ≈ $78", "idle with the assistant (~$89)", "~$167 idle".
const IDLE_THEN = new RegExp(String.raw`\bidle\b[^$|.;,)]{0,30}?${AMOUNT}`, 'gi');
const THEN_IDLE = new RegExp(String.raw`${AMOUNT} idle\b`, 'gi');
// Not a daily amount, nor the first figure of a daily range ("~$140–240 a day").
const ANY = new RegExp(`${AMOUNT}(?!(?:–\\d+)?(?:/day| a day))`, 'g');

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

// --- (d)–(i): what the totals are made of -----------------------------------

export const README = 'infra/README.md';
export const HOURS = 730;
const cents = (x) => Math.round(x * 100 + 1e-6);
const money = (c) => (c / 100).toFixed(2);

/**
 * The page's rate table: `| Rate | us-east-1 | af-south-1 |`, each cell one
 * rate or "single-AZ / Multi-AZ". → { rates: Map(name → { region: [n, …] }) }.
 */
export function rateTable(text) {
	const lines = text.split('\n');
	const head = lines.findIndex((l) => /^\| *Rate *\|/.test(l));
	if (head < 0) return { rates: null, problems: [`${HOME} has no "| Rate | <region> | <region> |" rate table`] };
	const regions = cells(lines[head]).slice(1);
	if (REGIONS.some((r) => !regions.includes(r))) return { rates: null, problems: [`${HOME}: the rate table has no column for each of ${REGIONS.join(', ')}`] };
	const rates = new Map();
	const problems = [];
	for (const line of lines.slice(head + 2)) {
		if (!line.startsWith('|')) break;
		const [name, ...values] = cells(line);
		const row = {};
		values.forEach((v, i) => {
			const parts = plain(v).split(' / ').map((s) => s.match(/^\$(\d+(?:\.\d+)?)$/));
			if (parts.every(Boolean)) row[regions[i]] = parts.map((m) => Number(m[1]));
			else problems.push(`${HOME}: the rate table's "${plain(name)}" is not "$<rate>" or "$<rate> / $<rate>" for ${regions[i]}`);
		});
		rates.set(plain(name), row);
	}
	return { rates, problems };
}

function rate(rates, prefix, region, part = 0) {
	const key = [...rates.keys()].find((k) => k.startsWith(prefix));
	return key === undefined ? undefined : rates.get(key)[region]?.[part];
}

/** A tier's cost table as rows: [{ label, amounts: [af-south-1, us-east-1] }]. */
function tierRows(text, tier) {
	const lines = (section(text, TIERS[tier]) ?? '').split('\n');
	const head = lines.findIndex((l) => /^\| *Item *\|/.test(l));
	if (head < 0) return [];
	const rows = [];
	for (const line of lines.slice(head + 2)) {
		if (!line.startsWith('|')) break;
		const [name, ...amounts] = cells(line);
		rows.push({ label: plain(name), amounts: amounts.map(plain) });
	}
	return rows;
}

/** The line items that are quantity × rate: label → [rate name, part, quantity]. */
const FORMULAS = [
	[/^RDS db\.t4g\.(micro|small) (single-AZ|Multi-AZ)/, (m) => [`RDS db.t4g.${m[1]}, an hour`, m[2] === 'Multi-AZ' ? 1 : 0, HOURS, `${HOURS} h`]],
	[/^RDS gp3 storage, (\d+) GiB(, Multi-AZ)?/, (m) => ['RDS gp3', m[2] ? 1 : 0, Number(m[1]), `${m[1]} GiB`]],
	[/^(\d+) interface endpoints × (\d+) AZ/, (m) => ['Interface endpoint', 0, HOURS * m[1] * m[2], `${HOURS} h × ${m[1]} × ${m[2]}`]],
	[/^CloudWatch: (\d+) alarms/, (m) => ['CloudWatch alarm', 0, Number(m[1]), `${m[1]} alarms`]],
	[/^CloudWatch: (\d+) custom metrics/, (m) => ['CloudWatch custom metric', 0, Number(m[1]), `${m[1]} metrics`]]
];

/** (d) Each quantity × rate line item of both tiers against the rate table. */
export function lineItemProblems(text, rates) {
	const problems = [];
	for (const tier of Object.keys(TIERS)) {
		const where = `${HOME} § ${TIERS[tier].slice(3)}`;
		const seen = new Set();
		for (const { label, amounts } of tierRows(text, tier)) {
			FORMULAS.forEach(([re, of], f) => {
				const m = label.match(re);
				if (!m) return;
				seen.add(f);
				const [name, part, quantity, shown] = of(m);
				REGIONS.forEach((region, i) => {
					const r = rate(rates, name, region, part);
					if (r === undefined) return problems.push(`${where}: "${label.slice(0, 50)}" has no "${name}" rate for ${region} in the rate table`);
					const want = cents(r * quantity);
					if (amounts[i] !== money(want)) problems.push(`${where}: "${label.slice(0, 50)}" says ${amounts[i]} for ${region}, but $${r} × ${shown} = $${(r * quantity).toFixed(4)}, so ${money(want)}`);
				});
			});
		}
		FORMULAS.forEach(([re], f) => {
			if (!seen.has(f)) problems.push(`${where}: no line item matches ${re} (an RDS instance, its storage, the interface endpoints, the alarms and the custom metrics are each checked against the rate table)`);
		});
	}
	return problems;
}

/**
 * (e) The assistant's fixed cost, per tier and region, in cents, from each
 * tier's "With the assistant:" row: its endpoint × AZs, secrets and alarms at
 * the table's rates. → { fixed: { minimal: [af, us], full: […] }, alarms, problems }.
 */
export function assistantFixed(text, rates) {
	const problems = [];
	const fixed = {};
	let alarms = null;
	for (const tier of Object.keys(TIERS)) {
		const where = `${HOME} § ${TIERS[tier].slice(3)}`;
		const row = tierRows(text, tier).find((r) => /^With the assistant:/.test(r.label));
		if (!row) {
			problems.push(`${where}: no "With the assistant:" row`);
			continue;
		}
		const az = row.label.match(/× (\d+) AZ/);
		const secrets = row.label.match(/\b(\d+) runtime secrets\b/);
		const count = row.label.match(/\b(\d+) alarms\b/);
		if (!az || !secrets || !count) {
			problems.push(`${where}: the "With the assistant:" row must name "× <n> AZ", "<n> runtime secrets" and "<n> alarms", the quantities its amount is made of`);
			continue;
		}
		if (alarms !== null && alarms !== Number(count[1])) problems.push(`${where}: the assistant has ${count[1]} alarms here and ${alarms} on the other tier; the deployment tier doesn't change the count`);
		alarms = Number(count[1]);
		fixed[tier] = REGIONS.map((region, i) => {
			const parts = [
				['Interface endpoint', HOURS * az[1], `the endpoint, ${HOURS} h × ${az[1]} AZ`],
				['Secrets Manager secret', Number(secrets[1]), `${secrets[1]} secrets`],
				['CloudWatch alarm', Number(count[1]), `${count[1]} alarms`]
			].map(([name, quantity, what]) => ({ what, want: cents((rate(rates, name, region) ?? NaN) * quantity) }));
			const total = parts.reduce((s, p) => s + p.want, 0);
			const want = `+ ≈ ${money(total)} (${parts.map((p) => money(p.want)).join(' + ')})`;
			if (row.amounts[i] !== want) problems.push(`${where}: the assistant's addition for ${region} says "${row.amounts[i]}", but ${parts.map((p) => `${p.what} = ${money(p.want)}`).join(', ')}: "${want}"`);
			return total;
		});
	}
	return { fixed, alarms, problems };
}

/** (e) § The assistant's Fixed cost row and § Summary's row repeat those figures. */
export function assistantStatedProblems(text, fixed) {
	if (!fixed.minimal || !fixed.full) return [];
	const problems = [];
	const body = section(text, '## The assistant') ?? '';
	const row = body.split('\n').find((l) => /^\| *\*\*Fixed cost\*\* *\|/.test(l));
	const want = [fixed.minimal[0], fixed.minimal[1], fixed.full[0], fixed.full[1]].map((c) => `≈ $${money(c)}`);
	if (!row) problems.push(`${HOME} § The assistant has no "| **Fixed cost** | …" row (minimal then full, ${REGIONS.join(' then ')})`);
	else if (cells(row).slice(1).map(plain).join(' | ') !== want.join(' | ')) problems.push(`${HOME} § The assistant: the Fixed cost row says "${cells(row).slice(1).map(plain).join(' | ')}", but the cost tables' additions are "${want.join(' | ')}"`);
	const summary = (section(text, '## Summary') ?? '').split('\n').find((l) => /^\| *The AI assistant/.test(l));
	const got = summary ? cells(summary).slice(1).map((c) => plain(c).match(/^\+ ≈ \$(\d+\.\d\d) fixed/)?.[1]) : [];
	[fixed.minimal[0], fixed.full[0]].forEach((c, t) => {
		if (got[t] !== money(c)) problems.push(`${HOME} § Summary: the assistant's fixed cost, ${t ? 'full' : 'minimal'}, says ${got[t] === undefined ? 'nothing readable ("+ ≈ $<dollars.cents> fixed …")' : `≈ $${got[t]}`}, but its line items come to ≈ $${money(c)} in ${REGIONS[0]}`);
	});
	return problems;
}

/** Amounts the README gives for the assistant's fixed cost (dollars.cents strings). */
export function readmeAssistantAmounts(readme) {
	const flat = readme.replace(/\s+/g, ' ');
	return [...flat.matchAll(/adds ≈ \$(\d+\.\d\d) a month fixed/g), ...flat.matchAll(/\| \*\*Assistant fixed\*\* \| \*\*≈ \$(\d+\.\d\d)\*\* \|/g)].map((m) => m[1]);
}

const TIERS_ALARMS = /CloudWatch: (\d+) alarms \((\d+) until the renderer exists/;
const README_ALARMS = /CloudWatch: (\d+) alarms, (\d+) until the renderer is on[^|]*?\+(\d+) with the assistant/;

/**
 * Every term an alarm's `count` or `for_each` condition may be made of, and
 * what it is on the Terraform defaults: `on` (the alarm is created) or not,
 * and for the two switches the pages count apart, their group. countAlarms
 * works each term out from infra's own variables and locals and fails when
 * that disagrees with this list, and fails any term that is not on it: a new
 * switch is added here, with the pages' counts corrected if it is on.
 */
export const ALARM_TERMS = new Map([
	// alarm_tier is "full" by default.
	['local.alarms_essential', { on: true }],
	['local.alarms_full', { on: true }],
	// Feeds are fetched one by one until both chirps_source and dws_source read our own copies.
	['local.per_feed_fetching', { on: true }],
	// Counted apart: "<n> until the renderer exists", "+<n> with the assistant".
	['local.renderer_enabled', { on: false, group: 'renderer' }],
	['local.assistant_enabled', { on: false, group: 'assistant' }],
	// Optional parts, each off until the operator turns it on.
	['local.ingest_enabled', { on: false }],
	['local.agera5_on', { on: false }],
	['local.power_et0_on', { on: false }],
	['local.c3s_on', { on: false }],
	['local.climate_indices_enabled', { on: false }],
	['local.dams_enabled', { on: false }],
	['local.dam_s1_on', { on: false }],
	['local.dam_s2_on', { on: false }],
	['local.ecmwf_enabled', { on: false }],
	['local.et_enabled', { on: false }],
	['local.imerg_on', { on: false }],
	['local.imerg_final_on', { on: false }],
	['var.daily_ingest_enabled', { on: false }],
	['var.dws_weekly_enabled', { on: false }],
	['var.era5l_enabled', { on: false }],
	['var.station_api_feeds', { on: false }],
	['var.billing_provider == "stripe"', { on: false }],
	['var.imerg_final_lag_alarm_days != null', { on: false }]
]);

/**
 * What the Terraform itself says: each variable's `default` and each local's
 * expression, as text, from every file. → { vars: Map, locals: Map }.
 */
export function terraformDefaults(tf) {
	const vars = new Map();
	const locals = new Map();
	for (const text of Object.values(tf)) {
		for (const m of text.matchAll(/^variable "(\w+)" \{\n([\s\S]*?)^\}/gm)) {
			const d = m[2].match(/^  default\s*=\s*(.*)$/m);
			vars.set(m[1], d ? d[1].trim() : null);
		}
		for (const m of text.matchAll(/^locals \{\n([\s\S]*?)^\}/gm)) {
			for (const l of m[1].matchAll(/^  (\w+)\s*=\s*(.*)$/gm)) locals.set(l[1], l[2].trim());
		}
	}
	return { vars, locals };
}

class Unread extends Error {}
const TOKEN = /\s*(?:("(?:[^"\\$]|\\.)*")|((?:var|local)\.\w+)|(true|false|null)\b|(\d+(?:\.\d+)?)\b|(&&|\|\||==|!=|[!()?:]))/y;

/**
 * The value of a Terraform expression on the defaults: literals (strings
 * without interpolation, numbers, true, false, null), `var.x` (its default),
 * `local.x` (its expression, worked out the same way), `!`, `&&`, `||`, `==`,
 * `!=`, `c ? a : b` and brackets. → { value }, or { unread: why } for
 * anything else (a function call, a list, a variable with no default), so the
 * caller fails instead of assuming.
 */
export function defaultOf(expr, env, depth = 0) {
	const tokens = [];
	const src = expr.replace(/\s+(#|\/\/).*$/, '');
	const bool = (v, what) => {
		if (typeof v !== 'boolean') throw new Unread(`${what} of "${expr}" is no true or false`);
		return v;
	};
	const ref = (name) => {
		const [kind, id] = name.split('.');
		const from = kind === 'var' ? env.vars : env.locals;
		if (!from.has(id)) throw new Unread(`${name} is not in infra/*.tf`);
		const text = from.get(id);
		if (text === null) throw new Unread(`${name} has no default`);
		if (depth > 20) throw new Unread(`${name} refers to itself`);
		const got = defaultOf(text, env, depth + 1);
		if (got.unread) throw new Unread(`${name} = ${text}: ${got.unread}`);
		return got.value;
	};
	let at = 0;
	const peek = () => tokens[at]?.op;
	const take = (op) => {
		if (peek() !== op) throw new Unread(`"${expr}" is no expression this guard reads`);
		at += 1;
	};
	const primary = () => {
		const t = tokens[at++];
		if (t === undefined) throw new Unread(`"${expr}" ends early`);
		if (t.op === '(') {
			const v = ternary();
			take(')');
			return v;
		}
		if (t.ref) return ref(t.ref);
		if (!('value' in t)) throw new Unread(`"${expr}" is no expression this guard reads`);
		return t.value;
	};
	const unary = () => {
		if (peek() !== '!') return primary();
		at += 1;
		return !bool(unary(), 'what ! negates');
	};
	const equality = () => {
		const a = unary();
		const op = peek();
		if (op !== '==' && op !== '!=') return a;
		at += 1;
		const b = unary();
		return op === '==' ? a === b : a !== b;
	};
	const and = () => {
		let v = equality();
		while (peek() === '&&') {
			at += 1;
			const b = bool(equality(), 'a side of &&');
			v = bool(v, 'a side of &&') && b;
		}
		return v;
	};
	const or = () => {
		let v = and();
		while (peek() === '||') {
			at += 1;
			const b = bool(and(), 'a side of ||');
			v = bool(v, 'a side of ||') || b;
		}
		return v;
	};
	function ternary() {
		const c = or();
		if (peek() !== '?') return c;
		at += 1;
		const a = ternary();
		take(':');
		const b = ternary();
		return bool(c, 'the condition') ? a : b;
	}
	try {
		TOKEN.lastIndex = 0;
		let from = 0;
		while (from < src.trimEnd().length) {
			TOKEN.lastIndex = from;
			const m = TOKEN.exec(src);
			if (!m) throw new Unread(`"${expr}" is no expression this guard reads (literals, var.x, local.x, !, &&, ||, ==, !=, ?:)`);
			from = TOKEN.lastIndex;
			if (m[1] !== undefined) tokens.push({ value: JSON.parse(m[1]) });
			else if (m[2] !== undefined) tokens.push({ ref: m[2] });
			else if (m[3] !== undefined) tokens.push({ value: m[3] === 'null' ? null : m[3] === 'true' });
			else if (m[4] !== undefined) tokens.push({ value: Number(m[4]) });
			else tokens.push({ op: m[5] });
		}
		const value = ternary();
		if (at < tokens.length) throw new Unread(`"${expr}" is no expression this guard reads`);
		return { value };
	} catch (e) {
		if (!(e instanceof Unread)) throw e;
		return { unread: e.message };
	}
}

/**
 * (f) The alarms infra/*.tf creates on the Terraform defaults, from each
 * `aws_cloudwatch_metric_alarm`'s count or for_each. Every term of its
 * condition must be on ALARM_TERMS, and be what the list says once worked out
 * from the variables' defaults and the locals in `tf` (defaultOf): a term
 * that is on creates the alarm, the renderer's and the assistant's are
 * counted apart, and one that is off leaves the alarm out. A term that is not
 * on the list, one the Terraform's defaults contradict and one that cannot be
 * worked out are problems naming the resource and the term, never a silent
 * zero. → { base, renderer, assistant, problems }.
 */
export function countAlarms(tf) {
	const env = terraformDefaults(tf);
	const out = { base: 0, renderer: 0, assistant: 0, problems: [] };
	const blocks = new Map();
	for (const [file, text] of Object.entries(tf)) {
		for (const m of text.matchAll(/^resource "(aws_cloudwatch_metric_alarm|aws_cloudwatch_composite_alarm|aws_cloudwatch_log_metric_filter)" "(\w+)" \{\n([\s\S]*?)^\}/gm)) {
			const meta = m[3].match(/^  (count|for_each)\s*=\s*(.*)$/m);
			blocks.set(`${m[1]}.${m[2]}`, { file, alarm: !m[1].endsWith('filter'), expr: meta ? meta[2].trim() : null });
		}
	}
	const LIST = 'ALARM_TERMS in scripts/guards/tier_totals.mjs';
	const resolve = (name, depth = 0) => {
		const { file, expr } = blocks.get(name);
		const id = `${file}: ${name}`;
		if (expr === null) return { group: 'base', n: 1 };
		if (blocks.has(expr) && depth < 3) return resolve(expr, depth + 1);
		const m = expr.match(/^(.*?)\s*\?\s*(.*?)\s*:\s*(0|\{\}|toset\(\[\]\))$/);
		if (!m) return { problem: `${id} is created on "${expr}", which this guard can't count (want "<terms joined by &&> ? <1 or toset([…])> : <none>")` };
		let group = 'base';
		let off = false;
		for (const term of m[1].split('&&').map((s) => s.trim())) {
			const known = ALARM_TERMS.get(term);
			if (!known) return { problem: `${id} is created on "${term}", a term this guard does not know, so it cannot say whether the defaults create the alarm: add the term to ${LIST} with what it is on the Terraform defaults, and correct the stated alarm counts if it is on` };
			const got = defaultOf(term, env);
			if (got.unread !== undefined) return { problem: `${id} is created on "${term}", which this guard cannot work out on the Terraform defaults (${got.unread})` };
			if (got.value !== known.on) return { problem: `${id} is created on "${term}", which is ${String(got.value)} on the Terraform defaults (infra's variables and locals), but ${LIST} says it is ${known.on ? 'on' : 'off'}: correct the list, and the stated alarm counts with it` };
			if (known.group) group = known.group;
			else if (!known.on) off = true;
		}
		if (off) return { group: null, n: 0 };
		const set = m[2].match(/^toset\(\[(.*)\]\)$/);
		const n = m[2] === '1' ? 1 : set ? set[1].split(',').length : null;
		if (n === null) return { problem: `${id} creates "${m[2]}" alarms, which this guard can't count` };
		return { group, n };
	};
	for (const [name, block] of blocks) {
		if (!block.alarm) continue;
		const r = resolve(name);
		if (r.problem) out.problems.push(r.problem);
		else if (r.group) out[r.group] += r.n;
	}
	return out;
}

/** (f) The counts the page and the README state against the Terraform's. */
export function alarmProblems(text, readme, counted, assistantAlarms) {
	const problems = [...counted.problems];
	const want = { all: counted.base + counted.renderer, before: counted.base, assistant: counted.assistant };
	const said = (file, m, withAssistant) => {
		if (!m) return problems.push(`${file} no longer states the alarm count the guard reads ("CloudWatch: <n> alarms … <n> until the renderer …")`);
		const got = { all: Number(m[1]), before: Number(m[2]), assistant: withAssistant };
		for (const [k, label] of [['all', 'alarms with the renderer'], ['before', 'alarms until the renderer exists'], ['assistant', 'more alarms with the assistant']]) {
			if (got[k] !== null && got[k] !== want[k]) problems.push(`${file} says ${got[k]} ${label}, but infra/*.tf creates ${want[k]} on the Terraform defaults`);
		}
	};
	said(HOME, tierRows(text, 'minimal').map((r) => r.label.match(TIERS_ALARMS)).find(Boolean), assistantAlarms);
	if (readme !== null) {
		const m = readme.match(README_ALARMS);
		said(README, m, m ? Number(m[3]) : null);
	}
	return problems;
}

/** (g) Where the budget suggested with the assistant on (minimal, af-south-1) is stated. */
export const BUDGET_PLACES = [
	[HOME, /\| af-south-1 \| (\d+) \(/, '§ The assistant\'s suggestion table'],
	[HOME, /suggested budget with it: (\d+) \|/, '§ Summary'],
	[README, /\(suggested: (\d+) on the\s+defaults/, '§ Cost'],
	['infra/variables.tf', /: (\d+) is the suggestion there/, 'budget_monthly_usd\'s description'],
	['infra/terraform.tfvars.example', /^# budget_monthly_usd +=\s*(\d+)$/m, 'the assistant block\'s commented value']
];

export function budgetProblems(read) {
	const problems = [];
	const got = [];
	for (const [file, re, where] of BUDGET_PLACES) {
		const text = read(file);
		if (text === null) continue;
		const m = text.match(re);
		if (!m) problems.push(`${file} (${where}) no longer states the budget suggested with the assistant on where the guard reads it`);
		else got.push({ file, where, value: Number(m[1]) });
	}
	for (const g of got.slice(1)) {
		if (g.value !== got[0].value) problems.push(`${g.file} (${g.where}) suggests a budget of ${g.value} with the assistant on, but ${got[0].file} (${got[0].where}) suggests ${got[0].value}`);
	}
	return problems;
}

/**
 * (h) infra/README.md § Cost's rows by the us-east-1 line item each is part
 * of: [the minimal tier's label, the README's labels]. The first match wins.
 * A null first entry is a row AWS doesn't bill, which must say 0.
 */
export const README_GROUPS = [
	[/interface endpoints? /, /interface endpoint,/],
	[/^RDS db\./, /^RDS db\./],
	[/^RDS gp3/, /^RDS gp3/],
	[/^WAF/, /^WAF/],
	[/^CloudWatch: \d+ alarms/, /^CloudWatch: \d+ alarms/],
	[/^CloudWatch: \d+ custom metrics/, /^CloudWatch: \d+ custom metrics/],
	[/^CloudWatch Logs/, /^CloudWatch Logs/],
	[/^2 KMS keys/, /^(?:KMS|Route 53|Secrets Manager \()/],
	[/^SQS polling/, /^(?:SQS|ECR|The data mirror|S3|SES sending|CloudFront)/],
	[null, /^(?:RDS backups|Budgets)/]
];

/** (h) The README's us-east-1 table: its own sum, and each group against the page's line item. */
export function readmeTableProblems(text, readme) {
	const where = `${README} § Cost`;
	const lines = (section(readme, '## Cost') ?? '').split('\n');
	const head = lines.findIndex((l) => /^\| *Item *\| *\$\/month *\|/.test(l));
	if (head < 0) return [`${where} has no "| Item | $/month |" table`];
	const problems = [];
	const parts = README_GROUPS.map(() => 0);
	let sum = 0;
	let total = null;
	for (const line of lines.slice(head + 2)) {
		if (!line.startsWith('|')) break;
		const [name, amount] = cells(line).map(plain);
		const label = name.slice(0, 50);
		if (name === 'Total') {
			total = amount.match(/^≈ \$(\d+)(?: \(.*\))?$/)?.[1] ?? null;
			if (total === null) problems.push(`${where}: the Total row is not "≈ $<whole dollars> (…)"`);
			continue;
		}
		const m = amount.match(/^~?(\d+\.\d\d|0)$/);
		if (!m) {
			problems.push(`${where}: "${label}" has no amount to add (want "<dollars.cents>", "~<dollars.cents>", "0" or "~0")`);
			continue;
		}
		const c = cents(Number(m[1]));
		sum += c;
		const g = README_GROUPS.findIndex(([, re]) => re.test(name));
		if (g < 0) problems.push(`${where}: "${label}" is part of no line item of ${HOME} (README_GROUPS in scripts/guards/tier_totals.mjs)`);
		else parts[g] += c;
	}
	if (problems.length) return problems;
	if (total === null) return [`${where}: the table has no Total row`];
	if (Number(total) !== Math.round(sum / 100)) problems.push(`${where}: Total says ≈ $${total}, but its rows add up to $${money(sum)} (≈ $${Math.round(sum / 100)})`);
	const us = REGIONS.indexOf('us-east-1');
	const want = README_GROUPS.map(() => 0);
	for (const { label, amounts } of tierRows(text, 'minimal')) {
		if (/^(?:Total|With the assistant:)/.test(label)) continue;
		const g = README_GROUPS.findIndex(([re]) => re?.test(label));
		if (g < 0) problems.push(`${HOME} § Minimal deployment: "${label.slice(0, 50)}" matches no group of ${where}'s rows (README_GROUPS in scripts/guards/tier_totals.mjs)`);
		else want[g] += cents(Number(amounts[us]?.replace('~', '')));
	}
	README_GROUPS.forEach(([, re], g) => {
		if (parts[g] !== want[g]) problems.push(`${where}: the rows matching ${re} add up to $${money(parts[g])}, but ${HOME} § Minimal deployment has $${money(want[g])} for us-east-1`);
	});
	return problems;
}

export const WORKER = 'backend/src/lambda-worker.ts';

/**
 * (i) The custom metrics that report in every hour, whoever uses the app: the
 * worker writes a log line on each 5-minute tick, so its embedded metrics and
 * every filter on its log group with a `default_value` do. Filters that share
 * a metric name are one metric. → { names: Set, problems }.
 */
export function hourlyMetrics(tf, worker) {
	const problems = [];
	const names = new Set([...worker.matchAll(/\{ Name: '(\w+)', Unit: /g)].map((m) => m[1]));
	if (names.size === 0) problems.push(`${WORKER} has no embedded metric this guard can read ("{ Name: '…', Unit: …")`);
	const filters = new Map();
	for (const [file, text] of Object.entries(tf)) {
		for (const m of text.matchAll(/^resource "aws_cloudwatch_log_metric_filter" "(\w+)" \{\n([\s\S]*?)^\}/gm)) filters.set(m[1], { file, body: m[2] });
	}
	const metricName = (id) => filters.get(id)?.body.match(/metric_transformation \{[\s\S]*?^ +name +=\s*(.*)$/m)?.[1].trim();
	for (const [id, { file, body }] of filters) {
		if (!body.includes('aws_cloudwatch_log_group.worker.name') || !/^ +default_value +=/m.test(body)) continue;
		const where = `${file}: aws_cloudwatch_log_metric_filter.${id}`;
		const terms = [...(body.match(/^  (?:count|for_each)\s*=\s*([^?\n]*)\?/m)?.[1] ?? '').split('&&')].map((t) => t.trim()).filter(Boolean);
		const unknown = terms.find((t) => !ALARM_TERMS.has(t));
		if (unknown) {
			problems.push(`${where} is created on "${unknown}", a term this guard does not know (ALARM_TERMS in scripts/guards/tier_totals.mjs)`);
			continue;
		}
		if (terms.some((t) => !ALARM_TERMS.get(t).on)) continue;
		const own = metricName(id);
		const shared = own?.match(/^aws_cloudwatch_log_metric_filter\.(\w+)\[0\]\.metric_transformation\[0\]\.name$/);
		const name = (shared ? metricName(shared[1]) : own)?.match(/^"(\w+)"$/)?.[1];
		if (name) names.add(name);
		else problems.push(`${where} publishes a metric whose name this guard can't read (${own})`);
	}
	return { names, problems };
}

/** (i) The number of custom metrics each page prices against that count. */
export function metricCountProblems(text, readme, counted) {
	const problems = [...counted.problems];
	const said = (where, label) => {
		const n = label?.match(/^(?:\| *)?CloudWatch: (\d+) custom metrics/)?.[1];
		if (n === undefined) problems.push(`${where} has no "CloudWatch: <n> custom metrics" row`);
		else if (Number(n) !== counted.names.size) problems.push(`${where} prices ${n} custom metrics, but ${counted.names.size} report every hour (${[...counted.names].sort().join(', ')})`);
	};
	for (const tier of Object.keys(TIERS)) said(`${HOME} § ${TIERS[tier].slice(3)}`, tierRows(text, tier).find((r) => /custom metrics/.test(r.label))?.label);
	if (readme !== null) said(`${README} § Cost`, readme.split('\n').find((l) => /^\| *CloudWatch: \d+ custom metrics/.test(l)));
	return problems;
}

/** (d)–(i) for a tree. */
export function derivedProblems(files, read) {
	const home = read(HOME);
	if (home === null) return [];
	const { rates, problems } = rateTable(home);
	if (!rates) return problems;
	problems.push(...lineItemProblems(home, rates));
	const assistant = assistantFixed(home, rates);
	problems.push(...assistant.problems, ...assistantStatedProblems(home, assistant.fixed));
	const readme = read(README);
	if (readme !== null && assistant.fixed.minimal) {
		const want = money(assistant.fixed.minimal[0]);
		const amounts = readmeAssistantAmounts(readme);
		if (amounts.length < 2) problems.push(`${README} no longer states the assistant's fixed cost where the guard reads it ("adds ≈ $<x> a month fixed" and the "**Assistant fixed**" row)`);
		for (const a of amounts) if (a !== want) problems.push(`${README} says the assistant's fixed cost is ≈ $${a}, but ${HOME} works it out as ≈ $${want} (minimal, ${REGIONS[0]})`);
	}
	const tf = Object.fromEntries(files.filter((f) => /^infra\/[^/]+\.tf$/.test(f)).map((f) => [f, read(f) ?? '']));
	problems.push(...alarmProblems(home, readme, countAlarms(tf), assistant.alarms));
	if (readme !== null) problems.push(...readmeTableProblems(home, readme));
	problems.push(...metricCountProblems(home, readme, hourlyMetrics(tf, read(WORKER) ?? '')));
	problems.push(...budgetProblems(read));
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
	const files = scannedFiles(root);
	return [...findProblems(files, read), ...derivedProblems(files, read)];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const problems = check();
	for (const p of problems) console.error(`tier-totals: ${p}`);
	if (problems.length) process.exit(1);
	console.log('tier-totals: every stated tier total agrees with the line items in docs/deployment-tiers.md');
}
