#!/usr/bin/env node
// Guard: one monthly price for a VPC interface endpoint.
//
// docs/deployment-tiers.md § Interface endpoint price works the price out
// once (hourly rate × 730 h, per region). The docs and the Terraform comments
// quoted it as $7.30 in some places and "about $9.40" in others; this guard
// fails when (a) that section's own arithmetic is off, or (b) a monthly
// endpoint price written in prose in docs/ or infra/ is not one of the
// section's figures.
//
// It reads prose only: "endpoint … $9.56/month", "$9.56 a month per AZ".
// Table cells and totals (4 endpoints, 2 AZs) are not checked.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const HOME = 'docs/deployment-tiers.md';
export const HOURS = 730;

/** The section's rows: `| af-south-1 (…) | $0.01309 | **$9.56** |`. */
export function homePrices(text) {
	const problems = [];
	const prices = [];
	const start = text.indexOf('### Interface endpoint price');
	if (start < 0) return { prices, problems: [`${HOME} has no "### Interface endpoint price" section`] };
	const rest = text.slice(start + 4);
	const end = rest.search(/\n##+ /);
	const section = end < 0 ? rest : rest.slice(0, end);
	for (const m of section.matchAll(/^\| *([a-z]{2}-[a-z]+-\d)[^|]*\| *\$(\d+\.\d+) *\| *\**\$(\d+\.\d\d)\** *\|$/gm)) {
		const [, region, rate, monthly] = m;
		const want = (Math.round(Number(rate) * HOURS * 100) / 100).toFixed(2);
		if (want !== monthly) problems.push(`${HOME}: ${region} says $${monthly} a month, but ${HOURS} h × $${rate} = $${want}`);
		prices.push(monthly);
	}
	if (prices.length === 0) problems.push(`${HOME} § Interface endpoint price has no "| <region> | $<hourly> | $<monthly> |" row`);
	return { prices, problems };
}

// "endpoint" and then, before any other amount or table cell, a monthly price
// with cents; or a monthly price said to be per AZ.
const AFTER_ENDPOINT = /endpoint[^$|]{0,60}?\$(\d+\.\d\d)(?:\/month| a month)/gi;
const PER_AZ = /\$(\d+\.\d\d)(?:\/month| a month),? (?:per|an|each\s+per) AZ/gi;

/** Monthly endpoint prices stated in a file's prose: [{ price, excerpt }]. */
export function statedPrices(text) {
	// Join wrapped lines (Markdown paragraphs, `#` comment blocks) so a price on
	// the line after "endpoint" is still read.
	const flat = text.replace(/\n\s*#? ?/g, ' ').replace(/[*`]/g, '').replace(/\s+/g, ' ');
	const found = new Map();
	for (const re of [AFTER_ENDPOINT, PER_AZ]) {
		for (const m of flat.matchAll(re)) {
			const at = m.index + m[0].lastIndexOf('$');
			if (!found.has(at)) found.set(at, { price: m[1], excerpt: flat.slice(Math.max(0, at - 50), at + 22).trim() });
		}
	}
	return [...found.values()];
}

export function findProblems(files, read) {
	const home = read(HOME);
	if (home === null) return [`${HOME} is gone`];
	const { prices, problems } = homePrices(home);
	if (prices.length === 0) return problems;
	for (const file of files) {
		const text = read(file);
		if (text === null) continue;
		for (const { price, excerpt } of statedPrices(text)) {
			if (!prices.includes(price)) {
				problems.push(`${file}: "…${excerpt}…" states $${price} a month for an interface endpoint; ${HOME} § Interface endpoint price has ${prices.map((p) => `$${p}`).join(' and ')}`);
			}
		}
	}
	return problems;
}

export function scannedFiles(root = ROOT) {
	const list = (dir, ok) => readdirSync(join(root, dir)).filter(ok).map((f) => `${dir}/${f}`);
	return [...list('docs', (f) => f.endsWith('.md')), ...list('infra', (f) => /\.(tf|md|example)$/.test(f))].sort();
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
	for (const p of problems) console.error(`endpoint-price: ${p}`);
	if (problems.length) process.exit(1);
	console.log('endpoint-price: every monthly interface endpoint price agrees with docs/deployment-tiers.md');
}
